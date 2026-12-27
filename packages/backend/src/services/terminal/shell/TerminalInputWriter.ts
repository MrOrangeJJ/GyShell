import type {
  TerminalBackend,
  TerminalCommandTrackingToken,
  TerminalTab,
} from '../../../types'
import type { CommandStartGate, CommandStartReservation } from '../commands/CommandStartGate'
import type { CommandTaskStore } from '../commands/CommandTaskStore'
import type { PromptFileIoQueue } from '../commands/PromptFileIoQueue'
import {
  throwIfTerminalOperationAborted,
  waitForPromiseOrAbort,
  waitForTerminalDelay,
} from '../runtime/terminalAbort'
import type { TerminalBackendRegistry } from '../runtime/TerminalBackendRegistry'
import type { TerminalScreenStore } from '../output/TerminalScreenStore'
import { isTerminalWritable, type TerminalRegistry } from '../runtime/TerminalRegistry'
import {
  TerminalRuntimeChangedError,
  type TerminalRuntimeGuard,
} from '../runtime/terminalRuntimeTypes'
import type { PromptReturnWatch } from './PromptReturnWatch'
import type { ShellSessionState } from './ShellSessionState'
import type { TerminalActivityTracker } from './TerminalActivityTracker'
import type { TerminalInputState } from './TerminalInputState'
import type { WindowsPromptTracker } from './WindowsPromptTracker'

export interface TerminalInputSequenceOptions {
  intervalMs?: number
  signal?: AbortSignal
  inputOwner?: 'active-task'
  runtimeGuard?: TerminalRuntimeGuard
}

/** The runtime that accepted a sequence, and whether it received any of it. */
interface InputSequenceRuntime {
  readonly terminal: TerminalTab
  readonly ptyId: string
  readonly runtimeGeneration: number | undefined
  readonly runtimeGuard: TerminalRuntimeGuard | undefined
  inputWasDispatched: boolean
}

interface TerminalInputWriterDependencies {
  screens: TerminalScreenStore
  terminals: TerminalRegistry
  backends: TerminalBackendRegistry
  shell: ShellSessionState
  inputState: TerminalInputState
  promptReturn: PromptReturnWatch
  activities: TerminalActivityTracker
  windowsPrompts: WindowsPromptTracker
  commandTasks: CommandTaskStore
  commandStarts: CommandStartGate
  promptFileIo: PromptFileIoQueue
}

/**
 * Sends user and agent input to the shell in order, behind a command that is
 * still starting and behind prompt-file access, and never to a replacement of
 * the runtime that accepted it.
 */
export class TerminalInputWriter {
  constructor(private readonly deps: TerminalInputWriterDependencies) {}

  write(terminalId: string, data: string): void {
    const startingCommand = this.getStdinStartupReservation(terminalId)
    if (startingCommand) {
      startingCommand.deferredWrites.push(data)
      return
    }
    const { terminals, backends, inputState, windowsPrompts } = this.deps
    const terminal = terminals.get(terminalId)
    if (!terminal || !isTerminalWritable(terminal)) return
    const requiresOrderedWindowsPromptTracking =
      windowsPrompts.canObserveManualPrompt(terminalId, terminal) &&
      backends.get(terminal.type).getCommandProtocolAvailability?.(
        terminal.ptyId
      ) === true &&
      (/[\r\n\x03]/.test(data) ||
        inputState.hasPendingSequence(terminalId))
    if (requiresOrderedWindowsPromptTracking) {
      void this.writeInputSequence(terminalId, [data]).catch((error) => {
        console.warn(
          `[TerminalService] Failed to write tracked Windows input for ${terminalId}.`,
          error
        )
      })
      return
    }
    const queuedWrite = this.queueWriteAfterPromptFileIo(
      terminalId,
      terminal,
      data
    )
    if (queuedWrite) {
      void queuedWrite.catch((error) => {
        console.warn(
          `[TerminalService] Failed to write input after prompt-file io settled for ${terminalId}.`,
          error
        )
      })
      return
    }
    const backend = backends.get(terminal.type)
    this.deliver(terminalId, backend, terminal.ptyId, data)
  }

  /** Send input that was held back while a command was starting or running. */
  replayDeferredWrites(
    terminalId: string,
    deferred: readonly string[]
  ): void {
    const terminal = this.deps.terminals.get(terminalId)
    if (!terminal || !isTerminalWritable(terminal)) {
      return
    }
    for (const data of deferred) {
      try {
        this.write(terminalId, data)
      } catch (error) {
        console.warn(
          `[TerminalService] Failed to replay input deferred during command startup for ${terminalId}.`,
          error
        )
      }
    }
  }

