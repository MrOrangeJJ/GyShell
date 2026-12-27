/**
 * What the keys sent to a prompt tell about the line there.
 *
 * - `none`: no key was sent since the prompt was drawn, or since the line was sent or discarded.
 * - `text`: characters, and only keys behind them that take nothing away. They stand there, whatever the screen shows.
 * - `unsure`: also keys that may have emptied the line, or that put text there which only the shell knows.
 */
export type PromptKeys = 'none' | 'text' | 'unsure'

export interface PromptDraft {
  keys: PromptKeys
  /** Characters that stand there at most by these keys. 0 only when it is certain that nothing does. */
  length: number
  /** Where the cursor is: keys that erase to the left take nothing away at the start. */
  isAtEnd: boolean
}

export const NO_DRAFT: PromptDraft = { keys: 'none', length: 0, isAtEnd: true }

/**
 * - `none`: cursor reports, focus, mouse, answers to queries, which a terminal sends by itself; drawing again.
 * - `adds`: completion, yank and the like may add text and take none away.
 * - `takes`: may erase text, or leave a line of the history for the empty one below it. An empty line stays empty.
 * - `any`: the shell alone knows, as after Escape in vi mode.
 */
type KeyEffect = 'none' | 'moves' | 'movesToEnd' | 'adds' | 'takes' | 'recalls' | 'any'

const CONTROL_KEYS: Readonly<Record<string, KeyEffect>> = {
  '\x01': 'moves', // Ctrl+A
  '\x02': 'moves', // Ctrl+B
  '\x04': 'takes', // Ctrl+D
  '\x05': 'movesToEnd', // Ctrl+E
  '\x06': 'moves', // Ctrl+F
  '\t': 'adds',
  '\x0b': 'takes', // Ctrl+K
  '\x0c': 'none', // Ctrl+L
  '\x0e': 'takes', // Ctrl+N
  '\x10': 'recalls', // Ctrl+P
  '\x12': 'recalls', // Ctrl+R
  '\x16': 'adds', // Ctrl+V
  '\x17': 'takes', // Ctrl+W
  '\x19': 'adds', // Ctrl+Y
}
const ESCAPE_SEQUENCE =
  /^\x1b(?:\[([\x30-\x3f]*)[\x20-\x2f]*([\x40-\x7e])|O([\x40-\x7e])|([\]P^_])[\s\S]*?(?:\x07|\x1b\\)|([\s\S]))?/

const FINAL_BYTE_EFFECTS: Readonly<Record<string, KeyEffect>> = {
  A: 'recalls',
  B: 'takes',
  C: 'moves',
  D: 'moves',
  F: 'movesToEnd',
  H: 'moves',
}
/** Home, Delete, End as `ESC [ number ~`, and the marks around a paste. */
const NUMBERED_KEY_EFFECTS: Readonly<Record<string, KeyEffect>> = {
  1: 'moves',
  3: 'takes',
  4: 'movesToEnd',
  7: 'moves',
  8: 'movesToEnd',
  200: 'none',
  201: 'none',
}
const META_KEY_EFFECTS: Readonly<Record<string, KeyEffect>> = {
  b: 'moves',
  f: 'moves',
  d: 'takes',
  '\x7f': 'takes',
  '\b': 'takes',
}

const judgeSequence = ([, parameters = '', csi, ss3, string, meta]: RegExpExecArray): KeyEffect => {
  if (string !== undefined) return 'none'
  if (meta !== undefined) return META_KEY_EFFECTS[meta] ?? 'any'
  if (csi === '~') return NUMBERED_KEY_EFFECTS[parameters.split(';')[0]] ?? 'any'
  const isReport =
    csi !== undefined && ('IORcMmnty'.includes(csi) || /^[<?>]/.test(parameters))
  if (isReport) return 'none'
  return FINAL_BYTE_EFFECTS[csi ?? ss3 ?? ''] ?? 'any'
}

const applyEffect = (draft: PromptDraft, effect: KeyEffect): PromptDraft => {
  const { keys, length } = draft
  switch (effect) {
    case 'none':
      return draft
    case 'moves':
      return keys === 'none' ? draft : { ...draft, isAtEnd: false }
    case 'movesToEnd':
      return { ...draft, isAtEnd: true }
    case 'adds':
      return { ...draft, keys: keys === 'text' ? 'text' : 'unsure', length: Math.max(1, length) }
    case 'takes':
      return { ...draft, keys: 'unsure' }
    case 'recalls':
      return { keys: 'unsure', length: Math.max(1, length), isAtEnd: true }
    case 'any':
      return { keys: 'unsure', length: Math.max(1, length), isAtEnd: false }
  }
}

const addCharacter = ({ keys, length, isAtEnd }: PromptDraft): PromptDraft => ({
  keys: keys === 'none' ? 'text' : keys,
  length: length + 1,
  isAtEnd,
})

/** The draft after this input, given the one before it. */
export const measurePromptDraft = (
  previous: PromptDraft,
  input: string,
  isPasting = false
): PromptDraft => {
  let draft = previous
  let inPaste = isPasting
  for (let index = 0; index < input.length; ) {
    const character = String.fromCodePoint(input.codePointAt(index)!)
    if (character === '\x1b') {
      const sequence = ESCAPE_SEQUENCE.exec(input.slice(index))!
      if (sequence[0] === '\x1b[200~') inPaste = true
      else if (sequence[0] === '\x1b[201~') inPaste = false
      draft = applyEffect(draft, judgeSequence(sequence))
      index += sequence[0].length
      continue
    }
    index += character.length
    if (inPaste || (character >= ' ' && character !== '\x7f')) {
      draft = addCharacter(draft)
    } else if (character === '\r' || character === '\n' || character === '\x03') {
      draft = NO_DRAFT
    } else if (character === '\x15') {
      // The whole line in Zsh, only what stands before the cursor in Bash.
      draft = { ...draft, keys: 'unsure', length: draft.isAtEnd ? 0 : draft.length }
    } else if (character === '\x7f' || character === '\b') {
      const length = draft.isAtEnd ? Math.max(0, draft.length - 1) : draft.length
      draft = { ...draft, keys: 'unsure', length }
    } else draft = applyEffect(draft, CONTROL_KEYS[character] ?? 'any')
  }
  return draft
}
