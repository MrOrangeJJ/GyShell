import { isLineEndKey, splitTerminalInput } from '@gyshell/shared'
import {
  stricterDecision,
  type CommandPolicyDecision,
  type CommandPolicyMode
} from '../../../command-policy/FileCommandPolicyStore'
import type { ICommandPolicyRuntime } from '../../runtimeContracts'

/** What write_stdin's `sequence` sends: the names of control characters resolved, everything else as it is. */

export const C0_NAMES = [
  'NUL', 'SOH', 'STX', 'ETX', 'EOT', 'ENQ', 'ACK', 'BEL',
  'BS', 'HT', 'LF', 'VT', 'FF', 'CR', 'SO', 'SI',
  'DLE', 'DC1', 'DC2', 'DC3', 'DC4', 'NAK', 'SYN', 'ETB',
  'CAN', 'EM', 'SUB', 'ESC', 'FS', 'GS', 'RS', 'US', 'DEL'
] as const

export const C0_CHAR_BY_NAME: Record<(typeof C0_NAMES)[number], string> = {
  NUL: '\x00', SOH: '\x01', STX: '\x02', ETX: '\x03', EOT: '\x04', ENQ: '\x05', ACK: '\x06', BEL: '\x07',
  BS: '\x08', HT: '\x09', LF: '\x0a', VT: '\x0b', FF: '\x0c', CR: '\x0d', SO: '\x0e', SI: '\x0f',
  DLE: '\x10', DC1: '\x11', DC2: '\x12', DC3: '\x13', DC4: '\x14', NAK: '\x15', SYN: '\x16', ETB: '\x17',
  CAN: '\x18', EM: '\x19', SUB: '\x1a', ESC: '\x1b', FS: '\x1c', GS: '\x1d', RS: '\x1e', US: '\x1f', DEL: '\x7f'
}

export const CONTROL_SEQUENCE_ALIASES = {
  CTRL_C: '\x03',
} as const

const CHARACTERS_BY_NAME = new Map<string, string>([
  ...Object.entries(C0_CHAR_BY_NAME),
  ...Object.entries(CONTROL_SEQUENCE_ALIASES)
])

export const resolveInputSequence = (sequence: readonly string[]): string[] =>
  sequence.map((item) => CHARACTERS_BY_NAME.get(item) ?? item)

/** Keys that end a line or take text back; what any other key does to the line cannot be told from here. */
const isFollowedKey = (key: string): boolean =>
  isLineEndKey(key) || ['Backspace', 'Ctrl+H', 'Ctrl+U', 'Ctrl+W'].includes(key)

/**
 * The lines a shell reads from typed input. Keys that only move or complete type nothing (a tab may put a space);
 * `edited` also does what the keys that take text back do, since the shell runs what is left, and reads a character
 * after Esc as one key with it (Alt), as a shell does.
 */
const linesOfInput = (input: string, edited: boolean): string[] => {
  const lines = ['']
  let afterEsc = false
  for (const part of splitTerminalInput(input)) {
    const last = lines.length - 1
    if ('text' in part) {
      lines[last] += edited && afterEsc ? Array.from(part.text).slice(1).join('') : part.text
    } else if (isLineEndKey(part.key) || part.key === 'Ctrl+C' || part.key === 'Ctrl+D') {
      lines.push('')
    } else if (part.key === 'Tab') {
      lines[last] += ' '
    } else if (edited && (part.key === 'Backspace' || part.key === 'Ctrl+H')) {
      lines[last] = Array.from(lines[last]).slice(0, -1).join('')
    } else if (edited && part.key === 'Ctrl+U') {
      lines[last] = ''
    } else if (edited && part.key === 'Ctrl+W') {
      lines[last] = lines[last].replace(/\S*\s*$/, '')
    }
    afterEsc = 'key' in part && part.key === 'Esc'
  }
  return lines.map((line) => line.trim()).filter(Boolean)
}

/** Lines of the input that do something, also one that is keys alone: Up and Enter run an older command. */
const countLines = (input: string): number => {
  let count = 0
  let doesSomething = false
  for (const part of splitTerminalInput(input)) {
    if ('key' in part && isLineEndKey(part.key)) {
      if (doesSomething) count += 1
      doesSomething = false
    } else {
      doesSomething ||= 'text' in part ? part.text.trim().length > 0 : !isFollowedKey(part.key)
    }
  }
  return doesSomething ? count + 1 : count
}

/**
 * What the policy says about typed input, and the texts that decided it, for the rule that would change the answer.
 * There are none where no rule can: several lines with a key among them that cannot be followed.
 *
 * The lines decide: what the shell gets, each for itself and together (a command may go over several), as typed and
 * after the keys that take text back. A key that cannot be followed (Up brings an older command back, Tab completes
 * one) makes the lines incomplete, which no rule covers.
 *
 * The items joined as they were written ("yCR") are what rules were matched with before, and stored rules may be made
 * for them. A rule that stops this form always counts. One that allows it counts for a single line only: with `git *`,
 * a second line after `git log` would pass unseen.
 */
export async function judgeTypedInput(
  policy: Pick<ICommandPolicyRuntime, 'matchRules' | 'evaluate'>,
  sequence: readonly string[],
  mode: CommandPolicyMode
): Promise<{ decision: CommandPolicyDecision; texts: string[] }> {
  const asWritten = sequence.join('')
  const typed = resolveInputSequence(sequence).join('')
  const readings = [linesOfInput(typed, false), linesOfInput(typed, true)]
  const lines = Array.from(new Set(readings.flat()))
  const rule = await policy.matchRules(asWritten)
  const isSingleLine = countLines(typed) <= 1 && readings.every(({ length }) => length <= 1)
  const isAllowedAsWritten = rule.covered && rule.strictest === 'allow' && isSingleLine
  const judge = async (text: string): Promise<CommandPolicyDecision> =>
    isAllowedAsWritten ? (await policy.matchRules(text)).strictest : policy.evaluate(text, mode)

  const verdicts: Array<{ text: string; decision: CommandPolicyDecision }> = []
  for (const text of lines) verdicts.push({ text, decision: await judge(text) })
  for (const reading of readings) {
    if (reading.length < 2) continue
    const text = reading.join('\n')
    verdicts.push({ text, decision: await judge(text) })
  }
  const isFollowed = splitTerminalInput(typed).every((part) => !('key' in part) || isFollowedKey(part.key))
  verdicts.push({
    text: asWritten,
    decision:
      isAllowedAsWritten || (isFollowed && lines.length > 0)
        ? rule.strictest
        : stricterDecision(rule.strictest, await policy.evaluate('', mode))
  })

  const decision = verdicts.map((verdict) => verdict.decision).reduce(stricterDecision)
  const decisive = verdicts.filter((verdict) => verdict.decision === decision).map(({ text }) => text)
  const decisiveLines = decisive.filter((text) => lines.includes(text))
  if (decisiveLines.length > 0) return { decision, texts: decisiveLines }
  const [text] = decisive
  const isBeyondRules = text === asWritten && rule.strictest === 'allow' && !isSingleLine
  return { decision, texts: isBeyondRules ? [] : [text] }
}
