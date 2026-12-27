import type {
  CommandCaptureMetadata,
  CommandExecutionState,
  CommandOutputContractV1,
  ModelApiType,
  ModelCapabilityOverrides,
  ModelDialectId,
  ModelProfileKind,
  ModelReasoning,
  ModelRequestParameters,
  ProfileEfforts,
  TerminalConnectionCapabilities,
  TerminalConnectionStatus,
  TerminalConnectionStatusLine,
} from '@gyshell/shared'
export type {
  TerminalConnectionStatus,
  TerminalConnectionStatusLevel,
  CommandCaptureMetadata,
  CommandExecutionState,
  CommandOutputContractV1,
} from '@gyshell/shared'

// ============ Settings Types ============
export interface ModelDefinition {
  /** Stable id used by profiles */
  id: string
  /** Display name */
  name: string
  /** Provider model name, e.g. "gpt-4o" */
  model: string
  /** Optional override for API Key */
  apiKey?: string
  /** Optional override for Base URL */
  baseUrl?: string
  /** Context window in tokens (context management; the model target's contextWindow) */
  maxTokens: number
  /** API contract the endpoint speaks (settings v7). Items written before v7 are 'openai-chat'. */
  apiType: ModelApiType
  /** Provider id override. Absent = resolved from apiType + baseUrl (resolveModelEndpoint in @gyshell/shared). */
  provider?: string
  /** OpenAI Chat dialect override. Absent = resolved from the base URL host; 'none' turns dialect handling off. */
  dialect?: ModelDialectId
  /** Output token cap sent with each request. Absent = provider default (nothing sent). */
  maxOutputTokens?: number
  /**
   * User capability switches. After settings normalization (v8) `imageInput` is always set (`allowed` / `forbidden`).
   */
  capabilities?: ModelCapabilityOverrides
  /** Reasoning levels the model offers (settings v8). Absent = not a reasoning model: no reasoning field is sent. */
  reasoning?: ModelReasoning
  /** Optional OpenAI-compatible request body overrides applied to every POST request */
  requestParameters?: ModelRequestParameters
}

export interface ModelProfile {
  id: string
  name: string
  /**
   * `global`: the global model serves every call at one effort. `composable`: each role may name a model and an
   * effort of its own. Settings normalization works it out for a profile stored without one (settings v8).
   */
  kind: ModelProfileKind
  /** Model of the main role, and of every role that names none */
  globalModelId: string
  /** composable only (normalization drops them on a global profile) */
  actionModelId?: string
  thinkingModelId?: string
  compactionModelId?: string
  /** Effort chosen per role; a global profile stores only `main`. A role without one uses its model's default. */
  efforts?: ProfileEfforts
}

export interface ExperimentalFlags {
  runtimeThinkingCorrectionEnabled: boolean
  loopGuardEnabled: boolean
  taskFinishGuardEnabled: boolean
  firstTurnThinkingModelEnabled: boolean
  execCommandActionModelEnabled: boolean
  writeStdinActionModelEnabled: boolean
}

export type CommandPolicyMode = 'safe' | 'standard' | 'smart'

export type AgentSettingSlotNumber = 1 | 2 | 3 | 4 | 5

export interface AgentSettingCommandPolicyLists {
  allowlist: string[]
  denylist: string[]
  asklist: string[]
}

export interface AgentSettingSnapshot {
  version: 1
  security: {
    commandPolicyMode: CommandPolicyMode
    commandPolicyLists: AgentSettingCommandPolicyLists
  }
  tools: {
    builtIn: Record<string, boolean>
    mcp: Record<string, boolean>
  }
  skills: Record<string, boolean>
  memory: {
    enabled: boolean
  }
  workflow: {
    recursionLimit: number
    experimental: ExperimentalFlags
  }
  model: {
    activeProfileId: string
    activeProfileName?: string
  }
}

export interface AgentSettingProfile {
  id: string
  slotNumber: AgentSettingSlotNumber
  createdAt: number
  updatedAt: number
  snapshot: AgentSettingSnapshot
}

export interface AgentSettingState {
  profiles: AgentSettingProfile[]
  activeProfileId: string | null
}

