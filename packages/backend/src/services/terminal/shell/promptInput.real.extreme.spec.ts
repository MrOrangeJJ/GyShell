import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { runCommand } from '../../Gateway/remoteTerminals'
import { TerminalService } from '../../TerminalService'
import { runInGroups } from '../testing/realShellGroups'
import { useScratchShellHome } from '../testing/scratchShellHome'

/** Whether something stands at the prompt, in real shells: a command must never run together with it. */

const runCase = async (name: string, fn: () => Promise<void>): Promise<void> => {
  await fn()
  console.log(`PASS ${name}`)
}
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const signal = new AbortController().signal

const waitUntil = async (test: () => boolean, message: string): Promise<void> => {
  const deadline = Date.now() + 15_000
  while (!test()) {
    if (Date.now() > deadline) throw new Error(message)
    await pause(20)
  }
}

interface Tab {
  service: TerminalService
  folder: string
  type: (data: string) => Promise<void>
  typed: () => string | undefined
  exec: (command: string) => Promise<string>
}

let tabs = 0
const withTab = async (
  shell: string,
  startupFile: string,
  use: (tab: Tab) => Promise<void>
): Promise<void> => {
  const { folder, restore } = useScratchShellHome('prompt')
  fs.writeFileSync(path.join(folder, shell.endsWith('zsh') ? '.zshrc' : '.bashrc'), startupFile)
  const service = new TerminalService()
  service.setRawEventPublisher(() => {})
  const id = `prompt-${(tabs += 1)}`
  try {
    await service.createTerminal({ type: 'local', id, title: id, shell, cols: 60, rows: 12, cwd: folder })
    await waitUntil(() => service.getTerminalRuntimeSnapshot(id)?.canRunCommand === true, 'not ready')
    // It lands below the first prompt, a moment after the shell is ready.
    await waitUntil(() => service.getBufferDelta(id, 0).includes('|___/'), 'no banner')
    await pause(100)
    await use({
      service,
      folder,
      type: async (data) => {
        service.write(id, data)
        await pause(200)
        // Like a client, which looks at the prompt only while the shell is at it.
        await waitUntil(
          () => service.getTerminalRuntimeSnapshot(id)?.canRunCommand === true,
          `the shell did not come back after ${JSON.stringify(data)}`
        )
        await waitUntil(() => service.readPromptInput(id).state !== 'drawing', 'no prompt')
      },
      typed: () => {
        const input = service.readPromptInput(id)
        assert.notEqual(input.state, 'drawing')
        return input.state === 'typed' ? (input.text ?? '?') : undefined
      },
      exec: async (command) => {
        const report = await runCommand(service, id, { command }, { waitMs: 10_000, maxBytes: 5_000 }, signal)
        return report.output.parts.map((part) => part.text).join('')
      },
    })
  } finally {
    service.kill(id)
    restore()
  }
}

const refused = { code: 'BUSY' }
const PASTE = (text: string): string => `\x1b[200~${text}\x1b[201~`

