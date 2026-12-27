import {
  isLocalConnectionConfig,
  isSshConnectionConfig,
  type ConnectionType,
  type TerminalBackendStatusEvent,
  type TerminalConfig,
  type TerminalTab,
} from '../../../types'
import { reduceConnectionStatus } from '../connectionStatus'
import type { PseudoconsoleAligner } from '../output/PseudoconsoleAligner'
import type { TerminalDataIngress } from '../output/TerminalDataIngress'
import type { TerminalOutputPipeline } from '../output/TerminalOutputPipeline'
import type { TerminalScreenStore } from '../output/TerminalScreenStore'
import type { TerminalHistoryRestorer } from '../persistence/TerminalHistoryRestorer'
import type { TerminalPersistenceCoordinator } from '../persistence/TerminalPersistenceCoordinator'
import type { ShellSessionState } from '../shell/ShellSessionState'
import type { TerminalActivityTracker } from '../shell/TerminalActivityTracker'
import type { TerminalInputState } from '../shell/TerminalInputState'
import type { UnixDispatchEcho } from '../shell/UnixDispatchEcho'
import type { WindowsPromptTracker } from '../shell/WindowsPromptTracker'
import { resolveTerminalConnectionCapabilities } from '../terminalConnectionSupport'
import type { TerminalBackendRegistry } from './TerminalBackendRegistry'
import {
  mergeTerminalConfigForIdempotent,
  normalizeTerminalConfigForRuntime,
} from './terminalConfigNormalization'
import type { TerminalEventPublisher } from './TerminalEventPublisher'
import type { TerminalLifecycleCoordinator } from './TerminalLifecycleCoordinator'
import type { TerminalRegistry } from './TerminalRegistry'
import type { TerminalRuntimeMetadata } from './TerminalRuntimeMetadata'
import type { BoundRuntime, TerminalRuntimeRetirement } from './TerminalRuntimeRetirement'
import {
  TerminalRuntimeChangedError,
  type TerminalCreationRuntime,
  type TerminalRuntimeGuard,
} from './terminalRuntimeTypes'

const BANNER_DELAY_MS = 500
// ANSI Shadow font for "GyShell"
// Using \x1b[36m for Cyan color
const BANNER = `\r\n\x1b[36m  ____         ____  _          _ _ \r\n / ___|_   _  / ___|| |__   ___| | |\r\n| |  _| | | | \\___ \\| '_ \\ / _ \\ | |\r\n| |_| | |_| |  ___) | | | |  __/ | |\r\n \\____|\\__, | |____/|_| |_|\\___|_|_|\r\n       |___/                        \x1b[0m\r\n`

interface TerminalRuntimeLauncherDependencies {
  terminals: TerminalRegistry
  backends: TerminalBackendRegistry
  events: TerminalEventPublisher
  lifecycle: TerminalLifecycleCoordinator
  metadata: TerminalRuntimeMetadata
  persistence: TerminalPersistenceCoordinator
  history: TerminalHistoryRestorer
  screens: TerminalScreenStore
  output: TerminalOutputPipeline
  pseudoconsole: PseudoconsoleAligner
  ingress: TerminalDataIngress
  shell: ShellSessionState
  inputState: TerminalInputState
  unixEcho: UnixDispatchEcho
  windowsPrompts: WindowsPromptTracker
  activities: TerminalActivityTracker
  retirement: Pick<
    TerminalRuntimeRetirement,
    'handleExit' | 'handleOutputFailure'
  >
}

/**
 * Creates tabs and gives them backend processes: first start, SSH reconnect, and
 * restart of a local shell. Each runs alone per terminal id, and a process that
 * was overtaken by a close is stopped instead of bound.
 */
export class TerminalRuntimeLauncher {
  constructor(private readonly deps: TerminalRuntimeLauncherDependencies) {}

