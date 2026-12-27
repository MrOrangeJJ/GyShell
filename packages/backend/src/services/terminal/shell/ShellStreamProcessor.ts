import type { CommandTask, TerminalTab } from '../../../types'
import type { CommandCompletion } from '../commands/CommandCompletion'
import { promoteUnverifiedUnixCapture } from '../commands/commandCaptureFinalization'
import type { CommandTaskStore } from '../commands/CommandTaskStore'
import type { GyShellBoundaryMarker } from '../CommandStreamProtocol'
import { CommandTranscriptCapture } from '../CommandTranscriptCapture'
import type { TerminalScreenStore } from '../output/TerminalScreenStore'
import type { TerminalBackendRegistry } from '../runtime/TerminalBackendRegistry'
import type { TerminalRegistry } from '../runtime/TerminalRegistry'
import type { TerminalRuntimeMetadata } from '../runtime/TerminalRuntimeMetadata'
import type { PromptReturnWatch } from './PromptReturnWatch'
import type { ShellSessionState } from './ShellSessionState'
import type { TerminalActivityTracker } from './TerminalActivityTracker'
import type { TerminalInputState } from './TerminalInputState'
import {
  getSafePostSubmitDisplay,
  renderReadableCommandEcho,
  type PendingUnixDispatch,
  type UnixDispatchEcho,
} from './UnixDispatchEcho'
import type { WindowsPromptTracker } from './WindowsPromptTracker'

interface ShellStreamProcessorDependencies {
  terminals: TerminalRegistry
  backends: TerminalBackendRegistry
  metadata: TerminalRuntimeMetadata
  screens: TerminalScreenStore
  shell: ShellSessionState
  inputState: TerminalInputState
  promptReturn: PromptReturnWatch
  unixEcho: UnixDispatchEcho
  windowsPrompts: WindowsPromptTracker
  activities: TerminalActivityTracker
  commandTasks: CommandTaskStore
  completion: CommandCompletion
}

/** One shell integration marker, with the state it is judged against. */
interface MarkerContext {
  readonly terminalId: string
  readonly terminal: TerminalTab | undefined
  readonly marker: GyShellBoundaryMarker
  /** The agent command that was active when the marker arrived. */
  readonly task: CommandTask | undefined
  readonly writeSequence: number
  /** Position of the marker in the visible stream. */
  readonly visibleOffset: number
}

const boundaryMatches = (
  boundary: { sequence?: number; nonce?: string },
  candidate: GyShellBoundaryMarker
): boolean =>
  (boundary.sequence === undefined || candidate.sequence === boundary.sequence) &&
  (boundary.nonce === undefined || candidate.nonce === boundary.nonce)

/** The marker carries the identity of the command that this task started as. */
const markerMatchesActiveTask = (
  task: CommandTask,
  marker: GyShellBoundaryMarker
): boolean =>
  (task.activeShellSequence === undefined ||
    marker.sequence === task.activeShellSequence) &&
  (task.activeShellNonce === undefined ||
    marker.nonce === task.activeShellNonce)

const decodeCommandProtocolPath = (value: string | undefined): string | undefined => {
  if (!value || value.length > 16 * 1024) return undefined
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value) || value.length % 4 === 1) {
    return undefined
  }
  const unpadded = value.replace(/=+$/, '')
  try {
    const bytes = Buffer.from(value, 'base64')
    if (bytes.toString('base64').replace(/=+$/, '') !== unpadded) {
      return undefined
    }
    const decoded = bytes.toString('utf8')
    if (!Buffer.from(decoded, 'utf8').equals(bytes)) {
      return undefined
    }
    return decoded
  } catch {
    return undefined
  }
}


/**
 * Reads the raw shell stream: separates the integration markers from the text,
 * assigns text to the running command, and turns markers into command and
 * prompt state.
 */
export class ShellStreamProcessor {
  constructor(private readonly deps: ShellStreamProcessorDependencies) {}

