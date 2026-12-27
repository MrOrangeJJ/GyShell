import type {
  CommandResult,
  CommandTask,
  BackendSettings,
  FileStatInfo,
  FileSystemEntry,
  PeerFileTransferOptions,
  PeerFileTransferResult,
  TerminalCommandActivityContext,
  TerminalCommandShellFamily,
  TerminalConfig,
  TerminalExecOptions,
  TerminalTab,
} from '../types'
import type {
  TerminalActivitySnapshot,
  TerminalSessionBoundary,
} from '@gyshell/shared'
import { isSshConnectionConfig } from '../types'
import { NodePtyBackend } from './NodePtyBackend'
import { SSHBackend } from './SSHBackend'
import { escapeShellPathList } from './ShellUtility'
import { CommandAdmission } from './terminal/commands/CommandAdmission'
import { CommandCompletion } from './terminal/commands/CommandCompletion'
import { CommandExecutor } from './terminal/commands/CommandExecutor'
import { CommandStartGate } from './terminal/commands/CommandStartGate'
import { CommandTaskStore } from './terminal/commands/CommandTaskStore'
import { createDefaultCommandTimings } from './terminal/commands/commandTimings'
import { CommandTracking } from './terminal/commands/CommandTracking'
import { PromptFileIoQueue } from './terminal/commands/PromptFileIoQueue'
import { SyntheticCommandDisplay } from './terminal/commands/SyntheticCommandDisplay'
import { TerminalFileOperations } from './terminal/filesystem/TerminalFileOperations'
import { TerminalFilesystemAccess } from './terminal/filesystem/TerminalFilesystemAccess'
import { PseudoconsoleAligner } from './terminal/output/PseudoconsoleAligner'
import { TerminalDataIngress } from './terminal/output/TerminalDataIngress'
import { TerminalGeometry } from './terminal/output/TerminalGeometry'
import {
  TerminalOutputPipeline,
  type TerminalOutputSnapshot,
} from './terminal/output/TerminalOutputPipeline'
import {
  TerminalScreenStore,
  type TerminalScreenState,
} from './terminal/output/TerminalScreenStore'
import { TerminalHistoryRestorer } from './terminal/persistence/TerminalHistoryRestorer'
import { TerminalPersistenceCoordinator } from './terminal/persistence/TerminalPersistenceCoordinator'
import { TerminalBackendRegistry } from './terminal/runtime/TerminalBackendRegistry'
import {
  TerminalEventPublisher,
  type RawEventPublisher,
} from './terminal/runtime/TerminalEventPublisher'
import {
  buildRenderMetadata,
  resolveFileSystemIdentity,
  resolveMonitorIdentity,
  resolveTransferMachineIdentity,
} from './terminal/runtime/terminalIdentity'
import { TerminalLifecycleCoordinator } from './terminal/runtime/TerminalLifecycleCoordinator'
import {
  isTerminalWritable,
  TerminalRegistry,
} from './terminal/runtime/TerminalRegistry'
import { TerminalRuntimeLauncher } from './terminal/runtime/TerminalRuntimeLauncher'
import { TerminalRuntimeMetadata } from './terminal/runtime/TerminalRuntimeMetadata'
import {
  TerminalRuntimeRetirement,
  type TerminalClosedListener,
} from './terminal/runtime/TerminalRuntimeRetirement'
import type {
  CommandOutputSnapshot,
  RestoreTerminalResult,
  TerminalCreationRuntime,
  TerminalFilesystemRuntime,
  TerminalIdentityAccessOptions,
  TerminalMetadataAccessOptions,
  TerminalRenderMetadata,
  TerminalRuntimeGuard,
  TerminalRuntimeSnapshot,
} from './terminal/runtime/terminalRuntimeTypes'
import type { TerminalStateOwner } from './terminal/runtime/terminalStateOwner'
import { findSavedConnectionOfConfig } from './terminal/terminalConnectionSupport'
import {
  PromptInputInspector,
  type PromptInput,
} from './terminal/shell/PromptInputInspector'
import { PromptReturnWatch } from './terminal/shell/PromptReturnWatch'
import { ShellSessionState } from './terminal/shell/ShellSessionState'
import { ShellStreamProcessor } from './terminal/shell/ShellStreamProcessor'
import { TerminalActivityTracker } from './terminal/shell/TerminalActivityTracker'
import { TerminalInputState } from './terminal/shell/TerminalInputState'
import {
  TerminalInputWriter,
  type TerminalInputSequenceOptions,
} from './terminal/shell/TerminalInputWriter'
import { UnixDispatchEcho } from './terminal/shell/UnixDispatchEcho'
import { WindowsPromptTracker } from './terminal/shell/WindowsPromptTracker'
import type { TerminalPersistenceStore } from './terminal/TerminalPersistenceStore'
import type { TerminalStateStore } from './terminal/TerminalStateStore'