  async createTerminal(rawConfig: TerminalConfig): Promise<TerminalTab> {
    const normalizedConfig = normalizeTerminalConfigForRuntime(rawConfig)
    const terminal = await this.deps.lifecycle.runOperation(
      normalizedConfig.id,
      async (expectedEpoch) =>
        await this.createWithinLifecycle(
          normalizedConfig,
          expectedEpoch
        )
    )
    this.deps.persistence.forgetPendingRecord(normalizedConfig.id)
    return terminal
  }

  async createTerminalWithRuntimeGuard(
    rawConfig: TerminalConfig
  ): Promise<TerminalCreationRuntime> {
    const normalizedConfig = normalizeTerminalConfigForRuntime(rawConfig)
    const runtime = await this.deps.lifecycle.runOperation(
      normalizedConfig.id,
      async (expectedEpoch) => {
        const terminal = await this.createWithinLifecycle(
          normalizedConfig,
          expectedEpoch
        )
        const runtimeGuard = this.deps.terminals.createRuntimeGuard(terminal.id)
        if (
          runtimeGuard.expectedTerminal !== terminal ||
          runtimeGuard.expectedPtyId !== terminal.ptyId
        ) {
          throw new TerminalRuntimeChangedError(
            terminal.id,
            false,
            'terminal creation lease capture'
          )
        }
        return Object.freeze({ terminal, runtimeGuard })
      }
    )
    this.deps.persistence.forgetPendingRecord(normalizedConfig.id)
    return runtime
  }

  async reconnectTerminal(
    terminalId: string,
    runtimeGuard?: TerminalRuntimeGuard
  ): Promise<TerminalTab> {
    return await this.deps.lifecycle.runOperation(
      terminalId,
      async (expectedEpoch) =>
        await this.reconnectWithinLifecycle(
          terminalId,
          expectedEpoch,
          runtimeGuard
        )
    )
  }

  /** Give the tab of an exited local shell a new one, once its output is drained. */
  restartLocalRuntime(
    terminalId: string,
    exitCode: number,
    outputDrain: Promise<void>
  ): Promise<void> {
    const { terminals, lifecycle } = this.deps
    const tab = terminals.get(terminalId)
    const existingConfig = terminals.getConfig(terminalId)
    if (!tab || !existingConfig || !isLocalConnectionConfig(existingConfig)) {
      return Promise.resolve()
    }

    const restartConfig = this.captureTabConfig(tab, existingConfig)

    // Enter the non-writable state synchronously. The spawn itself is queued
    // with all create/reconnect operations for this public terminal ID.
    this.enterInitializing(tab, restartConfig)

    return lifecycle.runOperation(
      terminalId,
      async (expectedEpoch) => {
        await outputDrain
        if (
          !lifecycle.isCurrent(terminalId, expectedEpoch) ||
          terminals.get(terminalId) !== tab ||
          tab.runtimeState !== 'initializing'
        ) {
          return
        }

        try {
          await this.respawn(tab, restartConfig, expectedEpoch, {
            operation: 'terminal restart binding',
            exitCodeOnFailure: typeof exitCode === 'number' ? exitCode : -1,
          })
        } catch {
          // The tab already shows that it has no running shell.
        }
      }
    )
  }

