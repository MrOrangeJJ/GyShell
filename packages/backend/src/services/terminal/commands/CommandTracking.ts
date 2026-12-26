import type {
  CommandTask,
  TerminalCommandTrackingToken,
  TerminalCommandTrackingUpdate,
  TerminalTab,
} from '../../../types'
import type { TerminalScreenStore } from '../output/TerminalScreenStore'
import type { TerminalBackendRegistry } from '../runtime/TerminalBackendRegistry'
import type { TerminalRegistry } from '../runtime/TerminalRegistry'
import type { TerminalRuntimeMetadata } from '../runtime/TerminalRuntimeMetadata'
import type { ShellSessionState } from '../shell/ShellSessionState'
import type { WindowsPromptTracker } from '../shell/WindowsPromptTracker'
import type { CommandCompletion } from './CommandCompletion'
import type { CommandTaskStore } from './CommandTaskStore'
import type { CommandTimings } from './commandTimings'

interface CommandTrackingDependencies {
  terminals: TerminalRegistry
  backends: TerminalBackendRegistry
  screens: TerminalScreenStore
  metadata: TerminalRuntimeMetadata
  shell: ShellSessionState
  windowsPrompts: WindowsPromptTracker
  commandTasks: CommandTaskStore
  completion: CommandCompletion
  timings: CommandTimings
}

export const isTrackingIoTimeout = (error: unknown): boolean =>
  error instanceof Error &&
  / timed out after \d+ms\.$/.test(error.message)

/**
 * Follows a command through the sidecar files that a PowerShell runtime writes
 * next to its terminal: prepares them, polls for completion, and checks that a
 * completion really belongs to the command.
 */
export class CommandTracking {
  constructor(private readonly deps: CommandTrackingDependencies) {}

  /** Fails closed: without tracking the command must not be dispatched. */
  async prepareCommandTracking(
    terminal: TerminalTab
  ): Promise<TerminalCommandTrackingToken | undefined> {
    const backend = this.deps.backends.get(terminal.type)
    if (typeof backend.prepareCommandTracking !== 'function') {
      return undefined
    }
    try {
      const token = await this.awaitTrackingIo(
        backend.prepareCommandTracking(terminal.ptyId),
        'command tracking preparation'
      )
      if (token?.mode !== 'windows-powershell-sidecar') {
        return token
      }
      return this.deps.windowsPrompts.applyKnownBaseline(terminal.id, token)
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      throw new Error(
        `Unable to establish reliable command tracking for terminal ${terminal.title || terminal.id}: ${detail}`
      )
    }
  }

  async awaitTrackingIo<T>(
    operation: Promise<T>,
    description: string,
    timeoutMs = this.deps.timings.trackingIoTimeoutMs
  ): Promise<T> {
    let timeout: ReturnType<typeof setTimeout> | undefined
    const boundedTimeoutMs = Math.max(1, Math.floor(timeoutMs))
    try {
      return await Promise.race([
        operation,
        new Promise<T>((_resolve, reject) => {
          timeout = setTimeout(() => {
            reject(
              new Error(
                `${description} timed out after ${boundedTimeoutMs}ms.`
              )
            )
          }, boundedTimeoutMs)
        }),
      ])
    } finally {
      if (timeout) {
        clearTimeout(timeout)
      }
    }
  }

  /** Poll for the completion of the active command until its run ends. */
  startWatcher(
    terminal: TerminalTab,
    taskId: string,
    token: TerminalCommandTrackingToken
  ): void {
    const { terminals, backends, commandTasks, completion, timings } = this.deps
    const backend = backends.get(terminal.type)
    if (typeof backend.pollCommandTracking !== 'function') {
      return
    }
    const terminalId = terminal.id
    const run = commandTasks.getRun(terminalId, taskId)
    if (!run) {
      return
    }
    const { task } = run
    const watcher = { cancelled: false }
    run.trackingWatcher = watcher
    const runtimePtyId = terminal.ptyId
    const runtimeGeneration = terminals.getRuntimeGeneration(terminalId)
    const isCurrentTask = (): boolean =>
      !watcher.cancelled &&
      terminals.isCurrentReadyRuntime(
        terminalId,
        runtimePtyId,
        runtimeGeneration
      ) &&
      commandTasks.getActiveRun(terminalId) === run &&
      task.status === 'running'

    const poll = async (): Promise<void> => {
      let consecutivePollErrors = 0
      try {
        while (isCurrentTask()) {
          try {
            const update = await this.awaitTrackingIo(
              backend.pollCommandTracking!(runtimePtyId, token),
              'Windows command completion poll'
            )
            if (!isCurrentTask()) {
              return
            }
            if (update) {
              assertSidecarOutputIsConsistent(task, update)
              consecutivePollErrors = 0
              this.applyUpdate(terminalId, update)
              if (task.displayMode === 'synthetic-transcript') {
                if (task.captureBoundaryState !== 'sealed') {
                  await this.waitForOutputQuiescence(terminalId, taskId)
                }
              } else {
                await this.waitForPromptSync(terminalId, taskId, update.cwd)
              }
              if (!isCurrentTask()) {
                return
              }
              completion.finish(
                terminalId,
                update.exitCode,
                update.outcomeKnown === false || update.exitCode === undefined
              )
              return
            }
            consecutivePollErrors = 0
          } catch {
            if (!isCurrentTask()) {
              return
            }
            consecutivePollErrors += 1
            if (consecutivePollErrors >= timings.trackingMaxConsecutiveErrors) {
              completion.failActiveCommandDueToTrackingLoss(terminalId)
              return
            }
          }

          await new Promise((resolve) => setTimeout(resolve, timings.trackingPollIntervalMs))
        }
      } finally {
        if (run.trackingWatcher === watcher) {
          run.trackingWatcher = undefined
        }
      }
    }

    void poll()
  }