  /** Returns the text that may be shown. */
  process(terminalId: string, rawChunk: string, writeSequence: number): string {
    const { screens, shell, unixEcho, commandTasks } = this.deps
    let visibleText = ''
    const protocol = shell.getProtocol(terminalId)
    if (!protocol) return visibleText

    for (const event of protocol.feed(rawChunk)) {
      if (event.type === 'text') {
        visibleText += this.processText(terminalId, event.text)
      } else if (event.type === 'marker') {
        const pendingDispatch = unixEcho.get(terminalId)
        const taskBeforeMarker = commandTasks.getActiveTask(terminalId)
        this.processMarker({
          terminalId,
          terminal: this.deps.terminals.get(terminalId),
          marker: event.marker,
          task: taskBeforeMarker,
          writeSequence,
          visibleOffset:
            screens.getCurrentOffset(terminalId) + visibleText.length,
        })
        if (pendingDispatch) {
          visibleText += this.revealConfirmedDispatch(
            terminalId,
            event.marker,
            pendingDispatch,
            taskBeforeMarker
          )
        }
      } else {
        const task = commandTasks.getActiveTask(terminalId)
        if (task?.captureBoundaryState === 'capturing') {
          commandTasks.getCapture(task.id)?.markUnknown('tracking_lost')
          commandTasks.syncCaptureMetadata(task)
        }
        shell.setInputState(terminalId, 'unknown')
      }
    }
    return visibleText
  }

  /** Release what the parser still holds when the runtime ends. */
  flushOnRuntimeExit(terminalId: string): void {
    const { shell, commandTasks } = this.deps
    const protocol = shell.getProtocol(terminalId)
    if (!protocol) return
    for (const event of protocol.end()) {
      if (event.type === 'text') {
        this.captureTaskOutput(terminalId, event.text)
      } else if (event.type === 'malformed-marker') {
        const task = commandTasks.getActiveTask(terminalId)
        if (task) {
          commandTasks.getCapture(task.id)?.markUnknown('tracking_lost')
          commandTasks.syncCaptureMetadata(task)
        }
      }
    }
  }

  private processText(terminalId: string, text: string): string {
    const { unixEcho, commandTasks } = this.deps
    const task = commandTasks.getActiveTask(terminalId)
    const showsRequestBoundRaw =
      task?.displayMode === 'synthetic-transcript' &&
      task.captureBoundaryState === 'capturing'
    const isDispatchEcho = unixEcho.suppress(terminalId, text)
    // Windows completion is authenticated either by a runtime-token OSC
    // marker or by its out-of-band sidecar. Fixed printable marker text is
    // ordinary command output and must never change task or shell state.
    this.captureTaskOutput(terminalId, text)
    if (showsRequestBoundRaw && text) {
      task.syntheticRawDisplayObserved = true
      task.syntheticRawDisplayEndsWithLineBreak = /[\r\n]$/.test(text)
    }
    const isVisible =
      !isDispatchEcho &&
      (task?.displayMode !== 'synthetic-transcript' || showsRequestBoundRaw)
    return isVisible ? text : ''
  }

  private captureTaskOutput(terminalId: string, text: string): void {
    if (!text) return
    const { terminals, backends, commandTasks } = this.deps
    const run = commandTasks.getActiveRun(terminalId)
    if (!run || run.task.status !== 'running') return
    const { task } = run
    if (backends.usesPowerShellCommandLifecycle(terminals.get(terminalId))) {
      if (task.captureBoundaryState === 'sealed') {
        return
      }
      if (
        task.displayMode === 'synthetic-transcript' &&
        task.captureBoundaryState !== 'capturing'
      ) {
        return
      }
      task.lastOutputAtMs = Date.now()
      run.unverifiedCapture?.append(text)
      return
    }
    task.lastOutputAtMs = Date.now()
    if (task.captureBoundaryState !== 'capturing') {
      if (task.captureBoundaryState === 'awaiting-start') {
        run.unverifiedCapture?.append(text)
      }
      return
    }
    commandTasks.getCapture(task.id)?.append(text)
    commandTasks.syncCaptureMetadata(task)
  }

