import { dropOverwrittenLines } from './commands/commandOutputSlice'
import { describeGap, GAP_LINE_BREAKS, type OutputGap } from './commands/outputGap'
import {
  COMMAND_CAPTURE_MAX_UTF8_BYTES,
  type CommandCaptureMetadata,
  type CommandCaptureReason,
} from '@gyshell/shared'

type ProjectorState =
  | 'text'
  | 'escape'
  | 'escape-intermediate'
  | 'csi'
  | 'osc'
  | 'osc-escape'
  | 'string-control'
  | 'string-control-escape'

/** Overwritten ranges kept; a program that alternates more often shows its lines. */
const MAX_OVERWRITTEN_RANGES = 10_000

/** Of the limit, what the end of an output gets that does not fit: that is where errors and results stand. */
const TAIL_SHARE = 1 / 4
/** Below this a tail and the line that stands for the gap would leave nothing of the head. */
const MIN_LIMIT_WITH_TAIL_BYTES = 64 * 1024
/** The tail may grow by this factor before its beginning is cut off, so that it is not cut for every chunk. */
const TAIL_SLACK = 1.25

/** Room for the line that stands for what is missing. */
const GAP_RESERVE_BYTES = 256

const countNewlines = (value: string): number => {
  let count = 0
  for (let at = value.indexOf('\n'); at !== -1; at = value.indexOf('\n', at + 1)) count += 1
  return count
}

const utf8Length = (value: string): number => Buffer.byteLength(value, 'utf8')

const normalizeScalar = (value: string): string => {
  const codePoint = value.codePointAt(0)
  if (
    codePoint !== undefined &&
    codePoint >= 0xd800 &&
    codePoint <= 0xdfff
  ) {
    return '\ufffd'
  }
  return value
}

const normalizeUnicodeScalars = (value: string): string => {
  let firstInvalid = -1
  for (let index = 0; index < value.length; index += 1) {
    const codeUnit = value.charCodeAt(index)
    if (codeUnit >= 0xd800 && codeUnit <= 0xdbff) {
      const next = value.charCodeAt(index + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        index += 1
      } else {
        firstInvalid = index
        break
      }
    } else if (codeUnit >= 0xdc00 && codeUnit <= 0xdfff) {
      firstInvalid = index
      break
    }
  }
  if (firstInvalid === -1) return value

  const parts: string[] = [value.slice(0, firstInvalid)]
  let retainedStart = firstInvalid
  for (let index = firstInvalid; index < value.length; index += 1) {
    const codeUnit = value.charCodeAt(index)
    if (codeUnit >= 0xd800 && codeUnit <= 0xdbff) {
      const next = value.charCodeAt(index + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        index += 1
        continue
      }
    } else if (codeUnit < 0xdc00 || codeUnit > 0xdfff) {
      continue
    }
    parts.push(value.slice(retainedStart, index), '\ufffd')
    retainedStart = index + 1
  }
  parts.push(value.slice(retainedStart))
  return parts.join('')
}

/**
 * Builds an append-only, readable transcript from a terminal byte stream.
 * Screen rewrites such as carriage returns and ANSI controls are represented
 * without mutating text that has already been exposed through a cursor.
 *
 * Of an output beyond the limit, the beginning and the end are kept. While the
 * command runs, `getText` gives the beginning, which stays as it is, and
 * `getLiveText` both; the end becomes part of the text when the capture closes.
 */
