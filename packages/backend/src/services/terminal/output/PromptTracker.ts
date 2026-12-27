import type { IBufferCell, IBufferLine, IMarker } from '@xterm/headless'
import { PROMPT_MARK_OSC } from '../shell/promptMarks'
import type { HeadlessTerminal } from './headlessTerminal'

/** Behind rows that GyShell draws itself, below a prompt for example; only the headless screen is given it. */
export const FOREIGN_ROWS_END = '\x1b]1337;gyshell-foreign-rows=end\x07'

/** How long a prompt may take, with what it shows of a repository for example, before it counts as one without marks. */
const PROMPT_DRAW_MAX_MS = 2_000
/** What the shell puts at a new prompt is there within that time. */
const PREFILL_MAX_MS = 300
const MAX_TEXT_CHARACTERS = 1_000
/** Grey of the 256 colors, as suggestions are shown (zsh-autosuggestions: fg=8). */
const GREY_COLORS = new Set([8, ...Array.from({ length: 16 }, (_, index) => 236 + index)])

export type PromptText =
  /** The shell gives no marks, or they do not fit this screen any more. */
  | { state: 'unknown' }
  | { state: 'drawing' }
  | {
      state: 'known'
      /** From the end of the prompt to the cursor. */
      left: string
      /**
       * From the cursor to the end of its row: typed text or a prompt at the right edge. Grey text, as suggestions are
       * shown, is blank.
       */
      rightWithoutGrey: string
      /** The same for messages, as far as it can be told: without a suggestion and a prompt at the right edge. */
      rightShown: string
      /** The cell at the cursor was written to: no right prompt begins there, only text, and blanks count. */
      startsWithText: boolean
      /** The rows below, where text goes on that is longer than a row. */
      below: string
      drawn: DrawnPrompt
      /** Text came together with the prompt: the shell put it there, as with `print -z` in Zsh. */
      isPrefilled: boolean
      since: number
    }

/** What stood there when the shell had drawn a prompt and nothing was typed: a right prompt, older rows below. */
interface DrawnPrompt {
  right: string
  below: string
}

/** Where the prompt ended when the shell drew it, compared with what stands there now. */
export class PromptTracker {
  private end: { marker: IMarker; x: number; cols: number; at: number } | undefined
  private drawingSince: number | undefined
  /** Whether the end of a prompt follows its start; not known before the first one. */
  private marksPrompts: boolean | undefined
  /** Rows that the shell knows nothing of: it goes on at another place than it believes, until its next prompt. */
  private isDisplaced = false
  private drawn: DrawnPrompt = { right: '', below: '' }
  /** A new prompt, no key was sent, and nothing has moved the cursor from its end. */
  private isUntouched = false
  private isPrefilled = false

  constructor(private readonly terminal: HeadlessTerminal) {
    terminal.parser.registerOscHandler(PROMPT_MARK_OSC, (data) => {
      if (/^A(?:;|$)/.test(data)) this.startPrompt()
      else if (/^B(?:;|$)/.test(data)) this.endPrompt()
      return true
    })
    terminal.onWriteParsed(() => this.noteDrawnPrompt())
    terminal.parser.registerOscHandler(1337, (data) => {
      if (data !== 'gyshell-foreign-rows=end') return false
      this.isDisplaced = this.end !== undefined
      return true
    })
  }

  /** From now on, what stands there may be typed, also when the cursor is back at the end of the prompt. */
  noteInput(): void {
    this.isUntouched = false
  }

  /** The marks do not belong to what the screen shows now. */
  forget(): void {
    this.end?.marker.dispose()
    this.end = undefined
    this.drawingSince = undefined
  }

  read(): PromptText {
    const { end, terminal } = this
    if (this.isDisplaced) return { state: 'unknown' }
    if (!end) {
      if (this.drawingSince === undefined || this.marksPrompts === false) return { state: 'unknown' }
      if (Date.now() - this.drawingSince < PROMPT_DRAW_MAX_MS) return { state: 'drawing' }
      // Its prompt has been replaced by one without a mark.
      this.marksPrompts = false
      return { state: 'unknown' }
    }
    const buffer = terminal.buffer.active
    if (
      buffer.type === 'alternate' ||
      end.marker.isDisposed ||
      end.marker.line < 0 ||
      end.cols !== terminal.cols
    ) {
      return { state: 'unknown' }
    }
    const row = buffer.baseY + buffer.cursorY
    const left = this.readBetween(end.marker.line, end.x, row, buffer.cursorX)
    if (left === undefined) return { state: 'unknown' }
    const line = buffer.getLine(row)
    return {
      state: 'known',
      left: left.slice(0, MAX_TEXT_CHARACTERS),
      ...readRightOfCursor(line, buffer.cursorX, terminal.cols),
      below: this.readBelow(row),
      drawn: this.drawn,
      isPrefilled: this.isPrefilled,
      since: end.at,
    }
  }

