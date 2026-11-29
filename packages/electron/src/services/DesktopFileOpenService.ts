import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import {
  FILE_DOWNLOAD_TOO_LARGE_CODE,
  REMOTE_OPEN_MAX_BYTES,
  type DesktopFileOpenErrorCode,
} from '@gyshell/shared'
import type { FileSystemService } from '../../../backend/src/services/FileSystemService'
import type { TerminalService } from '../../../backend/src/services/TerminalService'

/** `code` says why it failed for the UI to word it; `error` is the English detail. */
export type DesktopFileOpenResult =
  | { ok: true }
  | { ok: false; error: string; code?: DesktopFileOpenErrorCode }

/** The Electron `shell` calls this service needs; injected so it can be tested without Electron. */
export interface DesktopShell {
  /** Resolves to an error message, or '' on success (Electron `shell.openPath`). */
  openPath: (fullPath: string) => Promise<string>
  showItemInFolder: (fullPath: string) => void
}

export interface DesktopFileOpenServiceOptions {
  terminalService: Pick<TerminalService, 'getFileSystemIdentity'>
  fileSystemService: Pick<FileSystemService, 'statPath' | 'downloadToLocalFile'>
  shell: DesktopShell
  /** Folder for local copies of remote files opened with a local app. */
  remoteCopyRoot: string
}

export { REMOTE_OPEN_MAX_BYTES }

const LOCAL_FILE_SYSTEM_IDENTITY = 'local://default'
const REMOTE_COPY_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000
/** A download for "open with the default app" that takes longer is given up. */
const REMOTE_OPEN_TIMEOUT_MS = 10 * 60 * 1000

const shortHash = (value: string): string =>
  createHash('sha1').update(value).digest('hex').slice(0, 12)

const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i