export {
  TerminalRuntimeChangedError,
  type CommandOutputSnapshot,
  type RestoreTerminalResult,
  type TerminalCreationRuntime,
  type TerminalFilesystemRuntime,
  type TerminalIdentityAccessOptions,
  type TerminalMetadataAccessOptions,
  type TerminalRenderMetadata,
  type TerminalRuntimeGuard,
  type TerminalRuntimeSnapshot,
  type TerminalRuntimeState,
  type TerminalShellInputState,
} from './terminal/runtime/terminalRuntimeTypes'
export type { TerminalScreenState } from './terminal/output/TerminalScreenStore'

interface TerminalServiceOptions {
  terminalStateStore?: TerminalStateStore | null
  terminalPersistenceStore?: TerminalPersistenceStore | null
  terminalHistoryEnabled?: boolean
  /** Where the keys of known SSH hosts are kept. Without it, only in memory. */
  sshKnownHostsPath?: string
}

/**
 * Public surface of the terminal subsystem. It builds the modules under
 * `terminal/` and forwards to them; it keeps no terminal state of its own.
 *
 * State per terminal id lives in the modules listed in `stateOwners`. Read
 * `terminal/runtime/terminalStateOwner.ts` before adding any.
 */
export class TerminalService {
  private readonly backends = new TerminalBackendRegistry()
  private readonly terminals = new TerminalRegistry()
  private readonly screens = new TerminalScreenStore()
  private readonly shell = new ShellSessionState()
  private readonly events = new TerminalEventPublisher(this.terminals)
  private readonly filesystem = new TerminalFilesystemAccess(
    this.terminals,
    this.backends
  )
  private readonly metadata = new TerminalRuntimeMetadata(
    this.terminals,
    this.backends,
    this.filesystem,
    this.events
  )
  private readonly files = new TerminalFileOperations(
    this.filesystem,
    this.metadata
  )
  private readonly persistence: TerminalPersistenceCoordinator
  private readonly commandTasks: CommandTaskStore
  private readonly activities: TerminalActivityTracker
  private readonly output: TerminalOutputPipeline
  private readonly admission: CommandAdmission
  private readonly input: TerminalInputWriter
  private readonly promptInput: PromptInputInspector
  private readonly geometry: TerminalGeometry
  private readonly executor: CommandExecutor
  private readonly retirement: TerminalRuntimeRetirement
  private readonly launcher: TerminalRuntimeLauncher

