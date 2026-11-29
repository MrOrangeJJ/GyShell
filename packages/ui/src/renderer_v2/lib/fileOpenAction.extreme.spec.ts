import assert from 'node:assert/strict'
import {
  fileNameOfPath,
  parentDirectoryOfPath,
  planFileOpen,
  resolveFileOpenMode,
} from './fileOpenAction'

const runCase = (name: string, fn: () => void): void => {
  fn()
  console.log(`PASS ${name}`)
}

runCase('prefer-internal opens previewable files in GyShell, others in the default app', () => {
  assert.equal(resolveFileOpenMode({ path: '/a/notes.md', size: 10, action: 'preferInternal' }).mode, 'internal')
  assert.equal(resolveFileOpenMode({ path: '/a/photo.png', size: 10, action: 'preferInternal' }).mode, 'internal')
  assert.equal(resolveFileOpenMode({ path: '/a/report.pdf', size: 10, action: 'preferInternal' }).mode, 'internal')
  assert.equal(
    resolveFileOpenMode({ path: '/etc/ssl/server.key', size: 3_000, action: 'preferInternal' }).mode,
    'internal',
    'a PEM private key is text for the editor',
  )
  for (const name of ['report.docx', 'sheet.xlsx', 'photo.heic', 'logs.tgz', 'song.mp3']) {
    assert.equal(
      resolveFileOpenMode({ path: `/a/${name}`, size: 50_000, action: 'preferInternal' }).mode,
      'system',
      `a small ${name} is no text for the editor, and an app opens it`,
    )
  }
  // no common app opens these: nothing to hand to the OS (or download from an SSH tab)
  for (const name of ['data.sqlite', 'libfoo.so', 'syslog.1', 'dump.rdb', 'model.onnx']) {
    assert.equal(
      planFileOpen({ path: `/a/${name}`, size: 500_000, action: 'preferInternal' }).kind,
      'unsupported',
      `${name} stays in GyShell, which says it cannot show it`,
    )
    assert.equal(
      planFileOpen({ path: `/a/${name}`, size: 500_000, action: 'preferInternal', invert: true }).kind,
      'system',
      `Cmd/Ctrl still hands ${name} to the OS`,
    )
  }
  assert.equal(
    resolveFileOpenMode({ path: '/var/log/syslog.1', size: 20_000, action: 'preferInternal' }).mode,
    'internal',
    'a small rotated log is text for the editor',
  )
  assert.equal(resolveFileOpenMode({ path: '/a/archive.zip', size: 10, action: 'preferInternal' }).mode, 'system')
  const hugeLog = planFileOpen({ path: '/a/huge.log', size: 50 * 1024 * 1024, action: 'preferInternal' })
  assert.equal(
    hugeLog.kind === 'unsupported' && hugeLog.preview.reason,
    'fileTooLarge',
    'a text file too large for the editor says so (many text types have no OS app)',
  )
  assert.equal(
    planFileOpen({ path: '/a/huge.log', size: 50 * 1024 * 1024, action: 'preferInternal', invert: true }).kind,
    'system',
    'Cmd/Ctrl still hands it to the OS',
  )
  assert.equal(
    resolveFileOpenMode({ path: '/a/scan.pdf', size: 64 * 1024 * 1024, action: 'preferInternal' }).mode,
    'system',
    'a PDF too large for the editor goes to the default app',
  )
})

runCase('system and internal settings are absolute; invert swaps the mode', () => {
  assert.equal(resolveFileOpenMode({ path: '/a/notes.md', action: 'system' }).mode, 'system')
  assert.equal(resolveFileOpenMode({ path: '/a/archive.zip', action: 'internal' }).mode, 'internal')
  assert.equal(resolveFileOpenMode({ path: '/a/notes.md', action: 'preferInternal', invert: true }).mode, 'system')
  assert.equal(resolveFileOpenMode({ path: '/a/archive.zip', action: 'preferInternal', invert: true }).mode, 'internal')
  assert.equal(resolveFileOpenMode({ path: '/a/notes.md', action: 'system', invert: true }).mode, 'internal')
})

