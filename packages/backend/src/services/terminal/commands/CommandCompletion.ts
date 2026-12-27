import type { CommandTask, TerminalTab } from '../../../types'
import type { TerminalOutputPipeline } from '../output/TerminalOutputPipeline'
import type { TerminalScreenStore } from '../output/TerminalScreenStore'
import type { TerminalBackendRegistry } from '../runtime/TerminalBackendRegistry'
import type { TerminalRegistry } from '../runtime/TerminalRegistry'
import type { ShellSessionState } from '../shell/ShellSessionState'
import type { TerminalActivityTracker } from '../shell/TerminalActivityTracker'
import type { TerminalInputWriter } from '../shell/TerminalInputWriter'
import type { UnixDispatchEcho } from '../shell/UnixDispatchEcho'
import type { WindowsPromptTracker } from '../shell/WindowsPromptTracker'
import {
  finalizeCommandCapture,
  type CaptureOutcome,
} from './commandCaptureFinalization'
import type { CommandTaskStore } from './CommandTaskStore'
import type { SyntheticCommandDisplay } from './SyntheticCommandDisplay'

interface CommandCompletionDependencies {
  terminals: TerminalRegistry
  backends: TerminalBackendRegistry
  screens: TerminalScreenStore
  output: TerminalOutputPipeline
  shell: ShellSessionState
  unixEcho: UnixDispatchEcho
  windowsPrompts: WindowsPromptTracker
  input: TerminalInputWriter
  activities: TerminalActivityTracker
  commandTasks: CommandTaskStore
  syntheticDisplay: SyntheticCommandDisplay
}

interface CompletionOutcome extends Partial<CaptureOutcome> {
  exitCode?: number
  outcomeUnknown?: boolean
}

/** A running command whose tab is about to close. */
export interface ClosingCommand {
  /** The backend refused to stop: the command keeps running with its callback. */
  resume: () => void
  /** Record that the close ended the command. The tab must be gone already. */
  settle: () => void
  /** Tell the waiting caller. Runs once no state of the tab is left. */
  notify: () => void
}

/**
 * Every way a command can end. Each path finalizes the capture, ends the run
 * (which drops all of its state at once), reports the result once, settles the
 * Activity, and compacts the record, in an order that differs on purpose.
 */
export class CommandCompletion {
  constructor(private readonly deps: CommandCompletionDependencies) {}

  /** The shell reported the end of the active command. */
  finish(
    terminalId: string,
    exitCode?: number,
    outcomeUnknown = exitCode === undefined
  ): void {
    this.finalizeActiveCommand(terminalId, { exitCode, outcomeUnknown })
  }

  /** Finish once the screen has parsed the output that preceded the end marker. */
  finishAfterScreenFlush(
    terminalId: string,
    exitCode: number | undefined,
    writeSequence: number
  ): void {
    const { terminals, backends, screens, output, commandTasks } = this.deps
    // Canonical Unix output is already sealed by the protocol parser. Human
    // screen rendering is independent and must not delay or weaken the
    // command outcome.
    if (
      !backends.usesPowerShellCommandLifecycle(terminals.get(terminalId)) ||
      !screens.getHeadless(terminalId) ||
      writeSequence <= 0 ||
      output.getFlushedSequence(terminalId) >= writeSequence
    ) {
      this.finish(terminalId, exitCode)
      return
    }

    const run = commandTasks.getActiveRun(terminalId)
    if (!run) {
      return
    }
    run.pendingFinish = {
      runtimeGeneration: terminals.getRuntimeGeneration(terminalId),
      requiredWriteSeq: writeSequence,
      exitCode
    }
  }

