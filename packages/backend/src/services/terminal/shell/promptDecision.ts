import type { PromptText } from '../output/PromptTracker'
import type { PromptDraft } from './promptDraft'

type KnownPrompt = Extract<PromptText, { state: 'known' }>

/** What stood left of the cursor before the first key was sent to the prompt. */
export type PromptBefore = Pick<KnownPrompt, 'left' | 'since'>

export interface PromptEvidence {
  /** What the keys sent since the prompt was drawn tell. */
  draft: PromptDraft
  /**
   * Input came before the prompt was drawn, for the program that ran or for this line. Or a line was sent and no command
   * started: then the shell may have put it there again, as with hist_verify.
   */
  typedAhead: boolean
  /** Characters of it that came behind a line, in a paste for example. */
  restLength: number
  before: PromptBefore | undefined
  screen: PromptText
}

/**
 * Whether text stands at a prompt that nobody has sent: a command would run together with it. Only the wrong `no` does
 * harm, so the screen may take back what the keys tell only where it shows an empty line, in all its rows.
 *
 * | keys        | screen: line as the shell drew it | anything else there | prompt not marked, or moved on the screen |
 * | ----------- | --------------------------------- | ------------------- | ----------------------------------------- |
 * | none        | no                                | no, it is output    | no                                        |
 * | text        | yes                               | yes                 | yes                                       |
 * | unsure      | echo                              | yes                 | unless they have emptied the line         |
 * | put there   | no                                | text at the prompt  | only the rest of a paste                  |
 *
 * `put there`: typed ahead, or by the shell itself. `echo`: it may still be on its way. Without any of that it is never
 * typed: whoever works in the tab does it through GyShell. Grey text right of the cursor is a suggestion, and counts as empty.
 */
export const judgePrompt = ({
  draft: { keys, length },
  typedAhead,
  restLength,
  before,
  screen,
}: PromptEvidence): 'yes' | 'no' | 'echo' => {
  if (keys === 'text') return 'yes'
  if (screen.state !== 'known') return length > 0 || restLength > 0 ? 'yes' : 'no'
  const isPutThere = typedAhead || screen.isPrefilled
  if (keys === 'none') {
    return isPutThere && (screen.left || screen.startsWithText) ? 'yes' : 'no'
  }
  return isAsDrawn(screen, isPutThere ? undefined : before) ? 'echo' : 'yes'
}

const isAsDrawn = (screen: KnownPrompt, before: PromptBefore | undefined): boolean => {
  const { left, rightWithoutGrey, below, drawn } = screen
  // Output belongs to the prompt it was printed at; the shell may have drawn another one since.
  const leftBefore = before?.since === screen.since ? before.left : ''
  return (
    left === leftBefore &&
    isSameRight(rightWithoutGrey, drawn.right) &&
    (below === '' || below === drawn.below)
  )
}

/** The text for a message: what a theme shows at the right is left out, as far as it is known. */
export const describeTypedText = ({ left, rightShown, drawn }: KnownPrompt): string => {
  const aside = drawn.right.trim()
  return aside && rightShown.trimEnd().endsWith(aside)
    ? `${left}${rightShown.trimEnd().slice(0, -aside.length)}`.trimEnd()
    : `${left}${rightShown}`
}

/** A clock in a right prompt goes on, but keeps its place. */
const isSameRight = (text: string, before: string): boolean =>
  text.trim() === '' ||
  text.trim() === before.trim() ||
  (text.length === before.length && text.trim().length === before.trim().length)
