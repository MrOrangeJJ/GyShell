import type { TerminalService } from './TerminalService'
import { FileSystemService } from './FileSystemService'

const assertEqual = <T>(actual: T, expected: T, message: string): void => {
  if (actual !== expected) {
    throw new Error(`${message}. expected=${String(expected)} actual=${String(actual)}`)
  }
}

const assertRejects = async (
  fn: () => Promise<unknown>,
  messagePattern: RegExp,
  context: string
): Promise<void> => {
  try {
    await fn()
    throw new Error(`${context}: expected rejection`)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (!messagePattern.test(message)) {
      throw new Error(`${context}: unexpected error message "${message}"`)
    }
  }
}

const runCase = async (name: string, fn: () => Promise<void> | void): Promise<void> => {
  await fn()
  console.log(`PASS ${name}`)
}

const createSamePathTransferService = () => {
  const calls = {
    deletePath: 0
  }
  const terminalService = {
    statFile: async (_terminalId: string, filePath: string) => {
      if (filePath === '/tmp') {
        return { exists: true, isDirectory: true }
      }
      if (filePath === '/tmp/a.txt') {
        return { exists: true, isDirectory: false }
      }
      return { exists: false, isDirectory: false }
    },
    readFileChunk: async () => ({
      chunk: Buffer.from('x'),
      bytesRead: 1,
      totalSize: 1,
      nextOffset: 1,
      eof: true
    }),
    getRemoteOs: () => 'unix' as const,
    getTerminalType: () => 'local' as const,
    getFileSystemIdentity: () => 'local://default',
    resolvePathForFileSystem: async (_terminalId: string, filePath: string) => filePath,
    deletePath: async () => {
      calls.deletePath += 1
    }
  }
  return {
    calls,
    service: new FileSystemService(terminalService as unknown as TerminalService)
  }
}