export interface SSHConnectionEntry {
  id: string
  name: string
  host: string
  port: number
  username: string
  authMethod: 'password' | 'privateKey'
  // Credentials stored locally (future: keychain integration)
  password?: string
  privateKey?: string
  privateKeyPath?: string
  passphrase?: string
  // optional proxy/tunnel refs (future)
  proxyId?: string
  tunnelIds?: string[]
  /** Optional jump host configuration for this SSH connection */
  jumpHost?: SSHConnectionEntry
}

export interface ProxyEntry {
  id: string
  name: string
  type: 'socks5' | 'http'
  host: string
  port: number
  username?: string
  password?: string
}

export enum PortForwardType {
  Local = 'Local',
  Remote = 'Remote',
  Dynamic = 'Dynamic',
}

export interface TunnelEntry {
  id: string
  name: string
  /** Type of port forwarding */
  type: PortForwardType
  /** Listen address on the forwarding side */
  host: string
  /** Listen port on the forwarding side */
  port: number
  /** Target address (not used for dynamic forwarding) */
  targetAddress?: string
  /** Target port (not used for dynamic forwarding) */
  targetPort?: number
  /** Which ssh connection provides the tunnel */
  viaConnectionId?: string
}

export type WsGatewayAccess =
  | 'disabled'
  | 'localhost'
  | 'internet'
  | 'lan'
  | 'custom'

export interface WsGatewaySettings {
  access: WsGatewayAccess
  port: number
  /** Allowed CIDR ranges when access === 'custom'. Comma or newline separated. */
  allowedCidrs?: string[]
}

export interface BackendSettings {
  /** Settings schema version, used for migrations */
  schemaVersion: 8

  /** Command policy mode */
  commandPolicyMode: CommandPolicyMode

  /**
   * Effective model config for current AgentService (legacy + runtime binding).
   * Kept for compatibility with existing code until AgentService supports multi-model profiles.
   */
  model: string
  baseUrl: string
  apiKey: string

  /** Model registry + profile selection */
  models: {
    items: ModelDefinition[]
    profiles: ModelProfile[]
    activeProfileId: string
  }

  /** Saved connections (local is implicit, ssh is persisted) */
  connections: {
    ssh: SSHConnectionEntry[]
    proxies: ProxyEntry[]
    tunnels: TunnelEntry[]
  }

  /** Tools enablement (built-in only; MCP is managed separately) */
  tools: {
    builtIn: Record<string, boolean>
    skills?: Record<string, boolean>
  }

  /** Layout persistence */
  layout?: {
    window?: {
      width: number
      height: number
      x?: number
      y?: number
    }
    panelSizes?: number[]
    panelOrder?: string[] // e.g. ['chat', 'terminal']
    /**
     * Renderer-owned layout tree payload for advanced multi-panel composition.
     * Kept as unknown at backend boundary to avoid coupling renderer internals.
     */
    v2?: unknown
    /**
     * Renderer-owned saved workspace layout slots.
     * Kept as unknown at backend boundary to avoid coupling renderer internals.
     */
    savedLayouts?: unknown
    activeSavedLayoutId?: string | null
  }
  /**
   * Agent recursion limit. Not user-configurable: settings normalization pins
   * it to AGENT_RECURSION_LIMIT (INF) and the runtime reads that constant.
   */
  recursionLimit?: number
  /** Global memory injection control */
  memory?: {
    enabled: boolean
  }
  /** Agent-owned saved setting profiles */
  agentSettings?: AgentSettingState
  /** Debug mode switch for backend debug payload persistence and related diagnostics */
  debugMode?: boolean
  /** Experimental feature switches */
  experimental?: ExperimentalFlags

  /** WebSocket gateway exposure policy */
  gateway: {
    ws: WsGatewaySettings
    mobileWeb?: {
      /** Preferred port, null means auto-select */
      port: number | null
    }
  }
}

// ============ Terminal Types ============
export type ConnectionType = string

export interface BaseConnectionConfig {
  type: ConnectionType
  id: string
  /** Display name for UI/agent/system prompts (required, no legacy fallback) */
  title: string
  cols: number
  rows: number
}

export interface LocalConnectionConfig extends BaseConnectionConfig {
  type: 'local'
  cwd?: string
  shell?: string
}

