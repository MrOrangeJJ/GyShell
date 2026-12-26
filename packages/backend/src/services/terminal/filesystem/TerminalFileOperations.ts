import path from 'path'
import type {
  FileStatInfo,
  FileSystemEntry,
  PeerFileTransferOptions,
  PeerFileTransferResult,
} from '../../../types'
import type { TerminalRuntimeMetadata } from '../runtime/TerminalRuntimeMetadata'
import {
  TerminalRuntimeChangedError,
  type TerminalFilesystemRuntime,
  type TerminalRuntimeGuard,
} from '../runtime/terminalRuntimeTypes'
import type { TerminalFilesystemAccess } from './TerminalFilesystemAccess'

interface FileTransferOptions {
  onProgress?: (progress: { bytesTransferred: number; totalBytes: number; eof: boolean }) => void
  signal?: AbortSignal
}

interface PathOperation<T> {
  /** Names the operation in errors raised before anything was dispatched. */
  admission: string
  operation: string
  mutation: boolean
  dispatch: (
    runtime: TerminalFilesystemRuntime,
    ptyId: string,
    resolvedPath: string
  ) => Promise<T>
}

const isPathMissingError = (error: unknown): boolean => {
  const maybeError = error as { code?: string | number; message?: string } | null
  const code = maybeError?.code
  if (code === 'ENOENT' || code === '2' || code === 2) {
    return true
  }
  const message = maybeError?.message || (error instanceof Error ? error.message : String(error))
  return /no such file|not found|cannot find/i.test(message)
}

/**
 * File operations on a terminal's host. Each one holds a single runtime lease
 * from admission, through path resolution, to the end of the backend call.
 */
export class TerminalFileOperations {
  constructor(
    private readonly access: TerminalFilesystemAccess,
    private readonly metadata: TerminalRuntimeMetadata
  ) {}

  async resolvePathForFileSystem(
    terminalId: string,
    filePath: string,
    guard?: TerminalRuntimeGuard
  ): Promise<string> {
    const runtime = this.access.acquire(
      terminalId,
      guard,
      'filesystem path resolution'
    )
    return await this.resolvePath(terminalId, filePath, runtime)
  }

  readFile(
    terminalId: string,
    filePath: string,
    guard?: TerminalRuntimeGuard
  ): Promise<Buffer> {
    return this.runOnPath(terminalId, filePath, guard, {
      admission: 'file read admission',
      operation: 'file read',
      mutation: false,
      dispatch: ({ backend }, ptyId, resolvedPath) =>
        backend.readFile(ptyId, resolvedPath)
    })
  }

  readFileChunk(
    terminalId: string,
    filePath: string,
    offset: number,
    chunkSize: number,
    options?: { totalSizeHint?: number },
    guard?: TerminalRuntimeGuard
  ): Promise<{ chunk: Buffer; bytesRead: number; totalSize: number; nextOffset: number; eof: boolean }> {
    return this.runOnPath(terminalId, filePath, guard, {
      admission: 'file chunk read admission',
      operation: 'file chunk read',
      mutation: false,
      dispatch: ({ backend }, ptyId, resolvedPath) =>
        backend.readFileChunk(ptyId, resolvedPath, offset, chunkSize, options)
    })
  }

  writeFile(
    terminalId: string,
    filePath: string,
    content: string,
    guard?: TerminalRuntimeGuard
  ): Promise<void> {
    return this.runOnPath(terminalId, filePath, guard, {
      admission: 'file write admission',
      operation: 'file write',
      mutation: true,
      dispatch: ({ backend }, ptyId, resolvedPath) =>
        backend.writeFile(ptyId, resolvedPath, content)
    })
  }

  writeFileChunk(
    terminalId: string,
    filePath: string,
    offset: number,
    content: Buffer,
    options?: { truncate?: boolean; close?: boolean },
    guard?: TerminalRuntimeGuard
  ): Promise<{ writtenBytes: number; nextOffset: number }> {
    return this.runOnPath(terminalId, filePath, guard, {
      admission: 'file chunk write admission',
      operation: 'file chunk write',
      mutation: true,
      dispatch: ({ backend }, ptyId, resolvedPath) =>
        backend.writeFileChunk(ptyId, resolvedPath, offset, content, options)
    })
  }

  writeFileBytes(
    terminalId: string,
    filePath: string,
    content: Buffer,
    guard?: TerminalRuntimeGuard
  ): Promise<void> {
    return this.runOnPath(terminalId, filePath, guard, {
      admission: 'binary file write admission',
      operation: 'binary file write',
      mutation: true,
      dispatch: ({ backend }, ptyId, resolvedPath) =>
        backend.writeFileBytes(ptyId, resolvedPath, content)
    })
  }