  async writeInputSequence(
    terminalId: string,
    sequence: readonly string[],
    options?: TerminalInputSequenceOptions
  ): Promise<void> {
    if (sequence.length === 0) {
      throwIfTerminalOperationAborted(options?.signal)
      return
    }

    // Bind queued input to the runtime that accepted it. A predecessor may
    // outlive an exit/reconnect, and stale input must never spill into the
    // replacement shell when that predecessor releases the queue.
    const { terminals, backends, inputState, windowsPrompts, commandTasks, commandStarts } =
      this.deps
    const signal = options?.signal
    const inputOwner = options?.inputOwner
    const runtimeGuard = options?.runtimeGuard
    const terminal = runtimeGuard
      ? terminals.getOrThrow(terminalId, runtimeGuard)
      : terminals.get(terminalId)
    if (!terminal || !isTerminalWritable(terminal)) {
      throw new Error(`Terminal ${terminalId} is not available for input.`)
    }
    const runtime: InputSequenceRuntime = {
      terminal,
      ptyId: terminal.ptyId,
      runtimeGeneration: terminals.getRuntimeGeneration(terminalId),
      runtimeGuard,
      inputWasDispatched: false,
    }
    const inputReservation = Symbol(terminalId)
    const releaseReservation = inputState.reserveSequence(
      terminalId,
      inputReservation
    )
    const startupReservation = this.getStdinStartupReservation(terminalId)
    const { predecessor, releaseTurn } = inputState.enqueueSequence(terminalId)

    try {
      await waitForPromiseOrAbort(predecessor, signal)
      if (startupReservation) {
        await waitForPromiseOrAbort(startupReservation.waitForRelease, signal)
        const startedTaskId = startupReservation.startedTaskId
        if (startedTaskId) {
          while (commandTasks.getActiveTaskId(terminalId) === startedTaskId) {
            throwIfTerminalOperationAborted(signal)
            this.assertSequenceRuntime(
              runtime,
              'terminal input deferred behind command startup'
            )
            await waitForTerminalDelay(10, signal)
          }
          const startedTask = commandTasks.getLiveTask(terminalId, startedTaskId)
          if (
            !startedTask ||
            startedTask.status !== 'finished' ||
            startedTask.runtimeBoundary === true
          ) {
            throw new Error(
              `Input deferred behind command ${startedTaskId} was not sent because its terminal outcome is unknown.`
            )
          }
        }
      }

      this.assertSequenceRuntime(runtime, 'terminal input sequence start')
      // Human input is the in-band event that can produce the next prompt.
      // Never wait for out-of-band baseline I/O before delivering it.
      const manualTrackingToken =
        windowsPrompts.canObserveManualPrompt(terminalId, terminal)
          ? windowsPrompts.getBaselineWithoutIo(terminalId, terminal)
          : undefined
      throwIfTerminalOperationAborted(signal)
      const requestedIntervalMs = options?.intervalMs ?? 0
      const intervalMs =
        Number.isFinite(requestedIntervalMs) && requestedIntervalMs > 0
          ? Math.floor(requestedIntervalMs)
          : 0

      for (let index = 0; index < sequence.length; index += 1) {
        let submitted = false
        while (true) {
          throwIfTerminalOperationAborted(signal)
          this.assertSequenceRuntime(runtime, 'terminal input sequence write')
          if (terminals.get(terminalId) !== terminal) {
            throw new Error(
              `Terminal ${terminalId} is no longer writable.`
            )
          }
          const startingCommand = commandStarts.get(terminalId)
          if (startingCommand) {
            await waitForPromiseOrAbort(startingCommand.waitForRelease, signal)
            continue
          }
          let inputDispatchStarted = false
          const markInputDispatchStarted = (): void => {
            inputDispatchStarted = true
          }
          const markInputDispatched = (wasSubmitted: boolean): void => {
            submitted = wasSubmitted
            runtime.inputWasDispatched = true
          }
          try {
            const queuedWrite = this.queueWriteAfterPromptFileIo(
              terminalId,
              terminal,
              sequence[index],
              {
                signal,
                rejectOnRuntimeChange: true,
                inputOwner,
                onDispatchStarted: markInputDispatchStarted,
                onDispatchCompleted: markInputDispatched,
              }
            )
            if (queuedWrite) {
              await queuedWrite
            } else {
              const backend = backends.get(terminal.type)
              markInputDispatchStarted()
              const wasSubmitted = this.deliver(
                terminalId, backend, runtime.ptyId, sequence[index], { inputOwner }
              )
              markInputDispatched(wasSubmitted)
            }
          } catch (error) {
            const inputDispatchMayHaveReachedBackend =
              runtime.inputWasDispatched || inputDispatchStarted
            if (
              inputDispatchMayHaveReachedBackend &&
              !this.isSequenceRuntimeCurrent(runtime)
            ) {
              throw new TerminalRuntimeChangedError(
                terminalId,
                true,
                'terminal input sequence write',
                { operationWasDispatched: true }
              )
            }
            throw error
          }
          this.assertSequenceRuntime(runtime, 'terminal input sequence write')
          break
        }
        if (submitted && manualTrackingToken) {
          this.observeManualSubmission(
            runtime,
            manualTrackingToken,
            inputReservation,
            inputOwner
          )
        }
        if (index < sequence.length - 1 && intervalMs > 0) {
          await waitForTerminalDelay(intervalMs, signal)
        }
      }
    } finally {
      releaseReservation()
      windowsPrompts.tryCompleteManualWatcher(terminalId)
      releaseTurn()
    }
  }

