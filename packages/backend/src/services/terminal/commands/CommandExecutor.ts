import {
  isTerminalFileSystemBackend,
  type CommandResult,
  type CommandTask,
  type TerminalBackend,
  type TerminalCommandActivityContext,
  type TerminalCommandTrackingToken,
  type TerminalTab,
} from '../../../types'
import {
  buildWindowsPowerShellDispatchRequest,
  buildWindowsPowerShellScriptLine,
} from '../../windowsPowerShellTracking'
import { buildUnixDispatchedCommand } from '../CommandStreamProtocol'
import { CommandTranscriptCapture } from '../CommandTranscriptCapture'
import type { TerminalOutputPipeline } from '../output/TerminalOutputPipeline'
import type { TerminalScreenStore } from '../output/TerminalScreenStore'
import {
  createTerminalAbortError,
  throwIfTerminalOperationAborted,
  waitForTerminalDelay,
  waitForPromiseOrAbort,
} from '../runtime/terminalAbort'
import type { TerminalBackendRegistry } from '../runtime/TerminalBackendRegistry'
import type { TerminalRegistry } from '../runtime/TerminalRegistry'
import type { TerminalRuntimeRetirement } from '../runtime/TerminalRuntimeRetirement'
import {
  TerminalRuntimeChangedError,
  type TerminalRuntimeGuard,
} from '../runtime/terminalRuntimeTypes'
import type { ShellSessionState } from '../shell/ShellSessionState'
import type { TerminalActivityTracker } from '../shell/TerminalActivityTracker'
import type { TerminalInputWriter } from '../shell/TerminalInputWriter'
import type { UnixDispatchEcho } from '../shell/UnixDispatchEcho'
import type { WindowsPromptTracker } from '../shell/WindowsPromptTracker'
import {
  isolateUnixAgentCommand,
  shouldIsolateUnixAgentCommand,
} from '../UnixCommandIsolation'
import type { CommandAdmission } from './CommandAdmission'
import type { CommandCompletion } from './CommandCompletion'
import type { CommandStartGate, CommandStartReservation } from './CommandStartGate'
import type { CommandRun, CommandTaskStore } from './CommandTaskStore'
import type { CommandTimings } from './commandTimings'
import { isTrackingIoTimeout, type CommandTracking } from './CommandTracking'
import type { PromptFileIoQueue } from './PromptFileIoQueue'
import { PromptFileRequest } from './PromptFileRequest'
import {
  INLINE_SCRIPT_MAX_BYTES,
  stageUnixScript,
  TYPED_SCRIPT_MAX_BYTES,
  type StagedScript,
} from './stagedScript'
import type { SyntheticCommandDisplay } from './SyntheticCommandDisplay'

const COMMAND_WAIT_TIMEOUT_MS = 120_000
const COMMAND_WAIT_POLL_INTERVAL_MS = 500
const PROMPT_WAIT_POLL_MS = 5
/** Longer than a prompt may take to be drawn; output that never pauses must not hold a command up either. */
const PROMPT_WAIT_MAX_MS = 2_500

interface CommandExecutorDependencies {
  terminals: TerminalRegistry
  backends: TerminalBackendRegistry
  screens: TerminalScreenStore
  output: TerminalOutputPipeline
  shell: ShellSessionState
  unixEcho: UnixDispatchEcho
  windowsPrompts: WindowsPromptTracker
  activities: TerminalActivityTracker
  input: TerminalInputWriter
  admission: CommandAdmission
  commandStarts: CommandStartGate
  commandTasks: CommandTaskStore
  promptFileIo: PromptFileIoQueue
  syntheticDisplay: SyntheticCommandDisplay
  tracking: CommandTracking
  completion: CommandCompletion
  retirement: Pick<TerminalRuntimeRetirement, 'quarantineRuntime'>
  timings: CommandTimings
}

