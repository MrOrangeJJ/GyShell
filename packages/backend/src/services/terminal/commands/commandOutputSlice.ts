import { GAP_LINE_BREAKS, type OutputGap } from './outputGap'

/**
 * Parts of a command's transcript for a client that prints a bounded amount: by line, or by byte where one line is
 * longer than that. Everything is cut between UTF-8 characters, and between lines where there are any.
 */

export interface CommandOutputRequest {
  maxBytes: number
  /**
   * Where the wanted text starts (1-based line or 0-based byte) and how many lines it has. A `tail` counts lines from
   * the end instead.
   */
  fromLine?: number
  fromByte?: number
  lines?: number
  tail?: number
  /** Text that does not fit: its beginning only, or its beginning and end (the default). */
  forward?: boolean
}

export interface CommandOutputPart {
  text: string
  /** 1-based number of the line the text starts in. */
  fromLine: number
  /** 0-based position of the text in the whole output. */
  fromByte: number
}

export interface OutputRange {
  fromLine: number
  toLine: number
  fromByte: number
  bytes: number
}

export interface CommandOutputSlice {
  /** Nothing, one part, or a beginning and an end with `omitted` between them. */
  parts: CommandOutputPart[]
  /** The first text that was wanted and is not in `parts`. */
  omitted?: OutputRange
  /** Of what was wanted, the part that is not kept any more. */
  lost?: OutputRange
  totalLines: number
  totalBytes: number
  /** The first line that is new to a reader of this slice: an unfinished last line is read again. */
  nextLine: number
}

const LINE_FEED = 0x0a
/** Of a text that does not fit, the end says more: errors and results are there. */
const HEAD_SHARE = 0.4

const isContinuationByte = (byte: number | undefined): boolean =>
  byte !== undefined && (byte & 0xc0) === 0x80

const countLineFeeds = (bytes: Buffer, from: number, to: number): number => {
  let count = 0
  for (
    let index = bytes.indexOf(LINE_FEED, from);
    index !== -1 && index < to;
    index = bytes.indexOf(LINE_FEED, index + 1)
  ) {
    count += 1
  }
  return count
}

/** Start of the 1-based line, or the end of the output when it has fewer lines. */
const startOfLine = (bytes: Buffer, line: number): number => {
  let start = 0
  for (let current = 1; current < line; current += 1) {
    const lineEnd = bytes.indexOf(LINE_FEED, start)
    if (lineEnd === -1) return bytes.length
    start = lineEnd + 1
  }
  return start
}

const startOfTail = (bytes: Buffer, lines: number): number => {
  let start =
    bytes[bytes.length - 1] === LINE_FEED ? bytes.length - 1 : bytes.length
  for (let taken = 0; taken < lines; taken += 1) {
    const previous = start > 0 ? bytes.lastIndexOf(LINE_FEED, start - 1) : -1
    if (previous === -1) return 0
    start = previous
  }
  return start + 1
}

/** The end of the longest beginning of [from, to) that fits. */
const cutEnd = (bytes: Buffer, from: number, to: number, maxBytes: number): number => {
  if (to - from <= maxBytes) return to
  let end = from + maxBytes
  const lineEnd = bytes.lastIndexOf(LINE_FEED, end - 1)
  if (lineEnd >= from) return lineEnd + 1
  while (end > from && isContinuationByte(bytes[end])) end -= 1
  return end
}

/** The start of the longest end of [from, to) that fits. */
const cutStart = (bytes: Buffer, from: number, to: number, maxBytes: number): number => {
  if (to - from <= maxBytes) return from
  let start = to - maxBytes
  const lineEnd = bytes.indexOf(LINE_FEED, start - 1)
  if (lineEnd !== -1 && lineEnd + 1 < to) return lineEnd + 1
  while (start < to && isContinuationByte(bytes[start])) start += 1
  return start
}

/** An output as far as it is kept, without lines that were replaced on the screen. */
export interface KeptOutput {
  head: string
  /** The end of a long output, and how much is missing before it. */
  gap?: { utf8Bytes: number; lines: number; endsInLine: boolean; tail: string }
}

