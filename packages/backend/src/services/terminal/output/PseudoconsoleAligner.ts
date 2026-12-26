import {
  buildPseudoconsoleRowRealignment,
  buildPseudoconsoleViewportHandoff,
} from '../pseudoconsoleViewport'
import type { TerminalBackendRegistry } from '../runtime/TerminalBackendRegistry'
import type { TerminalRegistry } from '../runtime/TerminalRegistry'
import type { TerminalStateOwner } from '../runtime/terminalStateOwner'
import { createHeadlessTerminal, type HeadlessTerminal } from './headlessTerminal'
import type { TerminalOutputPipeline } from './TerminalOutputPipeline'
import type { TerminalScreenStore } from './TerminalScreenStore'

const REALIGN_QUIET_MS = 80
const REALIGN_MAX_ATTEMPTS = 8

interface PseudoconsoleShadow {
  /**
   * Windows ConPTY only: a headless screen fed with the RAW pseudoconsole
   * bytes of the current runtime (including output hidden from the renderer),
   * i.e. where ConPTY itself believes the cursor is.
   */
  readonly screen: HeadlessTerminal
  realignTimer?: ReturnType<typeof setTimeout>
}

/**
 * Root cause of the Windows "cursor jumps back into existing content" bug:
 * ConPTY draws with absolute rows relative to ITS viewport, which starts
 * cleared (startup Clear-Host; the clear itself is swallowed with the
 * pre-ready bootstrap bytes). The renderer viewport, however, also holds
 * lines ConPTY never saw (restored history, session spacing, banner, the
 * previous runtime's screen on reconnect). The first absolute cursor move
 * then lands that many rows too high and overwrites content; a manual
 * resize "fixes" it only because ConPTY repaints.
 *
 * This keeps both on the same rows. Its state belongs to one backend runtime.
 */
export class PseudoconsoleAligner implements TerminalStateOwner {
  private readonly shadows = new Map<string, PseudoconsoleShadow>()
  /** Set only while this module itself appends rows, to not react to them. */
  private aligningTerminalId: string | null = null

  constructor(
    private readonly terminals: TerminalRegistry,
    private readonly backends: TerminalBackendRegistry,
    private readonly screens: TerminalScreenStore,
    private readonly output: TerminalOutputPipeline
  ) {}

  /**
   * Hand the viewport over explicitly: scroll every renderer row that holds
   * content into scrollback (keeping history and session markers intact),
   * home the cursor so the renderer matches ConPTY's cleared screen, then ask
   * ConPTY to repaint so both screens agree exactly.
   */
  handOverViewport(
    terminalId: string,
    options: { newRuntime: boolean },
  ): void {
    const tab = this.terminals.get(terminalId)
    if (!tab || !this.backends.usesPseudoconsoleViewport(tab)) {
      if (options.newRuntime) this.retireRuntime(terminalId)
      return
    }
    const backend = this.backends.get(tab.type)
    const rows = Math.max(1, tab.rows)
    if (options.newRuntime) {
      // A fresh runtime starts on ConPTY's cleared screen (startup Clear-Host),
      // with the cursor home. Track it from here on.
      this.retireRuntime(terminalId)
      this.shadows.set(terminalId, {
        screen: createHeadlessTerminal(Math.max(1, tab.cols), rows, 0),
      })
    }
    if (this.screens.getCurrentOffset(terminalId) > 0) {
      const headless = this.screens.getHeadless(terminalId)
      const usedRows = headless
        ? Math.min(rows, headless.buffer.active.cursorY + 1)
        : rows
      this.appendAlignment(
        terminalId,
        buildPseudoconsoleViewportHandoff(rows, usedRows),
      )
    }
    // Startup bytes (including any winpty readiness line) were discarded
    // before readiness; a repaint makes ConPTY restate its exact screen.
    backend.requestRepaint?.(tab.ptyId)
  }

  /** Feed raw backend output, whether or not it is shown. */
  observeOutput(terminalId: string, data: string): void {
    const shadow = this.shadows.get(terminalId)
    if (!shadow) return
    shadow.screen.write(data)
    this.scheduleRealign(terminalId)
  }

  resize(terminalId: string, cols: number, rows: number): void {
    this.shadows.get(terminalId)?.screen.resize(cols, rows)
  }

  /**
   * Debounced: once the output is quiet, compare the renderer cursor row with
   * ConPTY's and emit display-only bytes that put them back on the same row.
   */
  scheduleRealign(terminalId: string, attempt = 0): void {
    const shadow = this.shadows.get(terminalId)
    if (!shadow || this.aligningTerminalId === terminalId) {
      return
    }
    if (shadow.realignTimer) clearTimeout(shadow.realignTimer)
    const timer = setTimeout(() => {
      shadow.realignTimer = undefined
      void this.realignRows(terminalId, attempt)
    }, REALIGN_QUIET_MS)
    timer.unref?.()
    shadow.realignTimer = timer
  }

  retireRuntime(terminalId: string): void {
    const shadow = this.shadows.get(terminalId)
    if (!shadow) return
    if (shadow.realignTimer) clearTimeout(shadow.realignTimer)
    shadow.screen.dispose()
    this.shadows.delete(terminalId)
  }

  disposeTerminal(terminalId: string): void {
    this.retireRuntime(terminalId)
  }

  private async realignRows(terminalId: string, attempt: number): Promise<void> {
    const shadow = this.shadows.get(terminalId)?.screen
    const headless = this.screens.getHeadless(terminalId)
    if (!shadow || !headless) return
    const offsetBefore = this.screens.getCurrentOffset(terminalId)
    const drained = await Promise.all([
      new Promise<void>((resolve) => shadow.write('', resolve)),
      this.output.waitForDrain(terminalId, 500),
    ]).then(([, ok]) => ok)
    await new Promise<void>((resolve) => headless.write('', resolve))
    if (
      this.shadows.get(terminalId)?.screen !== shadow ||
      this.screens.getHeadless(terminalId) !== headless
    ) {
      return
    }
    if (!drained || this.screens.getCurrentOffset(terminalId) !== offsetBefore) {
      if (attempt + 1 < REALIGN_MAX_ATTEMPTS) {
        this.scheduleRealign(terminalId, attempt + 1)
      }
      return
    }
    const rendererBuffer = headless.buffer.active
    const shadowBuffer = shadow.buffer.active
    if (
      rendererBuffer.type !== 'normal' ||
      shadowBuffer.type !== 'normal' ||
      headless.rows !== shadow.rows ||
      headless.cols !== shadow.cols
    ) {
      return
    }
    const realignment = buildPseudoconsoleRowRealignment({
      rows: headless.rows,
      rendererCursorY: rendererBuffer.cursorY,
      pseudoconsoleCursorY: shadowBuffer.cursorY,
      pseudoconsoleCursorX: shadowBuffer.cursorX,
    })
    if (!realignment) return
    this.appendAlignment(terminalId, realignment)
  }

  private appendAlignment(terminalId: string, data: string): void {
    this.aligningTerminalId = terminalId
    try {
      this.output.appendSyntheticDisplayData(terminalId, data)
    } finally {
      this.aligningTerminalId = null
    }
  }
}