  statFile(
    terminalId: string,
    filePath: string,
    guard?: TerminalRuntimeGuard
  ): Promise<FileStatInfo> {
    return this.runOnPath(terminalId, filePath, guard, {
      admission: 'file metadata admission',
      operation: 'file metadata read',
      mutation: false,
      dispatch: ({ backend }, ptyId, resolvedPath) =>
        backend.statFile(ptyId, resolvedPath)
    })
  }

  createDirectory(
    terminalId: string,
    dirPath: string,
    guard?: TerminalRuntimeGuard
  ): Promise<void> {
    return this.runOnPath(terminalId, dirPath, guard, {
      admission: 'directory creation admission',
      operation: 'directory creation',
      mutation: true,
      dispatch: ({ backend }, ptyId, resolvedPath) =>
        backend.createDirectory(ptyId, resolvedPath)
    })
  }

  createFile(
    terminalId: string,
    filePath: string,
    guard?: TerminalRuntimeGuard
  ): Promise<void> {
    return this.runOnPath(terminalId, filePath, guard, {
      admission: 'file creation admission',
      operation: 'file creation',
      mutation: true,
      dispatch: ({ backend }, ptyId, resolvedPath) =>
        backend.createFile(ptyId, resolvedPath)
    })
  }

  deletePath(
    terminalId: string,
    targetPath: string,
    options?: { recursive?: boolean },
    guard?: TerminalRuntimeGuard
  ): Promise<void> {
    return this.runOnPath(terminalId, targetPath, guard, {
      admission: 'path deletion admission',
      operation: 'path deletion',
      mutation: true,
      dispatch: ({ backend }, ptyId, resolvedPath) =>
        backend.deletePath(ptyId, resolvedPath, options)
    })
  }

  async renamePath(
    terminalId: string,
    sourcePath: string,
    targetPath: string,
    guard?: TerminalRuntimeGuard
  ): Promise<void> {
    const runtime = this.access.acquire(
      terminalId,
      guard,
      'path rename admission'
    )
    const resolvedSource = await this.resolvePath(
      terminalId,
      sourcePath,
      runtime
    )
    const resolvedTarget = await this.resolvePath(
      terminalId,
      targetPath,
      runtime
    )
    await this.access.dispatch({
      guard: runtime.runtimeGuard,
      operation: 'path rename',
      mutation: true,
      dispatch: () =>
        runtime.backend.renamePath(
          runtime.runtimeGuard.expectedPtyId,
          resolvedSource,
          resolvedTarget
        )
    })
  }

  /** Resolves to null when the backend has no direct download path. */
  async downloadFileToLocalPath(
    terminalId: string,
    sourcePath: string,
    targetLocalPath: string,
    options?: FileTransferOptions,
    guard?: TerminalRuntimeGuard
  ): Promise<{ totalBytes: number } | null> {
    const runtime = this.access.acquire(
      terminalId,
      guard,
      'file download admission'
    )
    const resolvedPath = await this.resolvePath(terminalId, sourcePath, runtime)
    if (typeof runtime.backend.downloadFileToLocalPath !== 'function') {
      return null
    }
    return await this.access.dispatch({
      guard: runtime.runtimeGuard,
      operation: 'file download',
      mutation: true,
      dispatch: () =>
        runtime.backend.downloadFileToLocalPath!(
          runtime.runtimeGuard.expectedPtyId,
          resolvedPath,
          targetLocalPath,
          options
        )
    })
  }

  /** Resolves to null when the backend has no direct upload path. */
  async uploadFileFromLocalPath(
    terminalId: string,
    sourceLocalPath: string,
    targetPath: string,
    options?: FileTransferOptions,
    guard?: TerminalRuntimeGuard
  ): Promise<{ totalBytes: number } | null> {
    const runtime = this.access.acquire(
      terminalId,
      guard,
      'file upload admission'
    )
    const resolvedTargetPath = await this.resolvePath(
      terminalId,
      targetPath,
      runtime
    )
    if (typeof runtime.backend.uploadFileFromLocalPath !== 'function') {
      return null
    }
    return await this.access.dispatch({
      guard: runtime.runtimeGuard,
      operation: 'file upload',
      mutation: true,
      dispatch: () =>
        runtime.backend.uploadFileFromLocalPath!(
          runtime.runtimeGuard.expectedPtyId,
          sourceLocalPath,
          resolvedTargetPath,
          options
        )
    })
  }

