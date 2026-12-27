import fsPromises from 'node:fs/promises'
import { extname, win32 as win32Path } from 'node:path'
import { FILE_DOWNLOAD_TOO_LARGE_CODE } from '@gyshell/shared'
import type { FileStatInfo, FileSystemEntry } from '../types'
import { assertRegularFile } from './terminal/filesystem/regularFile'
import { LeftBehindError, removeMovedSource, replacePath, type PathAccess } from './pathReplacement'
import {
  TerminalRuntimeChangedError,
  type TerminalRuntimeGuard,
  type TerminalService,
} from './TerminalService'

const DEFAULT_TEXT_MAX_BYTES = 1024 * 1024
const DEFAULT_BASE64_MAX_BYTES = 32 * 1024 * 1024
const DEFAULT_TRANSFER_CHUNK_SIZE = 1024 * 1024
const MIN_TRANSFER_CHUNK_SIZE = 16 * 1024
// MAX intentionally equals DEFAULT: callers cannot request larger chunks so that
// per-chunk memory allocation stays bounded regardless of what the UI sends.
const MAX_TRANSFER_CHUNK_SIZE = 1024 * 1024
export const DIRECT_SSH_TRANSFER_MIN_BYTES = 32 * 1024 * 1024
const DUPLICATE_NAME_SEARCH_LIMIT = 10000
const MAX_SAFE_DUPLICATE_START_INDEX = Number.MAX_SAFE_INTEGER - DUPLICATE_NAME_SEARCH_LIMIT
export const FILESYSTEM_TRANSFER_CANCELLED_CODE = 'GYSHELL_FS_TRANSFER_CANCELLED'
export const FILESYSTEM_DOWNLOAD_CANCELLED_CODE = FILESYSTEM_TRANSFER_CANCELLED_CODE

export interface ReadTextFileResult {
  path: string
  content: string
  size: number
  encoding: 'utf8'
}

export interface ReadBase64FileResult {
  path: string
  contentBase64: string
  size: number
  mimeType: string
}

export interface FileSystemStatResult {
  /** Absolute path after resolving `~` and cwd-relative input on the terminal's machine. */
  path: string
  exists: boolean
  isDirectory: boolean
  /** A pipe, a socket or a device: it is not a file whose content could be read to its end. */
  isSpecial?: boolean
  /** The path itself is a link. The other fields tell of what it leads to; a link that leads nowhere does not exist. */
  isSymbolicLink?: boolean
  size?: number
  /** Last modification, in milliseconds since the epoch, when the backend reports it. */
  modifiedAt?: number
  /** Who may read, write and execute it (0o777); not on Windows. */
  mode?: number
}

export type FileTransferMode = 'copy' | 'move'
export type FileTransferConflictStrategy = 'error' | 'overwrite' | 'rename'

export interface TransferEntriesProgress {
  transferId?: string
  mode: FileTransferMode
  bytesTransferred: number
  totalBytes: number
  transferredFiles: number
  totalFiles: number
  eof: boolean
}

export interface TransferEntriesResult {
  mode: FileTransferMode
  totalBytes: number
  transferredFiles: number
  totalFiles: number
  /** Links inside a copied folder that lead nowhere, or back to a folder around them. */
  skippedLinks: string[]
}

interface TransferNode {
  sourcePath: string
  name: string
  isDirectory: boolean
  size: number
  /** Rights of the source, for a new file or folder; unknown on Windows. */
  mode?: number
  fileCount: number
  children: TransferNode[]
}

interface TransferRootPlan {
  sourcePath: string
  targetPath: string
  targetAlreadyExisted: boolean
  /** Something is there that the copy takes the place of; two folders are merged instead. */
  replacesTarget: boolean
  /** Of these, a file that takes the place of a file. */
  keepsAttributes: boolean
  node: TransferNode
  /** Links in it were skipped: a move would lose them. */
  keepsSource: boolean
}

interface CopyTransferNodeOptions {
  sourceTerminalId: string
  targetTerminalId: string
  sourceType: string
  targetType: string
  targetOs: 'unix' | 'windows' | undefined
  chunkSize: number
  node: TransferNode
  targetPath: string
  progressState: { bytesTransferred: number; transferredFiles: number }
  ensureNotCancelled: () => void
  markMutationDispatched: () => void
  sourceRuntimeGuard?: TerminalRuntimeGuard
  targetRuntimeGuard?: TerminalRuntimeGuard
  signal?: AbortSignal
  overwrite: boolean
  notifyProgress: (eof: boolean) => void
  sourceAccess: PathAccess
  targetAccess: PathAccess
  /** The target is an empty file that was made for this content. */
  isPrepared?: boolean
}

interface ResolveTransferTargetPathResult {
  targetPath: string
  targetAlreadyExisted: boolean
  /** Something is there that the copy takes the place of; two folders are merged instead. */
  replacesTarget: boolean
  /** Of these, a file that takes the place of a file. */
  keepsAttributes: boolean
}

type ReadFileChunkResult = Awaited<ReturnType<TerminalService['readFileChunk']>>

const createTransferCancelledError = (leftBehind?: string): Error & { code: string } =>
  Object.assign(new Error(`Transfer cancelled by user.${leftBehind ? ` ${leftBehind}` : ''}`), {
    code: FILESYSTEM_TRANSFER_CANCELLED_CODE,
    leftBehind
  })

export const isFileSystemTransferCancelledError = (error: unknown): boolean => {
  const maybeError = error as { code?: unknown; message?: unknown } | null
  return maybeError?.code === FILESYSTEM_TRANSFER_CANCELLED_CODE
}

export const isFileSystemDownloadCancelledError = isFileSystemTransferCancelledError

const isAbortLikeError = (error: unknown): boolean => {
  const maybeError = error as { name?: unknown; code?: unknown; message?: unknown } | null
  return maybeError?.name === 'AbortError' || maybeError?.code === 'ABORT_ERR'
}

/** SFTP often says no more than "Failure": which path it was about has to be added. */
const namingPath = async <Result>(path: string, operation: () => Promise<Result>): Promise<Result> => {
  try {
    return await operation()
  } catch (error) {
    if (
      error instanceof Error &&
      !isFileSystemTransferCancelledError(error) &&
      !isAbortLikeError(error) &&
      !error.message.includes(path)
    ) {
      error.message = `${path}: ${error.message}`
    }
    throw error
  }
}

/** Without them a copy could not be written; they are taken away at the end if the source has none. */
const OWNER_WRITE = 0o200
const OWNER_FOLDER_RIGHTS = 0o700

/** On Windows a new file has the rights of its folder; modes do not exist there. */
const keepsAttributes = (
  node: TransferNode,
  existing: FileStatInfo,
  targetOs: 'unix' | 'windows' | undefined
): boolean =>
  targetOs !== 'windows' &&
  !node.isDirectory &&
  existing.exists &&
  !existing.isDirectory &&
  !existing.isSpecial

/** Something has this name, be it a link that leads nowhere: writing there would follow it. */
const isOccupied = (stat: FileStatInfo): boolean =>
  stat.exists || stat.isSymbolicLink === true

export class FileSystemService {
  constructor(private readonly terminalService: TerminalService) {}

  async listDirectory(terminalId: string, dirPath?: string): Promise<{ path: string; entries: FileSystemEntry[] }> {
    const runtimeGuard = this.resolveFilesystemRuntimeGuard(
      terminalId,
      undefined,
      'directory listing admission'
    )
    return await this.terminalService.listDirectory(
      terminalId,
      dirPath,
      runtimeGuard
    )
  }

  async createDirectory(terminalId: string, dirPath: string): Promise<void> {
    const runtimeGuard = this.resolveFilesystemRuntimeGuard(
      terminalId,
      undefined,
      'directory creation admission'
    )
    await this.terminalService.createDirectory(
      terminalId,
      dirPath,
      runtimeGuard
    )
  }

  async createFile(terminalId: string, filePath: string): Promise<void> {
    const runtimeGuard = this.resolveFilesystemRuntimeGuard(
      terminalId,
      undefined,
      'file creation admission'
    )
    await this.terminalService.createFile(terminalId, filePath, runtimeGuard)
  }

