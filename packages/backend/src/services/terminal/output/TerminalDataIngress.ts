import type { TerminalTab } from '../../../types'
import type { SSHBackend } from '../../SSHBackend'
import type { CommandCompletion } from '../commands/CommandCompletion'
import type { CommandStartGate } from '../commands/CommandStartGate'
import type { CommandTaskStore } from '../commands/CommandTaskStore'
import { settleTabConnectionStatus } from '../connectionStatus'
import type { TerminalBackendRegistry } from '../runtime/TerminalBackendRegistry'
import type { TerminalEventPublisher } from '../runtime/TerminalEventPublisher'
import type { TerminalRegistry } from '../runtime/TerminalRegistry'
import type { TerminalRuntimeMetadata } from '../runtime/TerminalRuntimeMetadata'
import type { ShellSessionState } from '../shell/ShellSessionState'
import type { ShellStreamProcessor } from '../shell/ShellStreamProcessor'
import type { UnixDispatchEcho } from '../shell/UnixDispatchEcho'
import type { WindowsPromptTracker } from '../shell/WindowsPromptTracker'
import type { PseudoconsoleAligner } from './PseudoconsoleAligner'
import type { TerminalOutputPipeline } from './TerminalOutputPipeline'
import type { TerminalScreenStore } from './TerminalScreenStore'

interface TerminalDataIngressDependencies {
  terminals: TerminalRegistry
  backends: TerminalBackendRegistry
  events: TerminalEventPublisher
  metadata: TerminalRuntimeMetadata
  screens: TerminalScreenStore
  output: TerminalOutputPipeline
  pseudoconsole: PseudoconsoleAligner
  shell: ShellSessionState
  shellStream: ShellStreamProcessor
  unixEcho: UnixDispatchEcho
  windowsPrompts: WindowsPromptTracker
  commandStarts: CommandStartGate
  commandTasks: CommandTaskStore
  completion: CommandCompletion
}

/** Takes one chunk from a bound backend process through every stage in order. */
export class TerminalDataIngress {
  constructor(private readonly deps: TerminalDataIngressDependencies) {}

  receive(
    terminalId: string,
    rawData: string,
    isCurrentRuntime: () => boolean
  ): void {
    const { terminals, screens, output, pseudoconsole, shellStream, completion } =
      this.deps
    const data = output.stripRestoredClear(terminalId, rawData)
    const tab = terminals.get(terminalId)
    if (tab) this.refreshTabState(tab)
    if (data && !tab?.isInitializing) {
      pseudoconsole.observeOutput(terminalId, data)
    }

    const suppressRawDisplay = this.shouldSuppressRawDisplay(terminalId)
    const hasScreen = screens.getHeadless(terminalId) !== undefined
    let writeSequence = 0
    let screenData = ''
    if (!suppressRawDisplay && hasScreen && data) {
      writeSequence = output.reserveScreenWrite(terminalId)
      screenData = data
    }

    // Process OSC markers and strip markers from visual output
    const visibleData = shellStream.process(terminalId, data, writeSequence)
    if (suppressRawDisplay && hasScreen && visibleData) {
      writeSequence = output.reserveScreenWrite(terminalId)
      screenData = visibleData
    }
    output.deliver(terminalId, {
      visibleData,
      screenData,
      writeSequence,
      sourceCost: data.length,
      isCurrentRuntime,
      onScreenFlushed: () => completion.tryFinishAfterScreenFlush(terminalId),
    })
    this.confirmPowerShellPrompt(terminalId)
  }

  /** Sync initialization state and remote OS */
  private refreshTabState(tab: TerminalTab): void {
    const { events, metadata } = this.deps
    const initializationChanged =
      tab.isInitializing === true && this.updateInitialization(tab)
    if (metadata.hydrate(tab.id) || initializationChanged) {
      events.publishTabsChanged()
    }
  }

  private updateInitialization(tab: TerminalTab): boolean {
    if (tab.type !== 'ssh') {
      // For local silence mode, first meaningful output means shell is ready.
      tab.isInitializing = false
      tab.runtimeState = 'ready'
      // Must precede this first visible chunk of the new runtime.
      this.deps.pseudoconsole.handOverViewport(tab.id, { newRuntime: true })
      return true
    }
    const backend = this.deps.backends.get('ssh') as SSHBackend
    const initState = backend.getInitializationState(tab.ptyId)
    if (initState === 'ready') {
      tab.isInitializing = false
      tab.runtimeState = 'ready'
      settleTabConnectionStatus(tab, 'ready')
      return true
    }
    if (initState === 'failed') {
      tab.isInitializing = false
      tab.runtimeState = 'exited'
      tab.lastExitCode = -1
      settleTabConnectionStatus(tab, 'failed')
      return true
    }
    return false
  }

  private shouldSuppressRawDisplay(terminalId: string): boolean {
    const { unixEcho, commandTasks } = this.deps
    return (
      commandTasks.getActiveTask(terminalId)?.displayMode === 'synthetic-transcript' ||
      unixEcho.isSuppressing(terminalId)
    )
  }

  /**
   * The in-band PowerShell fallback settles through its OSC marker. A
   * sidecar runtime returns a verified out-of-band baseline here.
   */
  private confirmPowerShellPrompt(terminalId: string): void {
    const { terminals, backends, shell, windowsPrompts, commandStarts, commandTasks } =
      this.deps
    const terminal = terminals.get(terminalId)
    if (
      terminal !== undefined &&
      backends.usesPowerShellCommandLifecycle(terminal) &&
      terminal.runtimeState === 'ready' &&
      !commandTasks.hasActiveRun(terminalId) &&
      !commandStarts.has(terminalId) &&
      shell.getInputState(terminalId) !== 'idle'
    ) {
      windowsPrompts.confirmIdleFromBaseline(terminalId)
    }
  }
}
