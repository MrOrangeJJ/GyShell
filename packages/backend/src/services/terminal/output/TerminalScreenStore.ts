import {
  isWindowsPromptLine,
  stripPromptControlSequences,
} from '../commands/commandOutputText'
import type { TerminalStateOwner } from '../runtime/terminalStateOwner'
import { createHeadlessTerminal, type HeadlessTerminal } from './headlessTerminal'
import { PromptTracker, type PromptText } from './PromptTracker'

export const MAX_VISIBLE_BUFFER_SIZE = 200000 // 200KB

/**
 * Visible stream offsets use JavaScript UTF-16 code units so they stay
 * compatible with renderer snapshots and string slicing. UTF-8 byte counts
 * are retained separately and are used only for storage-budget pruning.
 */
interface VisibleBuffer {
  content: string
  /** Absolute end offset of `content` in the visible stream. */
  offset: number
}

/** What a program on the screen shows and expects of its input. */
export interface TerminalScreenState {
  /** Text left of the cursor on its line. */
  cursorLineText: string
  /** The alternate screen is on: an editor, a pager, a monitor. */
  fullScreen: boolean
  applicationCursorKeys: boolean
}

interface TerminalScreen {
  readonly buffer: VisibleBuffer
  /** Parsed mirror of the visible terminal, for agent context and prompt checks. */
  headless: HeadlessTerminal
  prompt: PromptTracker
}

/**
 * What a tab shows: the bounded visible text, its headless xterm mirror, and
 * the user's selection. All of it belongs to the tab and survives a runtime exit.
 */
export class TerminalScreenStore implements TerminalStateOwner {
  private readonly screens = new Map<string, TerminalScreen>()
  private readonly selections = new Map<string, string>()

  open(terminalId: string, cols: number, rows: number): HeadlessTerminal {
    const headless = createHeadlessTerminal(cols, rows)
    this.screens.set(terminalId, {
      buffer: { content: '', offset: 0 },
      headless,
      prompt: new PromptTracker(headless),
    })
    return headless
  }

  getHeadless(terminalId: string): HeadlessTerminal | undefined {
    return this.screens.get(terminalId)?.headless
  }

  /** Install a rebuilt mirror. The caller disposes the one it replaces. */
  replaceHeadless(terminalId: string, headless: HeadlessTerminal): void {
    const screen = this.screens.get(terminalId)
    if (!screen) return
    screen.headless = headless
    // Its prompt was drawn before the tracker was there; the next one is seen.
    screen.prompt = new PromptTracker(headless)
  }

  resize(terminalId: string, cols: number, rows: number): void {
    this.screens.get(terminalId)?.headless.resize(cols, rows)
  }

  getBuffer(terminalId: string): Readonly<VisibleBuffer> | undefined {
    return this.screens.get(terminalId)?.buffer
  }

  getCurrentOffset(terminalId: string): number {
    return this.getBuffer(terminalId)?.offset || 0
  }

  resetBuffer(terminalId: string, content: string, offset: number): void {
    const buffer = this.screens.get(terminalId)?.buffer
    if (!buffer) return
    buffer.content = content
    buffer.offset = offset
  }

  /** Append visible text; returns its absolute range, or undefined for a closed tab. */
  append(
    terminalId: string,
    data: string
  ): { startOffset: number; endOffset: number } | undefined {
    const buffer = this.screens.get(terminalId)?.buffer
    if (!buffer) return undefined
    const startOffset = buffer.offset
    buffer.content += data
    buffer.offset += data.length
    if (buffer.content.length > MAX_VISIBLE_BUFFER_SIZE) {
      buffer.content = buffer.content.slice(-MAX_VISIBLE_BUFFER_SIZE)
    }
    return { startOffset, endOffset: buffer.offset }
  }

  getBufferDelta(terminalId: string, fromOffset: number): string {
    const buffer = this.getBuffer(terminalId)
    if (!buffer) return ''

    const normalizedFromOffset =
      Number.isFinite(fromOffset) && fromOffset > 0 ? Math.floor(fromOffset) : 0
    const bufferStartOffset = Math.max(0, buffer.offset - buffer.content.length)
    const startIdx = Math.max(0, normalizedFromOffset - bufferStartOffset)
    return buffer.content.slice(startIdx)
  }