export interface CommandRequest {
  command: string
  type: CommandTask['type']
  onFinished?: (result: CommandResult) => void
  signal?: AbortSignal
  runtimeGuard?: TerminalRuntimeGuard
  activityContext?: TerminalCommandActivityContext
  /**
   * The command may be a whole script: a large one is staged in a file, and one
   * that would end the shell (`exit`, `set -e`) runs in a subshell on a local
   * tab too. On SSH tabs the latter is always done.
   */
  isScript?: boolean
}

export interface CommandWaitOptions {
  signal?: AbortSignal
  interruptOnAbort?: boolean
  shouldSkip?: () => boolean
  suppressFinishCallback?: boolean
  runtimeGuard?: TerminalRuntimeGuard
}

/** The runtime a command was admitted to; every later step must still match it. */
interface PlannedRuntime {
  readonly terminal: TerminalTab
  readonly ptyId: string
  readonly runtimeGeneration: number | undefined
  readonly isCurrent: () => boolean
  readonly assertCurrent: (operation: string, outcomeUnknown?: boolean) => void
  /** Returns false when it is no longer the current runtime. */
  readonly quarantine: () => boolean
}

/**
 * Starts agent commands and waits for them. A start is reserved synchronously;
 * preparation may then wait for files or a parser, and nothing reaches the shell
 * unless the planned runtime is still the live one.
 */
export class CommandExecutor {
  constructor(private readonly deps: CommandExecutorDependencies) {}

  /** Resolves to the command's task id once it has been dispatched. */
  async start(terminalId: string, request: CommandRequest): Promise<string> {
    const { terminals, admission } = this.deps
    throwIfTerminalOperationAborted(request.signal)
    const terminal = terminals.getOrThrow(terminalId, request.runtimeGuard)
    const reservation = admission.admit(terminal, request.command)
    let startedTaskId: string | undefined
    try {
      startedTaskId = await this.startReserved(terminal, request, reservation)
      return startedTaskId
    } finally {
      if (startedTaskId === undefined) void reservation.discardStagedScript?.()
      reservation.releasePromptFileIo?.()
      this.releaseStart(terminalId, reservation, startedTaskId)
    }
  }