  /** Without a path, list the shell's directory, or a fallback if it is gone. */
  async listDirectory(
    terminalId: string,
    dirPath?: string,
    guard?: TerminalRuntimeGuard
  ): Promise<{ path: string; entries: FileSystemEntry[] }> {
    const runtime = this.access.acquire(
      terminalId,
      guard,
      'directory listing admission'
    )
    const hasExplicitPath = typeof dirPath === 'string' && dirPath.trim().length > 0
    if (!hasExplicitPath) {
      await this.refreshSessionState(terminalId, runtime)
    }
    const requestedPath = hasExplicitPath
      ? dirPath!.trim()
      : this.metadata.getCwd(terminalId, runtime.runtimeGuard, { filesystem: true }) ||
        (await this.metadata.getHomeDir(
          terminalId,
          runtime.runtimeGuard,
          { filesystem: true }
        )) ||
        '.'
    const resolvedPath = await this.resolvePath(
      terminalId,
      requestedPath,
      runtime
    )
    const list = (
      operation: string,
      listedPath: string
    ): Promise<FileSystemEntry[]> =>
      this.access.dispatch({
        guard: runtime.runtimeGuard,
        operation,
        mutation: false,
        dispatch: () =>
          runtime.backend.listDirectory(
            runtime.runtimeGuard.expectedPtyId,
            listedPath
          )
      })
    try {
      const entries = await list('directory listing', resolvedPath)
      return { path: resolvedPath, entries }
    } catch (error) {
      if (
        error instanceof TerminalRuntimeChangedError ||
        hasExplicitPath ||
        !isPathMissingError(error)
      ) {
        throw error
      }

      const fallbackPaths = await this.getDirectoryFallbackPaths(
        terminalId,
        runtime.terminal.remoteOs,
        runtime
      )
      for (const fallbackPath of fallbackPaths) {
        if (!fallbackPath || fallbackPath === resolvedPath) continue
        try {
          const entries = await list('fallback directory listing', fallbackPath)
          return { path: fallbackPath, entries }
        } catch (fallbackError) {
          if (
            fallbackError instanceof TerminalRuntimeChangedError ||
            !isPathMissingError(fallbackError)
          ) {
            throw fallbackError
          }
        }
      }
      throw error
    }
  }

  async tryPeerFileTransfer(
    sourceTerminalId: string,
    sourcePath: string,
    targetTerminalId: string,
    targetPath: string,
    options: PeerFileTransferOptions,
    sourceGuard?: TerminalRuntimeGuard,
    targetGuard?: TerminalRuntimeGuard
  ): Promise<PeerFileTransferResult> {
    if (sourceTerminalId === targetTerminalId) {
      return { status: 'fallback', reason: 'unavailable' }
    }
    const sourceRuntime = this.access.acquire(
      sourceTerminalId,
      sourceGuard,
      'source peer file transfer admission'
    )
    const targetRuntime = this.access.acquire(
      targetTerminalId,
      targetGuard,
      'target peer file transfer admission'
    )
    if (
      sourceRuntime.terminal.type !== 'ssh' ||
      targetRuntime.terminal.type !== 'ssh'
    ) {
      return { status: 'fallback', reason: 'unavailable' }
    }
    if (
      this.metadata.getRemoteOs(
        sourceTerminalId,
        sourceRuntime.runtimeGuard,
        { filesystem: true }
      ) !== 'unix' ||
      this.metadata.getRemoteOs(
        targetTerminalId,
        targetRuntime.runtimeGuard,
        { filesystem: true }
      ) !== 'unix'
    ) {
      return { status: 'fallback', reason: 'unsupported-os' }
    }

    const backend = sourceRuntime.backend
    if (
      backend !== targetRuntime.backend ||
      typeof backend.tryPeerFileTransfer !== 'function'
    ) {
      return { status: 'fallback', reason: 'unavailable' }
    }

    const assertBothLeased = (
      assertOptions?: { mutation: true; operationWasDispatched: true }
    ): void => {
      this.access.assertRuntimeGuard(
        sourceRuntime.runtimeGuard,
        'source peer file transfer',
        assertOptions
      )
      this.access.assertRuntimeGuard(
        targetRuntime.runtimeGuard,
        'target peer file transfer',
        assertOptions
      )
    }
    const dispatched = { mutation: true, operationWasDispatched: true } as const
    assertBothLeased()
    try {
      const result = await backend.tryPeerFileTransfer(
        sourceRuntime.runtimeGuard.expectedPtyId,
        sourcePath,
        targetRuntime.runtimeGuard.expectedPtyId,
        targetPath,
        options
      )
      assertBothLeased(dispatched)
      return result
    } catch (error) {
      assertBothLeased(dispatched)
      throw error
    }
  }

