import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import * as pty from 'node-pty'
import { interruptCommand, runCommand } from '../../Gateway/remoteTerminals'
import { TerminalService } from '../../TerminalService'
import type { TerminalConfig } from '../../../types'
import { runInGroups } from '../testing/realShellGroups'
import { useScratchShellHome } from '../testing/scratchShellHome'
import { startSshShellServer } from '../testing/sshShellServer'

/**
 * Ctrl+C in real shells, compared with the same shell in a plain pty without GyShell: what GyShell starts, and what is
 * typed by hand before and after that, must end like there. `--print` shows the comparison.
 */

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const signal = new AbortController().signal
const waitUntil = async (test: () => boolean, message: string, ms = 10_000): Promise<void> => {
  const deadline = Date.now() + ms
  while (!test()) {
    if (Date.now() > deadline) throw new Error(message)
    await pause(20)
  }
}
const withoutControls = (text: string): string =>
  text.replace(/\x1b\][^\x07]*\x07|\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b[=>]/g, '')

/** Each prints AFTER when the shell goes on behind the place where it was interrupted. */
const CASES: Record<string, string> = {
  'one command': 'sleep 20',
  list: 'sleep 20; echo AFT""ER',
  'and-list': 'sleep 20 && echo AFT""ER',
  loop: 'while :; do echo round; sleep 0.2; done; echo AFT""ER',
  'loop of builtins': 'while :; do :; done; echo AFT""ER',
  function: 'work() { sleep 20; echo AFT""ER; }; work; echo AFT""ER',
  pipeline: 'sleep 20 | cat; echo AFT""ER',
  subshell: '(sleep 20; echo AFT""ER); echo AFT""ER',
  'background and wait': 'sleep 20 & wait; echo AFT""ER',
  'nested bash': `bash -c 'sleep 20; echo AFT""ER'; echo AFT""ER`,
  'command substitution': 'x=$(sleep 20; echo AFT""ER); echo AFT""ER$x',
}

/** Plain zsh itself leaves 0, 2 or 130 behind such a loop, by chance: only the stopping can be compared. */
const RANDOM_CODE = 'loop of builtins'

interface Outcome {
  /** The shell was back at its prompt. */
  ended: boolean
  wentOn: boolean
  code: string
}

const describe = ({ ended, wentOn, code }: Outcome, name: string): string =>
  ended
    ? `${wentOn ? 'goes on' : 'stops'}${name === RANDOM_CODE ? '' : `, ${code}`}`
    : 'cannot be stopped'

const useHome = (): ReturnType<typeof useScratchShellHome> => {
  const home = useScratchShellHome('interrupt')
  fs.writeFileSync(path.join(home.folder, '.zshrc'), "PROMPT='$ '\n")
  fs.writeFileSync(path.join(home.folder, '.bash_profile'), "PS1='$ '\n")
  return home
}

/** Types a line, presses Ctrl+C, and asks the shell for the exit code. */
const typeAndInterrupt = async (
  write: (data: string) => void,
  read: () => string,
  line: string,
  canLoseOne = false
): Promise<Outcome> => {
  const start = read().length
  write(`${line}\r`)
  await pause(700)
  const interruptAndAsk = async (): Promise<string | undefined> => {
    write('\x03')
    await pause(400)
    const mark = `code${Math.random().toString(36).slice(2, 8)}`
    write(`echo ${mark.slice(0, 5)}""${mark.slice(5)}=$?\r`)
    const answer = new RegExp(`${mark}=(\\d+)`)
    return await waitUntil(() => answer.test(read().slice(start)), '', 2_500).then(
      () => answer.exec(read().slice(start))?.[1],
      () => undefined
    )
  }
  const code = (await interruptAndAsk()) ?? (canLoseOne ? await interruptAndAsk() : undefined)
  const text = read().slice(start)
  return { ended: code !== undefined, wentOn: text.includes('AFTER'), code: code ?? '' }
}