  private async createWithinLifecycle(
    rawConfig: TerminalConfig,
    expectedEpoch: number
  ): Promise<TerminalTab> {
    const { terminals, backends, events, lifecycle, metadata, persistence, history, screens } =
      this.deps
    let config = normalizeTerminalConfigForRuntime(rawConfig)
    const terminalId = config.id
    if (!lifecycle.isCurrent(terminalId, expectedEpoch)) {
      throw new TerminalRuntimeChangedError(
        terminalId,
        false,
        'terminal creation admission'
      )
    }
    const pendingResize = terminals.takePendingResize(terminalId)
    if (pendingResize) {
      config = normalizeTerminalConfigForRuntime({
        ...config,
        cols: pendingResize.cols,
        rows: pendingResize.rows
      } as TerminalConfig)
    }
    // Idempotent: renderer may call createTab more than once (dev reload / re-mount).
    const existing = terminals.get(terminalId)
    if (existing) {
      return this.remount(existing, config, expectedEpoch, Boolean(pendingResize))
    }

    const reservedTitle = terminals.reserveUniqueTitle(config.title, terminalId)
    config = normalizeTerminalConfigForRuntime({
      ...config,
      title: reservedTitle
    } as TerminalConfig)

    let ptyId: string
    const spawnToken = lifecycle.beginSpawn(terminalId)
    try {
      ptyId = await backends.get(config.type).spawn(config)
      config = this.admitSpawnedRuntime(
        config,
        ptyId,
        expectedEpoch,
        'terminal creation binding'
      )
    } catch (error) {
      terminals.releaseReservedTitle(terminalId, reservedTitle)
      throw error
    } finally {
      lifecycle.finishSpawn(terminalId, spawnToken)
    }

    const needsInitializationSilence =
      backends.needsInitializationSilence(config, ptyId)
    const tab: TerminalTab = {
      id: terminalId,
      ptyId,
      title: config.title,
      cols: config.cols,
      rows: config.rows,
      type: config.type,
      capabilities: resolveTerminalConnectionCapabilities(config),
      isInitializing: needsInitializationSilence,
      runtimeState: needsInitializationSilence ? 'initializing' : 'ready'
    }

    terminals.add(tab, config)
    terminals.releaseReservedTitle(terminalId, reservedTitle)
    const headless = screens.open(terminalId, config.cols, config.rows)
    const restoredHistoryAvailable = await history.restore(
      terminalId,
      config.type,
      headless,
      expectedEpoch,
    )
    if (
      !lifecycle.isCurrent(terminalId, expectedEpoch) ||
      terminals.get(terminalId) !== tab
    ) {
      throw new TerminalRuntimeChangedError(terminalId, false, 'terminal restore binding')
    }
    const isPrimaryLocal =
      config.type === 'local' && terminals.claimPrimaryLocal(terminalId)

    this.bindRuntime(terminalId, config.type, ptyId)

    metadata.hydrate(terminalId)

    if (isPrimaryLocal && !restoredHistoryAvailable) {
      this.printBanner(terminalId, terminals.createRuntimeGuard(terminalId))
    }

    events.publishTabsChanged()
    persistence.scheduleTabStateSave()

    return tab
  }

  /** The tab exists already: apply what the caller asked for to it. */
  private remount(
    existing: TerminalTab,
    requestedConfig: TerminalConfig,
    expectedEpoch: number,
    hadPendingResize: boolean
  ): TerminalTab {
    const { terminals, backends, events, lifecycle, metadata, persistence, screens } =
      this.deps
    const terminalId = existing.id
    const config = normalizeTerminalConfigForRuntime({
      ...requestedConfig,
      title: terminals.resolveUniqueTitle(requestedConfig.title, terminalId)
    } as TerminalConfig)
    const existingConfig = terminals.getConfig(terminalId)
    const mergedConfig = existingConfig
      ? mergeTerminalConfigForIdempotent(existingConfig, config)
      : config
    const shouldResizeBackend =
      existing.cols !== mergedConfig.cols ||
      existing.rows !== mergedConfig.rows ||
      hadPendingResize

    if (shouldResizeBackend) {
      const backend = backends.get(existing.type)
      backend.resize(existing.ptyId, mergedConfig.cols, mergedConfig.rows)
    }
    if (
      !lifecycle.isCurrent(terminalId, expectedEpoch) ||
      terminals.get(terminalId) !== existing
    ) {
      throw new TerminalRuntimeChangedError(
        terminalId,
        shouldResizeBackend,
        'terminal remount update',
        { operationWasDispatched: shouldResizeBackend }
      )
    }

    screens.resize(terminalId, mergedConfig.cols, mergedConfig.rows)

    // Commit visible metadata only after the backend resize remains bound to
    // the same lifecycle epoch and terminal object.
    existing.cols = mergedConfig.cols
    existing.rows = mergedConfig.rows
    existing.title = mergedConfig.title
    existing.capabilities = resolveTerminalConnectionCapabilities(mergedConfig)
    terminals.setConfig(terminalId, mergedConfig)
    persistence.scheduleTabStateSave()

    if (metadata.hydrate(terminalId)) {
      events.publishTabsChanged()
    }

    return existing
  }