export interface SSHConnectionConfig extends BaseConnectionConfig {
  type: 'ssh'
  /** Id of the saved connection the tab was opened from; the settings may have changed or lost that one since. */
  savedConnectionId?: string
  host: string
  port: number
  username: string
  authMethod: 'password' | 'privateKey'
  password?: string
  privateKey?: string
  privateKeyPath?: string
  passphrase?: string
  /** Optional proxy configuration for SSH connection */
  proxy?: ProxyEntry
  /** Port forwarding rules to activate for this SSH session */
  tunnels?: TunnelEntry[]
  /** Optional jump host configuration for this SSH connection */
  jumpHost?: SSHConnectionConfig
}

export interface GenericConnectionConfig extends BaseConnectionConfig {
  [key: string]: unknown
}

export type TerminalConfig =
  | LocalConnectionConfig
  | SSHConnectionConfig
  | GenericConnectionConfig

export const isLocalConnectionConfig = (config: {
  type: string
}): config is LocalConnectionConfig => config.type === 'local'

export const isSshConnectionConfig = (config: {
  type: string
}): config is SSHConnectionConfig => config.type === 'ssh'

/** A connection status line as emitted by a backend, before it is timestamped. */
export type TerminalBackendStatusEvent = Omit<TerminalConnectionStatusLine, 'at'>

export interface TerminalTab {
  id: string
  ptyId: string
  title: string
  cols: number
  rows: number
  type: ConnectionType
  capabilities: TerminalConnectionCapabilities
  isInitializing?: boolean // Silence mode flag
  runtimeState?: 'initializing' | 'ready' | 'exited'
  lastExitCode?: number
  remoteOs?: 'unix' | 'windows'
  systemInfo?: TerminalSystemInfo
  /** Transient, in-memory only connection status (never persisted). */
  connectionStatus?: TerminalConnectionStatus
}

export interface TerminalSystemInfo {
  os: string // e.g. "darwin", "linux", "win32", "ubuntu", "centos"
  platform: string // e.g. "darwin", "linux", "win32"
  release: string // version
  arch: string
  hostname: string
  isRemote: boolean
  shell?: string
}

export interface CommandResult {
  stdoutDelta: string
  exitCode?: number
  history_command_match_id: string
  runtimeBoundary?: boolean
  /** Service/runtime explanation kept separate from captured terminal bytes. */
  terminalStatus?: string
  executionState?: CommandExecutionState
  capture?: CommandCaptureMetadata
}

export type TerminalCommandTrackingMode = 'windows-powershell-sidecar'

/**
 * Interactive command-boundary protocol family. This is intentionally
 * independent from the host OS: PowerShell Core can run on Unix, while Bash
 * and Zsh can run on Windows.
 */
export type TerminalCommandShellFamily = 'unix' | 'powershell'

export interface TerminalCommandTrackingToken {
  mode: TerminalCommandTrackingMode
  /** Random identity of the backend runtime that prepared this token. */
  trackingScopeId?: string
  baselineSequence: number
  awaitingInitialFreshMarker?: boolean
  dispatchedAtMs?: number
  dispatchMode?: 'prompt-file'
  /** Runtime-bound top-level input that consumes the hidden request file. */
  dispatchInput?: string
  displayMode?: 'synthetic-transcript'
  /** The next marker must have a readable task-owned output file. */
  expectCommandOutput?: boolean
  /** Runtime-private request identity required on the completion marker. */
  expectedRequestId?: string
  commandRequestPath?: string
  commandOutputPath?: string
}

export interface TerminalCommandTrackingUpdate {
  mode: TerminalCommandTrackingMode
  sequence: number
  exitCode?: number
  /** False means the shell completed, but exact exit provenance was ambiguous. */
  outcomeKnown?: boolean
  requestId?: string
  cwd?: string
  homeDir?: string
  output?: string
  outputObservedUtf8Bytes?: number
  outputRetainedUtf8Bytes?: number
  outputTruncated?: boolean
  /** True when formatting or persistence failed independently of retention. */
  outputCaptureFailed?: boolean
}

export interface TerminalCommandActivityContext {
  actor: 'agent'
  sessionId?: string
  messageId?: string
  intent?: string
}

