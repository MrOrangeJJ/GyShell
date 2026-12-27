import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { runCommand } from '../../Gateway/remoteTerminals'
import { TerminalService } from '../../TerminalService'
import { runInGroups } from '../testing/realShellGroups'
import { useScratchShellHome } from '../testing/scratchShellHome'

/**
 * Text at a prompt is found wherever it stands: the product of shell, width, length of the text, place of the cursor,
 * and how it came there. A command must never run together with it, and once the line is empty the tab is free again.
 */

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const signal = new AbortController().signal
const PROMPT = `${'p'.repeat(27)}$ `
const WIDTHS = [40, 60, 97]
const SHELLS = ['/bin/bash', '/opt/homebrew/bin/bash', '/bin/zsh'].filter((file) => fs.existsSync(file))
const PLACES = ['start', 'middle', 'end'] as const

/** A command that does nothing, of exactly this length. */
const textOf = (length: number, startsBlank: boolean): string =>
  `${startsBlank ? '    ' : ''}: `.padEnd(length, 'x')
/** Within the row, up to its last column, one more, and over three rows. */
const lengthsFor = (cols: number): number[] => {
  const room = cols - PROMPT.length
  return [8, room, room + 1, room + cols + 5]
}

const failures: string[] = []
let checks = 0
const check = (holds: boolean, what: string): void => {
  checks += 1
  if (!holds) failures.push(what)
}

const useTab = (service: TerminalService, id: string) => {
  const settle = async (): Promise<void> => {
    await pause(180)
    const deadline = Date.now() + 10_000
    while (service.getTerminalRuntimeSnapshot(id)?.canRunCommand !== true || service.readPromptInput(id).state === 'drawing') {
      if (Date.now() > deadline) throw new Error(`${id}: the shell did not come back`)
      await pause(20)
    }
  }
  return {
    settle,
    type: async (keys: string): Promise<void> => {
      service.write(id, keys)
      await settle()
    },
    isTyped: () => service.readPromptInput(id).state === 'typed',
    exec: async (command: string): Promise<string> => {
      const report = await runCommand(service, id, { command }, { waitMs: 4_000, maxBytes: 5_000 }, signal)
      return report.output.parts.map((part) => part.text).join('')
    },
  }
}
type Tab = ReturnType<typeof useTab>

const moveTo = async (tab: Tab, place: (typeof PLACES)[number], length: number, isZsh: boolean): Promise<void> => {
  // Zsh does not know the Home key by itself.
  if (place === 'start') await tab.type(isZsh ? '\x01' : '\x1b[H')
  if (place === 'middle') await tab.type('\x1b[D'.repeat(Math.ceil(length / 2)))
}

const isRefused = async (tab: Tab): Promise<boolean> =>
  await tab.exec('echo joined').then(
    () => false,
    (error: { code?: string }) => error.code === 'BUSY'
  )

/** Later prompts of one tab. */
const checkTab = async (service: TerminalService, id: string, cols: number, isZsh: boolean): Promise<void> => {
  const tab = useTab(service, id)
  for (const length of lengthsFor(cols)) {
    for (const startsBlank of [false, true]) {
      for (const place of PLACES) {
        for (const isRecalled of [false, true]) {
          const name = `${id}: ${length} characters${startsBlank ? ' after blanks' : ''}, ${isRecalled ? 'recalled' : 'typed'}, cursor at the ${place}`
          const text = textOf(length, startsBlank)
          if (isRecalled) await tab.exec(`${isZsh ? 'print -s --' : 'history -s'} '${text}'`)
          await tab.type(isRecalled ? '\x1b[A' : text)
          await moveTo(tab, place, length, isZsh)
          check(tab.isTyped(), name)
          check(await isRefused(tab), `${name}: a command is refused`)
          if (startsBlank) {
            service.resize(id, cols + 13, 12)
            await tab.settle()
            check(tab.isTyped(), `${name}, then a wider window`)
            service.resize(id, cols - 7, 12)
            await tab.settle()
            check(tab.isTyped(), `${name}, then a narrower one`)
            service.resize(id, cols, 12)
            await tab.settle()
            await tab.type('\x03')
          } else await tab.type('\x05\x15')
          check(!tab.isTyped(), `${name}, then erased`)
          check((await tab.exec('echo fr""ee')) === 'free\n', `${name}, then erased: a command runs`)
        }
      }
    }
  }
}

