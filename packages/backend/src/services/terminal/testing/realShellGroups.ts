import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'

/**
 * Specs with real shells take pseudo-terminals from the whole system, which has only 511 of them on macOS: when they run
 * out, no program can open a terminal any more, the user's included. And node-pty 1.2.0-beta.3 keeps one there for each
 * that was ever opened, until the process ends. So such a spec holds fewer than 40 at any time: it reuses its tabs, or
 * runs each group of cases in a process of its own that ends. Never run two of these specs at once.
 */
const MIN_FREE = 100
const GROUP = '--group='
/** Not 0: a chain of specs would go on as if this one had passed. With `--allow-skip` it may. */
const SKIPPED_EXIT_CODE = 75

const readCommand = (file: string, args: string[]): string => {
  try {
    return execFileSync(file, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
  } catch (error) {
    // lsof reports whatever else it could not look at by its exit code.
    return (error as { stdout?: string }).stdout ?? ''
  }
}

/** Undefined where it cannot be told. */
const countFree = (): number | undefined => {
  if (process.platform === 'linux') {
    const read = (name: string) => Number(fs.readFileSync(`/proc/sys/kernel/pty/${name}`, 'utf8'))
    return read('max') - read('nr')
  }
  const max = Number(readCommand('sysctl', ['-n', 'kern.tty.ptmx_max']))
  const taken = readCommand('lsof', ['-nP', '-F', 'f', '/dev/ptmx']).match(/^f/gm)?.length ?? 0
  return max > 0 ? max - taken : undefined
}

/** For the start of every spec with real shells. */
export const skipWithoutPseudoTerminals = (): void => {
  if (process.platform === 'win32') return
  const free = countFree()
  if (free === undefined || free >= MIN_FREE) return
  console.log(`SKIPPED: only ${free} pseudo-terminals are free on this machine, and at least ${MIN_FREE} have to be.`)
  process.exit(process.argv.includes('--allow-skip') ? 0 : SKIPPED_EXIT_CODE)
}

/** Runs each group in a process of its own, `parallel` of them at a time. Throws when one fails. */
export const runInGroups = async (
  groups: Readonly<Record<string, () => Promise<void>>>,
  { parallel = 1 }: { parallel?: number } = {}
): Promise<void> => {
  const own = process.argv.find((argument) => argument.startsWith(GROUP))?.slice(GROUP.length)
  if (own !== undefined) {
    // Nothing goes on when the spec itself is ended, by a time limit for example.
    process.on('disconnect', () => process.exit(1))
    await groups[own]()
    return
  }
  skipWithoutPseudoTerminals()
  const queue = Object.keys(groups)
  const failed: string[] = []
  await Promise.all(
    Array.from({ length: parallel }, async () => {
      for (let name = queue.shift(); name !== undefined; name = queue.shift()) {
        const child = spawn(
          process.execPath,
          [...process.execArgv, ...process.argv.slice(1), `${GROUP}${name}`],
          { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] }
        )
        const [code] = await once(child, 'exit')
        if (code !== 0) failed.push(name)
      }
    })
  )
  if (failed.length > 0) throw new Error(`These cases failed: ${failed.join('; ')}`)
}
