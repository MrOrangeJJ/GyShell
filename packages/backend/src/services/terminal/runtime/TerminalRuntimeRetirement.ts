import type {
  ConnectionType,
  TerminalConfig,
  TerminalTab,
} from '../../../types'
import type { CommandCompletion } from '../commands/CommandCompletion'
import type { CommandStartGate } from '../commands/CommandStartGate'
import type { CommandTaskStore } from '../commands/CommandTaskStore'
import { settleTabConnectionStatus } from '../connectionStatus'
import type { PseudoconsoleAligner } from '../output/PseudoconsoleAligner'
import type { TerminalOutputPipeline } from '../output/TerminalOutputPipeline'
import type { TerminalScreenStore } from '../output/TerminalScreenStore'
import type { TerminalPersistenceCoordinator } from '../persistence/TerminalPersistenceCoordinator'
import type { ShellStreamProcessor } from '../shell/ShellStreamProcessor'
import type { TerminalActivityTracker } from '../shell/TerminalActivityTracker'
import type { TerminalBackendRegistry } from './TerminalBackendRegistry'
import type { TerminalEventPublisher } from './TerminalEventPublisher'
import type { TerminalLifecycleCoordinator } from './TerminalLifecycleCoordinator'
import type { TerminalRegistry } from './TerminalRegistry'
import type { TerminalRuntimeGuard } from './terminalRuntimeTypes'
import type { TerminalStateOwner } from './terminalStateOwner'

export type TerminalClosedListener = (terminalId: string) => void

/** Names one bound backend process, so a late callback cannot hit its successor. */
export interface BoundRuntime {
  ptyId: string
  runtimeGeneration: number
  /** Left out where GyShell ends the shell itself. */
  startedAt?: number
}

/**
 * A local shell that ends sooner would end again, and be started again, without end. With the ConPTY of Windows,
 * node-pty waits a second for the last output before it reports the end.
 */
const MIN_SHELL_LIFE_MS = process.platform === 'win32' ? 2_000 : 1_000

interface TerminalRuntimeRetirementDependencies {
  terminals: TerminalRegistry
  backends: TerminalBackendRegistry
  events: TerminalEventPublisher
  lifecycle: TerminalLifecycleCoordinator
  persistence: TerminalPersistenceCoordinator
  screens: TerminalScreenStore
  output: TerminalOutputPipeline
  pseudoconsole: PseudoconsoleAligner
  shellStream: ShellStreamProcessor
  activities: TerminalActivityTracker
  commandStarts: CommandStartGate
  commandTasks: CommandTaskStore
  completion: CommandCompletion
  /** Every module that keeps state per terminal id. */
  stateOwners: readonly TerminalStateOwner[]
  /** A local shell that ends by itself is replaced in the same tab. */
  restartLocalRuntime: (
    terminalId: string,
    exitCode: number,
    outputDrain: Promise<void>
  ) => void
}

/** GyShell starts PowerShell without its profile, so there is no startup file to look at on Windows. */
const SHORT_LIFE_ADVICE =
  process.platform === 'win32'
    ? 'Close this tab and open a new one.'
    : 'If you did not end it yourself, look at its startup files, for example ~/.zshrc or ~/.bashrc.\r\n' +
      'Then close this tab and open a new one.'

const describeShortLife = (exitCode: number): string =>
  `\r\n\x1b[33mThe shell ended right after its start, with exit code ${exitCode}, and was not started again.\r\n` +
  `${SHORT_LIFE_ADVICE}\x1b[0m\r\n`

/**
 * Ends runtimes and tabs.
 *
 * Steps whose order matters are written out. Everything else per-terminal goes
 * through the one `stateOwners` list: `retireRuntime` when a process is gone,
 * `disposeTerminal` when the tab is.
 */
export class TerminalRuntimeRetirement {
  /** Ids whose backend is being stopped right now; set only synchronously. */
  private readonly stoppingTerminalIds = new Set<string>()
  private readonly closedListeners = new Set<TerminalClosedListener>()

