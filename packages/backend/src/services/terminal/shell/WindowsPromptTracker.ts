import type {
  TerminalBackend,
  TerminalCommandTrackingToken,
  TerminalTab,
} from '../../../types'
import type { CommandStartGate } from '../commands/CommandStartGate'
import type { CommandTaskStore } from '../commands/CommandTaskStore'
import type { CommandTimings } from '../commands/commandTimings'
import { waitForTerminalDelay } from '../runtime/terminalAbort'
import type { TerminalBackendRegistry } from '../runtime/TerminalBackendRegistry'
import type { TerminalRegistry } from '../runtime/TerminalRegistry'
import type { TerminalStateOwner } from '../runtime/terminalStateOwner'
import type { ShellSessionState } from './ShellSessionState'
import type { TerminalInputState } from './TerminalInputState'

interface ManualPromptWatcher {
  ptyId: string
  runtimeGeneration: number | undefined
  expectedInputRevision: number
  expectedPromptSequence: number
  inputIdleSequence?: number
  ownedInputReservation: symbol
}

interface WindowsPromptRuntime {
  /** The last prompt that was authenticated for this runtime. */
  baseline?: TerminalCommandTrackingToken
  /**
   * Highest prompt sequence that any agent command or human input may
   * produce. Ambiguous failures retain this floor so delayed older prompts can
   * never complete newer input.
   */
  sequenceFloor?: number
  manualWatcher?: ManualPromptWatcher
  /** Settles when the last queued input revision has reached the backend. */
  inputRevisionCommitTail?: Promise<void>
}

interface WindowsPromptTrackerDependencies {
  terminals: TerminalRegistry
  backends: TerminalBackendRegistry
  shell: ShellSessionState
  inputState: TerminalInputState
  commandTasks: CommandTaskStore
  commandStarts: CommandStartGate
  timings: CommandTimings
}

/**
 * Matches PowerShell prompts to the input that produced them. PowerShell has no
 * preexec hook, so the shell counts as idle again only once a prompt with a
 * sequence that this module reserved has been seen.
 */
export class WindowsPromptTracker implements TerminalStateOwner {
  private readonly runtimes = new Map<string, WindowsPromptRuntime>()

  constructor(private readonly deps: WindowsPromptTrackerDependencies) {}

  canObserveManualPrompt(terminalId: string, terminal: TerminalTab): boolean {
    const { backends, commandTasks } = this.deps
    if (!backends.usesPowerShellCommandLifecycle(terminal)) {
      return false
    }
    const activeTask = commandTasks.getActiveTask(terminalId)
    return (
      !activeTask ||
      (backends.usesPowerShellSidecar(terminal) &&
        activeTask.observedShellPromptSequence !== undefined)
    )
  }

  hasManualWatcher(terminalId: string): boolean {
    return this.runtimes.get(terminalId)?.manualWatcher !== undefined
  }

  /** PSReadLine reported an empty prompt with all input up to a revision read. */
  noteInputIdle(
    terminalId: string,
    sequence: number,
    inputRevision: number
  ): void {
    if (
      !Number.isSafeInteger(sequence) ||
      sequence < 1 ||
      !Number.isSafeInteger(inputRevision) ||
      inputRevision < 1
    ) {
      return
    }
    const terminal = this.deps.terminals.get(terminalId)
    if (terminal) {
      this.observePrompt(terminalId, terminal, sequence)
    }
    const watcher = this.runtimes.get(terminalId)?.manualWatcher
    if (watcher?.expectedInputRevision === inputRevision) {
      watcher.inputIdleSequence = Math.max(
        watcher.inputIdleSequence || 0,
        sequence
      )
      this.tryCompleteManualWatcher(terminalId)
    }
  }

  /** Advance the baseline to a prompt seen in-band. Returns false if it is older. */
  observePrompt(
    terminalId: string,
    terminal: TerminalTab,
    sequence: number
  ): boolean {
    const baseline = this.getBaselineWithoutIo(terminalId, terminal)
    if (!baseline || sequence < baseline.baselineSequence) return false
    this.rememberBaseline(terminalId, baseline, sequence)
    return true
  }

  rememberBaseline(
    terminalId: string,
    token: TerminalCommandTrackingToken,
    sequence: number
  ): TerminalCommandTrackingToken {
    const baseline: TerminalCommandTrackingToken = {
      mode: token.mode,
      ...(token.trackingScopeId
        ? { trackingScopeId: token.trackingScopeId }
        : {}),
      baselineSequence: sequence,
    }
    const runtime = this.getOrCreate(terminalId)
    runtime.baseline = baseline
    runtime.sequenceFloor = Math.max(sequence, runtime.sequenceFloor || 0)
    return { ...baseline }
  }