  /**
   * Show the readable command in place of its hidden dispatcher line, once the
   * marker proves that the command started or that the shell is back without it.
   */
  private revealConfirmedDispatch(
    terminalId: string,
    marker: GyShellBoundaryMarker,
    pending: PendingUnixDispatch,
    taskBeforeMarker: CommandTask | undefined
  ): string {
    const { terminals, shell, unixEcho, commandTasks } = this.deps
    const activeBoundary = shell.getActiveBoundary(terminalId)
    const verifiedStart =
      marker.kind === 'preexec' &&
      !marker.legacy &&
      marker.sequence === pending.expectedSequence &&
      marker.nonce === pending.expectedNonce &&
      activeBoundary?.sequence === marker.sequence &&
      activeBoundary.nonce === marker.nonce
    const verifiedFallback =
      marker.kind === 'precmd' &&
      taskBeforeMarker?.id === pending.taskId &&
      taskBeforeMarker.status !== 'running' &&
      (taskBeforeMarker.capture?.reason === 'tracking_unavailable' ||
        (taskBeforeMarker.outcomeUnknown && taskBeforeMarker.capture?.reason === 'tracking_lost'))
    const verifiedAbortedPrompt =
      marker.kind === 'precmd' &&
      !marker.legacy &&
      marker.sequence === pending.expectedSequence - 1 &&
      pending.privateEchoObserved &&
      commandTasks.getLiveTask(terminalId, pending.taskId)?.status === 'aborted' &&
      !commandTasks.hasActiveRun(terminalId)
    if (!verifiedStart && !verifiedFallback && !verifiedAbortedPrompt) {
      return ''
    }
    unixEcho.release(terminalId)
    if (verifiedAbortedPrompt) {
      shell.setInputState(terminalId, 'idle')
      this.applyShellMetadata(terminals.get(terminalId), marker)
    }
    const diagnostic = verifiedFallback && !taskBeforeMarker?.outcomeUnknown
      ? commandTasks.getCapture(pending.taskId)?.getText() : undefined
    return renderReadableCommandEcho(pending.command) +
      (diagnostic ?? getSafePostSubmitDisplay(pending))
  }

  private applyShellMetadata(
    terminal: TerminalTab | undefined,
    marker: GyShellBoundaryMarker
  ): void {
    if (!terminal) return
    const cwd = decodeCommandProtocolPath(marker.cwdBase64)
    const homeDir = decodeCommandProtocolPath(marker.homeBase64)
    if (cwd === undefined && homeDir === undefined) return
    this.deps.metadata.applyShellDirectories(terminal, { cwd, homeDir })
  }

  private processMarker(context: MarkerContext): void {
    const usesPowerShell = this.deps.backends.usesPowerShellCommandLifecycle(
      context.terminal
    )
    switch (context.marker.kind) {
      case 'inputidle':
        this.handleInputIdle(context)
        return
      case 'preexec':
        if (usesPowerShell) this.handlePowerShellCommandStart(context)
        else this.handleUnixCommandStart(context)
        return
      case 'preend':
        this.handleCommandOutputEnd(context)
        return
      default:
        if (usesPowerShell) this.handlePowerShellPrompt(context)
        else this.handleUnixPrompt(context)
    }
  }

  private handleInputIdle({ terminalId, terminal, marker }: MarkerContext): void {
    const { backends, shell, windowsPrompts } = this.deps
    if (
      backends.usesPowerShellSidecar(terminal) &&
      shell.getProtocolToken(terminalId) !== undefined &&
      !marker.legacy &&
      marker.nonce === 'manual_input_drained' &&
      marker.sequence !== undefined &&
      marker.inputRevision !== undefined
    ) {
      windowsPrompts.noteInputIdle(
        terminalId,
        marker.sequence,
        marker.inputRevision
      )
    }
  }

  private handlePowerShellCommandStart(
    { terminalId, marker, task }: MarkerContext
  ): void {
    const expectedRequestId = task?.completionTracking?.expectedRequestId
    const expectedSequence =
      task?.completionTracking?.baselineSequence !== undefined
        ? task.completionTracking.baselineSequence + 1
        : undefined
    if (
      task?.status === 'running' &&
      task.displayMode === 'synthetic-transcript' &&
      task.captureBoundaryState === 'awaiting-start' &&
      !marker.legacy &&
      expectedRequestId !== undefined &&
      marker.nonce === expectedRequestId &&
      (expectedSequence === undefined || marker.sequence === expectedSequence)
    ) {
      // The dispatcher echo is outside this request-bound pair. Replace
      // its staging transcript so even prompt/command-looking direct
      // console output inside the pair remains literal task evidence.
      const run = this.deps.commandTasks.getActiveRun(terminalId)
      if (run) run.unverifiedCapture = new CommandTranscriptCapture()
      task.activeShellSequence = marker.sequence
      task.activeShellNonce = marker.nonce
      task.captureBoundaryState = 'capturing'
      this.deps.commandTasks.syncCaptureMetadata(task)
    }
  }