/** Below the first prompt of the first tab GyShell writes its banner: the shell does not know that its line has moved. */
const checkFirstPrompt = async (service: TerminalService, id: string, length: number, recall: number, place: (typeof PLACES)[number], isZsh: boolean): Promise<void> => {
  const tab = useTab(service, id)
  await tab.type(recall ? '\x1b[A'.repeat(recall) : textOf(length, true))
  await moveTo(tab, place, length, isZsh)
  const name = `${id}: ${length} characters at the first prompt, ${recall ? 'recalled' : 'typed'}, cursor at the ${place}`
  check(tab.isTyped(), name)
  check(await isRefused(tab), `${name}: a command is refused`)
  await tab.type('\x03')
  check((await tab.exec('echo fr""ee')) === 'free\n', `${name}, then Ctrl+C: a command runs`)
}

const inParallel = async (jobs: Array<() => Promise<void>>, width: number): Promise<void> => {
  const queue = [...jobs]
  await Promise.all(
    Array.from({ length: width }, async () => {
      for (let job = queue.shift(); job; job = queue.shift()) {
        await job().catch((error: Error) => check(false, error.message))
      }
    })
  )
}

/** A home in which the texts of a width are the last commands of the history, the shortest one first. */
const withHome = async (cols: number, use: (folder: string) => Promise<void>): Promise<void> => {
  const { folder, restore } = useScratchShellHome('places')
  const texts = lengthsFor(cols).map((length) => `'${textOf(length, true)}'`)
  fs.writeFileSync(path.join(folder, '.bashrc'), `PS1='${PROMPT}'\n${texts.map((text) => `history -s ${text}`).join('\n')}\n`)
  fs.writeFileSync(path.join(folder, '.zshrc'), `PROMPT='${PROMPT}'\nSAVEHIST=100\nHISTSIZE=100\n${texts.map((text) => `print -s -- ${text}`).join('\n')}\n`)
  try {
    await use(folder)
  } finally {
    restore()
  }
}

let tabs = 0
const withTab = async (
  folder: string,
  shell: string,
  cols: number,
  hasBanner: boolean,
  use: (service: TerminalService, id: string) => Promise<void>
): Promise<void> => {
  const service = new TerminalService()
  service.setRawEventPublisher(() => {})
  const id = `${shell} with ${cols} columns (${(tabs += 1)})`
  try {
    await service.createTerminal({ type: 'local', id, title: id, shell, cols, rows: 12, cwd: folder })
    const deadline = Date.now() + 20_000
    while (!service.getTerminalRuntimeSnapshot(id)?.canRunCommand || (hasBanner && !service.getBufferDelta(id, 0).includes('|___/'))) {
      if (Date.now() > deadline) throw new Error(`${id}: not ready`)
      await pause(20)
    }
    await pause(150)
    await use(service, id)
  } finally {
    service.kill(id)
  }
}

/** Each case needs a tab of its own. */
const checkFirstPrompts = async (shell: string, cols: number, place: (typeof PLACES)[number]): Promise<void> => {
  const lengths = lengthsFor(cols)
  await withHome(cols, (folder) =>
    inParallel(
      lengths.flatMap((length, index) =>
        [0, lengths.length - index].map((recall) => () =>
          withTab(folder, shell, cols, true, (service, id) =>
            checkFirstPrompt(service, id, length, recall, place, shell.endsWith('zsh'))
          )
        )
      ),
      3
    )
  )
}

const checkLaterPrompts = async (): Promise<void> => {
  await withHome(WIDTHS[0], (folder) =>
    inParallel(
      SHELLS.flatMap((shell) =>
        WIDTHS.map((cols) => () =>
          withTab(folder, shell, cols, false, async (service, id) => {
            await useTab(service, id).exec('true')
            await checkTab(service, id, cols, shell.endsWith('zsh'))
          })
        )
      ),
      SHELLS.length * WIDTHS.length
    )
  )
}

const report = (name: string, runChecks: () => Promise<void>) => async (): Promise<void> => {
  await runChecks()
  assert.equal(failures.length, 0, `${name}: ${failures.length} of ${checks} do not hold:\n${failures.slice(0, 40).join('\n')}`)
  console.log(`PASS ${name}: text at the prompt is found wherever it stands (${checks} checks)`)
}

const run = async (): Promise<void> => {
  if (process.platform === 'win32') return
  const firstPrompts = SHELLS.flatMap((shell) =>
    WIDTHS.flatMap((cols) =>
      PLACES.map((place) => {
        const name = `first prompt, ${shell}, ${cols} columns, cursor at the ${place}`
        return [name, report(name, () => checkFirstPrompts(shell, cols, place))] as const
      })
    )
  )
  await runInGroups(
    { 'later prompts': report('later prompts', checkLaterPrompts), ...Object.fromEntries(firstPrompts) },
    { parallel: 2 }
  )
}

void run().then(
  () => process.exit(0),
  (error) => {
    console.error(error)
    process.exit(1)
  }
)