/** Splits a transcript at its gap. */
export const splitOutput = (
  output: string,
  overwrittenLines: ReadonlyArray<readonly [number, number]>,
  gap: OutputGap | undefined,
  raw = false
): KeptOutput => {
  const show = (text: string, firstLine: number): string => {
    if (raw) return text
    const lines = text.split('\n').length
    return dropOverwrittenLines(
      text,
      overwrittenLines
        .filter(([first, end]) => end > firstLine && first < firstLine + lines)
        .map(([first, end]) => [Math.max(0, first - firstLine), Math.min(end - firstLine, lines)] as const)
    )
  }
  if (!gap) return { head: show(output, 0) }
  const head = output.slice(0, gap.start)
  return {
    head: show(head, 0),
    gap: {
      utf8Bytes: raw ? gap.utf8Bytes : gap.shownUtf8Bytes,
      lines: raw ? gap.lines : gap.shownLines,
      endsInLine: gap.endsInLine,
      tail: show(output.slice(gap.end), head.split('\n').length - 1 + GAP_LINE_BREAKS),
    },
  }
}

/**
 * Lines and bytes are counted in the whole output, with what is missing: a place that was named while the command ran
 * is the same one later, when the middle is gone.
 */
export const sliceCommandOutput = (
  output: string | KeptOutput,
  request: CommandOutputRequest,
  /** A progress line that the program may still overwrite. */
  lastLineIsOpen = false
): CommandOutputSlice => {
  const { head, gap: missing } = typeof output === 'string' ? { head: output, gap: undefined } : output
  const bytes = Buffer.from(missing ? head + missing.tail : head, 'utf8')
  /** Where in `bytes` the end begins; behind everything without a gap. */
  const tailStart = missing ? Buffer.byteLength(head, 'utf8') : bytes.length + 1
  const lost = missing ?? { utf8Bytes: 0, lines: 0, endsInLine: false }
  const headLineFeeds = countLineFeeds(bytes, 0, Math.min(tailStart, bytes.length))
  const lineFeeds = countLineFeeds(bytes, 0, bytes.length) + lost.lines
  const endsWithLine = bytes.length > 0 && bytes[bytes.length - 1] === LINE_FEED
  const totalBytes = bytes.length + lost.utf8Bytes
  const nextLine = lastLineIsOpen && endsWithLine ? lineFeeds : lineFeeds + 1

  const byteAt = (index: number): number => (index < tailStart ? index : index + lost.utf8Bytes)
  const lineAt = (index: number): number =>
    countLineFeeds(bytes, 0, index) + 1 + (index < tailStart ? 0 : lost.lines)
  /** What is asked for in the gap begins at the end that is kept. */
  const indexOfLine = (line: number): number => {
    if (!missing || line <= headLineFeeds + 1) {
      return Math.min(startOfLine(bytes, line), missing ? tailStart : bytes.length)
    }
    return tailStart + startOfLine(bytes.subarray(tailStart), line - headLineFeeds - lost.lines)
  }

  let from = 0
  if (request.tail !== undefined) {
    const start = missing ? tailStart : 0
    const kept = bytes.subarray(start)
    from = start + (kept.length === 0 ? 0 : startOfTail(kept, request.tail))
  } else if (request.fromByte !== undefined) {
    from =
      request.fromByte < tailStart
        ? Math.min(request.fromByte, bytes.length)
        : Math.min(Math.max(tailStart, request.fromByte - lost.utf8Bytes), bytes.length)
    while (from < bytes.length && isContinuationByte(bytes[from])) from += 1
  } else if (request.fromLine !== undefined) {
    from = indexOfLine(request.fromLine)
  }
  const to =
    request.lines === undefined
      ? bytes.length
      : Math.max(from, indexOfLine(lineAt(from) + request.lines))

  const part = (start: number, end: number): CommandOutputPart => ({
    text: bytes.toString('utf8', start, end),
    fromLine: lineAt(start),
    fromByte: byteAt(start),
  })
  const parts: CommandOutputPart[] = []
  /** Wanted and not shown: from the end of one part to the beginning of the next. */
  let gap: [number, number] | undefined
  const crossesGap = missing !== undefined && from < tailStart && to > tailStart
  if (crossesGap && (request.forward || tailStart - from + (to - tailStart) <= request.maxBytes)) {
    const end = cutEnd(bytes, from, tailStart, request.maxBytes)
    parts.push(part(from, end))
    gap = [end, to]
    if (!request.forward) {
      parts.push(part(tailStart, to))
      gap = [end, tailStart]
    }
  } else if (to - from <= request.maxBytes) {
    if (to > from) parts.push(part(from, to))
  } else if (request.forward) {
    const end = cutEnd(bytes, from, to, request.maxBytes)
    parts.push(part(from, end))
    gap = [end, to]
  } else {
    const headEnd = cutEnd(bytes, from, crossesGap ? tailStart : to, Math.floor(request.maxBytes * HEAD_SHARE))
    const start = cutStart(
      bytes,
      crossesGap ? tailStart : headEnd,
      to,
      request.maxBytes - (headEnd - from)
    )
    parts.push(part(from, headEnd), part(start, to))
    gap = [headEnd, start]
  }

  const firstLostLine = headLineFeeds + 1
  const lastLostLine = headLineFeeds + lost.lines + (lost.endsInLine ? 1 : 0)
  const endsInGap =
    from < tailStart &&
    request.lines !== undefined &&
    lineAt(from) + request.lines > firstLostLine
  const asksForGap =
    missing !== undefined &&
    (crossesGap ||
      endsInGap ||
      (from === tailStart &&
        ((request.fromLine !== undefined && request.fromLine <= lastLostLine) ||
          (request.fromByte !== undefined && request.fromByte < byteAt(tailStart)) ||
          (request.tail !== undefined && countLineFeeds(bytes, tailStart, bytes.length) < request.tail))))
  // A part that ends where the end begins has its next text in the gap.
  const omittedFrom = gap && (gap[0] === tailStart ? tailStart : byteAt(gap[0]))
  const lineOfOmitted = gap && (gap[0] === tailStart ? firstLostLine : lineAt(gap[0]))
  return {
    parts,
    ...(gap
      ? {
          omitted: {
            fromLine: lineOfOmitted!,
            toLine:
              gap[1] === tailStart
                ? lastLostLine
                : lineAt(Math.max(gap[0], gap[1] - 1)),
            fromByte: omittedFrom!,
            bytes: byteAt(gap[1]) - omittedFrom!,
          },
        }
      : {}),
    ...(asksForGap
      ? {
          lost: {
            fromLine: firstLostLine,
            toLine: lastLostLine,
            fromByte: tailStart,
            bytes: lost.utf8Bytes,
          },
        }
      : {}),
    totalLines: totalBytes === 0 || endsWithLine ? lineFeeds : lineFeeds + 1,
    totalBytes,
    nextLine,
  }
}