  private handleUnixCommandStart(
    { terminalId, marker, task }: MarkerContext
  ): void {
    const { shell, inputState, unixEcho, activities, commandTasks } = this.deps
    const pendingDispatch = unixEcho.get(terminalId)
    const waitingForDispatch =
      task?.captureBoundaryState === 'awaiting-start' && pendingDispatch?.taskId === task.id
        ? pendingDispatch : undefined
    const startsDispatch = waitingForDispatch && !marker.legacy &&
      marker.sequence === waitingForDispatch.expectedSequence &&
      marker.nonce === waitingForDispatch.expectedNonce
    const openBoundary = shell.getActiveBoundary(terminalId)
    // A prefix on a shared input line can start a manual boundary before
    // the dispatcher itself runs. Only the exact private request may take
    // over that sequence; an already-started task never changes ownership.
    if (openBoundary && !(startsDispatch && openBoundary.sequence === marker.sequence)) return
    const previous = shell.getLastSequence(terminalId)
    if (
      previous !== undefined &&
      marker.sequence !== undefined &&
      marker.sequence !== previous + 1
    ) {
      shell.setInputState(terminalId, 'unknown')
      if (task?.status === 'running') {
        commandTasks.getCapture(task.id)?.markUnknown('tracking_lost')
        commandTasks.syncCaptureMetadata(task)
      }
      return
    }
    shell.setActiveBoundary(terminalId, {
      ...(marker.sequence !== undefined ? { sequence: marker.sequence } : {}),
      ...(marker.nonce ? { nonce: marker.nonce } : {}),
      legacy: marker.legacy,
      inputRevisionAtStart: inputState.getSubmissionRevision(terminalId),
    })
    shell.setInputState(terminalId, 'busy')

    if (!task) {
      inputState.noteLineTaken(terminalId)
      activities.startManualCommand(terminalId, marker)
    }
    if (
      !task || task.status !== 'running' || task.captureBoundaryState !== 'awaiting-start' ||
      (waitingForDispatch && !startsDispatch)
    ) {
      return
    }
    if (
      task.expectedShellSequence !== undefined &&
      marker.sequence !== undefined &&
      marker.sequence !== task.expectedShellSequence
    ) {
      return
    }
    task.activeShellSequence = marker.sequence
    if (!marker.legacy && marker.sequence !== undefined && marker.nonce) {
      task.activeShellNonce = marker.nonce
    }
    // Output before this task's verified preexec does not belong to the
    // task. On a shared input line it can include another command's output.
    const run = commandTasks.getActiveRun(terminalId)
    if (run) run.unverifiedCapture = undefined
    task.captureBoundaryState = 'capturing'
    commandTasks.syncCaptureMetadata(task)
  }

  private handleCommandOutputEnd(context: MarkerContext): void {
    const { terminalId, marker, task } = context
    const { shell, commandTasks } = this.deps
    if (task?.displayMode === 'synthetic-transcript') {
      if (
        task.status === 'running' &&
        task.captureBoundaryState === 'capturing' &&
        !marker.legacy &&
        marker.sequence === task.activeShellSequence &&
        marker.nonce === task.activeShellNonce &&
        marker.nonce === task.completionTracking?.expectedRequestId
      ) {
        commandTasks.getActiveRun(terminalId)?.unverifiedCapture?.seal()
        task.captureBoundaryState = 'sealed'
        commandTasks.syncCaptureMetadata(task)
      }
      return
    }
    const boundary = shell.getActiveBoundary(terminalId)
    if (!boundary) {
      if (this.returnsToPromptWithoutStart(context)) {
        // Bash can reject syntax before DEBUG/preexec runs. Its private
        // prompt-begin hook still closes the staging transcript here so
        // existing PROMPT_COMMAND output cannot masquerade as diagnostics.
        commandTasks.getActiveRun(terminalId)?.unverifiedCapture?.seal()
      }
      return
    }
    if (!boundaryMatches(boundary, marker)) {
      return
    }
    if (!task || task.status !== 'running' || task.captureBoundaryState !== 'capturing') {
      return
    }
    if (markerMatchesActiveTask(task, marker)) {
      // preend closes capture, not the task. The matching precmd settles
      // the task and supplies its exit status when available.
      task.captureBoundaryState = 'awaiting-end'
    }
  }

  /**
   * The prompt is back while the active command never started; or it did, with the next sequence, and Ctrl+C came before
   * the shell could report that.
   */
  private returnsToPromptWithoutStart(
    { terminalId, terminal, marker, task }: MarkerContext
  ): boolean {
    const { backends, shell } = this.deps
    const previous = shell.getLastSequence(terminalId)
    return (
      task?.status === 'running' &&
      task.captureBoundaryState === 'awaiting-start' &&
      terminal !== undefined &&
      backends.get(terminal.type).getCommandProtocolAvailability?.(
        terminal.ptyId
      ) === true &&
      shell.getProtocolToken(terminalId) !== undefined &&
      previous !== undefined &&
      (marker.sequence === previous || marker.sequence === previous + 1)
    )
  }