const checkEditing = async ({ service, folder, type, typed, exec }: Tab, isZsh: boolean): Promise<void> => {
  assert.equal(typed(), undefined, 'an untouched prompt is empty, also with the banner below it')
  assert.equal(await exec('echo one'), 'one\n')
  await type('touch mine')
  assert.equal(typed(), 'touch mine')
  await assert.rejects(exec('echo two'), refused)
  await type('\x01')
  assert.equal(typed(), 'touch mine', 'the cursor may stand before the text')
  await assert.rejects(exec('echo two'), refused)
  await type('\x0b')
  assert.equal(typed(), undefined, 'Ctrl+A Ctrl+K leave nothing')
  for (const erase of ['\x17', '\x1b\x7f', '\x7f\x7f\x7f\x7f', '\x15', '\x03']) {
    await type('word')
    assert.equal(typed(), 'word')
    await type(erase)
    assert.equal(typed(), undefined, `nothing is left after ${JSON.stringify(erase)}`)
    assert.equal(await exec('echo free'), 'free\n')
  }
  await type('\x1b[A')
  assert.ok(typed(), 'what history puts there counts')
  await type('\x03')
  await type('ls fol')
  await type('\t')
  assert.ok(typed()?.startsWith('ls fol'))
  await type('\x03')
  const long = `echo ${'x'.repeat(150)}`
  await type(long)
  assert.equal(typed(), long, 'over several rows')
  await type('\x03')
  if (isZsh) {
    await type(PASTE('touch pasted-1\ntouch pasted-2'))
    assert.equal(typed(), 'touch pasted-1\ntouch pasted-2')
    await assert.rejects(exec('echo two'), refused)
    await type('\x15')
    assert.equal(typed()?.startsWith('touch pasted-1'), true, 'Ctrl+U takes one line only')
    await assert.rejects(exec('echo two'), refused)
    await type('\x03')
    assert.equal(fs.existsSync(path.join(folder, 'pasted-1')), false, 'never run')
  }
  assert.equal(typed(), undefined)

  const running = exec('sleep 0.6; echo ran')
  await pause(250)
  service.write(`prompt-${tabs}`, 'touch ahead')
  assert.equal((await running).replace('touch ahead', ''), 'ran\n')
  await assert.rejects(exec('echo two'), refused, 'typed while a command ran')
  await pause(200)
  assert.equal(typed(), 'touch ahead')
  await type('\x03')
  assert.equal(fs.existsSync(path.join(folder, 'ahead')), false)
  assert.equal(await exec('echo last'), 'last\n')

  await type('echo wide')
  service.resize(`prompt-${tabs}`, 100, 20)
  await pause(400)
  assert.equal(typed(), 'echo wide', 'after a resize')
  await type('\x03')
  service.resize(`prompt-${tabs}`, 40, 10)
  await pause(400)
  assert.equal(typed(), undefined)
  assert.equal(await exec('echo narrow'), 'narrow\n')
  await type('\x0c')
  assert.equal(typed(), undefined, 'after Ctrl+L')
  assert.equal(await exec('echo end'), 'end\n')
}