  private applyUpdate(
    terminalId: string,
    update: TerminalCommandTrackingUpdate
  ): void {
    if (update.mode !== 'windows-powershell-sidecar') {
      return
    }
    const { terminals, metadata, shell, windowsPrompts, commandTasks } = this.deps
    const activeTask = commandTasks.getActiveTask(terminalId)
    if (activeTask) {
      if (update.output !== undefined) {
        activeTask.capturedOutput = update.output
      }
      if (update.outputObservedUtf8Bytes !== undefined) {
        activeTask.capturedOutputObservedUtf8Bytes = update.outputObservedUtf8Bytes
      }
      if (update.outputRetainedUtf8Bytes !== undefined) {
        activeTask.capturedOutputRetainedUtf8Bytes = update.outputRetainedUtf8Bytes
      }
      activeTask.capturedOutputTruncated = update.outputTruncated === true
      activeTask.capturedOutputCaptureFailed =
        update.outputCaptureFailed === true
    }
    if (activeTask?.completionTracking) {
      windowsPrompts.rememberBaseline(
        terminalId,
        activeTask.completionTracking,
        update.sequence
      )
    }
    // Sidecar completion follows the same rule as OSC: stdin may have been
    // consumed by this task, so do not gate release on an input revision.
    // A separately tracked manual submission still owns its own watcher.
    if (!windowsPrompts.hasManualWatcher(terminalId)) {
      shell.setInputState(terminalId, 'idle')
    }
    if (!update.cwd && !update.homeDir) return
    const terminal = terminals.get(terminalId)
    if (!terminal) return
    metadata.applyShellDirectories(terminal, update)
    metadata.hydrate(terminalId)
  }

  private async waitForOutputQuiescence(
    terminalId: string,
    taskId: string
  ): Promise<void> {
    const { commandTasks, timings } = this.deps
    const deadline = Date.now() + timings.syntheticOutputMaxWaitMs
    while (true) {
      const task = commandTasks.getRun(terminalId, taskId)?.task
      if (!task || task.status !== 'running') {
        return
      }

      const lastOutputAtMs = task.lastOutputAtMs || task.startTime
      if (Date.now() - lastOutputAtMs >= timings.syntheticOutputQuietWindowMs) {
        return
      }
      if (Date.now() >= deadline) {
        // Protocol completion and the sidecar file are authoritative. Visual
        // output from an unrelated background writer must not keep the agent
        // command gate occupied forever.
        return
      }

      await new Promise((resolve) => setTimeout(resolve, 25))
    }
  }

  private async waitForPromptSync(
    terminalId: string,
    taskId: string,
    cwd?: string
  ): Promise<void> {
    const { screens, commandTasks, timings } = this.deps
    const deadline = Date.now() + timings.promptSyncTimeoutMs
    while (true) {
      if (commandTasks.getActiveTaskId(terminalId) !== taskId) {
        return
      }
      if (screens.isWindowsPromptRendered(terminalId, cwd)) {
        return
      }
      if (Date.now() >= deadline) {
        return
      }
      await new Promise((resolve) =>
        setTimeout(resolve, timings.promptSyncPollIntervalMs)
      )
    }
  }
}

const assertSidecarOutputIsConsistent = (
  task: CommandTask,
  update: TerminalCommandTrackingUpdate
): void => {
  if (task.displayMode !== 'synthetic-transcript') {
    return
  }
  if (
    task.completionTracking?.expectedRequestId &&
    update.requestId !== task.completionTracking.expectedRequestId
  ) {
    throw new Error('Windows sidecar completion does not match its task request identity.')
  }
  if (
    update.output === undefined &&
    (update.outputCaptureFailed !== true ||
      update.outputRetainedUtf8Bytes !== 0)
  ) {
    throw new Error('Windows sidecar completion arrived without its task output file.')
  }
  if (update.output === undefined) {
    return
  }
  if (update.outputRetainedUtf8Bytes === undefined) {
    throw new Error('Windows sidecar completion arrived without its retained output length.')
  }
  if (
    Buffer.byteLength(update.output, 'utf8') !== update.outputRetainedUtf8Bytes
  ) {
    throw new Error('Windows sidecar output length does not match its completion marker.')
  }
  if (
    update.outputObservedUtf8Bytes !== undefined &&
    update.outputRetainedUtf8Bytes > update.outputObservedUtf8Bytes
  ) {
    throw new Error('Windows sidecar retained output exceeds its observed output length.')
  }
  if (
    update.outputTruncated !== true &&
    update.outputCaptureFailed !== true &&
    update.outputObservedUtf8Bytes !== undefined &&
    update.outputRetainedUtf8Bytes !== update.outputObservedUtf8Bytes
  ) {
    throw new Error('Windows sidecar reported silent output loss.')
  }
}