  tryFinishAfterScreenFlush(terminalId: string): void {
    const { terminals, output, commandTasks } = this.deps
    const run = commandTasks.getActiveRun(terminalId)
    const pending = run?.pendingFinish
    if (!run || !pending) return
    if (
      terminals.getRuntimeGeneration(terminalId) !==
      pending.runtimeGeneration
    ) {
      run.pendingFinish = undefined
      return
    }
    if (
      output.getFlushedSequence(terminalId) < pending.requiredWriteSeq
    ) return
    run.pendingFinish = undefined
    this.finish(terminalId, pending.exitCode)
  }

  /** The shared line returned without this request's start. */
  finishUnconfirmedUnixDispatch(
    terminalId: string,
    task: CommandTask,
    endOffset: number
  ): void {
    // Do not report somebody else's output or exit code, or keep the task
    // running forever.
    this.deps.unixEcho.release(terminalId)
    const run = this.deps.commandTasks.getActiveRun(terminalId)
    if (run) run.unverifiedCapture = undefined
    task.activityEndOffset = endOffset
    task.terminalStatus = 'The shell returned without confirming this command started. Check the terminal before retrying.'
    this.finalizeActiveCommand(terminalId, { outcomeUnknown: true, captureUnknownReason: 'tracking_lost' })
  }

  failActiveCommandDueToTrackingLoss(terminalId: string): void {
    const { shell, commandTasks } = this.deps
    if (commandTasks.getActiveTask(terminalId)?.status !== 'running') {
      return
    }
    shell.setInputState(terminalId, 'unknown')
    this.finalizeActiveCommand(terminalId, {
      exitCode: -1,
      runtimeBoundary: true,
      captureUnknownReason: 'tracking_lost',
    })
  }

  /** The waiting caller was stopped and has interrupted the command. */
  markTaskAborted(terminalId: string, taskId: string): void {
    const { terminals, windowsPrompts, commandTasks } = this.deps
    const task = commandTasks.getLiveTask(terminalId, taskId)
    if (!task || task.status !== 'running') return
    this.finalizeCapture(terminalId, task, terminals.get(terminalId), {
      runtimeBoundary: false,
      captureUnknownReason: 'tracking_lost',
    })
    task.output = commandTasks.getCapture(task.id)?.getText() ?? ''
    task.status = 'aborted'
    task.endTime = Date.now()
    task.exitCode = -2
    task.endOffset = task.startOffset + (task.output?.length || 0)
    commandTasks.endActiveRun(terminalId)
    windowsPrompts.tryCompleteManualWatcher(terminalId)
    this.closeRecord(terminalId, task)
  }

  /** The command may or may not have reached the shell. */
  finalizeAmbiguousDispatch(
    terminalId: string,
    terminal: TerminalTab | undefined,
    task: CommandTask,
    terminalStatus: string
  ): void {
    const { unixEcho, commandTasks } = this.deps
    const run = commandTasks.getRun(terminalId, task.id)
    if (task.status === 'running' || task.status === 'timeout') {
      this.finalizeCapture(terminalId, task, terminal, {
        runtimeBoundary: true,
      })
      task.output = commandTasks.getCapture(task.id)?.getText() ?? task.output ?? ''
      task.status = 'aborted'
      task.endTime = Date.now()
      delete task.exitCode
      task.endOffset = task.startOffset + task.output.length
    }
    task.runtimeBoundary = true
    task.outcomeUnknown = true
    task.terminalStatus = terminalStatus

    if (run) commandTasks.endActiveRun(terminalId)
    const activeRun = commandTasks.getActiveRun(terminalId)
    if (activeRun) activeRun.pendingFinish = undefined
    unixEcho.releaseTask(terminalId, task.id)

    if (run?.onFinished && !task.suppressFinishCallback) {
      try {
        run.onFinished({
          stdoutDelta: task.output || '',
          history_command_match_id: task.id,
          executionState: 'outcome_unknown',
          ...(task.capture ? { capture: { ...task.capture } } : {}),
          terminalStatus,
          runtimeBoundary: true,
        })
      } catch (error) {
        console.warn(
          `[TerminalService] Command completion callback failed after ambiguous dispatch for ${terminalId}.`,
          error
        )
      }
    }
    this.closeRecord(terminalId, task)
  }