/** The cells of the table at `judgePrompt`, as a shell shows them. */
const checkTable = async ({ service, type, typed, exec }: Tab, isZsh: boolean): Promise<void> => {
  const id = `prompt-${tabs}`
  const screenHas = (text: string) => () => service.getRecentOutput(id, 24).includes(text)
  /** Zsh draws its prompt again when a job prints or ends: a client waits for that as well. */
  const seesOutput = async (text: string): Promise<void> => {
    await waitUntil(screenHas(text), `no output of the job: ${text}`)
    await pause(150)
    await waitUntil(() => service.readPromptInput(id).state !== 'drawing', 'no prompt')
  }
  // No key.
  await exec('(sleep 0.3; echo buil""t) & (while :; do sleep 0.05; echo ti""ck; done) & disown -a 2>/dev/null || disown')
  await seesOutput('built')
  assert.equal(typed(), undefined, 'output of a background job is not typed')
  for (let round = 0; round < 4; round += 1) {
    assert.match(await exec('echo free'), /free\n/, 'a job that goes on printing does not block the tab')
    await pause(90)
  }
  await exec('kill $! 2>/dev/null; kill %1 %2 2>/dev/null; true')
  await pause(150)
  await exec('(sleep 0.3; echo la""te) &')
  await seesOutput('late')
  await type('x')
  assert.ok(typed(), 'a key behind such output counts')
  await type('\x7f')
  assert.equal(typed(), undefined, 'and is gone again')
  await type('\x03')

  // Characters: wherever they stand, and however they look.
  const cols = 60
  for (const [text, home] of [['ls', '\x01'], ['    touch right', '\x01'], [`${' '.repeat(6)}touch ${'y'.repeat(cols)}`.slice(0, cols - 6), '\x01']] as const) {
    await type(text)
    await type(home)
    assert.ok(typed() !== undefined, `with the cursor before it: ${JSON.stringify(text)}`)
    await assert.rejects(exec('echo two'), refused)
    await type('\x03')
  }

  // Keys whose effect only the shell knows.
  await exec('echo from history')
  await type('\x1b[A')
  assert.ok(typed()?.includes('echo from history'))
  await type('\x01')
  assert.ok(typed()?.includes('echo from history'), 'recalled, with the cursor before it')
  await assert.rejects(exec('echo two'), refused)
  await type('\x03')
  await type('\x1b[B')
  await pause(2_000)
  assert.equal(typed(), undefined, 'a key that changes nothing')
  for (const erase of ['\x7f\x7f', '\x15', '\x17']) {
    await type('ab')
    await type(erase)
    assert.equal(typed(), undefined, JSON.stringify(erase))
  }

  // Typed ahead: read by the program, then only output.
  const reading = exec('read answer; (sleep 1; echo aft""er) & echo got')
  await pause(300)
  service.write(id, 'yes\r')
  assert.match(await reading, /got\n/)
  await seesOutput('after')
  assert.equal(typed(), undefined, 'what a program has read is no longer waited for')
  assert.equal(await exec('echo end'), 'end\n')

  // The mark is there while the prompt is, and for nobody else.
  const variable = isZsh ? 'PROMPT' : 'PS1'
  assert.doesNotMatch(await exec(`export ${variable}; env; echo "$${variable}"`), /133;/)
  await type(`echo "seen: $${variable}"\r`)
  await waitUntil(screenHas('seen: '), 'not run')
  assert.doesNotMatch(service.getBufferDelta(id, 0).split('seen: ').at(-1)!.split('\n')[0], /133/)
  assert.equal(typed(), undefined, 'an exported prompt is marked as well')
  await type('ls')
  assert.equal(typed(), 'ls')
  await type('\x03')
}

/** Below the banner the screen is not asked: the keys decide, and in doubt something stands there. */
const checkBelowBanner = async ({ type, typed, exec }: Tab): Promise<void> => {
  assert.equal(typed(), undefined)
  await type('ls')
  assert.equal(typed(), '?')
  await assert.rejects(exec('echo two'), refused)
  await type('\x7f\x7f')
  assert.equal(typed(), undefined, 'as many erased as typed')
  await type('ls -l')
  await type('\x17')
  assert.equal(typed(), '?', 'a word less: how much is left is not known')
  await type('\x03')
  await type('ls')
  assert.equal(typed(), 'ls', 'the next prompt is read from the screen again')
  await type('\x03')
  assert.equal(await exec('echo one'), 'one\n')
}

const hasBash = fs.existsSync('/bin/bash')
const hasZsh = fs.existsSync('/bin/zsh')

const checkBash = async (): Promise<void> => {
  for (const shell of ['/bin/bash', '/opt/homebrew/bin/bash'].filter((file) => fs.existsSync(file))) {
    await runCase(`${shell}: the table, cell by cell`, () => withTab(shell, "PS1='$ '\n", (tab) => checkTable(tab, false)))
    await runCase(`${shell}: the first prompt, below the banner`, () => withTab(shell, "PS1='$ '\n", checkBelowBanner))
  }
  await runCase('bash: a line that is refused or only expanded frees the tab, and the text that is left counts', () =>
    withTab('/bin/bash', "PS1='$ '\nshopt -s histverify\n", async ({ type, typed, exec }) => {
      await exec('true')
      await type('echo !nosuch\r')
      assert.equal(typed(), undefined)
      assert.equal(await exec('echo free'), 'free\n')
      await type('echo note\r')
      await type('!!\r')
      assert.equal(typed(), 'echo note')
      await assert.rejects(exec('echo joined'), refused)
      await type('\x03')
      assert.equal(await exec('echo free'), 'free\n')
    })
  )
  for (const [name, startup] of [
    ['a plain prompt', "PS1='\\w \\$ '\n"],
    ['two lines and colors', "PS1='\\[\\e[32m\\]\\u\\[\\e[0m\\] in \\w\\n> '\n"],
    ['a prompt set by a hook', "PROMPT_COMMAND='PS1=\"[$?] \\w \\$ \"'\n"],
  ]) {
    await runCase(`bash, ${name}`, () => withTab('/bin/bash', startup, (tab) => checkEditing(tab, false)))
  }
}