const inPlainPty = async (shell: string, line: string, folder: string): Promise<Outcome> => {
  const terminal = pty.spawn(shell, ['-l', '-i'], {
    cols: 200,
    rows: 24,
    cwd: folder,
    env: { ...process.env, TERM: 'xterm-256color' } as Record<string, string>,
  })
  let text = ''
  terminal.onData((data) => (text += data))
  try {
    await waitUntil(() => withoutControls(text).includes('$ '), `${shell} does not start`)
    return await typeAndInterrupt((data) => terminal.write(data), () => withoutControls(text), line)
  } finally {
    terminal.kill('SIGKILL')
  }
}

/** Where the tabs of a case are: on this machine, or over SSH. */
interface Place {
  name: string
  shell: string
  folder: string
  configure: (id: string) => TerminalConfig
}

let tabs = 0
const withTab = async <Result>(
  { folder, configure }: Place,
  use: (service: TerminalService, id: string) => Promise<Result>
): Promise<Result> => {
  const service = new TerminalService({ sshKnownHostsPath: path.join(folder, 'known_hosts') })
  service.setRawEventPublisher(() => {})
  const id = `interrupt-${(tabs += 1)}`
  try {
    await service.createTerminal(configure(id))
    await waitUntil(() => isFree(service, id), 'not ready', 20_000)
    return await use(service, id)
  } finally {
    service.kill(id)
  }
}
const isFree = (service: TerminalService, id: string): boolean =>
  service.getTerminalRuntimeSnapshot(id)?.canRunCommand === true
const readTab = (service: TerminalService, id: string) => () =>
  withoutControls(service.getBufferDelta(id, 0))

const run = (service: TerminalService, id: string, command: string, waitMs = 10_000) =>
  runCommand(service, id, { command }, { waitMs, maxBytes: 10_000 }, signal)
const printed = (report: { output: { parts: Array<{ text: string }> } } | undefined): string =>
  (report?.output.parts ?? []).map((part) => part.text).join('')

const throughGyShell = async (service: TerminalService, id: string, line: string): Promise<Outcome> => {
  const started = await run(service, id, line, 700)
  assert.equal(started.state, 'running')
  const { report } = await interruptCommand(service, id, started.commandId, 10_000, signal)
  if (report?.state !== 'finished') return { ended: false, wentOn: false, code: '' }
  // Whatever the shell still did, it did before this.
  await run(service, id, 'true')
  return {
    ended: true,
    wentOn: readTab(service, id)().includes('AFTER'),
    code: String(report.exitCode),
  }
}

const runCase = async (name: string, fn: () => Promise<void>): Promise<void> => {
  await fn()
  console.log(`PASS ${name}`)
}

