import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { FileSystemService } from './FileSystemService'
import { NodePtyBackend } from './NodePtyBackend'
import { takeOverFileAttributes, type FileAttributes } from './terminal/filesystem/fileAttributes'

/**
 * Copies and moves onto something that exists, with real files: at every moment the content is somewhere, also when
 * source and target are one file under two names, which no comparison of paths can tell.
 */

const runCase = async (name: string, fn: () => Promise<void>): Promise<void> => {
  await fn()
  console.log(`PASS ${name}`)
}

type Operation =
  | 'statFile'
  | 'listDirectory'
  | 'deletePath'
  | 'renamePath'
  | 'createDirectory'
  | 'upload'
  | 'uploaded'
  | 'createFile'
  | 'restrictMode'
  | 'takeOverFileAttributes'

/** Two tabs that reach the same disk as two machines would: nothing about them says that it is one. */
const createService = (
  hook: (operation: Operation, file: string) => void | Promise<void> = () => {},
  /** After an operation that was done. */
  onDone: () => void = () => {}
) => {
  const backend = new NodePtyBackend()
  const on = async <Result>(operation: Operation, file: string, run: () => Promise<Result>): Promise<Result> => {
    await hook(operation, file)
    const result = await run()
    onDone()
    return result
  }
  return new FileSystemService({
    statFile: (_id: string, file: string) => on('statFile', file, () => backend.statFile('t', file)),
    listDirectory: (_id: string, folder: string) =>
      on('listDirectory', folder, async () => ({ path: folder, entries: await backend.listDirectory('t', folder) })),
    deletePath: (_id: string, file: string, options?: { recursive?: boolean }) =>
      on('deletePath', file, () => backend.deletePath('t', file, options)),
    renamePath: (_id: string, from: string, to: string) => on('renamePath', from, () => backend.renamePath('t', from, to)),
    createDirectory: (_id: string, folder: string, _guard: unknown, mode?: number) =>
      on('createDirectory', folder, () => backend.createDirectory('t', folder, mode)),
    uploadFileFromLocalPath: (_id: string, from: string, to: string) =>
      on('upload', to, async () => {
        await fs.promises.writeFile(to, await fs.promises.readFile(from))
        await hook('uploaded', to)
        return { totalBytes: (await fs.promises.stat(to)).size }
      }),
    createFile: (_id: string, file: string, _guard: unknown, mode?: number) =>
      on('createFile', file, () => backend.createFile('t', file, mode)),
    restrictMode: (_id: string, file: string, mode: number) =>
      on('restrictMode', file, () => backend.restrictMode('t', file, mode)),
    takeOverFileAttributes: (_id: string, from: string, to: string) =>
      on('takeOverFileAttributes', from, () => backend.takeOverFileAttributes('t', from, to)),
    writeFileChunk: (_id: string, file: string, _offset: number, content: Buffer) =>
      on('upload', file, () => fs.promises.writeFile(file, content)),
    getRemoteOs: () => 'unix',
    getTerminalType: () => 'local',
    getFileSystemIdentity: (id: string) => `ssh://${id}`,
    resolvePathForFileSystem: async (_id: string, file: string) => file,
  } as never)
}

const withFolder = async (use: (at: (...parts: string[]) => string) => Promise<void>): Promise<void> => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gyshell-replace-')))
  try {
    await use((...parts) => path.join(root, ...parts))
  } finally {
    execFileSync('chmod', ['-R', 'u+rwx', root])
    fs.rmSync(root, { recursive: true, force: true })
  }
}
const write = (file: string, content: string): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
}
const read = (file: string): string => fs.readFileSync(file, 'utf8')
/** Everything below a folder, with the content of files: nothing may be left behind either. */
const tree = (folder: string): Record<string, string> =>
  Object.fromEntries(
    fs
      .readdirSync(folder, { recursive: true, withFileTypes: true })
      .filter((entry) => !entry.isDirectory())
      .map((entry) => path.join(entry.parentPath, entry.name))
      .sort()
      .map((file) => [path.relative(folder, file), fs.lstatSync(file).isSymbolicLink() ? `-> ${fs.readlinkSync(file)}` : read(file)])
  )

