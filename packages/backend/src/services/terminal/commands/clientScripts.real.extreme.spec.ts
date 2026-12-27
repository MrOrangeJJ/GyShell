import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { TerminalService } from '../../TerminalService'
import { runCommand } from '../../Gateway/remoteTerminals'
import { buildWindowsPowerShellScriptLine } from '../../windowsPowerShellTracking'
import { buildUnixDispatchedCommand } from '../CommandStreamProtocol'
import { useScratchShellHome } from '../testing/scratchShellHome'
import { INLINE_SCRIPT_MAX_BYTES, stageUnixScript } from './stagedScript'
import { skipWithoutPseudoTerminals } from '../testing/realShellGroups'

/** Scripts of a client (gyll exec) in real shells: whole, in the tab's own shell, and leaving no file behind. */

const runCase = async (name: string, fn: () => Promise<void> | void): Promise<void> => {
  await fn()
  console.log(`PASS ${name}`)
}

const signal = new AbortController().signal
const wait = { waitMs: 30_000, maxBytes: 100_000 }

const waitUntil = async (test: () => boolean, message: string): Promise<void> => {
  const deadline = Date.now() + 30_000
  while (!test()) {
    if (Date.now() > deadline) throw new Error(message)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

const checkShell = async (shell: string): Promise<void> => {
  const name = path.basename(shell)
  // Staged files go where TMPDIR of the tab says: a folder of this test shows what is left.
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'gyshell-scripts-'))
  const previous = { TMPDIR: process.env.TMPDIR, ZDOTDIR: process.env.ZDOTDIR }
  process.env.TMPDIR = temporary
  process.env.ZDOTDIR = temporary
  const staged = (): string[] =>
    fs.readdirSync(temporary).filter((file) => file.startsWith('gyshell-script.'))
  const service = new TerminalService()
  service.setRawEventPublisher(() => {})
  const id = `scripts-${name}`
  try {
    await service.createTerminal({ type: 'local', id, title: name, shell, cols: 80, rows: 24, cwd: temporary })
    await waitUntil(() => service.getTerminalRuntimeSnapshot(id)?.canRunCommand === true, `${name} is not ready`)
    const run = async (command: string) => {
      const report = await runCommand(service, id, { command }, wait, signal)
      return { ...report, text: report.output.parts.map((part) => part.text).join('') }
    }
    const filler = (bytes: number): string => ': filler line\n'.repeat(Math.ceil(bytes / 14))

    await runCase(`${name}: a script of several lines runs in the tab's shell, any character intact`, async () => {
      const report = await run(`KEPT='a b'\nfor i in 1 2; do\n  printf '%s\\n' "$i $KEPT"\ndone\ncat <<'X'\n$HOME \`id\` "q" 'z' \\n 中文 😀 ü\nX\n(exit 3)`)
      assert.deepEqual([report.exitCode, report.text], [3, '1 a b\n2 a b\n$HOME `id` "q" \'z\' \\n 中文 😀 ü\n'])
      assert.equal((await run('echo "$KEPT"')).text, 'a b\n')
    })

    await runCase(`${name}: a script larger than the line editor takes runs the same way and leaves no file`, async () => {
      for (const bytes of [INLINE_SCRIPT_MAX_BYTES - 200, INLINE_SCRIPT_MAX_BYTES + 200, 200_000]) {
        const report = await run(`${filler(bytes)}BIG=${bytes}\necho "size ${bytes} 中文"\n(exit 4)`)
        assert.deepEqual([report.exitCode, report.text], [4, `size ${bytes} 中文\n`])
        assert.equal((await run('echo $BIG')).text, `${bytes}\n`)
        assert.deepEqual(staged(), [])
      }
    })

    await runCase(`${name}: the history has what ran, and no line for a file that is gone`, async () => {
      await run('echo short')
      await run(`${filler(INLINE_SCRIPT_MAX_BYTES + 200)}exit 0`)
      const history = (await run(name.includes('zsh') ? 'fc -ln 1' : 'history')).text
      assert.match(history, /for i in 1 2; do/)
      assert.match(history, /echo short/)
      assert.doesNotMatch(history, /gyshell-script|__gyshell_/)
    })

    await runCase(`${name}: exit and set -e end the script and not the tab`, async () => {
      for (const lead of ['', filler(INLINE_SCRIPT_MAX_BYTES)]) {
        const ended = await run(`${lead}echo one\nexit 7`)
        assert.deepEqual([ended.exitCode, ended.text, ended.isolated], [7, 'one\n', true])
        const strict = await run(`${lead}set -e\necho two\nfalse\necho never`)
        assert.deepEqual([strict.exitCode, strict.text], [1, 'two\n'])
        assert.equal((await run('echo alive')).text, 'alive\n')
      }
      assert.deepEqual(staged(), [])
    })

    await runCase(`${name}: Ctrl+C at the prompt works after a command, and a trap of the user stays`, async () => {
      const isBack = () => service.getTerminalRuntimeSnapshot(id)?.canRunCommand === true
      for (let round = 0; round < 2; round += 1) {
        assert.equal((await run('echo before')).text, 'before\n')
        await waitUntil(() => service.readPromptInput(id).state === 'empty', 'no prompt')
        service.write(id, 'junk')
        await waitUntil(() => service.readPromptInput(id).text === 'junk', 'nothing typed')
        service.write(id, '\x03')
        await waitUntil(() => isBack() && service.readPromptInput(id).state === 'empty', 'Ctrl+C did not discard the line')
      }
      await run("trap 'echo mine' INT")
      const list = `trap > "$TMPDIR/traps"; cat "$TMPDIR/traps"`
      for (let round = 0; round < 2; round += 1) {
        assert.match((await run(list)).text, /./)
      }
      service.write(id, 'trap\r')
      await waitUntil(() => isBack() && /trap -- 'echo mine' (?:SIG)?INT/.test(service.getRecentOutput(id, 20)), 'the trap of the user is gone')
      await run('trap - INT')
      const long = runCommand(service, id, { command: 'sleep 20' }, wait, signal)
      await waitUntil(() => service.getActiveTaskId(id) !== undefined, 'not started')
      await new Promise((resolve) => setTimeout(resolve, 300))
      service.interrupt(id)
      assert.equal((await long).exitCode, 130)
      assert.deepEqual(fs.readdirSync(temporary).filter((file) => file.includes('int-trap')), [])
    })

    await runCase(`${name}: text the user has not sent is neither run nor lost`, async () => {
      service.write(id, 'touch typed-by-user')
      await assert.rejects(run('echo mine'), { code: 'BUSY' })
      service.write(id, ' too')
      await assert.rejects(run('echo mine'), { code: 'BUSY' })
      assert.equal(fs.existsSync(path.join(temporary, 'typed-by-user')), false)
      service.write(id, '\r')
      await waitUntil(() => fs.existsSync(path.join(temporary, 'too')), 'the user can still send the line')
      assert.equal((await run('echo mine')).text, 'mine\n')
      service.write(id, 'junk')
      service.write(id, '\x15')
      assert.equal((await run('echo cleared')).text, 'cleared\n')
      const reading = runCommand(service, id, { command: `read ${name === 'zsh' ? '-k' : '-n'} 1 a; echo "got $a"` }, wait, signal)
      await waitUntil(() => service.getActiveTaskId(id) !== undefined, 'not started')
      await new Promise((resolve) => setTimeout(resolve, 300))
      service.write(id, 'q')
      assert.match((await reading).output.parts[0].text, /got q\n$/)
      assert.equal((await run('echo free')).text, 'free\n', 'what a program was sent is no draft')
    })

    await runCase(`${name}: a large script that is killed at its first line leaves no file either`, async () => {
      const report = runCommand(service, id, { command: `sleep 20\n${filler(INLINE_SCRIPT_MAX_BYTES)}` }, { ...wait, waitMs: 1_000 }, signal)
      assert.equal((await report).state, 'running')
      assert.deepEqual(staged(), [], 'the file is gone before the script runs')
      service.interrupt(id)
      await waitUntil(() => service.getTerminalRuntimeSnapshot(id)?.canRunCommand === true, 'not interrupted')
    })
  } finally {
    service.kill(id)
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    fs.rmSync(temporary, { recursive: true, force: true })
  }
}