/** The remote file's name, made valid as a local file name on every OS. */
export const safeLocalFileName = (remotePath: string): string => {
  const name = (remotePath.split(/[\\/]/).pop() || '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .trim()
    .replace(/[. ]+$/, '')
  if (!name) return 'file'
  return WINDOWS_RESERVED_NAME.test(name) ? `_${name}` : name
}

const errorMessage = (error: unknown): string =>
  error instanceof Error && error.message ? error.message : String(error)

/** A failure the UI words by its code. */
class DesktopFileOpenError extends Error {
  constructor(readonly code: DesktopFileOpenErrorCode, message: string) {
    super(message)
  }
}

const failure = (error: unknown): DesktopFileOpenResult =>
  error instanceof DesktopFileOpenError
    ? { ok: false, error: error.message, code: error.code }
    : { ok: false, error: errorMessage(error) }

/**
 * Opens terminal files with GyShell's own OS: local files directly, remote
 * (SSH) files as a downloaded read-only copy under `remoteCopyRoot`.
 */
export class DesktopFileOpenService {
  private readonly downloadsByLocalPath = new Map<string, Promise<string>>()
  private initialPrune: Promise<void> | null = null

  constructor(private readonly options: DesktopFileOpenServiceOptions) {}

  async openWithSystem(terminalId: string, filePath: string): Promise<DesktopFileOpenResult> {
    try {
      const stat = await this.options.fileSystemService.statPath(terminalId, filePath)
      if (!stat.exists) {
        throw new DesktopFileOpenError('notFound', `File not found: ${stat.path}`)
      }

      let localPath = stat.path
      if (!this.isLocal(terminalId)) {
        if (stat.isDirectory) {
          throw new DesktopFileOpenError('remoteFolder', 'Remote folders cannot be opened with a local app.')
        }
        if ((stat.size ?? 0) > REMOTE_OPEN_MAX_BYTES) {
          throw new DesktopFileOpenError('tooLarge', `The file is larger than ${REMOTE_OPEN_MAX_BYTES} bytes.`)
        }
        localPath = await this.downloadRemoteCopy(terminalId, stat.path)
      }

      const openError = await this.options.shell.openPath(localPath)
      return openError ? { ok: false, error: openError } : { ok: true }
    } catch (error) {
      return failure(error)
    }
  }

  async revealInOS(terminalId: string, filePath: string): Promise<DesktopFileOpenResult> {
    try {
      if (!this.isLocal(terminalId)) {
        throw new DesktopFileOpenError('notLocal', 'Only files on this computer can be shown in the file manager.')
      }
      const stat = await this.options.fileSystemService.statPath(terminalId, filePath)
      if (!stat.exists) {
        throw new DesktopFileOpenError('notFound', `File not found: ${stat.path}`)
      }
      this.options.shell.showItemInFolder(path.normalize(stat.path))
      return { ok: true }
    } catch (error) {
      return failure(error)
    }
  }

  /** Removes local copies of remote files older than a week. Best-effort. */
  async pruneRemoteCopies(now = Date.now()): Promise<void> {
    const root = this.options.remoteCopyRoot
    const machineDirs = await fs.readdir(root).catch(() => [] as string[])
    for (const machineDir of machineDirs) {
      const machinePath = path.join(root, machineDir)
      const folderDirs = await fs.readdir(machinePath).catch(() => [] as string[])
      for (const folderDir of folderDirs) {
        const folderPath = path.join(machinePath, folderDir)
        const files = await fs.readdir(folderPath).catch(() => [] as string[])
        for (const file of files) {
          const filePath = path.join(folderPath, file)
          const stat = await fs.stat(filePath).catch(() => null)
          if (stat && now - stat.mtimeMs > REMOTE_COPY_MAX_AGE_MS) {
            await fs.rm(filePath, { force: true, recursive: true }).catch(() => undefined)
          }
        }
        await fs.rmdir(folderPath).catch(() => undefined)
      }
      await fs.rmdir(machinePath).catch(() => undefined)
    }
  }

  private isLocal(terminalId: string): boolean {
    return this.options.terminalService.getFileSystemIdentity(terminalId) === LOCAL_FILE_SYSTEM_IDENTITY
  }

  /**
   * One stable copy per remote file: `<root>/<machine>/<file>/<name>`, where
   * `<file>` hashes the full remote path. It is replaced on every open and
   * made read-only, since edits to it never reach the remote file. Opens of
   * the same file share one download.
   */
  private async downloadRemoteCopy(terminalId: string, remotePath: string): Promise<string> {
    // old copies are pruned once, before the first download can create folders
    this.initialPrune ??= this.pruneRemoteCopies().catch(() => undefined)
    await this.initialPrune

    const identity = this.options.terminalService.getFileSystemIdentity(terminalId) || terminalId
    const folder = path.join(this.options.remoteCopyRoot, shortHash(identity), shortHash(remotePath))
    const localPath = path.join(folder, safeLocalFileName(remotePath))

    const pending = this.downloadsByLocalPath.get(localPath)
    if (pending) return await pending
    const download = (async () => {
      await fs.mkdir(folder, { recursive: true })
      // the previous copy is read-only: remove it rather than overwrite it
      await fs.rm(localPath, { force: true })
      const signal = AbortSignal.timeout(REMOTE_OPEN_TIMEOUT_MS)
      try {
        await this.options.fileSystemService.downloadToLocalFile(terminalId, remotePath, localPath, {
          signal,
          maxBytes: REMOTE_OPEN_MAX_BYTES,
        })
      } catch (error) {
        await fs.rm(localPath, { force: true }).catch(() => undefined)
        if (signal.aborted) {
          throw new DesktopFileOpenError('timeout', 'Downloading the file took too long and was stopped.')
        }
        if ((error as { code?: unknown } | null)?.code === FILE_DOWNLOAD_TOO_LARGE_CODE) {
          throw new DesktopFileOpenError('tooLarge', errorMessage(error))
        }
        throw error
      }
      await fs.chmod(localPath, 0o444)
      return localPath
    })()
    this.downloadsByLocalPath.set(localPath, download)
    try {
      return await download
    } finally {
      this.downloadsByLocalPath.delete(localPath)
    }
  }
}