runCase('preview tells whether the editor can show the file', () => {
  const zip = resolveFileOpenMode({ path: '/a/archive.zip', action: 'internal' })
  assert.equal(zip.preview.supported, false)
  const big = resolveFileOpenMode({ path: '/a/photo.png', size: 64 * 1024 * 1024, action: 'internal' })
  assert.equal(big.preview.supported, false)
  assert.equal(big.preview.reason, 'fileTooLarge')
})

runCase('open plans: folders, explicit modes, and files the editor cannot show', () => {
  assert.deepEqual(planFileOpen({ path: '/a', isDirectory: true, action: 'system' }), { kind: 'filesPanel' })
  assert.deepEqual(planFileOpen({ path: '/a', isDirectory: true, action: 'internal', invert: true }), { kind: 'system' })
  assert.deepEqual(planFileOpen({ path: '/a', isDirectory: true, action: 'internal', mode: 'system' }), { kind: 'system' })
  assert.deepEqual(
    planFileOpen({ path: '/srv', isDirectory: true, action: 'internal', invert: true, canOpenFolderWithSystem: false }),
    { kind: 'filesPanel' },
    'a remote folder is always listed in the Files panel',
  )
  assert.deepEqual(planFileOpen({ path: '/a/n.md', size: 1, action: 'preferInternal' }), { kind: 'editor' })
  assert.deepEqual(planFileOpen({ path: '/a/n.md', size: 1, action: 'preferInternal', mode: 'system' }), { kind: 'system' })
  assert.deepEqual(planFileOpen({ path: '/a/z.zip', size: 1, action: 'preferInternal' }), { kind: 'system' })
  assert.equal(planFileOpen({ path: '/a/z.zip', size: 1, action: 'internal' }).kind, 'unsupported')
  assert.equal(planFileOpen({ path: '/a/z.zip', size: 1, action: 'system', mode: 'internal' }).kind, 'unsupported')
  const tooLarge = planFileOpen({ path: '/a/p.png', size: 64 * 1024 * 1024, action: 'internal' })
  assert.equal(tooLarge.kind === 'unsupported' && tooLarge.preview.reason, 'fileTooLarge')
  // a large file without an extension has no OS app: GyShell says it cannot show it
  assert.equal(planFileOpen({ path: '/var/log/syslog', size: 30_000_000, action: 'preferInternal' }).kind, 'unsupported')
  assert.equal(planFileOpen({ path: '/var/log/syslog', size: 30_000_000, action: 'preferInternal', invert: true }).kind, 'system', 'Cmd/Ctrl still asks the OS')
  assert.equal(planFileOpen({ path: '/var/log/syslog', size: 30_000_000, action: 'system' }).kind, 'system')
  assert.equal(planFileOpen({ path: '/data/blob.dat', size: 30_000_000, action: 'preferInternal' }).kind, 'unsupported', 'an unknown extension has no common app')
  assert.equal(planFileOpen({ path: '/data/blob.dat', size: 30_000_000, action: 'system' }).kind, 'system', 'the "Default app" setting still hands everything to the OS')
})

runCase('file names and parent folders of POSIX and Windows paths', () => {
  assert.equal(fileNameOfPath('/srv/app/a.ts'), 'a.ts')
  assert.equal(fileNameOfPath('C:\\x\\a.ts'), 'a.ts')
  assert.equal(fileNameOfPath('/srv/app/'), 'app')
  assert.equal(parentDirectoryOfPath('/srv/app/a.ts'), '/srv/app')
  assert.equal(parentDirectoryOfPath('/a.ts'), '/')
  assert.equal(parentDirectoryOfPath('/srv/app/'), '/srv')
  assert.equal(parentDirectoryOfPath('C:\\x\\a.ts'), 'C:\\x')
  assert.equal(parentDirectoryOfPath('C:\\a.ts'), 'C:\\')
  assert.equal(parentDirectoryOfPath('a.ts'), '.')
})