const run = async (): Promise<void> => {
  await runCase('transferEntries rejects identical paths across terminal ids on same filesystem', async () => {
    const { calls, service } = createSamePathTransferService()
    await assertRejects(
      async () => {
        await service.transferEntries('local-a', ['/tmp/a.txt'], 'local-b', '/tmp', {
          mode: 'copy',
          overwrite: true
        })
      },
      /Source and target are identical/,
      'same-path copy guard'
    )
    assertEqual(calls.deletePath, 0, 'same-path guard must prevent overwrite delete on source path')
  })

  await runCase('transferEntries treats identical move path as no-op across terminal ids on same filesystem', async () => {
    const { calls, service } = createSamePathTransferService()
    const result = await service.transferEntries('local-a', ['/tmp/a.txt'], 'local-b', '/tmp', {
      mode: 'move',
      overwrite: true
    })
    assertEqual(result.totalBytes, 0, 'same-path move should short-circuit with zero bytes')
    assertEqual(result.totalFiles, 0, 'same-path move should short-circuit with zero files')
    assertEqual(calls.deletePath, 0, 'same-path move short-circuit must not delete source path')
  })

  await runCase('transferEntries treats keep-both identical move path as no-op', async () => {
    const calls = {
      uploads: 0,
      deletePath: 0
    }
    const terminalService = {
      statFile: async (_terminalId: string, filePath: string) => {
        if (filePath === '/tmp') return { exists: true, isDirectory: true }
        if (filePath === '/tmp/a.txt') return { exists: true, isDirectory: false, size: 1 }
        return { exists: false, isDirectory: false }
      },
      getRemoteOs: () => 'unix' as const,
      getTerminalType: () => 'local' as const,
      getFileSystemIdentity: () => 'local://default',
      resolvePathForFileSystem: async (_terminalId: string, filePath: string) => filePath,
      uploadFileFromLocalPath: async () => {
        calls.uploads += 1
        return { totalBytes: 1 }
      },
      deletePath: async () => {
        calls.deletePath += 1
      }
    }
    const service = new FileSystemService(terminalService as unknown as TerminalService)

    const result = await service.transferEntries('local-a', ['/tmp/a.txt'], 'local-b', '/tmp', {
      mode: 'move',
      conflictStrategy: 'rename'
    })

    assertEqual(result.totalBytes, 0, 'keep-both same-path move should short-circuit with zero bytes')
    assertEqual(result.totalFiles, 0, 'keep-both same-path move should short-circuit with zero files')
    assertEqual(calls.uploads, 0, 'keep-both same-path move must not create a numbered copy')
    assertEqual(calls.deletePath, 0, 'keep-both same-path move must not delete the original file')
  })

  await runCase('transferEntries can keep both by renaming a same-folder copy', async () => {
    const calls = {
      uploads: [] as Array<{ sourcePath: string; targetPath: string }>,
      deletePath: 0
    }
    const existingPaths = new Set(['/dst/report.txt'])
    const terminalService = {
      statFile: async (_terminalId: string, filePath: string) => {
        if (filePath === '/dst') return { exists: true, isDirectory: true }
        if (filePath === '/dst/report.txt') return { exists: true, isDirectory: false, size: 7 }
        if (existingPaths.has(filePath)) return { exists: true, isDirectory: false, size: 7 }
        return { exists: false, isDirectory: false }
      },
      getRemoteOs: () => 'unix' as const,
      getTerminalType: () => 'local' as const,
      getFileSystemIdentity: () => 'local://x',
      resolvePathForFileSystem: async (_terminalId: string, filePath: string) => filePath,
      uploadFileFromLocalPath: async (_terminalId: string, sourcePath: string, targetPath: string) => {
        calls.uploads.push({ sourcePath, targetPath })
        return { totalBytes: 7 }
      },
      deletePath: async () => {
        calls.deletePath += 1
      }
    }
    const service = new FileSystemService(terminalService as unknown as TerminalService)

    const result = await service.transferEntries('local-a', ['/dst/report.txt'], 'local-a', '/dst', {
      mode: 'copy',
      conflictStrategy: 'rename'
    })

    assertEqual(result.transferredFiles, 1, 'renamed same-folder copy should transfer one file')
    assertEqual(calls.uploads.length, 1, 'renamed same-folder copy should upload once')
    assertEqual(calls.uploads[0].targetPath, '/dst/report (1).txt', 'conflicting copy should receive the first numbered suffix')
    assertEqual(calls.deletePath, 0, 'renamed copy must not delete the existing target')
  })

  await runCase('transferEntries increments numbered suffixes when keeping both', async () => {
    const calls = {
      targets: [] as string[]
    }
    const existingPaths = new Set([
      '/dst/report.txt',
      '/dst/report (1).txt',
      '/dst/report (2).txt'
    ])
    const terminalService = {
      statFile: async (_terminalId: string, filePath: string) => {
        if (filePath === '/dst') return { exists: true, isDirectory: true }
        if (filePath === '/src/report.txt') return { exists: true, isDirectory: false, size: 5 }
        if (existingPaths.has(filePath)) return { exists: true, isDirectory: false, size: 5 }
        return { exists: false, isDirectory: false }
      },
      getRemoteOs: () => 'unix' as const,
      getTerminalType: () => 'local' as const,
      getFileSystemIdentity: () => 'local://x',
      resolvePathForFileSystem: async (_terminalId: string, filePath: string) => filePath,
      uploadFileFromLocalPath: async (_terminalId: string, _sourcePath: string, targetPath: string) => {
        calls.targets.push(targetPath)
        return { totalBytes: 5 }
      },
      deletePath: async () => {}
    }
    const service = new FileSystemService(terminalService as unknown as TerminalService)

    await service.transferEntries('local-a', ['/src/report.txt'], 'local-a', '/dst', {
      mode: 'copy',
      conflictStrategy: 'rename'
    })

    assertEqual(calls.targets[0], '/dst/report (3).txt', 'renamed copy should skip existing numbered suffixes')
  })

  await runCase('transferEntries gives one source another name, checks that name, and refuses an unclear one', async () => {
    const targets: string[] = []
    const terminalService = {
      statFile: async (_terminalId: string, filePath: string) => ({
        exists: ['/dst', '/src/a.txt', '/src/b.txt', '/dst/a.txt', '/dst/taken'].includes(filePath),
        isDirectory: filePath === '/dst',
        size: 5
      }),
      getRemoteOs: () => 'unix' as const,
      getTerminalType: () => 'local' as const,
      getFileSystemIdentity: () => 'local://x',
      resolvePathForFileSystem: async (_terminalId: string, filePath: string) => filePath,
      uploadFileFromLocalPath: async (_terminalId: string, _sourcePath: string, targetPath: string) => {
        targets.push(targetPath)
        return { totalBytes: 5 }
      },
      deletePath: async () => {}
    }
    const service = new FileSystemService(terminalService as unknown as TerminalService)
    const copy = (sources: string[], targetName: string) =>
      service.transferEntries('local-a', sources, 'local-a', '/dst', { targetName })

    await copy(['/src/a.txt'], 'new name.txt')
    assertEqual(targets.join(), '/dst/new name.txt', 'the copy has the new name, though /dst/a.txt exists')
    const refused: Array<[string[], string, RegExp]> = [
      [['/src/a.txt'], 'taken', /already exists: \/dst\/taken/],
      [['/src/a.txt', '/src/b.txt'], 'x', /exactly one source/],
      [['/src/a.txt'], '../x', /Invalid target name/],
      [['/src/a.txt'], '..', /Invalid target name/],
      [['/src/a.txt'], ' ', /Invalid target name/]
    ]
    for (const [sources, name, expected] of refused) {
      const message = await copy(sources, name).then(() => 'no error', (error: Error) => error.message)
      assertEqual(expected.test(message), true, `${JSON.stringify(name)}: ${message}`)
    }
    assertEqual(targets.length, 1, 'nothing else was written')
  })

  await runCase('transferEntries increments an incoming numbered filename when keeping both', async () => {
    const calls = {
      targets: [] as string[]
    }
    const existingPaths = new Set(['/dst/report (2).txt'])
    const terminalService = {
      statFile: async (_terminalId: string, filePath: string) => {
        if (filePath === '/dst') return { exists: true, isDirectory: true }
        if (filePath === '/src/report (2).txt') return { exists: true, isDirectory: false, size: 5 }
        if (existingPaths.has(filePath)) return { exists: true, isDirectory: false, size: 5 }
        return { exists: false, isDirectory: false }
      },
      getRemoteOs: () => 'unix' as const,
      getTerminalType: () => 'local' as const,
      getFileSystemIdentity: () => 'local://x',
      resolvePathForFileSystem: async (_terminalId: string, filePath: string) => filePath,
      uploadFileFromLocalPath: async (_terminalId: string, _sourcePath: string, targetPath: string) => {
        calls.targets.push(targetPath)
        return { totalBytes: 5 }
      },
      deletePath: async () => {}
    }
    const service = new FileSystemService(terminalService as unknown as TerminalService)

    await service.transferEntries('local-a', ['/src/report (2).txt'], 'local-a', '/dst', {
      mode: 'copy',
      conflictStrategy: 'rename'
    })

    assertEqual(calls.targets[0], '/dst/report (3).txt', 'incoming numeric suffix should continue from its current number')
  })

  await runCase('transferEntries resets unsafe numeric suffixes when keeping both', async () => {
    const calls = {
      targets: [] as string[]
    }
    const unsafeSuffix = '99999999999999999999'
    const sourcePath = `/src/report (${unsafeSuffix}).txt`
    const existingPaths = new Set([`/dst/report (${unsafeSuffix}).txt`])
    const terminalService = {
      statFile: async (_terminalId: string, filePath: string) => {
        if (filePath === '/dst') return { exists: true, isDirectory: true }
        if (filePath === sourcePath) return { exists: true, isDirectory: false, size: 5 }
        if (existingPaths.has(filePath)) return { exists: true, isDirectory: false, size: 5 }
        return { exists: false, isDirectory: false }
      },
      getRemoteOs: () => 'unix' as const,
      getTerminalType: () => 'local' as const,
      getFileSystemIdentity: () => 'local://x',
      resolvePathForFileSystem: async (_terminalId: string, filePath: string) => filePath,
      uploadFileFromLocalPath: async (_terminalId: string, _sourcePath: string, targetPath: string) => {
        calls.targets.push(targetPath)
        return { totalBytes: 5 }
      },
      deletePath: async () => {}
    }
    const service = new FileSystemService(terminalService as unknown as TerminalService)

    await service.transferEntries('local-a', [sourcePath], 'local-a', '/dst', {
      mode: 'copy',
      conflictStrategy: 'rename'
    })

    assertEqual(calls.targets[0], '/dst/report (1).txt', 'unsafe numeric suffix should restart at the first safe suffix')
  })

  await runCase('transferEntries renames duplicate target names within one keep-both batch', async () => {
    const calls = {
      targets: [] as string[]
    }
    const terminalService = {
      statFile: async (_terminalId: string, filePath: string) => {
        if (filePath === '/dst') return { exists: true, isDirectory: true }
        if (filePath === '/src-a/a.txt') return { exists: true, isDirectory: false, size: 3 }
        if (filePath === '/src-b/a.txt') return { exists: true, isDirectory: false, size: 4 }
        return { exists: false, isDirectory: false }
      },
      getRemoteOs: () => 'unix' as const,
      getTerminalType: () => 'local' as const,
      getFileSystemIdentity: () => 'local://x',
      resolvePathForFileSystem: async (_terminalId: string, filePath: string) => filePath,
      uploadFileFromLocalPath: async (_terminalId: string, _sourcePath: string, targetPath: string) => {
        calls.targets.push(targetPath)
        return { totalBytes: 3 }
      },
      deletePath: async () => {}
    }
    const service = new FileSystemService(terminalService as unknown as TerminalService)

    await service.transferEntries('local-a', ['/src-a/a.txt', '/src-b/a.txt'], 'local-a', '/dst', {
      mode: 'copy',
      conflictStrategy: 'rename'
    })

    assertEqual(calls.targets[0], '/dst/a.txt', 'first batch item should use the original name when available')
    assertEqual(calls.targets[1], '/dst/a (1).txt', 'second batch item should be renamed to avoid batch target collision')
  })

  await runCase('readTextFile enforces maxBytes before full file read', async () => {
    const counters = {
      readFile: 0
    }
    const terminalService = {
      statFile: async () => ({ exists: true, isDirectory: false }),
      readFileChunk: async () => ({
        chunk: Buffer.from('x'),
        bytesRead: 1,
        totalSize: 4096,
        nextOffset: 1,
        eof: false
      }),
      readFile: async () => {
        counters.readFile += 1
        return Buffer.alloc(4096)
      }
    }
    const service = new FileSystemService(terminalService as unknown as TerminalService)
    await assertRejects(
      async () => {
        await service.readTextFile('terminal-a', '/tmp/huge.txt', { maxBytes: 1024 })
      },
      /File is too large for text read/,
      'readTextFile maxBytes pre-check'
    )
    assertEqual(counters.readFile, 0, 'readTextFile should not load whole file when probe already exceeds maxBytes')
  })

  await runCase('readFileBase64 enforces maxBytes before full file read', async () => {
    const counters = {
      readFile: 0
    }
    const terminalService = {
      statFile: async () => ({ exists: true, isDirectory: false }),
      readFileChunk: async () => ({
        chunk: Buffer.from('x'),
        bytesRead: 1,
        totalSize: 4096,
        nextOffset: 1,
        eof: false
      }),
      readFile: async () => {
        counters.readFile += 1
        return Buffer.alloc(4096)
      }
    }
    const service = new FileSystemService(terminalService as unknown as TerminalService)
    await assertRejects(
      async () => {
        await service.readFileBase64('terminal-a', '/tmp/huge.bin', { maxBytes: 1024 })
      },
      /File is too large to transfer/,
      'readFileBase64 maxBytes pre-check'
    )
    assertEqual(counters.readFile, 0, 'readFileBase64 should not load whole file when probe already exceeds maxBytes')
  })

  await runCase('readTextFile decodes UTF-16LE desktop.ini content as text', async () => {
    const desktopIniUtf16 = Buffer.from('\uFEFF[.ShellClassInfo]\r\nLocalizedResourceName=@%SystemRoot%\\system32\\shell32.dll,-21787\r\n', 'utf16le')
    const terminalService = {
      statFile: async () => ({ exists: true, isDirectory: false, size: desktopIniUtf16.length }),
      readFile: async () => desktopIniUtf16
    }
    const service = new FileSystemService(terminalService as unknown as TerminalService)

    const result = await service.readTextFile('terminal-a', 'C:\\Users\\tester\\Desktop\\desktop.ini')
    if (!result.content.includes('[.ShellClassInfo]')) {
      throw new Error(`expected decoded desktop.ini content, got: ${JSON.stringify(result.content)}`)
    }
    if (!result.content.includes('LocalizedResourceName=')) {
      throw new Error(`expected LocalizedResourceName line, got: ${JSON.stringify(result.content)}`)
    }
  })

  await runCase('readTextFile still rejects binary payloads with null bytes', async () => {
    const binaryBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0x00, 0x10])
    const terminalService = {
      statFile: async () => ({ exists: true, isDirectory: false, size: binaryBytes.length }),
      readFile: async () => binaryBytes
    }
    const service = new FileSystemService(terminalService as unknown as TerminalService)
    await assertRejects(
      async () => {
        await service.readTextFile('terminal-a', '/tmp/blob.bin')
      },
      /File appears to be binary/,
      'readTextFile binary guard remains active'
    )
  })

  // --- Move mode: source deleted after successful copy ---
  await runCase('transferEntries with mode=move deletes source paths after successful copy', async () => {
    const calls = { uploadCount: 0 }
    const files = new Set(['/src/a.txt'])
    const terminalService = {
      statFile: async (_terminalId: string, filePath: string) =>
        filePath === '/dst'
          ? { exists: true, isDirectory: true }
          : { exists: files.has(filePath), isDirectory: false, size: 10 },
      getRemoteOs: () => 'unix' as const,
      getTerminalType: () => 'local' as const,
      getFileSystemIdentity: () => 'local://x',
      resolvePathForFileSystem: async (_terminalId: string, filePath: string) => filePath,
      uploadFileFromLocalPath: async (_terminalId: string, _source: string, target: string) => {
        calls.uploadCount += 1
        files.add(target)
        return { totalBytes: 10 }
      },
      renamePath: async (_terminalId: string, from: string, to: string) => {
        files.delete(from)
        files.add(to)
      },
      deletePath: async (_terminalId: string, targetPath: string) => {
        files.delete(targetPath)
      }
    }
    const service = new FileSystemService(terminalService as unknown as TerminalService)

    const result = await service.transferEntries('local-a', ['/src/a.txt'], 'local-a', '/dst', {
      mode: 'move'
    })

    assertEqual(result.mode, 'move', 'result.mode should be move')
    assertEqual(result.transferredFiles, 1, 'should have transferred 1 file')
    assertEqual(calls.uploadCount, 1, 'uploadFileFromLocalPath should be called once for the copy phase')
    assertEqual([...files].join(), '/dst/a.txt', 'only the moved file should be left')
  })

  // --- Failed copies leave target-side partial output for the caller to inspect ---
  await runCase('transferEntries leaves target-side partial output when copy fails', async () => {
    const calls = {
      deletedPaths: [] as string[],
      writtenPaths: [] as string[]
    }
    const terminalService = {
      statFile: async (_terminalId: string, filePath: string) => {
        if (filePath === '/dst') return { exists: true, isDirectory: true }
        if (filePath === '/src/a.txt') return { exists: true, isDirectory: false, size: 10 }
        if (filePath === '/dst/a.txt') return { exists: false, isDirectory: false }
        return { exists: false, isDirectory: false }
      },
      getRemoteOs: () => 'unix' as const,
      getTerminalType: () => 'local' as const,
      getFileSystemIdentity: () => 'local://x',
      resolvePathForFileSystem: async (_terminalId: string, filePath: string) => filePath,
      uploadFileFromLocalPath: async () => {
        calls.writtenPaths.push('/dst/a.txt')
        throw new Error('Simulated copy failure')
      },
      deletePath: async (_terminalId: string, targetPath: string) => {
        calls.deletedPaths.push(targetPath)
      }
    }
    const service = new FileSystemService(terminalService as unknown as TerminalService)

    let threw = false
    try {
      await service.transferEntries('local-a', ['/src/a.txt'], 'local-a', '/dst', { mode: 'copy' })
    } catch {
      threw = true
    }

    if (!threw) throw new Error('transferEntries should throw on copy failure')
    if (!calls.writtenPaths.includes('/dst/a.txt')) {
      throw new Error(`expected simulated partial write to /dst/a.txt but got: ${JSON.stringify(calls.writtenPaths)}`)
    }
    const targetDeleted = calls.deletedPaths.includes('/dst/a.txt')
    if (targetDeleted) {
      throw new Error(`expected /dst/a.txt to remain after failed copy but got deletedPaths: ${JSON.stringify(calls.deletedPaths)}`)
    }
  })

  // --- AbortSignal cancellation ---
  await runCase('transferEntries with a pre-aborted AbortSignal throws the cancellation error', async () => {
    const terminalService = {
      statFile: async (_terminalId: string, filePath: string) => {
        if (filePath === '/dst') return { exists: true, isDirectory: true }
        if (filePath === '/src/a.txt') return { exists: true, isDirectory: false, size: 10 }
        if (filePath === '/dst/a.txt') return { exists: false, isDirectory: false }
        return { exists: false, isDirectory: false }
      },
      getRemoteOs: () => 'unix' as const,
      getTerminalType: () => 'local' as const,
      // Different identities: not the same filesystem, so same-path guard doesn't apply.
      getFileSystemIdentity: (_terminalId: string) => `local://${_terminalId}`,
      resolvePathForFileSystem: async (_terminalId: string, filePath: string) => filePath,
      uploadFileFromLocalPath: async () => ({ totalBytes: 10 }),
      deletePath: async () => {}
    }
    const service = new FileSystemService(terminalService as unknown as TerminalService)

    const controller = new AbortController()
    controller.abort() // Pre-abort before the call

    await assertRejects(
      async () => {
        await service.transferEntries('local-a', ['/src/a.txt'], 'local-a', '/dst', {
          signal: controller.signal
        })
      },
      /Transfer cancelled/i,
      'pre-aborted signal should cause a cancellation error'
    )
  })

  await runCase('transferEntries cancels while scanning a source stat call', async () => {
    let resolveSourceStatStarted: (() => void) | null = null
    const sourceStatStarted = new Promise<void>((resolve) => {
      resolveSourceStatStarted = resolve
    })
    let uploadStarted = false
    const terminalService = {
      statFile: async (_terminalId: string, filePath: string) => {
        if (filePath === '/dst') return { exists: true, isDirectory: true }
        if (filePath === '/src/a.txt') {
          resolveSourceStatStarted?.()
          await new Promise(() => undefined)
        }
        return { exists: false, isDirectory: false }
      },
      getRemoteOs: () => 'unix' as const,
      getTerminalType: () => 'local' as const,
      getFileSystemIdentity: (_terminalId: string) => `local://${_terminalId}`,
      resolvePathForFileSystem: async (_terminalId: string, filePath: string) => filePath,
      uploadFileFromLocalPath: async () => {
        uploadStarted = true
        return { totalBytes: 10 }
      },
      deletePath: async () => {}
    }
    const service = new FileSystemService(terminalService as unknown as TerminalService)
    const controller = new AbortController()
    const transfer = service.transferEntries('local-a', ['/src/a.txt'], 'local-b', '/dst', {
      signal: controller.signal
    })

    await sourceStatStarted
    controller.abort()

    await assertRejects(
      async () => {
        await transfer
      },
      /Transfer cancelled/i,
      'abort during source stat scanning should cancel transferEntries'
    )
    assertEqual(uploadStarted, false, 'cancelled scan should not enter copy phase')
  })

  await runCase('transferEntries cancels while scanning a directory listing', async () => {
    let resolveListStarted: (() => void) | null = null
    const listStarted = new Promise<void>((resolve) => {
      resolveListStarted = resolve
    })
    let uploadStarted = false
    const terminalService = {
      statFile: async (_terminalId: string, filePath: string) => {
        if (filePath === '/dst') return { exists: true, isDirectory: true }
        if (filePath === '/src') return { exists: true, isDirectory: true }
        return { exists: false, isDirectory: false }
      },
      listDirectory: async () => {
        resolveListStarted?.()
        await new Promise(() => undefined)
        return { path: '/src', entries: [] }
      },
      getRemoteOs: () => 'unix' as const,
      getTerminalType: () => 'local' as const,
      getFileSystemIdentity: (_terminalId: string) => `local://${_terminalId}`,
      resolvePathForFileSystem: async (_terminalId: string, filePath: string) => filePath,
      uploadFileFromLocalPath: async () => {
        uploadStarted = true
        return { totalBytes: 10 }
      },
      deletePath: async () => {}
    }
    const service = new FileSystemService(terminalService as unknown as TerminalService)
    const controller = new AbortController()
    const transfer = service.transferEntries('local-a', ['/src'], 'local-b', '/dst', {
      signal: controller.signal
    })

    await listStarted
    controller.abort()

    await assertRejects(
      async () => {
        await transfer
      },
      /Transfer cancelled/i,
      'abort during directory listing should cancel transferEntries'
    )
    assertEqual(uploadStarted, false, 'cancelled directory scan should not enter copy phase')
  })

  // --- Different filesystem identities: same-path guard does not apply ---
  await runCase('transferEntries across different filesystem identities copies even when paths match', async () => {
    const calls = { uploadCount: 0 }
    const terminalService = {
      statFile: async (_terminalId: string, filePath: string) => {
        // Target dir exists on the remote
        if (_terminalId === 'remote-b' && filePath === '/tmp') return { exists: true, isDirectory: true }
        // Source file exists on local
        if (_terminalId === 'local-a' && filePath === '/tmp/a.txt') return { exists: true, isDirectory: false, size: 5 }
        // Target file does not yet exist on remote
        if (_terminalId === 'remote-b' && filePath === '/tmp/a.txt') return { exists: false, isDirectory: false }
        return { exists: false, isDirectory: false }
      },
      getRemoteOs: () => 'unix' as const,
      getTerminalType: (_terminalId: string) => (_terminalId === 'local-a' ? 'local' as const : 'ssh' as const),
      // Different filesystem identities → sameFileSystem = false
      getFileSystemIdentity: (_terminalId: string) => (_terminalId === 'local-a' ? 'local://machine' : 'ssh://server1'),
      resolvePathForFileSystem: async (_terminalId: string, filePath: string) => filePath,
      uploadFileFromLocalPath: async () => {
        calls.uploadCount += 1
        return { totalBytes: 5 }
      },
      deletePath: async () => {}
    }
    const service = new FileSystemService(terminalService as unknown as TerminalService)

    // Same path (/tmp/a.txt) on both sides but different filesystem identities.
    // This should succeed as a normal copy — the same-path guard must NOT fire.
    const result = await service.transferEntries('local-a', ['/tmp/a.txt'], 'remote-b', '/tmp', {
      mode: 'copy'
    })

    assertEqual(result.transferredFiles, 1, 'should have transferred 1 file across filesystems')
    assertEqual(calls.uploadCount, 1, 'uploadFileFromLocalPath should be called once')
  })

  // --- Windows-style path normalisation: case-insensitive same-path detection ---
  await runCase('transferEntries detects identical Windows paths case-insensitively on same filesystem', async () => {
    const terminalService = {
      statFile: async (_terminalId: string, filePath: string) => {
        // Normalise both slashes for comparison in the mock
        const normalized = filePath.replace(/\\/g, '/').toLowerCase()
        if (normalized === 'c:/users/foo') return { exists: true, isDirectory: true }
        if (normalized === 'c:/users/foo/file.txt') return { exists: true, isDirectory: false, size: 20 }
        return { exists: false, isDirectory: false }
      },
      getRemoteOs: () => 'windows' as const,
      getTerminalType: () => 'ssh' as const,
      getFileSystemIdentity: () => 'ssh://winserver',
      resolvePathForFileSystem: async (_terminalId: string, filePath: string) => filePath,
      deletePath: async () => {}
    }
    const service = new FileSystemService(terminalService as unknown as TerminalService)

    // Source uses upper-case drive + mixed-case path; target dir uses lower-case.
    // After normalisation both resolve to the same Windows path → "identical" error.
    await assertRejects(
      async () => {
        await service.transferEntries(
          'win-a', ['C:\\Users\\FOO\\file.txt'],
          'win-a', 'C:\\Users\\foo',
          { mode: 'copy' }
        )
      },
      /Source and target are identical/,
      'Windows paths should be compared case-insensitively on the same filesystem'
    )
  })

  await runCase('statPath reports the resolved absolute path and file metadata', async () => {
    const terminalService = {
      resolvePathForFileSystem: async (_terminalId: string, filePath: string) =>
        filePath.startsWith('/') ? filePath : `/home/me/${filePath}`,
      statFile: async (_terminalId: string, filePath: string) => {
        if (filePath === '/home/me/src') return { exists: true, isDirectory: true }
        if (filePath === '/home/me/a.ts') return { exists: true, isDirectory: false, size: 42 }
        return { exists: false, isDirectory: false }
      }
    }
    const service = new FileSystemService(terminalService as unknown as TerminalService)
    const file = await service.statPath('local-a', 'a.ts')
    assertEqual(file.path, '/home/me/a.ts', 'relative input resolves on the terminal')
    assertEqual(file.exists, true, 'file exists')
    assertEqual(file.isDirectory, false, 'file is not a directory')
    assertEqual(file.size, 42, 'file size is reported')
    const folder = await service.statPath('local-a', 'src')
    assertEqual(folder.isDirectory, true, 'folder is a directory')
    assertEqual(folder.size, undefined, 'a folder has no size')
    const missing = await service.statPath('local-a', '/nope')
    assertEqual(missing.exists, false, 'missing path does not exist')
    assertEqual(missing.isDirectory, false, 'missing path is not a directory')
  })

  await runCase('statPath reports Windows paths in their listed form', async () => {
    const service = new FileSystemService({
      resolvePathForFileSystem: async (_terminalId: string, filePath: string) => filePath,
      statFile: async () => ({ exists: true, isDirectory: false, size: 1 }),
      getTerminalType: (terminalId: string) => (terminalId.startsWith('ssh') ? 'ssh' : 'local')
    } as unknown as TerminalService)
    assertEqual((await service.statPath('win-a', 'C:/proj/src/app.ts')).path, 'C:\\proj\\src\\app.ts', 'local Windows: forward slashes')
    assertEqual((await service.statPath('win-a', 'C:\\proj\\.\\app.ts')).path, 'C:\\proj\\app.ts', 'local Windows: dot segments')
    assertEqual((await service.statPath('ssh-win', 'C:/proj/app.ts')).path, 'C:/proj/app.ts', 'SSH-to-Windows lists with forward slashes')
    assertEqual((await service.statPath('ssh-win', 'C:\\proj\\src\\..\\app.ts')).path, 'C:/proj/app.ts', 'and a backslash path there is written that way')
    assertEqual((await service.statPath('linux-a', '/srv/a\\b.txt')).path, '/srv/a\\b.txt', 'a backslash is part of a POSIX name')
    assertEqual((await service.statPath('linux-a', '/srv/./app.ts')).path, '/srv/app.ts', 'POSIX dot segments as listings write them')
    assertEqual((await service.statPath('linux-a', '/srv/link/../app.ts')).path, '/srv/link/../app.ts', 'a POSIX .. stays: after a link it is another folder')
    assertEqual((await service.statPath('linux-a', '/srv//app.ts')).path, '/srv/app.ts', 'doubled separators')
    assertEqual((await service.statPath('linux-a', '/srv/dir/')).path, '/srv/dir/', 'a folder keeps its trailing slash')
  })

  await runCase('downloadToLocalFile streams via the backend or falls back to chunks', async () => {
    const fs = await import('node:fs/promises')
    const os = await import('node:os')
    const path = await import('node:path')
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gyshell-fs-download-'))
    try {
      const directCalls: string[] = []
      const direct = new FileSystemService({
        statFile: async () => ({ exists: true, isDirectory: false, size: 3 }),
        downloadFileToLocalPath: async (_terminalId: string, source: string, target: string) => {
          directCalls.push(`${source}->${target}`)
          await fs.writeFile(target, 'abc')
          return { totalBytes: 3 }
        }
      } as unknown as TerminalService)
      const directTarget = path.join(dir, 'direct.txt')
      assertEqual((await direct.downloadToLocalFile('ssh-a', '/srv/a.txt', directTarget)).size, 3, 'direct size')
      assertEqual(directCalls[0], `/srv/a.txt->${directTarget}`, 'the backend download is used')

      const chunks = [Buffer.from('hello '), Buffer.from('world')]
      const chunked = new FileSystemService({
        statFile: async () => ({ exists: true, isDirectory: false, size: 11 }),
        downloadFileToLocalPath: async () => null,
        readFileChunk: async (_terminalId: string, _path: string, offset: number) => {
          const index = offset === 0 ? 0 : 1
          return {
            chunk: chunks[index],
            bytesRead: chunks[index].length,
            totalSize: 11,
            nextOffset: offset + chunks[index].length,
            eof: index === 1
          }
        }
      } as unknown as TerminalService)
      const chunkTarget = path.join(dir, 'chunked.txt')
      assertEqual((await chunked.downloadToLocalFile('local-a', '/a.txt', chunkTarget)).size, 11, 'chunked size')
      assertEqual(await fs.readFile(chunkTarget, 'utf8'), 'hello world', 'chunks are written in order')

      const missing = new FileSystemService({
        statFile: async () => ({ exists: false, isDirectory: false })
      } as unknown as TerminalService)
      await assertRejects(
        () => missing.downloadToLocalFile('local-a', '/nope', path.join(dir, 'x')),
        /File not found/,
        'a missing source is refused'
      )

      const truncated = new FileSystemService({
        statFile: async () => ({ exists: true, isDirectory: false, size: 10 }),
        downloadFileToLocalPath: async () => null,
        readFileChunk: async () => ({ chunk: Buffer.alloc(0), bytesRead: 0, totalSize: 10, nextOffset: 0, eof: false })
      } as unknown as TerminalService)
      await assertRejects(
        () => truncated.downloadToLocalFile('local-a', '/a', path.join(dir, 'truncated')),
        /zero-length chunk/,
        'an empty chunk before the end is an error, not a short file'
      )

      const growing = new FileSystemService({
        statFile: async () => ({ exists: true, isDirectory: false, size: 4 }),
        downloadFileToLocalPath: async (
          _terminalId: string,
          _source: string,
          _target: string,
          options: { signal?: AbortSignal; onProgress?: (progress: { bytesTransferred: number }) => void }
        ) => {
          for (let sent = 4; ; sent += 4) {
            if (options.signal?.aborted) throw new Error('aborted')
            options.onProgress?.({ bytesTransferred: sent })
            await new Promise((resolve) => setTimeout(resolve, 1))
          }
        }
      } as unknown as TerminalService)
      await assertRejects(
        () => growing.downloadToLocalFile('ssh-a', '/var/log/grow.log', path.join(dir, 'grow'), { maxBytes: 16 }),
        /too large/,
        'a file growing past the limit while it downloads is given up'
      )
      const tooBig = new FileSystemService({
        statFile: async () => ({ exists: true, isDirectory: false, size: 100 })
      } as unknown as TerminalService)
      await assertRejects(
        () => tooBig.downloadToLocalFile('ssh-a', '/big', path.join(dir, 'big'), { maxBytes: 16 }),
        /too large/,
        'a file already over the limit is not downloaded'
      )
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })
}

void run().catch((error) => {
  console.error(error)
  process.exit(1)
})