  /**
   * Mark active task as aborted if terminal exits unexpectedly. A nowait
   * caller relies on its completion callback to retire the background
   * record, so terminal exit must settle that callback exactly once with an
   * explicit runtime boundary instead of silently deleting it.
   */
  settleOnRuntimeExit(
    terminalId: string,
    terminal: TerminalTab,
    code: number,
    outputEndOffset: number
  ): void {
    const { commandTasks } = this.deps
    const run = commandTasks.getActiveRun(terminalId)
    if (!run) return
    const { task, onFinished } = run
    const endedByExit = task.status === 'running' || task.status === 'timeout'
    if (endedByExit) {
      this.finalizeCapture(terminalId, task, terminal, {
        runtimeBoundary: true,
      })
      task.output = commandTasks.getCapture(task.id)?.getText() ?? ''
      task.status = 'aborted'
      task.endTime = Date.now()
      task.exitCode = typeof code === 'number' ? code : -1
      task.runtimeBoundary = true
      task.terminalStatus = 'Terminal exited before command completion.'
      task.endOffset = task.startOffset + task.output.length
      task.activityEndOffset ??= outputEndOffset
    }
    commandTasks.endActiveRun(terminalId)
    if (endedByExit && onFinished && !task.suppressFinishCallback) {
      try {
        onFinished({
          stdoutDelta: task.output ?? '',
          exitCode: task.exitCode,
          history_command_match_id: task.id,
          executionState: 'outcome_unknown',
          ...(task.capture ? { capture: { ...task.capture } } : {}),
          terminalStatus: task.terminalStatus,
          runtimeBoundary: true
        })
      } catch (error) {
        // Runtime cleanup must continue even if a consumer callback fails.
        console.warn(
          `[TerminalService] Command completion callback failed during terminal exit for ${terminalId}.`,
          error
        )
      }
    }
    this.closeRecord(terminalId, task)
  }

  /**
   * Take the running command into the close of its tab. Its callback leaves the
   * run at once: stopping the backend can report an exit synchronously, and the
   * close must be the one that answers the caller.
   */
  beginClose(
    terminalId: string,
    terminal: TerminalTab
  ): ClosingCommand | undefined {
    const { activities, commandTasks } = this.deps
    const run = commandTasks.getActiveRun(terminalId)
    if (!run) return undefined
    const { task, onFinished } = run
    run.onFinished = undefined
    return {
      resume: () => {
        if (commandTasks.getActiveRun(terminalId) === run) {
          run.onFinished = onFinished
        }
      },
      settle: () => {
        if (task.status !== 'finished') {
          this.finalizeCapture(terminalId, task, terminal, {
            runtimeBoundary: true,
          })
          task.output = commandTasks.getCapture(task.id)?.getText() ?? ''
          task.status = 'aborted'
          task.endTime = Date.now()
          task.exitCode = -2
          task.runtimeBoundary = true
          task.terminalStatus = 'Terminal tab was closed before command completion.'
          task.endOffset =
            task.startOffset + (task.output?.length || 0)
        }
        activities.finishAgentCommand(terminalId, task)
        commandTasks.endActiveRun(terminalId)
      },
      notify: () => {
        if (!onFinished || task.suppressFinishCallback === true) return
        try {
          onFinished({
            stdoutDelta: task.output || '',
            exitCode: -2,
            history_command_match_id: task.id,
            executionState: 'outcome_unknown',
            ...(task.capture ? { capture: { ...task.capture } } : {}),
            ...(task.terminalStatus
              ? { terminalStatus: task.terminalStatus }
              : {}),
            runtimeBoundary: true
          })
        } catch (error) {
          console.warn(
            `[TerminalService] terminal close task callback failed for ${terminalId}:`,
            error
          )
        }
      },
    }
  }