  constructor(private readonly deps: TerminalRuntimeRetirementDependencies) {}

  onTerminalClosed(listener: TerminalClosedListener): () => void {
    this.closedListeners.add(listener)
    return () => {
      this.closedListeners.delete(listener)
    }
  }

  handleExit(terminalId: string, code: number, runtime: BoundRuntime): void {
    const {
      terminals, events, persistence, screens, output, pseudoconsole, shellStream, activities, commandStarts, completion, stateOwners,
    } = this.deps
    const tab = terminals.get(terminalId)
    if (
      !tab ||
      tab.ptyId !== runtime.ptyId ||
      terminals.getRuntimeGeneration(terminalId) !== runtime.runtimeGeneration
    ) {
      return
    }
    const endsByItself =
      tab.type === 'local' &&
      tab.runtimeState !== 'exited' &&
      !this.stoppingTerminalIds.has(terminalId)
    const hasLived = Date.now() - (runtime.startedAt ?? 0) >= MIN_SHELL_LIFE_MS
    // what the shell itself has printed: the message below is not a part of its last command
    const endOffset = screens.getCurrentOffset(terminalId)
    if (endsByItself && !hasLived) {
      // While the runtime is the current one and its output is not being drained: later it would reach neither the
      // window nor, now and then, the screen.
      output.appendSyntheticDisplayData(terminalId, describeShortLife(code))
    }
    settleTabConnectionStatus(tab, 'failed')
    pseudoconsole.retireRuntime(terminalId)
    // Fence before any asynchronous drain or restart.
    terminals.fenceExitedRuntime(terminalId)
    commandStarts.cancel(terminalId)
    const outputDrain = output.drainExitedRuntime(terminalId)
    shellStream.flushOnRuntimeExit(terminalId)
    activities.finishManualCommand(terminalId, undefined, {
      outcomeUnknown: true,
      endOffset
    })
    completion.settleOnRuntimeExit(terminalId, tab, code, endOffset)
    for (const owner of stateOwners) owner.retireRuntime(terminalId)

    // UI lifecycle is user-driven. Do not auto-remove tab metadata on backend exit.
    // We only update runtime state and keep captured output until user closes the tab.
    if (endsByItself && hasLived) {
      this.deps.restartLocalRuntime(terminalId, code, outputDrain)
      return
    }
    tab.isInitializing = false
    tab.runtimeState = 'exited'
    tab.lastExitCode = typeof code === 'number' ? code : -1
    terminals.setConfig(terminalId, {
      ...terminals.getConfig(terminalId),
      title: tab.title,
      cols: tab.cols,
      rows: tab.rows
    } as TerminalConfig)

    events.send('terminal:exit', { terminalId, code })
    events.publishTabsChanged()
    persistence.scheduleTabStateSave()
  }

  /** Stop a runtime whose output can no longer be shown consistently. */
  handleOutputFailure(
    terminalId: string,
    terminalType: ConnectionType,
    runtime: BoundRuntime,
    error: Error
  ): void {
    const { backends, output } = this.deps
    if (!output.recordFailure(terminalId, runtime.runtimeGeneration, error)) return
    runtime.startedAt = undefined
    try {
      backends.get(terminalType).kill(runtime.ptyId)
    } catch (killError) {
      console.error(
        `[TerminalService] Failed to stop output-corrupted runtime ${terminalId}:`,
        killError
      )
      this.handleExit(terminalId, -1, runtime)
    }
  }