  private async runOnPath<T>(
    terminalId: string,
    requestedPath: string,
    guard: TerminalRuntimeGuard | undefined,
    { admission, operation, mutation, dispatch }: PathOperation<T>
  ): Promise<T> {
    const runtime = this.access.acquire(terminalId, guard, admission)
    const resolvedPath = await this.resolvePath(terminalId, requestedPath, runtime)
    return await this.access.dispatch({
      guard: runtime.runtimeGuard,
      operation,
      mutation,
      dispatch: () =>
        dispatch(runtime, runtime.runtimeGuard.expectedPtyId, resolvedPath)
    })
  }

  /**
   * Internal path resolution that handles:
   * 1. ~ expansion (home directory)
   * 2. Relative paths (resolves from current CWD)
   * 3. Platform specific separators (uses remoteOs if available)
   */
  private async resolvePath(
    terminalId: string,
    filePath: string,
    runtime: TerminalFilesystemRuntime
  ): Promise<string> {
    this.access.assertRuntimeGuard(
      runtime.runtimeGuard,
      'filesystem path resolution'
    )

    let remoteOs = this.metadata.getRemoteOs(
      terminalId,
      runtime.runtimeGuard,
      { filesystem: true }
    )
    let pathUtil = remoteOs === 'windows' ? path.win32 : path.posix
    let targetPath = filePath
    const needsRuntimePathState =
      targetPath.startsWith('~') || !pathUtil.isAbsolute(targetPath)
    if (needsRuntimePathState) {
      await this.refreshSessionState(terminalId, runtime)
      remoteOs = this.metadata.getRemoteOs(
        terminalId,
        runtime.runtimeGuard,
        { filesystem: true }
      )
      pathUtil = remoteOs === 'windows' ? path.win32 : path.posix
    }

    // 1. Expand ~
    if (targetPath.startsWith('~')) {
      const homeDir = await this.metadata.getHomeDir(
        terminalId,
        runtime.runtimeGuard,
        { filesystem: true }
      )
      if (homeDir) {
        if (targetPath === '~') {
          targetPath = homeDir
        } else if (targetPath.startsWith('~/') || targetPath.startsWith('~\\')) {
          targetPath = pathUtil.join(homeDir, targetPath.slice(2))
        }
      }
    }

    // 2. Resolve relative paths
    if (!pathUtil.isAbsolute(targetPath)) {
      const cwd = this.metadata.getCwd(
        terminalId,
        runtime.runtimeGuard,
        { filesystem: true }
      )
      if (cwd) {
        targetPath = pathUtil.resolve(cwd, targetPath)
      }
    }

    this.access.assertRuntimeGuard(
      runtime.runtimeGuard,
      'filesystem path resolution'
    )
    return targetPath
  }

  private async refreshSessionState(
    terminalId: string,
    runtime: TerminalFilesystemRuntime
  ): Promise<void> {
    this.access.assertRuntimeGuard(
      runtime.runtimeGuard,
      'terminal session-state refresh'
    )
    if (typeof runtime.backend.refreshSessionState === 'function') {
      try {
        await this.access.dispatch({
          guard: runtime.runtimeGuard,
          operation: 'terminal session-state refresh',
          mutation: false,
          dispatch: () =>
            runtime.backend.refreshSessionState!(
              runtime.runtimeGuard.expectedPtyId
            )
        })
      } catch (error) {
        if (error instanceof TerminalRuntimeChangedError) throw error
        // Best-effort: file operations should degrade to cached cwd/home state.
      }
    }
    this.access.assertRuntimeGuard(
      runtime.runtimeGuard,
      'runtime metadata refresh'
    )
    this.metadata.hydrateLeased(terminalId, runtime.runtimeGuard)
  }

  private async getDirectoryFallbackPaths(
    terminalId: string,
    remoteOs: 'unix' | 'windows' | undefined,
    runtime: TerminalFilesystemRuntime
  ): Promise<string[]> {
    const candidates: string[] = []
    const homeDir = await this.metadata.getHomeDir(
      terminalId,
      runtime.runtimeGuard,
      { filesystem: true }
    )
    if (homeDir) {
      candidates.push(homeDir)
      if (remoteOs === 'windows') {
        const rootFromHome = path.win32.parse(homeDir).root
        if (rootFromHome) {
          candidates.push(rootFromHome)
        }
      }
    }

    if (remoteOs === 'windows') {
      candidates.push('C:\\')
    } else {
      candidates.push('/')
    }

    const seen = new Set<string>()
    const resolvedCandidates: string[] = []
    for (const candidate of candidates) {
      const resolved = await this.resolvePath(terminalId, candidate, runtime)
      if (!resolved || seen.has(resolved)) continue
      seen.add(resolved)
      resolvedCandidates.push(resolved)
    }
    return resolvedCandidates
  }
}