  async waitForTask(
    terminalId: string,
    taskId: string,
    opts?: CommandWaitOptions
  ): Promise<CommandResult> {
    const { terminals, input, commandTasks, completion } = this.deps
    const startTime = Date.now()
    let suppressionApplied = false
    const task = commandTasks.getLiveTask(terminalId, taskId)
    if (!task) {
      throw new Error(`Task ${taskId} not found.`)
    }
    const taskRuntimeGuard =
      commandTasks.getRun(terminalId, taskId)?.runtimeGuard ??
      opts?.runtimeGuard
    if (opts?.suppressFinishCallback && task.status === 'running') {
      task.suppressFinishCallback = true
      suppressionApplied = true
    }
    const clearSuppressionIfStillRunning = (): void => {
      if (!suppressionApplied) return
      if (task.status === 'running') {
        task.suppressFinishCallback = false
      }
    }
    const currentTaskOutput = (): string =>
      commandTasks.getCapture(taskId)?.getText() ?? task.output ?? ''

    while (true) {
      if (task.status === 'finished') {
        const outcomeUnknown =
          task.runtimeBoundary === true || task.outcomeUnknown === true
        return {
          stdoutDelta: currentTaskOutput(),
          ...(!task.outcomeUnknown
            ? { exitCode: task.exitCode ?? -1 }
            : {}),
          history_command_match_id: taskId,
          executionState: outcomeUnknown ? 'outcome_unknown' : 'finished',
          ...(task.capture ? { capture: { ...task.capture } } : {}),
          ...(task.terminalStatus ? { terminalStatus: task.terminalStatus } : {}),
          ...(task.runtimeBoundary ? { runtimeBoundary: true } : {})
        }
      }
      if (opts?.signal?.aborted) {
        if (opts.interruptOnAbort !== false) {
          if (
            task.status === 'running' &&
            commandTasks.getActiveTaskId(terminalId) === taskId
          ) {
            try {
              input.interrupt(terminalId, taskRuntimeGuard)
              completion.markTaskAborted(terminalId, taskId)
            } catch (error) {
              completion.finalizeAmbiguousDispatch(
                terminalId,
                taskRuntimeGuard?.expectedTerminal ??
                  terminals.get(terminalId),
                task,
                error instanceof Error ? error.message : String(error)
              )
            }
          }
        } else {
          clearSuppressionIfStillRunning()
          const abortError = createTerminalAbortError() as Error & {
            history_command_match_id?: string
            commandContinues?: boolean
          }
          abortError.history_command_match_id = taskId
          abortError.commandContinues =
            task.status === 'running' &&
            commandTasks.getActiveTaskId(terminalId) === taskId
          throw abortError
        }
        return {
          stdoutDelta: currentTaskOutput(),
          exitCode: -2,
          history_command_match_id: taskId,
          executionState: 'aborted',
          ...(task.capture ? { capture: { ...task.capture } } : {}),
        }
      }

      if (task.status === 'aborted') {
        return {
          stdoutDelta: currentTaskOutput(),
          ...(!task.outcomeUnknown
            ? { exitCode: task.exitCode ?? (task.runtimeBoundary ? -1 : -2) }
            : {}),
          history_command_match_id: taskId,
          executionState: task.runtimeBoundary ? 'outcome_unknown' : 'aborted',
          ...(task.capture ? { capture: { ...task.capture } } : {}),
          ...(task.terminalStatus ? { terminalStatus: task.terminalStatus } : {}),
          ...(task.runtimeBoundary ? { runtimeBoundary: true } : {})
        }
      }
      // Check if user manually skipped the wait after honoring a just-finished task.
      if (opts?.shouldSkip?.()) {
        clearSuppressionIfStillRunning()
        return {
          stdoutDelta: currentTaskOutput(),
          exitCode: -3,
          history_command_match_id: taskId,
          executionState: 'running',
          ...(task.capture ? { capture: { ...task.capture } } : {}),
        }
      }

      if (Date.now() - startTime > COMMAND_WAIT_TIMEOUT_MS) {
        clearSuppressionIfStillRunning()
        return {
          stdoutDelta: currentTaskOutput(),
          exitCode: -1,
          history_command_match_id: taskId,
          executionState: 'running',
          ...(task.capture ? { capture: { ...task.capture } } : {}),
        }
      }

      await new Promise((resolve) => setTimeout(resolve, COMMAND_WAIT_POLL_INTERVAL_MS))
    }
  }