const checkZsh = async (): Promise<void> => {
  await runCase('zsh: the first prompt, below the banner', () => withTab('/bin/zsh', "PROMPT='$ '\n", checkBelowBanner))
  for (const [name, startup] of [
    ['without a right prompt', "PROMPT='$ '\n"],
    ['with a clock as right prompt', "PROMPT='$ '\nRPROMPT='%*'\n"],
    ['with a right prompt far from the edge', "PROMPT='$ '\nRPROMPT='branch main'\nZLE_RPROMPT_INDENT=4\n"],
    ['with a grey right prompt', "PROMPT='$ '\nRPROMPT='%F{8}right%f'\n"],
  ]) {
    await runCase(`zsh, ${name}: the table, cell by cell`, () => withTab('/bin/zsh', startup, (tab) => checkTable(tab, true)))
  }
  for (const [name, startup] of [
    ['a plain prompt', "PROMPT='%~ %# '\n"],
    ['two lines and a right prompt', "PROMPT=$'%F{green}top%f\\n> '\nRPROMPT='right %T'\n"],
    ['a right prompt at the edge', "PROMPT='$ '\nRPROMPT='right'\nZLE_RPROMPT_INDENT=0\n"],
    ['a prompt set by a hook', "setopt prompt_subst\nprecmd() { PROMPT=\"[$?] %~ > \" }\n"],
  ]) {
    await runCase(`zsh, ${name}`, () => withTab('/bin/zsh', startup, (tab) => checkEditing(tab, true)))
  }
  await runCase('zsh: a grey suggestion behind the cursor is not typed, what stands before it is', () =>
    withTab(
      '/bin/zsh',
      "PROMPT='$ '\nsug() { zle .self-insert; POSTDISPLAY=' suggested'; region_highlight=(\"${#BUFFER} $((${#BUFFER}+10)) fg=8\") }\nzle -N self-insert sug\n",
      async ({ type, typed, exec }) => {
        await exec('true')
        await type('ls')
        assert.equal(typed(), 'ls')
        await assert.rejects(exec('echo x'), refused)
        await type('\x17')
        assert.equal(typed(), undefined, 'the suggestion may stay for a moment')
        assert.equal(await exec('echo x'), 'x\n')
      }
    )
  )
  await runCase('zsh: what the shell itself puts at the prompt waits for Enter, and is not run along', () =>
    withTab('/bin/zsh', "PROMPT='$ '\nRPROMPT='%*'\nsetopt hist_verify\n", async ({ type, typed, exec }) => {
      const isRefusedWith = async (text: string): Promise<void> => {
        await type('')
        assert.equal(typed(), text)
        await assert.rejects(exec('echo joined'), refused)
        await type('\x1b[B')
        assert.equal(typed(), text, 'also behind a key that changes nothing')
        await type('\x03')
        assert.equal(typed(), undefined)
        assert.equal(await exec('echo free'), 'free\n')
      }
      await type('echo note\r')
      await type('!!\r')
      await isRefusedWith('echo note')
      await type("print -z 'echo waiting'\r")
      await isRefusedWith('echo waiting')
      await exec("print -z 'echo from exec'")
      await isRefusedWith('echo from exec')
      await type('\r')
      assert.equal(typed(), undefined, 'an empty line leaves nothing')
      await type('!nosuch\r')
      assert.equal(typed(), undefined, 'nor does one that was refused')
      assert.equal(await exec('echo free'), 'free\n')
    })
  )
  await runCase('zsh in vi mode, and a slow prompt', () =>
    withTab(
      '/bin/zsh',
      "bindkey -v\nsetopt prompt_subst\nPROMPT='$(sleep 0.2; print -n slow) > '\n",
      async ({ type, typed, exec }) => {
        await exec('true')
        await type('word')
        assert.equal(typed(), 'word')
        await type('\x1b')
        await pause(500)
        await type('dd')
        assert.equal(typed(), undefined, 'dd')
        await type('i')
        assert.equal(typed(), '?', 'its echo may still come')
        await pause(2_000)
        assert.equal(typed(), undefined, 'a key that only changes the mode')
        for (const word of ['a', 'b', 'c']) assert.equal(await exec(`echo ${word}`), `${word}\n`, 'the next command waits for the prompt')
      }
    )
  )
  await runCase('zsh without marks: a theme that sets its prompt last falls back to the keys', () =>
    withTab(
      '/bin/zsh',
      "PROMPT='$ '\nunmarked() { PROMPT='unmarked > '; precmd_functions=(${precmd_functions:#unmarked} unmarked) }\nprecmd_functions+=(unmarked)\n",
      async ({ type, typed, exec }) => {
        await exec('true')
        const started = Date.now()
        for (let index = 0; index < 5; index += 1) assert.equal(await exec('echo x'), 'x\n')
        assert.ok(Date.now() - started < 3_500, 'it is not waited for a mark each time')
        await type(PASTE('one\ntwo'))
        assert.ok(typed(), 'a paste with a line break has not been sent')
        await assert.rejects(exec('echo x'), refused)
        await type('\x03')
        assert.equal(await exec('echo x'), 'x\n')
        await type('echo one\necho two\nrest')
        assert.ok(typed(), 'the unfinished line of a raw paste')
        await assert.rejects(exec('echo x'), refused)
        await type('\x03')
        assert.equal(await exec('echo x'), 'x\n')
      }
    )
  )
}