  constructor(options?: TerminalServiceOptions) {
    const { backends, terminals, screens, shell, events, metadata } = this
    backends.set('local', new NodePtyBackend())
    backends.set(
      'ssh',
      new SSHBackend({ knownHostsPath: options?.sshKnownHostsPath })
    )

    // State owners. All of them except the self-releasing operation queues
    // (lifecycle, promptFileIo) belong in `stateOwners` below.
    const timings = createDefaultCommandTimings()
    const lifecycle = new TerminalLifecycleCoordinator(terminals, backends)
    const promptFileIo = new PromptFileIoQueue()
    const inputState = new TerminalInputState()
    const unixEcho = new UnixDispatchEcho()
    const commandStarts = new CommandStartGate()
    const persistence = new TerminalPersistenceCoordinator(terminals, {
      terminalStateStore: options?.terminalStateStore ?? null,
      terminalPersistenceStore: options?.terminalPersistenceStore ?? null,
      historyEnabled: options?.terminalHistoryEnabled !== false,
    })
    const commandTasks = new CommandTaskStore(persistence)
    const activities = new TerminalActivityTracker(
      terminals,
      screens,
      persistence,
      events
    )
    const windowsPrompts = new WindowsPromptTracker({
      terminals, backends, shell, inputState, commandTasks, commandStarts, timings,
    })
    const output = new TerminalOutputPipeline({
      terminals, events, persistence, screens,
      // Renderer-only rows move the renderer cursor without moving ConPTY's.
      onDisplayOnlyAppend: (terminalId) =>
        pseudoconsole.scheduleRealign(terminalId),
    })
    const pseudoconsole = new PseudoconsoleAligner(
      terminals,
      backends,
      screens,
      output
    )
    const stateOwners: readonly TerminalStateOwner[] = [
      terminals, persistence, screens, output, pseudoconsole, shell, inputState,
      unixEcho, windowsPrompts, activities, commandStarts, commandTasks,
    ]

    // Behavior on top of that state.
    const promptReturn = new PromptReturnWatch({
      terminals, screens, shell, inputState, commandTasks,
    })
    const admission = new CommandAdmission(
      backends,
      shell,
      inputState,
      commandTasks,
      commandStarts
    )
    const input = new TerminalInputWriter({
      terminals, backends, screens, shell, inputState, promptReturn,
      activities, windowsPrompts, commandTasks, commandStarts, promptFileIo,
    })
    const syntheticDisplay = new SyntheticCommandDisplay(
      backends,
      screens,
      metadata,
      output
    )
    const completion = new CommandCompletion({
      terminals, backends, screens, output, shell, unixEcho, windowsPrompts,
      input, activities, commandTasks, syntheticDisplay,
    })
    const tracking = new CommandTracking({
      terminals, backends, screens, metadata, shell, windowsPrompts,
      commandTasks, completion, timings,
    })
    const shellStream = new ShellStreamProcessor({
      terminals, backends, metadata, screens, shell, inputState, promptReturn,
      unixEcho, windowsPrompts, activities, commandTasks, completion,
    })
    const ingress = new TerminalDataIngress({
      terminals, backends, events, metadata, screens, output, pseudoconsole,
      shell, shellStream, unixEcho, windowsPrompts, commandStarts, commandTasks,
      completion,
    })
    const retirement = new TerminalRuntimeRetirement({
      terminals, backends, events, lifecycle, persistence, screens, output,
      pseudoconsole, shellStream, activities, commandStarts, commandTasks,
      completion, stateOwners,
      restartLocalRuntime: (terminalId, exitCode, outputDrain) => {
        void launcher.restartLocalRuntime(terminalId, exitCode, outputDrain)
      },
    })
    const launcher = new TerminalRuntimeLauncher({
      terminals, backends, events, lifecycle, metadata, persistence, screens,
      output, pseudoconsole, ingress, shell, inputState, unixEcho,
      windowsPrompts, activities, retirement,
      history: new TerminalHistoryRestorer(
        persistence,
        lifecycle,
        screens,
        output,
        activities
      ),
    })

    this.persistence = persistence
    this.commandTasks = commandTasks
    this.activities = activities
    this.output = output
    this.admission = admission
    this.input = input
    this.promptInput = new PromptInputInspector(screens, inputState, output)
    this.geometry = new TerminalGeometry({
      terminals, backends, screens, output, pseudoconsole, shell,
      commandStarts, commandTasks,
    })
    this.executor = new CommandExecutor({
      terminals, backends, screens, shell, unixEcho, windowsPrompts, activities,
      output, input, admission, commandStarts, commandTasks, promptFileIo,
      syntheticDisplay, tracking, completion, retirement, timings,
    })
    this.retirement = retirement
    this.launcher = launcher
  }

  // Settings and events

  /** Disabling history erases it; repeated settings notifications are ignored. */
  setTerminalHistoryEnabled(enabled: boolean): void {
    this.persistence.setHistoryEnabled(enabled)
  }

  isTerminalHistoryEnabled(): boolean {
    return this.persistence.isHistoryEnabled()
  }

  setRawEventPublisher(publisher: RawEventPublisher): void {
    this.events.setRawEventPublisher(publisher)
  }

  onTerminalClosed(listener: TerminalClosedListener): () => void {
    return this.retirement.onTerminalClosed(listener)
  }

  flushPersistedState(): void {
    this.persistence.flush()
  }

  closePersistedState(): void {
    this.persistence.close()
  }

  /**
   * The last thing before the process exits: ends the backends' sessions and
   * waits, for a few seconds at most, until SSH hosts are left clean.
   */
  closeBackends(): Promise<void> {
    return this.backends.closeAll()
  }

  restorePersistedTerminals(): Promise<RestoreTerminalResult> {
    return this.persistence.restorePersistedTerminals((config) =>
      this.createTerminal(config)
    )
  }

