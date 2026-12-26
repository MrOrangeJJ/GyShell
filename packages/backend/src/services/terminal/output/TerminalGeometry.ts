import type { TerminalConfig, TerminalTab } from '../../../types'
import type { CommandStartGate } from '../commands/CommandStartGate'
import type { CommandTaskStore } from '../commands/CommandTaskStore'
import { buildPromptContinuationClear } from '../promptLineReflow'
import type { TerminalBackendRegistry } from '../runtime/TerminalBackendRegistry'
import { normalizeTerminalResizeTarget } from '../runtime/terminalConfigNormalization'
import type { TerminalRegistry } from '../runtime/TerminalRegistry'
import type { ShellSessionState } from '../shell/ShellSessionState'
import type { PseudoconsoleAligner } from './PseudoconsoleAligner'
import type { TerminalOutputPipeline } from './TerminalOutputPipeline'
import type { TerminalScreenStore } from './TerminalScreenStore'

interface TerminalGeometryDependencies {
  terminals: TerminalRegistry
  backends: TerminalBackendRegistry
  screens: TerminalScreenStore
  output: TerminalOutputPipeline
  pseudoconsole: PseudoconsoleAligner
  shell: ShellSessionState
  commandStarts: CommandStartGate
  commandTasks: CommandTaskStore
}

/** Applies a new size to every replica of a terminal, in the order that keeps them equal. */
export class TerminalGeometry {
  constructor(private readonly deps: TerminalGeometryDependencies) {}

  resize(terminalId: string, cols: number, rows: number): void {
    const { terminals, backends, screens, pseudoconsole } = this.deps
    const size = normalizeTerminalResizeTarget(cols, rows)
    if (!size) return

    const terminal = terminals.get(terminalId)
    if (!terminal) {
      terminals.deferResize(terminalId, size)
      return
    }

    const previousCols = terminal.cols
    terminal.cols = size.cols
    terminal.rows = size.rows
    terminals.setConfig(terminalId, {
      ...terminals.getConfig(terminalId),
      cols: size.cols,
      rows: size.rows
    } as TerminalConfig)
    // Mirror first: the prompt-line clear is computed on the new geometry
    // and must reach every replica before the shell's SIGWINCH redraw.
    screens.resize(terminalId, size.cols, size.rows)
    if (size.cols > previousCols) {
      this.clearPromptContinuationRows(terminal)
    }
    backends.get(terminal.type).resize(terminal.ptyId, size.cols, size.rows)

    pseudoconsole.resize(terminalId, size.cols, size.rows)
  }

  /**
   * Widening while a wrapped command is being typed: blank the line's old
   * continuation rows so the shell's redraw does not leave a stale tail
   * (see promptLineReflow.ts). Only when shell integration has seen a prompt
   * and no command has started since (typing at the prompt is fine), and the
   * mirror is caught up; never while a program owns the screen, and never on
   * ConPTY, which repaints its own viewport.
   */
  private clearPromptContinuationRows(tab: TerminalTab): void {
    const { backends, screens, output, shell, commandStarts, commandTasks } =
      this.deps
    const terminalId = tab.id
    const headless = screens.getHeadless(terminalId)
    if (
      !headless ||
      tab.runtimeState !== 'ready' ||
      backends.usesPseudoconsoleViewport(tab) ||
      shell.getLastSequence(terminalId) === undefined ||
      shell.getActiveBoundary(terminalId) ||
      commandStarts.has(terminalId) ||
      commandTasks.hasActiveRun(terminalId) ||
      !output.isScreenCaughtUp(terminalId)
    ) {
      return
    }
    const sequence = buildPromptContinuationClear(
      headless.buffer.active,
      headless.rows
    )
    if (sequence) output.appendSyntheticDisplayData(terminalId, sequence)
  }
}