const checkNewTabs = async (): Promise<void> => {
  await runCase('a command sent the moment a new tab is ready starts, however often', async () => {
    const { folder, restore } = useScratchShellHome('prompt')
    try {
      for (const shell of ['/bin/bash', '/bin/zsh', '/opt/homebrew/bin/bash'].filter((file) => fs.existsSync(file))) {
        for (let round = 0; round < 8; round += 1) {
          const service = new TerminalService()
          service.setRawEventPublisher(() => {})
          try {
            await service.createTerminal({ type: 'local', id: 'new', title: 'new', shell, cols: 80, rows: 24, cwd: folder })
            while (!service.getTerminalRuntimeSnapshot('new')?.canRunCommand) await pause(2)
            // Without waiting for the prompt, as GyShell's agent does it. The line is longer than a terminal takes
            // before the line editor is there.
            const taskId = await service.runCommandNoWait('new', 'echo started')
            await waitUntil(() => service.getCommandTask('new', taskId)?.status === 'finished', `${shell}: lost in round ${round}`)
          } finally {
            service.kill('new')
          }
        }
      }
    } finally {
      restore()
    }
  })
}

const checkEndingShells = async (): Promise<void> => {
  if (!hasBash) return
  /** Ends after `lifeSeconds`, but only for five starts: broken code must not take one terminal after the other. */
  const countStarts = async (lifeSeconds: number, watchMs: number) => {
    const { folder, restore } = useScratchShellHome('ending')
    const runs = path.join(folder, 'runs')
    fs.writeFileSync(
      path.join(folder, '.bashrc'),
      `echo run >> '${runs}'\nif [ "$(wc -l < '${runs}')" -le 5 ]; then sleep ${lifeSeconds}; seq 1 300; echo last words; exit 3; fi\n`
    )
    const service = new TerminalService()
    let sent = ''
    service.setRawEventPublisher((channel, payload) => {
      if (channel === 'terminal:data') sent += (payload as { data: string }).data
    })
    try {
      await service.createTerminal({ type: 'local', id: 'ending', title: 'ending', shell: '/bin/bash', cols: 80, rows: 24, cwd: folder })
      service.resize('ending', 100, 30) // as the window does with every new tab
      await pause(watchMs)
      return {
        starts: fs.readFileSync(runs, 'utf8').trim().split('\n').length,
        tab: service.getTerminalById('ending'),
        sent,
        shown: service.getBufferDelta('ending', 0),
        screen: service.getRecentOutput('ending', 24),
      }
    } finally {
      service.kill('ending')
      restore()
    }
  }
  await runCase('a shell that ends at once is not started again, and the tab says why', async () => {
    const { starts, tab, sent, shown, screen } = await countStarts(0, 1_500)
    assert.equal(starts, 1)
    assert.deepEqual([tab?.runtimeState, tab?.lastExitCode], ['exited', 3])
    assert.match(shown, /ended right after its start, with exit code 3, and was not started again/)
    assert.match(shown, /startup files[\s\S]*close this tab and open a new one/)
    for (const text of [sent, shown, screen]) assert.match(text, /300\s+last words\s[\s\S]*ended right after/, 'behind what the shell said')
  })
  await runCase('one that has lived for a while is, however often', async () => {
    const { starts, shown } = await countStarts(1.2, 4_500)
    assert.ok(starts >= 3, `${starts} starts`)
    assert.doesNotMatch(shown, /was not started again/)
  })
}

