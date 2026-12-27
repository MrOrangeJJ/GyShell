import { createRequire } from 'node:module'
import * as nodePty from 'node-pty'
import type { WindowsPtyBackend } from './windowsPowerShellTracking'

const require = createRequire(import.meta.url)

type NodePty = Pick<typeof nodePty, 'spawn'>

/**
 * The node-pty that opens terminals with this backend. Windows builds before 18309 stay with the version we used before,
 * `node-pty-legacy`, which is loaded for them only and packaged for Windows only:
 * - builds without ConPTY (Windows Server 2016) need winpty, which node-pty dropped in 1.2.0-beta.7;
 * - the others (Windows Server 2019) use the ConPTY that comes with node-pty. The newer one asks where the cursor is after
 *   every resize and stands still until it is told, which nobody does while the output of a starting shell is held back.
 */
export const resolveNodePty = (backend: WindowsPtyBackend | undefined): NodePty =>
  backend === 'winpty' || backend === 'bundled-conpty' ? legacyNodePty : nodePty

/** Throws for a shell that Windows refuses, where node-pty returns a terminal that ends without ever having had a pid. */
const legacyNodePty: NodePty = {
  spawn: (file, args, options) => {
    try {
      return (require('node-pty-legacy') as NodePty).spawn(file, args, options)
    } catch (error) {
      const message = String((error as Error)?.message)
      if (!/Cannot create process|CreateProcess failed/.test(message)) throw error
      return createRefusedTerminal(Number(/error code: (\d+)/.exec(message)?.[1] ?? -1))
    }
  },
}

const createRefusedTerminal = (exitCode: number): nodePty.IPty => {
  const ignore = (): void => undefined
  return {
    pid: 0,
    cols: 0,
    rows: 0,
    process: '',
    handleFlowControl: false,
    onData: () => ({ dispose: ignore }),
    onExit: (listener) => {
      const report = setImmediate(() => listener({ exitCode }))
      return { dispose: () => clearImmediate(report) }
    },
    resize: ignore,
    clear: ignore,
    write: ignore,
    kill: ignore,
    pause: ignore,
    resume: ignore,
  }
}

const DEVICE_QUESTION = '\x1b[c'
/** As xterm.js, which shows the terminal, would answer. */
const DEVICE_ANSWER = '\x1b[?1;2c'

/**
 * The bundled ConPTY asks at its start what terminal it has, and lets the shell wait up to three seconds for the answer.
 * The window cannot give it while the output of a starting shell is held back, so it is given here, and the question is
 * not passed on: a second answer would be typed into the shell.
 */
export const answerDeviceQuestion = (output: string, write: (data: string) => void): string => {
  if (!output.includes(DEVICE_QUESTION)) return output
  write(DEVICE_ANSWER)
  return output.replace(DEVICE_QUESTION, '')
}

/**
 * node-pty starts the shell of a ConPTY after `spawn` has returned. When Windows refuses it, the terminal ends without
 * ever having had a pid, and the exit code is the error of Windows, or -1 where there is none.
 */
export const describeRefusedShell = (shell: string, exitCode: number): string => {
  const reason = exitCode > 0 ? ` (Windows error ${exitCode})` : ''
  return `\r\n\x1b[31mThe shell could not be started${reason}: ${shell}\x1b[0m\r\n`
}