  private async startReserved(
    terminal: TerminalTab,
    request: CommandRequest,
    reservation: CommandStartReservation
  ): Promise<string> {
    const { backends, shell, commandTasks, promptFileIo, tracking, completion } =
      this.deps
    const terminalId = terminal.id
    const { command, signal } = request
    const planned = this.planRuntime(terminal, request.runtimeGuard)

    planned.assertCurrent('command preparation')
    const taskId = commandTasks.issueTaskId()
    // Preparation can mutate shared prompt-marker state and is not
    // cancellable. Keep the start reservation until it settles, then honor
    // stop before any dispatch.
    let completionTracking: TerminalCommandTrackingToken | undefined
    try {
      completionTracking = await tracking.prepareCommandTracking(terminal)
    } catch (error) {
      if (isTrackingIoTimeout(error)) planned.quarantine()
      throw error
    }
    throwIfTerminalOperationAborted(signal)
    planned.assertCurrent('command tracking preparation')
    const isolateUnixCommand =
      (terminal.type === 'ssh' || request.isScript === true) &&
      backends.getCommandShellFamily(terminal) === 'unix' &&
      await shouldIsolateUnixAgentCommand(command)
    throwIfTerminalOperationAborted(signal)
    planned.assertCurrent('command isolation preparation')
    const staged = await this.stageLargeScript(planned, request)
    if (staged) {
      reservation.discardStagedScript = staged.discard
      throwIfTerminalOperationAborted(signal)
      planned.assertCurrent('script staging')
    }
    const wireCommand = this.buildWireCommand(
      terminal,
      staged?.command ?? command,
      taskId,
      isolateUnixCommand,
      completionTracking
    )

    const backend = backends.get(terminal.type)
    const inputStateBeforeDispatch = shell.getInputState(terminalId)
    const promptRequest = this.createPromptFileRequest(
      planned,
      backend,
      completionTracking,
      taskId,
      command
    )
    if (
      promptRequest ||
      promptFileIo.isBusy(terminalId, planned.runtimeGeneration)
    ) {
      const lease = promptFileIo.reserve(terminalId, planned.runtimeGeneration)
      reservation.releasePromptFileIo = lease.release
      await waitForPromiseOrAbort(lease.waitForTurn, signal)
      throwIfTerminalOperationAborted(signal)
      planned.assertCurrent('prompt-file command preparation')
    }
    if (promptRequest) {
      const restoreInputState = (): void => {
        if (planned.isCurrent()) {
          shell.setInputState(terminalId, inputStateBeforeDispatch)
        }
      }
      try {
        await promptRequest.write()
      } catch (writeError) {
        await promptRequest.withdraw()
        if (isTrackingIoTimeout(writeError)) planned.quarantine()
        restoreInputState()
        throwIfTerminalOperationAborted(signal)
        // A raw-input fallback cannot use the sidecar output file safely: it
        // belongs to the most recent hidden request and may still contain a
        // previous command's transcript. Abort before any shell input is
        // delivered, even when cleanup succeeded.
        throw writeError
      }
      if (signal?.aborted) {
        await promptRequest.withdraw()
        restoreInputState()
      }
    }

    await this.waitForDrawnPrompt(planned, signal)
    throwIfTerminalOperationAborted(signal)
    try {
      planned.assertCurrent('command dispatch')
    } catch (error) {
      await promptRequest?.withdraw()
      throw error
    }

    const run = this.registerRun(planned, request, {
      taskId,
      wireCommand,
      completionTracking,
      usesPromptFile: promptRequest !== undefined,
    })
    const failure = this.writeToShell(
      planned,
      backend,
      promptRequest ? completionTracking!.dispatchInput! : wireCommand,
      completionTracking,
      inputStateBeforeDispatch
    )
    if (failure) {
      await promptRequest?.withdraw()
      if (!failure.mayHaveReachedShell) {
        this.discardUndispatchedRun(terminalId, run)
        throw failure.error
      }
      const detail = failure.error instanceof Error
        ? failure.error.message
        : String(failure.error)
      completion.finalizeAmbiguousDispatch(
        terminalId,
        terminal,
        run.task,
        `Command dispatch outcome is unknown: ${detail}`
      )
      planned.quarantine()
      return taskId
    }

    if (promptRequest) {
      try {
        await promptRequest.waitForConsumption(planned.isCurrent)
      } catch (consumptionError) {
        await promptRequest.withdraw()
        planned.quarantine()
        run.task.terminalStatus =
          consumptionError instanceof Error
            ? consumptionError.message
            : String(consumptionError)
        if (commandTasks.getActiveRun(terminalId) === run) {
          completion.failActiveCommandDueToTrackingLoss(terminalId)
        }
        return taskId
      }
    }
    if (completionTracking) {
      tracking.startWatcher(terminal, taskId, completionTracking)
    }
    return taskId
  }