export class CommandTranscriptCapture {
  private readonly chunks: string[] = []
  private readonly maxUtf8Bytes: number
  private readonly headLimit: number
  private readonly keepsTail: boolean
  /** What came after the head was full. */
  private tail: string[] = []
  private tailUtf8Bytes = 0
  private headCharacters = 0
  private headIsFull = false
  /** Cut out between head and tail. */
  private lost = {
    characters: 0,
    utf8Bytes: 0,
    newlines: 0,
    endsInLine: false,
    shownUtf8Bytes: 0,
    shownNewlines: 0,
  }
  /** Set once the end belongs to the text. */
  private closed: { utf8Bytes: number; newlines: number; endsWithNewline: boolean } | undefined
  private projectorState: ProjectorState = 'text'
  private pendingCarriageReturn = false
  private pendingHighSurrogate = ''
  private retainedUtf8Bytes = 0
  private observedUtf8Bytes = 0
  /** Line ends of the whole output, and of the head. */
  private newlineCount = 0
  private headNewlines = 0
  private revision = 0
  private state: CommandCaptureMetadata['state'] = 'in_progress'
  private reason: CommandCaptureReason | undefined
  private terminalControlsObserved = false
  private retentionLimitReached = false
  private endsWithNewline = false
  private sealed = false
  /**
   * Where the text being projected got a line break for a bare carriage
   * return, and the lines such a break ended, once text took their place.
   */
  private carriageReturnBreaks: number[] = []
  private returnedLine: number | undefined
  private readonly overwrittenLines: Array<[number, number]> = []

  constructor(maxUtf8Bytes = COMMAND_CAPTURE_MAX_UTF8_BYTES) {
    this.maxUtf8Bytes = Math.max(1, Math.floor(maxUtf8Bytes))
    this.keepsTail = this.maxUtf8Bytes >= MIN_LIMIT_WITH_TAIL_BYTES
    this.headLimit = this.keepsTail
      ? this.maxUtf8Bytes - Math.floor(this.maxUtf8Bytes * TAIL_SHARE)
      : this.maxUtf8Bytes
  }

  append(chunk: string): void {
    if (!chunk || this.sealed) {
      return
    }
    let completeInput = this.pendingHighSurrogate + chunk
    this.pendingHighSurrogate = ''
    const trailingCodeUnit = completeInput.charCodeAt(completeInput.length - 1)
    if (trailingCodeUnit >= 0xd800 && trailingCodeUnit <= 0xdbff) {
      this.pendingHighSurrogate = completeInput.slice(-1)
      completeInput = completeInput.slice(0, -1)
    }
    const controlsObservedBeforeProjection = this.terminalControlsObserved
    const projected = this.project(completeInput)
    if (projected) {
      this.appendProjected(projected)
    } else if (
      this.terminalControlsObserved !== controlsObservedBeforeProjection
    ) {
      this.revision += 1
    }
  }

  seal(): void {
    if (this.sealed) {
      return
    }
    // Capture certainty and physical mutability are independent. An
    // incomplete/unknown capture still needs a hard end boundary so prompt or
    // hook bytes arriving later cannot mutate a previously returned prefix.
    this.sealed = true
    this.flushPendingHighSurrogate()
    if (this.pendingCarriageReturn) {
      this.pendingCarriageReturn = false
      this.terminalControlsObserved = true
      this.carriageReturnBreaks = []
      this.appendProjected('\n')
    }
    if (this.projectorState !== 'text') {
      this.terminalControlsObserved = true
      this.projectorState = 'text'
      this.markIncomplete('projection_ambiguous')
    }
    // The end may be cut now, which decides whether the text is complete.
    this.closeText()
    if (this.state === 'in_progress') {
      this.state = 'complete'
    }
    this.revision += 1
  }

  markIncomplete(reason: CommandCaptureReason, observedUtf8Bytes?: number): void {
    if (reason === 'retention_limit') {
      this.retentionLimitReached = true
    }
    this.recordLoss(reason, observedUtf8Bytes)
  }

  private recordLoss(reason: CommandCaptureReason, observedUtf8Bytes?: number): void {
    if (this.state === 'complete' || this.state === 'unknown') {
      return
    }
    const previousObservedUtf8Bytes = this.observedUtf8Bytes
    if (observedUtf8Bytes !== undefined && Number.isFinite(observedUtf8Bytes)) {
      this.observedUtf8Bytes = Math.max(
        this.observedUtf8Bytes,
        Math.max(0, Math.floor(observedUtf8Bytes))
      )
    }
    if (this.state === 'incomplete') {
      if (this.observedUtf8Bytes !== previousObservedUtf8Bytes) {
        this.revision += 1
      }
      return
    }
    this.state = 'incomplete'
    this.reason = reason
    this.revision += 1
  }

