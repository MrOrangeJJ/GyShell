/** What is missing between the beginning and the end that are kept of a long output. */
export interface OutputGap {
  /** The text that stands for it in the output, from its line break before to the one behind. */
  start: number
  end: number
  /** What is missing: characters (known while the command is in memory), bytes and line ends. */
  characters?: number
  utf8Bytes: number
  lines: number
  /** The last missing line is only missing in part: the end that is kept begins inside it. */
  endsInLine: boolean
  /** The same without the lines that a progress bar replaced. */
  shownUtf8Bytes: number
  shownLines: number
}

/** Line breaks in the text for a gap: the first ends the beginning, whose last line may be cut. */
export const GAP_LINE_BREAKS = 2

export const describeGap = ({
  utf8Bytes,
  lines,
  endsInLine,
}: Pick<OutputGap, 'utf8Bytes' | 'lines' | 'endsInLine'>): string =>
  `\n[GyShell kept the beginning and the end of this output: ${utf8Bytes} bytes are missing here, ${lines} lines${endsInLine ? ' and a part of the next' : ''}]\n`

const GAP_TEXT =
  /\n\[GyShell kept the beginning and the end of this output: (\d+) bytes are missing here, (\d+) lines( and a part of the next)?\]\n/g

/**
 * The gap of an output that was read from a record, which has only the text. A program may print such a line itself:
 * it counts when its number is what the rest of the output lacks.
 */
export const findRecordedGap = (
  output: string,
  observedUtf8Bytes: number
): OutputGap | undefined => {
  const missing = observedUtf8Bytes - Buffer.byteLength(output, 'utf8')
  for (const match of output.matchAll(GAP_TEXT)) {
    const [text, bytes, lines, partOfNext] = match
    const utf8Bytes = Number(bytes)
    if (utf8Bytes - Buffer.byteLength(text, 'utf8') !== missing) continue
    return {
      start: match.index,
      end: match.index + text.length,
      utf8Bytes,
      lines: Number(lines),
      endsInLine: partOfNext !== undefined,
      shownUtf8Bytes: utf8Bytes,
      shownLines: Number(lines),
    }
  }
  return undefined
}