export interface CommandTask {
  id: string
  command: string
  wireCommand?: string
  completionTracking?: TerminalCommandTrackingToken
  activityContext?: TerminalCommandActivityContext
  /** Manual input after this authenticated prompt belongs to a later command. */
  observedShellPromptSequence?: number
  displayMode?: 'synthetic-transcript' | 'synthetic-command-echo'
  type: 'wait' | 'nowait'
  status: 'running' | 'finished' | 'aborted' | 'timeout'
  startOffset: number
  endOffset?: number
  /** End boundary in the raw visible terminal stream used by UI markers. */
  activityEndOffset?: number
  exitCode?: number
  output?: string
  capture?: CommandCaptureMetadata
  captureBoundaryState?:
    | 'awaiting-start'
    | 'capturing'
    | 'awaiting-end'
    | 'sealed'
    | 'unverified'
  expectedShellSequence?: number
  activeShellSequence?: number
  activeShellNonce?: string
  lastOutputAtMs?: number
  capturedOutput?: string
  capturedOutputObservedUtf8Bytes?: number
  capturedOutputRetainedUtf8Bytes?: number
  capturedOutputTruncated?: boolean
  capturedOutputCaptureFailed?: boolean
  syntheticRawDisplayObserved?: boolean
  syntheticRawDisplayEndsWithLineBreak?: boolean
  syntheticSidecarDisplayOutput?: string
  runtimeBoundary?: boolean
  outcomeUnknown?: boolean
  terminalStatus?: string
  suppressFinishCallback?: boolean
  startTime: number
  endTime?: number
}

export interface FileStatInfo {
  exists: boolean
  isDirectory: boolean
  /** A pipe, a socket or a device: it is not a file whose content could be read to its end. */
  isSpecial?: boolean
  /** The path itself is a link. The other fields tell of what it leads to; a link that leads nowhere does not exist. */
  isSymbolicLink?: boolean
  /** Of a link to a folder: the folder. */
  realPath?: string
  /** File size in bytes. Only present when the file exists and is not a directory. */
  size?: number
  /** Last modification, in milliseconds since the epoch, when the backend reports it. */
  modifiedAt?: number
  /** Who may read, write and execute it (0o777); not on Windows. */
  mode?: number
}

export interface FileSystemEntry {
  name: string
  path: string
  isDirectory: boolean
  isSymbolicLink: boolean
  size: number
  mode?: string
  modifiedAt?: string
}

export interface FileChunkReadResult {
  chunk: Buffer
  bytesRead: number
  totalSize: number
  nextOffset: number
  eof: boolean
}

export interface FileChunkWriteResult {
  writtenBytes: number
  nextOffset: number
}

// ============ Agent Types ============
export type AgentActionType = 'say' | 'command' | 'done'

export interface AgentAction {
  type: AgentActionType
  content?: string
  command?: string
  summary?: string
}

import { StoredMessage } from '@langchain/core/messages'

export interface ChatSession {
  id: string
  title: string
  messages: Map<string, StoredMessage>
  lastCheckpointOffset: number
  lastProfileMaxTokens?: number
}

export interface InputImageAttachment {
  attachmentId?: string
  fileName?: string
  mimeType?: string
  sizeBytes?: number
  sha256?: string
  previewDataUrl?: string
  status?: 'ready' | 'missing'
}

export interface UserInputPayload {
  text: string
  images?: InputImageAttachment[]
}

// ============ Agent Events (Main → Renderer) ============
export type AgentEventType =
  | 'say'
  | 'remove_message'
  | 'command_started'
  | 'command_finished'
  | 'command_ask'
  | 'tool_call'
  | 'file_edit'
  | 'file_read' // Added
  | 'sub_tool_started'
  | 'sub_tool_delta'
  | 'sub_tool_finished'
  | 'done'
  | 'alert'
  | 'error'
  | 'debug_history'
  | 'user_input'
  | 'rollback'
  | 'compaction_boundary'
  | 'tokens_count'