  markUnknown(reason: CommandCaptureReason, observedUtf8Bytes?: number): void {
    const previousObservedUtf8Bytes = this.observedUtf8Bytes
    if (observedUtf8Bytes !== undefined && Number.isFinite(observedUtf8Bytes)) {
      this.observedUtf8Bytes = Math.max(
        this.observedUtf8Bytes,
        Math.max(0, Math.floor(observedUtf8Bytes))
      )
    }
    if (this.state === 'complete' || this.state === 'unknown') {
      if (this.observedUtf8Bytes !== previousObservedUtf8Bytes) {
        this.revision += 1
      }
      return
    }
    this.flushPendingHighSurrogate()
    if (this.pendingCarriageReturn) {
      this.pendingCarriageReturn = false
      this.terminalControlsObserved = true
      this.carriageReturnBreaks = []
      this.appendProjected('\n')
    }
    if (this.projectorState !== 'text') {
      this.terminalControlsObserved = true
      this.projectorState = 'text'
    }
    // "Incomplete" proves a specific loss (for example, a retention cap),
    // while "unknown" means the protocol cannot prove the attribution or
    // boundaries of the retained transcript at all. The latter is the
    // stronger statement. Keep observed/retained byte counts so callers can
    // still see any known retention loss after this promotion.
    this.state = 'unknown'
    this.reason = reason
    this.closeText()
    this.revision += 1
  }

  markTerminalControlsObserved(): void {
    if (this.terminalControlsObserved) {
      return
    }
    this.terminalControlsObserved = true
    this.revision += 1
  }

  /**
   * Lines of `getLiveText` that later text replaced on the screen, as
   * [first, end) ranges.
   */
  getOverwrittenLines(): ReadonlyArray<readonly [number, number]> {
    const { newlines, utf8Bytes } = this.lost
    if (utf8Bytes === 0 || !this.keepsTail) {
      return this.overwrittenLines.map(([first, end]) => [first, end] as const)
    }
    const headLines = this.headNewlines
    const shift = newlines - GAP_LINE_BREAKS
    return this.overwrittenLines.flatMap(([first, end]) => {
      const inHead: Array<readonly [number, number]> =
        first < headLines ? [[first, Math.min(end, headLines)]] : []
      const tailFirst = Math.max(first, headLines + newlines)
      return tailFirst < end
        ? [...inHead, [tailFirst - shift, end - shift] as const]
        : inHead
    })
  }

  /** Text that never changes, only grows: what a cursor may point into. */
  getText(): string {
    return this.closed ? this.joinHeadAndTail() : this.chunks.join('')
  }

  /** What is missing in `getLiveText`, and where. */
  getGap(): OutputGap | undefined {
    const { characters, utf8Bytes, newlines, endsInLine, shownUtf8Bytes, shownNewlines } = this.lost
    if (utf8Bytes === 0) return undefined
    const start = this.headCharacters
    return {
      start,
      end: start + this.describeLost().length,
      characters,
      utf8Bytes,
      lines: newlines,
      endsInLine,
      shownUtf8Bytes,
      shownLines: shownNewlines,
    }
  }

  /** All that is kept now, the end included. */
  getLiveText(): string {
    return this.joinHeadAndTail()
  }

  /**
   * The text after a position of the whole output, as far as it is kept, and
   * the position after it: for a reader that follows the output.
   */
  readFrom(position: number): { text: string; position: number } {
    const tail = this.tail.join('')
    const tailStart = this.headCharacters + this.lost.characters
    const end = tailStart + tail.length
    if (position >= tailStart) {
      return { text: tail.slice(position - tailStart), position: end }
    }
    const head = this.chunks.join('').slice(position)
    return {
      text: this.lost.characters > 0 ? `${head}\n${tail}` : head + tail,
      position: end,
    }
  }

  /** The last line of the text may still be replaced: a carriage return ended it. */
  isLastLineOpen(): boolean {
    return !this.sealed && this.returnedLine !== undefined
  }