/** What GyShell starts, beyond single lines. */
const checkCommands = async (place: Place): Promise<void> => {
  const { name, folder, shell } = place
  const isZsh = shell.endsWith('zsh')
  const interrupt = async (service: TerminalService, id: string, command: string) => {
    const started = await run(service, id, command, 700)
    assert.equal(started.state, 'running', command)
    const { report, tab } = await interruptCommand(service, id, started.commandId, 10_000, signal)
    return { report, tab, output: printed(report) }
  }

  await runCase(`${name}: a script stops as a whole, sent inline, by file or in a subshell; the shell keeps its state`, () =>
    withTab(place, async (service, id) => {
      await run(service, id, 'cd /tmp; kept=yes')
      const lines = 'sleep 20\necho AFT""ER'
      for (const script of [lines, `${': filler line\n'.repeat(300)}${lines}`, `set -e\n${lines}`, `for i in 1 2; do\n${lines}\ndone\n${lines}`]) {
        const { report, tab, output } = await interrupt(service, id, script)
        assert.equal(report?.state, 'finished')
        assert.notEqual(report?.exitCode, 0)
        assert.ok(!output.includes('AFTER'))
        assert.equal(tab.state, 'idle')
      }
      const next = await run(service, id, 'pwd\necho "$kept"\n(exit 9)')
      assert.deepEqual([printed(next).replace('/private', ''), next.exitCode], ['/tmp\nyes\n', 9])
      assert.ok(!readTab(service, id)().includes('AFTER'))
    })
  )

  await runCase(`${name}: after Ctrl+C typed commands are tracked, and traps of the user are theirs`, () =>
    withTab(place, async (service, id) => {
      const type = async (line: string): Promise<void> => {
        const before = service.getTerminalActivities(id).length
        service.write(id, `${line}\r`)
        await waitUntil(
          () => isFree(service, id) && service.getTerminalActivities(id).filter(({ status }) => status !== 'running').length > before,
          `not tracked: ${line}`
        )
      }
      await run(service, id, "trap 'echo mine' INT")
      const before = readTab(service, id)().length
      await interrupt(service, id, 'sleep 20')
      service.write(id, '\x03')
      await waitUntil(() => readTab(service, id)().slice(before).includes('mine') && isFree(service, id), 'the INT trap is gone')
      service.write(id, '\r')
      await waitUntil(() => isFree(service, id) && service.readPromptInput(id).state === 'empty', 'no new prompt')
      await run(service, id, 'trap - INT')
      for (const [line, status] of [['true', 'succeeded'], ['false', 'failed']] as const) {
        await type(line)
        assert.equal(service.getTerminalActivities(id).reduce((last, one) => (one.startedAt >= last.startedAt ? one : last)).status, status)
      }
      assert.equal(printed(await run(service, id, 'echo tracked')), 'tracked\n')
      if (isZsh) return
      const traps = path.join(folder, 'traps')
      const typeTrap = async (line: string): Promise<void> => {
        await waitUntil(() => isFree(service, id), 'not free')
        service.write(id, `${line}\r`)
        await pause(300)
      }
      await typeTrap("trap 'traced=yes' DEBUG")
      await interrupt(service, id, 'while :; do sleep 0.1; done')
      await typeTrap(`trap -p DEBUG > '${traps}'`)
      assert.match(fs.readFileSync(traps, 'utf8'), /^trap -- 'traced=yes' DEBUG\n$/)
    })
  )

  await runCase(`${name}: a command that removed the prompt hooks leaves a usable tab when it is interrupted`, () =>
    withTab(place, async (service, id) => {
      const remove = isZsh ? 'precmd_functions=(); preexec_functions=()' : 'unset PROMPT_COMMAND'
      for (const command of [`${remove}; sleep 20`, `${remove}\nwhile :; do sleep 0.1; done`, `${remove}; work() { sleep 20; }; work`]) {
        const { report, tab } = await interrupt(service, id, command)
        assert.deepEqual([report?.state, tab.state], ['finished', 'idle'], command)
        assert.notEqual(report?.exitCode, 0)
      }
      assert.equal(printed(await run(service, id, 'echo usable')), 'usable\n')
    })
  )

  await runCase(`${name}: output of the user's own preexec hook shows, wherever the hidden line wraps`, () =>
    withTab(place, async (service, id) => {
      if (!isZsh) return
      service.resize(id, 40, 24)
      await run(service, id, 'noise() { echo HOOK_OUTPUT; }; preexec_functions+=(noise)')
      for (let length = 1; length <= 40; length += 3) {
        const before = service.getCurrentOffset(id)
        await run(service, id, `true ${'x'.repeat(length)}`)
        const shown = withoutControls(service.getBufferDelta(id, before))
        assert.ok(shown.includes('HOOK_OUTPUT'), `length ${length}`)
        assert.ok(!shown.includes('__gyshell_'))
      }
    })
  )

  await runCase(`${name}: one Ctrl+C is enough, at whatever moment of a busy loop it comes`, () =>
    withTab(place, async (service, id) => {
      for (const command of ['while :; do :; done', 'while :; do echo x > /dev/null; done']) {
        for (let round = 0; round < 16; round += 1) {
          const { commandId } = await run(service, id, command, 0)
          await waitUntil(() => service.getCommandTask(id, commandId)?.captureBoundaryState === 'capturing', 'not started')
          await pause(20 + ((round * 7) % 40))
          service.write(id, '\x03')
          await waitUntil(() => isFree(service, id), `round ${round}: ${command} goes on`, 4_000)
          // Zsh itself leaves 0, 2 or 130, by chance.
          if (isZsh) assert.equal(service.getCommandTask(id, commandId)?.exitCode, 130)
        }
      }
      const before = service.getTerminalActivities(id).length
      service.write(id, 'true\r')
      await waitUntil(() => service.getTerminalActivities(id).length > before && isFree(service, id), 'typed commands are not tracked any more')
    })
  )

  await runCase(`${name}: what ends a line by itself is not taken for Ctrl+C`, () =>
    withTab(place, async (service, id) => {
      if (!isZsh) return
      // The failed expansion comes behind a 0: zsh keeps an older code otherwise.
      for (const [command, code] of [['return 0', 0], [': ${nope?bad}; echo on', 1], ['return 2; echo on', 2], ['(exit 2); return', 2], ['(exit 130)', 130]] as const) {
        assert.equal((await run(service, id, command)).exitCode, code, command)
      }
    })
  )

  await runCase(`${name}: a program that handles Ctrl+C gets it, and is ended by nobody else`, () =>
    withTab(place, async (service, id) => {
      const program = path.join(folder, 'program.cjs')
      fs.writeFileSync(program, "let n = 0; process.on('SIGINT', () => { n += 1; console.log('got ' + n); if (n === 2) process.exit(7) }); setInterval(() => {}, 1000); console.log('ready')")
      const started = await run(service, id, `'${process.execPath}' '${program}'`, 1_500)
      const first = await interruptCommand(service, id, started.commandId, 10_000, signal)
      assert.deepEqual([first.interrupted, first.report?.state, printed(first.report).endsWith('got 1\n')], [true, 'running', true])
      const second = await interruptCommand(service, id, started.commandId, 10_000, signal)
      assert.deepEqual([second.report?.state, second.report?.exitCode], ['finished', 7])
    })
  )

  await runCase(`${name}: a command of GyShell's agent that it does not wait for`, () =>
    withTab(place, async (service, id) => {
      const taskId = await service.runCommandNoWait(id, 'for i in 1 2 3; do sleep 20; echo AFT""ER; done; echo AFT""ER')
      await waitUntil(() => service.getCommandTask(id, taskId)?.captureBoundaryState === 'capturing', 'not started')
      await pause(300)
      service.write(id, '\x03')
      const { exitCode } = await service.waitForTask(id, taskId)
      assert.ok(exitCode !== undefined && exitCode !== 0, `exit code ${exitCode}`)
      await waitUntil(() => isFree(service, id), 'not free')
      assert.ok(!readTab(service, id)().includes('AFTER'))
    })
  )
}