  async deletePath(terminalId: string, targetPath: string, options?: { recursive?: boolean }): Promise<void> {
    const runtimeGuard = this.resolveFilesystemRuntimeGuard(
      terminalId,
      undefined,
      'path deletion admission'
    )
    await this.terminalService.deletePath(
      terminalId,
      targetPath,
      options,
      runtimeGuard
    )
  }

  async renamePath(terminalId: string, sourcePath: string, targetPath: string): Promise<void> {
    const runtimeGuard = this.resolveFilesystemRuntimeGuard(
      terminalId,
      undefined,
      'path rename admission'
    )
    await this.terminalService.renamePath(
      terminalId,
      sourcePath,
      targetPath,
      runtimeGuard
    )
  }

  async readTextFile(
    terminalId: string,
    filePath: string,
    options?: { maxBytes?: number }
  ): Promise<ReadTextFileResult> {
    const runtimeGuard = this.resolveFilesystemRuntimeGuard(
      terminalId,
      undefined,
      'text file read admission'
    )
    const stat = await this.terminalService.statFile(
      terminalId,
      filePath,
      runtimeGuard
    )
    if (!stat.exists) {
      throw new Error(`File not found: ${filePath}`)
    }
    if (stat.isDirectory) {
      throw new Error(`Path is a directory: ${filePath}`)
    }

    const maxBytes = this.resolvePositiveMaxBytes(options?.maxBytes, DEFAULT_TEXT_MAX_BYTES)
    // Use the size already obtained from statFile when available; fall back to a
    // readFileChunk probe only for backends that do not yet return size from stat.
    const probedSize = stat.size !== undefined
      ? Math.max(0, Number(stat.size) || 0)
      : await this.resolveFileSize(terminalId, filePath, { runtimeGuard })
    if (probedSize > maxBytes) {
      throw new Error(`File is too large for text read (${probedSize} bytes > ${maxBytes} bytes).`)
    }

    const bytes = await this.terminalService.readFile(
      terminalId,
      filePath,
      runtimeGuard
    )
    // Keep a post-read guard for race conditions where file size changes after probing.
    if (bytes.length > maxBytes) {
      throw new Error(`File is too large for text read (${bytes.length} bytes > ${maxBytes} bytes).`)
    }
    if (this.isLikelyBinary(filePath, bytes)) {
      throw new Error(`File appears to be binary and cannot be opened as text: ${filePath}`)
    }
    const content = this.decodeTextBytes(bytes)

    return {
      path: filePath,
      content,
      size: bytes.length,
      encoding: 'utf8'
    }
  }

  async readFileBase64(
    terminalId: string,
    filePath: string,
    options?: { maxBytes?: number }
  ): Promise<ReadBase64FileResult> {
    const runtimeGuard = this.resolveFilesystemRuntimeGuard(
      terminalId,
      undefined,
      'base64 file read admission'
    )
    const stat = await this.terminalService.statFile(
      terminalId,
      filePath,
      runtimeGuard
    )
    if (!stat.exists) {
      throw new Error(`File not found: ${filePath}`)
    }
    if (stat.isDirectory) {
      throw new Error(`Path is a directory: ${filePath}`)
    }

    const maxBytes = this.resolvePositiveMaxBytes(options?.maxBytes, DEFAULT_BASE64_MAX_BYTES)
    const probedSize = stat.size !== undefined
      ? Math.max(0, Number(stat.size) || 0)
      : await this.resolveFileSize(terminalId, filePath, { runtimeGuard })
    if (probedSize > maxBytes) {
      throw new Error(`File is too large to transfer (${probedSize} bytes > ${maxBytes} bytes).`)
    }

    const bytes = await this.terminalService.readFile(
      terminalId,
      filePath,
      runtimeGuard
    )
    // Keep a post-read guard for race conditions where file size changes after probing.
    if (bytes.length > maxBytes) {
      throw new Error(`File is too large to transfer (${bytes.length} bytes > ${maxBytes} bytes).`)
    }

    return {
      path: filePath,
      contentBase64: bytes.toString('base64'),
      size: bytes.length,
      mimeType: this.guessMimeType(filePath)
    }
  }

  /**
   * A resolved path the way directory listings write it, so the Files panel
   * can select it: `/srv/./a.ts` and `/srv//a.ts` are `/srv/a.ts`; on this
   * Windows computer `C:/proj/a.ts` (as an agent writes it) is `C:\proj\a.ts`;
   * SSH-to-Windows tabs list with forward slashes, so `C:\proj\a.ts` there is
   * `C:/proj/a.ts`. A POSIX `..` stays: after a symbolic link, `link/..` is
   * not the folder that holds the link.
   */
  private toListedPath(terminalId: string, resolvedPath: string, runtimeGuard: Parameters<TerminalService['getTerminalType']>[1]): string {
    if (/^[a-z]:[\\/]/i.test(resolvedPath)) {
      // Windows itself resolves `..` by name, before any link
      const normalized = win32Path.normalize(resolvedPath)
      return this.terminalService.getTerminalType(terminalId, runtimeGuard) === 'local'
        ? normalized
        : normalized.replace(/\\/g, '/')
    }
    // (`//host` network paths are left alone)
    if (!/^\/(?!\/)/.test(resolvedPath)) return resolvedPath
    const trailingSlash = resolvedPath.length > 1 && resolvedPath.endsWith('/')
    const segments = resolvedPath.split('/').filter((segment) => segment !== '' && segment !== '.')
    return `/${segments.join('/')}${trailingSlash && segments.length > 0 ? '/' : ''}`
  }

  async statPath(terminalId: string, filePath: string): Promise<FileSystemStatResult> {
    const runtimeGuard = this.resolveFilesystemRuntimeGuard(
      terminalId,
      undefined,
      'path stat admission'
    )
    const resolvedPath = await this.terminalService.resolvePathForFileSystem(
      terminalId,
      filePath,
      runtimeGuard
    )
    const stat = await this.terminalService.statFile(
      terminalId,
      resolvedPath,
      runtimeGuard
    )
    return {
      path: this.toListedPath(terminalId, resolvedPath, runtimeGuard),
      exists: stat.exists,
      isDirectory: stat.exists && stat.isDirectory,
      ...(stat.isSpecial ? { isSpecial: true } : {}),
      ...(stat.isSymbolicLink ? { isSymbolicLink: true } : {}),
      ...(stat.exists && !stat.isDirectory && stat.size !== undefined ? { size: stat.size } : {}),
      ...(stat.exists && Number.isFinite(stat.modifiedAt) ? { modifiedAt: stat.modifiedAt } : {}),
      ...this.getPosixMode(terminalId, stat, runtimeGuard)
    }
  }

  /**
   * Copies one file of a terminal's machine to a path on GyShell's own machine.
   * SSH backends stream it directly; other backends fall back to chunked reads.
   * A file that grows past `maxBytes` while it downloads is given up.
   */
  async downloadToLocalFile(
    terminalId: string,
    sourcePath: string,
    localTargetPath: string,
    options?: { signal?: AbortSignal; maxBytes?: number }
  ): Promise<{ size: number }> {
    const maxBytes = options?.maxBytes ?? Number.POSITIVE_INFINITY
    const tooLarge = (): Error & { code: string } =>
      Object.assign(
        new Error(`File is too large to download (more than ${maxBytes} bytes).`),
        { code: FILE_DOWNLOAD_TOO_LARGE_CODE }
      )
    // the caller's signal, and one that stops a download growing past maxBytes
    const limit = new AbortController()
    const signal = options?.signal
      ? AbortSignal.any([options.signal, limit.signal])
      : limit.signal
    const runtimeGuard = this.resolveFilesystemRuntimeGuard(
      terminalId,
      undefined,
      'local download admission'
    )
    const stat = await this.terminalService.statFile(terminalId, sourcePath, runtimeGuard)
    if (!stat.exists) {
      throw new Error(`File not found: ${sourcePath}`)
    }
    if (stat.isDirectory) {
      throw new Error(`Path is a directory: ${sourcePath}`)
    }
    if ((stat.size ?? 0) > maxBytes) {
      throw tooLarge()
    }

    let downloaded: { totalBytes: number } | null
    try {
      downloaded = await this.awaitWithCancellation(
        () => this.terminalService.downloadFileToLocalPath(
          terminalId,
          sourcePath,
          localTargetPath,
          {
            signal,
            onProgress: (progress) => {
              if (Number(progress.bytesTransferred) > maxBytes) limit.abort()
            }
          },
          runtimeGuard
        ),
        signal
      )
    } catch (error) {
      throw limit.signal.aborted ? tooLarge() : error
    }
    if (downloaded) {
      return { size: downloaded.totalBytes }
    }

    const handle = await fsPromises.open(localTargetPath, 'w')
    let offset = 0
    try {
      let totalSizeHint = stat.size
      while (true) {
        const chunk = await this.awaitWithCancellation(
          () => this.terminalService.readFileChunk(
            terminalId,
            sourcePath,
            offset,
            DEFAULT_TRANSFER_CHUNK_SIZE,
            totalSizeHint !== undefined ? { totalSizeHint } : undefined,
            runtimeGuard
          ),
          signal
        )
        totalSizeHint = chunk.totalSize
        if (chunk.bytesRead > 0) {
          await handle.write(chunk.chunk, 0, chunk.bytesRead)
        }
        offset = chunk.nextOffset
        if (offset > maxBytes) throw tooLarge()
        if (chunk.eof) break
        if (chunk.bytesRead <= 0) {
          throw new Error(`Unexpected zero-length chunk while downloading ${sourcePath}.`)
        }
      }
    } finally {
      await handle.close()
    }
    return { size: offset }
  }