  private async reconnectWithinLifecycle(
    terminalId: string,
    expectedEpoch: number,
    runtimeGuard?: TerminalRuntimeGuard
  ): Promise<TerminalTab> {
    const { terminals, backends, lifecycle, output } = this.deps
    if (!lifecycle.isCurrent(terminalId, expectedEpoch)) {
      throw new TerminalRuntimeChangedError(
        terminalId,
        false,
        'terminal reconnect admission'
      )
    }
    const tab = terminals.getOrThrow(terminalId, runtimeGuard)
    if (tab.type !== 'ssh') {
      throw new Error(`Terminal ${terminalId} is not a remote SSH terminal`)
    }
    if (tab.runtimeState !== 'exited') {
      throw new Error(`Terminal ${terminalId} is not disconnected`)
    }

    const existingConfig = terminals.getConfig(terminalId)
    if (!existingConfig || !isSshConnectionConfig(existingConfig)) {
      throw new Error(
        `Terminal ${terminalId} does not have a reconnectable SSH config`
      )
    }

    const backend = backends.get(tab.type)
    const isStillDisconnected = (): boolean =>
      lifecycle.isCurrent(terminalId, expectedEpoch) &&
      terminals.get(terminalId) === tab &&
      tab.runtimeState === 'exited'
    await output.getRetiringDrain(terminalId)
    if (runtimeGuard) {
      terminals.assertRuntimeGuard(
        runtimeGuard,
        'terminal reconnect preparation'
      )
    }
    if (!isStillDisconnected()) {
      throw new Error(`Terminal ${terminalId} changed while reconnecting`)
    }
    try {
      backend.kill(tab.ptyId)
    } catch {
      // The previous SSH runtime is normally already gone after exit.
    }
    if (!isStillDisconnected()) {
      throw new TerminalRuntimeChangedError(
        terminalId,
        false,
        'terminal reconnect preparation'
      )
    }

    const previousLastExitCode = tab.lastExitCode
    const reconnectConfig = this.captureTabConfig(tab, existingConfig)
    this.enterInitializing(tab, reconnectConfig)
    await this.respawn(tab, reconnectConfig, expectedEpoch, {
      operation: 'terminal reconnect binding',
      exitCodeOnFailure:
        typeof previousLastExitCode === 'number' ? previousLastExitCode : -1,
    })
    return tab
  }

  private captureTabConfig(
    tab: TerminalTab,
    config: TerminalConfig
  ): TerminalConfig {
    return normalizeTerminalConfigForRuntime({
      ...config,
      id: tab.id,
      title: tab.title,
      cols: tab.cols,
      rows: tab.rows
    } as TerminalConfig)
  }

  private enterInitializing(tab: TerminalTab, config: TerminalConfig): void {
    tab.isInitializing = true
    tab.runtimeState = 'initializing'
    tab.lastExitCode = undefined
    tab.connectionStatus = undefined
    tab.capabilities = resolveTerminalConnectionCapabilities(config)
    this.deps.terminals.setConfig(tab.id, config)
    this.deps.events.publishTabsChanged()
  }

