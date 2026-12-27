import { randomUUID } from 'node:crypto'
import type { TerminalBackend } from '../../../types'

/**
 * Text is typed into the shell's line editor, which redraws it with every key: a few kilobytes take a second and more
 * never seem to arrive. A larger script is put into a file next to the shell instead.
 */
export const INLINE_SCRIPT_MAX_BYTES = 2048
/** What the line editors still take, slowly, on a host that has no place for a file. */
export const TYPED_SCRIPT_MAX_BYTES = 8 * 1024

const STAGE_TIMEOUT_MS = 20_000

const quotePosix = (text: string): string => `'${text.replace(/'/g, `'\\''`)}'`

/** How the command of a staged script begins: the history leaves it out, since its file is gone after one run. */
export const STAGED_SCRIPT_START = 'builtin eval -- "$(command cat -- '

/** A script in a private file on the host of a shell. */
export interface StagedScript {
  /**
   * Runs it in the current shell. The file is deleted while it is read, before the first line of the script runs, so
   * that nothing is left behind whatever the script does. The line end tells the dispatcher that it is a script of
   * several lines.
   */
  command: string
  /** For a script that is not started after all. */
  discard: () => Promise<void>
}

/** Undefined when the host does not allow it; then nothing of the script is left there. */
export const stageUnixScript = async (
  backend: TerminalBackend,
  ptyId: string,
  script: string
): Promise<StagedScript | undefined> => {
  // The name is ours, so the file can be deleted even when nothing was heard of it.
  const id = randomUUID()
  const file = `"\${TMPDIR:-/tmp}/gyshell-script.${id}"`
  const run = async (posixScript: string, stdin?: string) =>
    await backend
      .execOnSession?.(
        ptyId,
        `sh -c ${quotePosix(posixScript)}`,
        STAGE_TIMEOUT_MS,
        stdin === undefined ? undefined : { stdin }
      )
      .catch(() => null)
  const discard = async (): Promise<void> => {
    await run(`rm -f -- ${file}`)
  }
  // Startup files of the host may print around it: the path stands between marks that nothing else prints.
  const result = await run(
    `umask 077; set -C; f=${file}; cat > "$f" && [ "$(wc -c < "$f")" -eq ${Buffer.byteLength(script, 'utf8')} ] && printf '%s%s%s' '<${id}>' "$f" '</${id}>'`,
    script
  )
  const output = result?.stdout ?? ''
  const start = output.indexOf(`<${id}>`)
  const end = output.indexOf(`</${id}>`)
  const path = start === -1 || end === -1 ? '' : output.slice(start + id.length + 2, end)
  if (!path.startsWith('/') || /[^\x20-\x7e]/.test(path)) {
    await discard()
    return undefined
  }
  const quoted = quotePosix(path)
  return {
    command: `${STAGED_SCRIPT_START}${quoted}; command rm -f -- ${quoted})"\n`,
    discard,
  }
}