  /**
   * The shell reports that it is ready from a prompt hook, before its line editor is there. What is typed in between
   * the terminal itself takes, up to 1024 bytes of a line on macOS, and the rest is lost.
   */
  private async waitForDrawnPrompt(
    { terminal, isCurrent }: PlannedRuntime,
    signal: AbortSignal | undefined
  ): Promise<void> {
    const { screens, output } = this.deps
    const deadline = Date.now() + PROMPT_WAIT_MAX_MS
    while (
      isCurrent() &&
      Date.now() < deadline &&
      (!output.isScreenCaughtUp(terminal.id) ||
        screens.readPromptText(terminal.id).state === 'drawing')
    ) {
      await waitForTerminalDelay(PROMPT_WAIT_POLL_MS, signal)
    }
  }

  private async stageLargeScript(
    planned: PlannedRuntime,
    { command, isScript }: CommandRequest
  ): Promise<StagedScript | undefined> {
    const { backends, shell } = this.deps
    const { terminal } = planned
    if (
      !isScript ||
      Buffer.byteLength(command, 'utf8') <= INLINE_SCRIPT_MAX_BYTES ||
      backends.getCommandShellFamily(terminal) !== 'unix' ||
      !shell.getProtocolToken(terminal.id)
    ) {
      return undefined
    }
    const staged = await stageUnixScript(backends.get(terminal.type), planned.ptyId, command)
    if (!staged && Buffer.byteLength(command, 'utf8') > TYPED_SCRIPT_MAX_BYTES) {
      throw new Error(
        'The script was not started: it is too large to be typed, and the host has no place for a temporary file (TMPDIR or /tmp). Write it to a file there and run that file.'
      )
    }
    return staged
  }

  private planRuntime(
    terminal: TerminalTab,
    runtimeGuard: TerminalRuntimeGuard | undefined
  ): PlannedRuntime {
    const { terminals, retirement } = this.deps
    const terminalId = terminal.id
    const ptyId = terminal.ptyId
    const runtimeGeneration = terminals.getRuntimeGeneration(terminalId)
    const isCurrent = (): boolean =>
      terminals.get(terminalId) === terminal &&
      terminals.isCurrentReadyRuntime(terminalId, ptyId, runtimeGeneration)
    return {
      terminal,
      ptyId,
      runtimeGeneration,
      isCurrent,
      assertCurrent: (operation, outcomeUnknown = false) => {
        if (runtimeGuard) {
          terminals.assertRuntimeGuard(runtimeGuard, operation, {
            outcomeUnknown,
            operationWasDispatched: outcomeUnknown
          })
        }
        if (!isCurrent()) {
          throw new TerminalRuntimeChangedError(
            terminalId,
            outcomeUnknown,
            operation,
            { operationWasDispatched: outcomeUnknown }
          )
        }
      },
      quarantine: () =>
        retirement.quarantineRuntime(terminalId, ptyId, runtimeGeneration),
    }
  }

  /**
   * Shell hooks provide normal interactive boundaries. Agent commands use a
   * top-level eval bookended by runtime-private helpers, which preserves native
   * interactive semantics while restoring the hidden ready hook after a command
   * legitimately changes its own prompt hooks.
   */
  private buildWireCommand(
    terminal: TerminalTab,
    command: string,
    taskId: string,
    isolateUnixCommand: boolean,
    completionTracking: TerminalCommandTrackingToken | undefined
  ): string {
    const { backends, shell } = this.deps
    if (backends.getCommandShellFamily(terminal) !== 'unix') {
      // Typed at the prompt, each line of a script would be submitted by itself.
      return completionTracking?.dispatchMode !== 'prompt-file' &&
        /[\r\n]/.test(command)
        ? buildWindowsPowerShellScriptLine(command)
        : command
    }
    const runtimeToken = shell.getProtocolToken(terminal.id)
    const previousSequence = shell.getLastSequence(terminal.id)
    if (!runtimeToken || previousSequence === undefined) return command

    return buildUnixDispatchedCommand(
      runtimeToken,
      previousSequence + 1,
      taskId.replace(/-/g, ''),
      isolateUnixCommand ? isolateUnixAgentCommand(command) : command
    )
  }