  /** Send Ctrl+C, but only to the active runtime frozen by the lease. */
  interrupt(terminalId: string, runtimeGuard?: TerminalRuntimeGuard): void {
    const { terminals, backends } = this.deps
    if (!runtimeGuard && !terminals.has(terminalId)) return
    const effectiveGuard =
      runtimeGuard ?? terminals.createRuntimeGuard(terminalId)
    const terminal = terminals.getOrThrow(terminalId, effectiveGuard)
    if (
      terminal.runtimeState !== 'ready' ||
      !terminals.isRuntimeActive(
        terminalId,
        effectiveGuard.expectedRuntimeGeneration
      )
    ) {
      return
    }

    const backend = backends.get(terminal.type)
    terminals.assertRuntimeGuard(effectiveGuard, 'terminal interrupt')
    const assertDispatchedToLease = (): void => {
      terminals.assertRuntimeGuard(effectiveGuard, 'terminal interrupt', {
        outcomeUnknown: true,
        operationWasDispatched: true,
      })
    }
    try {
      backend.write(effectiveGuard.expectedPtyId, '\x03')
      assertDispatchedToLease()
    } catch (error) {
      assertDispatchedToLease()
      throw error
    }
  }

  private getStdinStartupReservation(
    terminalId: string
  ): CommandStartReservation | undefined {
    const reservation = this.deps.commandStarts.get(terminalId)
    if (!reservation) return undefined
    const task = this.deps.commandTasks.getActiveTask(terminalId)
    // A request-bound preexec can arrive before the request-file read returns.
    // Keep the startup and file-I/O waits, but do not defer fresh stdin until
    // this running reader exits.
    return task?.displayMode === 'synthetic-transcript' && task.captureBoundaryState === 'capturing'
      ? undefined : reservation
  }

  private isSequenceRuntimeCurrent(runtime: InputSequenceRuntime): boolean {
    return this.deps.terminals.isCurrentReadyRuntime(
      runtime.terminal.id,
      runtime.ptyId,
      runtime.runtimeGeneration
    )
  }

  private assertSequenceRuntime(
    runtime: InputSequenceRuntime,
    operation: string
  ): void {
    const { runtimeGuard, inputWasDispatched } = runtime
    if (runtimeGuard) {
      this.deps.terminals.assertRuntimeGuard(runtimeGuard, operation, {
        outcomeUnknown: inputWasDispatched,
        operationWasDispatched: inputWasDispatched
      })
    }
    if (!this.isSequenceRuntimeCurrent(runtime)) {
      throw new TerminalRuntimeChangedError(
        runtime.terminal.id,
        inputWasDispatched,
        operation,
        { operationWasDispatched: inputWasDispatched }
      )
    }
  }

  /** Expect the prompt that ends a submission made at a PowerShell prompt. */
  private observeManualSubmission(
    runtime: InputSequenceRuntime,
    trackingToken: TerminalCommandTrackingToken,
    inputReservation: symbol,
    inputOwner: 'active-task' | undefined
  ): void {
    if (!this.isSequenceRuntimeCurrent(runtime)) return
    const { backends, inputState, activities, windowsPrompts } = this.deps
    const { terminal } = runtime
    const expectedInputRevision = inputState.getSubmissionRevision(terminal.id)
    const backend = backends.get(terminal.type)
    if (!backend.commitPowerShellInputRevision) {
      return
    }
    const minimumPromptSequence = windowsPrompts.startManualWatcher(
      terminal,
      trackingToken,
      expectedInputRevision,
      inputReservation
    )
    if (inputOwner !== 'active-task') {
      activities.startManualCommand(terminal.id, {
        sequence: minimumPromptSequence
      })
    }
    windowsPrompts.commitInputRevision(
      terminal,
      backend,
      expectedInputRevision,
      minimumPromptSequence
    )
  }