  // Tabs and their runtimes

  createTerminal(rawConfig: TerminalConfig): Promise<TerminalTab> {
    return this.launcher.createTerminal(rawConfig)
  }

  createTerminalWithRuntimeGuard(
    rawConfig: TerminalConfig
  ): Promise<TerminalCreationRuntime> {
    return this.launcher.createTerminalWithRuntimeGuard(rawConfig)
  }

  reconnectTerminal(
    terminalId: string,
    runtimeGuard?: TerminalRuntimeGuard
  ): Promise<TerminalTab> {
    return this.launcher.reconnectTerminal(terminalId, runtimeGuard)
  }

  kill(
    terminalId: string,
    runtimeGuard?: TerminalRuntimeGuard
  ): void {
    this.retirement.close(terminalId, runtimeGuard)
  }

  resize(terminalId: string, cols: number, rows: number): void {
    this.geometry.resize(terminalId, cols, rows)
  }

  getTerminalById(terminalId: string): TerminalTab | undefined {
    return this.terminals.get(terminalId)
  }

  getDisplayTerminals(): TerminalTab[] {
    return this.terminals.list()
  }

  getAllTerminals(): TerminalTab[] {
    return this.terminals.list().filter((t) => !t.isInitializing && t.runtimeState === 'ready')
  }

  findTerminalId(idOrName: string): string | undefined {
    if (this.terminals.has(idOrName)) return idOrName
    
    // Fuzzy match name? Or exact? User says "if Name match Unique run, else return error info"
    // Let's return all matches so AgentService can decide.
    // But this method just returns one ID if found.
    return undefined
  }

  // Helper for Agent to resolve "ID or Name"
  resolveTerminal(idOrName: string): { found: TerminalTab[], bestMatch?: TerminalTab } {
    if (this.terminals.has(idOrName)) {
        return { found: [this.terminals.get(idOrName)!], bestMatch: this.terminals.get(idOrName) }
    }
    
    const matches = this.terminals.list().filter(t => t.title === idOrName)
    if (matches.length === 1) {
        return { found: matches, bestMatch: matches[0] }
    }
    return { found: matches }
  }

  getCommandShellFamily(
    terminalId: string
  ): TerminalCommandShellFamily | undefined {
    return this.backends.getCommandShellFamily(this.terminals.get(terminalId))
  }

  getTerminalType(
    terminalId: string,
    guard?: TerminalRuntimeGuard
  ): TerminalConfig['type'] {
    const terminal = this.terminals.getOrThrow(terminalId, guard)
    return terminal.type
  }

  /** Transient connection status (in-memory runtime metadata only). */
  getTerminalConnectionStatus(
    terminalId: string,
  ): TerminalTab['connectionStatus'] {
    return this.terminals.get(terminalId)?.connectionStatus
  }

  getTerminalRuntimeGeneration(terminalId: string): number | undefined {
    return this.terminals.getRuntimeGeneration(terminalId)
  }

  isTerminalReconnectable(terminalId: string): boolean {
    const terminal = this.terminals.get(terminalId)
    const config = this.terminals.getConfig(terminalId)
    return (
      terminal?.type === 'ssh' &&
      terminal.runtimeState === 'exited' &&
      !!config &&
      isSshConnectionConfig(config)
    )
  }

  getTerminalRuntimeSnapshot(
    terminalId: string,
    runtimeGuard?: TerminalRuntimeGuard
  ): TerminalRuntimeSnapshot | null {
    const terminal = runtimeGuard
      ? this.terminals.getOrThrow(terminalId, runtimeGuard)
      : this.terminals.get(terminalId)
    if (!terminal) return null

    const runtimeState: TerminalRuntimeSnapshot['runtimeState'] =
      terminal.runtimeState ?? (terminal.isInitializing ? 'initializing' : 'unknown')
    const commandProtocolAvailable = this.backends
      .find(terminal.type)
      ?.getCommandProtocolAvailability?.(terminal.ptyId)

    return {
      id: terminal.id,
      title: terminal.title,
      type: terminal.type,
      runtimeState,
      isInitializing: terminal.isInitializing === true,
      lastExitCode: terminal.lastExitCode,
      reconnectable: this.isTerminalReconnectable(terminalId),
      canRunCommand:
        runtimeState === 'ready' &&
        this.admission.shellAcceptsCommand(terminalId, commandProtocolAvailable) &&
        !this.admission.isOccupied(terminalId),
      canWrite: isTerminalWritable(terminal),
      canUseFilesystem: this.filesystem.canUse(terminal),
      shellInputState: this.shell.getInputState(terminalId) || 'unknown',
      commandProtocolAvailable,
    }
  }