export interface AgentEvent {
  type: AgentEventType
  messageId?: string
  inputKind?: 'normal' | 'inserted'
  inputImages?: InputImageAttachment[]
  level?: 'info' | 'warning' | 'error'
  content?: string
  command?: string
  commandId?: string
  /** What the model says the command is for. */
  intent?: string
  /** The tab the command runs in, and its title. */
  terminalId?: string
  tabName?: string
  /** How long an ended command took. */
  durationMs?: number
  toolName?: string
  approvalId?: string
  title?: string
  hint?: string
  input?: string
  output?: string
  filePath?: string
  action?: 'created' | 'edited' | 'error'
  diff?: string
  exitCode?: number
  outputDelta?: string
  commandOutput?: CommandOutputContractV1
  outputMode?: 'append' | 'replace'
  isNowait?: boolean
  summary?: string
  message?: string
  details?: string
  history?: any[] // Raw LangChain message history
  modelName?: string
  totalTokens?: number
  maxTokens?: number
  boundaryTargetMessageId?: string
  boundaryPreviousMessageId?: string
  summaryMessageId?: string
  protectedNormalRounds?: number
}

// ============ Resource Monitor Types ============
export interface CpuSnapshot {
  /** Overall CPU usage percentage (0–100) */
  usagePercent: number
  /** Per-core usage percentages */
  corePercents?: number[]
  /** Logical CPU/core count */
  logicalCoreCount?: number
  /** CPU model name when available */
  modelName?: string
  /** User time percentage */
  userPercent?: number
  /** System/kernel time percentage */
  systemPercent?: number
  /** Idle time percentage */
  idlePercent?: number
}

export interface MemorySnapshot {
  /** Total memory in bytes */
  totalBytes: number
  /** Used memory in bytes */
  usedBytes: number
  /** Available memory in bytes */
  availableBytes: number
  /** Usage percentage (0–100) */
  usagePercent: number
  /** Free memory bytes when available */
  freeBytes?: number
  /** Cache / reclaimable memory bytes when available */
  cachedBytes?: number
  /** Wired memory bytes when available */
  wiredBytes?: number
  /** Compressed memory bytes when available */
  compressedBytes?: number
  /** Swap usage info */
  swap?: {
    totalBytes: number
    usedBytes: number
  }
}

export interface DiskSnapshot {
  /** Filesystem name / mount point */
  filesystem: string
  mountPoint: string
  /** Total bytes */
  totalBytes: number
  /** Used bytes */
  usedBytes: number
  /** Available bytes */
  availableBytes: number
  /** Usage percentage (0–100) */
  usagePercent: number
}

export interface GpuSnapshot {
  /** GPU name/model */
  name?: string
  /** GPU utilization percentage (0–100) */
  utilizationPercent: number
  /** Memory used in MiB */
  memoryUsedMiB: number
  /** Total memory in MiB */
  memoryTotalMiB: number
  /** Memory usage percentage derived from used/total when available */
  memoryUsagePercent?: number
  /** GPU memory-controller utilization percentage (0–100) when available */
  memoryUtilizationPercent?: number
  /** Shared/system memory currently used by the GPU in MiB when available */
  sharedMemoryUsedMiB?: number
  /** GPU temperature in Celsius */
  temperatureC?: number
  /** Current board power draw in watts when available */
  powerUsageWatts?: number
  /** Board power cap or rated power in watts when available */
  powerLimitWatts?: number
  /** Vendor-reported power/performance state when available */
  powerState?: string
  /** Memory clock in MHz when available */
  memoryClockMHz?: number
}

export interface NetworkSnapshot {
  /** Network interface name */
  interface: string
  /** Bytes received since last sample */
  rxBytesPerSec: number
  /** Bytes transmitted since last sample */
  txBytesPerSec: number
}

export interface ProcessSnapshot {
  /** Process ID */
  pid: number
  /** Owning user when available */
  user?: string
  /** Display/process name */
  name: string
  /** CPU usage percentage */
  cpuPercent?: number
  /** Resident/working-set bytes */
  memoryBytes?: number
  /** Full command line when available */
  command?: string
  /** Executable path when available */
  path?: string
  /** Process state when available */
  state?: string
}

export interface NetworkConnectionSnapshot {
  /** Transport protocol */
  protocol: 'tcp' | 'udp'
  /** Listening/bound/local address */
  localAddress: string
  /** Listening/bound/local port */
  localPort?: number
  /** Socket state such as LISTEN / ESTABLISHED */
  state?: string
  /** Whether this row represents a listening socket */
  isListening?: boolean
  /** Owning PID when available */
  pid?: number
  /** Owning process name when available */
  processName?: string
  /** Owning user when available */
  user?: string
  /** Number of unique remote hosts currently attached to this socket */
  remoteHostCount: number
  /** Number of active connections currently attached to this socket */
  connectionCount: number
}