  /** One part of a file of any size. */
  async readFileChunk(
    terminalId: string,
    filePath: string,
    offset: number,
    length: number
  ): Promise<{ contentBase64: string; nextOffset: number; totalSize: number; eof: boolean }> {
    const runtimeGuard = this.resolveFilesystemRuntimeGuard(
      terminalId,
      undefined,
      'file chunk read admission'
    )
    const stat = await this.terminalService.statFile(terminalId, filePath, runtimeGuard)
    if (!stat.exists) {
      throw new Error(`File not found: ${filePath}`)
    }
    if (stat.isDirectory) {
      throw new Error(`Path is a directory: ${filePath}`)
    }
    assertRegularFile(stat, filePath)
    // Files of the kernel say that they are empty, and are not.
    const hasSize =
      stat.size !== 0 ||
      !/^\/(?:proc|sys)\//.test(
        await this.terminalService.resolvePathForFileSystem(terminalId, filePath, runtimeGuard)
      )
    if (hasSize && stat.size !== undefined && offset >= stat.size) {
      return { contentBase64: '', nextOffset: offset, totalSize: stat.size, eof: true }
    }
    const { chunk, nextOffset, totalSize, eof } = await this.terminalService.readFileChunk(
      terminalId,
      filePath,
      offset,
      length,
      hasSize ? undefined : { totalSizeHint: Number.MAX_SAFE_INTEGER },
      runtimeGuard
    )
    // A file that shrank meanwhile, or one without a size, ends where nothing comes any more.
    const isEnd = eof || chunk.length === 0
    return {
      contentBase64: chunk.toString('base64'),
      nextOffset,
      totalSize: hasSize ? totalSize : nextOffset,
      eof: isEnd
    }
  }

  /** One part of a file; the part at offset 0 creates or empties it first. */
  async writeFileChunk(
    terminalId: string,
    filePath: string,
    offset: number,
    content: Buffer,
    last: boolean,
    /** Of the file the content comes from: a new file gets no more rights than that. */
    sourceMode?: number
  ): Promise<{ nextOffset: number }> {
    const runtimeGuard = this.resolveFilesystemRuntimeGuard(
      terminalId,
      undefined,
      'file chunk write admission'
    )
    const isNew =
      offset === 0 &&
      sourceMode !== undefined &&
      this.terminalService.getRemoteOs(terminalId, runtimeGuard, { filesystem: true }) !== 'windows' &&
      !isOccupied(await this.terminalService.statFile(terminalId, filePath, runtimeGuard))
    if (isNew) {
      await this.terminalService.createFile(
        terminalId,
        filePath,
        runtimeGuard,
        (sourceMode & 0o777) | OWNER_WRITE
      )
    }
    const { nextOffset } = await this.terminalService.writeFileChunk(
      terminalId,
      filePath,
      offset,
      content,
      { truncate: offset === 0, close: last },
      runtimeGuard
    )
    return { nextOffset }
  }

  private getPosixMode(
    terminalId: string,
    { mode }: FileStatInfo,
    runtimeGuard: TerminalRuntimeGuard | undefined
  ): { mode?: number } {
    return mode === undefined ||
      this.terminalService.getRemoteOs(terminalId, runtimeGuard, { filesystem: true }) === 'windows'
      ? {}
      : { mode }
  }

  async writeTextFile(terminalId: string, filePath: string, content: string): Promise<void> {
    const runtimeGuard = this.resolveFilesystemRuntimeGuard(
      terminalId,
      undefined,
      'text file write admission'
    )
    await this.terminalService.writeFile(
      terminalId,
      filePath,
      content,
      runtimeGuard
    )
  }

  async writeFileBase64(
    terminalId: string,
    filePath: string,
    contentBase64: string,
    options?: { maxBytes?: number }
  ): Promise<void> {
    if (typeof contentBase64 !== 'string') {
      throw new Error('contentBase64 must be a base64 string.')
    }
    const buffer = Buffer.from(contentBase64, 'base64')
    const maxBytes = Number.isFinite(options?.maxBytes) && (options?.maxBytes || 0) > 0
      ? Math.floor(options!.maxBytes as number)
      : DEFAULT_BASE64_MAX_BYTES
    if (buffer.length > maxBytes) {
      throw new Error(`Payload is too large (${buffer.length} bytes > ${maxBytes} bytes).`)
    }
    const runtimeGuard = this.resolveFilesystemRuntimeGuard(
      terminalId,
      undefined,
      'base64 file write admission'
    )
    await this.terminalService.writeFileBytes(
      terminalId,
      filePath,
      buffer,
      runtimeGuard
    )
  }

  async transferEntries(
    sourceTerminalId: string,
    sourcePaths: string[],
    targetTerminalId: string,
    targetDirPath: string,
    options?: {
      mode?: FileTransferMode
      overwrite?: boolean
      conflictStrategy?: FileTransferConflictStrategy
      /** Another name for the one source at the target. */
      targetName?: string
      chunkSize?: number
      transferId?: string
      /** Internal trust boundary: only explicit user-owned tasks may delegate credentials. */
      allowPeerDirect?: boolean
      /** Internal execution metadata; never accepted from renderer or model payloads. */
      sourceRuntimeGuard?: TerminalRuntimeGuard
      /** Internal execution metadata; never accepted from renderer or model payloads. */
      targetRuntimeGuard?: TerminalRuntimeGuard
      signal?: AbortSignal
      onProgress?: (progress: TransferEntriesProgress) => void
    }
  ): Promise<TransferEntriesResult> {
    const mode: FileTransferMode = options?.mode === 'move' ? 'move' : 'copy'
    const conflictStrategy = this.resolveConflictStrategy(options?.conflictStrategy, options?.overwrite)
    const overwrite = conflictStrategy === 'overwrite'
    const chunkSize = this.normalizeChunkSize(options?.chunkSize)
    const sourceList = sourcePaths
      .map((item) => (typeof item === 'string' ? item.trim() : ''))
      .filter((item) => item.length > 0)
    if (sourceList.length <= 0) {
      throw new Error('sourcePaths must contain at least one path.')
    }
    const targetName = options?.targetName
    if (targetName !== undefined) {
      if (sourceList.length > 1) {
        throw new Error('A target name needs exactly one source path.')
      }
      if (!targetName.trim() || targetName === '.' || targetName === '..' || /[\\/\0]/.test(targetName)) {
        throw new Error(`Invalid target name: ${JSON.stringify(targetName)}`)
      }
    }

    const signal = options?.signal
    const sourceRuntimeGuard = this.resolveFilesystemRuntimeGuard(
      sourceTerminalId,
      options?.sourceRuntimeGuard,
      'source file transfer admission'
    )
    const targetRuntimeGuard = this.resolveFilesystemRuntimeGuard(
      targetTerminalId,
      options?.targetRuntimeGuard,
      'target file transfer admission'
    )
    let mutationWasDispatched = false
    const ensureNotCancelled = (): void => {
      if (signal?.aborted) {
        throw createTransferCancelledError()
      }
      this.assertTransferRuntimeGuard(
        sourceRuntimeGuard,
        'source file transfer',
        mutationWasDispatched
      )
      this.assertTransferRuntimeGuard(
        targetRuntimeGuard,
        'target file transfer',
        mutationWasDispatched
      )
    }
    const markMutationDispatched = (): void => {
      mutationWasDispatched = true
    }

    ensureNotCancelled()
    const targetDirStat = await this.awaitWithCancellation(
      () =>
        this.terminalService.statFile(
          targetTerminalId,
          targetDirPath,
          targetRuntimeGuard
        ),
      signal
    )
    if (!targetDirStat.exists || !targetDirStat.isDirectory) {
      throw new Error(`Target directory does not exist: ${targetDirPath}`)
    }

    const sourceOs = this.terminalService.getRemoteOs(
      sourceTerminalId,
      sourceRuntimeGuard,
      { filesystem: true }
    )
    const targetOs = this.terminalService.getRemoteOs(
      targetTerminalId,
      targetRuntimeGuard,
      { filesystem: true }
    )
    const sourceType = this.terminalService.getTerminalType(
      sourceTerminalId,
      sourceRuntimeGuard
    )
    const targetType = this.terminalService.getTerminalType(
      targetTerminalId,
      targetRuntimeGuard
    )
    const sourceFileSystemIdentity = this.terminalService.getFileSystemIdentity(
      sourceTerminalId,
      sourceRuntimeGuard,
      { requireActive: true }
    )
    const targetFileSystemIdentity = this.terminalService.getFileSystemIdentity(
      targetTerminalId,
      targetRuntimeGuard,
      { requireActive: true }
    )
    const sameFileSystem = !!sourceFileSystemIdentity
      && !!targetFileSystemIdentity
      && sourceFileSystemIdentity === targetFileSystemIdentity
    const compareOs = sourceOs ?? targetOs

    const rootPlans: TransferRootPlan[] = []
    const targetPathSet = new Set<string>()
    const skippedLinks: string[] = []
    const seenSources = new Set<string>()
    for (const sourcePath of sourceList) {
      ensureNotCancelled()
      const resolvedSourcePath = await this.awaitWithCancellation(
        () =>
          this.terminalService.resolvePathForFileSystem(
            sourceTerminalId,
            sourcePath,
            sourceRuntimeGuard
          ),
        signal
      )
      const sourceKey = this.normalizePathForCompare(resolvedSourcePath, sourceOs)
      if (seenSources.has(sourceKey)) continue
      seenSources.add(sourceKey)

      const skippedBefore = skippedLinks.length
      const sourceNode = await this.buildTransferNode(
        sourceTerminalId,
        resolvedSourcePath,
        {
          ensureNotCancelled,
          signal,
          runtimeGuard: sourceRuntimeGuard,
          skippedLinks,
          openFolders: []
        }
      )
      if (!sourceNode) throw new Error(`Source path not found: ${sourcePath}`)
      const node = targetName === undefined ? sourceNode : { ...sourceNode, name: targetName }
      const targetPath = this.joinPathForOs(targetDirPath, node.name, targetOs)
      const resolvedTargetPath = await this.awaitWithCancellation(
        () =>
          this.terminalService.resolvePathForFileSystem(
            targetTerminalId,
            targetPath,
            targetRuntimeGuard
          ),
        signal
      )

      if (sameFileSystem && this.pathsEqual(resolvedSourcePath, resolvedTargetPath, compareOs)) {
        if (mode === 'move') {
          continue
        }
        if (conflictStrategy !== 'rename') {
          throw new Error(`Source and target are identical: ${resolvedSourcePath}`)
        }
      }
      if (conflictStrategy !== 'rename') {
        if (
          mode === 'move'
          && sameFileSystem
          && node.isDirectory
          && this.isSameOrDescendantPath(resolvedTargetPath, resolvedSourcePath, compareOs)
        ) {
          throw new Error(`Cannot move directory into itself or a descendant: ${resolvedSourcePath}`)
        }
      }

      const resolvedTarget = await this.resolveTransferTargetPath({
        targetTerminalId,
        targetDirPath,
        targetOs,
        node,
        initialResolvedTargetPath: resolvedTargetPath,
        conflictStrategy,
        reservedTargetKeys: targetPathSet,
        ensureNotCancelled,
        signal,
        targetRuntimeGuard
      })

      if (
        conflictStrategy === 'rename' &&
        sameFileSystem &&
        this.pathsEqual(resolvedSourcePath, resolvedTarget.targetPath, compareOs)
      ) {
        if (mode === 'copy') {
          throw new Error(`Source and target are identical: ${resolvedSourcePath}`)
        }
        continue
      }
      if (
        conflictStrategy === 'rename' &&
        mode === 'move'
        && sameFileSystem
        && node.isDirectory
        && this.isSameOrDescendantPath(resolvedTarget.targetPath, resolvedSourcePath, compareOs)
      ) {
        throw new Error(`Cannot move directory into itself or a descendant: ${resolvedSourcePath}`)
      }

      const targetKey = this.normalizePathForCompare(resolvedTarget.targetPath, targetOs)
      if (targetPathSet.has(targetKey)) {
        throw new Error(`Duplicate target path in transfer batch: ${resolvedTarget.targetPath}`)
      }
      targetPathSet.add(targetKey)

      rootPlans.push({
        sourcePath: resolvedSourcePath,
        targetPath: resolvedTarget.targetPath,
        targetAlreadyExisted: resolvedTarget.targetAlreadyExisted,
        replacesTarget: resolvedTarget.replacesTarget,
        keepsAttributes: resolvedTarget.keepsAttributes,
        node,
        keepsSource: skippedLinks.length > skippedBefore
      })
    }

    if (rootPlans.length <= 0) {
      return {
        mode,
        totalBytes: 0,
        transferredFiles: 0,
        totalFiles: 0,
        skippedLinks
      }
    }

    const totalBytes = rootPlans.reduce((sum, item) => sum + item.node.size, 0)
    const totalFiles = rootPlans.reduce((sum, item) => sum + item.node.fileCount, 0)
    const progressState = {
      bytesTransferred: 0,
      transferredFiles: 0
    }
    let reportedBytesHighWatermark = 0
    const notifyProgress = (eof: boolean): void => {
      const reportableBytes = eof
        ? progressState.bytesTransferred
        : Math.max(reportedBytesHighWatermark, progressState.bytesTransferred)
      reportedBytesHighWatermark = Math.max(reportedBytesHighWatermark, reportableBytes)
      options?.onProgress?.({
        transferId: options?.transferId,
        mode,
        bytesTransferred: reportableBytes,
        totalBytes,
        transferredFiles: progressState.transferredFiles,
        totalFiles,
        eof
      })
    }

    const sourceAccess = this.createPathAccess(sourceTerminalId, sourceRuntimeGuard)
    const targetAccess = this.createPathAccess(targetTerminalId, targetRuntimeGuard)
    const removeSource = (plan: TransferRootPlan): Promise<void> =>
      removeMovedSource({
        source: sourceAccess,
        sourcePath: plan.sourcePath,
        targetPath: plan.targetPath,
        targetExists: () => targetAccess.exists(plan.targetPath),
        signal
      })

    try {
      notifyProgress(false)
      const peerPlan = this.resolvePeerTransferPlan({
        allowPeerDirect: options?.allowPeerDirect === true,
        sourceTerminalId,
        targetTerminalId,
        sourceType,
        targetType,
        sourceOs,
        targetOs,
        sourceFileSystemIdentity,
        targetFileSystemIdentity,
        rootPlans
      })
      if (peerPlan) {
        ensureNotCancelled()
        const transferToPeer = async (targetPath: string): Promise<boolean> => {
          markMutationDispatched()
          const { status } = await this.terminalService.tryPeerFileTransfer(
            sourceTerminalId,
            peerPlan.sourcePath,
            targetTerminalId,
            targetPath,
            {
              expectedBytes: peerPlan.node.size,
              signal,
              isPrivate: peerPlan.keepsAttributes,
              onProgress: (currentFileBytes) => {
                progressState.bytesTransferred = Math.min(
                  peerPlan.node.size,
                  Math.max(0, Number(currentFileBytes) || 0)
                )
                notifyProgress(false)
              }
            },
            sourceRuntimeGuard,
            targetRuntimeGuard
          )
          return status === 'transferred'
        }
        const transferred = peerPlan.replacesTarget
          ? await replacePath({
              target: targetAccess,
              targetPath: peerPlan.targetPath,
              keepsAttributes: peerPlan.keepsAttributes,
              write: transferToPeer,
              sourcePath: peerPlan.sourcePath,
              sourceExists: () => sourceAccess.exists(peerPlan.sourcePath),
              onReplace: ensureNotCancelled,
              signal
            })
          : await transferToPeer(peerPlan.targetPath)
        if (transferred && !peerPlan.keepsAttributes && peerPlan.node.mode !== undefined) {
          // scp passes the rights of the source on, special bits too.
          await this.terminalService.restrictMode(
            targetTerminalId,
            peerPlan.targetPath,
            peerPlan.node.mode,
            targetRuntimeGuard
          )
        }
        if (transferred) {
          progressState.bytesTransferred = peerPlan.node.size
          progressState.transferredFiles = 1
          if (mode === 'move') {
            ensureNotCancelled()
            markMutationDispatched()
            await removeSource(peerPlan)
          }
          notifyProgress(true)
          return {
            mode,
            totalBytes,
            transferredFiles: 1,
            totalFiles,
            skippedLinks
          }
        }

        // Relay progress restarts from zero internally. The reporting high-water
        // mark above keeps the UI monotonic until the relay catches up.
        progressState.bytesTransferred = 0
      }

      for (const plan of rootPlans) {
        ensureNotCancelled()
        await this.copyTransferNode({
          sourceTerminalId,
          targetTerminalId,
          sourceType,
          targetType,
          targetOs,
          chunkSize,
          node: plan.node,
          targetPath: plan.targetPath,
          progressState,
          ensureNotCancelled,
          markMutationDispatched,
          sourceRuntimeGuard,
          targetRuntimeGuard,
          signal,
          overwrite,
          notifyProgress,
          sourceAccess,
          targetAccess
        })
      }

      if (mode === 'move') {
        ensureNotCancelled()
        for (const plan of rootPlans) {
          markMutationDispatched()
          if (!plan.keepsSource) await removeSource(plan)
        }
      }

      notifyProgress(true)
      return {
        mode,
        totalBytes,
        transferredFiles: progressState.transferredFiles,
        totalFiles,
        skippedLinks
      }
    } catch (error) {
      if (signal?.aborted || isAbortLikeError(error) || isFileSystemTransferCancelledError(error)) {
        throw createTransferCancelledError(error instanceof LeftBehindError ? error.leftBehind : undefined)
      }
      throw error
    }
  }

  private resolveFilesystemRuntimeGuard(
    terminalId: string,
    suppliedGuard: TerminalRuntimeGuard | undefined,
    operation: string
  ): TerminalRuntimeGuard | undefined {
    const getFilesystemRuntime = (this.terminalService as Partial<
      Pick<TerminalService, 'getTerminalFilesystemRuntime'>
    >).getTerminalFilesystemRuntime
    if (typeof getFilesystemRuntime === 'function') {
      return getFilesystemRuntime.call(
        this.terminalService,
        terminalId,
        suppliedGuard,
        operation
      ).runtimeGuard
    }

    const assertRuntimeGuard = (this.terminalService as Partial<
      Pick<TerminalService, 'assertTerminalRuntimeGuard'>
    >).assertTerminalRuntimeGuard
    if (suppliedGuard) {
      assertRuntimeGuard?.call(
        this.terminalService,
        suppliedGuard,
        operation
      )
      return suppliedGuard
    }

    const createRuntimeGuard = (this.terminalService as Partial<
      Pick<TerminalService, 'createTerminalRuntimeGuard'>
    >).createTerminalRuntimeGuard
    return typeof createRuntimeGuard === 'function'
      ? createRuntimeGuard.call(this.terminalService, terminalId)
      : undefined
  }

  private assertTransferRuntimeGuard(
    guard: TerminalRuntimeGuard | undefined,
    operation: string,
    mutationWasDispatched: boolean
  ): void {
    if (!guard) return
    try {
      const assertFilesystemGuard = (this.terminalService as Partial<
        Pick<TerminalService, 'assertTerminalFilesystemRuntimeGuard'>
      >).assertTerminalFilesystemRuntimeGuard
      if (typeof assertFilesystemGuard === 'function') {
        assertFilesystemGuard.call(
          this.terminalService,
          guard,
          operation,
          {
            mutation: mutationWasDispatched,
            operationWasDispatched: mutationWasDispatched
          }
        )
      } else {
        this.terminalService.assertTerminalRuntimeGuard(guard, operation)
      }
    } catch (error) {
      if (mutationWasDispatched) {
        throw new TerminalRuntimeChangedError(
          guard.terminalId,
          true,
          operation,
          { operationWasDispatched: true }
        )
      }
      throw error
    }
  }

  private resolvePeerTransferPlan(input: {
    allowPeerDirect: boolean
    sourceTerminalId: string
    targetTerminalId: string
    sourceType: string
    targetType: string
    sourceOs: 'unix' | 'windows' | undefined
    targetOs: 'unix' | 'windows' | undefined
    sourceFileSystemIdentity: string | null
    targetFileSystemIdentity: string | null
    rootPlans: TransferRootPlan[]
  }): TransferRootPlan | null {
    if (
      !input.allowPeerDirect ||
      input.sourceTerminalId === input.targetTerminalId ||
      input.sourceType !== 'ssh' ||
      input.targetType !== 'ssh' ||
      input.sourceOs !== 'unix' ||
      input.targetOs !== 'unix' ||
      !input.sourceFileSystemIdentity ||
      !input.targetFileSystemIdentity ||
      input.sourceFileSystemIdentity === input.targetFileSystemIdentity ||
      input.rootPlans.length !== 1
    ) {
      return null
    }

    const [plan] = input.rootPlans
    if (
      !plan ||
      plan.node.isDirectory ||
      plan.node.fileCount !== 1 ||
      plan.node.size <= DIRECT_SSH_TRANSFER_MIN_BYTES
    ) {
      return null
    }
    return plan
  }

  private resolveConflictStrategy(
    strategy: FileTransferConflictStrategy | undefined,
    overwrite: boolean | undefined
  ): FileTransferConflictStrategy {
    if (strategy === 'rename' || strategy === 'overwrite' || strategy === 'error') {
      return strategy
    }
    return overwrite === true ? 'overwrite' : 'error'
  }

  private async resolveTransferTargetPath(params: {
    targetTerminalId: string
    targetDirPath: string
    targetOs: 'unix' | 'windows' | undefined
    node: TransferNode
    initialResolvedTargetPath: string
    conflictStrategy: FileTransferConflictStrategy
    reservedTargetKeys: Set<string>
    ensureNotCancelled: () => void
    signal?: AbortSignal
    targetRuntimeGuard?: TerminalRuntimeGuard
  }): Promise<ResolveTransferTargetPathResult> {
    const {
      targetTerminalId,
      targetDirPath,
      targetOs,
      node,
      initialResolvedTargetPath,
      conflictStrategy,
      reservedTargetKeys,
      ensureNotCancelled,
      signal,
      targetRuntimeGuard
    } = params
    ensureNotCancelled()
    const initialTargetStat = await this.awaitWithCancellation(
      () =>
        this.terminalService.statFile(
          targetTerminalId,
          initialResolvedTargetPath,
          targetRuntimeGuard
        ),
      signal
    )
    const initialTargetKey = this.normalizePathForCompare(initialResolvedTargetPath, targetOs)
    const initialTargetReserved = reservedTargetKeys.has(initialTargetKey)

    if (conflictStrategy !== 'rename') {
      if (initialTargetReserved) {
        throw new Error(`Duplicate target path in transfer batch: ${initialResolvedTargetPath}`)
      }
      if (isOccupied(initialTargetStat) && conflictStrategy !== 'overwrite') {
        throw new Error(`Target path already exists: ${initialResolvedTargetPath}`)
      }
      return {
        targetPath: initialResolvedTargetPath,
        targetAlreadyExisted: isOccupied(initialTargetStat),
        replacesTarget:
          isOccupied(initialTargetStat) &&
          conflictStrategy === 'overwrite' &&
          !(node.isDirectory && initialTargetStat.isDirectory),
        keepsAttributes: keepsAttributes(node, initialTargetStat, targetOs)
      }
    }

    if (!isOccupied(initialTargetStat) && !initialTargetReserved) {
      return {
        targetPath: initialResolvedTargetPath,
        targetAlreadyExisted: false,
        replacesTarget: false,
        keepsAttributes: false
      }
    }

    const duplicateName = this.parseDuplicateName(node.name)
    for (let index = duplicateName.nextIndex; index < duplicateName.nextIndex + DUPLICATE_NAME_SEARCH_LIMIT; index += 1) {
      ensureNotCancelled()
      const candidateName = `${duplicateName.baseName} (${index})${duplicateName.extension}`
      const candidatePath = this.joinPathForOs(targetDirPath, candidateName, targetOs)
      const resolvedCandidatePath = await this.awaitWithCancellation(
        () =>
          this.terminalService.resolvePathForFileSystem(
            targetTerminalId,
            candidatePath,
            targetRuntimeGuard
          ),
        signal
      )
      const candidateKey = this.normalizePathForCompare(resolvedCandidatePath, targetOs)
      if (reservedTargetKeys.has(candidateKey)) {
        continue
      }
      const candidateStat = await this.awaitWithCancellation(
        () =>
          this.terminalService.statFile(
            targetTerminalId,
            resolvedCandidatePath,
            targetRuntimeGuard
          ),
        signal
      )
      if (!isOccupied(candidateStat)) {
        return {
          targetPath: resolvedCandidatePath,
          targetAlreadyExisted: false,
          replacesTarget: false,
        keepsAttributes: false
        }
      }
    }

    throw new Error(`Unable to find an available duplicate name for: ${node.name}`)
  }

  private parseDuplicateName(fileName: string): {
    baseName: string
    extension: string
    nextIndex: number
  } {
    const extension = extname(fileName)
    const stem = extension ? fileName.slice(0, -extension.length) : fileName
    const match = stem.match(/^(.*) \((\d+)\)$/)
    if (match && match[1] && match[2]) {
      const parsed = Number.parseInt(match[2], 10)
      return {
        baseName: match[1],
        extension,
        nextIndex: Number.isSafeInteger(parsed) && parsed >= 1 && parsed < MAX_SAFE_DUPLICATE_START_INDEX
          ? parsed + 1
          : 1
      }
    }
    return {
      baseName: stem,
      extension,
      nextIndex: 1
    }
  }

  private copyTransferNode(params: CopyTransferNodeOptions): Promise<void> {
    return namingPath(params.node.sourcePath, () => this.copyTransferNodeContent(params))
  }

  private async copyTransferNodeContent(params: CopyTransferNodeOptions): Promise<void> {
    const {
      sourceTerminalId,
      targetTerminalId,
      sourceType,
      targetType,
      targetOs,
      chunkSize,
      node,
      targetPath,
      progressState,
      ensureNotCancelled,
      markMutationDispatched,
      sourceRuntimeGuard,
      targetRuntimeGuard,
      signal,
      overwrite,
      notifyProgress,
      sourceAccess,
      targetAccess
    } = params

    ensureNotCancelled()

    const existing = overwrite
      ? await this.terminalService.statFile(targetTerminalId, targetPath, targetRuntimeGuard)
      : undefined
    if (existing && isOccupied(existing) && !(node.isDirectory && existing.isDirectory)) {
      const isPrepared = keepsAttributes(node, existing, targetOs)
      await replacePath({
        target: targetAccess,
        targetPath,
        keepsAttributes: isPrepared,
        write: async (replacementPath) => {
          await this.copyTransferNode({
            ...params,
            targetPath: replacementPath,
            overwrite: false,
            isPrepared
          })
          return true
        },
        sourcePath: node.sourcePath,
        sourceExists: () => sourceAccess.exists(node.sourcePath),
        onReplace: ensureNotCancelled,
        signal
      })
      return
    }

    const isNew = !existing?.exists && !params.isPrepared
    const mode = targetOs === 'windows' ? undefined : node.mode
    if (node.isDirectory) {
      if (isNew) {
        markMutationDispatched()
        await this.terminalService.createDirectory(
          targetTerminalId,
          targetPath,
          targetRuntimeGuard,
          mode === undefined ? undefined : mode | OWNER_FOLDER_RIGHTS
        )
      }
      for (const child of node.children) {
        const childTargetPath = this.joinPathForOs(targetPath, child.name, targetOs)
        await this.copyTransferNode({
          ...params,
          node: child,
          targetPath: childTargetPath,
          isPrepared: false
        })
      }
      if (isNew && mode !== undefined && (mode & OWNER_FOLDER_RIGHTS) !== OWNER_FOLDER_RIGHTS) {
        await this.terminalService.restrictMode(targetTerminalId, targetPath, mode, targetRuntimeGuard)
      }
      return
    }

    if (isNew && mode !== undefined) {
      // As cp does: with these rights from the start, limited by the umask there, it is never more readable than its
      // source, whatever becomes of the copy.
      markMutationDispatched()
      await this.terminalService.createFile(
        targetTerminalId,
        targetPath,
        targetRuntimeGuard,
        mode | OWNER_WRITE
      )
    }
    await this.copyFileBetweenTerminals({
      sourceTerminalId,
      sourceType,
      sourcePath: node.sourcePath,
      targetTerminalId,
      targetType,
      targetPath,
      chunkSize,
      fileSize: node.size,
      ensureNotCancelled,
      markMutationDispatched,
      sourceRuntimeGuard,
      targetRuntimeGuard,
      signal,
      onChunkWritten: (bytesWritten) => {
        progressState.bytesTransferred += bytesWritten
        notifyProgress(false)
      }
    })
    if (isNew && mode !== undefined && (mode & OWNER_WRITE) === 0) {
      await this.terminalService.restrictMode(targetTerminalId, targetPath, mode, targetRuntimeGuard)
    }

    progressState.transferredFiles += 1
    notifyProgress(false)
  }

  /** Not cancellable: a replacement that has begun is finished or undone. */
  private createPathAccess(
    terminalId: string,
    runtimeGuard: TerminalRuntimeGuard | undefined
  ): PathAccess {
    return {
      exists: async (path) =>
        (await this.terminalService.statFile(terminalId, path, runtimeGuard)).exists,
      rename: (from, to) =>
        this.terminalService.renamePath(terminalId, from, to, runtimeGuard),
      remove: (path) =>
        this.terminalService.deletePath(terminalId, path, { recursive: true }, runtimeGuard),
      createPrivateFile: (path) =>
        this.terminalService.createFile(terminalId, path, runtimeGuard, 0o600),
      takeOverAttributes: (from, to) =>
        this.terminalService.takeOverFileAttributes(terminalId, from, to, runtimeGuard)
    }
  }

  private async copyFileBetweenTerminals(params: {
    sourceTerminalId: string
    sourceType: string
    sourcePath: string
    targetTerminalId: string
    targetType: string
    targetPath: string
    chunkSize: number
    fileSize: number
    ensureNotCancelled: () => void
    markMutationDispatched: () => void
    sourceRuntimeGuard?: TerminalRuntimeGuard
    targetRuntimeGuard?: TerminalRuntimeGuard
    signal?: AbortSignal
    onChunkWritten: (bytesWritten: number) => void
  }): Promise<void> {
    const {
      sourceTerminalId,
      sourceType,
      sourcePath,
      targetTerminalId,
      targetType,
      targetPath,
      chunkSize,
      fileSize,
      ensureNotCancelled,
      markMutationDispatched,
      sourceRuntimeGuard,
      targetRuntimeGuard,
      signal,
      onChunkWritten
    } = params

    if (fileSize <= 0) {
      markMutationDispatched()
      await this.awaitWithCancellation(
        () =>
          this.terminalService.writeFileChunk(
            targetTerminalId,
            targetPath,
            0,
            Buffer.alloc(0),
            { truncate: true, close: true },
            targetRuntimeGuard
          ),
        signal
      )
      return
    }

    if (sourceType === 'local' && (targetType === 'ssh' || targetType === 'local')) {
      let lastTransferred = 0
      markMutationDispatched()
      const uploaded = await this.awaitWithCancellation(
        () => this.terminalService.uploadFileFromLocalPath(
          targetTerminalId,
          sourcePath,
          targetPath,
          {
            signal,
            onProgress: (progress) => {
              const current = Math.max(0, Number(progress.bytesTransferred) || 0)
              const delta = Math.max(0, current - lastTransferred)
              lastTransferred = current
              if (delta > 0) {
                onChunkWritten(delta)
              }
            }
          },
          targetRuntimeGuard
        ),
        signal
      )
      ensureNotCancelled()
      if (uploaded) {
        if (uploaded.totalBytes > lastTransferred) {
          onChunkWritten(uploaded.totalBytes - lastTransferred)
        }
        return
      }
    }

    if (sourceType === 'ssh' && targetType === 'local') {
      let lastTransferred = 0
      markMutationDispatched()
      const downloaded = await this.awaitWithCancellation(
        () => this.terminalService.downloadFileToLocalPath(
          sourceTerminalId,
          sourcePath,
          targetPath,
          {
            signal,
            onProgress: (progress) => {
              const current = Math.max(0, Number(progress.bytesTransferred) || 0)
              const delta = Math.max(0, current - lastTransferred)
              lastTransferred = current
              if (delta > 0) {
                onChunkWritten(delta)
              }
            }
          },
          sourceRuntimeGuard
        ),
        signal
      )
      ensureNotCancelled()
      if (downloaded) {
        if (downloaded.totalBytes > lastTransferred) {
          onChunkWritten(downloaded.totalBytes - lastTransferred)
        }
        return
      }
    }

    let offset = 0
    let totalSizeHint: number | undefined = fileSize
    while (true) {
      ensureNotCancelled()
      const chunk: ReadFileChunkResult = await this.awaitWithCancellation(
        () => this.terminalService.readFileChunk(
          sourceTerminalId,
          sourcePath,
          offset,
          chunkSize,
          totalSizeHint !== undefined ? { totalSizeHint } : undefined,
          sourceRuntimeGuard
        ),
        signal
      )
      totalSizeHint = chunk.totalSize

      if (chunk.bytesRead > 0) {
        markMutationDispatched()
        await this.awaitWithCancellation(
          () => this.terminalService.writeFileChunk(
            targetTerminalId,
            targetPath,
            offset,
            chunk.chunk,
            {
              truncate: offset === 0,
              close: chunk.eof
            },
            targetRuntimeGuard
          ),
          signal
        )
        onChunkWritten(chunk.bytesRead)
      }

      offset = chunk.nextOffset
      if (chunk.eof) {
        break
      }
      if (chunk.bytesRead <= 0) {
        throw new Error(`Unexpected zero-length chunk while copying file: ${sourcePath}`)
      }
    }
  }

  private async awaitWithCancellation<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) {
      throw createTransferCancelledError()
    }
    const promise = operation()
    if (!signal) {
      return await promise
    }

    return await new Promise<T>((resolve, reject) => {
      let settled = false
      const settle = (callback: () => void): void => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', onAbort)
        callback()
      }
      const onAbort = (): void => {
        settle(() => reject(createTransferCancelledError()))
      }

      signal.addEventListener('abort', onAbort, { once: true })
      promise.then(
        (value) => settle(() => resolve(value)),
        (error) => settle(() => reject(error))
      )
    })
  }

  private async buildTransferNode(
    terminalId: string,
    sourcePath: string,
    options: {
      ensureNotCancelled: () => void
      signal?: AbortSignal
      runtimeGuard?: TerminalRuntimeGuard
      skippedLinks: string[]
      /** The folders around this path, by their real paths: a link to one of them would never end. */
      openFolders: readonly string[]
    },
    realPath = sourcePath
  ): Promise<TransferNode | undefined> {
    // NOTE: This method recursively scans the full directory tree into memory before
    // any bytes are transferred. This trade-off allows totalFiles/totalBytes to be known
    // upfront for accurate progress reporting. For very large directories the discovery
    // phase may take noticeable time before transfer begins.
    options.ensureNotCancelled()
    const stat = await namingPath(sourcePath, () =>
      this.awaitWithCancellation(
        () =>
          this.terminalService.statFile(
            terminalId,
            sourcePath,
            options.runtimeGuard
          ),
        options.signal
      )
    )
    if (!stat.exists) {
      throw new Error(`Source path not found: ${sourcePath}`)
    }
    options.ensureNotCancelled()

    const osType = this.terminalService.getRemoteOs(
      terminalId,
      options.runtimeGuard,
      { filesystem: true }
    )
    const name = this.basenamePathForOs(sourcePath, osType)
    if (!name) {
      throw new Error(`Invalid source path: ${sourcePath}`)
    }

    const mode =
      osType !== 'windows' && stat.mode !== undefined ? { mode: stat.mode } : {}
    if (!stat.isDirectory) {
      // Prefer the size from stat to avoid a redundant readFileChunk round-trip.
      const size = stat.size !== undefined
        ? Math.max(0, Number(stat.size) || 0)
        : await this.resolveFileSize(terminalId, sourcePath, options)
      return {
        sourcePath,
        name,
        isDirectory: false,
        size,
        ...mode,
        fileCount: 1,
        children: []
      }
    }

    const folder = stat.realPath ?? realPath
    if (options.openFolders.includes(folder)) {
      options.skippedLinks.push(sourcePath)
      return undefined
    }
    const openFolders = [...options.openFolders, folder]
    const listed = await namingPath(sourcePath, () =>
      this.awaitWithCancellation(
        () =>
          this.terminalService.listDirectory(
            terminalId,
            sourcePath,
            options.runtimeGuard
          ),
        options.signal
      )
    )
    options.ensureNotCancelled()
    const children: TransferNode[] = []
    for (const entry of listed.entries) {
      options.ensureNotCancelled()
      if (entry.isDirectory) {
        const child = await this.buildTransferNode(
          terminalId,
          entry.path,
          { ...options, openFolders },
          this.joinPathForOs(folder, entry.name, osType)
        )
        if (child) children.push(child)
        continue
      }
      if (entry.isSymbolicLink) {
        // What a link itself has, size and rights, says nothing about what is copied.
        const linked = await namingPath(entry.path, () =>
          this.terminalService.statFile(terminalId, entry.path, options.runtimeGuard)
        )
        const child = linked.exists
          ? await this.buildTransferNode(terminalId, entry.path, { ...options, openFolders })
          : undefined
        if (child) children.push(child)
        else if (!linked.exists) options.skippedLinks.push(entry.path)
        continue
      }
      const childMode = entry.mode === undefined ? undefined : Number.parseInt(entry.mode, 8)
      children.push({
        sourcePath: entry.path,
        name: entry.name,
        isDirectory: false,
        size: Math.max(0, Number(entry.size) || 0),
        ...(osType !== 'windows' && childMode !== undefined ? { mode: childMode } : {}),
        fileCount: 1,
        children: []
      })
    }
    const size = children.reduce((sum, child) => sum + child.size, 0)
    const fileCount = children.reduce((sum, child) => sum + child.fileCount, 0)
    return {
      sourcePath,
      name,
      isDirectory: true,
      size,
      ...mode,
      fileCount,
      children
    }
  }

  private async resolveFileSize(
    terminalId: string,
    filePath: string,
    options?: {
      ensureNotCancelled?: () => void
      signal?: AbortSignal
      runtimeGuard?: TerminalRuntimeGuard
    }
  ): Promise<number> {
    options?.ensureNotCancelled?.()
    const probe = await this.awaitWithCancellation(
      () =>
        this.terminalService.readFileChunk(
          terminalId,
          filePath,
          0,
          1,
          undefined,
          options?.runtimeGuard
        ),
      options?.signal
    )
    options?.ensureNotCancelled?.()
    return Math.max(0, Number(probe.totalSize) || 0)
  }

  private joinPathForOs(basePath: string, childName: string, osType: 'unix' | 'windows' | undefined): string {
    const leaf = childName.replace(/^[\\/]+/, '')
    if (!basePath || basePath === '.') return leaf
    if (osType === 'windows') {
      if (/^[A-Za-z]:\\$/.test(basePath)) return `${basePath}${leaf}`
      const trimmedBase = basePath.replace(/[\\/]+$/, '')
      if (/^[A-Za-z]:$/.test(trimmedBase)) return `${trimmedBase}\\${leaf}`
      return `${trimmedBase}\\${leaf}`
    }
    if (basePath === '/') return `/${leaf}`
    return `${basePath.replace(/\/+$/, '')}/${leaf}`
  }

  private basenamePathForOs(inputPath: string, osType: 'unix' | 'windows' | undefined): string {
    const normalized = inputPath.trim()
    if (!normalized || normalized === '/') return ''

    if (osType === 'windows') {
      const withoutTail = normalized.replace(/[\\/]+$/, '')
      const parts = withoutTail.split(/[\\/]+/)
      const name = parts[parts.length - 1] || ''
      if (/^[A-Za-z]:$/.test(name)) return ''
      return name
    }

    const withoutTail = normalized.replace(/\/+$/, '')
    const index = withoutTail.lastIndexOf('/')
    if (index < 0) return withoutTail
    return withoutTail.slice(index + 1)
  }

  private normalizePathForCompare(inputPath: string, osType: 'unix' | 'windows' | undefined): string {
    const treatAsWindows = osType === 'windows'
      || (osType === undefined && (/^[A-Za-z]:[\\/]/.test(inputPath) || inputPath.includes('\\')))
    if (treatAsWindows) {
      return inputPath.replace(/\//g, '\\').replace(/[\\]+$/, '').toLowerCase()
    }
    return inputPath.replace(/[\/]+$/, '') || '/'
  }

  private pathsEqual(left: string, right: string, osType: 'unix' | 'windows' | undefined): boolean {
    return this.normalizePathForCompare(left, osType) === this.normalizePathForCompare(right, osType)
  }

  private isSameOrDescendantPath(
    candidatePath: string,
    sourcePath: string,
    osType: 'unix' | 'windows' | undefined
  ): boolean {
    const normalizedCandidate = this.normalizePathForCompare(candidatePath, osType)
    const normalizedSource = this.normalizePathForCompare(sourcePath, osType)
    if (normalizedCandidate === normalizedSource) return true
    const separator = osType === 'windows' ? '\\' : '/'
    return normalizedCandidate.startsWith(`${normalizedSource}${separator}`)
  }

  private normalizeChunkSize(chunkSize: number | undefined): number {
    if (!Number.isFinite(chunkSize) || (chunkSize || 0) <= 0) {
      return DEFAULT_TRANSFER_CHUNK_SIZE
    }
    const parsed = Math.floor(chunkSize as number)
    return Math.max(MIN_TRANSFER_CHUNK_SIZE, Math.min(parsed, MAX_TRANSFER_CHUNK_SIZE))
  }

  private resolvePositiveMaxBytes(maxBytes: number | undefined, fallback: number): number {
    if (!Number.isFinite(maxBytes) || (maxBytes || 0) <= 0) {
      return fallback
    }
    return Math.max(1, Math.floor(maxBytes as number))
  }

  private guessMimeType(filePath: string): string {
    const ext = extname(filePath).toLowerCase()
    switch (ext) {
      case '.png':
        return 'image/png'
      case '.jpg':
      case '.jpeg':
        return 'image/jpeg'
      case '.gif':
        return 'image/gif'
      case '.webp':
        return 'image/webp'
      case '.bmp':
        return 'image/bmp'
      case '.ico':
        return 'image/x-icon'
      case '.svg':
        return 'image/svg+xml'
      case '.avif':
        return 'image/avif'
      case '.pdf':
        return 'application/pdf'
      case '.json':
        return 'application/json'
      case '.md':
      case '.txt':
      case '.log':
      case '.yaml':
      case '.yml':
      case '.xml':
      case '.csv':
      case '.ini':
      case '.env':
      case '.js':
      case '.ts':
      case '.tsx':
      case '.jsx':
      case '.go':
      case '.py':
      case '.rs':
      case '.java':
      case '.c':
      case '.cpp':
      case '.h':
      case '.hpp':
      case '.sh':
      case '.zsh':
        return 'text/plain; charset=utf-8'
      default:
        return 'application/octet-stream'
    }
  }

  private isLikelyBinary(filePath: string, bytes: Uint8Array): boolean {
    const ext = extname(filePath).toLowerCase()
    if (['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico', '.svg', '.avif', '.pdf', '.zip', '.tar', '.gz', '.7z', '.exe', '.bin'].includes(ext)) {
      return true
    }
    if (this.detectUtf16Encoding(bytes)) {
      return false
    }
    if (bytes.length === 0) return false
    const sampleSize = Math.min(4096, bytes.length)
    let nonPrintableCount = 0
    for (let i = 0; i < sampleSize; i += 1) {
      const value = bytes[i]
      if (value === 0) return true
      if (value < 9 || (value > 13 && value < 32)) {
        nonPrintableCount += 1
      }
    }
    return nonPrintableCount / sampleSize > 0.3
  }

  private decodeTextBytes(bytes: Uint8Array): string {
    const utf16Encoding = this.detectUtf16Encoding(bytes)
    if (utf16Encoding === 'utf16le') {
      const hasBom = bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe
      const payload = hasBom ? bytes.subarray(2) : bytes
      const evenLength = payload.length - (payload.length % 2)
      return Buffer.from(payload.subarray(0, evenLength)).toString('utf16le')
    }
    if (utf16Encoding === 'utf16be') {
      const hasBom = bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff
      const payload = hasBom ? bytes.subarray(2) : bytes
      const evenLength = payload.length - (payload.length % 2)
      const swapped = Buffer.allocUnsafe(evenLength)
      for (let i = 0; i < evenLength; i += 2) {
        swapped[i] = payload[i + 1]
        swapped[i + 1] = payload[i]
      }
      return swapped.toString('utf16le')
    }
    if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
      return Buffer.from(bytes.subarray(3)).toString('utf8')
    }
    return Buffer.from(bytes).toString('utf8')
  }

  private detectUtf16Encoding(bytes: Uint8Array): 'utf16le' | 'utf16be' | null {
    if (bytes.length >= 2) {
      if (bytes[0] === 0xff && bytes[1] === 0xfe) {
        return 'utf16le'
      }
      if (bytes[0] === 0xfe && bytes[1] === 0xff) {
        return 'utf16be'
      }
    }

    // Heuristic for BOM-less UTF-16 text (common for Windows-generated files).
    const sampleSize = Math.min(512, bytes.length - (bytes.length % 2))
    if (sampleSize < 4) {
      return null
    }
    const pairCount = sampleSize / 2
    let evenZero = 0
    let oddZero = 0
    let evenTextLike = 0
    let oddTextLike = 0
    for (let i = 0; i < sampleSize; i += 2) {
      const even = bytes[i]
      const odd = bytes[i + 1]
      if (even === 0) {
        evenZero += 1
      }
      if (odd === 0) {
        oddZero += 1
      }
      if (this.isAsciiTextLikeByte(even)) {
        evenTextLike += 1
      }
      if (this.isAsciiTextLikeByte(odd)) {
        oddTextLike += 1
      }
    }
    const evenZeroRatio = evenZero / pairCount
    const oddZeroRatio = oddZero / pairCount
    const evenTextLikeRatio = evenTextLike / pairCount
    const oddTextLikeRatio = oddTextLike / pairCount
    if (oddZeroRatio > 0.3 && evenZeroRatio < 0.1 && evenTextLikeRatio > 0.6) {
      return 'utf16le'
    }
    if (evenZeroRatio > 0.3 && oddZeroRatio < 0.1 && oddTextLikeRatio > 0.6) {
      return 'utf16be'
    }
    return null
  }

  private isAsciiTextLikeByte(value: number): boolean {
    return value === 9 || value === 10 || value === 13 || (value >= 32 && value <= 126)
  }
}