  createTerminalRuntimeGuard(
    terminalId: string,
    expectedRuntimeGeneration?: number
  ): TerminalRuntimeGuard {
    return this.terminals.createRuntimeGuard(
      terminalId,
      expectedRuntimeGeneration
    )
  }

  assertTerminalRuntimeGuard(
    guard: TerminalRuntimeGuard,
    operation?: string,
    options?: {
      outcomeUnknown?: boolean
      operationWasDispatched?: boolean
    }
  ): TerminalTab {
    return this.terminals.assertRuntimeGuard(guard, operation, options)
  }

  // Input

  write(terminalId: string, data: string): void {
    this.input.write(terminalId, data)
  }

  writeInputSequence(
    terminalId: string,
    sequence: readonly string[],
    options?: TerminalInputSequenceOptions
  ): Promise<void> {
    return this.input.writeInputSequence(terminalId, sequence, options)
  }

  writePaths(terminalId: string, paths: string[]): void {
    const terminal = this.terminals.get(terminalId)
    if (!terminal || paths.length === 0) return
    const text = escapeShellPathList(paths)
    if (!text) return
    this.write(terminalId, text)
  }

  interrupt(
    terminalId: string,
    runtimeGuard?: TerminalRuntimeGuard
  ): void {
    this.input.interrupt(terminalId, runtimeGuard)
  }

  // Output

  getBufferDelta(terminalId: string, fromOffset: number): string {
    return this.screens.getBufferDelta(terminalId, fromOffset)
  }

  getCurrentOffset(terminalId: string): number {
    return this.screens.getCurrentOffset(terminalId)
  }

  /**
   * Get the recent output of the terminal.
   * If lines is not provided, it dynamically uses the current visible rows.
   */
  getRecentOutput(
    terminalId: string,
    lines?: number,
    runtimeGuard?: TerminalRuntimeGuard
  ): string {
    const tab = runtimeGuard
      ? this.terminals.getOrThrow(terminalId, runtimeGuard)
      : this.terminals.get(terminalId)

    // If lines is not provided, use the synchronized rows from frontend, fallback to 24
    const output = this.screens.getRecentText(terminalId, lines ?? (tab?.rows || 24))
    if (runtimeGuard) {
      this.terminals.assertRuntimeGuard(runtimeGuard, 'terminal output read')
    }
    return output
  }

  getScreenState(terminalId: string): TerminalScreenState | undefined {
    return this.screens.getState(terminalId)
  }

  getTerminalSessionBoundaries(terminalId: string): TerminalSessionBoundary[] {
    return this.persistence.listSessionBoundaries(terminalId)
  }

  attachOutputConsumer(
    terminalId: string,
    consumerId: string
  ): TerminalOutputSnapshot {
    return this.output.attachConsumer(terminalId, consumerId)
  }

  detachOutputConsumer(terminalId: string, consumerId: string): void {
    this.output.detachConsumer(terminalId, consumerId)
  }

  acknowledgeOutput(
    terminalId: string,
    consumerId: string,
    runtimeGeneration: number,
    outputSequence: number
  ): void {
    this.output.acknowledge(
      terminalId,
      consumerId,
      runtimeGeneration,
      outputSequence
    )
  }

  reportOutputConsumerFailure(
    terminalId: string,
    consumerId: string,
    runtimeGeneration: number,
    errorMessage: string
  ): void {
    const terminal = this.terminals.get(terminalId)
    if (
      !terminal ||
      !this.output.dropFailedConsumer(terminalId, consumerId, runtimeGeneration)
    ) {
      return
    }
    const normalizedMessage = String(errorMessage || 'visible xterm write failed')
      .replace(/[\r\n]+/g, ' ')
      .slice(0, 500)
    this.retirement.handleOutputFailure(
      terminalId,
      terminal.type,
      { ptyId: terminal.ptyId, runtimeGeneration },
      new Error(normalizedMessage || 'visible xterm write failed')
    )
  }

  getRenderMetadata(terminalId: string): TerminalRenderMetadata {
    return buildRenderMetadata(this.terminals.get(terminalId))
  }