export interface ResourceSystemSnapshot {
  /** Local or SSH-backed connection type */
  connectionType: ConnectionType
  /** Normalized OS/platform */
  platform: 'linux' | 'darwin' | 'windows' | 'unknown'
  /** Reported hostname when available */
  hostname?: string
  /** Friendly OS name / distro */
  osName?: string
  /** OS release / kernel / version */
  release?: string
  /** CPU architecture */
  arch?: string
  /** Default shell */
  shell?: string
}

export interface ResourceSnapshot {
  /** Timestamp when the snapshot was taken (ms since epoch) */
  timestamp: number
  /** Terminal ID this snapshot belongs to */
  terminalId: string
  /** Host/platform metadata */
  system?: ResourceSystemSnapshot
  /** System load averages [1min, 5min, 15min] */
  loadAverage?: [number, number, number]
  /** CPU snapshot */
  cpu?: CpuSnapshot
  /** Memory snapshot */
  memory?: MemorySnapshot
  /** Disk snapshots */
  disks?: DiskSnapshot[]
  /** GPU snapshots (may be empty if no GPU detected) */
  gpus?: GpuSnapshot[]
  /** Network interface snapshots */
  network?: NetworkSnapshot[]
  /** Top processes */
  processes?: ProcessSnapshot[]
  /** Aggregated socket/listener view */
  networkConnections?: NetworkConnectionSnapshot[]
  /** System uptime in seconds */
  uptimeSeconds?: number
  /** Error message if collection partially failed */
  error?: string
}

// ============ Terminal Backend Interface ============
export interface TerminalCommandProtocolMetadata {
  cwd?: string
  homeDir?: string
}

export interface TerminalSessionBackend {
  /**
   * Spawns a connection.
   * @returns The ptyId or session identifier
   */
  spawn(config: TerminalConfig): Promise<string>

  /**
   * Write data to the backend (pty/ssh channel).
   */
  write(ptyId: string, data: string): void

  /**
   * Commits a monotonic manual-input revision through the PowerShell
   * sidecar channel after the corresponding PTY bytes were written. The
   * shell consumes it only from an empty PSReadLine prompt at or beyond the
   * supplied prompt floor, giving TerminalService a cross-channel causal
   * acknowledgement.
   */
  commitPowerShellInputRevision?(
    ptyId: string,
    revision: number,
    minimumPromptSequence: number,
  ): Promise<void>

  /**
   * Resize the terminal session.
   */
  resize(ptyId: string, cols: number, rows: number): void

  /**
   * Kill/Disconnect the session.
   */
  kill(ptyId: string): void

  /**
   * Before the process exits: ends every session and settles once what they
   * left elsewhere (files on SSH hosts) is cleaned up, or could not be in time.
   */
  close?(): Promise<void>

  /**
   * Subscribe to data events from the backend. If output arrives before a
   * subscriber is attached, the backend retains it and delivers it once.
   */
  onData(ptyId: string, callback: (data: string) => void): void

  /** Pause/resume output delivery when downstream terminal parsers are full. */
  pauseOutput?(ptyId: string): void
  resumeOutput?(ptyId: string): void

  /**
   * Subscribe to exit events. An exit that occurs before subscription is
   * delivered once when the callback is attached.
   */
  onExit(ptyId: string, callback: (code: number) => void): void

  /** Ask the pseudoconsole to repaint its whole viewport (Windows ConPTY). */
  requestRepaint?(ptyId: string): boolean
  /** True when the runtime draws with absolute rows of its own viewport (ConPTY). */
  usesPseudoconsoleViewport?(ptyId: string): boolean

  /**
   * Subscribe to transport/setup status lines ("Connecting to ...",
   * "Connection failed: ..."). Status is runtime metadata and must never be
   * emitted through onData, because terminal content is persisted and
   * restored. Lines emitted before subscription are replayed once.
   */
  onStatus?(ptyId: string, callback: (event: TerminalBackendStatusEvent) => void): void

  /**
   * Get current working directory for the session.
   */
  getCwd(ptyId: string): string | undefined

  /**
   * Get the home directory for the session.
   */
  getHomeDir(ptyId: string): Promise<string | undefined>