const checkStrictSettings = async (): Promise<void> => {
  await runCase('nothing of the marks shows, and the shells still start under strict settings', async () => {
    if (hasZsh) {
      await withTab('/bin/zsh', "PROMPT='$ '\nsetopt ignore_braces ignore_close_braces\n", async ({ exec }) => {
        assert.equal(await exec('echo ok'), 'ok\n')
        assert.equal(await exec('for i in 1 2; do\n  echo $i\ndone'), '1\n2\n')
        await exec('emulate sh')
        assert.equal(await exec('echo ok'), 'ok\n')
      })
      for (const options of ['no_unset', 'err_exit', 'err_return']) {
        await withTab('/bin/zsh', `PROMPT='$ '\nsetopt ${options}\n`, async ({ exec }) => {
          assert.equal(await exec('echo ok'), 'ok\n', options)
          assert.equal(await exec('for i in 1 2; do\n  echo $i\ndone'), '1\n2\n', options)
        })
      }
      await withTab('/bin/zsh', "typeset -r PROMPT='ro %# '\n", async ({ exec }) => {
        assert.equal(await exec('echo ok'), 'ok\n')
      })
      await withTab('/bin/zsh', "unsetopt prompt_percent\nPROMPT='plain > '\n", async ({ service, exec }) => {
        assert.equal(await exec('echo ok'), 'ok\n')
        assert.doesNotMatch(service.getRecentOutput(`prompt-${tabs}`), /133|%\{/)
      })
    }
    if (hasBash) {
      await withTab('/bin/bash', "PS1='$ '\nset -e\n", async ({ exec }) => {
        assert.equal(await exec('echo ok'), 'ok\n')
        assert.equal(await exec('echo again'), 'again\n')
      })
      await withTab('/bin/bash', "readonly PS1='ro $ '\nset -u\n", async ({ service, exec }) => {
        assert.equal(await exec('echo ok'), 'ok\n')
        assert.doesNotMatch(service.getRecentOutput(`prompt-${tabs}`), /readonly variable/)
      })
    }
  })
}

const run = async (): Promise<void> => {
  await runInGroups({
    ...(hasBash ? { bash: checkBash } : {}),
    ...(hasZsh ? { zsh: checkZsh } : {}),
    'new tabs': checkNewTabs,
    'ending shells': checkEndingShells,
    'strict settings': checkStrictSettings,
  })
}

void run().then(
  () => process.exit(0),
  (error) => {
    console.error(error)
    process.exit(1)
  }
)