  setSelection(terminalId: string, selectionText: string): void {
    this.screens.setSelection(terminalId, selectionText)
  }

  getSelection(terminalId: string): string {
    return this.screens.getSelection(terminalId)
  }

  getTerminalActivities(terminalId: string): TerminalActivitySnapshot[] {
    return this.activities.list(terminalId)
  }

  // Agent commands

  runCommandNoWait(
    terminalId: string,
    command: string,
    onFinished?: (result: CommandResult) => void,
    signal?: AbortSignal,
    runtimeGuard?: TerminalRuntimeGuard,
    activityContext?: TerminalCommandActivityContext,
    options?: { isScript?: boolean }
  ): Promise<string> {
    return this.executor.start(terminalId, {
      command,
      type: 'nowait',
      onFinished,
      signal,
      runtimeGuard,
      activityContext,
      isScript: options?.isScript,
    })
  }

  async runCommandAndWait(
    terminalId: string,
    command: string,
    opts?: {
      signal?: AbortSignal;
      interruptOnAbort?: boolean;
      onFinished?: (result: CommandResult) => void;
      shouldSkip?: () => boolean;
      suppressFinishCallback?: boolean;
      runtimeGuard?: TerminalRuntimeGuard;
      activityContext?: TerminalCommandActivityContext;
    }
  ): Promise<CommandResult> {
    const taskId = await this.executor.start(terminalId, {
      command,
      type: 'wait',
      onFinished: opts?.onFinished,
      signal: opts?.signal,
      runtimeGuard: opts?.runtimeGuard,
      activityContext: opts?.activityContext,
    })
    return this.waitForTask(terminalId, taskId, opts)
  }

  waitForTask(
    terminalId: string,
    taskId: string,
    opts?: {
      signal?: AbortSignal;
      interruptOnAbort?: boolean;
      shouldSkip?: () => boolean;
      suppressFinishCallback?: boolean;
      runtimeGuard?: TerminalRuntimeGuard;
    }
  ): Promise<CommandResult> {
    return this.executor.waitForTask(terminalId, taskId, opts)
  }

  /** Resolves when the command ended or `timeoutMs` passed; rejects on abort. */
  waitForCommandEnd(
    terminalId: string,
    commandId: string,
    timeoutMs: number,
    signal?: AbortSignal
  ): Promise<void> {
    return this.commandTasks.waitForRunEnd(terminalId, commandId, timeoutMs, signal)
  }

  /** The terminal a command ran in, also when that tab is closed by now. */
  findCommandTerminalId(commandId: string): string | undefined {
    return this.commandTasks.findTerminalId(commandId)
  }

  /** The running command, without copying its output. */
  getActiveCommand(terminalId: string): Readonly<CommandTask> | undefined {
    return this.commandTasks.getActiveTask(terminalId)
  }

  /** Text stands at the prompt that nobody has sent yet; a command would be appended to it. */
  readPromptInput(terminalId: string): PromptInput {
    return this.promptInput.read(terminalId)
  }

  getActiveTaskId(terminalId: string): string | undefined {
    return this.commandTasks.getActiveTaskId(terminalId)
  }

  getCommandTask(terminalId: string, commandId: string): CommandTask | undefined {
    return this.commandTasks.getTask(terminalId, commandId)
  }

  getCommandTasks(terminalId: string): CommandTask[] {
    return this.commandTasks.listTasks(terminalId)
  }

  getCommandRecordLocation(
    terminalId: string,
    commandId: string
  ): 'active' | 'detached' | 'persisted' | undefined {
    return this.commandTasks.getRecordLocation(terminalId, commandId)
  }

  getCommandOutputSnapshot(
    terminalId: string,
    commandId: string
  ): CommandOutputSnapshot | undefined {
    return this.commandTasks.getOutputSnapshot(terminalId, commandId)
  }

  /** Like getCommandOutputSnapshot, with the end of a long output while the command still runs. */
  getLiveCommandOutput(
    terminalId: string,
    commandId: string
  ): CommandOutputSnapshot | undefined {
    return this.commandTasks.getLiveOutputSnapshot(terminalId, commandId)
  }

  readCommandOutputFrom(
    terminalId: string,
    commandId: string,
    position: number
  ): { text: string; position: number } {
    return this.commandTasks.readOutputFrom(terminalId, commandId, position)
  }