  /** Claim the prompt that a command about to run will end with. */
  reserveSequence(
    terminalId: string,
    token: TerminalCommandTrackingToken
  ): void {
    const runtime = this.getOrCreate(terminalId)
    runtime.sequenceFloor =
      Math.max(token.baselineSequence, runtime.sequenceFloor || 0) + 1
  }

  getBaselineWithoutIo(
    terminalId: string,
    terminal: TerminalTab
  ): TerminalCommandTrackingToken | undefined {
    const cached = this.runtimes.get(terminalId)?.baseline
    if (cached) {
      return this.rememberBaseline(
        terminalId,
        cached,
        cached.baselineSequence
      )
    }

    const initial = this.deps.backends.get(
      terminal.type
    ).getInitialCommandTrackingToken?.(terminal.ptyId)
    if (
      !initial ||
      !Number.isSafeInteger(initial.baselineSequence) ||
      initial.baselineSequence < 1 ||
      this.deps.terminals.get(terminalId) !== terminal
    ) {
      return undefined
    }
    return this.rememberBaseline(
      terminalId,
      initial,
      initial.baselineSequence
    )
  }

  /**
   * Preparation bounds the append-only prompt journal by truncating it.
   * If a prepared command is cancelled before dispatch, the next live
   * read is legitimately empty. Keep the monotonic baseline already
   * authenticated for this runtime instead of falling back to sequence 0.
   */
  applyKnownBaseline(
    terminalId: string,
    token: TerminalCommandTrackingToken
  ): TerminalCommandTrackingToken {
    const runtime = this.runtimes.get(terminalId)
    const cached = runtime?.baseline
    const trackingScopeMatches =
      cached?.mode === token.mode &&
      (!cached.trackingScopeId ||
        !token.trackingScopeId ||
        cached.trackingScopeId === token.trackingScopeId)
    if (!cached || !trackingScopeMatches) {
      return token
    }
    return {
      ...token,
      baselineSequence: Math.max(
        token.baselineSequence,
        cached.baselineSequence,
        runtime?.sequenceFloor || 0
      ),
    }
  }

  /** Mark a PowerShell runtime idle once its first prompt is authenticated. */
  confirmIdleFromBaseline(terminalId: string): void {
    const { terminals, backends, shell, inputState } = this.deps
    const terminal = terminals.get(terminalId)
    if (
      !terminal ||
      !backends.usesPowerShellCommandLifecycle(terminal) ||
      terminal.runtimeState !== 'ready'
    ) {
      return
    }
    const trackedState = shell.getInputState(terminalId)
    if (!this.getBaselineWithoutIo(terminalId, terminal)) {
      if (
        backends.usesPowerShellSidecar(terminal) &&
        trackedState === undefined
      ) {
        shell.setInputState(terminalId, 'unknown')
      }
      return
    }

    if (
      !inputState.hasPendingSequence(terminalId) &&
      !this.isCommandActiveOrStarting(terminalId) &&
      (trackedState === undefined || trackedState === 'idle')
    ) {
      shell.setInputState(terminalId, 'idle')
    }
  }

  /** Track one human submission; returns the prompt sequence that will end it. */
  startManualWatcher(
    terminal: TerminalTab,
    token: TerminalCommandTrackingToken,
    expectedInputRevision: number,
    ownedInputReservation: symbol
  ): number {
    const runtime = this.getOrCreate(terminal.id)
    const previous = runtime.manualWatcher
    const previousIsUnsettled =
      previous !== undefined &&
      previous.expectedPromptSequence > token.baselineSequence
    const sequenceFloor = runtime.sequenceFloor || 0
    // Raw Enter is ambiguous: it can submit a top-level command, complete a
    // multiline block, or feed a foreground program. Reserve one later prompt
    // for the whole unsettled interaction. The authenticated PSReadLine-idle
    // boundary, rather than the number of Enter bytes, proves when all queued
    // input has drained at an empty prompt. Input sent to an active agent task
    // remains owned by that task's exact completion marker instead.
    const expectedPromptSequence = previousIsUnsettled
      ? Math.max(previous.expectedPromptSequence, sequenceFloor)
      : Math.max(token.baselineSequence, sequenceFloor) + 1
    runtime.sequenceFloor = expectedPromptSequence
    runtime.manualWatcher = {
      ptyId: terminal.ptyId,
      runtimeGeneration: this.deps.terminals.getRuntimeGeneration(terminal.id),
      expectedInputRevision,
      expectedPromptSequence,
      ownedInputReservation,
    }
    return expectedPromptSequence
  }

