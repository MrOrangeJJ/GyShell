/**
 * What stands where the middle of a text was left out. A cut text without it reads as a whole one: in a command, the
 * part that matters may be the one that is missing.
 */
export const CUT_TEXT_GAP = '\n[…]\n'

/** The same for a text of one line (a path, a title). */
export const CUT_LINE_GAP = ' […] '

/** The beginning of a text on one line, with `…` when there is more of it. */
export const clipToOneLine = (text: string, maxLength: number): string => {
  const line = text.replace(/\s+/g, ' ').trim()
  return line.length <= maxLength
    ? line
    : `${line.slice(0, maxLength - 1).replace(/[\ud800-\udbff]$/, '')}…`
}