  private handlePowerShellPrompt(context: MarkerContext): void {
    const { terminalId, terminal, marker, task, writeSequence, visibleOffset } = context
    const { backends, shell, windowsPrompts, activities, completion } = this.deps
    const previous = shell.getLastSequence(terminalId)
    const hasManualWatcher = windowsPrompts.hasManualWatcher(terminalId)
    if (
      terminal &&
      marker.sequence !== undefined &&
      backends.usesPowerShellSidecar(terminal) &&
      windowsPrompts.observePrompt(terminalId, terminal, marker.sequence) &&
      task?.status === 'running'
    ) {
      task.observedShellPromptSequence = marker.sequence
    }
    if (task?.status === 'running' && task.captureBoundaryState === 'unverified') {
      if (
        task.expectedShellSequence !== undefined &&
        marker.sequence !== undefined &&
        marker.sequence !== task.expectedShellSequence
      ) {
        return
      }
      if (marker.sequence !== undefined) {
        shell.setLastSequence(terminalId, marker.sequence)
      }
      // Stop the best-effort transcript at the runtime-namespaced end
      // marker. Prompt rendering may follow in the same PTY chunk and is
      // shell-owned rather than command output.
      task.captureBoundaryState = 'sealed'
      // Intervening stdin does not invalidate task completion. Leave any
      // separately tracked manual submission to its own watcher.
      if (!hasManualWatcher) {
        shell.setInputState(terminalId, 'idle')
      }
      this.applyShellMetadata(terminal, marker)
      task.activityEndOffset = visibleOffset
      completion.finishAfterScreenFlush(terminalId, marker.exitCode, writeSequence)
      return
    }
    if (
      task ||
      (marker.sequence !== undefined &&
        previous !== undefined &&
        marker.sequence !== previous &&
        marker.sequence !== previous + 1)
    ) {
      return
    }
    const trackedState = shell.getInputState(terminalId)
    const advancesPrompt =
      previous !== undefined &&
      marker.sequence !== undefined &&
      marker.sequence === previous + 1
    if (marker.sequence !== undefined) {
      shell.setLastSequence(terminalId, marker.sequence)
    }
    // A first or duplicate prompt marker can have been generated before
    // already-delivered input was consumed. Only an advancing marker may
    // clear an explicitly busy/unknown Windows gate.
    if (
      !hasManualWatcher &&
      (trackedState === undefined ||
        trackedState === 'idle' ||
        advancesPrompt)
    ) {
      shell.setInputState(terminalId, 'idle')
    }
    this.applyShellMetadata(terminal, marker)
    const activeManualCommand = activities.getActiveManualCommand(terminalId)
    const completesActiveManualCommand =
      activeManualCommand !== undefined &&
      (activeManualCommand.shellSequence === undefined ||
        marker.sequence === undefined ||
        marker.sequence >= activeManualCommand.shellSequence)
    if (!completesActiveManualCommand) {
      if (!advancesPrompt) return
      activities.startManualCommand(terminalId, marker)
    }
    activities.finishManualCommand(terminalId, marker.exitCode, {
      endOffset: visibleOffset
    })
  }