  /** Returns undefined when nothing holds the prompt files, so the caller may write now. */
  private queueWriteAfterPromptFileIo(
    terminalId: string,
    terminal: TerminalTab,
    data: string,
    options?: {
      signal?: AbortSignal
      rejectOnRuntimeChange?: boolean
      inputOwner?: 'active-task'
      onDispatchStarted?: () => void
      onDispatchCompleted?: (submitted: boolean) => void
    }
  ): Promise<void> | undefined {
    const { terminals, backends, promptFileIo } = this.deps
    const runtimePtyId = terminal.ptyId
    const runtimeGeneration = terminals.getRuntimeGeneration(terminalId)
    if (!promptFileIo.isBusy(terminalId, runtimeGeneration)) {
      return undefined
    }

    const lease = promptFileIo.reserve(terminalId, runtimeGeneration)
    return (async () => {
      try {
        await waitForPromiseOrAbort(lease.waitForTurn, options?.signal)
        throwIfTerminalOperationAborted(options?.signal)
        const currentTerminal = terminals.get(terminalId)
        if (
          currentTerminal !== terminal ||
          currentTerminal.ptyId !== runtimePtyId ||
          !isTerminalWritable(currentTerminal) ||
          terminals.getRuntimeGeneration(terminalId) !== runtimeGeneration
        ) {
          if (options?.rejectOnRuntimeChange) {
            throw new Error(
              `Terminal ${terminalId} changed while input was waiting for prompt-file io.`
            )
          }
          return
        }
        const backend = backends.get(currentTerminal.type)
        options?.onDispatchStarted?.()
        const submitted = this.deliver(terminalId, backend, runtimePtyId, data, {
          inputOwner: options?.inputOwner,
        })
        options?.onDispatchCompleted?.(submitted)
      } finally {
        lease.release()
      }
    })()
  }

  /** A command line was sent past this writer: the shell took what stood at the prompt with it. */
  noteLineSubmitted(terminalId: string): void {
    this.deps.inputState.clearDraft(terminalId)
  }

  /** Write to the backend and record what the input means. Returns true for a submission. */
  private deliver(
    terminalId: string,
    backend: TerminalBackend,
    ptyId: string,
    data: string,
    options?: { inputOwner?: 'active-task' }
  ): boolean {
    if (!data) {
      backend.write(ptyId, data)
      return false
    }
    const { terminals, backends, screens, shell, inputState, promptReturn, activities, commandTasks } =
      this.deps
    const previousState = shell.getInputState(terminalId)
    const capturedManualStart =
      options?.inputOwner !== 'active-task' &&
      !commandTasks.hasActiveRun(terminalId) &&
      activities.markManualInputStart(terminalId)
    // An unsubmitted draft does not mark the shell busy (v1.7.0 behavior).
    // Keep the newer busy guard for submissions and interrupts.
    const { submitted, lines, paste } = inputState.inspect(terminalId, data)
    if (submitted) shell.setInputState(terminalId, 'busy')
    try {
      backend.write(ptyId, data)
      screens.notePromptInput(terminalId)
      if (previousState === 'idle') {
        inputState.noteInputAtPrompt(
          terminalId,
          data,
          screens.getCurrentOffset(terminalId),
          () => {
            const prompt = screens.readPromptText(terminalId)
            return prompt.state === 'known' ? prompt : undefined
          }
        )
      } else inputState.noteInputWhileBusy(terminalId)
      inputState.setPaste(terminalId, paste)
      if (!submitted) return false
      inputState.addPendingLines(terminalId, lines)
      inputState.advanceSubmissionRevision(terminalId)
      if (
        previousState === 'idle' &&
        !backends.usesPowerShellCommandLifecycle(terminals.get(terminalId))
      ) {
        if (/[\r\n]/.test(data)) promptReturn.becomeIdleIfPromptIsRedrawn(terminalId)
        // Ctrl+C at the prompt starts nothing, and a shell with a trap of the user does not even draw a new prompt.
        else promptReturn.becomeIdleUnlessLineStarts(terminalId)
      }
      return true
    } catch (error) {
      if (capturedManualStart) {
        activities.discardManualInputStart(terminalId)
      }
      shell.setInputState(terminalId, previousState)
      throw error
    }
  }
}