  getMetadata(): CommandCaptureMetadata {
    const { utf8Bytes, newlines, endsWithNewline } = this.closed ?? {
      utf8Bytes: this.retainedUtf8Bytes,
      newlines: this.headNewlines,
      endsWithNewline: this.endsWithNewline,
    }
    const availableLineCount =
      utf8Bytes === 0 ? 0 : newlines + (endsWithNewline ? 0 : 1)
    return {
      state: this.state,
      ...(this.reason ? { reason: this.reason } : {}),
      observedUtf8Bytes: this.observedUtf8Bytes,
      retainedUtf8Bytes: utf8Bytes,
      availableLineCount,
      revision: this.revision,
      terminalControlsObserved: this.terminalControlsObserved,
    }
  }

  private appendProjected(value: string): void {
    const normalized = normalizeUnicodeScalars(value)
    const valueBytes = utf8Length(normalized)
    const revisionBeforeAppend = this.revision
    this.observedUtf8Bytes += valueBytes

    if (this.retentionLimitReached) {
      if (valueBytes > 0 && this.revision === revisionBeforeAppend) {
        this.revision += 1
      }
      return
    }

    if (this.closed) {
      this.appendAfterClose(normalized, valueBytes)
      return
    }
    this.trackLines(normalized)
    const remaining = this.headLimit - this.retainedUtf8Bytes
    // The head is a strict beginning: once something did not fit, nothing is added.
    const head =
      this.headIsFull || remaining <= 0
        ? ''
        : valueBytes > remaining
          ? this.takeUtf8Prefix(normalized, remaining)
          : normalized
    if (head) {
      this.chunks.push(head)
      this.headCharacters += head.length
      this.retainedUtf8Bytes += utf8Length(head)
      this.headNewlines += countNewlines(head)
      this.endsWithNewline = head.endsWith('\n')
    }
    if (head.length < normalized.length) {
      this.headIsFull = true
      const rest = normalized.slice(head.length)
      if (!this.keepsTail) {
        this.recordLoss('retention_limit')
        this.revision += 1
        return
      }
      this.tail.push(rest)
      this.tailUtf8Bytes += utf8Length(rest)
      if (this.tailUtf8Bytes > (this.maxUtf8Bytes - this.headLimit) * TAIL_SLACK) {
        this.cutTail()
      }
    }
    this.revision += 1
  }

  /** Follow which lines a carriage return replaces, in the whole output. */
  private trackLines(value: string): void {
    let lineStart = 0
    let nextBreak = 0
    for (
      let newlineIndex = value.indexOf('\n');
      newlineIndex !== -1;
      newlineIndex = value.indexOf('\n', newlineIndex + 1)
    ) {
      if (newlineIndex > lineStart) this.confirmOverwrittenLine()
      // A real line feed right after the return leaves the line as it was.
      this.returnedLine = undefined
      if (this.carriageReturnBreaks[nextBreak] === newlineIndex) {
        nextBreak += 1
        this.returnedLine = this.newlineCount
      }
      this.newlineCount += 1
      lineStart = newlineIndex + 1
    }
    if (value.length > lineStart) this.confirmOverwrittenLine()
  }

  /** Drop the beginning of the tail, up to a line start where there is one. */
  private cutTail(): void {
    const tail = this.tail.join('')
    const limit = Math.max(0, this.maxUtf8Bytes - this.headLimit - GAP_RESERVE_BYTES)
    const bytes = Buffer.from(tail, 'utf8')
    let from = Math.max(0, bytes.length - limit)
    while (from < bytes.length && (bytes[from] & 0xc0) === 0x80) from += 1
    const lineEnd = bytes.indexOf(0x0a, from)
    if (lineEnd !== -1 && lineEnd + 1 < bytes.length) from = lineEnd + 1
    const cut = bytes.toString('utf8', 0, from)
    const kept = tail.slice(cut.length)
    const firstLine = this.headNewlines + this.lost.newlines
    const shown = dropOverwrittenLines(
      cut,
      this.overwrittenLines
        .filter(([first, end]) => end > firstLine && first < firstLine + countNewlines(cut))
        .map(([first, end]) => [Math.max(0, first - firstLine), end - firstLine] as const)
    )
    this.lost.shownUtf8Bytes += utf8Length(shown)
    this.lost.shownNewlines += countNewlines(shown)
    this.lost.characters += cut.length
    this.lost.utf8Bytes += from
    this.lost.newlines += countNewlines(cut)
    this.lost.endsInLine = !cut.endsWith('\n')
    this.tail = [kept]
    this.tailUtf8Bytes = bytes.length - from
    this.recordLoss('retention_limit')
  }