/** A tab is free again after a typed command, whatever was typed into that; and never while a line typed ahead runs. */
const checkTypedCommands = async (place: Place): Promise<void> => {
  const { name, shell } = place
  const free = (service: TerminalService, id: string) => waitUntil(() => isFree(service, id), 'the tab stays busy', 4_000)
  await runCase(`${name}: a typed command that got Ctrl+C, an answer or a whole shell session leaves the tab free`, () =>
    withTab(place, async (service, id) => {
      for (const [line, ...inputs] of [
        ['sleep 20', '\x03'],
        ['read answer', 'yes\r'],
        ['cat', 'one\r', 'two\r', '\x04'],
        [shell === '/bin/zsh' ? 'zsh -f' : 'bash --norc', 'true\r', 'exit\r'],
        ['sh', 'true\r', '\x04'],
      ]) {
        service.write(id, `${line}\r`)
        await waitUntil(() => !isFree(service, id), 'not started')
        for (const input of inputs) {
          await pause(500)
          assert.ok(!isFree(service, id), `free while ${line} runs`)
          service.write(id, input)
        }
        await free(service, id)
        assert.equal(printed(await run(service, id, 'echo free')), 'free\n', `after ${line}`)
      }
    })
  )
  await runCase(`${name}: lines typed ahead keep the tab busy until the last has ended`, () =>
    withTab(place, async (service, id) => {
      const seen: string[] = []
      service.write(id, 'sleep 0.5\r')
      service.write(id, '\r')
      service.write(id, 'sleep 0.5\r\rsleep 0.5\r')
      service.write(id, 'sleep 1; echo LA""ST\r')
      const timer = setInterval(() => {
        if (isFree(service, id) && !readTab(service, id)().includes('LAST')) seen.push('free too early')
      }, 2)
      try {
        await waitUntil(() => readTab(service, id)().includes('LAST'), 'the last line did not run')
      } finally {
        clearInterval(timer)
      }
      assert.deepEqual(seen, [])
      await free(service, id)
    })
  )
}

