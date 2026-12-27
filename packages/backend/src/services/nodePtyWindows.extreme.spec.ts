/**
 * Extreme tests for local terminals on Windows, run on macOS and Linux: node-pty's real JavaScript for Windows and the
 * real TerminalService, with only the native layer of ConPTY replaced. They show how the two work together, not what
 * Windows does.
 */
import assert from 'node:assert/strict'
import childProcess, { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import Module from 'node:module'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'

if (process.platform === 'win32') {
  console.log('SKIP Windows terminal tests (they replace the native layer that is real here)')
  process.exit(0)
}

// Short: the path of a Unix socket has at most 104 bytes.
const folder = fs.mkdtempSync('/tmp/gyw-')
const shell = path.join(folder, 'pwsh.exe')
/** Not PowerShell: its output is passed on at once, without waiting for a marker. */
const plainShell = path.join(folder, 'bash.exe')
for (const file of [shell, plainShell]) fs.writeFileSync(file, '')
process.env.TMPDIR = folder // what the terminals keep while they are open
/** node-pty ends the process of a closed terminal by its pid: this one must not exist on any system. */
const NO_PROCESS = 999_999_999
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
/** Until it is so, however busy the machine is. */
const until = async (what: string, isSo: () => boolean): Promise<void> => {
  for (let waited = 0; !isSo(); waited += 20) {
    assert.ok(waited < 15_000, `still not: ${what}`)
    await pause(20)
  }
}

/** What a shell does once Windows was asked to start it. */
interface ShellScript {
  prints?: string
  refusedWith?: number
  printsAfterMs?: number
  endsAfterMs?: number
}
let script: ShellScript = {}
let starts = 0
const usedBundledConpty: boolean[] = []
const sizes: string[] = []
const outputs = new Map<number, net.Socket>()

/** The functions of conpty.node. The pipes are a FIFO and a Unix socket here. */
const nativeConpty = {
  startProcess(_file: string, _cols: number, _rows: number, _debug: boolean, _name: string, _cursor: boolean, bundled: boolean) {
    starts += 1
    usedBundledConpty.push(bundled)
    const conin = path.join(folder, `in${starts}`)
    const conout = path.join(folder, `out${starts}`)
    execFileSync('mkfifo', [conin])
    fs.openSync(conin, fs.constants.O_RDWR) // a reader, so that opening it for writing does not block
    const id = starts
    net.createServer((socket) => outputs.set(id, socket)).listen(conout)
    return { pty: id, fd: -1, conin, conout }
  },
  connect(id: number, _command: string, _cwd: string, _env: string[], _bundled: boolean, onExit: (code: number) => void) {
    const { refusedWith, prints = 'from the shell\r\n', printsAfterMs, endsAfterMs } = script
    if (refusedWith) throw new Error(`Cannot create process, error code: ${refusedWith}`)
    const print = (): void => {
      const output = outputs.get(id)
      // the older node-pty asks for the shell before it listens to its output
      if (output) output.write(prints)
      else setTimeout(print, 5)
    }
    if (printsAfterMs !== undefined) setTimeout(print, printsAfterMs)
    if (endsAfterMs !== undefined) setTimeout(() => onExit(7), endsAfterMs)
    return { pid: NO_PROCESS }
  },
  resize: (_id: number, cols: number, rows: number) => void sizes.push(`${cols}x${rows}`),
  clear: () => undefined,
  kill: () => undefined,
  reparent: () => false,
}
/** The functions of pty.node, which is winpty. */
const nativeWinpty = {
  startProcess: () => {
    if (script.refusedWith) {
      starts += 1
      throw new Error('Unable to start terminal process: CreateProcess failed')
    }
    const { pty, fd, conin, conout } = nativeConpty.startProcess('', 0, 0, false, '', false, false)
    return { pty, fd, conin, conout, pid: NO_PROCESS, innerPid: NO_PROCESS }
  },
  getExitCode: () => -1,
  getProcessList: () => [],
  resize: () => undefined,
  kill: () => undefined,
}
type Load = (this: unknown, request: string, ...rest: unknown[]) => unknown
const loader = Module as unknown as { _load: Load; syncBuiltinESMExports: () => void }
const load = loader._load
loader._load = function (request, ...rest) {
  if (request.endsWith('/conpty.node')) return nativeConpty
  return request.endsWith('/pty.node') ? nativeWinpty : load.call(this, request, ...rest)
}
let release = '10.0.22631'
Object.defineProperty(process, 'platform', { value: 'win32' })
Object.assign(os, { platform: () => 'win32', release: () => release })
loader.syncBuiltinESMExports()

const uncaught: string[] = []
process.on('uncaughtException', (error) => uncaught.push(error.message))

const run = async (): Promise<void> => {
  const { TerminalService } = await import('./TerminalService')
  const service = new TerminalService()
  /** What the window is sent, in order. */
  const sent: Array<{ channel: string; terminalId: string; data?: string }> = []
  service.setRawEventPublisher((channel, payload) => void sent.push({ channel, ...(payload as object) } as never))
  const exitOf = (id: string) => sent.findIndex((event) => event.channel === 'terminal:exit' && event.terminalId === id)
  const sentBeforeExit = (id: string) =>
    sent
      .slice(0, exitOf(id))
      .filter((event) => event.channel === 'terminal:data' && event.terminalId === id)
      .map((event) => event.data)
      .join('')
  const open = async (id: string, next: ShellScript, file = shell) => {
    script = next
    const before = starts
    await service.createTerminal({ type: 'local', id, title: id, cols: 80, rows: 24, shell: file, cwd: folder } as never)
    return { starts: () => starts - before, shown: () => service.getBufferDelta(id, 0) }
  }
  const runCase = async (name: string, fn: () => Promise<void>): Promise<void> => {
    sizes.length = 0
    usedBundledConpty.length = 0
    await fn()
    assert.deepEqual(uncaught, [], `${name}: no error is left for the process`)
    console.log(`PASS ${name}`)
  }

  await runCase('a shell that Windows refuses says so in its tab, and is not started again', async () => {
    const tab = await open('refused', { refusedWith: 5 })
    await until('its end is reported', () => exitOf('refused') >= 0)
    for (const text of [tab.shown(), sentBeforeExit('refused')]) {
      assert.match(text, /could not be started \(Windows error 5\): .*pwsh\.exe/)
    }
    assert.equal(service.getTerminalRuntimeSnapshot('refused')?.runtimeState, 'exited')
    assert.equal(tab.starts(), 1)
  })

  await runCase('on older Windows builds as well', async () => {
    for (const [id, windowsRelease, told] of [
      ['refused-2019', '10.0.17763', /could not be started \(Windows error 5\): .*pwsh\.exe/],
      ['refused-2016', '10.0.14393', /could not be started: .*pwsh\.exe/],
    ] as const) {
      release = windowsRelease
      const tab = await open(id, { refusedWith: 5 })
      release = '10.0.22631'
      await until('its end is reported', () => exitOf(id) >= 0)
      for (const text of [tab.shown(), sentBeforeExit(id)]) assert.match(text, told)
      assert.equal(tab.starts(), 1)
    }
    assert.deepEqual(fs.readdirSync(folder).filter((name) => name.startsWith('gyshell-winps-')), [], 'nothing is left of them')
  })

  await runCase('a shell that dies at once is not started again, although the end is reported a second late', async () => {
    const tab = await open('short', { printsAfterMs: 20, endsAfterMs: 100 })
    await until('its end is reported', () => exitOf('short') >= 0)
    await pause(500)
    assert.equal(tab.starts(), 1)
    await until('the screen has the message', () => /ended right after/.test(service.getRecentOutput('short', 24)))
    for (const text of [tab.shown(), sentBeforeExit('short')]) {
      assert.match(text, /ended right after its start, with exit code 7/, 'the window gets it before the end')
    }
    assert.doesNotMatch(tab.shown(), /could not be started|startup files/)
  })

  await runCase('a size that comes before the first output is taken with it', async () => {
    await open('sized', { printsAfterMs: 150 })
    service.resize('sized', 100, 30)
    service.resize('sized', 120, 40)
    assert.deepEqual(sizes, [], 'node-pty cannot take it yet')
    await until('a size is taken', () => sizes.length > 0)
    assert.equal(sizes[0], '120x40', 'the last one')
    service.resize('sized', 90, 20)
    assert.equal(sizes.at(-1), '90x20', 'from then on at once')
  })

  await runCase('a repaint leaves the terminal with the size that was asked for last', async () => {
    const { NodePtyBackend } = await import('./NodePtyBackend')
    const backend = new NodePtyBackend()
    script = { printsAfterMs: 200 }
    await backend.spawn({ type: 'local', id: 'repaint', title: 'repaint', cols: 80, rows: 24, shell, cwd: folder } as never)
    assert.equal(backend.requestRepaint('repaint'), false, 'nothing is drawn yet')
    const instance = (backend as unknown as { ptys: Map<string, { hasPrinted?: boolean }> }).ptys.get('repaint')
    await until('it has printed', () => instance?.hasPrinted === true)
    await pause(50)
    assert.equal(backend.requestRepaint('repaint'), true)
    backend.resize('repaint', 120, 40)
    await until('the repaint is over', () => sizes.length >= 3)
    assert.deepEqual(sizes, ['80x23', '120x40', '120x40'], 'not the one from before the repaint')
  })

  await runCase('a repaint asked for with the first output keeps the pause between its two sizes', async () => {
    const { NodePtyBackend } = await import('./NodePtyBackend')
    const backend = new NodePtyBackend()
    script = { printsAfterMs: 50 }
    await backend.spawn({ type: 'local', id: 'early', title: 'early', cols: 80, rows: 24, shell: plainShell, cwd: folder } as never)
    backend.resize('early', 100, 30)
    backend.onData('early', () => void backend.requestRepaint('early'))
    await until('a size is taken', () => sizes.length > 0)
    assert.deepEqual(sizes, ['100x29'], 'the console has time to see the first one')
    await until('the repaint is over', () => sizes.length > 1)
    assert.deepEqual(sizes, ['100x29', '100x30'])
  })

  await runCase('a tab closed before the first output takes no size any more', async () => {
    await open('closed', { printsAfterMs: 60 })
    service.resize('closed', 100, 30)
    service.kill('closed')
    await pause(400)
    assert.deepEqual(sizes, [])
  })

  await runCase('closing a tab starts no helper process, which would be a second GyShell in the packaged app', async () => {
    const tab = await open('running', { printsAfterMs: 10 }, plainShell)
    // node-pty closes a terminal only after its first output
    await until('it has printed', () => tab.shown().includes('from the shell'))
    const { fork } = childProcess
    let forks = 0
    childProcess.fork = (() => {
      forks += 1
      throw new Error('a helper process')
    }) as typeof fork
    try {
      service.kill('running')
      await pause(100)
    } finally {
      childProcess.fork = fork
    }
    assert.equal(forks, 0)
  })

  await runCase('a size for a shell that has ended is no error, whether it had printed or not', async () => {
    await open('printed', { printsAfterMs: 10, endsAfterMs: 150 })
    await pause(350)
    service.resize('printed', 100, 30)
    await open('silent', { printsAfterMs: 120, endsAfterMs: 40 })
    service.resize('silent', 100, 30)
    await pause(1_600)
  })

  await runCase('the question of the bundled ConPTY is answered once, and does not reach the window', async () => {
    const { NodePtyBackend } = await import('./NodePtyBackend')
    const typedInto = async (id: string, windowsRelease: string) => {
      release = windowsRelease
      const backend = new NodePtyBackend()
      script = { prints: '\x1b[1t\x1b[c\x1b[?1004hhello', printsAfterMs: 20 }
      await backend.spawn({ type: 'local', id, title: id, cols: 80, rows: 24, shell: plainShell, cwd: folder } as never)
      const typed: string[] = []
      const { pty } = (backend as unknown as { ptys: Map<string, { pty: { write: (data: string) => void } }> }).ptys.get(id)!
      pty.write = (data) => void typed.push(data)
      let shown = ''
      backend.onData(id, (data) => { shown += data })
      await until('it has printed', () => shown.includes('hello'))
      outputs.get(starts)?.write('\x1b[c!') // from a program that runs in it: for the window to answer
      await until('it has printed again', () => shown.endsWith('!'))
      release = '10.0.22631'
      return { typed, shown }
    }
    assert.deepEqual(await typedInto('asks', '10.0.17763'), {
      typed: ['\x1b[?1;2c'],
      shown: '\x1b[1t\x1b[?1004hhello\x1b[c!',
    })
    assert.deepEqual((await typedInto('asks-newer', '10.0.22631')).typed, [])
  })

  await runCase('a shell that has ended is not ended again by its pid, which may be another process by now', async () => {
    const { NodePtyBackend } = await import('./NodePtyBackend')
    const killed: unknown[] = []
    const { kill } = process
    process.kill = ((pid: number) => killed.push(pid)) as unknown as typeof kill
    try {
      for (const [id, endsAfterMs] of [['alive', undefined], ['ended', 60]] as const) {
        const backend = new NodePtyBackend()
        script = { printsAfterMs: 10, endsAfterMs }
        await backend.spawn({ type: 'local', id, title: id, cols: 80, rows: 24, shell: plainShell, cwd: folder } as never)
        let shown = ''
        backend.onData(id, (data) => { shown += data })
        await until('it has printed', () => shown.length > 0)
        await pause(200) // the end is known by now, and not reported yet
        killed.length = 0
        backend.kill(id)
        await pause(20)
        assert.deepEqual(killed, id === 'alive' ? [NO_PROCESS] : [], id)
      }
    } finally {
      process.kill = kill
    }
  })

  await runCase('PowerShell on winpty gets ready, whose lines end without a line break', async () => {
    const { NodePtyBackend } = await import('./NodePtyBackend')
    release = '10.0.14393'
    const backend = new NodePtyBackend()
    await backend.spawn({ type: 'local', id: 'winpty', title: 'winpty', cols: 80, rows: 24, shell, cwd: folder } as never)
    release = '10.0.22631'
    let shown = ''
    backend.onData('winpty', (data) => { shown += data })
    await until('its output is listened to', () => outputs.has(starts))
    const marker = `__GYSHELL_READY__:${backend.getCommandProtocolToken('winpty')}`
    outputs.get(starts)?.write(`startup noise\x1b[?25l\r\n${marker}\x1b[0K\x1b[?25h`)
    outputs.get(starts)?.write('\r\nPS C:\\> ')
    await until('the prompt is passed on', () => shown.includes('PS C:\\> '))
    assert.doesNotMatch(shown, /startup noise|GYSHELL_READY/)
  })

  await runCase('Windows builds whose own ConPTY is too old use the bundled one', async () => {
    release = '10.0.17763'
    await open('server-2019', { printsAfterMs: 10 })
    release = '10.0.22631'
    await open('windows-11', { printsAfterMs: 10 })
    assert.deepEqual(usedBundledConpty, [true, false])
  })
}

run()
  .then(() => console.log('All Windows terminal tests passed.'))
  .catch((error) => {
    console.error(error)
    process.exitCode = 1
  })
  .finally(() => {
    fs.rmSync(folder, { recursive: true, force: true })
    process.exit()
  })