  private describeLost(): string {
    const { utf8Bytes, newlines, endsInLine } = this.lost
    return describeGap({ utf8Bytes, lines: newlines, endsInLine })
  }

  private joinHeadAndTail(): string {
    const head = this.chunks.join('')
    const tail = this.tail.join('')
    return this.lost.utf8Bytes > 0
      ? `${head}${this.describeLost()}${tail}`
      : head + tail
  }

  private closeText(): void {
    if (this.closed) return
    if (this.tailUtf8Bytes > this.maxUtf8Bytes - this.headLimit) this.cutTail()
    const text = this.joinHeadAndTail()
    this.closed = {
      utf8Bytes: utf8Length(text),
      newlines: countNewlines(text),
      endsWithNewline: text.endsWith('\n'),
    }
  }

  /** What is added after the end was read, such as a second source of the same command. */
  private appendAfterClose(value: string, valueBytes: number): void {
    const closed = this.closed!
    const remaining = this.maxUtf8Bytes - closed.utf8Bytes
    const kept =
      valueBytes <= remaining ? value : this.takeUtf8Prefix(value, remaining)
    if (kept.length < value.length) this.recordLoss('retention_limit')
    if (kept) {
      this.tail.push(kept)
      closed.utf8Bytes += utf8Length(kept)
      closed.newlines += countNewlines(kept)
      closed.endsWithNewline = kept.endsWith('\n')
    }
    this.revision += 1
  }

  private confirmOverwrittenLine(): void {
    const line = this.returnedLine
    if (line === undefined) return
    this.returnedLine = undefined
    const last = this.overwrittenLines[this.overwrittenLines.length - 1]
    if (last && last[1] === line) last[1] = line + 1
    else if (this.overwrittenLines.length < MAX_OVERWRITTEN_RANGES) {
      this.overwrittenLines.push([line, line + 1])
    }
  }

  private flushPendingHighSurrogate(): void {
    if (!this.pendingHighSurrogate) {
      return
    }
    const pending = this.pendingHighSurrogate
    this.pendingHighSurrogate = ''
    const projected = this.project(pending)
    if (projected) {
      this.appendProjected(projected)
    }
  }

  private takeUtf8Prefix(value: string, byteLimit: number): string {
    if (byteLimit <= 0) {
      return ''
    }
    let bytes = 0
    let end = 0
    for (const rawScalar of value) {
      const scalar = normalizeScalar(rawScalar)
      const scalarBytes = utf8Length(scalar)
      if (bytes + scalarBytes > byteLimit) {
        break
      }
      end += rawScalar.length
      bytes += scalarBytes
    }
    return value.slice(0, end)
  }