  /**
   * Take a runtime out of use because its shell may hold a command that nobody
   * tracks any more. Returns false when it is no longer the current runtime.
   */
  quarantineRuntime(
    terminalId: string,
    ptyId: string,
    runtimeGeneration: number | undefined
  ): boolean {
    const { terminals, backends } = this.deps
    const terminal = terminals.get(terminalId)
    if (
      !terminal ||
      typeof runtimeGeneration !== 'number' ||
      !Number.isSafeInteger(runtimeGeneration) ||
      runtimeGeneration < 1 ||
      !terminals.isCurrentReadyRuntime(
        terminalId,
        ptyId,
        runtimeGeneration
      )
    ) {
      return false
    }

    // Make the tab non-writable before any cleanup callback can fail. Then
    // retire and clean the runtime synchronously before asking the backend to
    // stop it. Exit callbacks may be delayed, omitted, or triggered
    // reentrantly by kill(); none of those cases may leave the old lease or
    // its prompt/input reservations active.
    terminal.isInitializing = false
    terminal.runtimeState = 'exited'
    terminal.lastExitCode = -1
    this.stoppingTerminalIds.add(terminalId)
    try {
      this.handleExit(terminalId, -1, { ptyId, runtimeGeneration })
      backends.get(terminal.type).kill(ptyId)
    } catch {
      // handleExit has already retired the runtime. It remains non-writable
      // even if backend termination cannot be confirmed.
    } finally {
      this.stoppingTerminalIds.delete(terminalId)
    }
    return true
  }

  close(terminalId: string, runtimeGuard?: TerminalRuntimeGuard): void {
    const { terminals, events, lifecycle, persistence, output } = this.deps
    // Guard admission must precede every state mutation. A stale Agent close
    // must not erase pending geometry or fence a same-ID replacement.
    const terminal = runtimeGuard
      ? terminals.getOrThrow(terminalId, runtimeGuard)
      : terminals.get(terminalId)
    // An explicit close also forgets a persisted record that failed to
    // restore and therefore has no live terminal object to remove.
    persistence.forgetPendingRecord(terminalId)
    terminals.discardPendingResize(terminalId)
    output.forgetRestoredClear(terminalId)
    // Synchronously fence every queued or in-flight spawn for this public ID.
    // A stale spawn is stopped before any later create/reconnect can run.
    lifecycle.invalidate(terminalId)
    if (terminal) {
      this.closeTab(terminal)
    }
    persistence.purgeClosedTerminal(terminalId)
    events.publishTabsChanged()
    persistence.scheduleTabStateSave()
    lifecycle.tryRelease(terminalId)
  }

  private closeTab(terminal: TerminalTab): void {
    const {
      terminals, backends, lifecycle, screens, output, activities, commandTasks, completion, stateOwners,
    } = this.deps
    const { id: terminalId, ptyId } = terminal
    const backend = backends.get(terminal.type)
    const closingCommand = completion.beginClose(terminalId, terminal)
    this.stoppingTerminalIds.add(terminalId)
    try {
      backend.kill(ptyId)
      lifecycle.forgetUnboundRuntime(terminalId, terminal.type, ptyId)
    } catch (error) {
      closingCommand?.resume()
      throw error
    } finally {
      this.stoppingTerminalIds.delete(terminalId)
    }

    output.stopFlow(terminalId)
    // Still needs the output offset of the open tab.
    activities.finishManualCommand(terminalId, undefined, {
      outcomeUnknown: true
    })
    // The running command is settled against a closed tab: finalizing it must
    // no longer find a screen, a visible prompt, or an output offset.
    screens.disposeTerminal(terminalId)
    terminals.disposeTerminal(terminalId)
    closingCommand?.settle()
    const closedTasks = commandTasks.detachTasks(terminalId)
    for (const owner of stateOwners) owner.disposeTerminal(terminalId)

    this.notifyClosed(terminalId)
    closingCommand?.notify()
    // The callbacks above may still read the full command records.
    for (const task of closedTasks) commandTasks.compact(task)
    commandTasks.enforceRetention()
  }

  private notifyClosed(terminalId: string): void {
    for (const listener of this.closedListeners) {
      try {
        listener(terminalId)
      } catch (error) {
        console.warn(`[TerminalService] terminal close listener failed for ${terminalId}:`, error)
      }
    }
  }
}