  /**
   * Execute a command on the terminal's backend and collect stdout/stderr.
   * Used by ResourceMonitorService to run stat-collection commands.
   */
  async execOnTerminal(
    terminalId: string,
    command: string,
    timeoutMs = 6000,
    options?: TerminalExecOptions
  ): Promise<{ stdout: string; stderr: string } | null> {
    const tab = this.terminals.get(terminalId)
    if (!tab) return null

    const backend = this.backends.get(tab.type)
    if (!backend) return null

    if (typeof backend.execOnSession === 'function') {
      return await backend.execOnSession(tab.ptyId, command, timeoutMs, options)
    }

    return null
  }

  // Host metadata and identity

  getCwd(
    terminalId: string,
    guard?: TerminalRuntimeGuard,
    options?: TerminalMetadataAccessOptions
  ): string | undefined {
    return this.metadata.getCwd(terminalId, guard, options)
  }

  getHomeDir(
    terminalId: string,
    guard?: TerminalRuntimeGuard,
    options?: TerminalMetadataAccessOptions
  ): Promise<string | undefined> {
    return this.metadata.getHomeDir(terminalId, guard, options)
  }

  getRemoteOs(
    terminalId: string,
    guard?: TerminalRuntimeGuard,
    options?: TerminalMetadataAccessOptions
  ): 'unix' | 'windows' | undefined {
    return this.metadata.getRemoteOs(terminalId, guard, options)
  }

  getFileSystemIdentity(
    terminalId: string,
    guard?: TerminalRuntimeGuard,
    options?: TerminalIdentityAccessOptions
  ): string | null {
    const terminal = options?.requireActive
      ? this.filesystem.acquire(
        terminalId,
        guard,
        'filesystem identity read'
      ).terminal
      : this.terminals.getOrThrow(terminalId, guard)
    return resolveFileSystemIdentity(
      terminal,
      this.terminals.getConfig(terminalId)
    )
  }

  /** The saved connection a tab belongs to, where that can be known. */
  findSavedConnection(
    terminalId: string,
    settings: BackendSettings
  ): { id: string; name: string } | undefined {
    return findSavedConnectionOfConfig(
      this.terminals.getConfig(terminalId),
      settings
    )
  }

  getMonitorIdentity(terminalId: string): string | null {
    const terminal = this.terminals.getOrThrow(terminalId)
    return resolveMonitorIdentity(
      terminal,
      this.terminals.getConfig(terminalId)
    )
  }

  getTransferMachineIdentity(
    terminalId: string,
    guard?: TerminalRuntimeGuard,
    options?: TerminalIdentityAccessOptions
  ): string | null {
    const terminal = options?.requireActive
      ? this.filesystem.acquire(
        terminalId,
        guard,
        'transfer machine identity read'
      ).terminal
      : guard
        ? this.terminals.getOrThrow(terminalId, guard)
        : this.terminals.get(terminalId)
    return resolveTransferMachineIdentity(
      terminal,
      this.terminals.getConfig(terminalId)
    )
  }

  // Files

  getTerminalFilesystemRuntime(
    terminalId: string,
    guard?: TerminalRuntimeGuard,
    operation?: string
  ): TerminalFilesystemRuntime {
    return this.filesystem.acquire(terminalId, guard, operation)
  }

  assertTerminalFilesystemRuntimeGuard(
    guard: TerminalRuntimeGuard,
    operation: string,
    options?: {
      mutation?: boolean
      operationWasDispatched?: boolean
    }
  ): TerminalTab {
    return this.filesystem.assertRuntimeGuard(guard, operation, options)
  }

  resolvePathForFileSystem(
    terminalId: string,
    filePath: string,
    guard?: TerminalRuntimeGuard
  ): Promise<string> {
    return this.files.resolvePathForFileSystem(terminalId, filePath, guard)
  }

  readFile(
    terminalId: string,
    filePath: string,
    guard?: TerminalRuntimeGuard
  ): Promise<Buffer> {
    return this.files.readFile(terminalId, filePath, guard)
  }

  readFileChunk(
    terminalId: string,
    filePath: string,
    offset: number,
    chunkSize: number,
    options?: { totalSizeHint?: number },
    guard?: TerminalRuntimeGuard
  ): Promise<{ chunk: Buffer; bytesRead: number; totalSize: number; nextOffset: number; eof: boolean }> {
    return this.files.readFileChunk(
      terminalId,
      filePath,
      offset,
      chunkSize,
      options,
      guard
    )
  }