  private project(chunk: string): string {
    this.carriageReturnBreaks = []
    if (
      this.projectorState === 'text' &&
      !this.pendingCarriageReturn &&
      !/[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(chunk)
    ) {
      return chunk
    }
    let result = ''
    const appendText = (value: string): void => {
      if (this.pendingCarriageReturn) {
        this.pendingCarriageReturn = false
        if (value === '\n') {
          result += '\n'
          return
        }
        this.terminalControlsObserved = true
        this.carriageReturnBreaks.push(result.length)
        result += '\n'
      }
      result += value
    }

    for (const rawScalar of chunk) {
      const scalar = normalizeScalar(rawScalar)
      const codePoint = scalar.codePointAt(0) ?? 0

      if (this.projectorState === 'text') {
        if (scalar === '\r') {
          // PTYs can emit CRCRLF at arbitrary chunk boundaries. Repeated
          // carriage returns without printable content do not represent an
          // additional log record, so keep one pending delimiter.
          this.pendingCarriageReturn = true
        } else if (scalar === '\n') {
          appendText('\n')
        } else if (scalar === '\x1b') {
          if (this.pendingCarriageReturn) {
            this.carriageReturnBreaks.push(result.length)
            result += '\n'
            this.pendingCarriageReturn = false
            this.terminalControlsObserved = true
          }
          this.projectorState = 'escape'
          this.terminalControlsObserved = true
        } else if (scalar === '\u009b') {
          this.projectorState = 'csi'
          this.terminalControlsObserved = true
        } else if (scalar === '\u009d') {
          this.projectorState = 'osc'
          this.terminalControlsObserved = true
        } else if (
          scalar === '\u0090' ||
          scalar === '\u0098' ||
          scalar === '\u009e' ||
          scalar === '\u009f'
        ) {
          this.projectorState = 'string-control'
          this.terminalControlsObserved = true
        } else if (scalar === '\t' || (codePoint >= 0x20 && codePoint !== 0x7f)) {
          if (codePoint >= 0x80 && codePoint <= 0x9f) {
            this.terminalControlsObserved = true
          } else {
            appendText(scalar)
          }
        } else {
          this.terminalControlsObserved = true
        }
        continue
      }

      this.terminalControlsObserved = true
      if (this.projectorState === 'escape') {
        if (scalar === '[') {
          this.projectorState = 'csi'
        } else if (scalar === ']') {
          this.projectorState = 'osc'
        } else if (scalar === 'P' || scalar === '^' || scalar === '_' || scalar === 'X') {
          this.projectorState = 'string-control'
        } else if (codePoint >= 0x20 && codePoint <= 0x2f) {
          // ISO-2022 and ECMA-48 escape sequences may contain one or more
          // intermediate bytes before their final byte (for example ESC ( B,
          // emitted by common terminfo sgr0 capabilities). Keep consuming the
          // whole sequence instead of leaking its final byte as transcript.
          this.projectorState = 'escape-intermediate'
        } else {
          this.projectorState = 'text'
        }
      } else if (this.projectorState === 'escape-intermediate') {
        if (codePoint >= 0x20 && codePoint <= 0x2f) {
          // More intermediate bytes remain part of the same escape.
        } else if (codePoint >= 0x30 && codePoint <= 0x7e) {
          this.projectorState = 'text'
        } else if (scalar === '\x1b') {
          this.projectorState = 'escape'
        } else {
          this.projectorState = 'text'
        }
      } else if (this.projectorState === 'csi') {
        if (scalar === '\x18' || scalar === '\x1a') {
          // CAN and SUB cancel an in-flight control sequence. The next byte
          // is ordinary terminal input and must not be consumed as its final.
          this.projectorState = 'text'
        } else if (scalar === '\x1b') {
          // ESC cancels the current CSI and introduces a new escape sequence.
          this.projectorState = 'escape'
        } else if (codePoint >= 0x40 && codePoint <= 0x7e) {
          this.projectorState = 'text'
        }
      } else if (this.projectorState === 'osc') {
        if (scalar === '\x07' || scalar === '\u009c') {
          this.projectorState = 'text'
        } else if (scalar === '\x1b') {
          this.projectorState = 'osc-escape'
        }
      } else if (this.projectorState === 'osc-escape') {
        this.projectorState = scalar === '\\' ? 'text' : 'osc'
      } else if (this.projectorState === 'string-control') {
        if (scalar === '\u009c') {
          this.projectorState = 'text'
        } else if (scalar === '\x1b') {
          this.projectorState = 'string-control-escape'
        }
      } else if (this.projectorState === 'string-control-escape') {
        this.projectorState = scalar === '\\' ? 'text' : 'string-control'
      }
    }
    return result
  }
}
