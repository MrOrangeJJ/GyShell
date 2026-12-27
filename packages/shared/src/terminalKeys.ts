/**
 * Named keys for programs that read single keys, written as tmux writes them: `Enter`, `Up`, `C-c`, `M-x`, `F5`. A
 * client names a key and the backend encodes it, because the program on the screen decides how arrow keys are sent.
 */

export interface TerminalKeyModes {
  /** DECCKM: full-screen programs such as less and vim turn it on. */
  applicationCursorKeys?: boolean
}

const PLAIN_KEYS: Record<string, string | undefined> = {
  Enter: '\r',
  Tab: '\t',
  BTab: '\x1b[Z',
  Escape: '\x1b',
  Space: ' ',
  Backspace: '\x7f',
  Delete: '\x1b[3~',
  Insert: '\x1b[2~',
  PageUp: '\x1b[5~',
  PageDown: '\x1b[6~',
  F1: '\x1bOP',
  F2: '\x1bOQ',
  F3: '\x1bOR',
  F4: '\x1bOS',
  F5: '\x1b[15~',
  F6: '\x1b[17~',
  F7: '\x1b[18~',
  F8: '\x1b[19~',
  F9: '\x1b[20~',
  F10: '\x1b[21~',
  F11: '\x1b[23~',
  F12: '\x1b[24~',
}

const CURSOR_KEYS: Record<string, string | undefined> = {
  Up: 'A',
  Down: 'B',
  Right: 'C',
  Left: 'D',
  Home: 'H',
  End: 'F',
}

const KEY_ALIASES: Record<string, string | undefined> = {
  Return: 'Enter',
  Esc: 'Escape',
  BSpace: 'Backspace',
  DC: 'Delete',
  IC: 'Insert',
  PgUp: 'PageUp',
  PPage: 'PageUp',
  PgDn: 'PageDown',
  NPage: 'PageDown',
  'S-Tab': 'BTab',
}

/** Names of keys without a modifier, for help and error messages. */
export const TERMINAL_KEY_NAMES: readonly string[] = [
  ...Object.keys(PLAIN_KEYS),
  ...Object.keys(CURSOR_KEYS),
]

/** Text such as `constructor` names no key. */
const readOwn = (
  table: Record<string, string | undefined>,
  name: string
): string | undefined =>
  Object.prototype.hasOwnProperty.call(table, name) ? table[name] : undefined

const CONTROL_KEY = /^(?:C-|\^|Ctrl[-+]|CTRL_)([A-Za-z@[\\\]^_])$/
const META_KEY = /^(?:M-|Alt[-+])(.+)$/

/** The bytes a key sends, or undefined when this is not the name of a key. */
export const encodeTerminalKey = (
  name: string,
  modes: TerminalKeyModes = {}
): string | undefined => {
  const key = readOwn(KEY_ALIASES, name) ?? name
  const plain = readOwn(PLAIN_KEYS, key)
  if (plain !== undefined) return plain
  const cursor = readOwn(CURSOR_KEYS, key)
  if (cursor !== undefined) {
    return `\x1b${modes.applicationCursorKeys ? 'O' : '['}${cursor}`
  }
  const control = CONTROL_KEY.exec(key)
  if (control) {
    return String.fromCharCode(control[1].toUpperCase().charCodeAt(0) & 0x1f)
  }
  const meta = META_KEY.exec(key)
  if (meta) {
    const base = meta[1].length === 1 ? meta[1] : encodeTerminalKey(meta[1], modes)
    return base === undefined ? undefined : `\x1b${base}`
  }
  return undefined
}

/** The key a word names except for its letter case: probably meant, but it would be typed as text. */
export const findMiscasedTerminalKey = (word: string): string | undefined => {
  if (encodeTerminalKey(word) !== undefined) return undefined
  const lower = word.toLowerCase()
  return [...TERMINAL_KEY_NAMES, ...Object.keys(KEY_ALIASES)].find(
    (name) => name.toLowerCase() === lower
  )
}