  /**
   * Get the remote OS type if known.
   */
  getRemoteOs(ptyId: string): 'unix' | 'windows' | undefined

  /**
   * Get detailed system information.
   */
  getSystemInfo(ptyId: string): Promise<TerminalSystemInfo | undefined>

  /**
   * Whether this interactive shell exposes command boundaries that can
   * settle exec_command. Undefined preserves compatibility for backends that
   * have not declared a capability; false must fail closed.
   */
  getCommandProtocolAvailability?(ptyId: string): boolean | undefined

  /**
   * Private namespace token for this Unix shell runtime. Real backends use a
   * fresh value per spawn; omitted tokens preserve legacy fake-backend tests.
   */
  getCommandProtocolToken?(ptyId: string): string | undefined

  /**
   * Declares which interactive shell protocol owns command dispatch and
   * completion. Callers must not infer this from filesystem/host semantics.
   */
  getCommandShellFamily?(
    ptyId: string,
  ): TerminalCommandShellFamily | undefined

  /**
   * Declares the runtime's active out-of-band command tracker independently
   * from the host OS. PowerShell Core can use the same sidecar on Unix hosts,
   * where remoteOs must remain `unix` for paths and filesystem behavior.
   */
  getCommandTrackingMode?(
    ptyId: string,
  ): TerminalCommandTrackingMode | undefined

  /**
   * Applies cwd/home metadata only after TerminalService has validated and
   * paired the marker that carried it.
   */
  applyCommandProtocolMetadata?(
    ptyId: string,
    metadata: TerminalCommandProtocolMetadata,
  ): void

  /**
   * Execute a side-band command on the session and collect stdout/stderr when supported.
   */
  execOnSession?(
    ptyId: string,
    command: string,
    timeoutMs?: number,
    options?: TerminalExecOptions,
  ): Promise<{ stdout: string; stderr: string } | null>

  /**
   * Attempt a backend-native file transfer between two sessions of this
   * backend. Returning `fallback` leaves the caller free to use its normal
   * relay path; cancellation must reject instead.
   */
  tryPeerFileTransfer?(
    sourcePtyId: string,
    sourcePath: string,
    targetPtyId: string,
    targetPath: string,
    options: PeerFileTransferOptions,
  ): Promise<PeerFileTransferResult>

  /**
   * Returns a prompt baseline proven by the private shell bootstrap without
   * performing I/O. This is the only baseline safe to read before immediate
   * human input; mutable prompt journals must not be sampled afterward.
   */
  getInitialCommandTrackingToken?(
    ptyId: string,
  ): TerminalCommandTrackingToken | undefined

  /**
   * Capture backend-specific command tracking state before dispatching a command.
   * Backends return undefined when the normal shell integration path remains sufficient.
   */
  prepareCommandTracking?(
    ptyId: string,
  ): Promise<TerminalCommandTrackingToken | undefined>

  /**
   * Poll backend-specific command tracking state after a command has been dispatched.
   * Returns undefined until the tracked command is known to have finished.
   */
  pollCommandTracking?(
    ptyId: string,
    token: TerminalCommandTrackingToken,
  ): Promise<TerminalCommandTrackingUpdate | undefined>

  /**
   * Best-effort runtime state refresh used by path resolution on shells whose cwd/home
   * tracking depends on an out-of-band sidecar channel.
   */
  refreshSessionState?(ptyId: string): Promise<void>
}

export interface TerminalExecOptions {
  /**
   * Optional standard input payload to write to the spawned side-band command.
   */
  stdin?: string
}

export interface PeerFileTransferOptions {
  /** Whatever is written at the target meanwhile can only be read by its owner: the caller sets the final mode. */
  isPrivate?: boolean
  expectedBytes: number
  signal?: AbortSignal
  onProgress?: (bytesTransferred: number) => void
}

export type PeerFileTransferFallbackReason =
  | 'unavailable'
  | 'unsupported-os'
  | 'unsupported-auth'
  | 'unsupported-route'
  | 'missing-host-key'
  | 'local-openssh-unsupported'
  | 'remote-openssh-unsupported'
  | 'remote-capability-unavailable'
  | 'agent-forwarding-denied'
  | 'direct-connection-failed'
  | 'direct-authentication-failed'
  | 'direct-copy-failed'
  | 'size-verification-failed'
  | 'commit-failed'