  /** Tell the prompt hook which submission it has to report as drained. */
  commitInputRevision(
    terminal: TerminalTab,
    backend: TerminalBackend,
    revision: number,
    minimumPromptSequence: number
  ): void {
    const commit = backend.commitPowerShellInputRevision
    if (!commit || !Number.isSafeInteger(revision) || revision < 1) {
      return
    }
    const { terminals, shell, timings } = this.deps
    const terminalId = terminal.id
    const runtimeGeneration = terminals.getRuntimeGeneration(terminalId)
    const isCurrentRuntime = (): boolean =>
      terminals.isCurrentReadyRuntime(
        terminalId,
        terminal.ptyId,
        runtimeGeneration
      )
    const commitCurrentRevision = async (): Promise<void> => {
      let lastError: unknown
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        if (!isCurrentRuntime()) {
          return
        }
        try {
          await commit.call(
            backend,
            terminal.ptyId,
            revision,
            minimumPromptSequence
          )
          return
        } catch (error) {
          lastError = error
          if (attempt < 3) {
            await waitForTerminalDelay(
              Math.min(250, Math.max(10, timings.trackingPollIntervalMs))
            )
          }
        }
      }
      throw lastError instanceof Error
        ? lastError
        : new Error(String(lastError))
    }
    const runtime = this.getOrCreate(terminalId)
    const previousTail = runtime.inputRevisionCommitTail
    const pending = previousTail
      ? previousTail.then(commitCurrentRevision, commitCurrentRevision)
      : commitCurrentRevision()
    const settled = pending.catch((error) => {
      if (isCurrentRuntime()) {
        const watcher = this.runtimes.get(terminalId)?.manualWatcher
        if (
          watcher?.expectedInputRevision === revision &&
          watcher.expectedPromptSequence === minimumPromptSequence
        ) {
          // Keep the watcher so a later human recovery submission can replace
          // it, but make the loss explicit instead of leaving a silent busy
          // state that looks like a running command.
          shell.setInputState(terminalId, 'unknown')
        }
        console.warn(
          `[TerminalService] Failed to commit PowerShell input revision for ${terminalId}.`,
          error
        )
      }
    })
    runtime.inputRevisionCommitTail = settled
    void settled.finally(() => {
      if (runtime.inputRevisionCommitTail === settled) {
        runtime.inputRevisionCommitTail = undefined
      }
    })
  }

  /** Settle a human submission once its prompt is back and nothing else runs. */
  tryCompleteManualWatcher(terminalId: string): void {
    const { terminals, shell, inputState } = this.deps
    const runtime = this.runtimes.get(terminalId)
    const watcher = runtime?.manualWatcher
    if (
      !runtime ||
      !watcher ||
      !terminals.isCurrentReadyRuntime(
        terminalId,
        watcher.ptyId,
        watcher.runtimeGeneration
      ) ||
      (watcher.inputIdleSequence || 0) < watcher.expectedPromptSequence
    ) {
      return
    }

    if (
      inputState.hasReservation(terminalId, watcher.ownedInputReservation) ||
      this.isCommandActiveOrStarting(terminalId)
    ) {
      return
    }

    if (
      inputState.getSubmissionRevision(terminalId) ===
        watcher.expectedInputRevision &&
      !inputState.hasPendingSequence(terminalId)
    ) {
      shell.setInputState(terminalId, 'idle')
    }
    runtime.manualWatcher = undefined
  }

  retireRuntime(terminalId: string): void {
    this.runtimes.delete(terminalId)
  }

  disposeTerminal(terminalId: string): void {
    this.runtimes.delete(terminalId)
  }

  private isCommandActiveOrStarting(terminalId: string): boolean {
    return (
      this.deps.commandTasks.hasActiveRun(terminalId) ||
      this.deps.commandStarts.has(terminalId)
    )
  }

  private getOrCreate(terminalId: string): WindowsPromptRuntime {
    let runtime = this.runtimes.get(terminalId)
    if (!runtime) {
      runtime = {}
      this.runtimes.set(terminalId, runtime)
    }
    return runtime
  }
}
