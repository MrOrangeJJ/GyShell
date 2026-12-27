import type { CommandTaskStore } from '../commands/CommandTaskStore'
import type { TerminalScreenStore } from '../output/TerminalScreenStore'
import type { TerminalRegistry } from '../runtime/TerminalRegistry'
import type { ShellSessionState } from './ShellSessionState'
import type { TerminalInputState } from './TerminalInputState'

/** Within that time a line typed ahead has started, and its marker has arrived from a remote host as well. */
const LINE_START_MAX_MS = 500

interface PromptReturnWatchDependencies {
  terminals: TerminalRegistry
  screens: TerminalScreenStore
  shell: ShellSessionState
  inputState: TerminalInputState
  commandTasks: CommandTaskStore
}

/**
 * Whether a shell waits at its prompt, or is about to start a line that was typed ahead: no marker tells the two apart,
 * only what happens next. A line typed ahead starts as soon as the prompt is drawn. When nothing has started a moment
 * later, the shell waits.
 */
export class PromptReturnWatch {
  constructor(private readonly deps: PromptReturnWatchDependencies) {}

  /** The shell is at its prompt, as far as is known. The tab is busy until that is sure. */
  becomeIdleUnlessLineStarts(terminalId: string): void {
    this.watch(terminalId)
  }

  /**
   * After Enter. Bash reports nothing when it refuses a line, as `echo !nosuch`, or only expands it, with histverify: it
   * draws its prompt again, with the line behind it in the second case.
   */
  becomeIdleIfPromptIsRedrawn(terminalId: string): void {
    this.watch(terminalId, Date.now())
  }

  private watch(terminalId: string, redrawnAfter?: number): void {
    const { terminals, screens, shell, inputState, commandTasks } = this.deps
    const generation = terminals.getRuntimeGeneration(terminalId)
    const revision = inputState.getSubmissionRevision(terminalId)
    const sequence = shell.getLastSequence(terminalId)
    const check = (): void => {
      if (
        terminals.getRuntimeGeneration(terminalId) !== generation ||
        shell.getInputState(terminalId) !== 'busy' ||
        shell.getActiveBoundary(terminalId) ||
        shell.getLastSequence(terminalId) !== sequence ||
        // A later submission has a prompt or a command of its own to follow.
        inputState.getSubmissionRevision(terminalId) !== revision ||
        commandTasks.hasActiveRun(terminalId)
      ) {
        return
      }
      const prompt = screens.readPromptText(terminalId)
      if (prompt.state === 'drawing') {
        waitAndCheck()
        return
      }
      if (redrawnAfter !== undefined) {
        if (prompt.state !== 'known' || prompt.since < redrawnAfter) return
        inputState.noteInputWhileBusy(terminalId)
      }
      inputState.clearPendingLines(terminalId)
      this.forgetUsedInput(terminalId)
      shell.setInputState(terminalId, 'idle')
    }
    const waitAndCheck = (): void => {
      setTimeout(check, LINE_START_MAX_MS).unref()
    }
    shell.setInputState(terminalId, 'busy')
    waitAndCheck()
  }

  /** The shell is at its prompt after a command that got input: some of that may still appear there. */
  settleTypedAhead(terminalId: string): void {
    const { terminals, shell } = this.deps
    const generation = terminals.getRuntimeGeneration(terminalId)
    const sequence = shell.getLastSequence(terminalId)
    setTimeout(() => {
      if (
        terminals.getRuntimeGeneration(terminalId) === generation &&
        shell.getLastSequence(terminalId) === sequence &&
        !shell.getActiveBoundary(terminalId)
      ) {
        this.forgetUsedInput(terminalId)
      }
    }, LINE_START_MAX_MS).unref()
  }

  /** What does not stand at the prompt now was for the program. What appears there later is output. */
  private forgetUsedInput(terminalId: string): void {
    const { screens, inputState } = this.deps
    const prompt = screens.readPromptText(terminalId)
    if (prompt.state === 'known' && !prompt.left && !prompt.startsWithText) inputState.clearTypedAhead(terminalId)
  }
}