  /** Start a new process for an existing tab; a failure leaves the tab exited. */
  private async respawn(
    tab: TerminalTab,
    config: TerminalConfig,
    expectedEpoch: number,
    attempt: { operation: string; exitCodeOnFailure: number }
  ): Promise<void> {
    const { terminals, backends, events, lifecycle, persistence } = this.deps
    const terminalId = tab.id
    const spawnToken = lifecycle.beginSpawn(terminalId)
    try {
      const ptyId = await backends.get(config.type).spawn(config)
      const nextConfig = this.admitSpawnedRuntime(
        config,
        ptyId,
        expectedEpoch,
        attempt.operation,
        () =>
          terminals.get(terminalId) === tab &&
          tab.runtimeState === 'initializing'
      )
      this.rebind(tab, nextConfig, ptyId)
    } catch (error) {
      if (
        lifecycle.isCurrent(terminalId, expectedEpoch) &&
        terminals.get(terminalId) === tab
      ) {
        tab.isInitializing = false
        tab.runtimeState = 'exited'
        tab.lastExitCode = attempt.exitCodeOnFailure
        events.publishTabsChanged()
        persistence.scheduleTabStateSave()
      }
      throw error
    } finally {
      lifecycle.finishSpawn(terminalId, spawnToken)
    }
  }

  /** Attach the new process to the retained tab, screen, and history. */
  private rebind(tab: TerminalTab, config: TerminalConfig, ptyId: string): void {
    const { terminals, backends, events, metadata, persistence, screens, output } =
      this.deps
    const terminalId = tab.id
    tab.ptyId = ptyId
    tab.title = config.title
    tab.cols = config.cols
    tab.rows = config.rows
    tab.type = config.type
    tab.capabilities = resolveTerminalConnectionCapabilities(config)
    tab.isInitializing = backends.needsInitializationSilence(config, ptyId)
    tab.runtimeState = tab.isInitializing ? 'initializing' : 'ready'
    tab.lastExitCode = undefined
    terminals.setConfig(terminalId, config)
    if (config.type === 'ssh') {
      // The host behind the same address may have changed.
      tab.remoteOs = undefined
      tab.systemInfo = undefined
      if (screens.getCurrentOffset(terminalId) > 0) {
        output.expectRestoredClear(terminalId)
      }
    }
    screens.resize(terminalId, config.cols, config.rows)

    this.bindRuntime(terminalId, config.type, ptyId)
    metadata.hydrate(terminalId)
    events.publishTabsChanged()
    persistence.scheduleTabStateSave()
  }

  /**
   * Prove that a spawned process may still be bound, and give it the geometry
   * requested meanwhile; otherwise stop it. The caller must bind it in the same
   * synchronous step, or a close could slip in between.
   */
  private admitSpawnedRuntime(
    config: TerminalConfig,
    ptyId: string,
    expectedEpoch: number,
    operation: string,
    isTabReady: () => boolean = () => true
  ): TerminalConfig {
    const { lifecycle } = this.deps
    try {
      const nextConfig = this.applyPendingResize(
        config,
        ptyId,
        expectedEpoch,
        operation
      )
      if (!lifecycle.isCurrent(config.id, expectedEpoch) || !isTabReady()) {
        throw new TerminalRuntimeChangedError(config.id, false, operation)
      }
      return nextConfig
    } catch (error) {
      lifecycle.stopUnboundRuntime(config.id, config.type, ptyId)
      throw error
    }
  }

  private applyPendingResize(
    config: TerminalConfig,
    ptyId: string,
    expectedEpoch: number,
    operation: string
  ): TerminalConfig {
    const { terminals, backends, lifecycle } = this.deps
    const terminalId = config.id
    let nextConfig = config
    while (true) {
      if (!lifecycle.isCurrent(terminalId, expectedEpoch)) {
        throw new TerminalRuntimeChangedError(terminalId, false, operation)
      }
      const pendingResize = terminals.takePendingResize(terminalId)
      if (!pendingResize) return nextConfig
      try {
        backends.get(config.type).resize(
          ptyId,
          pendingResize.cols,
          pendingResize.rows
        )
      } catch (error) {
        terminals.restorePendingResize(terminalId, pendingResize)
        throw error
      }
      nextConfig = normalizeTerminalConfigForRuntime({
        ...nextConfig,
        cols: pendingResize.cols,
        rows: pendingResize.rows
      } as TerminalConfig)
    }
  }