  private handleUnixPrompt(context: MarkerContext): void {
    const { terminalId, terminal, marker, task, writeSequence, visibleOffset } = context
    const { shell, inputState, promptReturn, activities, commandTasks, completion } = this.deps
    const boundary = shell.getActiveBoundary(terminalId)
    if (!boundary) {
      this.handleUnixPromptWithoutCommand(context)
      return
    }
    if (!boundaryMatches(boundary, marker)) {
      return
    }

    shell.setActiveBoundary(terminalId, undefined)
    if (marker.sequence !== undefined) {
      shell.setLastSequence(terminalId, marker.sequence)
    }
    if (inputState.wasTypedAhead(terminalId)) promptReturn.settleTypedAhead(terminalId)
    const noSubmissionSince =
      boundary.inputRevisionAtStart ===
      inputState.getSubmissionRevision(terminalId)
    if (!task && (!noSubmissionSince || inputState.hasPendingLines(terminalId))) {
      // The input was for the command, as an answer or Ctrl+C, or a line typed ahead.
      promptReturn.becomeIdleUnlessLineStarts(terminalId)
    } else if (
      noSubmissionSince &&
      (!task || task.captureBoundaryState === 'awaiting-start')
    ) {
      shell.setInputState(terminalId, 'idle')
    }
    this.applyShellMetadata(terminal, marker)

    if (!task) {
      activities.finishManualCommand(terminalId, marker.exitCode, {
        endOffset: visibleOffset
      })
      return
    }
    if (task.captureBoundaryState === 'awaiting-start' &&
        task.displayMode === 'synthetic-command-echo' && marker.sequence === task.expectedShellSequence) {
      completion.finishUnconfirmedUnixDispatch(terminalId, task, visibleOffset)
      return
    }
    if (
      task.status !== 'running' ||
      (task.captureBoundaryState !== 'capturing' &&
        task.captureBoundaryState !== 'awaiting-end') ||
      !markerMatchesActiveTask(task, marker)
    ) {
      return
    }

    // Intentional v1.7.0 shared-terminal behavior: the matching OSC prompt
    // releases the task even after a reply or Ctrl-C. Do not compare input
    // revisions here: a PTY write cannot tell a task reply from a new command.
    // Queued input can race the next dispatch until its own command is observed.
    shell.setInputState(terminalId, 'idle')
    task.captureBoundaryState = 'sealed'
    task.activityEndOffset = visibleOffset
    const capture = commandTasks.getCapture(task.id)
    if (boundary.legacy || marker.legacy) {
      capture?.markUnknown('tracking_unavailable')
    }
    capture?.seal()
    commandTasks.syncCaptureMetadata(task)
    completion.finishAfterScreenFlush(terminalId, marker.exitCode, writeSequence)
  }

  /** A prompt that no reported command start precedes. */
  private handleUnixPromptWithoutCommand(context: MarkerContext): void {
    const { terminalId, terminal, marker, task, writeSequence, visibleOffset } = context
    const { shell, inputState, promptReturn, unixEcho, activities, commandTasks, completion } = this.deps
    const previous = shell.getLastSequence(terminalId)
    // Initial prompt and blank-line prompts have no paired preexec. They may
    // confirm idle state. They advance the sequence only where a command had
    // begun and Ctrl+C came before the shell could report its start.
    const lostStart = previous !== undefined && marker.sequence === previous + 1
    if (
      !task &&
      (marker.sequence === undefined ||
        previous === undefined ||
        lostStart ||
        marker.sequence === previous)
    ) {
      activities.discardManualInputStart(terminalId)
      if ((previous === undefined || lostStart) && marker.sequence !== undefined) {
        shell.setLastSequence(terminalId, marker.sequence)
      }
      // The line may stand at this prompt again: expanded and not run, or refused.
      if (inputState.hasPendingLines(terminalId)) {
        inputState.noteInputWhileBusy(terminalId)
        promptReturn.settleTypedAhead(terminalId)
      }
      inputState.noteLineTaken(terminalId)
      if (inputState.hasPendingLines(terminalId)) {
        promptReturn.becomeIdleUnlessLineStarts(terminalId)
      } else {
        shell.setInputState(terminalId, 'idle')
      }
      this.applyShellMetadata(terminal, marker)
      return
    }

    if (!task || !this.returnsToPromptWithoutStart(context)) return
    // A shared line can return to the prompt without a preexec. For a
    // pending dispatcher, ignore duplicate prompts until an echo or
    // submission cue is seen. Neither cue proves this request started.
    // Ctrl+C sent behind the line ends it as well, however early.
    const pending = unixEcho.get(terminalId)
    if (
      pending?.taskId === task.id &&
      !pending.privateEchoObserved &&
      !lostStart &&
      !inputState.hasPendingLines(terminalId)
    ) return
    if (lostStart) shell.setLastSequence(terminalId, marker.sequence!)
    inputState.clearPendingLines(terminalId)
    shell.setInputState(terminalId, 'idle')
    this.applyShellMetadata(terminal, marker)
    if (pending?.taskId === task.id) {
      completion.finishUnconfirmedUnixDispatch(terminalId, task, visibleOffset)
      return
    }
    const capture = commandTasks.getCapture(task.id)
    if (capture) {
      promoteUnverifiedUnixCapture(
        task,
        capture,
        commandTasks.getActiveRun(terminalId)
      )
      capture.markUnknown('tracking_unavailable')
    }
    commandTasks.syncCaptureMetadata(task)
    task.activityEndOffset = visibleOffset
    completion.finishAfterScreenFlush(terminalId, marker.exitCode, writeSequence)
  }
}