const run = async (): Promise<void> => {
  if (process.platform === 'win32') return
  const overwrite = { conflictStrategy: 'overwrite' as const }

  await runCase('a file, a folder and a link are replaced, and nothing else is left there', () =>
    withFolder(async (at) => {
      const service = createService()
      write(at('from/a'), 'new')
      write(at('from/folder/x'), 'new x')
      write(at('to/a'), 'old')
      write(at('to/folder'), 'was a file')
      await service.transferEntries('one', [at('from/a'), at('from/folder')], 'two', at('to'), overwrite)
      assert.deepEqual(tree(at('to')), { a: 'new', 'folder/x': 'new x' })
      write(at('to/b/deep/file'), 'was a folder')
      await service.transferEntries('one', [at('from/a')], 'two', at('to'), { ...overwrite, targetName: 'b' })
      assert.deepEqual(tree(at('to')), { a: 'new', b: 'new', 'folder/x': 'new x' })
      write(at('elsewhere'), 'untouched')
      fs.symlinkSync(at('elsewhere'), at('to/link'))
      await service.transferEntries('one', [at('from/a')], 'two', at('to'), { ...overwrite, targetName: 'link' })
      assert.equal(fs.lstatSync(at('to/link')).isSymbolicLink(), false)
      assert.deepEqual([read(at('to/link')), read(at('elsewhere'))], ['new', 'untouched'])
    })
  )

  await runCase('folders are merged, file by file', () =>
    withFolder(async (at) => {
      write(at('from/app/a'), 'new a')
      write(at('from/app/sub/b'), 'new b')
      write(at('to/app/a'), 'old a')
      write(at('to/app/sub/kept'), 'kept')
      await createService().transferEntries('one', [at('from/app')], 'two', at('to'), overwrite)
      assert.deepEqual(tree(at('to')), { 'app/a': 'new a', 'app/sub/b': 'new b', 'app/sub/kept': 'kept' })
    })
  )

  await runCase('a replaced file keeps its mode, and is at no moment more readable than before', () =>
    withFolder(async (at) => {
      const modeOf = (file: string): string => (fs.statSync(file).mode & 0o7777).toString(8)
      const modes: Record<string, number> = { key: 0o600, shared: 0o640, script: 0o755, plain: 0o644, 'group-script': 0o750 }
      for (const [name, mode] of Object.entries(modes)) {
        write(at('from/app', name), `new ${name}`)
        fs.chmodSync(at('from/app', name), 0o666)
        write(at('to/app', name), `old ${name}`)
        fs.chmodSync(at('to/app', name), mode)
      }
      const seen: string[] = []
      const service = createService((operation, file) => {
        if (operation !== 'uploaded' && operation !== 'renamePath') return
        for (const entry of fs.readdirSync(at('to/app'))) {
          const target = Object.keys(modes).find((name) => read(at('to/app', entry)).endsWith(` ${name}`))
          const mode = fs.statSync(at('to/app', entry)).mode & 0o777
          if (target && (mode & ~modes[target]) !== 0) seen.push(`${operation} ${file}: ${entry} has ${mode.toString(8)}`)
        }
      })
      for (const sources of [[at('from/app')], Object.keys(modes).map((name) => at('from/app', name))]) {
        await service.transferEntries('one', sources, 'two', sources.length > 1 ? at('to/app') : at('to'), overwrite)
        for (const [name, mode] of Object.entries(modes)) {
          assert.deepEqual([read(at('to/app', name)), modeOf(at('to/app', name))], [`new ${name}`, mode.toString(8)])
        }
      }
      await service.transferEntries('one', [at('from/app/key')], 'two', at('to/app'), { ...overwrite, mode: 'move' })
      assert.equal(modeOf(at('to/app/key')), '600', 'a move keeps it as well')
      assert.deepEqual(seen, [])
      fs.chmodSync(at('to/app/shared'), 0o600)
      fs.symlinkSync('shared', at('to/app/link'))
      await service.transferEntries('one', [at('from/app/plain')], 'two', at('to/app'), { ...overwrite, targetName: 'link' })
      assert.equal(modeOf(at('to/app/link')), '600', 'a link counts as what it leads to')

      write(at('to/failing'), 'old')
      await assert.rejects(
        createService((operation) => {
          if (operation === 'takeOverFileAttributes') throw new Error('Operation not permitted')
        }).transferEntries('one', [at('from/app/plain')], 'two', at('to'), { ...overwrite, targetName: 'failing' }),
        /not permitted/
      )
      assert.equal(read(at('to/failing')), 'old', 'without its mode it is not put in place')
    })
  )

  await runCase('at a new place, files and folders get the rights that cp gives them, from the first byte on', () =>
    withFolder(async (at) => {
      const modes = [0o600, 0o640, 0o644, 0o666, 0o755, 0o777, 0o700, 0o444, 0o500, 0o4755]
      const modesIn = (root: string): string[] =>
        [root, ...fs.readdirSync(root, { recursive: true }).map((name) => path.join(root, String(name)))]
          .map((file) => `${path.relative(root, file)} ${(fs.statSync(file).mode & 0o7777).toString(8)}`)
          .sort()
      for (const mode of modes) {
        write(at('app', `file-${mode.toString(8)}`), 'content')
        fs.chmodSync(at('app', `file-${mode.toString(8)}`), mode)
        if ((mode & 0o500) !== 0o500) continue
        write(at('app', `folder-${mode.toString(8)}`, 'inside'), 'content')
        fs.chmodSync(at('app', `folder-${mode.toString(8)}`), mode)
      }
      fs.symlinkSync('file-600', at('app/link'))
      const before = process.umask()
      try {
        for (const umask of [0o022, 0o077, 0o002]) {
          process.umask(umask)
          fs.mkdirSync(at('ours'), { recursive: true })
          const tooReadable: string[] = []
          const service = createService((operation, file) => {
            if (operation !== 'uploaded') return
            const source = file.replace(at('ours'), at())
            const extra = fs.statSync(file).mode & 0o577 & ~fs.statSync(source).mode
            if (extra) tooReadable.push(`${file}: ${extra.toString(8)}`)
          })
          await service.transferEntries('one', [at('app')], 'two', at('ours'))
          // -L follows links as the service does.
          execFileSync('cp', ['-RL', at('app'), at('theirs')])
          // Never a setuid bit; cp on macOS keeps it for a folder.
          assert.deepEqual(modesIn(at('ours/app')), modesIn(at('theirs')).map((line) => line.replace(/ \d(\d{3})$/, ' $1')), `umask ${umask.toString(8)}`)
          assert.deepEqual(tooReadable, [])
          assert.equal(read(at('ours/app/link')), 'content')
          execFileSync('chmod', ['-R', 'u+rwx', at('ours'), at('theirs')])
          fs.rmSync(at('ours'), { recursive: true })
          fs.rmSync(at('theirs'), { recursive: true })
        }
        process.umask(0o022)
        fs.mkdirSync(at('ours'))
        await createService().transferEntries('one', [at('app/file-600'), at('app/file-755')], 'two', at('ours'), { mode: 'move' })
        assert.deepEqual(modesIn(at('ours')).slice(1), ['file-600 600', 'file-755 755'])
        execFileSync('chmod', ['-R', 'u+rwx', at('app')])
      } finally {
        process.umask(before)
      }
    })
  )

  await runCase('an account that may not give the file away leaves out the rights of others', async () => {
    const attempt = async (wanted: FileAttributes, own: { uid: number; gid: number }, mayChown: (uid: number, gid: number) => boolean) => {
      const now = { ...own, mode: 0o600 }
      await takeOverFileAttributes(
        {
          read: async (file) => (file === 'old' ? wanted : now),
          chown: async (_file, uid, gid) => {
            assert.equal(now.mode, 0o600, 'nobody else can read it before it belongs to the right ones')
            if (!mayChown(uid, gid)) throw new Error('Operation not permitted')
            Object.assign(now, { uid, gid })
          },
          chmod: async (_file, mode) => void (now.mode = mode),
        },
        'old',
        'new'
      )
      return `${now.uid}:${now.gid} ${now.mode.toString(8)}`
    }
    const mine = { uid: 1, gid: 1 }
    assert.equal(await attempt({ uid: 1, gid: 1, mode: 0o4755 }, mine, () => false), '1:1 4755')
    assert.equal(await attempt({ uid: 0, gid: 9, mode: 0o4750 }, mine, () => true), '0:9 4750')
    assert.equal(await attempt({ uid: 0, gid: 9, mode: 0o4750 }, mine, (uid) => uid === 1), '1:9 750', 'the group is kept')
    assert.equal(await attempt({ uid: 0, gid: 9, mode: 0o2644 }, mine, () => false), '1:1 604', 'my group could not read it')
  })

  await runCase('source and target are one file under two names: refused, and the file is as it was', () =>
    withFolder(async (at) => {
      write(at('releases/7/app.conf'), 'only copy')
      write(at('releases/7/sub/more'), 'only copy too')
      fs.symlinkSync('releases/7', at('current'))
      fs.symlinkSync('app.conf', at('releases/7/link'))
      const before = tree(at())
      for (const mode of ['copy', 'move'] as const) {
        const transfer = (source: string, folder: string, targetName?: string) =>
          createService().transferEntries('one', [source], 'two', folder, { ...overwrite, mode, targetName })
        const same = /are the same|is part of/
        await assert.rejects(transfer(at('current/app.conf'), at('releases/7')), same, 'through a linked folder')
        await assert.rejects(transfer(at('releases/7/app.conf'), at('current')), same)
        await assert.rejects(transfer(at('releases/7/link'), at('releases/7'), 'app.conf'), same, 'through a linked file')
        await assert.rejects(transfer(at('current/sub'), at('releases/7')), same, 'a whole folder')
        await assert.rejects(transfer(at('current/sub/more'), at('releases/7'), 'sub'), same, 'the target holds the source')
        assert.deepEqual(tree(at()), before, mode)
      }
    })
  )

  await runCase('linked folders are copied as folders, without end nowhere; links that cannot be followed are named', () =>
    withFolder(async (at) => {
      write(at('app/a'), 'a')
      write(at('app/sub/b'), 'b')
      write(at('outside/c'), 'c')
      fs.symlinkSync('../outside', at('app/linked'))
      fs.symlinkSync('sub', at('app/twice'))
      const copy = (mode: 'copy' | 'move' = 'copy') =>
        createService().transferEntries('one', [at('app')], 'two', at('ours'), { mode })
      fs.mkdirSync(at('ours'))
      assert.deepEqual((await copy()).skippedLinks, [])
      execFileSync('cp', ['-RL', at('app'), at('theirs')])
      assert.deepEqual(tree(at('ours/app')), tree(at('theirs')))
      fs.rmSync(at('ours/app'), { recursive: true })

      // Back to a folder around them, directly, by the way of another folder, and nowhere.
      fs.symlinkSync('.', at('app/self'))
      fs.symlinkSync('..', at('app/sub/up'))
      fs.symlinkSync('../app', at('outside/back'))
      fs.symlinkSync('nowhere', at('app/dead'))
      fs.symlinkSync('circle', at('app/circle'))
      const { skippedLinks, transferredFiles, totalFiles } = await copy()
      assert.deepEqual(tree(at('ours/app')), tree(at('theirs')))
      assert.deepEqual([transferredFiles, totalFiles], [4, 4])
      const skipped = ['circle', 'dead', 'linked/back', 'self', 'sub/up', 'twice/up']
      assert.deepEqual(skippedLinks.map((link) => path.relative(at('app'), link)).sort(), skipped)
      fs.rmSync(at('ours/app'), { recursive: true })

      // Node's own listing would follow the circles.
      const list = (): string => execFileSync('find', [at('app')], { encoding: 'utf8' })
      const before = list()
      assert.equal((await copy('move')).skippedLinks.length, skipped.length)
      assert.deepEqual(tree(at('ours/app')), tree(at('theirs')))
      assert.equal(list(), before, 'a move would lose the links: the folder stays')
    })
  )

  await runCase('an error names the path it is about, however short the server is', () =>
    withFolder(async (at) => {
      write(at('app/deep/a'), 'a')
      write(at('app/deep/b'), 'b')
      fs.mkdirSync(at('to'))
      for (const operation of ['statFile', 'listDirectory', 'upload'] as const) {
        for (const wanted of [at('app/deep'), at('app/deep/b')]) {
          let hit: string | undefined
          await createService((current, file) => {
            const source = current === 'upload' ? file.replace(at('to'), at()) : file
            if (current !== operation || source !== wanted) return
            hit = wanted
            throw new Error('Failure')
          })
            .transferEntries('one', [at('app')], 'two', at('to'), overwrite)
            .then(
              () => assert.equal(hit, undefined, `${operation} of ${wanted}`),
              (error: Error) => assert.ok(error.message.startsWith(`${wanted}: Failure`), `${operation}: ${error.message}`)
            )
        }
      }
    })
  )

  await runCase('a move into itself, unseen by the paths, keeps the source', () =>
    withFolder(async (at) => {
      write(at('real/data/file'), 'only copy')
      fs.mkdirSync(at('real/data/inside'))
      fs.symlinkSync('real', at('alias'))
      await assert.rejects(
        createService().transferEntries('one', [at('alias/data')], 'two', at('real/data/inside'), { mode: 'move' }),
        /lies inside the source/
      )
      assert.equal(read(at('real/data/file')), 'only copy')
    })
  )

  await runCase('a move removes its source only when the copy is there; of a link only the link', () =>
    withFolder(async (at) => {
      write(at('from/a'), 'moved')
      write(at('from/folder/x'), 'moved x')
      write(at('real/y'), 'stays')
      fs.symlinkSync(at('real'), at('from/linked'))
      write(at('to/a'), 'old')
      await createService().transferEntries('one', [at('from/a'), at('from/folder'), at('from/linked')], 'two', at('to'), { ...overwrite, mode: 'move' })
      assert.deepEqual(tree(at('from')), {})
      assert.deepEqual(tree(at('to')), { a: 'moved', 'folder/x': 'moved x', 'linked/y': 'stays' })
      assert.equal(read(at('real/y')), 'stays')
    })
  )

  await runCase('a moved link that leads nowhere once it is set aside is deleted all the same', () =>
    withFolder(async (at) => {
      write(at('data/x'), 'x')
      fs.mkdirSync(at('to'))
      // Relative to its own name, so it breaks when it is renamed.
      fs.symlinkSync('../data/x', at('data/link'))
      await createService((operation, file) => {
        if (operation === 'deletePath') assert.match(file, /\.moved$/)
        if (operation === 'renamePath') fs.renameSync(at('data/x'), at('data/y'))
      }).transferEntries('one', [at('data/link')], 'two', at('to'), { mode: 'move' })
      assert.deepEqual(tree(at()), { 'data/y': 'x', 'to/link': 'x' })
    })
  )

  await runCase('whatever fails, and wherever: the old file or the new one is there, and no rest', () =>
    withFolder(async (at) => {
      write(at('from/a'), 'new')
      write(at('to/a'), 'old')
      let calls = 0
      await createService(() => void (calls += 1)).transferEntries('one', [at('from/a')], 'two', at('to'), overwrite)
      for (let failing = 1; failing <= calls; failing += 1) {
        fs.rmSync(at('to'), { recursive: true })
        write(at('to/a'), 'old')
        let call = 0
        const outcome = await createService((operation, file) => {
          call += 1
          if (call === failing) throw new Error(`no more: ${operation} ${file}`)
        })
          .transferEntries('one', [at('from/a')], 'two', at('to'), overwrite)
          .then(
            () => 'done',
            (error: Error) => error.message
          )
        const left = tree(at('to'))
        assert.ok(left.a === 'old' || left.a === 'new', `call ${failing}: ${outcome} ${JSON.stringify(left)}`)
        assert.equal(read(at('from/a')), 'new')
        for (const file of Object.keys(left)) {
          // Only when deleting itself fails may something be left, and then the message says where.
          if (file !== 'a') assert.ok(outcome.includes(file), `call ${failing}: ${file} is left, unsaid: ${outcome}`)
        }
      }
    })
  )

  await runCase('the connection dies at any moment, cancelled or not: whatever is left is named, the old file above all', () =>
    withFolder(async (at) => {
      const run = async (diesAt: number, answerIsLost: boolean, isCancelled: boolean, mode: 'copy' | 'move') => {
        for (const folder of ['from', 'to']) fs.rmSync(at(folder), { recursive: true, force: true })
        write(at('from/a'), 'new')
        write(at('to/a'), 'old')
        const stop = new AbortController()
        let calls = 0
        const service = createService(
          () => {
            calls += 1
            if (calls < diesAt || (calls === diesAt && answerIsLost)) return
            if (isCancelled) stop.abort()
            throw new Error('connection lost')
          },
          () => {
            if (calls !== diesAt || !answerIsLost) return
            if (isCancelled) stop.abort()
            throw new Error('connection lost')
          }
        )
        const outcome = await service
          .transferEntries('one', [at('from/a')], 'two', at('to'), { ...overwrite, mode, signal: stop.signal })
          .then(
            () => 'done',
            (error: Error) => error.message
          )
        return { calls, outcome }
      }
      for (const mode of ['copy', 'move'] as const) {
        const { calls: total } = await run(Number.POSITIVE_INFINITY, false, false, mode)
        for (let diesAt = 1; diesAt <= total; diesAt += 1) {
          for (const answerIsLost of [false, true]) {
            for (const isCancelled of [false, true]) {
              const { outcome } = await run(diesAt, answerIsLost, isCancelled, mode)
              const what = `${mode}, call ${diesAt}, answer lost: ${answerIsLost}, cancelled: ${isCancelled}: ${outcome}`
              // Before anything is changed, the first look at the files just fails.
              if (isCancelled && !/(^|: )connection lost$/.test(outcome)) assert.match(outcome, /^Transfer cancelled/, what)
              for (const folder of ['from', 'to']) {
                for (const file of Object.keys(tree(at(folder)))) {
                  if (file !== 'a') assert.ok(outcome.includes(file), `${file} is left, unsaid: ${what}`)
                }
              }
            }
          }
        }
      }
    })
  )

  await runCase('a cancel is answered soon, also when nothing answers any more', () =>
    withFolder(async (at) => {
      write(at('from/a'), 'new')
      write(at('to/a'), 'old')
      const stop = new AbortController()
      let hangs = false
      const service = createService((operation) => {
        if (operation === 'uploaded') {
          hangs = true
          setTimeout(() => stop.abort(), 50)
        }
        return hangs ? new Promise(() => {}) : undefined
      })
      const started = Date.now()
      await assert.rejects(
        service.transferEntries('one', [at('from/a')], 'two', at('to'), { ...overwrite, signal: stop.signal }),
        (error: Error) => {
          assert.match(error.message, /^Transfer cancelled/)
          const [left] = Object.keys(tree(at('to'))).filter((file) => file !== 'a')
          assert.ok(error.message.includes(left), error.message)
          return true
        }
      )
      assert.ok(Date.now() - started < 2_500, `after ${Date.now() - started} ms`)
      assert.equal(read(at('to/a')), 'old')
    })
  )

  await runCase('a copy that is stopped leaves the old file', () =>
    withFolder(async (at) => {
      write(at('from/a'), 'new')
      write(at('to/a'), 'old')
      const stop = new AbortController()
      await assert.rejects(
        createService((operation) => {
          if (operation === 'upload') stop.abort()
        }).transferEntries('one', [at('from/a')], 'two', at('to'), { ...overwrite, signal: stop.signal }),
        /cancelled/i
      )
      assert.equal(read(at('to/a')), 'old')
    })
  )
  console.log('All replacement tests passed.')
}

// A promise that never settles would end the process as if all were well.
process.exitCode = 1
void run().then(
  () => process.exit(0),
  (error) => {
    console.error(error)
    process.exit(1)
  }
)
