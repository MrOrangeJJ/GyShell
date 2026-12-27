import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { FileSystemService } from '../../FileSystemService'
import { editTextFileExactly } from '../../Gateway/exactTextEdit'
import { TerminalService } from '../../TerminalService'
import { useScratchShellHome } from '../testing/scratchShellHome'
import { skipWithoutPseudoTerminals } from '../testing/realShellGroups'

/** Links, and paths with a separator behind them, through the service that gyll and the file panel use. */

const run = async (): Promise<void> => {
  if (process.platform === 'win32') return
  const { folder, restore } = useScratchShellHome('links')
  const terminals = new TerminalService()
  terminals.setRawEventPublisher(() => {})
  const files = new FileSystemService(terminals)
  const at = (...parts: string[]) => path.join(folder, 'disk', ...parts)
  const list = (): string =>
    execFileSync('find', ['.', '!', '-name', '.'], { cwd: at(), encoding: 'utf8' }).trim().split('\n').sort().join(' ')
  const reset = (): void => {
    fs.rmSync(at(), { recursive: true, force: true })
    fs.mkdirSync(at('data/sub'), { recursive: true })
    fs.writeFileSync(at('data/file'), 'precious')
    fs.symlinkSync('data', at('link'))
    fs.symlinkSync('data/file', at('file-link'))
    fs.symlinkSync('nowhere', at('broken'))
    fs.symlinkSync('circle', at('circle'))
  }
  const all = './broken ./circle ./data ./data/file ./data/sub ./file-link ./link'
  const without = (...names: string[]) => all.split(' ').filter((name) => !names.includes(name)).join(' ')
  try {
    await terminals.createTerminal({ type: 'local', id: 'disk', title: 'disk', cols: 80, rows: 24, cwd: folder })
    const remove = (file: string, recursive = true) => files.deletePath('disk', file, { recursive })

    for (const recursive of [true, false]) {
      for (const [name, given] of [['link', 'link'], ['link', 'link/'], ['link', 'link///'], ['file-link', 'file-link/'], ['broken', 'broken'], ['circle', 'circle']]) {
        reset()
        await remove(`${at()}/${given}`, recursive)
        assert.equal(list(), without(`./${name}`), `delete ${given}, recursive: ${recursive}`)
      }
    }
    reset()
    await remove(`${at('data')}/`)
    assert.equal(list(), './broken ./circle ./file-link ./link', 'a real folder is still deleted')
    reset()
    for (const file of ['link/.', 'link/./', 'link/..', 'data/.']) {
      await assert.rejects(remove(`${at()}/${file}`), /Name the folder itself/, file)
      await assert.rejects(files.renamePath('disk', `${at()}/${file}`, at('x')), /Name the folder itself/)
    }
    assert.equal(list(), all)
    console.log('PASS of a link only the link is deleted, however its path is written')

    for (const [name, given] of [['link', 'link/'], ['broken', 'broken/']]) {
      reset()
      await files.renamePath('disk', `${at()}/${given}`, `${at('moved')}/`)
      assert.equal(list(), [...without(`./${name}`).split(' '), './moved'].sort().join(' '))
      assert.equal(fs.lstatSync(at('moved')).isSymbolicLink(), true)
    }
    reset()
    fs.mkdirSync(at('to'))
    await files.transferEntries('disk', [`${at('link')}/`], 'disk', `${at('to')}/`, { mode: 'move' })
    assert.equal(fs.readFileSync(at('data/file'), 'utf8'), 'precious', 'a moved link leaves what it led to')
    assert.equal(fs.existsSync(at('to/link/file')), true)
    assert.equal(fs.existsSync(at('link')), false)
    console.log('PASS of a link only the link is moved')

    reset()
    const kinds = async (file: string) => {
      const { exists, isDirectory, isSymbolicLink } = await files.statPath('disk', `${at()}/${file}`)
      return `${exists} ${isDirectory} ${isSymbolicLink === true}`
    }
    assert.deepEqual(
      await Promise.all(['link/', 'file-link', 'broken', 'circle', 'data/', 'data/file', 'none'].map(kinds)),
      ['true true true', 'true false true', 'false false true', 'false false true', 'true true false', 'true false false', 'false false false']
    )
    fs.writeFileSync(at('new'), 'new')
    const copy = (conflictStrategy: 'error' | 'overwrite') =>
      files.transferEntries('disk', [at('new')], 'disk', at(), { targetName: 'broken', conflictStrategy })
    await assert.rejects(copy('error'), /already exists/, 'a link that leads nowhere has the name')
    await copy('overwrite')
    assert.equal(fs.lstatSync(at('broken')).isSymbolicLink(), false)
    assert.equal(fs.existsSync(at('nowhere')), false, 'nothing is written through it')
    console.log('PASS a link is told from what it leads to')

    execFileSync('mkfifo', [at('pipe')])
    fs.symlinkSync('pipe', at('to-pipe'))
    const refused = /Not a regular file \(a pipe, a socket or a device\)/
    const inTime = async <Result>(promise: Promise<Result>, what: string): Promise<Result> =>
      await Promise.race([
        promise,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`${what} hangs`)), 3_000).unref()),
      ])
    const content = Buffer.from('x')
    for (const file of [at('pipe'), at('to-pipe'), '/dev/null']) {
      const operations: Record<string, () => Promise<unknown>> = {
        read: () => files.readFileChunk('disk', file, 0, 10),
        'read behind the beginning': () => files.readFileChunk('disk', file, 5, 10),
        'read as text': () => files.readTextFile('disk', file),
        'read as bytes': () => files.readFileBase64('disk', file),
        download: () => files.downloadToLocalFile('disk', file, at('downloaded')),
        write: () => files.writeFileChunk('disk', file, 0, content, true),
        'write with rights': () => files.writeFileChunk('disk', file, 0, content, true, 0o644),
        'write as text': () => files.writeTextFile('disk', file, 'x'),
        'write as bytes': () => files.writeFileBase64('disk', file, content.toString('base64')),
        edit: () => editTextFileExactly(terminals, 'disk', file, [{ oldText: 'a', newText: 'b' }], new AbortController().signal),
        'read by the agent': () => terminals.readFile('disk', file),
        'written by the agent': () => terminals.writeFile('disk', file, 'x'),
      }
      for (const [name, operation] of Object.entries(operations)) {
        await assert.rejects(inTime(operation(), `${name} of ${file}`), refused, `${name} of ${file}`)
      }
    }
    assert.equal((await inTime(files.readTextFile('disk', at('data/file')), 'another file')).content, 'precious')
    await files.deletePath('disk', at('pipe'))
    assert.equal(fs.existsSync(at('pipe')), false, 'it can still be deleted')
    console.log('PASS a pipe or a device is refused by whatever would open it, and blocks nothing')
    console.log('All link tests passed.')
  } finally {
    terminals.kill('disk')
    restore()
  }
}

skipWithoutPseudoTerminals()
void run().then(
  () => process.exit(0),
  (error) => {
    console.error(error)
    process.exit(1)
  }
)
