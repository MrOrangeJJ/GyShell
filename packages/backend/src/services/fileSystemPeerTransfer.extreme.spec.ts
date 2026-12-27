import type { TerminalService } from './TerminalService'
import {
  DIRECT_SSH_TRANSFER_MIN_BYTES,
  FileSystemService,
} from './FileSystemService'

const assertEqual = <T>(actual: T, expected: T, message: string): void => {
  if (actual !== expected) {
    throw new Error(`${message}. expected=${String(expected)} actual=${String(actual)}`)
  }
}

const runCase = async (name: string, fn: () => Promise<void>): Promise<void> => {
  await fn()
  console.log(`PASS ${name}`)
}

const createHarness = (input?: {
  fileSizes?: Record<string, number>
  directoryPath?: string
  sourceType?: 'ssh' | 'local'
  targetType?: 'ssh' | 'local'
  sourceOs?: 'unix' | 'windows'
  targetOs?: 'unix' | 'windows'
  sameIdentity?: boolean
  existingTargetDirectory?: boolean
  existingTargetFile?: boolean
  peerResult?: 'transferred' | 'fallback' | 'abort'
}) => {
  const fileSizes = new Map(
    Object.entries(
      input?.fileSizes || {
        '/src/big.bin': DIRECT_SSH_TRANSFER_MIN_BYTES + 1,
      }
    )
  )
  const calls = {
    peer: 0,
    relayReads: 0,
    deleted: [] as Array<{ terminalId: string; path: string }>,
    /** What was removed for good, by the name it had before it was set aside. */
    removed: [] as string[],
    peerTargets: [] as string[],
    peerWasPrivate: [] as unknown[],
    attributesTakenBy: [] as string[],
    restricted: [] as string[],
  }
  /** What is at a path of a tab now: folders, and everything that was written. */
  const targets = new Map<string, 'folder' | 'file'>([['/dst', 'folder']])
  if (input?.existingTargetDirectory) targets.set('/dst/big.bin', 'folder')
  if (input?.existingTargetFile) targets.set('/dst/big.bin', 'file')
  const setAside = new Map<string, string>()
  const terminalService = {
    statFile: async (terminalId: string, filePath: string) => {
      if (terminalId === 'target') {
        const kind = targets.get(filePath)
        return { exists: kind !== undefined, isDirectory: kind === 'folder' }
      }
      if (terminalId === 'source' && filePath === input?.directoryPath) {
        return { exists: true, isDirectory: true }
      }
      if (terminalId === 'source' && fileSizes.has(filePath)) {
        return {
          exists: true,
          isDirectory: false,
          size: fileSizes.get(filePath),
          mode: 0o640,
        }
      }
      return { exists: false, isDirectory: false }
    },
    listDirectory: async (_terminalId: string, directoryPath: string) => ({
      path: directoryPath,
      entries: Array.from(fileSizes, ([path, size]) => ({
        name: path.split('/').at(-1) || 'file.bin',
        path,
        isDirectory: false,
        isSymbolicLink: false,
        size,
      })),
    }),
    getRemoteOs: (terminalId: string) =>
      terminalId === 'source'
        ? input?.sourceOs || ('unix' as const)
        : input?.targetOs || ('unix' as const),
    getTerminalType: (terminalId: string) =>
      terminalId === 'source'
        ? input?.sourceType || ('ssh' as const)
        : input?.targetType || ('ssh' as const),
    getFileSystemIdentity: (terminalId: string) =>
      input?.sameIdentity ? 'ssh://same' : `ssh://${terminalId}`,
    resolvePathForFileSystem: async (_terminalId: string, filePath: string) => filePath,
    tryPeerFileTransfer: async (
      _sourceTerminalId: string,
      _sourcePath: string,
      _targetTerminalId: string,
      targetPath: string,
      options: { expectedBytes: number; isPrivate?: boolean; onProgress?: (bytes: number) => void }
    ) => {
      calls.peer += 1
      calls.peerWasPrivate.push(options.isPrivate)
      calls.peerTargets.push(targetPath)
      options.onProgress?.(Math.floor(options.expectedBytes / 2))
      if (input?.peerResult === 'abort') {
        const error = new Error('cancelled')
        error.name = 'AbortError'
        throw error
      }
      if (input?.peerResult === 'fallback') {
        return { status: 'fallback' as const, reason: 'direct-copy-failed' as const }
      }
      options.onProgress?.(options.expectedBytes)
      targets.set(targetPath, 'file')
      return { status: 'transferred' as const, transferredBytes: options.expectedBytes }
    },
    uploadFileFromLocalPath: async () => null,
    downloadFileToLocalPath: async () => null,
    readFileChunk: async (_terminalId: string, sourcePath: string, offset: number) => {
      calls.relayReads += 1
      const totalSize = fileSizes.get(sourcePath) || 0
      return {
        chunk: Buffer.from([1]),
        bytesRead: offset === 0 ? totalSize : 0,
        totalSize,
        nextOffset: totalSize,
        eof: true,
      }
    },
    writeFileChunk: async (
      _terminalId: string,
      targetPath: string,
      offset: number,
      chunk: Buffer
    ) => {
      targets.set(targetPath, 'file')
      return { writtenBytes: chunk.length, nextOffset: offset + chunk.length }
    },
    createDirectory: async (_terminalId: string, folder: string) => {
      targets.set(folder, 'folder')
    },
    createFile: async (_terminalId: string, filePath: string) => {
      targets.set(filePath, 'file')
    },
    restrictMode: async (_terminalId: string, filePath: string, mode: number) => {
      calls.restricted.push(`${filePath} ${mode.toString(8)}`)
    },
    takeOverFileAttributes: async (_terminalId: string, _from: string, to: string) => {
      calls.attributesTakenBy.push(to)
    },
    renamePath: async (terminalId: string, from: string, to: string) => {
      setAside.set(to, setAside.get(from) ?? from)
      if (terminalId !== 'target') return
      const kind = targets.get(from)
      if (!kind) throw new Error(`rename: ${from} does not exist`)
      targets.delete(from)
      targets.set(to, kind)
    },
    deletePath: async (terminalId: string, filePath: string) => {
      calls.deleted.push({ terminalId, path: filePath })
      calls.removed.push(setAside.get(filePath) ?? filePath)
      if (terminalId === 'target') targets.delete(filePath)
    },
  }
  return {
    calls,
    targets,
    service: new FileSystemService(terminalService as unknown as TerminalService),
  }
}