  private finalizeActiveCommand(
    terminalId: string,
    outcome: CompletionOutcome
  ): void {
    const { terminals, screens, output, input, windowsPrompts, commandTasks, syntheticDisplay } =
      this.deps
    const run = commandTasks.getActiveRun(terminalId)
    if (!run) return
    const { task } = run
    if (task.status !== 'running' && task.status !== 'timeout') return
    const terminal = terminals.get(terminalId)
    this.finalizeCapture(terminalId, task, terminal, {
      runtimeBoundary: outcome.runtimeBoundary === true,
      captureUnknownReason: outcome.captureUnknownReason,
    })
    task.output = commandTasks.getCapture(task.id)?.getText() ?? ''
    const syntheticCompletionOutput = task.syntheticRawDisplayObserved
      ? task.syntheticSidecarDisplayOutput || ''
      : task.output
    const rawToSidecarSeparator =
      task.syntheticRawDisplayObserved &&
      syntheticCompletionOutput.length > 0 &&
      !task.syntheticRawDisplayEndsWithLineBreak
        ? '\r\n'
        : ''
    const completionDisplay =
      terminal && task.displayMode === 'synthetic-transcript'
        ? rawToSidecarSeparator +
          syntheticDisplay.buildCompletion(terminal, syntheticCompletionOutput)
        : undefined

    task.status = 'finished'
    task.endTime = Date.now()
    task.exitCode = outcome.exitCode
    task.runtimeBoundary = outcome.runtimeBoundary === true
    task.outcomeUnknown = outcome.outcomeUnknown === true
    if (task.outcomeUnknown && !task.terminalStatus) {
      task.terminalStatus =
        'The shell completed the command but did not provide a trustworthy exact exit code.'
    }
    task.endOffset = task.startOffset + task.output.length

    commandTasks.endActiveRun(terminalId)
    if (completionDisplay) {
      output.appendSyntheticDisplayData(terminalId, completionDisplay)
      task.activityEndOffset = screens.getCurrentOffset(terminalId)
    }

    // Hand buffered startup input back to the normal write path before
    // invoking completion callbacks, so callback work cannot overtake it.
    if (!task.runtimeBoundary) {
      input.replayDeferredWrites(terminalId, run.deferredWrites)
    }
    windowsPrompts.tryCompleteManualWatcher(terminalId)

    if (run.onFinished && !task.suppressFinishCallback) {
      const outcomeUnknown = task.runtimeBoundary || task.outcomeUnknown
      run.onFinished({
        stdoutDelta: task.output,
        ...(!task.outcomeUnknown && outcome.exitCode !== undefined
          ? { exitCode: outcome.exitCode }
          : {}),
        history_command_match_id: task.id,
        executionState: outcomeUnknown ? 'outcome_unknown' : 'finished',
        ...(task.capture ? { capture: { ...task.capture } } : {}),
        ...(task.terminalStatus ? { terminalStatus: task.terminalStatus } : {}),
        ...(task.runtimeBoundary ? { runtimeBoundary: true } : {})
      })
    }
    this.closeRecord(terminalId, task)
  }

  private finalizeCapture(
    terminalId: string,
    task: CommandTask,
    terminal: TerminalTab | undefined,
    outcome: CaptureOutcome
  ): void {
    const { backends, commandTasks, syntheticDisplay } = this.deps
    const capture = commandTasks.getCapture(task.id)
    if (!capture) {
      return
    }
    finalizeCommandCapture({
      task,
      capture,
      staged: commandTasks.getRun(terminalId, task.id),
      usesPowerShell: backends.usesPowerShellCommandLifecycle(terminal),
      prompt: syntheticDisplay.getPromptContext(terminalId),
      outcome,
    })
    commandTasks.syncCaptureMetadata(task)
  }

  private closeRecord(terminalId: string, task: CommandTask): void {
    this.deps.activities.finishAgentCommand(terminalId, task)
    this.deps.commandTasks.compact(task)
    this.deps.commandTasks.enforceRetention()
  }
}