/** The same lines through GyShell, typed in a fresh tab, and typed after a command of GyShell. */
const compare = async (place: Place, names: readonly string[], shows: boolean): Promise<void> => {
  const failures: string[] = []
  for (const name of names) {
    const line = CASES[name]
    const plain = describe(await inPlainPty(place.shell, line, place.folder), name)
    const typeIn = (service: TerminalService, id: string) =>
      typeAndInterrupt(
        (data) => service.write(id, data),
        readTab(service, id),
        line,
        // Bash loses a Ctrl+C that comes while a DEBUG trap runs, and ours has to stay on for what is typed by hand, to
        // report it: in a loop of builtins about one of forty, measured with bash 5. A second one ends it.
        place.shell.endsWith('bash') && name === RANDOM_CODE
      )
    const [exec, fresh, after] = await Promise.all([
      withTab(place, (service, id) => throughGyShell(service, id, line)),
      withTab(place, typeIn),
      withTab(place, async (service, id) => {
        await run(service, id, 'true')
        await waitUntil(() => service.readPromptInput(id).state === 'empty', 'no prompt')
        return await typeIn(service, id)
      }),
    ])
    if (!exec.wentOn && exec.code === '0') failures.push(`${name}: interrupted, but exit code 0`)
    for (const [how, outcome] of Object.entries({ exec, 'typed in a fresh tab': fresh, 'typed after exec': after })) {
      let [result, expected] = [describe(outcome, name), plain]
      if (how === 'exec' && place.shell.endsWith('zsh') && expected.startsWith('stops')) {
        // For a command that GyShell started, an interrupt always reads the same.
        result = `${outcome.ended && !outcome.wentOn ? 'stops' : result}, ${outcome.code}`
        expected = 'stops, 130'
      }
      if (shows) console.log(`${place.name} | ${name} | plain: ${expected} | ${how}: ${result}${result === expected ? '' : '  <<<'}`)
      if (result !== expected) failures.push(`${name}, ${how}: ${result}, but in a plain pty: ${expected}`)
    }
  }
  assert.deepEqual(failures, [], place.name)
  console.log(`PASS ${place.name}: Ctrl+C ends what it ends in a plain pty, and nothing else (${names.join(', ')})`)
}

/** A shell on this machine, or the same one behind an SSH server. */
const withPlace = async (shell: string, isRemote: boolean, use: (place: Place) => Promise<void>): Promise<void> => {
  const { folder, restore } = useHome()
  const server = isRemote ? await startSshShellServer(shell, folder) : undefined
  try {
    await use({
      name: server ? `${shell} over SSH` : shell,
      shell,
      folder,
      configure:
        server?.configure ??
        ((id) => ({ type: 'local', id, title: id, shell, cols: 200, rows: 24, cwd: folder })),
    })
  } finally {
    server?.close()
    restore()
  }
}

const main = async (): Promise<void> => {
  if (process.platform === 'win32') return
  const shows = process.argv.includes('--print')
  const shells = ['/bin/bash', '/bin/zsh', '/opt/homebrew/bin/bash', '/usr/bin/zsh'].filter((shell) => fs.existsSync(shell))
  const names = Object.keys(CASES)
  const parts = [names.slice(0, 6), names.slice(6)]
  const groups: Record<string, () => Promise<void>> = {}
  for (const shell of shells) {
    for (const isRemote of [false, true]) {
      const where = `${shell}${isRemote ? ' over SSH' : ''}`
      parts.forEach((part, index) => {
        groups[`${where}, comparison ${index + 1}`] = () =>
          withPlace(shell, isRemote, (place) => compare(place, part, shows))
      })
      groups[`${where}, commands`] = () => withPlace(shell, isRemote, checkCommands)
      groups[`${where}, typed commands`] = () => withPlace(shell, isRemote, checkTypedCommands)
    }
  }
  await runInGroups(groups)
}

void main().then(
  () => process.exit(0),
  (error) => {
    console.error(error)
    process.exit(1)
  }
)