const run = async (): Promise<void> => {
  await runCase('only printable ASCII is typed: Readline without a UTF-8 locale takes other bytes for Meta keys', () => {
    const wire = buildUnixDispatchedCommand('a'.repeat(32), 1, 'b'.repeat(32), 'echo ü 中文 😀 \t\x01\n~')
    assert.match(wire, /^[\x20-\x7e]*$/)
  })
  await runCase('a script for a PowerShell that reads typed input is one line', () => {
    const script = "$x = 'a'\r\n\"$x 中文\""
    const line = buildWindowsPowerShellScriptLine(script)
    assert.match(line, /^[\x20-\x7e]*$/)
    assert.equal(Buffer.from(/FromBase64String\('([^']+)'\)/.exec(line)![1], 'base64').toString('utf8'), script)
  })
  if (process.platform !== 'win32') {
    await runCase('staging: a folder with blanks and quotes, a host that prints around it, and one without a place', async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gyshell-stage-'))
      const script = `echo 'secret "$x" \`y\` ü'\n`.repeat(200)
      /** A host as an SSH backend offers it: a shell that runs what it is given, after its startup files. */
      const host = (folder: string, startup = '') => {
        const commands: string[] = []
        const backend = {
          execOnSession: async (_id: string, command: string, _timeout?: number, options?: { stdin?: string }) => {
            commands.push(command)
            const { stdout, stderr } = spawnSync('/bin/bash', ['-c', `${startup}\n${command}\necho bye`], {
              env: { PATH: process.env.PATH, TMPDIR: folder },
              input: options?.stdin ?? '',
              encoding: 'utf8',
            })
            return { stdout, stderr }
          },
        } as never
        return { backend, commands }
      }
      try {
        const odd = path.join(root, `it's a "$HOME" folder`)
        fs.mkdirSync(odd)
        const noisy = host(odd, "echo 'Welcome! </banner> /tmp/not-this'")
        const staged = await stageUnixScript(noisy.backend, 'p', script)
        assert.ok(staged)
        assert.equal(fs.readdirSync(odd).length, 1)
        const file = path.join(odd, fs.readdirSync(odd)[0])
        assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'private')
        const ran = spawnSync('/bin/bash', ['-c', `x=1; ${staged.command}`], { encoding: 'utf8' })
        assert.equal(ran.stdout, 'secret "$x" `y` ü\n'.repeat(200))
        assert.deepEqual(fs.readdirSync(odd), [])
        await (await stageUnixScript(noisy.backend, 'p', script))!.discard()
        assert.deepEqual(fs.readdirSync(odd), [], 'a script that is not started is removed')

        const gone = host(path.join(root, 'missing'))
        assert.equal(await stageUnixScript(gone.backend, 'p', script), undefined)
        const cut = host(odd, 'head() { :; }; cat() { command head -c 10; }; export -f cat')
        assert.equal(await stageUnixScript(cut.backend, 'p', script), undefined, 'a file that is not complete is not run')
        assert.deepEqual(fs.readdirSync(odd), [], 'and not left there')
        const silent = { execOnSession: async (...args: unknown[]) => void (await (noisy.backend as any).execOnSession(...args)) } as never
        assert.equal(await stageUnixScript(silent, 'p', script), undefined)
        assert.deepEqual(fs.readdirSync(odd), [], 'nothing was heard of it: it is removed by its name')
      } finally {
        fs.rmSync(root, { recursive: true, force: true })
      }
    })
    await runCase('a script that can be neither staged nor typed is refused, and the tab stays free', async () => {
      const service = new TerminalService()
      service.setRawEventPublisher(() => {})
      try {
        await service.createTerminal({ type: 'local', id: 'full', title: 'full', shell: '/bin/bash', cols: 80, rows: 24 })
        await waitUntil(() => service.getTerminalRuntimeSnapshot('full')?.canRunCommand === true, 'not ready')
        const { local } = (service as any).backends?.backends ?? {}
        const backend = local ?? (service as any).executor.deps.backends.get('local')
        backend.execOnSession = async () => null
        const script = (bytes: number) => `${': filler line\n'.repeat(Math.ceil(bytes / 14))}echo ran`
        await assert.rejects(runCommand(service, 'full', { command: script(20_000) }, wait, signal), /was not started: it is too large to be typed/)
        const small = await runCommand(service, 'full', { command: script(3_000) }, wait, signal)
        assert.equal(small.output.parts[0].text, 'ran\n', 'a small one is still typed')
      } finally {
        service.kill('full')
      }
    })
    for (const shell of ['/bin/zsh', '/bin/bash'].filter((file) => fs.existsSync(file))) {
      await checkShell(shell)
    }
  }
  console.log('All client script tests passed.')
}

const home = useScratchShellHome('client-scripts')
skipWithoutPseudoTerminals()
void run().finally(home.restore).then(
  () => process.exit(0),
  (error) => {
    console.error(error)
    process.exit(1)
  }
)