export type PeerFileTransferResult =
  | { status: 'transferred'; transferredBytes: number }
  | { status: 'fallback'; reason: PeerFileTransferFallbackReason }

export interface TerminalFileSystemBackend {
  /**
   * Read a file from the backend connection.
   */
  readFile(ptyId: string, filePath: string): Promise<Buffer>

  /**
   * Write a file through the backend connection.
   */
  writeFile(ptyId: string, filePath: string, content: string): Promise<void>

  /**
   * Read a partial chunk from file for streaming transfer.
   */
  readFileChunk(
    ptyId: string,
    filePath: string,
    offset: number,
    chunkSize: number,
    options?: { totalSizeHint?: number },
  ): Promise<FileChunkReadResult>

  /**
   * Write a partial chunk to file for streaming transfer.
   */
  writeFileChunk(
    ptyId: string,
    filePath: string,
    offset: number,
    content: Buffer,
    options?: { truncate?: boolean; close?: boolean },
  ): Promise<FileChunkWriteResult>

  /**
   * Optional fast path: backend-side pull from terminal to local file.
   */
  downloadFileToLocalPath?(
    ptyId: string,
    sourcePath: string,
    targetLocalPath: string,
    options?: {
      onProgress?: (progress: {
        bytesTransferred: number
        totalBytes: number
        eof: boolean
      }) => void
      signal?: AbortSignal
    },
  ): Promise<{ totalBytes: number }>

  /**
   * Optional fast path: backend-side push from local file to terminal.
   */
  uploadFileFromLocalPath?(
    ptyId: string,
    sourceLocalPath: string,
    targetPath: string,
    options?: {
      onProgress?: (progress: {
        bytesTransferred: number
        totalBytes: number
        eof: boolean
      }) => void
      signal?: AbortSignal
    },
  ): Promise<{ totalBytes: number }>

  /**
   * Stat a file through the backend connection.
   */
  statFile(ptyId: string, filePath: string): Promise<FileStatInfo>

  /**
   * List directory entries through the backend connection.
   */
  listDirectory(ptyId: string, dirPath: string): Promise<FileSystemEntry[]>

  /**
   * Create a new directory.
   */
  createDirectory(ptyId: string, dirPath: string, mode?: number): Promise<void>

  /**
   * Create an empty file.
   */
  createFile(ptyId: string, filePath: string, mode?: number): Promise<void>

  /**
   * Delete a file or directory.
   */
  deletePath(
    ptyId: string,
    targetPath: string,
    options?: { recursive?: boolean },
  ): Promise<void>

  /**
   * Rename or move a file or directory.
   */
  renamePath(
    ptyId: string,
    sourcePath: string,
    targetPath: string,
  ): Promise<void>

  /** Takes rights away that are not in `mode`; gives none. */
  restrictMode(ptyId: string, filePath: string, mode: number): Promise<void>

  /** Gives a file mode, owner and group of another one, as far as the account may, and never more rights than that has. */
  takeOverFileAttributes(ptyId: string, fromPath: string, toPath: string): Promise<void>

  /**
   * Write file bytes through the backend connection.
   */
  writeFileBytes(
    ptyId: string,
    filePath: string,
    content: Buffer,
  ): Promise<void>

  /**
   * Optional: Hook for custom initialization logic (e.g. SSH injection)
   * This might be internal to the implementation but good to have in mind.
   */
}

export type TerminalBackend = TerminalSessionBackend &
  Partial<TerminalFileSystemBackend>

export const isTerminalFileSystemBackend = (
  backend: TerminalBackend,
): backend is TerminalSessionBackend & TerminalFileSystemBackend =>
  typeof backend.readFile === 'function' &&
  typeof backend.writeFile === 'function' &&
  typeof backend.readFileChunk === 'function' &&
  typeof backend.writeFileChunk === 'function' &&
  typeof backend.statFile === 'function' &&
  typeof backend.listDirectory === 'function' &&
  typeof backend.createDirectory === 'function' &&
  typeof backend.createFile === 'function' &&
  typeof backend.deletePath === 'function' &&
  typeof backend.renamePath === 'function' &&
  typeof backend.writeFileBytes === 'function'