  /** The text from the end of the prompt to the cursor; undefined when the cursor stands before it. */
  private readBetween(
    fromRow: number,
    fromX: number,
    toRow: number,
    toX: number
  ): string | undefined {
    const { cols, buffer } = this.terminal
    const length = (toRow - fromRow) * cols + (toX - fromX)
    if (length < 0) return undefined
    if (length === 0) return ''
    const parts: string[] = []
    let goesOn = true
    for (let row = fromRow; row <= toRow && parts.length < 100; row += 1) {
      const line = buffer.active.getLine(row)
      if (!goesOn && !line?.isWrapped) parts.push('\n')
      const startX = row === fromRow ? fromX : 0
      const text =
        line?.translateToString(row < toRow, startX, row === toRow ? toX : cols) ?? ''
      const typed = row < toRow ? cutRightPrompt(text, startX, cols) : text
      parts.push(typed)
      // Zsh breaks rows itself: then only a full row tells that the line goes on.
      goesOn = startX + typed.length === cols
    }
    // Blanks count as well: they would stand before the command.
    return parts.join('') || ' '
  }

  private readBelow(row: number): string {
    const { rows, buffer } = this.terminal
    const last = buffer.active.baseY + rows - 1
    const lines: string[] = []
    for (let below = row + 1; below <= last; below += 1) {
      lines.push(buffer.active.getLine(below)?.translateToString(true) ?? '')
    }
    return lines.join('\n').trimEnd()
  }

  private noteDrawnPrompt(): void {
    const { end } = this
    if (!end || !this.isUntouched) return
    const buffer = this.terminal.buffer.active
    const row = buffer.baseY + buffer.cursorY
    this.isUntouched = buffer.cursorX === end.x && row === end.marker.line
    if (this.isUntouched) {
      const right = buffer.getLine(row)?.translateToString(true, end.x) ?? ''
      this.drawn = { right, below: this.readBelow(row) }
      return
    }
    // Output of a background job ends its line; anything else could be a command that waits for Enter.
    const text = this.readBetween(end.marker.line, end.x, row, buffer.cursorX)
    this.isPrefilled = !!text && !text.endsWith('\n') && Date.now() - end.at < PREFILL_MAX_MS
  }

  private startPrompt(): void {
    this.forget()
    this.isDisplaced = false
    this.drawingSince = Date.now()
  }

  /**
   * The start comes with a new prompt only. A shell draws the same one again below a list and for a new width, and Bash
   * whenever the cursor goes back over the end of a row: then typed text stands behind it.
   */
  private endPrompt(): void {
    const isNew = this.drawingSince !== undefined
    this.forget()
    const marker = this.terminal.registerMarker(0)
    if (!marker) return
    this.marksPrompts = true
    this.isUntouched = isNew
    if (isNew) this.isPrefilled = false
    this.end = {
      marker,
      x: this.terminal.buffer.active.cursorX,
      cols: this.terminal.cols,
      at: Date.now(),
    }
  }
}

const readRightOfCursor = (
  line: IBufferLine | undefined,
  x: number,
  cols: number
): Pick<Extract<PromptText, { state: 'known' }>, 'rightWithoutGrey' | 'rightShown' | 'startsWithText'> => {
  const right = line?.translateToString(true, x) ?? ''
  let rightWithoutGrey = ''
  for (let column = x; line && column < x + right.length; column += 1) {
    const cell = line.getCell(column)
    rightWithoutGrey += isGrey(cell) ? ' ' : cell?.getChars() || ' '
  }
  const shown = cutRightPrompt(rightWithoutGrey, x, cols)
  const first = line?.getCell(x)
  return {
    rightWithoutGrey,
    rightShown: shown.trim() ? shown : '',
    startsWithText: !!first?.getChars() && !isGrey(first),
  }
}

/** Behind the last wide gap of a row that reaches the edge stands the right prompt. */
const cutRightPrompt = (text: string, x: number, cols: number): string =>
  x + text.length >= cols - 2 ? text.replace(/\s{4,}\S(?:(?!\s{4}).)*$/, '') : text

const isGrey = (cell: IBufferCell | undefined): boolean =>
  cell !== undefined &&
  (cell.isDim() !== 0 || (cell.isFgPalette() && GREY_COLORS.has(cell.getFgColor())))