/**
 * Where, in the shown output, the text begins that came after `position`, which counts the characters of everything
 * that was printed. The line it begins in may have been there already.
 */
export const byteOfNewOutput = (
  output: string,
  overwrittenLines: ReadonlyArray<readonly [number, number]>,
  gap: OutputGap | undefined,
  position: number
): number => {
  const shownBytesFrom = (text: string, firstLine: number, from: number): number => {
    const line = firstLine + text.slice(0, from).split('\n').length - 1
    const shown = splitOutput(
      text.slice(from),
      overwrittenLines
        .filter(([, end]) => end > line)
        .map(([first, end]) => [Math.max(0, first - line), end - line] as const),
      undefined
    )
    return Buffer.byteLength(shown.head, 'utf8')
  }
  const total = sliceCommandOutput(splitOutput(output, overwrittenLines, gap), { maxBytes: 0 }).totalBytes
  if (!gap) return total - shownBytesFrom(output, 0, Math.min(position, output.length))
  const head = output.slice(0, gap.start)
  const headBytes = Buffer.byteLength(splitOutput(head, overwrittenLines, undefined).head, 'utf8')
  if (position <= gap.start) return headBytes - shownBytesFrom(head, 0, position)
  const tail = output.slice(gap.end)
  const inTail = position - gap.start - (gap.characters ?? 0)
  if (inTail < 0) return headBytes
  return total - shownBytesFrom(tail, head.split('\n').length - 1 + GAP_LINE_BREAKS, Math.min(inTail, tail.length))
}

/** The transcript without the lines that a progress bar replaced on the screen. */
export const dropOverwrittenLines = (
  output: string,
  overwrittenLines: ReadonlyArray<readonly [number, number]>
): string => {
  if (overwrittenLines.length === 0) return output
  const kept: string[] = []
  let line = 0
  let offset = 0
  const skipTo = (target: number): number => {
    while (line < target) {
      const lineEnd = output.indexOf('\n', offset)
      if (lineEnd === -1) return output.length
      offset = lineEnd + 1
      line += 1
    }
    return offset
  }
  for (const [first, end] of overwrittenLines) {
    const start = offset
    kept.push(output.slice(start, skipTo(first)))
    skipTo(end)
  }
  kept.push(output.slice(offset))
  return kept.join('')
}