  /** Returns undefined when the command goes to the shell as plain input. */
  private createPromptFileRequest(
    planned: PlannedRuntime,
    backend: TerminalBackend,
    completionTracking: TerminalCommandTrackingToken | undefined,
    taskId: string,
    command: string
  ): PromptFileRequest | undefined {
    if (completionTracking?.dispatchMode !== 'prompt-file') return undefined
    if (
      !completionTracking.dispatchInput ||
      !completionTracking.commandRequestPath ||
      !completionTracking.commandOutputPath ||
      !isTerminalFileSystemBackend(backend)
    ) {
      throw new Error(
        'The Windows prompt-file command protocol is missing a runtime-bound request, output, or dispatch channel.'
      )
    }
    // Bootstrap readiness establishes the runtime-private dispatcher. The
    // request id, one-time file consumption, completion marker, and cleanup
    // quarantine then authenticate this exact user request. A separate
    // preflight dispatch is not atomic with the real request and only
    // duplicates shell input, prompts, history, and latency.
    const requestId = taskId.replace(/-/g, '')
    completionTracking.expectCommandOutput = true
    completionTracking.expectedRequestId = requestId
    return new PromptFileRequest({
      terminalId: planned.terminal.id,
      ptyId: planned.ptyId,
      backend,
      requestPath: completionTracking.commandRequestPath,
      payload: buildWindowsPowerShellDispatchRequest({
        requestId,
        kind: 'command',
        command,
      }),
      tracking: this.deps.tracking,
      timings: this.deps.timings,
      quarantineRuntime: planned.quarantine,
    })
  }

  /** Make the command the active one of its terminal, and show it. */
  private registerRun(
    planned: PlannedRuntime,
    request: CommandRequest,
    dispatch: {
      taskId: string
      wireCommand: string
      completionTracking: TerminalCommandTrackingToken | undefined
      usesPromptFile: boolean
    }
  ): CommandRun {
    const {
      terminals, backends, screens, shell, unixEcho, activities, commandTasks, syntheticDisplay,
    } = this.deps
    const { terminal } = planned
    const terminalId = terminal.id
    const { command, type, activityContext } = request
    const { taskId, wireCommand, completionTracking, usesPromptFile } = dispatch
    const usesPowerShellLifecycle =
      backends.usesPowerShellCommandLifecycle(terminal)
    const usesSyntheticTranscript =
      usesPromptFile &&
      completionTracking?.displayMode === 'synthetic-transcript'
    const usesSyntheticCommandEcho =
      !usesPowerShellLifecycle && wireCommand !== command
    const capture = new CommandTranscriptCapture()
    const lastShellSequence = shell.getLastSequence(terminalId)
    const task: CommandTask = {
      id: taskId,
      command,
      wireCommand,
      completionTracking,
      type,
      status: 'running',
      // Preparation and isolation may await filesystem/model work while
      // unrelated background PTY output remains visible. Anchor the activity
      // only once the command is ready to become the active terminal task.
      startOffset: screens.getCurrentOffset(terminalId),
      startTime: Date.now(),
      output: '',
      ...(activityContext ? { activityContext: { ...activityContext } } : {}),
      capture: capture.getMetadata(),
      captureBoundaryState:
        usesPowerShellLifecycle && !usesSyntheticTranscript
          ? 'unverified'
          : 'awaiting-start',
      ...(usesSyntheticTranscript
        ? { displayMode: 'synthetic-transcript' as const }
        : usesSyntheticCommandEcho
          ? { displayMode: 'synthetic-command-echo' as const }
          : {}),
      ...(lastShellSequence !== undefined
        ? { expectedShellSequence: lastShellSequence + 1 }
        : {})
    }
    const run = commandTasks.startRun(
      terminalId,
      task,
      capture,
      request.runtimeGuard ??
        terminals.createRuntimeGuard(terminalId, planned.runtimeGeneration),
      request.onFinished
    )
    activities.startAgentCommand(terminalId, task)
    commandTasks.save(terminalId, task)
    if (usesSyntheticCommandEcho && lastShellSequence !== undefined) {
      unixEcho.begin(terminalId, {
        taskId,
        command,
        wireCommand,
        expectedSequence: lastShellSequence + 1,
      })
    }
    if (usesSyntheticTranscript) {
      syntheticDisplay.showCommand(terminal, command)
    }
    return run
  }