  /** The last `lines` rows as clean, rendered text. */
  getRecentText(terminalId: string, lines: number): string {
    const buffer = this.getHeadless(terminalId)?.buffer.active
    if (!buffer) return ''
    const totalLines = buffer.length
    const startRow = Math.max(0, totalLines - lines)

    const result: string[] = []
    for (let i = startRow; i < totalLines; i++) {
      const line = buffer.getLine(i)
      if (line) {
        result.push(line.translateToString(true))
      }
    }
    return result.join('\n')
  }

  /** A key was sent to the prompt. */
  notePromptInput(terminalId: string): void {
    this.screens.get(terminalId)?.prompt.noteInput()
  }

  readPromptText(terminalId: string): PromptText {
    return this.screens.get(terminalId)?.prompt.read() ?? { state: 'unknown' }
  }

  getState(terminalId: string): TerminalScreenState | undefined {
    const headless = this.getHeadless(terminalId)
    if (!headless) return undefined
    const buffer = headless.buffer.active
    return {
      cursorLineText:
        buffer
          .getLine(buffer.baseY + buffer.cursorY)
          ?.translateToString(false, 0, buffer.cursorX) ?? '',
      fullScreen: buffer.type === 'alternate',
      applicationCursorKeys: headless.modes.applicationCursorKeysMode,
    }
  }

  /** The prompt the cursor sits on, when the current line holds nothing else. */
  getVisibleWindowsPromptLine(terminalId: string): string | undefined {
    const screen = this.screens.get(terminalId)
    if (screen?.buffer.content) {
      const tailLine = stripPromptControlSequences(
        screen.buffer.content.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n').slice(-1)[0] || ''
      ).trimEnd()
      if (isWindowsPromptLine(tailLine)) {
        return tailLine
      }
    }

    const buffer = screen?.headless.buffer.active
    if (buffer) {
      const currentLine = buffer.getLine(buffer.baseY + buffer.cursorY)
      const renderedCurrentLine = currentLine
        ? stripPromptControlSequences(currentLine.translateToString(true)).trimEnd()
        : ''
      if (isWindowsPromptLine(renderedCurrentLine)) {
        return renderedCurrentLine
      }
    }
    return undefined
  }

  /** True once a prompt (the one of `cwd`, when known) is on the last rows. */
  isWindowsPromptRendered(terminalId: string, cwd?: string): boolean {
    const buffer = this.getHeadless(terminalId)?.buffer.active
    if (!buffer) {
      return true
    }

    const endAbsLine = buffer.baseY + buffer.cursorY
    const startAbsLine = Math.max(0, endAbsLine - 6)
    const tailLines: string[] = []
    for (let lineIndex = startAbsLine; lineIndex <= endAbsLine; lineIndex += 1) {
      const line = buffer.getLine(lineIndex)
      if (!line) {
        continue
      }
      tailLines.push(stripPromptControlSequences(line.translateToString(true)).trimEnd())
    }

    const expectedPrompt = cwd ? `PS ${cwd.replace(/\//g, '\\')}>` : undefined
    for (let index = tailLines.length - 1; index >= 0; index -= 1) {
      const line = tailLines[index]
      if (!line) {
        continue
      }
      if (expectedPrompt ? line.startsWith(expectedPrompt) : isWindowsPromptLine(line.trim())) {
        return true
      }
    }

    if (!expectedPrompt) {
      return false
    }
    return tailLines.join('').includes(expectedPrompt)
  }

  setSelection(terminalId: string, selectionText: string): void {
    this.selections.set(terminalId, selectionText)
  }

  getSelection(terminalId: string): string {
    return this.selections.get(terminalId) || ''
  }

  retireRuntime(_terminalId: string): void {
    // The tab keeps showing the output of the exited runtime.
  }

  disposeTerminal(terminalId: string): void {
    this.screens.get(terminalId)?.headless.dispose()
    this.screens.delete(terminalId)
    this.selections.delete(terminalId)
  }
}