const run = async (): Promise<void> => {
  await runCase('eligible user-owned SSH files use peer transfer', async () => {
    const { calls, service } = createHarness()
    const result = await service.transferEntries(
      'source',
      ['/src/big.bin'],
      'target',
      '/dst',
      { allowPeerDirect: true }
    )
    assertEqual(calls.peer, 1, 'eligible transfer should attempt peer route')
    assertEqual(calls.relayReads, 0, 'successful peer route should bypass relay')
    assertEqual(result.transferredFiles, 1, 'peer route should finish one file')
  })

  await runCase('exactly 32 MiB remains on relay', async () => {
    const { calls, service } = createHarness({
      fileSizes: { '/src/boundary.bin': DIRECT_SSH_TRANSFER_MIN_BYTES },
    })
    await service.transferEntries('source', ['/src/boundary.bin'], 'target', '/dst', {
      allowPeerDirect: true,
    })
    assertEqual(calls.peer, 0, 'threshold must be strictly greater than 32 MiB')
    assertEqual(calls.relayReads, 1, 'boundary file should use relay')
  })

  await runCase('peer fallback keeps progress monotonic and bounded', async () => {
    const expectedBytes = DIRECT_SSH_TRANSFER_MIN_BYTES + 9
    const progress: number[] = []
    const { calls, service } = createHarness({
      fileSizes: { '/src/fallback.bin': expectedBytes },
      peerResult: 'fallback',
    })
    await service.transferEntries('source', ['/src/fallback.bin'], 'target', '/dst', {
      allowPeerDirect: true,
      onProgress: (value) => progress.push(value.bytesTransferred),
    })
    assertEqual(calls.peer, 1, 'fallback should attempt peer route')
    assertEqual(calls.relayReads, 1, 'failed peer route should relay')
    if (progress.some((value) => value > expectedBytes)) {
      throw new Error(`progress exceeded total: ${JSON.stringify(progress)}`)
    }
    if (progress.some((value, index) => index > 0 && value < progress[index - 1])) {
      throw new Error(`progress regressed: ${JSON.stringify(progress)}`)
    }
  })

  await runCase('peer cancellation never enters relay', async () => {
    const { calls, service } = createHarness({ peerResult: 'abort' })
    let caught: Error | null = null
    try {
      await service.transferEntries('source', ['/src/big.bin'], 'target', '/dst', {
        allowPeerDirect: true,
      })
    } catch (error) {
      caught = error as Error
    }
    if (!caught || !/Transfer cancelled/i.test(caught.message)) {
      throw new Error('peer AbortError should become transfer cancellation')
    }
    assertEqual(calls.relayReads, 0, 'cancelled direct route must not relay')
  })

  await runCase('local source never uses peer transfer', async () => {
    const { calls, service } = createHarness({ sourceType: 'local' })
    await service.transferEntries('source', ['/src/big.bin'], 'target', '/dst', {
      allowPeerDirect: true,
    })
    assertEqual(calls.peer, 0, 'local source should be excluded')
  })

  await runCase('large directory root never uses peer transfer', async () => {
    const { calls, service } = createHarness({
      fileSizes: { '/src/dir/large.bin': DIRECT_SSH_TRANSFER_MIN_BYTES + 1 },
      directoryPath: '/src/dir',
    })
    await service.transferEntries('source', ['/src/dir'], 'target', '/dst', {
      allowPeerDirect: true,
    })
    assertEqual(calls.peer, 0, 'directory root should be excluded')
  })

  await runCase('multi-file batch never uses peer transfer', async () => {
    const { calls, service } = createHarness({
      fileSizes: {
        '/src/a.bin': DIRECT_SSH_TRANSFER_MIN_BYTES + 1,
        '/src/b.bin': DIRECT_SSH_TRANSFER_MIN_BYTES + 1,
      },
    })
    await service.transferEntries(
      'source',
      ['/src/a.bin', '/src/b.bin'],
      'target',
      '/dst',
      { allowPeerDirect: true }
    )
    assertEqual(calls.peer, 0, 'multi-root batch should be excluded')
  })

  await runCase('peer transfer requires explicit trust flag', async () => {
    const { calls, service } = createHarness()
    await service.transferEntries('source', ['/src/big.bin'], 'target', '/dst')
    assertEqual(calls.peer, 0, 'legacy and agent paths should default to relay')
  })

  await runCase('direct move deletes source exactly once after success', async () => {
    const { calls, service } = createHarness()
    await service.transferEntries('source', ['/src/big.bin'], 'target', '/dst', {
      mode: 'move',
      allowPeerDirect: true,
    })
    assertEqual(calls.removed.join(), '/src/big.bin', 'successful direct move should delete source once')
    assertEqual(calls.restricted.join(), '/dst/big.bin 640', 'a direct copy should have no more rights than its source')
  })

  await runCase('fallback move relays before deleting source once', async () => {
    const { calls, service } = createHarness({ peerResult: 'fallback' })
    await service.transferEntries('source', ['/src/big.bin'], 'target', '/dst', {
      mode: 'move',
      allowPeerDirect: true,
    })
    assertEqual(calls.relayReads, 1, 'fallback move should relay')
    assertEqual(calls.removed.join(), '/src/big.bin', 'fallback move should delete source once')
  })

  await runCase('cancelled direct move never deletes source', async () => {
    const { calls, service } = createHarness({ peerResult: 'abort' })
    await service
      .transferEntries('source', ['/src/big.bin'], 'target', '/dst', {
        mode: 'move',
        allowPeerDirect: true,
      })
      .catch(() => undefined)
    assertEqual(
      calls.deleted.some((item) => item.terminalId === 'source'),
      false,
      'cancelled move must preserve source',
    )
  })

  await runCase('a peer writes beside what it replaces, which goes only when the copy is there', async () => {
    const { calls, targets, service } = createHarness({ existingTargetDirectory: true })
    await service.transferEntries('source', ['/src/big.bin'], 'target', '/dst', {
      conflictStrategy: 'overwrite',
      allowPeerDirect: true,
    })
    assertEqual(calls.peerTargets.length, 1, 'the peer should write once')
    assertEqual(calls.peerTargets[0] === '/dst/big.bin', false, 'and not onto the old target')
    assertEqual(JSON.stringify([...targets]), '[["/dst","folder"],["/dst/big.bin","file"]]', 'the copy should be in its place, with no rest')

    const onFile = createHarness({ existingTargetFile: true })
    await onFile.service.transferEntries('source', ['/src/big.bin'], 'target', '/dst', { conflictStrategy: 'overwrite', allowPeerDirect: true })
    assertEqual(onFile.calls.peerWasPrivate.join(), 'true', 'what the peer writes for a file should be private')
    assertEqual(onFile.calls.attributesTakenBy.join(), onFile.calls.peerTargets.join(), 'and take over the mode of the old one')
    assertEqual(calls.peerWasPrivate.join(), 'false', 'nothing to take over from a folder')

    const cancelled = createHarness({ existingTargetDirectory: true, peerResult: 'abort' })
    await cancelled.service
      .transferEntries('source', ['/src/big.bin'], 'target', '/dst', { conflictStrategy: 'overwrite', allowPeerDirect: true })
      .catch(() => undefined)
    assertEqual(cancelled.targets.get('/dst/big.bin'), 'folder', 'a stopped transfer must leave the old target')
  })

  await runCase('an old target is replaced once after peer fallback', async () => {
    const { calls, service } = createHarness({
      peerResult: 'fallback',
      existingTargetDirectory: true,
    })
    await service.transferEntries('source', ['/src/big.bin'], 'target', '/dst', {
      conflictStrategy: 'overwrite',
      allowPeerDirect: true,
    })
    assertEqual(calls.removed.join(), '/dst/big.bin', 'conflicting target should be deleted once')
    assertEqual(calls.relayReads, 1, 'overwrite fallback should relay')
  })

  await runCase('OS, endpoint type, and filesystem identity gates fail closed', async () => {
    for (const input of [
      { sourceOs: 'windows' as const },
      { targetOs: 'windows' as const },
      { targetType: 'local' as const },
      { sameIdentity: true },
    ]) {
      const { calls, service } = createHarness(input)
      await service.transferEntries('source', ['/src/big.bin'], 'target', '/dst', {
        allowPeerDirect: true,
      })
      assertEqual(calls.peer, 0, `gate should exclude ${JSON.stringify(input)}`)
    }
  })
}

void run().catch((error) => {
  console.error(error)
  process.exit(1)
})
