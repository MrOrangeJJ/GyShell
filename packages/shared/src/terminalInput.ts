import { revealHiddenCharacters } from './hiddenCharacters'

/**
 * Input an agent types into a terminal, as text and keys. On its way to the user it is what the shell gets: a key is
 * its control characters, so that Enter cannot be taken for the letters "CR", nor the other way round.
 */
export type TerminalInputPart =
  | { readonly text: string }
  /** The key's name in English ("Enter", "Ctrl+C"); clients translate the few that have another name. */
  | { readonly key: string }

/** Keys a terminal sends as an escape sequence. */
const KEY_BY_SEQUENCE: Readonly<Record<string, string>> = {
  A: 'Up',
  B: 'Down',
  C: 'Right',
  D: 'Left',
  H: 'Home',
  F: 'End',
  Z: 'Shift+Tab',
  '3~': 'Delete',
  '5~': 'Page Up',
  '6~': 'Page Down',
  '200~': 'Paste start',
  '201~': 'Paste end',
}

const KEY_BY_CHARACTER: Readonly<Record<string, string>> = {
  '\r': 'Enter',
  '\t': 'Tab',
  '\x1b': 'Esc',
  '\x7f': 'Backspace',
}

// cursor and function keys (ESC [ … or ESC O …), or one control character
const KEY_PATTERN = /\x1b\[[0-?]*[ -/]*[@-~]|\x1bO[@-~]|[\x00-\x1f\x7f]/g

const nameOfKey = (characters: string): string =>
  characters.length > 1
    ? (KEY_BY_SEQUENCE[characters.slice(2)] ?? `Esc ${characters.slice(1)}`)
    : (KEY_BY_CHARACTER[characters] ??
      // the control characters are the keys from @ to _ held with Ctrl
      `Ctrl+${String.fromCharCode(characters.charCodeAt(0) + 64)}`)

export const splitTerminalInput = (input: string): TerminalInputPart[] => {
  const parts: TerminalInputPart[] = []
  let end = 0
  for (const match of input.matchAll(KEY_PATTERN)) {
    if (match.index > end) parts.push({ text: input.slice(end, match.index) })
    parts.push({ key: nameOfKey(match[0]) })
    end = match.index + match[0].length
  }
  if (end < input.length) parts.push({ text: input.slice(end) })
  return parts
}

/** Whether the key ends a line at a shell prompt, which runs what was typed. */
export const isLineEndKey = (key: string): boolean =>
  key === 'Enter' || key === 'Ctrl+J'

/** The input in plain text, for a client without key symbols and for messages: `rm -f x‹Enter›`. */
export const describeTerminalInput = (input: string): string =>
  splitTerminalInput(input)
    .map((part) =>
      'key' in part
        ? `‹${part.key}›`
        : revealHiddenCharacters(part.text).replace(/‹/g, '\\u2039'),
    )
    .join('')