  writeFile(
    terminalId: string,
    filePath: string,
    content: string,
    guard?: TerminalRuntimeGuard
  ): Promise<void> {
    return this.files.writeFile(terminalId, filePath, content, guard)
  }

  writeFileChunk(
    terminalId: string,
    filePath: string,
    offset: number,
    content: Buffer,
    options?: { truncate?: boolean; close?: boolean },
    guard?: TerminalRuntimeGuard
  ): Promise<{ writtenBytes: number; nextOffset: number }> {
    return this.files.writeFileChunk(
      terminalId,
      filePath,
      offset,
      content,
      options,
      guard
    )
  }

  writeFileBytes(
    terminalId: string,
    filePath: string,
    content: Buffer,
    guard?: TerminalRuntimeGuard
  ): Promise<void> {
    return this.files.writeFileBytes(terminalId, filePath, content, guard)
  }

  downloadFileToLocalPath(
    terminalId: string,
    sourcePath: string,
    targetLocalPath: string,
    options?: {
      onProgress?: (progress: { bytesTransferred: number; totalBytes: number; eof: boolean }) => void
      signal?: AbortSignal
    },
    guard?: TerminalRuntimeGuard
  ): Promise<{ totalBytes: number } | null> {
    return this.files.downloadFileToLocalPath(
      terminalId,
      sourcePath,
      targetLocalPath,
      options,
      guard
    )
  }

  uploadFileFromLocalPath(
    terminalId: string,
    sourceLocalPath: string,
    targetPath: string,
    options?: {
      onProgress?: (progress: { bytesTransferred: number; totalBytes: number; eof: boolean }) => void
      signal?: AbortSignal
    },
    guard?: TerminalRuntimeGuard
  ): Promise<{ totalBytes: number } | null> {
    return this.files.uploadFileFromLocalPath(
      terminalId,
      sourceLocalPath,
      targetPath,
      options,
      guard
    )
  }

  tryPeerFileTransfer(
    sourceTerminalId: string,
    sourcePath: string,
    targetTerminalId: string,
    targetPath: string,
    options: PeerFileTransferOptions,
    sourceGuard?: TerminalRuntimeGuard,
    targetGuard?: TerminalRuntimeGuard
  ): Promise<PeerFileTransferResult> {
    return this.files.tryPeerFileTransfer(
      sourceTerminalId,
      sourcePath,
      targetTerminalId,
      targetPath,
      options,
      sourceGuard,
      targetGuard
    )
  }

  statFile(
    terminalId: string,
    filePath: string,
    guard?: TerminalRuntimeGuard
  ): Promise<FileStatInfo> {
    return this.files.statFile(terminalId, filePath, guard)
  }

  listDirectory(
    terminalId: string,
    dirPath?: string,
    guard?: TerminalRuntimeGuard
  ): Promise<{ path: string; entries: FileSystemEntry[] }> {
    return this.files.listDirectory(terminalId, dirPath, guard)
  }

  createDirectory(
    terminalId: string,
    dirPath: string,
    guard?: TerminalRuntimeGuard,
    mode?: number
  ): Promise<void> {
    return this.files.createDirectory(terminalId, dirPath, guard, mode)
  }

  createFile(
    terminalId: string,
    filePath: string,
    guard?: TerminalRuntimeGuard,
    mode?: number
  ): Promise<void> {
    return this.files.createFile(terminalId, filePath, guard, mode)
  }

  deletePath(
    terminalId: string,
    targetPath: string,
    options?: { recursive?: boolean },
    guard?: TerminalRuntimeGuard
  ): Promise<void> {
    return this.files.deletePath(terminalId, targetPath, options, guard)
  }

  renamePath(
    terminalId: string,
    sourcePath: string,
    targetPath: string,
    guard?: TerminalRuntimeGuard
  ): Promise<void> {
    return this.files.renamePath(terminalId, sourcePath, targetPath, guard)
  }

  restrictMode(
    terminalId: string,
    filePath: string,
    mode: number,
    guard?: TerminalRuntimeGuard
  ): Promise<void> {
    return this.files.restrictMode(terminalId, filePath, mode, guard)
  }

  takeOverFileAttributes(
    terminalId: string,
    fromPath: string,
    toPath: string,
    guard?: TerminalRuntimeGuard
  ): Promise<void> {
    return this.files.takeOverFileAttributes(terminalId, fromPath, toPath, guard)
  }
}