  private bindRuntime(
    terminalId: string,
    terminalType: ConnectionType,
    ptyId: string
  ): void {
    const {
      terminals, backends, output, ingress, shell, inputState, unixEcho, windowsPrompts, activities, retirement,
    } = this.deps
    // Input sent before this runtime was bound says nothing about its shell.
    windowsPrompts.retireRuntime(terminalId)
    inputState.resetSubmissionTracking(terminalId)
    activities.discardManualInputStart(terminalId)
    unixEcho.retireRuntime(terminalId)
    const runtime: BoundRuntime = {
      ptyId,
      runtimeGeneration: terminals.activateRuntime(terminalId),
      startedAt: Date.now(),
    }
    const backend = backends.get(terminalType)
    shell.synchronizeProtocol(terminalId, backend, ptyId)
    let runtimeExited = false
    const isCurrentRuntime = (): boolean =>
      !runtimeExited &&
      terminals.get(terminalId)?.ptyId === ptyId &&
      terminals.getRuntimeGeneration(terminalId) === runtime.runtimeGeneration
    const failOutput = (error: Error): void => {
      retirement.handleOutputFailure(terminalId, terminalType, runtime, error)
    }
    output.bindRuntime(terminalId, runtime.runtimeGeneration, {
      pause: () => {
        if (isCurrentRuntime()) backend.pauseOutput?.(ptyId)
      },
      resume: () => {
        if (isCurrentRuntime()) backend.resumeOutput?.(ptyId)
      },
      onFailure: failOutput,
    })
    backend.onData(ptyId, (data: string) => {
      if (!isCurrentRuntime()) return
      try {
        shell.synchronizeProtocol(terminalId, backend, ptyId)
        ingress.receive(terminalId, data, isCurrentRuntime)
      } catch (error) {
        failOutput(error instanceof Error ? error : new Error(String(error)))
      }
    })
    backend.onStatus?.(ptyId, (event) => {
      if (!isCurrentRuntime()) return
      this.recordConnectionStatus(terminalId, event)
    })
    backend.onExit(ptyId, (code: number) => {
      if (!isCurrentRuntime()) return
      runtimeExited = true
      retirement.handleExit(terminalId, code, runtime)
    })
  }

  /**
   * Connection status is transient runtime metadata: it is published with the
   * tab snapshot, never appended to the visible stream, and therefore never
   * persisted or restored.
   */
  private recordConnectionStatus(
    terminalId: string,
    event: TerminalBackendStatusEvent,
  ): void {
    const tab = this.deps.terminals.get(terminalId)
    if (!tab || !event?.text) return
    const next = reduceConnectionStatus(
      tab.connectionStatus,
      { ...event, at: Date.now() },
      tab.runtimeState === 'ready',
    )
    if (next === tab.connectionStatus) return
    tab.connectionStatus = next
    this.deps.events.publishTabsChanged()
  }

  private printBanner(
    terminalId: string,
    runtimeGuard: TerminalRuntimeGuard
  ): void {
    const { terminals, output, pseudoconsole } = this.deps
    // Small delay to ensure shell is ready. The timer is runtime-bound so an
    // old first-tab callback cannot write into a same-ID replacement.
    setTimeout(() => {
      let tab: TerminalTab
      try {
        tab = terminals.assertRuntimeGuard(runtimeGuard, 'terminal banner write')
      } catch {
        return
      }
      // Inject the banner directly into the local display state without
      // routing it through command-output capture.
      output.appendSyntheticDisplayData(terminalId, BANNER)
      // Once the shell is up the banner lands below the live prompt. Hand the
      // viewport back to ConPTY so the prompt is redrawn below the banner.
      if (!tab.isInitializing && tab.runtimeState === 'ready') {
        pseudoconsole.handOverViewport(terminalId, { newRuntime: false })
      }
    }, BANNER_DELAY_MS)
  }
}