  /** Synchronous on purpose: nothing may interleave with the final checks. */
  private writeToShell(
    planned: PlannedRuntime,
    backend: TerminalBackend,
    line: string,
    completionTracking: TerminalCommandTrackingToken | undefined,
    inputStateBeforeDispatch: ReturnType<ShellSessionState['getInputState']>
  ): { error: unknown; mayHaveReachedShell: boolean } | undefined {
    const { backends, shell, windowsPrompts, activities, input } = this.deps
    const terminalId = planned.terminal.id
    const eol = backends.usesPowerShellCommandLifecycle(planned.terminal) ? '\r' : '\n'
    let writeStarted = false
    let wasDispatched = false
    shell.setInputState(terminalId, 'busy')
    if (completionTracking) {
      completionTracking.dispatchedAtMs = Date.now()
    }
    try {
      planned.assertCurrent('command dispatch')
      writeStarted = true
      backend.write(planned.ptyId, `${line}${eol}`)
      wasDispatched = true
      planned.assertCurrent('command dispatch', true)
      // A draft submitted with this dispatch is not the next manual command.
      activities.discardManualInputStart(terminalId)
      input.noteLineSubmitted(terminalId)
      if (completionTracking) {
        windowsPrompts.reserveSequence(terminalId, completionTracking)
      }
      return undefined
    } catch (error) {
      const isCurrent = planned.isCurrent()
      if (isCurrent) {
        shell.setInputState(
          terminalId,
          wasDispatched ? 'unknown' : inputStateBeforeDispatch
        )
      }
      return {
        error,
        mayHaveReachedShell: wasDispatched || (writeStarted && !isCurrent),
      }
    }
  }

  private discardUndispatchedRun(terminalId: string, run: CommandRun): void {
    const { unixEcho, activities, commandTasks } = this.deps
    const { task } = run
    commandTasks.discardRun(terminalId, run)
    unixEcho.releaseTask(terminalId, task.id)
    task.status = 'aborted'
    task.endTime = Date.now()
    task.exitCode = -1
    activities.finishAgentCommand(terminalId, task)
  }

  private releaseStart(
    terminalId: string,
    reservation: CommandStartReservation,
    startedTaskId: string | undefined
  ): void {
    const { input, commandStarts, commandTasks } = this.deps
    if (!commandStarts.release(terminalId, reservation)) return
    const { deferredWrites } = reservation
    try {
      reservation.startedTaskId = startedTaskId
      const startedTask = startedTaskId
        ? commandTasks.getLiveTask(terminalId, startedTaskId)
        : undefined
      if (startedTask?.runtimeBoundary === true) {
        // Input queued behind an ambiguously dispatched command belongs to
        // neither a replacement runtime nor a shell whose prompt state is
        // unknown. Discard it instead of replaying it by public terminal ID.
        return
      }
      const run = startedTaskId
        ? commandTasks.getRun(terminalId, startedTaskId)
        : undefined
      if (run?.task.displayMode === 'synthetic-transcript') {
        // A sidecar marker and output file describe one hidden request. Input
        // buffered behind startup must not generate another prompt marker
        // before that exact request has been correlated and finalized.
        run.deferredWrites = deferredWrites
      } else {
        input.replayDeferredWrites(terminalId, deferredWrites)
      }
    } finally {
      reservation.releaseWaiters()
    }
  }
}
