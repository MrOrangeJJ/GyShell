import pkg from '@xterm/headless'
import type { Terminal as TerminalType } from '@xterm/headless'
const { Terminal } = pkg
import {
  buildPseudoconsoleRowRealignment,
  buildPseudoconsoleViewportHandoff,
} from './terminal/pseudoconsoleViewport'
import { planSessionResume } from './terminal/sessionResumePlan'
import path from 'path'
import os from 'os'
import type {
  TerminalBackend,
  TerminalCommandShellFamily,
  TerminalCommandTrackingToken,
  TerminalCommandTrackingUpdate,
  TerminalExecOptions,
  PeerFileTransferOptions,
  PeerFileTransferResult,
  TerminalFileSystemBackend,
  TerminalConfig,
  TerminalTab,
  TerminalBackendStatusEvent,
  CommandResult,
  ConnectionType,
  FileStatInfo,
  FileSystemEntry,
  CommandTask,
  TerminalCommandActivityContext
} from '../types'
import type {
  TerminalActivitySnapshot,
  TerminalActivityStatus,
  TerminalSessionBoundary,
} from '@gyshell/shared'
import {
  isLocalConnectionConfig,
  isSshConnectionConfig,
  isTerminalFileSystemBackend,
} from '../types'
import { NodePtyBackend } from './NodePtyBackend'
import { SSHBackend } from './SSHBackend'
import { escapeShellPathList } from './ShellUtility'
import { TerminalStateStore, type PersistedTerminalRecord } from './terminal/TerminalStateStore'
import { v4 as uuidv4 } from 'uuid'
import {
  isValidTerminalRuntimeId,
  resolveTerminalConnectionCapabilities,
} from './terminal/terminalConnectionSupport'
import {
  buildUnixDispatchedCommand,
  CommandStreamProtocol,
  type GyShellBoundaryMarker,
} from './terminal/CommandStreamProtocol'
import { CommandTranscriptCapture } from './terminal/CommandTranscriptCapture'
import { buildWindowsPowerShellDispatchRequest } from './windowsPowerShellTracking'
import { TerminalOutputFlowController } from './terminal/TerminalOutputFlowController'
import { TerminalActivityStore } from './terminal/TerminalActivityStore'
import { buildPromptContinuationClear } from './terminal/promptLineReflow'
import { SSH_INITIALIZATION_CLEAR_SEQUENCE } from './terminal/TerminalInitializationProtocol'
import {
  TerminalPersistenceStore,
  type PersistedAgentCommandRecord,
} from './terminal/TerminalPersistenceStore'
import { TerminalPersistenceCorruptError } from './terminal/persistence/errors'
import {
  reduceConnectionStatus,
  settleConnectionStatus as settleConnectionStatusValue,
} from './terminal/connectionStatus'
import {
  isolateUnixAgentCommand,
  shouldIsolateUnixAgentCommand,
} from './terminal/UnixCommandIsolation'

const MAX_BUFFER_SIZE = 200000 // 200KB
const SCROLLBACK_SIZE = 5000 // Keep up to 5000 lines in virtual terminal
const TERMINAL_OUTPUT_RETIRE_TIMEOUT_MS = 10_000
const TERMINAL_HEADLESS_REPLAY_CHUNK_SIZE = 64 * 1024
const TAB_STATE_SAVE_DELAY_MS = 120
const HISTORY_FLUSH_DELAY_MS = 120
const HISTORY_FLUSH_MAX_WAIT_MS = 1000
const HISTORY_FLUSH_MAX_PENDING_UTF8_BYTES = 1024 * 1024
const PSEUDOCONSOLE_REALIGN_QUIET_MS = 80
const PSEUDOCONSOLE_REALIGN_MAX_ATTEMPTS = 8
const PRIVATE_UNIX_ECHO_SCAN_SIZE = 4096
const COMMAND_TASK_ID_ALLOCATION_MAX_ATTEMPTS = 32
const UUID_V4_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const UNIX_INTERACTIVE_SUBMISSION_BOUNDARY = '\x1b[?2004l'
// Shell hooks provide normal interactive boundaries. Agent commands use a
// top-level eval bookended by runtime-private helpers, which preserves native
// interactive semantics while restoring the hidden ready hook after a command
// legitimately changes its own prompt hooks.
const ANSI_CSI_SEQUENCE_PATTERN = /\x1b\[[0-9;?]*[ -/]*[@-~]/g
const ANSI_OSC_SEQUENCE_PATTERN = /\x1b\][^\x07]*(?:\x07|\x1b\\)/g
const OTHER_CONTROL_CHAR_PATTERN = /[\u0000-\u0008\u000b-\u001a\u001c-\u001f\u007f]/g
const WINDOWS_PROMPT_ONLY_PATTERN = /^(?:PS (?:[A-Za-z]:\\|\/).*?>|[A-Za-z]:\\.*?>)\s*$/
const WINDOWS_PROMPT_PREFIX_PATTERN = /^(?:PS (?:[A-Za-z]:\\|\/).*?>|[A-Za-z]:\\.*?>)\s*/

const renderTerminalSafeCommand = (command: string): string =>
  Array.from(command, (scalar) => {
    const codePoint = scalar.codePointAt(0)!
    if (codePoint <= 0x1f) {
      return `^${String.fromCharCode(codePoint + 0x40)}`
    }
    if (codePoint === 0x7f) {
      return '^?'
    }
    if (codePoint >= 0x80 && codePoint <= 0x9f) {
      return `\\u{${codePoint.toString(16).padStart(4, '0')}}`
    }
    return scalar
  }).join('')

function stripGyShellOscMarkers(s: string): string {
  return s.replace(
    /\x1b]1337;gyshell_(?:[0-9a-f]{32}_)?(?:preexec|preend|precmd)[^\x07]*\x07/g,
    ''
  )
}

function stripTerminalControlSequences(s: string): string {
  return s
    .replace(ANSI_OSC_SEQUENCE_PATTERN, '')
    .replace(ANSI_CSI_SEQUENCE_PATTERN, '')
    .replace(OTHER_CONTROL_CHAR_PATTERN, '')
}

/**
 * Visible stream offsets use JavaScript UTF-16 code units so they stay
 * compatible with renderer snapshots and string slicing. UTF-8 byte counts
 * are retained separately and are used only for storage-budget pruning.
 */
interface RingBuffer {
  content: string
  offset: number
}

export type TerminalRuntimeState = NonNullable<TerminalTab['runtimeState']>
export type TerminalShellInputState = 'idle' | 'busy' | 'unknown'

export interface TerminalRuntimeSnapshot {
  id: string
  title: string
  type: ConnectionType
  runtimeState: TerminalRuntimeState | 'unknown'
  isInitializing: boolean
  lastExitCode?: number
  reconnectable: boolean
  canRunCommand: boolean
  canWrite: boolean
  canUseFilesystem: boolean
  shellInputState?: TerminalShellInputState
  commandProtocolAvailable?: boolean
}

export interface CommandOutputSnapshot {
  taskId: string
  command: string
  status: CommandTask['status']
  executionState: NonNullable<CommandResult['executionState']>
  exitCode?: number
  runtimeBoundary: boolean
  output: string
  capture: NonNullable<CommandResult['capture']>
}

export interface TerminalRenderMetadata {
  remoteOs?: 'unix' | 'windows'
  windowsRelease?: string
}

export interface TerminalRuntimeGuard {
  readonly terminalId: string
  readonly expectedTerminal: TerminalTab
  readonly expectedPtyId: string
  readonly expectedRuntimeGeneration: number
}

export interface TerminalFilesystemRuntime {
  readonly terminal: TerminalTab
  readonly backend: TerminalBackend & TerminalFileSystemBackend
  readonly runtimeGuard: TerminalRuntimeGuard
}

export interface TerminalCreationRuntime {
  readonly terminal: TerminalTab
  readonly runtimeGuard: TerminalRuntimeGuard
}

export class TerminalRuntimeChangedError extends Error {
  readonly code = 'GYSHELL_TERMINAL_RUNTIME_CHANGED'

  constructor(
    readonly terminalId: string,
    readonly outcomeUnknown: boolean,
    operation: string,
    options?: { operationWasDispatched?: boolean }
  ) {
    super(
      outcomeUnknown
        ? `Terminal ${JSON.stringify(terminalId)} changed after ${operation} was dispatched. The operation outcome is unknown and the target may have been modified. Verify the target before retrying.`
        : options?.operationWasDispatched
          ? `Terminal ${JSON.stringify(terminalId)} changed while the read-only ${operation} was in flight. No terminal mutation was requested; re-read from the latest terminal inventory.`
          : `Terminal ${JSON.stringify(terminalId)} changed before ${operation} could be dispatched. No side effect was executed by this operation.`
    )
    this.name = 'TerminalRuntimeChangedError'
  }
}

type RawEventPublisher = (channel: string, data: unknown) => void
type TerminalClosedListener = (terminalId: string) => void
type PendingTaskFinish = {
  taskId: string
  runtimeGeneration: number | undefined
  requiredWriteSeq: number
  exitCode?: number
}

type TerminalTabSnapshot = {
  id: string
  title: string
  type: ConnectionType
  cols: number
  rows: number
  runtimeState?: 'initializing' | 'ready' | 'exited'
  lastExitCode?: number
  remoteOs?: 'unix' | 'windows'
  systemInfo?: TerminalTab['systemInfo']
  connectionStatus?: TerminalTab['connectionStatus']
  monitorIdentity?: string
}

interface TerminalServiceOptions {
  terminalStateStore?: TerminalStateStore | null
  terminalPersistenceStore?: TerminalPersistenceStore | null
  terminalHistoryEnabled?: boolean
}

interface TerminalResizeTarget {
  cols: number
  rows: number
}

export interface TerminalMetadataAccessOptions {
  /** Require an active filesystem-capable runtime before reading metadata. */
  filesystem?: boolean
}

export interface TerminalIdentityAccessOptions {
  /** Require an active filesystem-capable runtime before resolving identity. */
  requireActive?: boolean
}

interface PendingUnboundRuntimeCleanup {
  terminalType: ConnectionType
  ptyId: string
}

interface CommandStartReservation {
  token: symbol
  command: string
  waitForRelease: Promise<void>
  releaseWaiters: () => void
  startedTaskId?: string
}

interface PendingUnixCommandDisplay {
  taskId: string
  command: string
  expectedSequence: number
  expectedNonce: string
  privateDispatcherName: string
  privateEchoEndAnchor: string
  suppressedTextTail: string
  privateEchoObserved: boolean
  submissionBoundaryObserved: boolean
  postSubmitDisplay: string
  postSubmitDisplayOverflowed: boolean
}

interface WindowsManualPromptWatcher {
  ptyId: string
  runtimeGeneration: number | undefined
  expectedInputRevision: number
  expectedPromptSequence: number
  inputIdleSequence?: number
  ownedInputReservation: symbol
  cancelled: boolean
}

interface PromptFileIoLease {
  waitForTurn: Promise<void>
  release: () => void
}

interface TerminalInputSequenceOptions {
  intervalMs?: number
  signal?: AbortSignal
  inputOwner?: 'active-task'
  runtimeGuard?: TerminalRuntimeGuard
}

const createTerminalAbortError = (): Error => {
  const error = new Error('AbortError')
  error.name = 'AbortError'
  return error
}

const throwIfTerminalOperationAborted = (signal?: AbortSignal): void => {
  if (signal?.aborted) throw createTerminalAbortError()
}

const waitForPromiseOrAbort = <T>(
  promise: Promise<T>,
  signal?: AbortSignal
): Promise<T> => {
  if (!signal) return promise
  throwIfTerminalOperationAborted(signal)
  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (callback: () => void): void => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      callback()
    }
    const onAbort = (): void => finish(() => reject(createTerminalAbortError()))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => finish(() => resolve(value)),
      (error) => finish(() => reject(error))
    )
  })
}

const waitForTerminalDelay = (
  ms: number,
  signal?: AbortSignal
): Promise<void> => {
  throwIfTerminalOperationAborted(signal)
  return new Promise((resolve, reject) => {
    const cleanup = (): void => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
    const timer = setTimeout(() => {
      cleanup()
      resolve()
    }, ms)
    const onAbort = (): void => {
      cleanup()
      reject(createTerminalAbortError())
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export interface RestoreTerminalResult {
  restored: string[]
  failed: Array<{ id: string; reason: string }>
}

const cloneTerminalConfig = (config: TerminalConfig): TerminalConfig =>
  JSON.parse(JSON.stringify(config)) as TerminalConfig

const normalizeTerminalConfigForRuntime = (config: TerminalConfig): TerminalConfig => {
  if (!isValidTerminalRuntimeId(config.id)) {
    throw new Error('Terminal id is empty, contains control characters, or exceeds the safe output-contract limit.')
  }
  const normalized = cloneTerminalConfig(config)
  normalized.id = config.id
  normalized.title = config.title
  normalized.cols = Number.isFinite(config.cols) && config.cols > 0 ? Math.max(1, Math.floor(config.cols)) : 80
  normalized.rows = Number.isFinite(config.rows) && config.rows > 0 ? Math.max(1, Math.floor(config.rows)) : 24
  return normalized
}

const resolveUniqueTerminalTitle = (
  baseTitle: string,
  existingTitles: Iterable<string>
): string => {
  const usedTitles = new Set(
    Array.from(existingTitles)
      .map((title) => String(title || '').trim())
      .filter((title) => title.length > 0)
  )
  const normalizedBaseTitle = String(baseTitle || '').trim() || 'Terminal'
  if (!usedTitles.has(normalizedBaseTitle)) {
    return normalizedBaseTitle
  }

  const rootTitle = normalizedBaseTitle
  let counter = 1
  let nextTitle = `${rootTitle} (${counter})`
  while (usedTitles.has(nextTitle)) {
    counter += 1
    nextTitle = `${rootTitle} (${counter})`
  }
  return nextTitle
}

const normalizeTerminalResizeTarget = (
  cols: number,
  rows: number
): TerminalResizeTarget | null => {
  if (!Number.isFinite(cols) || cols <= 0 || !Number.isFinite(rows) || rows <= 0) {
    return null
  }
  return {
    cols: Math.max(1, Math.floor(cols)),
    rows: Math.max(1, Math.floor(rows))
  }
}

export class TerminalService {
  private backends: Map<ConnectionType, TerminalBackend> = new Map()
  private terminals: Map<string, TerminalTab> = new Map()
  private terminalConfigs: Map<string, TerminalConfig> = new Map()
  private pendingTerminalTitles: Map<string, string> = new Map()
  private pendingResizeByTerminal: Map<string, TerminalResizeTarget> = new Map()
  private buffers: Map<string, RingBuffer> = new Map()
  private headlessPtys: Map<string, TerminalType> = new Map()
  /**
   * Windows ConPTY only: a headless screen fed with the RAW pseudoconsole
   * bytes of the current runtime (including output hidden from the renderer),
   * i.e. where ConPTY itself believes the cursor is.
   */
  private pseudoconsoleShadowByTerminal: Map<string, TerminalType> = new Map()
  private pseudoconsoleRealignTimerByTerminal = new Map<
    string,
    ReturnType<typeof setTimeout>
  >()
  private pseudoconsoleRealigning = new Set<string>()
  private heldRestoredSshClearPrefixByTerminal = new Map<string, string>()
  private selectionByTerminal: Map<string, string> = new Map()
  private tasksByTerminal: Map<string, Record<string, CommandTask>> = new Map()
  private detachedTasksByTerminal: Map<string, Record<string, CommandTask>> = new Map()
  private activeTaskByTerminal: Map<string, string> = new Map()
  private readonly terminalActivityStore = new TerminalActivityStore(
    (activity) => {
      this.sendToRenderer('terminal:activity', { activity })
      this.persistActivitySnapshot(activity)
    }
  )
  private readonly activeManualActivityByTerminal = new Map<string, string>()
  private readonly pendingManualActivityStartByTerminal = new Map<
    string,
    { offset: number; startedAt: number }
  >()
  private readonly lastUserInputAtByTerminal = new Map<string, number>()
  private commandStartReservationByTerminal: Map<string, CommandStartReservation> = new Map()
  private deferredWritesDuringCommandStartByTerminal: Map<string, string[]> = new Map()
  private deferredWritesUntilTaskFinishByTaskId: Map<string, string[]> = new Map()
  private promptFileIoTailByTerminal: Map<string, Promise<void>> = new Map()
  private pendingUnixCommandDisplayByTerminal: Map<
    string,
    PendingUnixCommandDisplay
  > = new Map()
  private promptFileIoReleaseByCommandStartToken: Map<symbol, () => void> = new Map()
  private terminalInputSequenceTailByTerminal: Map<string, Promise<void>> = new Map()
  private commandStreamProtocolByTerminal: Map<string, CommandStreamProtocol> = new Map()
  private commandProtocolTokenByTerminal: Map<string, string | undefined> = new Map()
  private captureByTaskId: Map<string, CommandTranscriptCapture> = new Map()
  private readonly issuedCommandTaskIds = new Set<string>()
  private commandTaskIdFactory: () => string = uuidv4
  private runtimeGuardByTaskId: Map<string, TerminalRuntimeGuard> = new Map()
  /**
   * Bytes observed after dispatch but before a trustworthy capture boundary.
   * Unix discards this echo-prefixed staging capture once preexec is verified;
   * Windows promotes it as best-effort output when no sidecar capture exists.
   */
  private unverifiedCaptureByTaskId: Map<string, CommandTranscriptCapture> = new Map()
  private shellInputStateByTerminal: Map<string, TerminalShellInputState> = new Map()
  private lastShellSequenceByTerminal: Map<string, number> = new Map()
  private activeShellBoundaryByTerminal: Map<
    string,
    {
      sequence?: number
      nonce?: string
      legacy: boolean
      inputRevisionAtStart: number
    }
  > = new Map()
  private headlessWriteSeqByTerminal: Map<string, number> = new Map()
  private headlessFlushedSeqByTerminal: Map<string, number> = new Map()
  private outputFlowControllerByTerminal: Map<
    string,
    TerminalOutputFlowController
  > = new Map()
  private outputConsumersByTerminal: Map<string, Set<string>> = new Map()
  private retiringOutputDrainByTerminal: Map<string, Promise<void>> = new Map()
  private terminalOutputFailureGenerationByTerminal: Map<string, number> = new Map()
  private pendingTaskFinishByTerminal: Map<string, PendingTaskFinish> = new Map()
  private backendRuntimeGenerationByTerminal: Map<string, number> = new Map()
  private backendRuntimeActiveGenerationByTerminal: Map<string, number> =
    new Map()
  private nextBackendRuntimeGeneration = 0
  private commandTrackingWatcherByTaskId: Map<string, { cancelled: boolean }> = new Map()
  private terminalLifecycleTailByTerminal: Map<string, Promise<void>> = new Map()
  private terminalLifecycleEpochByTerminal: Map<string, number> = new Map()
  private terminalRuntimeSpawnTokenByTerminal: Map<string, symbol> = new Map()
  private pendingUnboundRuntimeCleanupByTerminal: Map<
    string,
    PendingUnboundRuntimeCleanup
  > = new Map()
  private windowsPromptBaselineByTerminal: Map<
    string,
    TerminalCommandTrackingToken
  > = new Map()
  private windowsManualPromptWatcherByTerminal: Map<
    string,
    WindowsManualPromptWatcher
  > = new Map()
  /**
   * Highest prompt sequence that any agent command or human input may
   * produce. Ambiguous failures retain this floor so delayed older prompts can
   * never complete newer input.
   */
  private windowsPromptSequenceFloorByTerminal: Map<string, number> = new Map()
  private bracketedPasteByTerminal = new Map<string, { active: boolean; prefix: string }>()
  private terminalInputRevisionByTerminal: Map<string, number> = new Map()
  private windowsInputRevisionCommitByTerminal: Map<
    string,
    { runtimeGeneration: number | undefined; tail: Promise<void> }
  > = new Map()
  private pendingInputReservationsByTerminal: Map<string, Set<symbol>> = new Map()
  private onTaskFinishedCallbacks: Map<string, (result: CommandResult) => void> = new Map()
  private primaryLocalTerminalId: string | null = null
  private rawEventPublisher: RawEventPublisher | null = null
  private persistTimer: ReturnType<typeof setTimeout> | null = null
  private historyFlushTimer: ReturnType<typeof setTimeout> | null = null
  private historyPendingSince: number | null = null
  private persistenceClosed = false
  private readonly terminalStateStore: TerminalStateStore | null
  private readonly terminalPersistenceStore: TerminalPersistenceStore | null
  private terminalHistoryEnabled: boolean
  /** Keep unread history intact when a transient restore failure starts a new stream. */
  private readonly historySuspendedTerminalIds = new Set<string>()
  /**
   * A failed close purge must complete before a reused terminal id can restore
   * history; otherwise the replacement could inherit the closed tab's rows.
   */
  private readonly pendingTerminalHistoryPurgeByTerminal = new Set<string>()
  private readonly pendingRestoredSshClearByTerminal = new Set<string>()
  /**
   * Persisted configurations whose runtime could not be restored yet. These
   * records stay durable across flushes until a live terminal supersedes them
   * or the user explicitly closes the tab.
   */
  private readonly pendingPersistedTerminals = new Map<
    string,
    PersistedTerminalRecord
  >()
  private commandTrackingPollIntervalMs = 250
  private commandTrackingMaxConsecutiveErrors = 8
  private commandTrackingPromptSyncPollIntervalMs = 50
  private commandTrackingPromptSyncTimeoutMs = 2000
  private commandTrackingIoTimeoutMs = 5000
  private promptFileRequestTimeoutMs = 5000
  private syntheticCommandQuietWindowMs = 1000
  private syntheticCommandMaxSyncWaitMs = 2000
  private commandCaptureRetentionBudgetBytes = 64 * 1024 * 1024
  private commandCaptureRetentionMaxRecords = 200
  private commandHistoryTombstoneMaxRecords = 200
  private readonly terminalIdsBeingKilled = new Set<string>()
  private readonly terminalClosedListeners = new Set<TerminalClosedListener>()

  constructor(options?: TerminalServiceOptions) {
    this.backends.set('local', new NodePtyBackend())
    this.backends.set('ssh', new SSHBackend())
    this.terminalStateStore = options?.terminalStateStore ?? null
    this.terminalPersistenceStore = options?.terminalPersistenceStore ?? null
    this.terminalHistoryEnabled = options?.terminalHistoryEnabled !== false
    if (!this.terminalHistoryEnabled) {
      this.terminalPersistenceStore?.clearAll()
    }
  }

  /** Disabling history erases it; repeated settings notifications are ignored. */
  setTerminalHistoryEnabled(enabled: boolean): void {
    const normalizedEnabled = enabled === true
    if (this.terminalHistoryEnabled === normalizedEnabled) return
    this.terminalHistoryEnabled = normalizedEnabled
    if (!normalizedEnabled) {
      this.clearHistoryFlushTimer()
      this.terminalPersistenceStore?.clearAll()
    }
  }

  isTerminalHistoryEnabled(): boolean {
    return this.terminalHistoryEnabled
  }

  setRawEventPublisher(publisher: RawEventPublisher): void {
    this.rawEventPublisher = publisher
  }

  onTerminalClosed(listener: TerminalClosedListener): () => void {
    this.terminalClosedListeners.add(listener)
    return () => {
      this.terminalClosedListeners.delete(listener)
    }
  }

  private listRenderableTerminals(): TerminalTabSnapshot[] {
    return Array.from(this.terminals.values()).map((terminal) => ({
      id: terminal.id,
      title: terminal.title,
      type: terminal.type,
      cols: terminal.cols,
      rows: terminal.rows,
      runtimeState: terminal.runtimeState,
      lastExitCode: terminal.lastExitCode,
      remoteOs: terminal.remoteOs,
      systemInfo: terminal.systemInfo,
      ...(terminal.connectionStatus
        ? { connectionStatus: terminal.connectionStatus }
        : {}),
      monitorIdentity: this.getMonitorIdentity(terminal.id) ?? undefined
    }))
  }

  private publishTerminalTabsChanged(): void {
    this.sendToRenderer('terminal:tabs', {
      terminals: this.listRenderableTerminals()
    })
  }

  private inferRemoteOsFromSystemInfo(
    systemInfo?: TerminalTab['systemInfo']
  ): 'unix' | 'windows' | undefined {
    if (!systemInfo) return undefined

    const platform = String(systemInfo.platform || '').trim().toLowerCase()
    if (platform === 'win32' || platform === 'windows') {
      return 'windows'
    }
    if (platform === 'linux' || platform === 'darwin' || platform === 'unix') {
      return 'unix'
    }

    const osName = String(systemInfo.os || '').trim().toLowerCase()
    if (osName.includes('windows')) {
      return 'windows'
    }
    if (osName) {
      return 'unix'
    }

    return undefined
  }

  private hydrateTerminalRuntimeMetadata(
    terminalId: string,
    guard?: TerminalRuntimeGuard,
    options?: TerminalMetadataAccessOptions
  ): boolean {
    const filesystemRuntime = options?.filesystem
      ? this.getTerminalFilesystemRuntime(
        terminalId,
        guard,
        'filesystem runtime metadata hydration'
      )
      : undefined
    const terminal = filesystemRuntime?.terminal
      ?? (guard
        ? this.getTerminalOrThrow(terminalId, guard)
        : this.terminals.get(terminalId))
    if (!terminal) return false

    const backend = filesystemRuntime?.backend ?? this.getBackend(terminal.type)
    const metadataGuard = filesystemRuntime?.runtimeGuard ?? guard
    const metadataPtyId = metadataGuard?.expectedPtyId ?? terminal.ptyId
    let shouldPublishTabsChanged = false

    const backendRemoteOs = filesystemRuntime
      ? this.readGuardedFilesystemMetadata(
        filesystemRuntime,
        'filesystem runtime OS metadata read',
        () => backend.getRemoteOs(metadataPtyId)
      )
      : (() => {
        if (metadataGuard) {
          this.assertTerminalRuntimeGuard(
            metadataGuard,
            'runtime OS metadata read'
          )
        }
        const value = backend.getRemoteOs(metadataPtyId)
        if (metadataGuard) {
          this.assertTerminalRuntimeGuard(
            metadataGuard,
            'runtime OS metadata read'
          )
        }
        return value
      })()
    const remoteOs =
      backendRemoteOs ?? this.inferRemoteOsFromSystemInfo(terminal.systemInfo)
    if (remoteOs && terminal.remoteOs !== remoteOs) {
      if (filesystemRuntime) {
        this.assertTerminalFilesystemRuntimeGuard(
          filesystemRuntime.runtimeGuard,
          'filesystem runtime OS metadata commit'
        )
      } else if (metadataGuard) {
        this.assertTerminalRuntimeGuard(
          metadataGuard,
          'runtime OS metadata commit'
        )
      }
      terminal.remoteOs = remoteOs
      shouldPublishTabsChanged = true
    }

    if (!terminal.systemInfo) {
      const metadataRuntimeGeneration =
        this.backendRuntimeGenerationByTerminal.get(terminalId) ?? 0
      const systemInfoRead = filesystemRuntime
        ? this.dispatchGuardedFileOperation({
          guard: filesystemRuntime.runtimeGuard,
          operation: 'filesystem system-information read',
          mutation: false,
          dispatch: () => backend.getSystemInfo(metadataPtyId)
        })
        : (async () => {
          if (metadataGuard) {
            this.assertTerminalRuntimeGuard(
              metadataGuard,
              'system-information read'
            )
          }
          const info = await backend.getSystemInfo(metadataPtyId)
          if (metadataGuard) {
            this.assertTerminalRuntimeGuard(
              metadataGuard,
              'system-information read',
              { operationWasDispatched: true }
            )
          }
          return info
        })()
      void systemInfoRead.then((info) => {
        if (!info) return

        if (filesystemRuntime) {
          this.assertTerminalFilesystemRuntimeGuard(
            filesystemRuntime.runtimeGuard,
            'filesystem system-information metadata commit'
          )
        } else if (metadataGuard) {
          this.assertTerminalRuntimeGuard(
            metadataGuard,
            'system-information metadata commit'
          )
        }
        const latest = this.terminals.get(terminalId)
        if (
          !latest ||
          latest !== terminal ||
          latest.ptyId !== metadataPtyId ||
          this.backendRuntimeGenerationByTerminal.get(terminalId) !==
            metadataRuntimeGeneration
        ) return

        const nextBackendRemoteOs = filesystemRuntime
          ? this.readGuardedFilesystemMetadata(
            filesystemRuntime,
            'filesystem runtime OS metadata refresh',
            () => backend.getRemoteOs(metadataPtyId)
          )
          : backend.getRemoteOs(metadataPtyId)
        if (metadataGuard && !filesystemRuntime) {
          this.assertTerminalRuntimeGuard(
            metadataGuard,
            'runtime OS metadata refresh'
          )
        }
        const nextRemoteOs =
          latest.remoteOs ??
          nextBackendRemoteOs ??
          this.inferRemoteOsFromSystemInfo(info)
        if (filesystemRuntime) {
          this.assertTerminalFilesystemRuntimeGuard(
            filesystemRuntime.runtimeGuard,
            'filesystem runtime metadata commit'
          )
        } else if (metadataGuard) {
          this.assertTerminalRuntimeGuard(
            metadataGuard,
            'runtime metadata commit'
          )
        }

        let shouldPublishLatest = false
        if (!latest.systemInfo) {
          latest.systemInfo = info
          shouldPublishLatest = true
        }
        if (nextRemoteOs && latest.remoteOs !== nextRemoteOs) {
          latest.remoteOs = nextRemoteOs
          shouldPublishLatest = true
        }

        if (shouldPublishLatest) {
          this.publishTerminalTabsChanged()
        }
      }).catch(() => {
        // Runtime metadata discovery is best-effort; guarded commits above
        // prevent a stale read from mutating a replacement runtime.
      })
    }

    return shouldPublishTabsChanged
  }

  private getBackend(type: ConnectionType): TerminalBackend {
    const backend = this.backends.get(type)
    if (!backend) {
      throw new Error(`No backend found for connection type: ${type}`)
    }
    return backend
  }

  private backendUsesPowerShellSidecar(
    terminal: TerminalTab | undefined
  ): boolean {
    if (!terminal) return false
    return (
      this.getBackend(terminal.type).getCommandTrackingMode?.(
        terminal.ptyId
      ) === 'windows-powershell-sidecar'
    )
  }

  private getCommandShellFamily(
    terminal: TerminalTab | undefined
  ): TerminalCommandShellFamily | undefined {
    if (!terminal) return undefined
    const declaredFamily = this.getBackend(
      terminal.type
    ).getCommandShellFamily?.(terminal.ptyId)
    if (declaredFamily) return declaredFamily
    if (this.backendUsesPowerShellSidecar(terminal)) return 'powershell'
    if (terminal.remoteOs === 'windows') return 'powershell'
    if (terminal.remoteOs === 'unix') return 'unix'
    return undefined
  }

  /**
   * Command lifecycle behavior follows the interactive shell protocol, not
   * the filesystem host. PowerShell Core on macOS/Linux keeps Unix path
   * semantics while using the same prompt-file sidecar as Windows.
   */
  private usesPowerShellCommandLifecycle(
    terminal: TerminalTab | undefined
  ): boolean {
    return this.getCommandShellFamily(terminal) === 'powershell'
  }

  private canObserveManualPowerShellPrompt(
    terminalId: string,
    terminal: TerminalTab
  ): boolean {
    if (!this.usesPowerShellCommandLifecycle(terminal)) {
      return false
    }
    const activeTask = this.getActiveTask(terminalId)
    return (
      !activeTask ||
      (this.backendUsesPowerShellSidecar(terminal) &&
        activeTask.observedShellPromptSequence !== undefined)
    )
  }

  private runtimeNeedsInitializationSilence(
    config: TerminalConfig,
    ptyId: string
  ): boolean {
    if (config.type === 'ssh') return true
    if (config.type !== 'local') return false
    const backend = this.getBackend(config.type)
    const declaredFamily = backend.getCommandShellFamily?.(ptyId)
    if (declaredFamily) return declaredFamily === 'powershell'
    if (
      backend.getCommandTrackingMode?.(ptyId) ===
      'windows-powershell-sidecar'
    ) return true
    if (typeof backend.getCommandShellFamily === 'function') return false
    return (
      os.platform() === 'win32'
    )
  }

  private getFileSystemBackend(
    terminal: TerminalTab,
  ): TerminalBackend & TerminalFileSystemBackend {
    if (terminal.capabilities?.supportsFilesystem !== true) {
      throw new Error(
        `Connection type ${terminal.type} does not support filesystem operations.`,
      )
    }
    const backend = this.getBackend(terminal.type)
    if (!isTerminalFileSystemBackend(backend)) {
      throw new Error(
        `Connection type ${terminal.type} does not support filesystem operations.`,
      )
    }
    return backend
  }

  assertTerminalFilesystemRuntimeGuard(
    guard: TerminalRuntimeGuard,
    operation: string,
    options?: {
      mutation?: boolean
      operationWasDispatched?: boolean
    }
  ): TerminalTab {
    const operationWasDispatched = options?.operationWasDispatched === true
    const terminal = this.assertTerminalRuntimeGuard(guard, operation, {
      outcomeUnknown:
        options?.mutation === true && operationWasDispatched,
      operationWasDispatched
    })
    if (terminal.capabilities?.supportsFilesystem !== true) {
      throw new Error(
        `Connection type ${terminal.type} does not support filesystem operations.`
      )
    }
    if (!this.canUseFilesystemForTerminal(terminal)) {
      throw new TerminalRuntimeChangedError(
        guard.terminalId,
        options?.mutation === true && operationWasDispatched,
        operation,
        { operationWasDispatched }
      )
    }
    return terminal
  }

  /**
   * Acquire an ownership-layer lease for a filesystem operation. The backend
   * lookup deliberately happens only after terminal identity, capability, and
   * active-generation admission have succeeded; callers must still pass the
   * returned lease to every asynchronous path-resolution and dispatch step.
   */
  getTerminalFilesystemRuntime(
    terminalId: string,
    guard?: TerminalRuntimeGuard,
    operation = 'filesystem operation'
  ): TerminalFilesystemRuntime {
    const runtimeGuard = guard ?? this.createTerminalRuntimeGuard(terminalId)
    const terminal = this.getTerminalOrThrow(terminalId, runtimeGuard)
    this.assertTerminalFilesystemRuntimeGuard(runtimeGuard, operation)
    const backend = this.getFileSystemBackend(terminal)
    return Object.freeze({ terminal, backend, runtimeGuard })
  }

  private mergeTerminalConfigForIdempotent(existing: TerminalConfig, incoming: TerminalConfig): TerminalConfig {
    if (existing.type !== incoming.type) {
      return normalizeTerminalConfigForRuntime(existing)
    }
    return normalizeTerminalConfigForRuntime({
      ...existing,
      ...incoming,
      id: existing.id,
      type: existing.type
    } as TerminalConfig)
  }

  private resolveUniqueTitleForTerminal(title: string, terminalId: string): string {
    return resolveUniqueTerminalTitle(
      title,
      [
        ...Array.from(this.terminals.values())
          .filter((terminal) => terminal.id !== terminalId)
          .map((terminal) => terminal.title),
        ...Array.from(this.pendingTerminalTitles.entries())
          .filter(([pendingTerminalId]) => pendingTerminalId !== terminalId)
          .map(([, pendingTitle]) => pendingTitle)
      ]
    )
  }

  private reserveUniqueTitleForTerminal(title: string, terminalId: string): string {
    const uniqueTitle = this.resolveUniqueTitleForTerminal(title, terminalId)
    this.pendingTerminalTitles.set(terminalId, uniqueTitle)
    return uniqueTitle
  }

  private releaseReservedTitleForTerminal(terminalId: string, title: string): void {
    if (this.pendingTerminalTitles.get(terminalId) !== title) {
      return
    }
    this.pendingTerminalTitles.delete(terminalId)
  }

  private extractTerminalConfigForPersist(terminal: TerminalTab): TerminalConfig | null {
    const existing = this.terminalConfigs.get(terminal.id)
    if (existing) {
      return normalizeTerminalConfigForRuntime({
        ...existing,
        id: terminal.id,
        title: terminal.title,
        cols: terminal.cols,
        rows: terminal.rows
      } as TerminalConfig)
    }

    if (terminal.type === 'local') {
      return {
        type: 'local',
        id: terminal.id,
        title: terminal.title,
        cols: terminal.cols > 0 ? terminal.cols : 80,
        rows: terminal.rows > 0 ? terminal.rows : 24
      }
    }

    return null
  }

  private getPersistableRecords(): PersistedTerminalRecord[] {
    const records: PersistedTerminalRecord[] = []
    const liveTerminalIds = new Set<string>()
    Array.from(this.terminals.values()).forEach((terminal) => {
      const config = this.extractTerminalConfigForPersist(terminal)
      if (!config) return
      liveTerminalIds.add(terminal.id)
      records.push({
        id: terminal.id,
        config
      })
    })
    this.pendingPersistedTerminals.forEach((record, id) => {
      if (!liveTerminalIds.has(id)) {
        records.push(record)
      }
    })
    return records
  }

  private forgetPendingPersistedTerminal(terminalId: string): void {
    this.pendingPersistedTerminals.delete(terminalId)
  }

  private persistTerminalStateNow(): void {
    if (this.terminalStateStore) {
      this.terminalStateStore.save(this.getPersistableRecords())
    }
  }

  private flushHistoryNow(): void {
    this.clearHistoryFlushTimer()
    this.terminalPersistenceStore?.flush()
  }

  private schedulePersistTerminalState(): void {
    if (!this.terminalStateStore || this.persistenceClosed) return
    if (this.persistTimer) clearTimeout(this.persistTimer)
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null
      try {
        this.persistTerminalStateNow()
      } catch (error) {
        console.error('[TerminalService] Failed to save terminal tab state:', error)
      }
    }, TAB_STATE_SAVE_DELAY_MS)
  }

  private scheduleHistoryFlush(): void {
    const store = this.terminalPersistenceStore
    if (!store || this.persistenceClosed) return
    const now = Date.now()
    this.historyPendingSince ??= now
    const remainingWait =
      this.historyPendingSince + HISTORY_FLUSH_MAX_WAIT_MS - now
    if (
      store.getPendingUtf8Bytes() >= HISTORY_FLUSH_MAX_PENDING_UTF8_BYTES ||
      remainingWait <= 0
    ) {
      this.flushHistorySafely()
      return
    }
    if (this.historyFlushTimer) clearTimeout(this.historyFlushTimer)
    this.historyFlushTimer = setTimeout(
      () => this.flushHistorySafely(),
      Math.min(HISTORY_FLUSH_DELAY_MS, remainingWait),
    )
  }

  private flushHistorySafely(): void {
    try {
      this.flushHistoryNow()
    } catch (error) {
      console.error('[TerminalService] Failed to flush terminal history:', error)
      const store = this.terminalPersistenceStore
      if (
        store &&
        !this.persistenceClosed &&
        store.hasPendingWrites()
      ) {
        this.historyPendingSince = Date.now()
        if (this.historyFlushTimer) clearTimeout(this.historyFlushTimer)
        this.historyFlushTimer = setTimeout(
          () => this.flushHistorySafely(),
          HISTORY_FLUSH_MAX_WAIT_MS,
        )
      }
    }
  }

  private clearHistoryFlushTimer(): void {
    if (this.historyFlushTimer) {
      clearTimeout(this.historyFlushTimer)
      this.historyFlushTimer = null
    }
    this.historyPendingSince = null
  }

  flushPersistedState(): void {
    if (this.persistenceClosed) return
    if (this.persistTimer) {
      clearTimeout(this.persistTimer)
      this.persistTimer = null
    }
    try {
      this.persistTerminalStateNow()
    } finally {
      this.flushHistoryNow()
    }
  }

  closePersistedState(): void {
    if (this.persistenceClosed) return
    try {
      this.flushPersistedState()
    } catch (error) {
      console.error('[TerminalService] Failed to flush terminal persistence on close:', error)
    } finally {
      this.persistenceClosed = true
      try {
        this.terminalPersistenceStore?.close()
      } catch (error) {
        console.error('[TerminalService] Failed to close terminal persistence:', error)
      }
    }
  }

  private getTerminalLifecycleEpoch(terminalId: string): number {
    return this.terminalLifecycleEpochByTerminal.get(terminalId) ?? 0
  }

  private tryReleaseTerminalLifecycleEpoch(terminalId: string): void {
    if (
      this.terminals.has(terminalId) ||
      this.terminalLifecycleTailByTerminal.has(terminalId) ||
      this.terminalRuntimeSpawnTokenByTerminal.has(terminalId) ||
      this.pendingUnboundRuntimeCleanupByTerminal.has(terminalId)
    ) {
      return
    }
    this.terminalLifecycleEpochByTerminal.delete(terminalId)
  }

  private invalidateTerminalLifecycle(terminalId: string): void {
    this.terminalLifecycleEpochByTerminal.set(
      terminalId,
      this.getTerminalLifecycleEpoch(terminalId) + 1
    )
  }

  private isTerminalLifecycleCurrent(
    terminalId: string,
    expectedEpoch: number
  ): boolean {
    return this.getTerminalLifecycleEpoch(terminalId) === expectedEpoch
  }

  private ensurePendingUnboundRuntimeStopped(terminalId: string): void {
    const pending = this.pendingUnboundRuntimeCleanupByTerminal.get(terminalId)
    if (!pending) return
    try {
      this.getBackend(pending.terminalType).kill(pending.ptyId)
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      throw new Error(
        `Terminal ${JSON.stringify(terminalId)} cannot start another backend runtime because cleanup of the previous unbound runtime failed: ${detail}`
      )
    }
    if (
      this.pendingUnboundRuntimeCleanupByTerminal.get(terminalId) === pending
    ) {
      this.pendingUnboundRuntimeCleanupByTerminal.delete(terminalId)
    }
  }

  private runTerminalLifecycleOperation<T>(
    terminalId: string,
    operation: (expectedEpoch: number) => Promise<T>
  ): Promise<T> {
    const expectedEpoch = this.getTerminalLifecycleEpoch(terminalId)
    const predecessor =
      this.terminalLifecycleTailByTerminal.get(terminalId) ?? Promise.resolve()
    const result = predecessor
      .catch(() => {})
      .then(() => {
        this.ensurePendingUnboundRuntimeStopped(terminalId)
        return operation(expectedEpoch)
      })
    const settledTail = result.then(
      () => undefined,
      () => undefined
    )
    this.terminalLifecycleTailByTerminal.set(terminalId, settledTail)
    void settledTail.finally(() => {
      if (
        this.terminalLifecycleTailByTerminal.get(terminalId) === settledTail
      ) {
        this.terminalLifecycleTailByTerminal.delete(terminalId)
        this.tryReleaseTerminalLifecycleEpoch(terminalId)
      }
    })
    return result
  }

  private beginTerminalRuntimeSpawn(terminalId: string): symbol {
    if (this.terminalRuntimeSpawnTokenByTerminal.has(terminalId)) {
      throw new Error(
        `Terminal ${JSON.stringify(terminalId)} already has a backend spawn in progress.`
      )
    }
    const token = Symbol(terminalId)
    this.terminalRuntimeSpawnTokenByTerminal.set(terminalId, token)
    return token
  }

  private finishTerminalRuntimeSpawn(terminalId: string, token: symbol): void {
    if (this.terminalRuntimeSpawnTokenByTerminal.get(terminalId) === token) {
      this.terminalRuntimeSpawnTokenByTerminal.delete(terminalId)
      this.tryReleaseTerminalLifecycleEpoch(terminalId)
    }
  }

  private clearPendingUnboundRuntimeCleanup(
    terminalId: string,
    terminalType: ConnectionType,
    ptyId: string
  ): void {
    const pending = this.pendingUnboundRuntimeCleanupByTerminal.get(terminalId)
    if (
      pending?.terminalType === terminalType &&
      pending.ptyId === ptyId
    ) {
      this.pendingUnboundRuntimeCleanupByTerminal.delete(terminalId)
    }
  }

  private stopUnboundBackendRuntime(
    terminalId: string,
    terminalType: ConnectionType,
    ptyId: string
  ): void {
    const pending: PendingUnboundRuntimeCleanup = { terminalType, ptyId }
    this.pendingUnboundRuntimeCleanupByTerminal.set(terminalId, pending)
    try {
      this.getBackend(terminalType).kill(ptyId)
      if (
        this.pendingUnboundRuntimeCleanupByTerminal.get(terminalId) === pending
      ) {
        this.pendingUnboundRuntimeCleanupByTerminal.delete(terminalId)
      }
    } catch (error) {
      console.warn(
        `[TerminalService] Failed to stop unbound terminal runtime ${ptyId}.`,
        error
      )
    }
  }

  private applyPendingResizeToSpawnedRuntime(
    terminalId: string,
    terminalType: ConnectionType,
    ptyId: string,
    config: TerminalConfig,
    expectedEpoch: number,
    operation: string
  ): TerminalConfig {
    let nextConfig = config
    while (true) {
      if (!this.isTerminalLifecycleCurrent(terminalId, expectedEpoch)) {
        throw new TerminalRuntimeChangedError(terminalId, false, operation)
      }
      const pendingResize = this.pendingResizeByTerminal.get(terminalId)
      if (!pendingResize) return nextConfig
      this.pendingResizeByTerminal.delete(terminalId)
      try {
        this.getBackend(terminalType).resize(
          ptyId,
          pendingResize.cols,
          pendingResize.rows
        )
      } catch (error) {
        if (!this.pendingResizeByTerminal.has(terminalId)) {
          this.pendingResizeByTerminal.set(terminalId, pendingResize)
        }
        throw error
      }
      nextConfig = normalizeTerminalConfigForRuntime({
        ...nextConfig,
        cols: pendingResize.cols,
        rows: pendingResize.rows
      } as TerminalConfig)
    }
  }

  private async spawnBackendRuntime(
    initialConfig: TerminalConfig
  ): Promise<{ config: TerminalConfig; ptyId: string }> {
    const backend = this.getBackend(initialConfig.type)
    const ptyId = await backend.spawn(initialConfig)
    return { config: initialConfig, ptyId }
  }

  private clearWindowsPromptRuntimeState(terminalId: string): void {
    const manualWatcher = this.windowsManualPromptWatcherByTerminal.get(terminalId)
    if (manualWatcher) manualWatcher.cancelled = true
    this.windowsManualPromptWatcherByTerminal.delete(terminalId)
    this.windowsPromptBaselineByTerminal.delete(terminalId)
    this.windowsPromptSequenceFloorByTerminal.delete(terminalId)
    this.bracketedPasteByTerminal.delete(terminalId)
    this.terminalInputRevisionByTerminal.delete(terminalId)
    this.pendingManualActivityStartByTerminal.delete(terminalId)
    this.windowsInputRevisionCommitByTerminal.delete(terminalId)
    // A stale sequence owns its captured Set. Replacing the map entry means
    // its eventual finally block cannot delete reservations for this runtime.
    this.pendingInputReservationsByTerminal.delete(terminalId)
  }

  private inspectTerminalInput(
    terminalId: string,
    data: string
  ): { submitted: boolean; active: boolean; prefix: string } {
    const previous = this.bracketedPasteByTerminal.get(terminalId)
    const input = previous?.prefix ? previous.prefix + data : data
    let active = previous?.active ?? false
    let submitted = false
    for (let index = 0; index < input.length; index += 1) {
      const code = input.charCodeAt(index)
      if (code === 27) {
        const delimiter = active ? '\x1b[201~' : '\x1b[200~'
        if (input.startsWith(delimiter, index)) {
          active = !active
          index += delimiter.length - 1
        } else if (input.length - index < delimiter.length && delimiter.startsWith(input.slice(index))) {
          // Carry at most the five bytes of an incomplete delimiter across writes.
          return { submitted, active, prefix: input.slice(index) }
        }
      } else if (!active && (code === 13 || code === 10 || code === 3)) {
        submitted = true
      }
    }
    return { submitted, active, prefix: '' }
  }

  private noteWindowsPowerShellInputIdle(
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
    const terminal = this.terminals.get(terminalId)
    if (terminal) {
      const baseline = this.getWindowsPromptBaselineWithoutIo(
        terminalId,
        terminal
      )
      if (baseline && sequence >= baseline.baselineSequence) {
        this.rememberWindowsPromptBaseline(terminalId, baseline, sequence)
      }
    }
    const watcher = this.windowsManualPromptWatcherByTerminal.get(terminalId)
    if (watcher?.expectedInputRevision === inputRevision) {
      watcher.inputIdleSequence = Math.max(
        watcher.inputIdleSequence || 0,
        sequence
      )
      this.tryCompleteWindowsManualPromptWatcher(terminalId)
    }
  }

  private advanceTerminalRuntimeGeneration(terminalId: string): number {
    this.nextBackendRuntimeGeneration += 1
    const runtimeGeneration = this.nextBackendRuntimeGeneration
    this.backendRuntimeGenerationByTerminal.set(terminalId, runtimeGeneration)
    return runtimeGeneration
  }

  private registerBackendRuntimeHandlers(
    terminalId: string,
    terminalType: ConnectionType,
    ptyId: string
  ): void {
    this.clearWindowsPromptRuntimeState(terminalId)
    this.pendingUnixCommandDisplayByTerminal.delete(terminalId)
    const runtimeGeneration =
      this.advanceTerminalRuntimeGeneration(terminalId)
    this.backendRuntimeActiveGenerationByTerminal.set(
      terminalId,
      runtimeGeneration
    )
    const backend = this.getBackend(terminalType)
    this.synchronizeCommandStreamProtocol(terminalId, backend, ptyId)
    let runtimeExited = false
    const isCurrentRuntime = (): boolean => {
      const terminal = this.terminals.get(terminalId)
      return (
        !runtimeExited &&
        terminal?.ptyId === ptyId &&
        this.backendRuntimeGenerationByTerminal.get(terminalId) ===
          runtimeGeneration
      )
    }
    this.outputFlowControllerByTerminal.get(terminalId)?.dispose()
    const headless = this.headlessPtys.get(terminalId)
    const outputFlowController = new TerminalOutputFlowController({
      runtimeGeneration,
      writeHeadless: headless
        ? (data, callback) => headless.write(data, callback)
        : undefined,
      pauseSource: () => {
        if (isCurrentRuntime()) backend.pauseOutput?.(ptyId)
      },
      resumeSource: () => {
        if (isCurrentRuntime()) backend.resumeOutput?.(ptyId)
      },
      onHeadlessFailure: (error) => {
        this.handleTerminalOutputFailure(
          terminalId,
          terminalType,
          ptyId,
          runtimeGeneration,
          error
        )
      }
    })
    for (const consumerId of this.outputConsumersByTerminal.get(terminalId) || []) {
      outputFlowController.attachRendererConsumer(consumerId)
    }
    this.outputFlowControllerByTerminal.set(terminalId, outputFlowController)
    const failedGeneration =
      this.terminalOutputFailureGenerationByTerminal.get(terminalId)
    if (
      Number.isSafeInteger(failedGeneration) &&
      failedGeneration !== runtimeGeneration
    ) {
      // A replacement runtime can be silent until its first prompt. Publish a
      // zero-byte generation boundary so a failed visible parser can rebuild
      // immediately from the retained buffer without waiting for new output.
      this.sendToRenderer('terminal:data', {
        terminalId,
        data: '',
        offset: this.getCurrentOffset(terminalId),
        runtimeGeneration,
        ...this.getRenderMetadata(terminalId)
      })
    }
    backend.onData(ptyId, (data: string) => {
      if (!isCurrentRuntime()) return
      try {
        this.synchronizeCommandStreamProtocol(terminalId, backend, ptyId)
        this.handleData(terminalId, data, isCurrentRuntime)
      } catch (error) {
        this.handleTerminalOutputFailure(
          terminalId,
          terminalType,
          ptyId,
          runtimeGeneration,
          error instanceof Error ? error : new Error(String(error))
        )
      }
    })
    backend.onStatus?.(ptyId, (event) => {
      if (!isCurrentRuntime()) return
      this.recordConnectionStatus(terminalId, event)
    })
    backend.onExit(ptyId, (code: number) => {
      if (!isCurrentRuntime()) return
      runtimeExited = true
      this.handleExit(terminalId, code, {
        expectedPtyId: ptyId,
        expectedRuntimeGeneration: runtimeGeneration
      })
    })
  }

  private synchronizeCommandStreamProtocol(
    terminalId: string,
    backend: TerminalBackend,
    ptyId: string
  ): void {
    const runtimeToken = backend.getCommandProtocolToken?.(ptyId)
    const hasCurrentToken = this.commandProtocolTokenByTerminal.has(terminalId)
    const currentToken = this.commandProtocolTokenByTerminal.get(terminalId)
    if (
      hasCurrentToken &&
      currentToken === runtimeToken &&
      this.commandStreamProtocolByTerminal.has(terminalId)
    ) {
      return
    }

    // SSH learns the remote OS after registration. Its Unix token becomes
    // visible before the injected hook can emit protocol data, so replacing
    // the empty/legacy parser here keeps Windows on the legacy namespace while
    // binding Unix parsing to the runtime-private namespace.
    this.commandProtocolTokenByTerminal.set(terminalId, runtimeToken)
    this.commandStreamProtocolByTerminal.set(
      terminalId,
      new CommandStreamProtocol(runtimeToken)
    )
  }

  async restorePersistedTerminals(): Promise<RestoreTerminalResult> {
    if (!this.terminalStateStore) {
      return { restored: [], failed: [] }
    }

    const records = this.terminalStateStore.load()
    if (records.length === 0) {
      this.terminalPersistenceStore?.retainTerminals([])
      return { restored: [], failed: [] }
    }

    const restored: string[] = []
    const failed: Array<{ id: string; reason: string }> = []

    // Seed the pending set before any create call can schedule a debounced
    // persistence flush. A failed or not-yet-attempted record must not be
    // dropped while a long restore sequence is still in progress.
    records.forEach((record) => {
      this.pendingPersistedTerminals.set(record.id, record)
    })

    for (const record of records) {
      // A close received while restore is awaiting another backend must win;
      // deleting the pending record is the explicit user intent to forget it.
      if (!this.pendingPersistedTerminals.has(record.id)) {
        continue
      }
      try {
        await this.createTerminal(record.config)
        this.forgetPendingPersistedTerminal(record.id)
        restored.push(record.id)
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        failed.push({ id: record.id, reason })
      }
    }

    this.terminalPersistenceStore?.retainTerminals(
      records.map((record) => record.id),
    )
    this.persistTerminalStateNow()

    return { restored, failed }
  }

  private printBanner(
    terminalId: string,
    runtimeGuard: TerminalRuntimeGuard
  ): void {
    // ANSI Shadow font for "GyShell"
    // Using \x1b[36m for Cyan color
    const banner = `\r\n\x1b[36m  ____         ____  _          _ _ \r\n / ___|_   _  / ___|| |__   ___| | |\r\n| |  _| | | | \\___ \\| '_ \\ / _ \\ | |\r\n| |_| | |_| |  ___) | | | |  __/ | |\r\n \\____|\\__, | |____/|_| |_|\\___|_|_|\r\n       |___/                        \x1b[0m\r\n`

    // Small delay to ensure shell is ready. The timer is runtime-bound so an
    // old first-tab callback cannot write into a same-ID replacement.
    setTimeout(() => {
      try {
        this.assertTerminalRuntimeGuard(runtimeGuard, 'terminal banner write')
      } catch {
        return
      }
      // Inject the banner directly into the local display state without
      // routing it through command-output capture.
      this.appendSyntheticDisplayData(terminalId, banner)
      // Once the shell is up the banner lands below the live prompt. Hand the
      // viewport back to ConPTY so the prompt is redrawn below the banner.
      const tab = this.terminals.get(terminalId)
      if (tab && !tab.isInitializing && tab.runtimeState === 'ready') {
        this.alignRendererWithPseudoconsole(terminalId, { newRuntime: false })
      }
    }, 500)
  }

  async createTerminal(rawConfig: TerminalConfig): Promise<TerminalTab> {
    const normalizedConfig = normalizeTerminalConfigForRuntime(rawConfig)
    const terminal = await this.runTerminalLifecycleOperation(
      normalizedConfig.id,
      async (expectedEpoch) =>
        await this.createTerminalWithinLifecycle(
          normalizedConfig,
          expectedEpoch
        )
    )
    this.forgetPendingPersistedTerminal(normalizedConfig.id)
    return terminal
  }

  async createTerminalWithRuntimeGuard(
    rawConfig: TerminalConfig
  ): Promise<TerminalCreationRuntime> {
    const normalizedConfig = normalizeTerminalConfigForRuntime(rawConfig)
    const runtime = await this.runTerminalLifecycleOperation(
      normalizedConfig.id,
      async (expectedEpoch) => {
        const terminal = await this.createTerminalWithinLifecycle(
          normalizedConfig,
          expectedEpoch
        )
        const runtimeGuard = this.createTerminalRuntimeGuard(terminal.id)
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
    this.forgetPendingPersistedTerminal(normalizedConfig.id)
    return runtime
  }

  private async restoreTerminalPersistence(
    terminalId: string,
    headless: TerminalType,
    config: TerminalConfig,
    expectedEpoch: number,
  ): Promise<boolean> {
    const store = this.terminalPersistenceStore
    if (!this.terminalHistoryEnabled || !store) return false
    const assertCurrent = (): void => {
      if (
        !this.isTerminalLifecycleCurrent(terminalId, expectedEpoch) ||
        this.headlessPtys.get(terminalId) !== headless
      ) {
        throw new TerminalRuntimeChangedError(terminalId, false, 'terminal history restore')
      }
    }
    if (this.pendingTerminalHistoryPurgeByTerminal.has(terminalId)) {
      assertCurrent()
      try {
        store.deleteTerminalVisibleHistory(terminalId)
        this.pendingTerminalHistoryPurgeByTerminal.delete(terminalId)
      } catch (error) {
        this.historySuspendedTerminalIds.add(terminalId)
        console.warn(
          `[TerminalService] Failed to finish deleting durable visual history for reused terminal ${terminalId}.`,
          error,
        )
        return false
      }
    }
    try {
      const restored = store.restoreTerminal(terminalId, {
        maxVisibleCharacters: MAX_BUFFER_SIZE,
      })
      this.buffers.set(terminalId, {
        content: restored.visible.data,
        offset: restored.visible.endOffset,
      })
      this.terminalActivityStore.clearTerminal(terminalId)
      this.terminalActivityStore.hydrate(
        restored.activities.map(({ runtimeGeneration: _generation, ...activity }) => activity),
      )
      await this.replayIntoHeadlessTerminal(headless, restored.visible.data)
      assertCurrent()
      const plan = planSessionResume({
        terminalId,
        visible: restored.visible,
        activities: restored.activities,
        previousBoundary: store.listSessionBoundaries(terminalId).at(-1),
        latestAgentCommand: store.getLatestAgentCommand(terminalId),
        now: Date.now(),
        boundaryId: uuidv4(),
      })
      if (plan.kind === 'fresh') return false
      store.recordSessionBoundary(plan.boundary)
      if (plan.kind === 'new-boundary') {
        this.appendSyntheticDisplayData(terminalId, plan.spacing)
        await this.replayIntoHeadlessTerminal(headless, plan.spacing)
        assertCurrent()
      }
      if (config.type === 'ssh') {
        this.pendingRestoredSshClearByTerminal.add(terminalId)
      }
      return true
    } catch (error) {
      // A close during asynchronous replay owns cleanup. Never republish its
      // buffer or write a boundary for the cancelled runtime.
      assertCurrent()
      console.warn(
        `[TerminalService] Failed to restore durable terminal history for ${config.id}.`,
        error,
      )
      headless.reset()
      this.buffers.set(terminalId, { content: '', offset: 0 })
      this.terminalActivityStore.clearTerminal(terminalId)
      this.pendingRestoredSshClearByTerminal.delete(terminalId)
      this.heldRestoredSshClearPrefixByTerminal.delete(terminalId)
      if (error instanceof TerminalPersistenceCorruptError) {
        try {
          store.deleteTerminalVisibleHistory(terminalId)
        } catch (deleteError) {
          this.historySuspendedTerminalIds.add(terminalId)
          console.warn(
            `[TerminalService] Failed to discard corrupt terminal history for ${config.id}.`,
            deleteError,
          )
        }
      } else {
        // Busy/read-only storage and replay failures must not erase durable
        // history. Suspend this new offset-zero stream until the tab closes.
        this.historySuspendedTerminalIds.add(terminalId)
      }
      return false
    }
  }

  private async createTerminalWithinLifecycle(
    rawConfig: TerminalConfig,
    expectedEpoch: number
  ): Promise<TerminalTab> {
    let config = normalizeTerminalConfigForRuntime(rawConfig)
    if (!this.isTerminalLifecycleCurrent(config.id, expectedEpoch)) {
      throw new TerminalRuntimeChangedError(
        config.id,
        false,
        'terminal creation admission'
      )
    }
    const pendingResizeBeforeCreate = this.pendingResizeByTerminal.get(config.id)
    if (pendingResizeBeforeCreate) {
      config = normalizeTerminalConfigForRuntime({
        ...config,
        cols: pendingResizeBeforeCreate.cols,
        rows: pendingResizeBeforeCreate.rows
      } as TerminalConfig)
      this.pendingResizeByTerminal.delete(config.id)
    }
    // Idempotent: renderer may call createTab more than once (dev reload / re-mount).
    const existing = this.terminals.get(config.id)
    if (existing) {
      config = normalizeTerminalConfigForRuntime({
        ...config,
        title: this.resolveUniqueTitleForTerminal(config.title, config.id)
      } as TerminalConfig)
      const existingConfig = this.terminalConfigs.get(config.id)
      const mergedConfig = existingConfig
        ? this.mergeTerminalConfigForIdempotent(existingConfig, config)
        : config
      const shouldResizeBackend =
        existing.cols !== mergedConfig.cols ||
        existing.rows !== mergedConfig.rows ||
        Boolean(pendingResizeBeforeCreate)

      if (shouldResizeBackend) {
        const backend = this.getBackend(existing.type)
        backend.resize(existing.ptyId, mergedConfig.cols, mergedConfig.rows)
      }
      if (
        !this.isTerminalLifecycleCurrent(config.id, expectedEpoch) ||
        this.terminals.get(config.id) !== existing
      ) {
        throw new TerminalRuntimeChangedError(
          config.id,
          shouldResizeBackend,
          'terminal remount update',
          { operationWasDispatched: shouldResizeBackend }
        )
      }

      const headless = this.headlessPtys.get(config.id)
      if (headless) {
        headless.resize(mergedConfig.cols, mergedConfig.rows)
      }

      // Commit visible metadata only after the backend resize remains bound to
      // the same lifecycle epoch and terminal object.
      existing.cols = mergedConfig.cols
      existing.rows = mergedConfig.rows
      existing.title = mergedConfig.title
      existing.capabilities = resolveTerminalConnectionCapabilities(mergedConfig)
      this.terminalConfigs.set(config.id, mergedConfig)
      this.schedulePersistTerminalState()

      if (this.hydrateTerminalRuntimeMetadata(config.id)) {
        this.publishTerminalTabsChanged()
      }

      return existing
    }

    const reservedTitle = this.reserveUniqueTitleForTerminal(config.title, config.id)
    config = normalizeTerminalConfigForRuntime({
      ...config,
      title: reservedTitle
    } as TerminalConfig)

    let runtime: { config: TerminalConfig; ptyId: string } | undefined
    const spawnToken = this.beginTerminalRuntimeSpawn(config.id)
    try {
      runtime = await this.spawnBackendRuntime(config)
      try {
        runtime.config = this.applyPendingResizeToSpawnedRuntime(
          config.id,
          config.type,
          runtime.ptyId,
          runtime.config,
          expectedEpoch,
          'terminal creation binding'
        )
        if (!this.isTerminalLifecycleCurrent(config.id, expectedEpoch)) {
          throw new TerminalRuntimeChangedError(
            config.id,
            false,
            'terminal creation binding'
          )
        }
      } catch (error) {
        this.stopUnboundBackendRuntime(
          config.id,
          config.type,
          runtime.ptyId
        )
        throw error
      }
    } catch (error) {
      this.releaseReservedTitleForTerminal(config.id, reservedTitle)
      throw error
    } finally {
      this.finishTerminalRuntimeSpawn(config.id, spawnToken)
    }
    config = runtime.config

    const needsInitializationSilence =
      this.runtimeNeedsInitializationSilence(config, runtime.ptyId)
    const tab: TerminalTab = {
      id: config.id,
      ptyId: runtime.ptyId,
      title: config.title,
      cols: config.cols,
      rows: config.rows,
      type: config.type,
      capabilities: resolveTerminalConnectionCapabilities(config),
      isInitializing: needsInitializationSilence,
      runtimeState: needsInitializationSilence ? 'initializing' : 'ready'
    }

    // Initialize Headless Terminal for AI context
    const headless = new Terminal({
      cols: config.cols,
      rows: config.rows,
      scrollback: SCROLLBACK_SIZE,
      allowProposedApi: true
    })

    this.terminals.set(config.id, tab)
    this.terminalConfigs.set(config.id, config)
    this.releaseReservedTitleForTerminal(config.id, reservedTitle)
    this.buffers.set(config.id, { content: '', offset: 0 })
    this.headlessPtys.set(config.id, headless)
    const restoredHistoryAvailable = await this.restoreTerminalPersistence(
      config.id,
      headless,
      config,
      expectedEpoch,
    )
    if (
      !this.isTerminalLifecycleCurrent(config.id, expectedEpoch) ||
      this.terminals.get(config.id) !== tab
    ) {
      throw new TerminalRuntimeChangedError(config.id, false, 'terminal restore binding')
    }
    if (config.type === 'local' && !this.primaryLocalTerminalId) {
      this.primaryLocalTerminalId = config.id
    }

    this.registerBackendRuntimeHandlers(config.id, config.type, runtime.ptyId)

    this.hydrateTerminalRuntimeMetadata(config.id)

    if (
      config.type === 'local' &&
      this.primaryLocalTerminalId === config.id &&
      !restoredHistoryAvailable
    ) {
      this.printBanner(
        config.id,
        this.createTerminalRuntimeGuard(config.id)
      )
    }

    this.publishTerminalTabsChanged()
    this.schedulePersistTerminalState()

    return tab
  }

  async reconnectTerminal(
    terminalId: string,
    runtimeGuard?: TerminalRuntimeGuard
  ): Promise<TerminalTab> {
    return await this.runTerminalLifecycleOperation(
      terminalId,
      async (expectedEpoch) =>
        await this.reconnectTerminalWithinLifecycle(
          terminalId,
          expectedEpoch,
          runtimeGuard
        )
    )
  }

  private async reconnectTerminalWithinLifecycle(
    terminalId: string,
    expectedEpoch: number,
    runtimeGuard?: TerminalRuntimeGuard
  ): Promise<TerminalTab> {
    if (!this.isTerminalLifecycleCurrent(terminalId, expectedEpoch)) {
      throw new TerminalRuntimeChangedError(
        terminalId,
        false,
        'terminal reconnect admission'
      )
    }
    const tab = runtimeGuard
      ? this.getTerminalOrThrow(terminalId, runtimeGuard)
      : this.terminals.get(terminalId)
    if (!tab) {
      throw new Error(`Terminal ${terminalId} not found`)
    }
    if (tab.type !== 'ssh') {
      throw new Error(`Terminal ${terminalId} is not a remote SSH terminal`)
    }
    if (tab.runtimeState !== 'exited') {
      throw new Error(`Terminal ${terminalId} is not disconnected`)
    }

    const existingConfig = this.terminalConfigs.get(terminalId)
    if (!existingConfig || !isSshConnectionConfig(existingConfig)) {
      throw new Error(
        `Terminal ${terminalId} does not have a reconnectable SSH config`
      )
    }

    const backend = this.getBackend(tab.type)
    if (runtimeGuard) {
      this.assertTerminalRuntimeGuard(
        runtimeGuard,
        'terminal reconnect admission'
      )
    }
    await this.retiringOutputDrainByTerminal.get(terminalId)
    if (runtimeGuard) {
      this.assertTerminalRuntimeGuard(
        runtimeGuard,
        'terminal reconnect preparation'
      )
    }
    if (
      !this.isTerminalLifecycleCurrent(terminalId, expectedEpoch) ||
      this.terminals.get(terminalId) !== tab ||
      tab.runtimeState !== 'exited'
    ) {
      throw new Error(`Terminal ${terminalId} changed while reconnecting`)
    }
    try {
      backend.kill(tab.ptyId)
    } catch {
      // The previous SSH runtime is normally already gone after exit.
    }
    if (
      !this.isTerminalLifecycleCurrent(terminalId, expectedEpoch) ||
      this.terminals.get(terminalId) !== tab ||
      tab.runtimeState !== 'exited'
    ) {
      throw new TerminalRuntimeChangedError(
        terminalId,
        false,
        'terminal reconnect preparation'
      )
    }

    const previousLastExitCode = tab.lastExitCode
    const reconnectConfig = normalizeTerminalConfigForRuntime({
      ...existingConfig,
      id: tab.id,
      title: tab.title,
      cols: tab.cols,
      rows: tab.rows
    } as TerminalConfig)

    tab.isInitializing = true
    tab.runtimeState = 'initializing'
    tab.lastExitCode = undefined
    tab.connectionStatus = undefined
    tab.capabilities = resolveTerminalConnectionCapabilities(reconnectConfig)
    this.terminalConfigs.set(terminalId, reconnectConfig)
    this.publishTerminalTabsChanged()

    const spawnToken = this.beginTerminalRuntimeSpawn(terminalId)
    let spawnedRuntime: { config: TerminalConfig; ptyId: string } | undefined
    try {
      spawnedRuntime = await this.spawnBackendRuntime(reconnectConfig)
      try {
        spawnedRuntime.config = this.applyPendingResizeToSpawnedRuntime(
          terminalId,
          reconnectConfig.type,
          spawnedRuntime.ptyId,
          spawnedRuntime.config,
          expectedEpoch,
          'terminal reconnect binding'
        )
        if (
          !this.isTerminalLifecycleCurrent(terminalId, expectedEpoch) ||
          this.terminals.get(terminalId) !== tab ||
          tab.runtimeState !== 'initializing'
        ) {
          throw new TerminalRuntimeChangedError(
            terminalId,
            false,
            'terminal reconnect binding'
          )
        }
      } catch (error) {
        this.stopUnboundBackendRuntime(
          terminalId,
          reconnectConfig.type,
          spawnedRuntime.ptyId
        )
        throw error
      }
      const runtime = spawnedRuntime
      const nextConfig = runtime.config
      tab.ptyId = runtime.ptyId
      tab.title = nextConfig.title
      tab.cols = nextConfig.cols
      tab.rows = nextConfig.rows
      tab.type = nextConfig.type
      tab.capabilities = resolveTerminalConnectionCapabilities(nextConfig)
      tab.isInitializing = nextConfig.type === 'ssh'
      tab.runtimeState = nextConfig.type === 'ssh' ? 'initializing' : 'ready'
      tab.lastExitCode = undefined
      tab.remoteOs = undefined
      tab.systemInfo = undefined
      this.terminalConfigs.set(terminalId, nextConfig)
      if (
        nextConfig.type === 'ssh' &&
        (this.buffers.get(terminalId)?.offset || 0) > 0
      ) {
        this.pendingRestoredSshClearByTerminal.add(terminalId)
      }

      const headless = this.headlessPtys.get(terminalId)
      if (headless) {
        headless.resize(nextConfig.cols, nextConfig.rows)
      } else {
        this.headlessPtys.set(
          terminalId,
          new Terminal({
            cols: nextConfig.cols,
            rows: nextConfig.rows,
            scrollback: SCROLLBACK_SIZE,
            allowProposedApi: true
          })
        )
      }

      this.registerBackendRuntimeHandlers(
        terminalId,
        nextConfig.type,
        runtime.ptyId
      )
      this.hydrateTerminalRuntimeMetadata(terminalId)
      this.publishTerminalTabsChanged()
      this.schedulePersistTerminalState()

      return tab
    } catch (error) {
      if (
        this.isTerminalLifecycleCurrent(terminalId, expectedEpoch) &&
        this.terminals.get(terminalId) === tab
      ) {
        tab.isInitializing = false
        tab.runtimeState = 'exited'
        tab.lastExitCode =
          typeof previousLastExitCode === 'number' ? previousLastExitCode : -1
        this.publishTerminalTabsChanged()
        this.schedulePersistTerminalState()
      }
      throw error
    } finally {
      this.finishTerminalRuntimeSpawn(terminalId, spawnToken)
    }
  }

  private restartLocalTerminalAfterExit(
    terminalId: string,
    code: number,
    outputDrain?: Promise<void>
  ): Promise<void> {
    const tab = this.terminals.get(terminalId)
    const existingConfig = this.terminalConfigs.get(terminalId)
    if (!tab || !existingConfig || !isLocalConnectionConfig(existingConfig)) {
      return Promise.resolve()
    }

    const restartConfig = normalizeTerminalConfigForRuntime({
      ...existingConfig,
      id: tab.id,
      title: tab.title,
      cols: tab.cols,
      rows: tab.rows
    } as TerminalConfig)

    // Enter the non-writable state synchronously. The spawn itself is queued
    // with all create/reconnect operations for this public terminal ID.
    tab.isInitializing = true
    tab.runtimeState = 'initializing'
    tab.lastExitCode = undefined
    tab.connectionStatus = undefined
    tab.capabilities = resolveTerminalConnectionCapabilities(restartConfig)
    this.terminalConfigs.set(terminalId, restartConfig)
    this.publishTerminalTabsChanged()

    return this.runTerminalLifecycleOperation(
      terminalId,
      async (expectedEpoch) => {
        await outputDrain
        if (
          !this.isTerminalLifecycleCurrent(terminalId, expectedEpoch) ||
          this.terminals.get(terminalId) !== tab ||
          tab.runtimeState !== 'initializing'
        ) {
          return
        }

        const spawnToken = this.beginTerminalRuntimeSpawn(terminalId)
        let spawnedRuntime: { config: TerminalConfig; ptyId: string } | undefined
        try {
          spawnedRuntime = await this.spawnBackendRuntime(restartConfig)
          try {
            spawnedRuntime.config = this.applyPendingResizeToSpawnedRuntime(
              terminalId,
              restartConfig.type,
              spawnedRuntime.ptyId,
              spawnedRuntime.config,
              expectedEpoch,
              'terminal restart binding'
            )
            if (
              !this.isTerminalLifecycleCurrent(terminalId, expectedEpoch) ||
              this.terminals.get(terminalId) !== tab ||
              tab.runtimeState !== 'initializing'
            ) {
              throw new TerminalRuntimeChangedError(
                terminalId,
                false,
                'terminal restart binding'
              )
            }
          } catch (error) {
            this.stopUnboundBackendRuntime(
              terminalId,
              restartConfig.type,
              spawnedRuntime.ptyId
            )
            throw error
          }
          const runtime = spawnedRuntime
          const nextConfig = runtime.config
          tab.ptyId = runtime.ptyId
          tab.title = nextConfig.title
          tab.cols = nextConfig.cols
          tab.rows = nextConfig.rows
          tab.type = nextConfig.type
          tab.capabilities = resolveTerminalConnectionCapabilities(nextConfig)
          tab.isInitializing = this.runtimeNeedsInitializationSilence(
            nextConfig,
            runtime.ptyId
          )
          tab.runtimeState = tab.isInitializing ? 'initializing' : 'ready'
          tab.lastExitCode = undefined
          this.terminalConfigs.set(terminalId, nextConfig)

          const headless = this.headlessPtys.get(terminalId)
          if (headless) {
            headless.resize(nextConfig.cols, nextConfig.rows)
          }

          this.registerBackendRuntimeHandlers(
            terminalId,
            nextConfig.type,
            runtime.ptyId
          )
          this.hydrateTerminalRuntimeMetadata(terminalId)
          this.publishTerminalTabsChanged()
          this.schedulePersistTerminalState()
        } catch {
          if (
            this.isTerminalLifecycleCurrent(terminalId, expectedEpoch) &&
            this.terminals.get(terminalId) === tab
          ) {
            tab.isInitializing = false
            tab.runtimeState = 'exited'
            tab.lastExitCode = typeof code === 'number' ? code : -1
            this.publishTerminalTabsChanged()
            this.schedulePersistTerminalState()
          }
        } finally {
          this.finishTerminalRuntimeSpawn(terminalId, spawnToken)
        }
      }
    )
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
    const tab = this.terminals.get(terminalId)
    if (!tab || !event?.text) return
    const next = reduceConnectionStatus(
      tab.connectionStatus,
      { level: event.level, text: event.text, at: Date.now() },
      tab.runtimeState === 'ready',
    )
    if (next === tab.connectionStatus) return
    tab.connectionStatus = next
    this.publishTerminalTabsChanged()
  }

  /** Clear progress on success; keep only the failure reason on failure. */
  private settleConnectionStatus(
    tab: TerminalTab,
    outcome: 'ready' | 'failed',
  ): void {
    const next = settleConnectionStatusValue(
      tab.connectionStatus,
      outcome,
      Date.now(),
    )
    if (next === tab.connectionStatus) return
    tab.connectionStatus = next
  }

  /**
   * Root cause of the Windows "cursor jumps back into existing content" bug:
   * ConPTY draws with absolute rows relative to ITS viewport, which starts
   * cleared (startup Clear-Host; the clear itself is swallowed with the
   * pre-ready bootstrap bytes). The renderer viewport, however, also holds
   * lines ConPTY never saw (restored history, session spacing, banner, the
   * previous runtime's screen on reconnect). The first absolute cursor move
   * then lands that many rows too high and overwrites content; a manual
   * resize "fixes" it only because ConPTY repaints.
   *
   * Hand the viewport over explicitly: scroll every renderer row that holds
   * content into scrollback (keeping history and session markers intact),
   * home the cursor so the renderer matches ConPTY's cleared screen, then ask
   * ConPTY to repaint so both screens agree exactly.
   */
  private usesPseudoconsoleViewport(tab: TerminalTab): boolean {
    if (tab.type !== 'local') return false
    const backend = this.getBackend(tab.type)
    return (
      typeof backend.requestRepaint === 'function' &&
      backend.usesPseudoconsoleViewport?.(tab.ptyId) === true
    )
  }

  private alignRendererWithPseudoconsole(
    terminalId: string,
    options: { newRuntime: boolean },
  ): void {
    const tab = this.terminals.get(terminalId)
    if (!tab || !this.usesPseudoconsoleViewport(tab)) {
      if (options.newRuntime) this.disposePseudoconsoleShadow(terminalId)
      return
    }
    const backend = this.getBackend(tab.type)
    const rows = Math.max(1, tab.rows)
    if (options.newRuntime) {
      // A fresh runtime starts on ConPTY's cleared screen (startup Clear-Host),
      // with the cursor home. Track it from here on.
      this.disposePseudoconsoleShadow(terminalId)
      this.pseudoconsoleShadowByTerminal.set(
        terminalId,
        new Terminal({
          cols: Math.max(1, tab.cols),
          rows,
          scrollback: 0,
          allowProposedApi: true,
        }),
      )
    }
    if (this.getCurrentOffset(terminalId) > 0) {
      const headless = this.headlessPtys.get(terminalId)
      const usedRows = headless
        ? Math.min(rows, headless.buffer.active.cursorY + 1)
        : rows
      this.pseudoconsoleRealigning.add(terminalId)
      try {
        this.appendSyntheticDisplayData(
          terminalId,
          buildPseudoconsoleViewportHandoff(rows, usedRows),
        )
      } finally {
        this.pseudoconsoleRealigning.delete(terminalId)
      }
    }
    // Startup bytes (including any winpty readiness line) were discarded
    // before readiness; a repaint makes ConPTY restate its exact screen.
    backend.requestRepaint?.(tab.ptyId)
  }

  private disposePseudoconsoleShadow(terminalId: string): void {
    const timer = this.pseudoconsoleRealignTimerByTerminal.get(terminalId)
    if (timer) clearTimeout(timer)
    this.pseudoconsoleRealignTimerByTerminal.delete(terminalId)
    this.pseudoconsoleShadowByTerminal.get(terminalId)?.dispose()
    this.pseudoconsoleShadowByTerminal.delete(terminalId)
  }

  /**
   * Debounced: once the output is quiet, compare the renderer cursor row with
   * ConPTY's and emit display-only bytes that put them back on the same row.
   */
  private schedulePseudoconsoleRealign(terminalId: string, attempt = 0): void {
    if (
      !this.pseudoconsoleShadowByTerminal.has(terminalId) ||
      this.pseudoconsoleRealigning.has(terminalId)
    ) {
      return
    }
    const existing = this.pseudoconsoleRealignTimerByTerminal.get(terminalId)
    if (existing) clearTimeout(existing)
    const timer = setTimeout(() => {
      this.pseudoconsoleRealignTimerByTerminal.delete(terminalId)
      void this.realignPseudoconsoleRows(terminalId, attempt)
    }, PSEUDOCONSOLE_REALIGN_QUIET_MS)
    timer.unref?.()
    this.pseudoconsoleRealignTimerByTerminal.set(terminalId, timer)
  }

  private async realignPseudoconsoleRows(
    terminalId: string,
    attempt: number,
  ): Promise<void> {
    const shadow = this.pseudoconsoleShadowByTerminal.get(terminalId)
    const headless = this.headlessPtys.get(terminalId)
    if (!shadow || !headless) return
    const offsetBefore = this.getCurrentOffset(terminalId)
    const drained = await Promise.all([
      new Promise<void>((resolve) => shadow.write('', resolve)),
      this.outputFlowControllerByTerminal.get(terminalId)?.waitForDrain(500) ??
        Promise.resolve(true),
    ]).then(([, ok]) => ok)
    await new Promise<void>((resolve) => headless.write('', resolve))
    if (
      this.pseudoconsoleShadowByTerminal.get(terminalId) !== shadow ||
      this.headlessPtys.get(terminalId) !== headless
    ) {
      return
    }
    if (!drained || this.getCurrentOffset(terminalId) !== offsetBefore) {
      if (attempt + 1 < PSEUDOCONSOLE_REALIGN_MAX_ATTEMPTS) {
        this.schedulePseudoconsoleRealign(terminalId, attempt + 1)
      }
      return
    }
    const rendererBuffer = headless.buffer.active
    const shadowBuffer = shadow.buffer.active
    if (
      rendererBuffer.type !== 'normal' ||
      shadowBuffer.type !== 'normal' ||
      headless.rows !== shadow.rows ||
      headless.cols !== shadow.cols
    ) {
      return
    }
    const realignment = buildPseudoconsoleRowRealignment({
      rows: headless.rows,
      rendererCursorY: rendererBuffer.cursorY,
      pseudoconsoleCursorY: shadowBuffer.cursorY,
      pseudoconsoleCursorX: shadowBuffer.cursorX,
    })
    if (!realignment) return
    this.pseudoconsoleRealigning.add(terminalId)
    try {
      this.appendSyntheticDisplayData(terminalId, realignment)
    } finally {
      this.pseudoconsoleRealigning.delete(terminalId)
    }
  }

  private stripRestoredSshInitializationClear(
    terminalId: string,
    data: string,
  ): string {
    if (!data || !this.pendingRestoredSshClearByTerminal.has(terminalId)) {
      return data
    }
    // The clear may be split across transport chunks. Hold a strict prefix
    // until it is either completed (and dropped) or disproved (and released),
    // otherwise a split clear would erase the restored rows under the divider.
    const held = this.heldRestoredSshClearPrefixByTerminal.get(terminalId) ?? ''
    this.heldRestoredSshClearPrefixByTerminal.delete(terminalId)
    const combined = held + data
    if (combined.startsWith(SSH_INITIALIZATION_CLEAR_SEQUENCE)) {
      this.pendingRestoredSshClearByTerminal.delete(terminalId)
      this.heldRestoredSshClearPrefixByTerminal.delete(terminalId)
      return combined.slice(SSH_INITIALIZATION_CLEAR_SEQUENCE.length)
    }
    if (SSH_INITIALIZATION_CLEAR_SEQUENCE.startsWith(combined)) {
      this.heldRestoredSshClearPrefixByTerminal.set(terminalId, combined)
      return ''
    }
    this.pendingRestoredSshClearByTerminal.delete(terminalId)
    return combined
  }

  private handleData(
    terminalId: string,
    data: string,
    isCurrentRuntime: () => boolean
  ): void {
    data = this.stripRestoredSshInitializationClear(terminalId, data)
    const tab = this.terminals.get(terminalId)
    if (tab) {
      let shouldPublishTabsChanged = false

      // Sync initialization state and remote OS
      if (tab.isInitializing) {
        if (tab.type === 'ssh') {
          const backend = this.getBackend('ssh') as SSHBackend
          const initState = backend.getInitializationState(tab.ptyId)
          if (initState === 'ready') {
            tab.isInitializing = false
            tab.runtimeState = 'ready'
            this.settleConnectionStatus(tab, 'ready')
            shouldPublishTabsChanged = true
          } else if (initState === 'failed') {
            tab.isInitializing = false
            tab.runtimeState = 'exited'
            tab.lastExitCode = -1
            this.settleConnectionStatus(tab, 'failed')
            shouldPublishTabsChanged = true
          }
        } else {
          // For local silence mode, first meaningful output means shell is ready.
          tab.isInitializing = false
          tab.runtimeState = 'ready'
          shouldPublishTabsChanged = true
          // Must precede this first visible chunk of the new runtime.
          this.alignRendererWithPseudoconsole(terminalId, { newRuntime: true })
        }
      }

      shouldPublishTabsChanged =
        this.hydrateTerminalRuntimeMetadata(terminalId) || shouldPublishTabsChanged

      if (shouldPublishTabsChanged) {
        this.publishTerminalTabsChanged()
      }
    }
    const pseudoconsoleShadow = this.pseudoconsoleShadowByTerminal.get(terminalId)
    if (pseudoconsoleShadow && data && !tab?.isInitializing) {
      pseudoconsoleShadow.write(data)
      this.schedulePseudoconsoleRealign(terminalId)
    }
    const taskRawDisplaySuppressed = this.shouldSuppressRawTaskDisplay(terminalId)
    const suppressRawDisplay = taskRawDisplaySuppressed
    const headless = this.headlessPtys.get(terminalId)
    let writeSeq = 0
    let headlessData = ''
    if (!suppressRawDisplay && headless && data) {
      writeSeq = (this.headlessWriteSeqByTerminal.get(terminalId) || 0) + 1
      this.headlessWriteSeqByTerminal.set(terminalId, writeSeq)
      headlessData = data
    }

    // Process OSC markers and strip markers from visual output
    const cleanedData = this.processIncomingData(terminalId, data, writeSeq)
    const displayFilteredTaskData = taskRawDisplaySuppressed
    if (displayFilteredTaskData && headless && cleanedData) {
      writeSeq = (this.headlessWriteSeqByTerminal.get(terminalId) || 0) + 1
      this.headlessWriteSeqByTerminal.set(terminalId, writeSeq)
      headlessData = cleanedData
    }
    let visibleOffset = 0
    let visibleStartOffset: number | undefined
    if (
      (!suppressRawDisplay || displayFilteredTaskData) &&
      cleanedData
    ) {
      const buffer = this.buffers.get(terminalId)
      if (buffer) {
        visibleStartOffset = buffer.offset
        buffer.content += cleanedData
        buffer.offset += cleanedData.length
        visibleOffset = buffer.offset

        if (buffer.content.length > MAX_BUFFER_SIZE) {
          const trimAmount = buffer.content.length - MAX_BUFFER_SIZE
          buffer.content = buffer.content.slice(trimAmount)
        }
      }

    }
    const hasVisibleData =
      (!suppressRawDisplay || displayFilteredTaskData) && Boolean(cleanedData)
    if (hasVisibleData && visibleStartOffset !== undefined) {
      this.persistVisibleStream(
        terminalId,
        visibleStartOffset,
        cleanedData,
        this.backendRuntimeGenerationByTerminal.get(terminalId),
      )
    }
    if (headlessData || hasVisibleData) {
      const runtimeGeneration =
        this.backendRuntimeGenerationByTerminal.get(terminalId)
      const outputController = this.outputFlowControllerByTerminal.get(terminalId)
      outputController?.enqueue({
        sourceCost: data.length,
        headlessData,
        hasVisibleData,
        onHeadlessDrained: writeSeq > 0
          ? () => {
              if (!isCurrentRuntime()) return
              const flushed = Math.max(
                this.headlessFlushedSeqByTerminal.get(terminalId) || 0,
                writeSeq
              )
              this.headlessFlushedSeqByTerminal.set(terminalId, flushed)
              this.tryFlushPendingTaskFinish(terminalId)
            }
          : undefined,
        publishVisible: hasVisibleData
          ? (outputSequence, controllerGeneration) => {
              if (
                controllerGeneration !== runtimeGeneration ||
                !isCurrentRuntime()
              ) {
                return
              }
              const published = this.sendToRenderer('terminal:data', {
                terminalId,
                data: cleanedData,
                offset: visibleOffset,
                outputSequence,
                runtimeGeneration: controllerGeneration,
                ...this.getRenderMetadata(terminalId)
              })
              if (!published) {
                throw new Error('visible terminal output publisher unavailable')
              }
            }
          : undefined
      })
    }
    const currentTerminal = this.terminals.get(terminalId)
    if (
      currentTerminal !== undefined &&
      this.usesPowerShellCommandLifecycle(currentTerminal) &&
      currentTerminal.runtimeState === 'ready' &&
      !this.activeTaskByTerminal.has(terminalId) &&
      !this.commandStartReservationByTerminal.has(terminalId) &&
      this.shellInputStateByTerminal.get(terminalId) !== 'idle'
    ) {
      // The in-band PowerShell fallback settles through its OSC marker. A
      // sidecar runtime returns a verified out-of-band baseline here.
      void this.ensureWindowsPromptBaseline(terminalId)
    }
  }

  private getActiveTask(terminalId: string): CommandTask | undefined {
    const taskId = this.activeTaskByTerminal.get(terminalId)
    if (!taskId) {
      return undefined
    }
    return this.getTaskMap(terminalId)[taskId]
  }

  private shouldSuppressRawTaskDisplay(terminalId: string): boolean {
    const task = this.getActiveTask(terminalId)
    return (
      task?.displayMode === 'synthetic-transcript' ||
      this.pendingUnixCommandDisplayByTerminal.has(terminalId)
    )
  }

  private appendSyntheticDisplayData(terminalId: string, data: string): void {
    if (!data) {
      return
    }
    // Renderer-only rows move the renderer cursor without moving ConPTY's.
    this.schedulePseudoconsoleRealign(terminalId)

    const headless = this.headlessPtys.get(terminalId)
    let writeSeq = 0
    if (headless) {
      writeSeq = (this.headlessWriteSeqByTerminal.get(terminalId) || 0) + 1
      this.headlessWriteSeqByTerminal.set(terminalId, writeSeq)
    }

    const buffer = this.buffers.get(terminalId)
    let currentOffset = 0
    let visibleStartOffset: number | undefined
    if (buffer) {
      visibleStartOffset = buffer.offset
      buffer.content += data
      buffer.offset += data.length
      currentOffset = buffer.offset

      if (buffer.content.length > MAX_BUFFER_SIZE) {
        const trimAmount = buffer.content.length - MAX_BUFFER_SIZE
        buffer.content = buffer.content.slice(trimAmount)
      }
    }

    if (visibleStartOffset !== undefined) {
      this.persistVisibleStream(
        terminalId,
        visibleStartOffset,
        data,
        this.backendRuntimeGenerationByTerminal.get(terminalId),
      )
    }

    const terminalAtWrite = this.terminals.get(terminalId)
    const runtimeGeneration =
      this.backendRuntimeGenerationByTerminal.get(terminalId)
    this.outputFlowControllerByTerminal.get(terminalId)?.enqueue({
      sourceCost: data.length,
      headlessData: headless ? data : '',
      hasVisibleData: true,
      onHeadlessDrained: writeSeq > 0
        ? () => {
            if (
              this.terminals.get(terminalId) !== terminalAtWrite ||
              this.backendRuntimeGenerationByTerminal.get(terminalId) !==
                runtimeGeneration
            ) {
              return
            }
            const flushed = Math.max(
              this.headlessFlushedSeqByTerminal.get(terminalId) || 0,
              writeSeq
            )
            this.headlessFlushedSeqByTerminal.set(terminalId, flushed)
          }
        : undefined,
      publishVisible: (outputSequence, controllerGeneration) => {
        if (controllerGeneration !== runtimeGeneration) return
        const published = this.sendToRenderer('terminal:data', {
          terminalId,
          data,
          offset: currentOffset,
          outputSequence,
          runtimeGeneration: controllerGeneration,
          ...this.getRenderMetadata(terminalId)
        })
        if (!published) {
          throw new Error('visible terminal output publisher unavailable')
        }
      }
    })
  }

  private getVisibleWindowsPromptLine(terminalId: string): string | undefined {
    const ringBuffer = this.buffers.get(terminalId)
    if (ringBuffer?.content) {
      const tailLine = stripTerminalControlSequences(
        ringBuffer.content.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n').slice(-1)[0] || ''
      ).trimEnd()
      if (WINDOWS_PROMPT_ONLY_PATTERN.test(tailLine)) {
        return tailLine
      }
    }

    const headless = this.headlessPtys.get(terminalId)
    const buffer = headless?.buffer.active
    if (buffer) {
      const currentLine = buffer.getLine(buffer.baseY + buffer.cursorY)
      const renderedCurrentLine = currentLine
        ? stripTerminalControlSequences(currentLine.translateToString(true)).trimEnd()
        : ''
      if (WINDOWS_PROMPT_ONLY_PATTERN.test(renderedCurrentLine)) {
        return renderedCurrentLine
      }
    }
    return undefined
  }

  private resolveVisibleWindowsPromptPrefix(terminalId: string, terminal: TerminalTab): string {
    const visiblePromptLine = this.getVisibleWindowsPromptLine(terminalId)
    if (visiblePromptLine) {
      return visiblePromptLine.replace(/[ \t]+$/g, '') + ' '
    }
    const cwd = this.getCwd(terminalId)
    if (cwd) {
      const promptCwd =
        terminal.remoteOs === 'windows' ? cwd.replace(/\//g, '\\') : cwd
      return `PS ${promptCwd}> `
    }

    return this.usesPowerShellCommandLifecycle(terminal) ? 'PS> ' : ''
  }

  private hasVisibleWindowsPromptLine(terminalId: string): boolean {
    return Boolean(this.getVisibleWindowsPromptLine(terminalId))
  }

  private buildSyntheticTaskPrelude(terminalId: string, terminal: TerminalTab, command: string): string {
    const promptPrefix = this.resolveVisibleWindowsPromptPrefix(terminalId, terminal)
    const clearCurrentPrompt = this.hasVisibleWindowsPromptLine(terminalId)
    return `${clearCurrentPrompt ? '\x1b[2K\r' : ''}${promptPrefix}${command}\r\n`
  }

  private buildSyntheticUnixCommandEcho(command: string, output = ''): string {
    const normalizedOutput = output
      .replace(/\r\n/g, '\n')
      .replace(/\r/g, '\n')
      .replace(/\n/g, '\r\n')
    return `${renderTerminalSafeCommand(command)}\r\n${normalizedOutput}`
  }

  private stagePendingUnixPostSubmitDisplay(
    pending: PendingUnixCommandDisplay,
    text: string
  ): void {
    let postSubmitText: string
    if (!pending.submissionBoundaryObserved) {
      const anchorIndex = pending.suppressedTextTail.lastIndexOf(
        pending.privateEchoEndAnchor
      )
      if (anchorIndex < 0) {
        return
      }
      const boundaryIndex = pending.suppressedTextTail.lastIndexOf(
        UNIX_INTERACTIVE_SUBMISSION_BOUNDARY
      )
      if (
        boundaryIndex <
        anchorIndex + pending.privateEchoEndAnchor.length
      ) {
        return
      }
      const lineEnd = pending.suppressedTextTail.indexOf(
        '\n',
        boundaryIndex + UNIX_INTERACTIVE_SUBMISSION_BOUNDARY.length
      )
      if (lineEnd < 0) {
        return
      }
      // Require both a runtime-bound suffix from the wire command and the
      // non-rendering Readline/ZLE submission boundary. Text after the next
      // line break can belong to user preexec hooks; without both positive
      // signals the safe behavior is to keep suppressing.
      pending.submissionBoundaryObserved = true
      postSubmitText = pending.suppressedTextTail.slice(lineEnd + 1)
    } else {
      postSubmitText = text
    }
    if (!postSubmitText || pending.postSubmitDisplayOverflowed) {
      return
    }
    if (
      pending.postSubmitDisplay.length + postSubmitText.length >
      MAX_BUFFER_SIZE
    ) {
      pending.postSubmitDisplay = ''
      pending.postSubmitDisplayOverflowed = true
      return
    }
    pending.postSubmitDisplay += postSubmitText
  }

  private getSafePendingUnixPostSubmitDisplay(
    pending: PendingUnixCommandDisplay
  ): string {
    if (pending.postSubmitDisplayOverflowed || !pending.postSubmitDisplay) {
      return ''
    }
    return this.containsPrivateUnixDisplay(pending.postSubmitDisplay, pending)
      ? ''
      : pending.postSubmitDisplay
  }

  private containsPrivateUnixDisplay(
    display: string,
    pending: PendingUnixCommandDisplay
  ): boolean {
    const plain = stripTerminalControlSequences(display)
    const compact = plain.replace(/\s+/g, '')
    return (
      compact.includes('__gyshell_') ||
      compact.includes(pending.privateDispatcherName) ||
      compact.includes(pending.expectedNonce)
    )
  }

  private buildSyntheticTaskCompletionDisplay(terminalId: string, terminal: TerminalTab, output: string): string {
    const normalizedOutput = output.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\n+$/g, '')
    const promptPrefix = this.resolveVisibleWindowsPromptPrefix(terminalId, terminal)
    if (!normalizedOutput) {
      return promptPrefix
    }
    return `${normalizedOutput.replace(/\n/g, '\r\n')}\r\n${promptPrefix}`
  }

  private async waitForSyntheticTaskOutputQuiescence(
    terminalId: string,
    taskId: string
  ): Promise<void> {
    const deadline = Date.now() + this.syntheticCommandMaxSyncWaitMs
    while (true) {
      const activeTaskId = this.activeTaskByTerminal.get(terminalId)
      const task = this.getTaskMap(terminalId)[taskId]
      if (!task || task.status !== 'running' || activeTaskId !== taskId) {
        return
      }

      const lastOutputAtMs = task.lastOutputAtMs || task.startTime
      if (Date.now() - lastOutputAtMs >= this.syntheticCommandQuietWindowMs) {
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

  private processIncomingData(terminalId: string, rawChunk: string, writeSeq: number): string {
    let cleanedData = ''
    let protocol = this.commandStreamProtocolByTerminal.get(terminalId)
    if (!protocol) {
      protocol = new CommandStreamProtocol(
        this.commandProtocolTokenByTerminal.get(terminalId)
      )
      this.commandStreamProtocolByTerminal.set(terminalId, protocol)
    }

    for (const event of protocol.feed(rawChunk)) {
      if (event.type === 'text') {
        const syntheticTask = this.getActiveTask(terminalId)
        const displayRequestBoundRaw =
          syntheticTask?.displayMode === 'synthetic-transcript' &&
          syntheticTask.captureBoundaryState === 'capturing'
        // Zsh can redraw one submitted line through hundreds of cursor-control
        // fragments, and preexec hooks can themselves print that private line.
        // Hold raw text while the dispatcher is pending so its private echo
        // does not reach the visible transcript.
        const pendingUnixDisplay =
          this.pendingUnixCommandDisplayByTerminal.get(terminalId)
        const hideUnixDispatchEcho = pendingUnixDisplay !== undefined
        if (pendingUnixDisplay && !pendingUnixDisplay.privateEchoObserved) {
          pendingUnixDisplay.suppressedTextTail =
            (pendingUnixDisplay.suppressedTextTail + event.text).slice(
              -PRIVATE_UNIX_ECHO_SCAN_SIZE
            )
          pendingUnixDisplay.privateEchoObserved = this.containsPrivateUnixDisplay(
            pendingUnixDisplay.suppressedTextTail,
            pendingUnixDisplay
          ) || pendingUnixDisplay.suppressedTextTail.includes(
            UNIX_INTERACTIVE_SUBMISSION_BOUNDARY
          )
        } else if (pendingUnixDisplay) {
          pendingUnixDisplay.suppressedTextTail =
            (pendingUnixDisplay.suppressedTextTail + event.text).slice(
              -PRIVATE_UNIX_ECHO_SCAN_SIZE
            )
        }
        if (pendingUnixDisplay) {
          this.stagePendingUnixPostSubmitDisplay(pendingUnixDisplay, event.text)
        }
        const cleanedText = this.processTextControlMarkers(
          terminalId,
          event.text,
          writeSeq
        )
        if (
          !hideUnixDispatchEcho &&
          (syntheticTask?.displayMode !== 'synthetic-transcript' ||
            displayRequestBoundRaw)
        ) {
          cleanedData += cleanedText
        }
        if (displayRequestBoundRaw && cleanedText) {
          syntheticTask.syntheticRawDisplayObserved = true
          syntheticTask.syntheticRawDisplayEndsWithLineBreak =
            /[\r\n]$/.test(cleanedText)
        }
      } else if (event.type === 'marker') {
        const pendingUnixEchoTask = this.getActiveTask(terminalId)
        const pendingUnixDisplay =
          this.pendingUnixCommandDisplayByTerminal.get(terminalId)
        const visibleBoundaryOffset =
          this.getCurrentOffset(terminalId) + cleanedData.length
        this.handleShellBoundaryMarker(
          terminalId,
          event.marker,
          writeSeq,
          visibleBoundaryOffset
        )
        if (!pendingUnixDisplay) {
          continue
        }
        const activeBoundary =
          this.activeShellBoundaryByTerminal.get(terminalId)
        const verifiedStart =
          event.marker.kind === 'preexec' &&
          !event.marker.legacy &&
          event.marker.sequence === pendingUnixDisplay.expectedSequence &&
          event.marker.nonce === pendingUnixDisplay.expectedNonce &&
          activeBoundary?.sequence === event.marker.sequence &&
          activeBoundary.nonce === event.marker.nonce
        const verifiedFallback =
          event.marker.kind === 'precmd' &&
          pendingUnixEchoTask?.id === pendingUnixDisplay.taskId &&
          pendingUnixEchoTask.status !== 'running' &&
          (pendingUnixEchoTask.capture?.reason === 'tracking_unavailable' ||
            (pendingUnixEchoTask.outcomeUnknown && pendingUnixEchoTask.capture?.reason === 'tracking_lost'))
        const pendingTask =
          this.getTaskMap(terminalId)[pendingUnixDisplay.taskId]
        const verifiedAbortedPrompt =
          event.marker.kind === 'precmd' &&
          !event.marker.legacy &&
          event.marker.sequence === pendingUnixDisplay.expectedSequence - 1 &&
          pendingUnixDisplay.privateEchoObserved &&
          pendingTask?.status === 'aborted' &&
          this.getActiveTask(terminalId) === undefined
        if (verifiedStart || verifiedFallback || verifiedAbortedPrompt) {
          this.pendingUnixCommandDisplayByTerminal.delete(terminalId)
          if (verifiedAbortedPrompt) {
            this.shellInputStateByTerminal.set(terminalId, 'idle')
            this.applyVerifiedShellMetadata(terminalId, event.marker)
          }
          const diagnostic = verifiedFallback && !pendingUnixEchoTask?.outcomeUnknown
            ? this.getTaskCapture(pendingUnixDisplay.taskId)?.getText() : undefined
          cleanedData += this.buildSyntheticUnixCommandEcho(pendingUnixDisplay.command) +
            (diagnostic ?? this.getSafePendingUnixPostSubmitDisplay(pendingUnixDisplay))
        }
      } else {
        const task = this.getActiveTask(terminalId)
        if (task?.captureBoundaryState === 'capturing') {
          this.getTaskCapture(task.id)?.markUnknown('tracking_lost')
          this.syncTaskCaptureMetadata(task)
        }
        this.shellInputStateByTerminal.set(terminalId, 'unknown')
      }
    }
    return cleanedData
  }

  private processTextControlMarkers(
    terminalId: string,
    chunk: string,
    _writeSeq: number
  ): string {
    // Windows completion is authenticated either by a runtime-token OSC
    // marker or by its out-of-band sidecar. Fixed printable marker text is
    // ordinary command output and must never change task or shell state.
    this.appendActiveTaskOutput(terminalId, chunk)
    return chunk
  }

  private decodeCommandProtocolPath(value: string | undefined): string | undefined {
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

  private applyVerifiedShellMetadata(
    terminalId: string,
    marker: GyShellBoundaryMarker
  ): void {
    const terminal = this.terminals.get(terminalId)
    if (!terminal) return
    const cwd = this.decodeCommandProtocolPath(marker.cwdBase64)
    const homeDir = this.decodeCommandProtocolPath(marker.homeBase64)
    if (cwd === undefined && homeDir === undefined) return
    this.getBackend(terminal.type).applyCommandProtocolMetadata?.(
      terminal.ptyId,
      {
        ...(cwd !== undefined ? { cwd } : {}),
        ...(homeDir !== undefined ? { homeDir } : {}),
      }
    )
  }

  private handleShellBoundaryMarker(
    terminalId: string,
    marker: GyShellBoundaryMarker,
    writeSeq: number,
    visibleBoundaryOffset: number
  ): void {
    const terminal = this.terminals.get(terminalId)
    const task = this.getActiveTask(terminalId)
    const boundaryMatches = (
      boundary: { sequence?: number; nonce?: string },
      candidate: GyShellBoundaryMarker
    ): boolean =>
      (boundary.sequence === undefined || candidate.sequence === boundary.sequence) &&
      (boundary.nonce === undefined || candidate.nonce === boundary.nonce)

    if (marker.kind === 'inputidle') {
      if (
        this.backendUsesPowerShellSidecar(terminal) &&
        this.commandProtocolTokenByTerminal.get(terminalId) !== undefined &&
        !marker.legacy &&
        marker.nonce === 'manual_input_drained' &&
        marker.sequence !== undefined &&
        marker.inputRevision !== undefined
      ) {
        this.noteWindowsPowerShellInputIdle(
          terminalId,
          marker.sequence,
          marker.inputRevision
        )
      }
      return
    }

    if (marker.kind === 'preexec') {
      if (this.usesPowerShellCommandLifecycle(terminal)) {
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
          this.unverifiedCaptureByTaskId.set(
            task.id,
            new CommandTranscriptCapture()
          )
          task.activeShellSequence = marker.sequence
          task.activeShellNonce = marker.nonce
          task.captureBoundaryState = 'capturing'
          this.syncTaskCaptureMetadata(task)
        }
        return
      }
      const pendingDispatch = this.pendingUnixCommandDisplayByTerminal.get(terminalId)
      const waitingForDispatch =
        task?.captureBoundaryState === 'awaiting-start' && pendingDispatch?.taskId === task.id
          ? pendingDispatch : undefined
      const startsDispatch = waitingForDispatch && !marker.legacy &&
        marker.sequence === waitingForDispatch.expectedSequence &&
        marker.nonce === waitingForDispatch.expectedNonce
      const openBoundary = this.activeShellBoundaryByTerminal.get(terminalId)
      // A prefix on a shared input line can start a manual boundary before
      // the dispatcher itself runs. Only the exact private request may take
      // over that sequence; an already-started task never changes ownership.
      if (openBoundary && !(startsDispatch && openBoundary.sequence === marker.sequence)) return
      const previous = this.lastShellSequenceByTerminal.get(terminalId)
      if (
        previous !== undefined &&
        marker.sequence !== undefined &&
        marker.sequence !== previous + 1
      ) {
        this.shellInputStateByTerminal.set(terminalId, 'unknown')
        if (task?.status === 'running') {
          this.getTaskCapture(task.id)?.markUnknown('tracking_lost')
          this.syncTaskCaptureMetadata(task)
        }
        return
      }
      const boundary = {
        ...(marker.sequence !== undefined ? { sequence: marker.sequence } : {}),
        ...(marker.nonce ? { nonce: marker.nonce } : {}),
        legacy: marker.legacy,
        inputRevisionAtStart:
          this.terminalInputRevisionByTerminal.get(terminalId) || 0,
      }
      this.activeShellBoundaryByTerminal.set(terminalId, boundary)
      this.shellInputStateByTerminal.set(terminalId, 'busy')

      if (!task) {
        this.startManualCommandActivity(
          terminalId,
          marker,
          Date.now(),
          visibleBoundaryOffset
        )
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
      if (!marker.legacy && marker.sequence !== undefined && marker.nonce) {
        task.activeShellSequence = marker.sequence
        task.activeShellNonce = marker.nonce
      } else {
        task.activeShellSequence = marker.sequence
      }
      // Output before this task's verified preexec does not belong to the
      // task. On a shared input line it can include another command's output.
      this.unverifiedCaptureByTaskId.delete(task.id)
      task.captureBoundaryState = 'capturing'
      this.syncTaskCaptureMetadata(task)
      return
    }

    if (marker.kind === 'preend') {
      if (
        task?.displayMode === 'synthetic-transcript'
      ) {
        if (
          task.status === 'running' &&
          task.captureBoundaryState === 'capturing' &&
          !marker.legacy &&
          marker.sequence === task.activeShellSequence &&
          marker.nonce === task.activeShellNonce &&
          marker.nonce === task.completionTracking?.expectedRequestId
        ) {
          this.unverifiedCaptureByTaskId.get(task.id)?.seal()
          task.captureBoundaryState = 'sealed'
          this.syncTaskCaptureMetadata(task)
        }
        return
      }
      const boundary = this.activeShellBoundaryByTerminal.get(terminalId)
      if (!boundary) {
        const previous = this.lastShellSequenceByTerminal.get(terminalId)
        const backend = terminal ? this.getBackend(terminal.type) : undefined
        const commandProtocolAvailable = terminal
          ? backend?.getCommandProtocolAvailability?.(terminal.ptyId)
          : undefined
        if (
          task?.status === 'running' &&
          task.captureBoundaryState === 'awaiting-start' &&
          commandProtocolAvailable === true &&
          this.commandProtocolTokenByTerminal.get(terminalId) !== undefined &&
          previous !== undefined &&
          marker.sequence === previous
        ) {
          // Bash can reject syntax before DEBUG/preexec runs. Its private
          // prompt-begin hook still closes the staging transcript here so
          // existing PROMPT_COMMAND output cannot masquerade as diagnostics.
          this.unverifiedCaptureByTaskId.get(task.id)?.seal()
        }
        return
      }
      if (!boundaryMatches(boundary, marker)) {
        return
      }
      if (!task || task.status !== 'running' || task.captureBoundaryState !== 'capturing') {
        return
      }
      const sequenceMatches =
        task.activeShellSequence === undefined ||
        marker.sequence === task.activeShellSequence
      const nonceMatches =
        task.activeShellNonce === undefined || marker.nonce === task.activeShellNonce
      if (sequenceMatches && nonceMatches) {
        // preend closes capture, not the task. The matching precmd settles
        // the task and supplies its exit status when available.
        task.captureBoundaryState = 'awaiting-end'
      }
      return
    }

    if (this.usesPowerShellCommandLifecycle(terminal)) {
      const previous = this.lastShellSequenceByTerminal.get(terminalId)
      const manualWatcher =
        this.windowsManualPromptWatcherByTerminal.get(terminalId)
      if (
        marker.sequence !== undefined &&
        this.backendUsesPowerShellSidecar(terminal)
      ) {
        const baseline = this.getWindowsPromptBaselineWithoutIo(
          terminalId,
          terminal!
        )
        if (baseline && marker.sequence >= baseline.baselineSequence) {
          this.rememberWindowsPromptBaseline(
            terminalId,
            baseline,
            marker.sequence
          )
          if (task?.status === 'running') {
            task.observedShellPromptSequence = marker.sequence
          }
        }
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
          this.lastShellSequenceByTerminal.set(terminalId, marker.sequence)
        }
        // Stop the best-effort transcript at the runtime-namespaced end
        // marker. Prompt rendering may follow in the same PTY chunk and is
        // shell-owned rather than command output.
        task.captureBoundaryState = 'sealed'
        // Intervening stdin does not invalidate task completion. Leave any
        // separately tracked manual submission to its own watcher.
        if (!manualWatcher) {
          this.shellInputStateByTerminal.set(terminalId, 'idle')
        }
        this.applyVerifiedShellMetadata(terminalId, marker)
        task.activityEndOffset = visibleBoundaryOffset
        this.scheduleTaskFinishAfterHeadlessFlush(terminalId, marker.exitCode, writeSeq)
        return
      }
      if (
        !task &&
        (marker.sequence === undefined ||
          previous === undefined ||
          marker.sequence === previous ||
          marker.sequence === previous + 1)
      ) {
        const trackedState = this.shellInputStateByTerminal.get(terminalId)
        const advancesPrompt =
          previous !== undefined &&
          marker.sequence !== undefined &&
          marker.sequence === previous + 1
        if (marker.sequence !== undefined) {
          this.lastShellSequenceByTerminal.set(terminalId, marker.sequence)
        }
        // A first or duplicate prompt marker can have been generated before
        // already-delivered input was consumed. Only an advancing marker may
        // clear an explicitly busy/unknown Windows gate.
        if (
          !manualWatcher &&
          (trackedState === undefined ||
            trackedState === 'idle' ||
            advancesPrompt)
        ) {
          this.shellInputStateByTerminal.set(terminalId, 'idle')
        }
        this.applyVerifiedShellMetadata(terminalId, marker)
        const activeManualActivityId =
          this.activeManualActivityByTerminal.get(terminalId)
        const activeManualActivity = activeManualActivityId
          ? this.terminalActivityStore.get(activeManualActivityId)
          : undefined
        const completesActiveManualActivity =
          activeManualActivity !== undefined &&
          (activeManualActivity.shellSequence === undefined ||
            marker.sequence === undefined ||
            marker.sequence >= activeManualActivity.shellSequence)
        if (completesActiveManualActivity) {
          this.finishManualCommandActivity(terminalId, marker.exitCode, {
            endOffset: visibleBoundaryOffset
          })
        } else if (advancesPrompt) {
          this.recordCompletedManualCommand(
            terminalId,
            marker,
            visibleBoundaryOffset
          )
        }
      }
      return
    }

    const boundary = this.activeShellBoundaryByTerminal.get(terminalId)
    if (!boundary) {
      const previous = this.lastShellSequenceByTerminal.get(terminalId)
      // Initial prompt and blank-line prompts have no paired preexec. They may
      // confirm idle state, but they must never advance the sequence.
      if (
        !task &&
        (marker.sequence === undefined ||
          previous === undefined ||
          marker.sequence === previous)
      ) {
        this.pendingManualActivityStartByTerminal.delete(terminalId)
        if (previous === undefined && marker.sequence !== undefined) {
          this.lastShellSequenceByTerminal.set(terminalId, marker.sequence)
        }
        this.shellInputStateByTerminal.set(terminalId, 'idle')
        this.applyVerifiedShellMetadata(terminalId, marker)
        return
      }

      const backend = terminal ? this.getBackend(terminal.type) : undefined
      const commandProtocolAvailable = terminal
        ? backend?.getCommandProtocolAvailability?.(terminal.ptyId)
        : undefined
      if (
        task?.status === 'running' &&
        task.captureBoundaryState === 'awaiting-start' &&
        commandProtocolAvailable === true &&
        this.commandProtocolTokenByTerminal.get(terminalId) !== undefined &&
        previous !== undefined &&
        marker.sequence === previous
      ) {
        // A shared line can return to the prompt without a preexec. For a
        // pending dispatcher, ignore duplicate prompts until an echo or
        // submission cue is seen. Neither cue proves this request started.
        const pending = this.pendingUnixCommandDisplayByTerminal.get(terminalId)
        if (pending?.taskId === task.id && !pending.privateEchoObserved) return
        this.shellInputStateByTerminal.set(terminalId, 'idle')
        this.applyVerifiedShellMetadata(terminalId, marker)
        if (pending?.taskId === task.id) {
          this.finishUnconfirmedUnixDispatch(terminalId, task, visibleBoundaryOffset)
          return
        }
        this.promoteUnverifiedUnixCapture(terminalId, terminal, task)
        this.getTaskCapture(task.id)?.markUnknown('tracking_unavailable')
        this.syncTaskCaptureMetadata(task)
        task.activityEndOffset = visibleBoundaryOffset
        this.scheduleTaskFinishAfterHeadlessFlush(terminalId, marker.exitCode, writeSeq)
      }
      return
    }
    if (!boundaryMatches(boundary, marker)) {
      return
    }

    this.activeShellBoundaryByTerminal.delete(terminalId)
    if (marker.sequence !== undefined) {
      this.lastShellSequenceByTerminal.set(terminalId, marker.sequence)
    }
    if (
      (!task || task.captureBoundaryState === 'awaiting-start') &&
      boundary.inputRevisionAtStart ===
        (this.terminalInputRevisionByTerminal.get(terminalId) || 0)
    ) {
      this.shellInputStateByTerminal.set(terminalId, 'idle')
    }
    this.applyVerifiedShellMetadata(terminalId, marker)

    if (!task) {
      this.finishManualCommandActivity(terminalId, marker.exitCode, {
        endOffset: visibleBoundaryOffset
      })
    }
    if (task?.captureBoundaryState === 'awaiting-start' &&
        task.displayMode === 'synthetic-command-echo' && marker.sequence === task.expectedShellSequence) {
      this.finishUnconfirmedUnixDispatch(terminalId, task, visibleBoundaryOffset)
      return
    }
    if (
      !task ||
      task.status !== 'running' ||
      (task.captureBoundaryState !== 'capturing' &&
        task.captureBoundaryState !== 'awaiting-end')
    ) {
      return
    }
    const sequenceMatches =
      task.activeShellSequence === undefined ||
      marker.sequence === task.activeShellSequence
    const nonceMatches =
      task.activeShellNonce === undefined ||
      marker.nonce === task.activeShellNonce
    if (!sequenceMatches || !nonceMatches) {
      return
    }

    // Intentional v1.7.0 shared-terminal behavior: the matching OSC prompt
    // releases the task even after a reply or Ctrl-C. Do not compare input
    // revisions here: a PTY write cannot tell a task reply from a new command.
    // Queued input can race the next dispatch until its own command is observed.
    this.shellInputStateByTerminal.set(terminalId, 'idle')
    task.captureBoundaryState = 'sealed'
    task.activityEndOffset = visibleBoundaryOffset
    const capture = this.getTaskCapture(task.id)
    if (boundary.legacy || marker.legacy) {
      capture?.markUnknown('tracking_unavailable')
    }
    capture?.seal()
    this.syncTaskCaptureMetadata(task)
    this.scheduleTaskFinishAfterHeadlessFlush(terminalId, marker.exitCode, writeSeq)
  }

  private finishUnconfirmedUnixDispatch(terminalId: string, task: CommandTask, endOffset: number): void {
    // The shared line returned without this request's start. Do not report
    // somebody else's output or exit code, or keep the task running forever.
    this.pendingUnixCommandDisplayByTerminal.delete(terminalId)
    this.unverifiedCaptureByTaskId.delete(task.id)
    task.activityEndOffset = endOffset
    task.terminalStatus = 'The shell returned without confirming this command started. Check the terminal before retrying.'
    this.finalizeActiveTask(terminalId, { outcomeUnknown: true, captureUnknownReason: 'tracking_lost' })
  }

  private scheduleTaskFinishAfterHeadlessFlush(terminalId: string, exitCode: number | undefined, writeSeq: number): void {
    if (
      !this.usesPowerShellCommandLifecycle(
        this.terminals.get(terminalId)
      )
    ) {
      // Canonical Unix output is already sealed by the protocol parser. Human
      // screen rendering is independent and must not delay or weaken the
      // command outcome.
      this.finishActiveTask(terminalId, exitCode)
      return
    }
    const headless = this.headlessPtys.get(terminalId)
    if (!headless || writeSeq <= 0) {
      this.finishActiveTask(terminalId, exitCode)
      return
    }

    const flushedSeq = this.headlessFlushedSeqByTerminal.get(terminalId) || 0
    if (flushedSeq >= writeSeq) {
      this.finishActiveTask(terminalId, exitCode)
      return
    }

    const taskId = this.activeTaskByTerminal.get(terminalId)
    if (!taskId) {
      return
    }
    this.pendingTaskFinishByTerminal.set(terminalId, {
      taskId,
      runtimeGeneration:
        this.backendRuntimeGenerationByTerminal.get(terminalId),
      requiredWriteSeq: writeSeq,
      exitCode
    })
  }

  private tryFlushPendingTaskFinish(terminalId: string): void {
    const pending = this.pendingTaskFinishByTerminal.get(terminalId)
    if (!pending) return
    if (
      this.activeTaskByTerminal.get(terminalId) !== pending.taskId ||
      this.backendRuntimeGenerationByTerminal.get(terminalId) !==
        pending.runtimeGeneration
    ) {
      this.pendingTaskFinishByTerminal.delete(terminalId)
      return
    }
    const flushedSeq = this.headlessFlushedSeqByTerminal.get(terminalId) || 0
    if (flushedSeq < pending.requiredWriteSeq) return
    this.pendingTaskFinishByTerminal.delete(terminalId)
    this.finishActiveTask(terminalId, pending.exitCode)
  }

  private flushCommandProtocolOnRuntimeExit(terminalId: string): void {
    const protocol = this.commandStreamProtocolByTerminal.get(terminalId)
    if (protocol) {
      for (const event of protocol.end()) {
        if (event.type === 'text') {
          this.processTextControlMarkers(terminalId, event.text, 0)
        } else if (event.type === 'malformed-marker') {
          const task = this.getActiveTask(terminalId)
          if (task) {
            this.getTaskCapture(task.id)?.markUnknown('tracking_lost')
            this.syncTaskCaptureMetadata(task)
          }
        }
      }
    }

  }

  private async replayIntoHeadlessTerminal(
    terminal: TerminalType,
    content: string
  ): Promise<void> {
    let offset = 0
    while (offset < content.length) {
      let end = Math.min(
        content.length,
        offset + TERMINAL_HEADLESS_REPLAY_CHUNK_SIZE
      )
      if (
        end < content.length &&
        end > offset &&
        content.charCodeAt(end - 1) >= 0xd800 &&
        content.charCodeAt(end - 1) <= 0xdbff &&
        content.charCodeAt(end) >= 0xdc00 &&
        content.charCodeAt(end) <= 0xdfff
      ) {
        end -= 1
      }
      const chunk = content.slice(offset, end)
      await new Promise<void>((resolve, reject) => {
        try {
          terminal.write(chunk, resolve)
        } catch (error) {
          reject(error)
        }
      })
      offset = end
    }
  }

  private async rebuildHeadlessAfterOutputFailure(
    terminalId: string,
    failedGeneration: number | undefined,
    retiringHeadless: TerminalType | undefined
  ): Promise<void> {
    if (
      !Number.isSafeInteger(failedGeneration) ||
      this.terminalOutputFailureGenerationByTerminal.get(terminalId) !==
        failedGeneration
    ) {
      return
    }

    const expectedTab = this.terminals.get(terminalId)
    if (!expectedTab || this.headlessPtys.get(terminalId) !== retiringHeadless) {
      return
    }

    const createFreshHeadless = (): TerminalType =>
      new Terminal({
        cols: expectedTab.cols,
        rows: expectedTab.rows,
        scrollback: SCROLLBACK_SIZE,
        allowProposedApi: true
      })
    let replacement = createFreshHeadless()
    try {
      const retainedDisplay = this.buffers.get(terminalId)?.content || ''
      await this.replayIntoHeadlessTerminal(replacement, retainedDisplay)
    } catch (error) {
      console.error(
        `[TerminalService] Failed to replay retained output while rebuilding headless terminal ${terminalId}; installing an empty parser instead.`,
        error
      )
      replacement.dispose()
      replacement = createFreshHeadless()
      try {
        await this.replayIntoHeadlessTerminal(
          replacement,
          '\r\nTerminal display recovery could not replay the retained buffer; future output will continue in a fresh parser.\r\n'
        )
      } catch {
        replacement.dispose()
        replacement = createFreshHeadless()
      }
    }

    if (
      this.terminals.get(terminalId) !== expectedTab ||
      this.headlessPtys.get(terminalId) !== retiringHeadless ||
      this.terminalOutputFailureGenerationByTerminal.get(terminalId) !==
        failedGeneration
    ) {
      replacement.dispose()
      return
    }

    replacement.resize(expectedTab.cols, expectedTab.rows)
    this.headlessPtys.set(terminalId, replacement)
    retiringHeadless?.dispose()
  }

  private handleExit(
    terminalId: string,
    code: number,
    runtime: {
      expectedPtyId: string
      expectedRuntimeGeneration: number
    }
  ): void {
    const terminalAtExit = this.terminals.get(terminalId)
    if (
      terminalAtExit?.ptyId !== runtime.expectedPtyId ||
      this.backendRuntimeGenerationByTerminal.get(terminalId) !==
        runtime.expectedRuntimeGeneration
    ) {
      return
    }
    this.settleConnectionStatus(terminalAtExit, 'failed')
    this.disposePseudoconsoleShadow(terminalId)
    // Retire the live generation before any asynchronous drain or restart.
    // Leases captured for the exited process must fail immediately, while a
    // newly captured lease can still authorize close/reconnect on the retained
    // disconnected tab.
    if (
      this.backendRuntimeActiveGenerationByTerminal.get(terminalId) ===
      runtime.expectedRuntimeGeneration
    ) {
      this.backendRuntimeActiveGenerationByTerminal.delete(terminalId)
    }
    this.advanceTerminalRuntimeGeneration(terminalId)

    // A command still preparing against this runtime must not block a
    // replacement runtime that reuses the same terminal id. Its generation
    // check will prevent any late dispatch.
    this.cancelCommandStartReservation(terminalId)
    const retiringOutputController =
      this.outputFlowControllerByTerminal.get(terminalId)
    const retiringRuntimeGeneration =
      retiringOutputController?.runtimeGeneration ??
      this.backendRuntimeGenerationByTerminal.get(terminalId)
    const retiringHeadless = this.headlessPtys.get(terminalId)
    const controllerDrain = retiringOutputController
      ? retiringOutputController
          .waitForDrain(TERMINAL_OUTPUT_RETIRE_TIMEOUT_MS)
          .then((drained) => {
            if (!drained) {
              console.warn(
                `[TerminalService] Final terminal output did not drain cleanly for ${terminalId}; continuing with bounded recovery.`
              )
            }
            if (
              this.outputFlowControllerByTerminal.get(terminalId) ===
              retiringOutputController
            ) {
              retiringOutputController.dispose()
              this.outputFlowControllerByTerminal.delete(terminalId)
            }
          })
      : Promise.resolve()
    const outputDrain = controllerDrain
      .then(() =>
        this.rebuildHeadlessAfterOutputFailure(
          terminalId,
          retiringRuntimeGeneration,
          retiringHeadless
        )
      )
      .catch((error) => {
        // Runtime replacement must never be stranded by recovery diagnostics.
        console.error(
          `[TerminalService] Failed while retiring terminal output for ${terminalId}.`,
          error
        )
      })
    this.retiringOutputDrainByTerminal.set(terminalId, outputDrain)
    void outputDrain.finally(() => {
      if (this.retiringOutputDrainByTerminal.get(terminalId) === outputDrain) {
        this.retiringOutputDrainByTerminal.delete(terminalId)
      }
    })
    const tab = this.terminals.get(terminalId)
    this.flushCommandProtocolOnRuntimeExit(terminalId)
    this.finishManualCommandActivity(terminalId, undefined, {
      outcomeUnknown: true
    })
    
    // Mark active task as aborted if terminal exits unexpectedly. A nowait
    // caller relies on its completion callback to retire the background
    // record, so terminal exit must settle that callback exactly once with an
    // explicit runtime boundary instead of silently deleting it.
    const activeTaskId = this.activeTaskByTerminal.get(terminalId)
    if (activeTaskId) {
      const task = this.getTaskMap(terminalId)[activeTaskId]
      const callback = this.onTaskFinishedCallbacks.get(activeTaskId)
      this.onTaskFinishedCallbacks.delete(activeTaskId)
      let exitResult: CommandResult | null = null
      if (task && (task.status === 'running' || task.status === 'timeout')) {
        this.finalizeTaskCapture(terminalId, task, tab, {
          runtimeBoundary: true,
        })
        task.output = this.getTaskCapture(task.id)?.getText() ?? ''
        task.status = 'aborted'
        task.endTime = Date.now()
        task.exitCode = typeof code === 'number' ? code : -1
        task.runtimeBoundary = true
        task.terminalStatus = 'Terminal exited before command completion.'
        task.endOffset = task.startOffset + task.output.length
        if (!task.suppressFinishCallback) {
          exitResult = {
            stdoutDelta: task.output,
            exitCode: task.exitCode,
            history_command_match_id: activeTaskId,
            executionState: 'outcome_unknown',
            ...(task.capture ? { capture: { ...task.capture } } : {}),
            terminalStatus: task.terminalStatus,
            runtimeBoundary: true
          }
        }
      }
      this.stopCommandTrackingWatcher(activeTaskId)
      this.runtimeGuardByTaskId.delete(activeTaskId)
      this.activeTaskByTerminal.delete(terminalId)
      this.deferredWritesUntilTaskFinishByTaskId.delete(activeTaskId)
      if (callback && exitResult) {
        try {
          callback(exitResult)
        } catch (error) {
          // Runtime cleanup must continue even if a consumer callback fails.
          console.warn(
            `[TerminalService] Command completion callback failed during terminal exit for ${terminalId}.`,
            error
          )
        }
      }
      if (task && task.status !== 'running') {
        this.finishAgentCommandActivity(terminalId, task)
        this.compactFinalizedTask(task)
      }
      this.enforceCommandCaptureRetention()
    }
    this.terminalInputSequenceTailByTerminal.delete(terminalId)
    this.pendingUnixCommandDisplayByTerminal.delete(terminalId)
    this.clearWindowsPromptRuntimeState(terminalId)
    this.pendingTaskFinishByTerminal.delete(terminalId)
    this.unverifiedCaptureByTaskId.delete(activeTaskId || '')
    this.pendingResizeByTerminal.delete(terminalId)
    this.headlessWriteSeqByTerminal.delete(terminalId)
    this.headlessFlushedSeqByTerminal.delete(terminalId)
    this.commandStreamProtocolByTerminal.delete(terminalId)
    this.commandProtocolTokenByTerminal.delete(terminalId)
    this.shellInputStateByTerminal.delete(terminalId)
    this.lastShellSequenceByTerminal.delete(terminalId)
    this.activeShellBoundaryByTerminal.delete(terminalId)

    // UI lifecycle is user-driven. Do not auto-remove tab metadata on backend exit.
    // We only update runtime state and keep captured output until user closes the tab.
    if (tab) {
      if (
        tab.type === 'local' &&
        tab.runtimeState !== 'exited' &&
        !this.terminalIdsBeingKilled.has(terminalId)
      ) {
        void this.restartLocalTerminalAfterExit(
          terminalId,
          code,
          outputDrain
        )
        return
      }
      tab.isInitializing = false
      tab.runtimeState = 'exited'
      tab.lastExitCode = typeof code === 'number' ? code : -1
      const config = this.terminalConfigs.get(terminalId)
      if (config) {
        this.terminalConfigs.set(terminalId, {
          ...config,
          title: tab.title,
          cols: tab.cols,
          rows: tab.rows
        } as TerminalConfig)
      }
    }
    
    this.sendToRenderer('terminal:exit', { terminalId, code })
    this.publishTerminalTabsChanged()
    this.schedulePersistTerminalState()
  }

  private handleTerminalOutputFailure(
    terminalId: string,
    terminalType: ConnectionType,
    ptyId: string,
    runtimeGeneration: number,
    error: Error
  ): void {
    if (
      this.backendRuntimeGenerationByTerminal.get(terminalId) !==
      runtimeGeneration
    ) {
      return
    }
    if (
      this.terminalOutputFailureGenerationByTerminal.get(terminalId) ===
      runtimeGeneration
    ) {
      return
    }
    this.terminalOutputFailureGenerationByTerminal.set(
      terminalId,
      runtimeGeneration
    )
    console.error(
      `[TerminalService] Terminal output flow failed for ${terminalId}; stopping runtime to preserve headless/visible consistency.`,
      error
    )
    const message =
      '\r\n\x1b[31m✘ Terminal output parser failed and this runtime was stopped to prevent data loss. Reconnect the terminal to continue.\x1b[0m\r\n'
    const buffer = this.buffers.get(terminalId)
    let visibleStartOffset = 0
    let offset = 0
    if (buffer) {
      visibleStartOffset = buffer.offset
      buffer.content += message
      buffer.offset += message.length
      offset = buffer.offset
      if (buffer.content.length > MAX_BUFFER_SIZE) {
        buffer.content = buffer.content.slice(-MAX_BUFFER_SIZE)
      }
      this.persistVisibleStream(
        terminalId,
        visibleStartOffset,
        message,
        runtimeGeneration,
      )
    }
    this.sendToRenderer('terminal:data', {
      terminalId,
      data: message,
      offset,
      ...this.getRenderMetadata(terminalId)
    })
    try {
      this.getBackend(terminalType).kill(ptyId)
    } catch (killError) {
      console.error(
        `[TerminalService] Failed to stop output-corrupted runtime ${terminalId}:`,
        killError
      )
      this.handleExit(terminalId, -1, {
        expectedPtyId: ptyId,
        expectedRuntimeGeneration: runtimeGeneration
      })
    }
  }

  private canWriteToTerminal(terminal: TerminalTab): boolean {
    return terminal.runtimeState === 'ready'
  }

  private canUseFilesystemForTerminal(terminal: TerminalTab): boolean {
    if (terminal.capabilities?.supportsFilesystem !== true) {
      return false
    }
    const backend = this.backends.get(terminal.type)
    if (!backend || !isTerminalFileSystemBackend(backend)) {
      return false
    }
    const runtimeGeneration =
      this.backendRuntimeGenerationByTerminal.get(terminal.id)
    if (
      typeof runtimeGeneration !== 'number' ||
      !Number.isSafeInteger(runtimeGeneration) ||
      runtimeGeneration < 1 ||
      this.backendRuntimeActiveGenerationByTerminal.get(terminal.id) !==
        runtimeGeneration
    ) {
      return false
    }
    if (terminal.type === 'local') {
      return terminal.runtimeState !== 'exited'
    }
    return terminal.runtimeState === 'ready'
  }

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
    const runtimePtyId = terminal.ptyId
    const runtimeGeneration =
      this.backendRuntimeGenerationByTerminal.get(terminalId)
    const promptFileIoKey = this.getPromptFileIoKey(
      terminalId,
      runtimeGeneration
    )
    if (!this.promptFileIoTailByTerminal.has(promptFileIoKey)) {
      return undefined
    }

    const promptFileIo = this.reservePromptFileIo(
      terminalId,
      undefined,
      runtimeGeneration
    )
    return (async () => {
      try {
        await waitForPromiseOrAbort(promptFileIo.waitForTurn, options?.signal)
        throwIfTerminalOperationAborted(options?.signal)
        const currentTerminal = this.terminals.get(terminalId)
        if (
          currentTerminal !== terminal ||
          currentTerminal.ptyId !== runtimePtyId ||
          !this.canWriteToTerminal(currentTerminal) ||
          this.backendRuntimeGenerationByTerminal.get(terminalId) !==
            runtimeGeneration
        ) {
          if (options?.rejectOnRuntimeChange) {
            throw new Error(
              `Terminal ${terminalId} changed while input was waiting for prompt-file io.`
            )
          }
          return
        }
        const backend = this.getBackend(currentTerminal.type)
        options?.onDispatchStarted?.()
        const submitted = this.deliverTerminalInput(terminalId, backend, runtimePtyId, data, {
          inputOwner: options?.inputOwner,
        })
        options?.onDispatchCompleted?.(submitted)
      } finally {
        promptFileIo.release()
      }
    })()
  }

  private getStdinStartupReservation(terminalId: string): CommandStartReservation | undefined {
    const reservation = this.commandStartReservationByTerminal.get(terminalId)
    if (!reservation) return undefined
    const task = this.getActiveTask(terminalId)
    // A request-bound preexec can arrive before the request-file read returns.
    // Keep the startup and file-I/O waits, but do not defer fresh stdin until
    // this running reader exits.
    return task?.displayMode === 'synthetic-transcript' && task.captureBoundaryState === 'capturing'
      ? undefined : reservation
  }

  write(terminalId: string, data: string): void {
    if (this.getStdinStartupReservation(terminalId)) {
      const deferred =
        this.deferredWritesDuringCommandStartByTerminal.get(terminalId) || []
      deferred.push(data)
      this.deferredWritesDuringCommandStartByTerminal.set(terminalId, deferred)
      return
    }
    const terminal = this.terminals.get(terminalId)
    if (terminal && this.canWriteToTerminal(terminal)) {
      const requiresOrderedWindowsPromptTracking =
        this.canObserveManualPowerShellPrompt(terminalId, terminal) &&
        this.getBackend(terminal.type).getCommandProtocolAvailability?.(
          terminal.ptyId
        ) === true &&
        (/[\r\n\x03]/.test(data) ||
          this.pendingInputReservationsByTerminal.has(terminalId))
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
      const backend = this.getBackend(terminal.type)
      this.deliverTerminalInput(terminalId, backend, terminal.ptyId, data)
    }
  }

  private deliverTerminalInput(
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
    const hadPreviousState = this.shellInputStateByTerminal.has(terminalId)
    const previousState = this.shellInputStateByTerminal.get(terminalId)
    const activeTask = this.getActiveTask(terminalId)
    const shouldCaptureManualActivityStart =
      options?.inputOwner !== 'active-task' &&
      !activeTask &&
      !this.activeManualActivityByTerminal.has(terminalId) &&
      !this.pendingManualActivityStartByTerminal.has(terminalId)
    if (shouldCaptureManualActivityStart) {
      this.pendingManualActivityStartByTerminal.set(terminalId, {
        offset: this.getCurrentOffset(terminalId),
        startedAt: Date.now(),
      })
    }
    // An unsubmitted draft does not mark the shell busy (v1.7.0 behavior).
    // Keep the newer busy guard for submissions and interrupts.
    const { submitted, ...paste } = this.inspectTerminalInput(terminalId, data)
    if (submitted) this.shellInputStateByTerminal.set(terminalId, 'busy')
    try {
      backend.write(ptyId, data)
      if (options?.inputOwner !== 'active-task') {
        this.lastUserInputAtByTerminal.set(terminalId, Date.now())
      }
      if (paste.active || paste.prefix) this.bracketedPasteByTerminal.set(terminalId, paste)
      else this.bracketedPasteByTerminal.delete(terminalId)
      if (!submitted) return false
      const inputRevision =
        (this.terminalInputRevisionByTerminal.get(terminalId) || 0) + 1
      this.terminalInputRevisionByTerminal.set(
        terminalId,
        inputRevision
      )
      return true
    } catch (error) {
      if (shouldCaptureManualActivityStart) {
        this.pendingManualActivityStartByTerminal.delete(terminalId)
      }
      if (hadPreviousState && previousState) {
        this.shellInputStateByTerminal.set(terminalId, previousState)
      } else {
        this.shellInputStateByTerminal.delete(terminalId)
      }
      throw error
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
    const runtimeGuard = options?.runtimeGuard
    const terminal = runtimeGuard
      ? this.getTerminalOrThrow(terminalId, runtimeGuard)
      : this.terminals.get(terminalId)
    if (!terminal || !this.canWriteToTerminal(terminal)) {
      throw new Error(`Terminal ${terminalId} is not available for input.`)
    }
    const inputReservation = Symbol(terminalId)
    const inputReservations =
      this.pendingInputReservationsByTerminal.get(terminalId) || new Set<symbol>()
    inputReservations.add(inputReservation)
    this.pendingInputReservationsByTerminal.set(terminalId, inputReservations)
    const runtimePtyId = terminal.ptyId
    const runtimeGeneration =
      this.backendRuntimeGenerationByTerminal.get(terminalId)
    if (runtimeGuard) {
      this.assertTerminalRuntimeGuard(runtimeGuard, 'terminal input admission')
    }
    let inputWasDispatched = false
    const assertInputRuntime = (operation: string): void => {
      if (runtimeGuard) {
        this.assertTerminalRuntimeGuard(runtimeGuard, operation, {
          outcomeUnknown: inputWasDispatched,
          operationWasDispatched: inputWasDispatched
        })
      }
      if (
        !this.isCurrentTerminalRuntime(
          terminalId,
          runtimePtyId,
          runtimeGeneration
        )
      ) {
        throw new TerminalRuntimeChangedError(
          terminalId,
          inputWasDispatched,
          operation,
          { operationWasDispatched: inputWasDispatched }
        )
      }
    }
    const startupReservation = this.getStdinStartupReservation(terminalId)

    const predecessor =
      this.terminalInputSequenceTailByTerminal.get(terminalId) ??
      Promise.resolve()
    let releaseTurn: () => void = () => {}
    const turn = new Promise<void>((resolve) => {
      releaseTurn = resolve
    })
    const queuedTail = predecessor.then(() => turn)
    this.terminalInputSequenceTailByTerminal.set(terminalId, queuedTail)

    try {
      await waitForPromiseOrAbort(predecessor, options?.signal)
      if (startupReservation) {
        await waitForPromiseOrAbort(
          startupReservation.waitForRelease,
          options?.signal
        )
        const startedTaskId = startupReservation.startedTaskId
        if (startedTaskId) {
          while (this.activeTaskByTerminal.get(terminalId) === startedTaskId) {
            throwIfTerminalOperationAborted(options?.signal)
            assertInputRuntime(
              'terminal input deferred behind command startup'
            )
            await waitForTerminalDelay(10, options?.signal)
          }
          const startedTask = this.tasksByTerminal.get(terminalId)?.[startedTaskId]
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

      assertInputRuntime('terminal input sequence start')
      const shouldObserveManualWindowsPrompt =
        this.canObserveManualPowerShellPrompt(terminalId, terminal)
      // Human input is the in-band event that can produce the next prompt.
      // Never wait for out-of-band baseline I/O before delivering it.
      const manualTrackingToken = shouldObserveManualWindowsPrompt
        ? this.getWindowsPromptBaselineWithoutIo(terminalId, terminal)
        : undefined
      const observePromptAfterInput = (submitted: boolean): void => {
        if (
          !manualTrackingToken ||
          !submitted ||
          !this.isCurrentTerminalRuntime(
            terminalId,
            runtimePtyId,
            runtimeGeneration
          )
        ) {
          return
        }
        const expectedInputRevision =
          this.terminalInputRevisionByTerminal.get(terminalId) || 0
        const backend = this.getBackend(terminal.type)
        if (!backend.commitPowerShellInputRevision) {
          return
        }
        const minimumPromptSequence = this.startWindowsManualPromptWatcher(
          terminal,
          {
            ...manualTrackingToken,
            dispatchedAtMs: Date.now(),
          },
          expectedInputRevision,
          inputReservation
        )
        if (options?.inputOwner !== 'active-task') {
          this.startManualCommandActivity(
            terminalId,
            { sequence: minimumPromptSequence },
            this.lastUserInputAtByTerminal.get(terminalId) ?? Date.now()
          )
        }
        this.commitWindowsPowerShellInputRevision(
          terminal,
          backend,
          expectedInputRevision,
          minimumPromptSequence
        )
      }
      throwIfTerminalOperationAborted(options?.signal)
      const requestedIntervalMs = options?.intervalMs ?? 0
      const intervalMs =
        Number.isFinite(requestedIntervalMs) && requestedIntervalMs > 0
          ? Math.floor(requestedIntervalMs)
          : 0

      for (let index = 0; index < sequence.length; index += 1) {
        let submitted = false
        while (true) {
          throwIfTerminalOperationAborted(options?.signal)
          const currentTerminal = this.terminals.get(terminalId)
          if (
            currentTerminal !== terminal ||
            currentTerminal?.ptyId !== runtimePtyId ||
            !this.canWriteToTerminal(terminal) ||
            this.backendRuntimeGenerationByTerminal.get(terminalId) !==
              runtimeGeneration
          ) {
            assertInputRuntime('terminal input sequence write')
            throw new Error(
              `Terminal ${terminalId} is no longer writable.`
            )
          }
          assertInputRuntime('terminal input sequence write')
          const commandStartReservation =
            this.commandStartReservationByTerminal.get(terminalId)
          if (commandStartReservation) {
            await waitForPromiseOrAbort(
              commandStartReservation.waitForRelease,
              options?.signal
            )
            continue
          }
          let inputDispatchStarted = false
          const markInputDispatchStarted = (): void => {
            inputDispatchStarted = true
          }
          const markInputDispatched = (wasSubmitted: boolean): void => {
            submitted = wasSubmitted
            inputWasDispatched = true
          }
          try {
            const queuedWrite = this.queueWriteAfterPromptFileIo(
              terminalId,
              currentTerminal,
              sequence[index],
              {
                signal: options?.signal,
                rejectOnRuntimeChange: true,
                inputOwner: options?.inputOwner,
                onDispatchStarted: markInputDispatchStarted,
                onDispatchCompleted: markInputDispatched,
              }
            )
            if (queuedWrite) {
              await queuedWrite
            } else {
              const backend = this.getBackend(currentTerminal.type)
              markInputDispatchStarted()
              const wasSubmitted = this.deliverTerminalInput(
                terminalId, backend, runtimePtyId, sequence[index], { inputOwner: options?.inputOwner }
              )
              markInputDispatched(wasSubmitted)
            }
          } catch (error) {
            const inputDispatchMayHaveReachedBackend =
              inputWasDispatched || inputDispatchStarted
            if (
              inputDispatchMayHaveReachedBackend &&
              !this.isCurrentTerminalRuntime(
                terminalId,
                runtimePtyId,
                runtimeGeneration
              )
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
          assertInputRuntime('terminal input sequence write')
          break
        }
        observePromptAfterInput(submitted)
        if (index < sequence.length - 1 && intervalMs > 0) {
          await waitForTerminalDelay(intervalMs, options?.signal)
        }
      }
    } finally {
      inputReservations.delete(inputReservation)
      if (
        this.pendingInputReservationsByTerminal.get(terminalId) ===
          inputReservations &&
        inputReservations.size === 0
      ) {
        this.pendingInputReservationsByTerminal.delete(terminalId)
      }
      this.tryCompleteWindowsManualPromptWatcher(terminalId)
      releaseTurn()
      void queuedTail.then(() => {
        if (
          this.terminalInputSequenceTailByTerminal.get(terminalId) ===
          queuedTail
        ) {
          this.terminalInputSequenceTailByTerminal.delete(terminalId)
        }
      })
    }
  }

  writePaths(terminalId: string, paths: string[]): void {
    const terminal = this.terminals.get(terminalId)
    if (!terminal || paths.length === 0) return
    const text = escapeShellPathList(paths)
    if (!text) return
    this.write(terminalId, text)
  }

  resize(terminalId: string, cols: number, rows: number): void {
    const size = normalizeTerminalResizeTarget(cols, rows)
    if (!size) return

    const terminal = this.terminals.get(terminalId)
    if (!terminal) {
      this.pendingResizeByTerminal.set(terminalId, size)
      return
    }

    const previousCols = terminal.cols
    terminal.cols = size.cols
    terminal.rows = size.rows
    const config = this.terminalConfigs.get(terminalId)
    if (config) {
      this.terminalConfigs.set(terminalId, {
        ...config,
        cols: size.cols,
        rows: size.rows
      } as TerminalConfig)
    }
    // Mirror first: the prompt-line clear is computed on the new geometry
    // and must reach every replica before the shell's SIGWINCH redraw.
    const headless = this.headlessPtys.get(terminalId)
    if (headless) {
      headless.resize(size.cols, size.rows)
    }
    if (headless && size.cols > previousCols) {
      this.clearPromptContinuationRows(terminal, headless)
    }
    const backend = this.getBackend(terminal.type)
    backend.resize(terminal.ptyId, size.cols, size.rows)

    this.pseudoconsoleShadowByTerminal
      .get(terminalId)
      ?.resize(size.cols, size.rows)
  }

  /**
   * Widening while a wrapped command is being typed: blank the line's old
   * continuation rows so the shell's redraw does not leave a stale tail
   * (see promptLineReflow.ts). Only when shell integration has seen a prompt
   * and no command has started since (typing at the prompt is fine), and the
   * mirror is caught up; never while a program owns the screen, and never on
   * ConPTY, which repaints its own viewport.
   */
  private clearPromptContinuationRows(
    tab: TerminalTab,
    headless: TerminalType
  ): void {
    const terminalId = tab.id
    if (
      tab.runtimeState !== 'ready' ||
      this.usesPseudoconsoleViewport(tab) ||
      !this.lastShellSequenceByTerminal.has(terminalId) ||
      this.activeShellBoundaryByTerminal.has(terminalId) ||
      this.commandStartReservationByTerminal.has(terminalId) ||
      this.getActiveTask(terminalId) ||
      (this.headlessWriteSeqByTerminal.get(terminalId) || 0) !==
        (this.headlessFlushedSeqByTerminal.get(terminalId) || 0)
    ) {
      return
    }
    const sequence = buildPromptContinuationClear(
      headless.buffer.active,
      headless.rows
    )
    if (sequence) this.appendSyntheticDisplayData(terminalId, sequence)
  }

  kill(
    terminalId: string,
    runtimeGuard?: TerminalRuntimeGuard
  ): void {
    const terminal = runtimeGuard
      ? this.getTerminalOrThrow(terminalId, runtimeGuard)
      : this.terminals.get(terminalId)
    if (runtimeGuard) {
      this.assertTerminalRuntimeGuard(
        runtimeGuard,
        'terminal close admission'
      )
    }
    // An explicit close also forgets a persisted record that failed to
    // restore and therefore has no live terminal object to remove.
    this.forgetPendingPersistedTerminal(terminalId)
    // Guard admission must precede every state mutation. A stale Agent close
    // must not erase pending geometry or fence a same-ID replacement.
    this.pendingResizeByTerminal.delete(terminalId)
    this.pendingRestoredSshClearByTerminal.delete(terminalId)
    this.heldRestoredSshClearPrefixByTerminal.delete(terminalId)
    // Synchronously fence every queued or in-flight spawn for this public ID.
    // A stale spawn is stopped before any later create/reconnect can run.
    this.invalidateTerminalLifecycle(terminalId)
    if (terminal) {
      const backend = this.getBackend(terminal.type)
      const activeTaskId = this.activeTaskByTerminal.get(terminalId)
      const activeTask = activeTaskId
        ? this.getTaskMap(terminalId)[activeTaskId]
        : undefined
      const activeTaskCallback = activeTaskId
        ? this.onTaskFinishedCallbacks.get(activeTaskId)
        : undefined
      if (activeTaskId) {
        this.onTaskFinishedCallbacks.delete(activeTaskId)
      }
      if (runtimeGuard) {
        this.assertTerminalRuntimeGuard(
          runtimeGuard,
          'terminal close dispatch'
        )
      }
      this.terminalIdsBeingKilled.add(terminalId)
      const runtimePtyId = runtimeGuard?.expectedPtyId ?? terminal.ptyId
      try {
        backend.kill(runtimePtyId)
        this.clearPendingUnboundRuntimeCleanup(
          terminalId,
          terminal.type,
          runtimePtyId
        )
      } catch (error) {
        if (
          activeTaskId &&
          activeTaskCallback &&
          this.activeTaskByTerminal.get(terminalId) === activeTaskId
        ) {
          this.onTaskFinishedCallbacks.set(activeTaskId, activeTaskCallback)
        }
        throw error
      } finally {
        this.terminalIdsBeingKilled.delete(terminalId)
      }

      this.outputFlowControllerByTerminal.get(terminalId)?.dispose()
      this.outputFlowControllerByTerminal.delete(terminalId)
      this.finishManualCommandActivity(terminalId, undefined, {
        outcomeUnknown: true
      })
      // Visible consumers belong to the retained renderer runtime, not to one
      // backend process. Renderer detach/webContents teardown removes them;
      // keeping the registry here lets a quickly reused terminal id attach its
      // replacement controller to the same visible xterm.
      this.terminalOutputFailureGenerationByTerminal.delete(terminalId)
      
      const headless = this.headlessPtys.get(terminalId)
      if (headless) {
        headless.dispose()
        this.headlessPtys.delete(terminalId)
      }
      this.disposePseudoconsoleShadow(terminalId)

      // Thoroughly clean up live runtime and UI state for this terminal.
      this.terminals.delete(terminalId)
      this.buffers.delete(terminalId)
      this.selectionByTerminal.delete(terminalId)
      this.commandStreamProtocolByTerminal.delete(terminalId)
      this.pendingUnixCommandDisplayByTerminal.delete(terminalId)
      this.commandProtocolTokenByTerminal.delete(terminalId)
      this.shellInputStateByTerminal.delete(terminalId)
      this.lastShellSequenceByTerminal.delete(terminalId)
      this.activeShellBoundaryByTerminal.delete(terminalId)
      this.backendRuntimeGenerationByTerminal.delete(terminalId)
      this.backendRuntimeActiveGenerationByTerminal.delete(terminalId)
      this.clearWindowsPromptRuntimeState(terminalId)
      if (activeTaskId) {
        if (activeTask && activeTask.status !== 'finished') {
          this.finalizeTaskCapture(terminalId, activeTask, terminal, {
            runtimeBoundary: true,
          })
          activeTask.output = this.getTaskCapture(activeTask.id)?.getText() ?? ''
          activeTask.status = 'aborted'
          activeTask.endTime = Date.now()
          activeTask.exitCode = -2
          activeTask.runtimeBoundary = true
          activeTask.terminalStatus = 'Terminal tab was closed before command completion.'
          activeTask.endOffset =
            activeTask.startOffset + (activeTask.output?.length || 0)
        }
        if (activeTask) {
          this.finishAgentCommandActivity(terminalId, activeTask)
        }
        this.stopCommandTrackingWatcher(activeTaskId)
      }
      this.activeTaskByTerminal.delete(terminalId)
      this.cancelCommandStartReservation(terminalId)
      this.terminalInputSequenceTailByTerminal.delete(terminalId)
      this.pendingManualActivityStartByTerminal.delete(terminalId)
      this.lastUserInputAtByTerminal.delete(terminalId)
      const activeTaskCloseResult: CommandResult | undefined = activeTaskId
        ? {
            stdoutDelta: activeTask?.output || '',
            exitCode: -2,
            history_command_match_id: activeTaskId,
            executionState: 'outcome_unknown',
            ...(activeTask?.capture ? { capture: { ...activeTask.capture } } : {}),
            ...(activeTask?.terminalStatus
              ? { terminalStatus: activeTask.terminalStatus }
              : {}),
            runtimeBoundary: true
          }
        : undefined
      // Command history outlives the visual tab for the rest of this process,
      // but it must not become the execution namespace of a later tab that
      // reuses the same public id. Move it into a read-only detached store.
      // The aggregate capture budget below still evicts old bytes into
      // explicit record_expired tombstones.
      const closedTasks = this.tasksByTerminal.get(terminalId) || {}
      const closedTaskIds = Object.keys(closedTasks)
      if (closedTaskIds.length > 0) {
        this.detachedTasksByTerminal.set(terminalId, {
          ...(this.detachedTasksByTerminal.get(terminalId) || {}),
          ...closedTasks,
        })
      }
      this.tasksByTerminal.delete(terminalId)
      for (const taskId of closedTaskIds) {
        this.unverifiedCaptureByTaskId.delete(taskId)
        this.runtimeGuardByTaskId.delete(taskId)
        this.deferredWritesUntilTaskFinishByTaskId.delete(taskId)
      }
      this.headlessWriteSeqByTerminal.delete(terminalId)
      this.headlessFlushedSeqByTerminal.delete(terminalId)
      this.pendingTaskFinishByTerminal.delete(terminalId)
      this.terminalConfigs.delete(terminalId)
      if (this.primaryLocalTerminalId === terminalId) {
        const nextLocal = Array.from(this.terminals.values()).find((item) => item.type === 'local')
        this.primaryLocalTerminalId = nextLocal?.id || null
      }
      this.terminalActivityStore.clearTerminal(terminalId)
      this.notifyTerminalClosed(terminalId)
      if (
        activeTaskCloseResult &&
        activeTaskCallback &&
        activeTask?.suppressFinishCallback !== true
      ) {
        try {
          activeTaskCallback(activeTaskCloseResult)
        } catch (error) {
          console.warn(
            `[TerminalService] terminal close task callback failed for ${terminalId}:`,
            error
          )
        }
      }
      for (const task of Object.values(closedTasks)) {
        this.compactFinalizedTask(task)
      }
      this.enforceCommandCaptureRetention()
    }
    if (this.terminalPersistenceStore) {
      try {
        this.terminalPersistenceStore.deleteTerminalVisibleHistory(terminalId)
        this.pendingTerminalHistoryPurgeByTerminal.delete(terminalId)
      } catch (error) {
        this.pendingTerminalHistoryPurgeByTerminal.add(terminalId)
        console.warn(
          `[TerminalService] Failed to delete durable visual history for ${terminalId}.`,
          error,
        )
      }
    }
    this.historySuspendedTerminalIds.delete(terminalId)
    this.publishTerminalTabsChanged()
    this.schedulePersistTerminalState()
    this.tryReleaseTerminalLifecycleEpoch(terminalId)
  }

  private notifyTerminalClosed(terminalId: string): void {
    for (const listener of this.terminalClosedListeners) {
      try {
        listener(terminalId)
      } catch (error) {
        console.warn(`[TerminalService] terminal close listener failed for ${terminalId}:`, error)
      }
    }
  }

  interrupt(
    terminalId: string,
    runtimeGuard?: TerminalRuntimeGuard
  ): void {
    if (!runtimeGuard && !this.terminals.has(terminalId)) return
    const effectiveGuard =
      runtimeGuard ?? this.createTerminalRuntimeGuard(terminalId)
    const terminal = this.getTerminalOrThrow(terminalId, effectiveGuard)
    if (
      terminal.runtimeState !== 'ready' ||
      this.backendRuntimeActiveGenerationByTerminal.get(terminalId) !==
        effectiveGuard.expectedRuntimeGeneration
    ) {
      return
    }

    const backend = this.getBackend(terminal.type)
    this.assertTerminalRuntimeGuard(effectiveGuard, 'terminal interrupt')
    let operationWasDispatched = false
    try {
      // Send Ctrl+C only to the active runtime frozen by this lease.
      operationWasDispatched = true
      backend.write(effectiveGuard.expectedPtyId, '\x03')
      this.assertTerminalRuntimeGuard(effectiveGuard, 'terminal interrupt', {
        outcomeUnknown: true,
        operationWasDispatched: true,
      })
    } catch (error) {
      if (operationWasDispatched) {
        try {
          this.assertTerminalRuntimeGuard(
            effectiveGuard,
            'terminal interrupt',
            {
              outcomeUnknown: true,
              operationWasDispatched: true,
            }
          )
        } catch (runtimeError) {
          throw runtimeError
        }
      }
      throw error
    }
  }

  getCwd(
    terminalId: string,
    guard?: TerminalRuntimeGuard,
    options?: TerminalMetadataAccessOptions
  ): string | undefined {
    if (options?.filesystem) {
      const runtime = this.getTerminalFilesystemRuntime(
        terminalId,
        guard,
        'filesystem working-directory read'
      )
      return this.readGuardedFilesystemMetadata(
        runtime,
        'filesystem working-directory read',
        () => runtime.backend.getCwd(runtime.runtimeGuard.expectedPtyId)
      )
    }

    const terminal = guard
      ? this.getTerminalOrThrow(terminalId, guard)
      : this.terminals.get(terminalId)
    if (!terminal) return undefined
    if (guard) this.assertTerminalRuntimeGuard(guard, 'working-directory read')
    const backend = this.getBackend(terminal.type)
    const cwd = backend.getCwd(guard?.expectedPtyId ?? terminal.ptyId)
    if (guard) this.assertTerminalRuntimeGuard(guard, 'working-directory read')
    return cwd
  }

  async getHomeDir(
    terminalId: string,
    guard?: TerminalRuntimeGuard,
    options?: TerminalMetadataAccessOptions
  ): Promise<string | undefined> {
    if (options?.filesystem) {
      const runtime = this.getTerminalFilesystemRuntime(
        terminalId,
        guard,
        'filesystem home-directory read'
      )
      return await this.dispatchGuardedFileOperation({
        guard: runtime.runtimeGuard,
        operation: 'filesystem home-directory read',
        mutation: false,
        dispatch: () =>
          runtime.backend.getHomeDir(runtime.runtimeGuard.expectedPtyId)
      })
    }

    const terminal = guard
      ? this.getTerminalOrThrow(terminalId, guard)
      : this.terminals.get(terminalId)
    if (!terminal) return undefined
    if (guard) this.assertTerminalRuntimeGuard(guard, 'home-directory read')
    const backend = this.getBackend(terminal.type)
    const homeDir = await backend.getHomeDir(
      guard?.expectedPtyId ?? terminal.ptyId
    )
    if (guard) this.assertTerminalRuntimeGuard(guard, 'home-directory read')
    return homeDir
  }

  getRemoteOs(
    terminalId: string,
    guard?: TerminalRuntimeGuard,
    options?: TerminalMetadataAccessOptions
  ): 'unix' | 'windows' | undefined {
    if (options?.filesystem) {
      const runtime = this.getTerminalFilesystemRuntime(
        terminalId,
        guard,
        'filesystem remote OS read'
      )
      const osType = runtime.terminal.remoteOs
        ?? this.readGuardedFilesystemMetadata(
          runtime,
          'filesystem remote OS read',
          () => runtime.backend.getRemoteOs(runtime.runtimeGuard.expectedPtyId)
        )
      if (osType) {
        this.assertTerminalFilesystemRuntimeGuard(
          runtime.runtimeGuard,
          'filesystem remote OS metadata commit'
        )
        runtime.terminal.remoteOs = osType
      }
      return osType
    }

    const terminal = guard
      ? this.getTerminalOrThrow(terminalId, guard)
      : this.terminals.get(terminalId)
    if (!terminal) return undefined
    if (guard) this.assertTerminalRuntimeGuard(guard, 'remote OS read')
    if (terminal.remoteOs) return terminal.remoteOs
    const backend = this.getBackend(terminal.type)
    const osType = backend.getRemoteOs(guard?.expectedPtyId ?? terminal.ptyId)
    if (guard) this.assertTerminalRuntimeGuard(guard, 'remote OS read')
    if (osType) {
      terminal.remoteOs = osType
    }
    return osType
  }

  getTerminalType(
    terminalId: string,
    guard?: TerminalRuntimeGuard
  ): TerminalConfig['type'] {
    const terminal = this.getTerminalOrThrow(terminalId, guard)
    return terminal.type
  }

  private getSshConnectionIdentity(
    terminalId: string,
    options: { includeUsername: boolean }
  ): string | null {
    const config = this.terminalConfigs.get(terminalId)
    if (!config || !isSshConnectionConfig(config)) {
      return null
    }
    const host = String(config.host || '').trim().toLowerCase()
    if (!host) {
      return null
    }
    const port = Number.isFinite(config.port) && config.port > 0 ? Math.floor(config.port) : 22
    if (!options.includeUsername) {
      return `ssh://${host}:${port}`
    }
    const username = String(config.username || '').trim().toLowerCase()
    return `ssh://${username}@${host}:${port}`
  }

  getFileSystemIdentity(
    terminalId: string,
    guard?: TerminalRuntimeGuard,
    options?: TerminalIdentityAccessOptions
  ): string | null {
    const terminal = options?.requireActive
      ? this.getTerminalFilesystemRuntime(
        terminalId,
        guard,
        'filesystem identity read'
      ).terminal
      : this.getTerminalOrThrow(terminalId, guard)
    if (!terminal.capabilities.supportsFilesystem) {
      return null
    }
    if (terminal.type === 'local') {
      return 'local://default'
    }
    return this.getSshConnectionIdentity(terminalId, { includeUsername: true })
  }

  getMonitorIdentity(terminalId: string): string | null {
    const terminal = this.getTerminalOrThrow(terminalId)
    if (!terminal.capabilities.supportsMonitor) {
      return null
    }
    if (terminal.type === 'local') {
      return 'local://default'
    }
    return this.getSshConnectionIdentity(terminalId, { includeUsername: true })
  }

  async resolvePathForFileSystem(
    terminalId: string,
    filePath: string,
    guard?: TerminalRuntimeGuard
  ): Promise<string> {
    const runtime = this.getTerminalFilesystemRuntime(
      terminalId,
      guard,
      'filesystem path resolution'
    )
    return await this.resolvePath(terminalId, filePath, runtime)
  }

  createTerminalRuntimeGuard(
    terminalId: string,
    expectedRuntimeGeneration?: number
  ): TerminalRuntimeGuard {
    const terminal = this.terminals.get(terminalId)
    const runtimeGeneration =
      this.backendRuntimeGenerationByTerminal.get(terminalId)
    if (
      !terminal ||
      !Number.isSafeInteger(runtimeGeneration) ||
      runtimeGeneration! < 1 ||
      (expectedRuntimeGeneration !== undefined &&
        runtimeGeneration !== expectedRuntimeGeneration)
    ) {
      throw new TerminalRuntimeChangedError(
        terminalId,
        false,
        'terminal runtime lease creation'
      )
    }
    return Object.freeze({
      terminalId,
      expectedTerminal: terminal,
      expectedPtyId: terminal.ptyId,
      expectedRuntimeGeneration: runtimeGeneration!
    })
  }

  assertTerminalRuntimeGuard(
    guard: TerminalRuntimeGuard,
    operation = 'terminal operation',
    options?: {
      outcomeUnknown?: boolean
      operationWasDispatched?: boolean
    }
  ): TerminalTab {
    const terminal = this.terminals.get(guard.terminalId)
    if (
      !terminal ||
      terminal !== guard.expectedTerminal ||
      terminal.ptyId !== guard.expectedPtyId ||
      this.backendRuntimeGenerationByTerminal.get(guard.terminalId) !==
        guard.expectedRuntimeGeneration
    ) {
      throw new TerminalRuntimeChangedError(
        guard.terminalId,
        options?.outcomeUnknown === true,
        operation,
        {
          operationWasDispatched:
            options?.operationWasDispatched === true
        }
      )
    }
    return terminal
  }

  private getTerminalOrThrow(
    terminalId: string,
    guard?: TerminalRuntimeGuard
  ): TerminalTab {
    if (guard) {
      if (guard.terminalId !== terminalId) {
        throw new Error(
          `Terminal runtime guard ${JSON.stringify(guard.terminalId)} cannot authorize terminal ${JSON.stringify(terminalId)}.`
        )
      }
      return this.assertTerminalRuntimeGuard(guard)
    }
    const terminal = this.terminals.get(terminalId)
    if (!terminal) {
      throw new Error(`Terminal ${terminalId} not found`)
    }
    return terminal
  }

  private readGuardedFilesystemMetadata<T>(
    runtime: TerminalFilesystemRuntime,
    operation: string,
    read: () => T
  ): T {
    this.assertTerminalFilesystemRuntimeGuard(
      runtime.runtimeGuard,
      operation
    )
    let operationWasDispatched = false
    try {
      operationWasDispatched = true
      const result = read()
      this.assertTerminalFilesystemRuntimeGuard(
        runtime.runtimeGuard,
        operation,
        { operationWasDispatched: true }
      )
      return result
    } catch (error) {
      if (operationWasDispatched) {
        try {
          this.assertTerminalFilesystemRuntimeGuard(
            runtime.runtimeGuard,
            operation,
            { operationWasDispatched: true }
          )
        } catch (runtimeError) {
          throw runtimeError
        }
      }
      throw error
    }
  }

  private async dispatchGuardedFileOperation<T>(params: {
    guard: TerminalRuntimeGuard
    operation: string
    mutation: boolean
    dispatch: () => Promise<T>
  }): Promise<T> {
    this.assertTerminalFilesystemRuntimeGuard(
      params.guard,
      params.operation
    )
    let operationWasDispatched = false
    try {
      operationWasDispatched = true
      const result = await params.dispatch()
      this.assertTerminalFilesystemRuntimeGuard(
        params.guard,
        params.operation,
        {
          mutation: params.mutation,
          operationWasDispatched: true
        }
      )
      return result
    } catch (error) {
      if (operationWasDispatched) {
        try {
          this.assertTerminalFilesystemRuntimeGuard(
            params.guard,
            params.operation,
            {
              mutation: params.mutation,
              operationWasDispatched: true
            }
          )
        } catch (runtimeError) {
          throw runtimeError
        }
      }
      throw error
    }
  }

  async readFile(
    terminalId: string,
    filePath: string,
    guard?: TerminalRuntimeGuard
  ): Promise<Buffer> {
    const runtime = this.getTerminalFilesystemRuntime(
      terminalId,
      guard,
      'file read admission'
    )
    const resolvedPath = await this.resolvePath(terminalId, filePath, runtime)
    return await this.dispatchGuardedFileOperation({
      guard: runtime.runtimeGuard,
      operation: 'file read',
      mutation: false,
      dispatch: () =>
        runtime.backend.readFile(
          runtime.runtimeGuard.expectedPtyId,
          resolvedPath
        )
    })
  }

  async readFileChunk(
    terminalId: string,
    filePath: string,
    offset: number,
    chunkSize: number,
    options?: { totalSizeHint?: number },
    guard?: TerminalRuntimeGuard
  ): Promise<{ chunk: Buffer; bytesRead: number; totalSize: number; nextOffset: number; eof: boolean }> {
    const runtime = this.getTerminalFilesystemRuntime(
      terminalId,
      guard,
      'file chunk read admission'
    )
    const resolvedPath = await this.resolvePath(terminalId, filePath, runtime)
    return await this.dispatchGuardedFileOperation({
      guard: runtime.runtimeGuard,
      operation: 'file chunk read',
      mutation: false,
      dispatch: () =>
        runtime.backend.readFileChunk(
          runtime.runtimeGuard.expectedPtyId,
          resolvedPath,
          offset,
          chunkSize,
          options
        )
    })
  }

  async writeFile(
    terminalId: string,
    filePath: string,
    content: string,
    guard?: TerminalRuntimeGuard
  ): Promise<void> {
    const runtime = this.getTerminalFilesystemRuntime(
      terminalId,
      guard,
      'file write admission'
    )
    const resolvedPath = await this.resolvePath(terminalId, filePath, runtime)
    await this.dispatchGuardedFileOperation({
      guard: runtime.runtimeGuard,
      operation: 'file write',
      mutation: true,
      dispatch: () =>
        runtime.backend.writeFile(
          runtime.runtimeGuard.expectedPtyId,
          resolvedPath,
          content
        )
    })
  }

  async writeFileChunk(
    terminalId: string,
    filePath: string,
    offset: number,
    content: Buffer,
    options?: { truncate?: boolean; close?: boolean },
    guard?: TerminalRuntimeGuard
  ): Promise<{ writtenBytes: number; nextOffset: number }> {
    const runtime = this.getTerminalFilesystemRuntime(
      terminalId,
      guard,
      'file chunk write admission'
    )
    const resolvedPath = await this.resolvePath(terminalId, filePath, runtime)
    return await this.dispatchGuardedFileOperation({
      guard: runtime.runtimeGuard,
      operation: 'file chunk write',
      mutation: true,
      dispatch: () =>
        runtime.backend.writeFileChunk(
          runtime.runtimeGuard.expectedPtyId,
          resolvedPath,
          offset,
          content,
          options
        )
    })
  }

  async downloadFileToLocalPath(
    terminalId: string,
    sourcePath: string,
    targetLocalPath: string,
    options?: {
      onProgress?: (progress: { bytesTransferred: number; totalBytes: number; eof: boolean }) => void
      signal?: AbortSignal
    },
    guard?: TerminalRuntimeGuard
  ): Promise<{ totalBytes: number } | null> {
    const runtime = this.getTerminalFilesystemRuntime(
      terminalId,
      guard,
      'file download admission'
    )
    const resolvedPath = await this.resolvePath(terminalId, sourcePath, runtime)
    if (typeof runtime.backend.downloadFileToLocalPath !== 'function') {
      return null
    }
    return await this.dispatchGuardedFileOperation({
      guard: runtime.runtimeGuard,
      operation: 'file download',
      mutation: true,
      dispatch: () =>
        runtime.backend.downloadFileToLocalPath!(
          runtime.runtimeGuard.expectedPtyId,
          resolvedPath,
          targetLocalPath,
          options
        )
    })
  }

  async uploadFileFromLocalPath(
    terminalId: string,
    sourceLocalPath: string,
    targetPath: string,
    options?: {
      onProgress?: (progress: { bytesTransferred: number; totalBytes: number; eof: boolean }) => void
      signal?: AbortSignal
    },
    guard?: TerminalRuntimeGuard
  ): Promise<{ totalBytes: number } | null> {
    const runtime = this.getTerminalFilesystemRuntime(
      terminalId,
      guard,
      'file upload admission'
    )
    const resolvedTargetPath = await this.resolvePath(
      terminalId,
      targetPath,
      runtime
    )
    if (typeof runtime.backend.uploadFileFromLocalPath !== 'function') {
      return null
    }
    return await this.dispatchGuardedFileOperation({
      guard: runtime.runtimeGuard,
      operation: 'file upload',
      mutation: true,
      dispatch: () =>
        runtime.backend.uploadFileFromLocalPath!(
          runtime.runtimeGuard.expectedPtyId,
          sourceLocalPath,
          resolvedTargetPath,
          options
        )
    })
  }

  async statFile(
    terminalId: string,
    filePath: string,
    guard?: TerminalRuntimeGuard
  ): Promise<FileStatInfo> {
    const runtime = this.getTerminalFilesystemRuntime(
      terminalId,
      guard,
      'file metadata admission'
    )
    const resolvedPath = await this.resolvePath(terminalId, filePath, runtime)
    return await this.dispatchGuardedFileOperation({
      guard: runtime.runtimeGuard,
      operation: 'file metadata read',
      mutation: false,
      dispatch: () =>
        runtime.backend.statFile(
          runtime.runtimeGuard.expectedPtyId,
          resolvedPath
        )
    })
  }

  async listDirectory(
    terminalId: string,
    dirPath?: string,
    guard?: TerminalRuntimeGuard
  ): Promise<{ path: string; entries: FileSystemEntry[] }> {
    const runtime = this.getTerminalFilesystemRuntime(
      terminalId,
      guard,
      'directory listing admission'
    )
    const hasExplicitPath = typeof dirPath === 'string' && dirPath.trim().length > 0
    if (!hasExplicitPath) {
      await this.refreshTerminalSessionState(terminalId, runtime)
    }
    const requestedPath = hasExplicitPath
      ? dirPath!.trim()
      : this.getCwd(terminalId, runtime.runtimeGuard, { filesystem: true }) ||
        (await this.getHomeDir(
          terminalId,
          runtime.runtimeGuard,
          { filesystem: true }
        )) ||
        '.'
    const resolvedPath = await this.resolvePath(
      terminalId,
      requestedPath,
      runtime
    )
    try {
      const entries = await this.dispatchGuardedFileOperation({
        guard: runtime.runtimeGuard,
        operation: 'directory listing',
        mutation: false,
        dispatch: () =>
          runtime.backend.listDirectory(
            runtime.runtimeGuard.expectedPtyId,
            resolvedPath
          )
      })
      return { path: resolvedPath, entries }
    } catch (error) {
      if (
        error instanceof TerminalRuntimeChangedError ||
        hasExplicitPath ||
        !this.isPathMissingError(error)
      ) {
        throw error
      }

      const fallbackPaths = await this.getDirectoryFallbackPaths(
        terminalId,
        runtime.terminal.remoteOs,
        runtime
      )
      for (const fallbackPath of fallbackPaths) {
        if (!fallbackPath || fallbackPath === resolvedPath) continue
        try {
          const entries = await this.dispatchGuardedFileOperation({
            guard: runtime.runtimeGuard,
            operation: 'fallback directory listing',
            mutation: false,
            dispatch: () =>
              runtime.backend.listDirectory(
                runtime.runtimeGuard.expectedPtyId,
                fallbackPath
              )
          })
          return { path: fallbackPath, entries }
        } catch (fallbackError) {
          if (
            fallbackError instanceof TerminalRuntimeChangedError ||
            !this.isPathMissingError(fallbackError)
          ) {
            throw fallbackError
          }
        }
      }
      throw error
    }
  }

  async createDirectory(
    terminalId: string,
    dirPath: string,
    guard?: TerminalRuntimeGuard
  ): Promise<void> {
    const runtime = this.getTerminalFilesystemRuntime(
      terminalId,
      guard,
      'directory creation admission'
    )
    const resolvedPath = await this.resolvePath(terminalId, dirPath, runtime)
    await this.dispatchGuardedFileOperation({
      guard: runtime.runtimeGuard,
      operation: 'directory creation',
      mutation: true,
      dispatch: () =>
        runtime.backend.createDirectory(
          runtime.runtimeGuard.expectedPtyId,
          resolvedPath
        )
    })
  }

  async createFile(
    terminalId: string,
    filePath: string,
    guard?: TerminalRuntimeGuard
  ): Promise<void> {
    const runtime = this.getTerminalFilesystemRuntime(
      terminalId,
      guard,
      'file creation admission'
    )
    const resolvedPath = await this.resolvePath(terminalId, filePath, runtime)
    await this.dispatchGuardedFileOperation({
      guard: runtime.runtimeGuard,
      operation: 'file creation',
      mutation: true,
      dispatch: () =>
        runtime.backend.createFile(
          runtime.runtimeGuard.expectedPtyId,
          resolvedPath
        )
    })
  }

  async deletePath(
    terminalId: string,
    targetPath: string,
    options?: { recursive?: boolean },
    guard?: TerminalRuntimeGuard
  ): Promise<void> {
    const runtime = this.getTerminalFilesystemRuntime(
      terminalId,
      guard,
      'path deletion admission'
    )
    const resolvedPath = await this.resolvePath(terminalId, targetPath, runtime)
    await this.dispatchGuardedFileOperation({
      guard: runtime.runtimeGuard,
      operation: 'path deletion',
      mutation: true,
      dispatch: () =>
        runtime.backend.deletePath(
          runtime.runtimeGuard.expectedPtyId,
          resolvedPath,
          options
        )
    })
  }

  async renamePath(
    terminalId: string,
    sourcePath: string,
    targetPath: string,
    guard?: TerminalRuntimeGuard
  ): Promise<void> {
    const runtime = this.getTerminalFilesystemRuntime(
      terminalId,
      guard,
      'path rename admission'
    )
    const resolvedSource = await this.resolvePath(
      terminalId,
      sourcePath,
      runtime
    )
    const resolvedTarget = await this.resolvePath(
      terminalId,
      targetPath,
      runtime
    )
    await this.dispatchGuardedFileOperation({
      guard: runtime.runtimeGuard,
      operation: 'path rename',
      mutation: true,
      dispatch: () =>
        runtime.backend.renamePath(
          runtime.runtimeGuard.expectedPtyId,
          resolvedSource,
          resolvedTarget
        )
    })
  }

  async writeFileBytes(
    terminalId: string,
    filePath: string,
    content: Buffer,
    guard?: TerminalRuntimeGuard
  ): Promise<void> {
    const runtime = this.getTerminalFilesystemRuntime(
      terminalId,
      guard,
      'binary file write admission'
    )
    const resolvedPath = await this.resolvePath(terminalId, filePath, runtime)
    await this.dispatchGuardedFileOperation({
      guard: runtime.runtimeGuard,
      operation: 'binary file write',
      mutation: true,
      dispatch: () =>
        runtime.backend.writeFileBytes(
          runtime.runtimeGuard.expectedPtyId,
          resolvedPath,
          content
        )
    })
  }

  /**
   * Internal path resolution that handles:
   * 1. ~ expansion (home directory)
   * 2. Relative paths (resolves from current CWD)
   * 3. Platform specific separators (uses remoteOs if available)
   */
  private async resolvePath(
    terminalId: string,
    filePath: string,
    runtime: TerminalFilesystemRuntime
  ): Promise<string> {
    this.assertTerminalFilesystemRuntimeGuard(
      runtime.runtimeGuard,
      'filesystem path resolution'
    )

    let remoteOs = this.getRemoteOs(
      terminalId,
      runtime.runtimeGuard,
      { filesystem: true }
    )
    let pathUtil = remoteOs === 'windows' ? path.win32 : path.posix
    let targetPath = filePath
    const needsRuntimePathState =
      targetPath.startsWith('~') || !pathUtil.isAbsolute(targetPath)
    if (needsRuntimePathState) {
      await this.refreshTerminalSessionState(terminalId, runtime)
      remoteOs = this.getRemoteOs(
        terminalId,
        runtime.runtimeGuard,
        { filesystem: true }
      )
      pathUtil = remoteOs === 'windows' ? path.win32 : path.posix
    }

    // 1. Expand ~
    if (targetPath.startsWith('~')) {
      const homeDir = await this.getHomeDir(
        terminalId,
        runtime.runtimeGuard,
        { filesystem: true }
      )
      if (homeDir) {
        if (targetPath === '~') {
          targetPath = homeDir
        } else if (targetPath.startsWith('~/') || targetPath.startsWith('~\\')) {
          targetPath = pathUtil.join(homeDir, targetPath.slice(2))
        }
      }
    }

    // 2. Resolve relative paths
    if (!pathUtil.isAbsolute(targetPath)) {
      const cwd = this.getCwd(
        terminalId,
        runtime.runtimeGuard,
        { filesystem: true }
      )
      if (cwd) {
        targetPath = pathUtil.resolve(cwd, targetPath)
      }
    }

    this.assertTerminalFilesystemRuntimeGuard(
      runtime.runtimeGuard,
      'filesystem path resolution'
    )
    return targetPath
  }

  private async refreshTerminalSessionState(
    terminalId: string,
    runtime: TerminalFilesystemRuntime
  ): Promise<void> {
    this.assertTerminalFilesystemRuntimeGuard(
      runtime.runtimeGuard,
      'terminal session-state refresh'
    )
    if (typeof runtime.backend.refreshSessionState === 'function') {
      try {
        await this.dispatchGuardedFileOperation({
          guard: runtime.runtimeGuard,
          operation: 'terminal session-state refresh',
          mutation: false,
          dispatch: () =>
            runtime.backend.refreshSessionState!(
              runtime.runtimeGuard.expectedPtyId
            )
        })
      } catch (error) {
        if (error instanceof TerminalRuntimeChangedError) throw error
        // Best-effort: file operations should degrade to cached cwd/home state.
      }
    }
    this.assertTerminalFilesystemRuntimeGuard(
      runtime.runtimeGuard,
      'runtime metadata refresh'
    )
    this.hydrateTerminalRuntimeMetadata(
      terminalId,
      runtime.runtimeGuard,
      { filesystem: true }
    )
  }

  private async getDirectoryFallbackPaths(
    terminalId: string,
    remoteOs: 'unix' | 'windows' | undefined,
    runtime: TerminalFilesystemRuntime
  ): Promise<string[]> {
    const candidates: string[] = []
    const homeDir = await this.getHomeDir(
      terminalId,
      runtime.runtimeGuard,
      { filesystem: true }
    )
    if (homeDir) {
      candidates.push(homeDir)
      if (remoteOs === 'windows') {
        const rootFromHome = path.win32.parse(homeDir).root
        if (rootFromHome) {
          candidates.push(rootFromHome)
        }
      }
    }

    if (remoteOs === 'windows') {
      candidates.push('C:\\')
    } else {
      candidates.push('/')
    }

    const seen = new Set<string>()
    const resolvedCandidates: string[] = []
    for (const candidate of candidates) {
      const resolved = await this.resolvePath(terminalId, candidate, runtime)
      if (!resolved || seen.has(resolved)) continue
      seen.add(resolved)
      resolvedCandidates.push(resolved)
    }
    return resolvedCandidates
  }

  private isPathMissingError(error: unknown): boolean {
    const maybeError = error as { code?: string | number; message?: string } | null
    const code = maybeError?.code
    if (code === 'ENOENT' || code === '2' || code === 2) {
      return true
    }
    const message = maybeError?.message || (error instanceof Error ? error.message : String(error))
    return /no such file|not found|cannot find/i.test(message)
  }

  getBufferDelta(terminalId: string, fromOffset: number): string {
    const buffer = this.buffers.get(terminalId)
    if (!buffer) return ''

    const normalizedFromOffset =
      Number.isFinite(fromOffset) && fromOffset > 0 ? Math.floor(fromOffset) : 0
    const bufferStartOffset = Math.max(0, buffer.offset - buffer.content.length)
    const startIdx = Math.max(0, normalizedFromOffset - bufferStartOffset)
    return buffer.content.slice(startIdx)
  }

  getCurrentOffset(terminalId: string): number {
    const buffer = this.buffers.get(terminalId)
    return buffer?.offset || 0
  }

  getTerminalSessionBoundaries(terminalId: string): TerminalSessionBoundary[] {
    return this.terminalPersistenceStore?.listSessionBoundaries(terminalId) || []
  }

  attachOutputConsumer(
    terminalId: string,
    consumerId: string
  ): {
    runtimeGeneration?: number
    data: string
    offset: number
    remoteOs?: 'unix' | 'windows'
    windowsRelease?: string
    sessionBoundaries?: TerminalSessionBoundary[]
  } {
    if (!terminalId || !consumerId) {
      return { data: '', offset: 0 }
    }
    let consumers = this.outputConsumersByTerminal.get(terminalId)
    if (!consumers) {
      consumers = new Set<string>()
      this.outputConsumersByTerminal.set(terminalId, consumers)
    }
    consumers.add(consumerId)
    const controller = this.outputFlowControllerByTerminal.get(terminalId)
    controller?.attachRendererConsumer(consumerId)
    // Registration and snapshot capture are one synchronous main-process
    // operation. Output emitted after this point is retained as live consumer
    // credit, so the renderer can merge it with this exact buffer baseline.
    const buffer = this.buffers.get(terminalId)
    return {
      runtimeGeneration:
        controller?.runtimeGeneration ??
        this.backendRuntimeGenerationByTerminal.get(terminalId),
      data: buffer?.content || '',
      offset: buffer?.offset || 0,
      ...this.getRenderMetadata(terminalId),
      sessionBoundaries: this.getTerminalSessionBoundaries(terminalId),
    }
  }

  detachOutputConsumer(terminalId: string, consumerId: string): void {
    const consumers = this.outputConsumersByTerminal.get(terminalId)
    consumers?.delete(consumerId)
    if (consumers?.size === 0) {
      this.outputConsumersByTerminal.delete(terminalId)
    }
    this.outputFlowControllerByTerminal
      .get(terminalId)
      ?.detachRendererConsumer(consumerId)
  }

  acknowledgeOutput(
    terminalId: string,
    consumerId: string,
    runtimeGeneration: number,
    outputSequence: number
  ): void {
    const controller = this.outputFlowControllerByTerminal.get(terminalId)
    if (!controller || controller.runtimeGeneration !== runtimeGeneration) {
      return
    }
    controller.acknowledgeRenderer(consumerId, outputSequence)
  }

  reportOutputConsumerFailure(
    terminalId: string,
    consumerId: string,
    runtimeGeneration: number,
    errorMessage: string
  ): void {
    const controller = this.outputFlowControllerByTerminal.get(terminalId)
    const terminal = this.terminals.get(terminalId)
    if (
      !controller ||
      !terminal ||
      controller.runtimeGeneration !== runtimeGeneration
    ) {
      return
    }
    controller.detachRendererConsumer(consumerId)
    const normalizedMessage = String(errorMessage || 'visible xterm write failed')
      .replace(/[\r\n]+/g, ' ')
      .slice(0, 500)
    this.handleTerminalOutputFailure(
      terminalId,
      terminal.type,
      terminal.ptyId,
      runtimeGeneration,
      new Error(normalizedMessage || 'visible xterm write failed')
    )
  }

  getRenderMetadata(terminalId: string): TerminalRenderMetadata {
    const terminal = this.terminals.get(terminalId)
    const remoteOs =
      terminal?.remoteOs ?? this.inferRemoteOsFromSystemInfo(terminal?.systemInfo)
    return {
      remoteOs,
      windowsRelease:
        remoteOs === 'windows' ? terminal?.systemInfo?.release : undefined
    }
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
      ? this.getTerminalOrThrow(terminalId, runtimeGuard)
      : this.terminals.get(terminalId)
    const headless = this.headlessPtys.get(terminalId)
    
    // If lines is not provided, use the synchronized rows from frontend, fallback to 24
    const finalLines = lines ?? (tab?.rows || 24)

    if (!headless) {
      // Fallback to raw buffer if headless is not available
      const buffer = this.buffers.get(terminalId)
      if (!buffer) return ''
      const allLines = buffer.content.split('\n')
      const start = Math.max(0, allLines.length - finalLines)
      const output = allLines.slice(start).join('\n')
      if (runtimeGuard) {
        this.assertTerminalRuntimeGuard(runtimeGuard, 'terminal output read')
      }
      return output
    }
    
    // Use xterm headless buffer for clean, rendered text
    const buffer = headless.buffer.active
    const totalLines = buffer.length
    const startRow = Math.max(0, totalLines - finalLines)
    
    const result: string[] = []
    for (let i = startRow; i < totalLines; i++) {
      const line = buffer.getLine(i)
      if (line) {
        result.push(line.translateToString(true))
      }
    }
    
    const output = result.join('\n')
    if (runtimeGuard) {
      this.assertTerminalRuntimeGuard(runtimeGuard, 'terminal output read')
    }
    return output
  }

  getTerminalById(terminalId: string): TerminalTab | undefined {
    return this.terminals.get(terminalId)
  }

  getTerminalRuntimeGeneration(terminalId: string): number | undefined {
    return this.backendRuntimeGenerationByTerminal.get(terminalId)
  }

  isTerminalReconnectable(terminalId: string): boolean {
    const terminal = this.terminals.get(terminalId)
    const config = this.terminalConfigs.get(terminalId)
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
      ? this.getTerminalOrThrow(terminalId, runtimeGuard)
      : this.terminals.get(terminalId)
    if (!terminal) return null

    const runtimeState: TerminalRuntimeSnapshot['runtimeState'] =
      terminal.runtimeState ?? (terminal.isInitializing ? 'initializing' : 'unknown')
    const isReady = runtimeState === 'ready'
    const trackedShellInputState = this.shellInputStateByTerminal.get(terminalId)
    const shellInputState = trackedShellInputState || 'unknown'
    const shellProtocolObserved = this.lastShellSequenceByTerminal.has(terminalId)
    const backend = this.backends.get(terminal.type)
    const commandProtocolAvailable =
      backend?.getCommandProtocolAvailability?.(terminal.ptyId)
    const shellAcceptsCommand = this.shellAcceptsAgentCommand({
      terminal,
      commandProtocolAvailable,
      shellProtocolObserved,
      trackedShellInputState,
    })
    const hasActiveOrStartingCommand =
      this.activeTaskByTerminal.has(terminalId) ||
      this.commandStartReservationByTerminal.has(terminalId) ||
      (this.pendingInputReservationsByTerminal.get(terminalId)?.size || 0) > 0

    return {
      id: terminal.id,
      title: terminal.title,
      type: terminal.type,
      runtimeState,
      isInitializing: terminal.isInitializing === true,
      lastExitCode: terminal.lastExitCode,
      reconnectable: this.isTerminalReconnectable(terminalId),
      canRunCommand: isReady && shellAcceptsCommand && !hasActiveOrStartingCommand,
      canWrite: this.canWriteToTerminal(terminal),
      canUseFilesystem: this.canUseFilesystemForTerminal(terminal),
      shellInputState,
      commandProtocolAvailable,
    }
  }

  private shellAcceptsAgentCommand(params: {
    terminal: TerminalTab
    commandProtocolAvailable: boolean | undefined
    shellProtocolObserved: boolean
    trackedShellInputState: TerminalShellInputState | undefined
  }): boolean {
    if (
      params.commandProtocolAvailable === false ||
      this.bracketedPasteByTerminal.get(params.terminal.id)?.active
    ) {
      return false
    }
    if (params.trackedShellInputState !== undefined) {
      return params.trackedShellInputState === 'idle'
    }
    if (params.commandProtocolAvailable === true) {
      // A backend claiming a reliable protocol must prove its first prompt.
      // Unix and the Windows fallback do so in-band; Windows sidecars set
      // the tracked state to idle only after their marker file is verified.
      return false
    }
    // Keep legacy or unknown runtimes compatible before any shell boundary
    // is observed if no input state has been set. A submission sets a tracked
    // state; an unsubmitted draft does not.
    return !params.shellProtocolObserved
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

    const backend = this.getBackend(tab.type)
    if (!backend) return null

    if (typeof backend.execOnSession === 'function') {
      return await backend.execOnSession(tab.ptyId, command, timeoutMs, options)
    }

    return null
  }

  async tryPeerFileTransfer(
    sourceTerminalId: string,
    sourcePath: string,
    targetTerminalId: string,
    targetPath: string,
    options: PeerFileTransferOptions,
    sourceGuard?: TerminalRuntimeGuard,
    targetGuard?: TerminalRuntimeGuard
  ): Promise<PeerFileTransferResult> {
    if (sourceTerminalId === targetTerminalId) {
      return { status: 'fallback', reason: 'unavailable' }
    }
    const sourceRuntime = this.getTerminalFilesystemRuntime(
      sourceTerminalId,
      sourceGuard,
      'source peer file transfer admission'
    )
    const targetRuntime = this.getTerminalFilesystemRuntime(
      targetTerminalId,
      targetGuard,
      'target peer file transfer admission'
    )
    if (
      sourceRuntime.terminal.type !== 'ssh' ||
      targetRuntime.terminal.type !== 'ssh'
    ) {
      return { status: 'fallback', reason: 'unavailable' }
    }
    if (
      this.getRemoteOs(
        sourceTerminalId,
        sourceRuntime.runtimeGuard,
        { filesystem: true }
      ) !== 'unix' ||
      this.getRemoteOs(
        targetTerminalId,
        targetRuntime.runtimeGuard,
        { filesystem: true }
      ) !== 'unix'
    ) {
      return { status: 'fallback', reason: 'unsupported-os' }
    }

    const backend = sourceRuntime.backend
    if (
      backend !== targetRuntime.backend ||
      typeof backend.tryPeerFileTransfer !== 'function'
    ) {
      return { status: 'fallback', reason: 'unavailable' }
    }

    this.assertTerminalFilesystemRuntimeGuard(
      sourceRuntime.runtimeGuard,
      'source peer file transfer'
    )
    this.assertTerminalFilesystemRuntimeGuard(
      targetRuntime.runtimeGuard,
      'target peer file transfer'
    )
    let operationWasDispatched = false
    try {
      operationWasDispatched = true
      const result = await backend.tryPeerFileTransfer(
        sourceRuntime.runtimeGuard.expectedPtyId,
        sourcePath,
        targetRuntime.runtimeGuard.expectedPtyId,
        targetPath,
        options
      )
      this.assertTerminalFilesystemRuntimeGuard(
        sourceRuntime.runtimeGuard,
        'source peer file transfer',
        { mutation: true, operationWasDispatched: true }
      )
      this.assertTerminalFilesystemRuntimeGuard(
        targetRuntime.runtimeGuard,
        'target peer file transfer',
        { mutation: true, operationWasDispatched: true }
      )
      return result
    } catch (error) {
      if (operationWasDispatched) {
        try {
          this.assertTerminalFilesystemRuntimeGuard(
            sourceRuntime.runtimeGuard,
            'source peer file transfer',
            { mutation: true, operationWasDispatched: true }
          )
          this.assertTerminalFilesystemRuntimeGuard(
            targetRuntime.runtimeGuard,
            'target peer file transfer',
            { mutation: true, operationWasDispatched: true }
          )
        } catch (runtimeError) {
          throw runtimeError
        }
      }
      throw error
    }
  }

  getDisplayTerminals(): TerminalTab[] {
    return Array.from(this.terminals.values())
  }

  /** Transient connection status (in-memory runtime metadata only). */
  getTerminalConnectionStatus(
    terminalId: string,
  ): TerminalTab['connectionStatus'] {
    return this.terminals.get(terminalId)?.connectionStatus
  }

  getAllTerminals(): TerminalTab[] {
    return Array.from(this.terminals.values()).filter((t) => !t.isInitializing && t.runtimeState === 'ready')
  }

  getTransferMachineIdentity(
    terminalId: string,
    guard?: TerminalRuntimeGuard,
    options?: TerminalIdentityAccessOptions
  ): string | null {
    const terminal = options?.requireActive
      ? this.getTerminalFilesystemRuntime(
        terminalId,
        guard,
        'transfer machine identity read'
      ).terminal
      : guard
        ? this.getTerminalOrThrow(terminalId, guard)
        : this.terminals.get(terminalId)
    const config = this.terminalConfigs.get(terminalId)
    if (!terminal || !config) {
      return null
    }
    if (!terminal.capabilities?.supportsFilesystem) {
      return null
    }
    if (isLocalConnectionConfig(config)) {
      return 'local://default'
    }
    if (isSshConnectionConfig(config)) {
      const host = config.host.trim().toLowerCase()
      if (this.isLoopbackHost(host)) {
        return 'local://default'
      }
      return `ssh://${host}:${config.port || 22}`
    }
    return `${config.type}:${terminalId}`
  }

  private isLoopbackHost(host: string): boolean {
    const normalized = host.replace(/^\[|\]$/g, '')
    return (
      normalized === 'localhost' ||
      normalized === '127.0.0.1' ||
      normalized === '::1'
    )
  }

  private persistVisibleStream(
    terminalId: string,
    startOffset: number,
    data: string,
    runtimeGeneration?: number,
  ): void {
    if (
      !this.terminalHistoryEnabled || !this.terminalPersistenceStore ||
      this.historySuspendedTerminalIds.has(terminalId)
    ) return
    this.terminalPersistenceStore.appendVisibleStream(
      terminalId,
      startOffset,
      data,
      runtimeGeneration,
    )
    this.scheduleHistoryFlush()
  }

  private persistActivitySnapshot(activity: TerminalActivitySnapshot): void {
    if (
      !this.terminalHistoryEnabled || !this.terminalPersistenceStore ||
      this.historySuspendedTerminalIds.has(activity.terminalId)
    ) return
    this.terminalPersistenceStore.saveActivity(activity)
    this.scheduleHistoryFlush()
  }

  private buildTaskFromPersistedCommand(
    record: PersistedAgentCommandRecord,
  ): CommandTask {
    return {
      id: record.commandId,
      command: record.command,
      type: 'nowait',
      status: record.status,
      startOffset: record.startOffset,
      ...(record.endOffset !== undefined
        ? { endOffset: record.endOffset }
        : {}),
      ...(record.activityEndOffset !== undefined
        ? { activityEndOffset: record.activityEndOffset }
        : {}),
      ...(record.exitCode !== undefined ? { exitCode: record.exitCode } : {}),
      output: record.output,
      capture: { ...record.capture },
      runtimeBoundary: record.runtimeBoundary,
      outcomeUnknown: record.outcomeUnknown,
      ...(record.terminalStatus
        ? { terminalStatus: record.terminalStatus }
        : {}),
      startTime: record.startedAt,
      ...(record.endedAt !== undefined ? { endTime: record.endedAt } : {}),
    }
  }

  private buildCommandOutputSnapshot(
    task: CommandTask,
    persisted?: PersistedAgentCommandRecord,
  ): CommandOutputSnapshot {
    const capture = this.captureByTaskId.get(task.id)
    const output =
      capture?.getText() ??
      task.output ??
      (persisted && persisted.commandId === task.id ? persisted.output : '')
    const captureMetadata =
      capture?.getMetadata() ??
      task.capture ??
      (persisted && persisted.commandId === task.id
        ? persisted.capture
        : {
            state: 'unknown' as const,
            reason: 'tracking_unavailable' as const,
            observedUtf8Bytes: Buffer.byteLength(output, 'utf8'),
            retainedUtf8Bytes: Buffer.byteLength(output, 'utf8'),
            availableLineCount: output
              ? output.split('\n').length - (output.endsWith('\n') ? 1 : 0)
              : 0,
            revision: 0,
            terminalControlsObserved: false,
          })
    const executionState: CommandOutputSnapshot['executionState'] =
      task.runtimeBoundary || task.outcomeUnknown
        ? 'outcome_unknown'
        : task.status === 'finished'
          ? 'finished'
          : task.status === 'aborted'
            ? 'aborted'
            : 'running'
    return {
      taskId: task.id,
      command: task.command,
      status: task.status,
      executionState,
      ...(task.exitCode !== undefined ? { exitCode: task.exitCode } : {}),
      runtimeBoundary: task.runtimeBoundary === true,
      output,
      capture: { ...captureMetadata },
    }
  }

  private persistAgentCommandRecord(
    terminalId: string,
    task: CommandTask,
  ): void {
    if (!this.terminalHistoryEnabled || !this.terminalPersistenceStore) return
    const snapshot = this.buildCommandOutputSnapshot(task)
    const executionState = snapshot.executionState
    this.terminalPersistenceStore.saveAgentCommand({
      commandId: task.id,
      terminalId,
      command: task.command,
      status: task.status,
      executionState,
      ...(task.exitCode !== undefined ? { exitCode: task.exitCode } : {}),
      runtimeBoundary: task.runtimeBoundary === true,
      outcomeUnknown: task.outcomeUnknown === true,
      ...(task.terminalStatus
        ? { terminalStatus: task.terminalStatus }
        : {}),
      startOffset: task.startOffset,
      ...(task.endOffset !== undefined ? { endOffset: task.endOffset } : {}),
      ...(task.activityEndOffset !== undefined
        ? { activityEndOffset: task.activityEndOffset }
        : {}),
      startedAt: task.startTime,
      ...(task.endTime !== undefined ? { endedAt: task.endTime } : {}),
      capture: { ...snapshot.capture },
      output: snapshot.output,
    })
    this.scheduleHistoryFlush()
  }

  private findTaskTerminalId(taskId: string): string | undefined {
    for (const [terminalId, tasks] of this.tasksByTerminal) {
      if (tasks[taskId]) return terminalId
    }
    for (const [terminalId, tasks] of this.detachedTasksByTerminal) {
      if (tasks[taskId]) return terminalId
    }
    return undefined
  }

  getCommandTask(terminalId: string, commandId: string): CommandTask | undefined {
    const task =
      this.tasksByTerminal.get(terminalId)?.[commandId] ||
      this.detachedTasksByTerminal.get(terminalId)?.[commandId]
    const persisted =
      task || !this.terminalHistoryEnabled
        ? undefined
        : this.terminalPersistenceStore?.getAgentCommand(
            terminalId,
            commandId,
          )
    if (!task && !persisted) return undefined
    const resolvedTask = task || this.buildTaskFromPersistedCommand(persisted!)
    const snapshot = this.getCommandOutputSnapshot(terminalId, commandId)
    return snapshot
      ? { ...resolvedTask, output: snapshot.output, capture: snapshot.capture }
      : { ...resolvedTask }
  }

  getCommandRecordLocation(
    terminalId: string,
    commandId: string
  ): 'active' | 'detached' | 'persisted' | undefined {
    if (this.tasksByTerminal.get(terminalId)?.[commandId]) {
      return 'active'
    }
    if (this.detachedTasksByTerminal.get(terminalId)?.[commandId]) {
      return 'detached'
    }
    if (
      this.terminalHistoryEnabled &&
      this.terminalPersistenceStore?.getAgentCommand(terminalId, commandId)
    ) {
      return 'persisted'
    }
    return undefined
  }

  getCommandOutputSnapshot(
    terminalId: string,
    commandId: string
  ): CommandOutputSnapshot | undefined {
    const task =
      this.tasksByTerminal.get(terminalId)?.[commandId] ||
      this.detachedTasksByTerminal.get(terminalId)?.[commandId]
    const persisted = this.terminalHistoryEnabled
      ? this.terminalPersistenceStore?.getAgentCommand(
          terminalId,
          commandId,
        )
      : undefined
    if (!task && !persisted) return undefined
    const resolvedTask = task || this.buildTaskFromPersistedCommand(persisted!)
    return this.buildCommandOutputSnapshot(resolvedTask, persisted)
  }

  getCommandTasks(terminalId: string): CommandTask[] {
    const byId = new Map<string, CommandTask>()
    for (const task of Object.values(this.tasksByTerminal.get(terminalId) || {})) {
      byId.set(task.id, task)
    }
    for (const task of Object.values(
      this.detachedTasksByTerminal.get(terminalId) || {},
    )) {
      byId.set(task.id, task)
    }
    for (const record of (this.terminalHistoryEnabled
      ? this.terminalPersistenceStore?.listAgentCommands(terminalId)
      : []) || []) {
      if (!byId.has(record.commandId)) {
        byId.set(record.commandId, this.buildTaskFromPersistedCommand(record))
      }
    }
    return Array.from(byId.values()).sort(
      (a, b) => b.startTime - a.startTime
    )
  }

  getTerminalActivities(terminalId: string): TerminalActivitySnapshot[] {
    const activities = this.terminalActivityStore.list(terminalId)
    return activities.length > 0 ||
      !this.terminalHistoryEnabled ||
      !this.terminalPersistenceStore
      ? activities
      : this.terminalPersistenceStore.readActivities(terminalId)
  }

  private startAgentCommandActivity(
    terminalId: string,
    task: CommandTask
  ): void {
    const context = task.activityContext
    this.terminalActivityStore.start({
      id: task.id,
      terminalId,
      actor: context?.actor ?? 'agent',
      origin: 'agent-exec-command',
      command: task.command,
      startedAt: task.startTime,
      startOffset: task.startOffset,
      runtimeGeneration:
        this.backendRuntimeGenerationByTerminal.get(terminalId),
      ...(context?.intent ? { intent: context.intent } : {}),
      ...(context?.sessionId ? { sessionId: context.sessionId } : {}),
      ...(context?.messageId ? { messageId: context.messageId } : {})
    })
  }

  private finishAgentCommandActivity(
    terminalId: string,
    task: CommandTask
  ): void {
    const status: Exclude<TerminalActivityStatus, 'running'> =
      task.runtimeBoundary || task.outcomeUnknown
        ? 'outcome-unknown'
        : task.status === 'aborted'
          ? 'aborted'
          : task.exitCode === 0
            ? 'succeeded'
            : 'failed'
    this.terminalActivityStore.finish({
      terminalId,
      activityId: task.id,
      status,
      endedAt: task.endTime ?? Date.now(),
      endOffset:
        task.activityEndOffset ?? this.getCurrentOffset(terminalId),
      ...(task.exitCode !== undefined ? { exitCode: task.exitCode } : {})
    })
  }

  private startManualCommandActivity(
    terminalId: string,
    boundary: { sequence?: number },
    startedAt = Date.now(),
    startOffset?: number
  ): void {
    if (this.activeManualActivityByTerminal.has(terminalId)) return
    const pendingStart = this.pendingManualActivityStartByTerminal.get(terminalId)
    if (!pendingStart) return
    this.pendingManualActivityStartByTerminal.delete(terminalId)
    const activityId = uuidv4()
    this.activeManualActivityByTerminal.set(terminalId, activityId)
    this.terminalActivityStore.start({
      id: activityId,
      terminalId,
      actor: 'user',
      origin: 'interactive-shell',
      startedAt: pendingStart?.startedAt ?? startedAt,
      startOffset:
        pendingStart?.offset ?? startOffset ?? this.getCurrentOffset(terminalId),
      runtimeGeneration:
        this.backendRuntimeGenerationByTerminal.get(terminalId),
      ...(boundary.sequence !== undefined
        ? { shellSequence: boundary.sequence }
        : {})
    })
  }

  private finishManualCommandActivity(
    terminalId: string,
    exitCode: number | undefined,
    options?: { outcomeUnknown?: boolean; endOffset?: number }
  ): void {
    const activityId = this.activeManualActivityByTerminal.get(terminalId)
    if (!activityId) return
    this.activeManualActivityByTerminal.delete(terminalId)
    const status: Exclude<TerminalActivityStatus, 'running'> =
      options?.outcomeUnknown || exitCode === undefined
        ? 'outcome-unknown'
        : exitCode === 0
          ? 'succeeded'
          : 'failed'
    this.terminalActivityStore.finish({
      terminalId,
      activityId,
      status,
      endedAt: Date.now(),
      endOffset: options?.endOffset ?? this.getCurrentOffset(terminalId),
      ...(exitCode !== undefined ? { exitCode } : {})
    })
  }

  private recordCompletedManualCommand(
    terminalId: string,
    marker: GyShellBoundaryMarker,
    visibleBoundaryOffset = this.getCurrentOffset(terminalId)
  ): void {
    this.startManualCommandActivity(
      terminalId,
      marker,
      this.lastUserInputAtByTerminal.get(terminalId) ?? Date.now(),
      visibleBoundaryOffset
    )
    this.finishManualCommandActivity(terminalId, marker.exitCode, {
      endOffset: visibleBoundaryOffset
    })
  }

  setSelection(terminalId: string, selectionText: string): void {
    this.selectionByTerminal.set(terminalId, selectionText)
  }

  getSelection(terminalId: string): string {
    return this.selectionByTerminal.get(terminalId) || ''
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
    
    const matches = Array.from(this.terminals.values()).filter(t => t.title === idOrName)
    if (matches.length === 1) {
        return { found: matches, bestMatch: matches[0] }
    }
    return { found: matches }
  }

  async runCommandNoWait(
    terminalId: string,
    command: string,
    onFinished?: (result: CommandResult) => void,
    signal?: AbortSignal,
    runtimeGuard?: TerminalRuntimeGuard,
    activityContext?: TerminalCommandActivityContext
  ): Promise<string> {
    const taskId = await this.executeCommandInternal(
      terminalId,
      command,
      'nowait',
      onFinished,
      signal,
      runtimeGuard,
      activityContext
    )
    return taskId
  }

  private buildDispatchedCommand(
    terminal: TerminalTab,
    command: string,
    taskId: string,
    isolateUnixCommand: boolean
  ): string {
    if (
      this.getCommandShellFamily(terminal) !== 'unix'
    ) return command
    const runtimeToken = this.commandProtocolTokenByTerminal.get(terminal.id)
    const previousSequence = this.lastShellSequenceByTerminal.get(terminal.id)
    if (!runtimeToken || previousSequence === undefined) return command

    const expectedSequence = previousSequence + 1
    const fallbackNonce = taskId.replace(/-/g, '')
    return buildUnixDispatchedCommand(
      runtimeToken,
      expectedSequence,
      fallbackNonce,
      isolateUnixCommand ? isolateUnixAgentCommand(command) : command
    )
  }

  private async prepareCommandTracking(
    terminal: TerminalTab,
    options?: { failClosed?: boolean }
  ): Promise<TerminalCommandTrackingToken | undefined> {
    const backend = this.getBackend(terminal.type)
    if (typeof backend.prepareCommandTracking !== 'function') {
      return undefined
    }
    try {
      const token = await this.awaitCommandTrackingIo(
        backend.prepareCommandTracking(terminal.ptyId),
        'command tracking preparation'
      )
      if (token?.mode !== 'windows-powershell-sidecar') {
        return token
      }

      const cached = this.windowsPromptBaselineByTerminal.get(terminal.id)
      const trackingScopeMatches =
        cached?.mode === token.mode &&
        (!cached.trackingScopeId ||
          !token.trackingScopeId ||
          cached.trackingScopeId === token.trackingScopeId)
      if (!cached || !trackingScopeMatches) {
        return token
      }

      // Preparation bounds the append-only prompt journal by truncating it.
      // If a prepared command is cancelled before dispatch, the next live
      // read is legitimately empty. Keep the monotonic baseline already
      // authenticated for this runtime instead of falling back to sequence 0.
      return {
        ...token,
        baselineSequence: Math.max(
          token.baselineSequence,
          cached.baselineSequence,
          this.windowsPromptSequenceFloorByTerminal.get(terminal.id) || 0
        ),
      }
    } catch (error) {
      if (options?.failClosed) {
        const detail = error instanceof Error ? error.message : String(error)
        throw new Error(
          `Unable to establish reliable command tracking for terminal ${terminal.title || terminal.id}: ${detail}`
        )
      }
      return undefined
    }
  }

  private async awaitCommandTrackingIo<T>(
    operation: Promise<T>,
    description: string,
    timeoutMs = this.commandTrackingIoTimeoutMs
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

  private isCurrentTerminalRuntime(
    terminalId: string,
    ptyId: string,
    runtimeGeneration: number | undefined
  ): boolean {
    const terminal = this.terminals.get(terminalId)
    return (
      terminal?.ptyId === ptyId &&
      terminal.runtimeState === 'ready' &&
      this.backendRuntimeGenerationByTerminal.get(terminalId) ===
        runtimeGeneration
    )
  }

  private isCommandTrackingIoTimeout(error: unknown): boolean {
    return (
      error instanceof Error &&
      / timed out after \d+ms\.$/.test(error.message)
    )
  }

  private quarantineTerminalRuntime(
    terminalId: string,
    ptyId: string,
    runtimeGeneration: number | undefined
  ): boolean {
    if (
      typeof runtimeGeneration !== 'number' ||
      !Number.isSafeInteger(runtimeGeneration) ||
      runtimeGeneration < 1 ||
      !this.isCurrentTerminalRuntime(
        terminalId,
        ptyId,
        runtimeGeneration
      )
    ) {
      return false
    }
    const terminal = this.terminals.get(terminalId)
    if (!terminal) return false

    // Make the tab non-writable before any cleanup callback can fail. Then
    // retire and clean the runtime synchronously before asking the backend to
    // stop it. Exit callbacks may be delayed, omitted, or triggered
    // reentrantly by kill(); none of those cases may leave the old lease or
    // its prompt/input reservations active.
    terminal.isInitializing = false
    terminal.runtimeState = 'exited'
    terminal.lastExitCode = -1
    this.terminalIdsBeingKilled.add(terminalId)
    try {
      this.handleExit(terminalId, -1, {
        expectedPtyId: ptyId,
        expectedRuntimeGeneration: runtimeGeneration
      })
      this.getBackend(terminal.type).kill(ptyId)
    } catch {
      // handleExit has already retired the runtime. It remains non-writable
      // even if backend termination cannot be confirmed.
    } finally {
      this.terminalIdsBeingKilled.delete(terminalId)
    }
    return true
  }

  private rememberWindowsPromptBaseline(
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
    this.windowsPromptBaselineByTerminal.set(terminalId, baseline)
    this.windowsPromptSequenceFloorByTerminal.set(
      terminalId,
      Math.max(
        sequence,
        this.windowsPromptSequenceFloorByTerminal.get(terminalId) || 0
      )
    )
    return { ...baseline }
  }

  private reserveWindowsPromptSequence(
    terminalId: string,
    token: TerminalCommandTrackingToken
  ): number {
    const expectedSequence =
      Math.max(
        token.baselineSequence,
        this.windowsPromptSequenceFloorByTerminal.get(terminalId) || 0
      ) + 1
    this.windowsPromptSequenceFloorByTerminal.set(
      terminalId,
      expectedSequence
    )
    return expectedSequence
  }

  private getWindowsPromptBaselineWithoutIo(
    terminalId: string,
    terminal: TerminalTab
  ): TerminalCommandTrackingToken | undefined {
    const cached = this.windowsPromptBaselineByTerminal.get(terminalId)
    if (cached) {
      return this.rememberWindowsPromptBaseline(
        terminalId,
        cached,
        cached.baselineSequence
      )
    }

    const initial = this.getBackend(
      terminal.type
    ).getInitialCommandTrackingToken?.(terminal.ptyId)
    if (
      !initial ||
      !Number.isSafeInteger(initial.baselineSequence) ||
      initial.baselineSequence < 1 ||
      this.terminals.get(terminalId) !== terminal
    ) {
      return undefined
    }
    return this.rememberWindowsPromptBaseline(
      terminalId,
      initial,
      initial.baselineSequence
    )
  }

  private ensureWindowsPromptBaseline(
    terminalId: string
  ): Promise<TerminalCommandTrackingToken | undefined> {
    const terminal = this.terminals.get(terminalId)
    if (
      !this.usesPowerShellCommandLifecycle(terminal) ||
      terminal?.runtimeState !== 'ready'
    ) {
      return Promise.resolve(undefined)
    }
    const baseline = this.getWindowsPromptBaselineWithoutIo(
      terminalId,
      terminal
    )
    if (!baseline) {
      if (
        this.backendUsesPowerShellSidecar(terminal) &&
        !this.shellInputStateByTerminal.has(terminalId)
      ) {
        this.shellInputStateByTerminal.set(terminalId, 'unknown')
      }
      return Promise.resolve(undefined)
    }

    const trackedState = this.shellInputStateByTerminal.get(terminalId)
    const hasPendingInput =
      (this.pendingInputReservationsByTerminal.get(terminalId)?.size || 0) > 0
    if (
      !hasPendingInput &&
      !this.activeTaskByTerminal.has(terminalId) &&
      !this.commandStartReservationByTerminal.has(terminalId) &&
      (trackedState === undefined || trackedState === 'idle')
    ) {
      this.shellInputStateByTerminal.set(terminalId, 'idle')
    }
    return Promise.resolve(baseline)
  }

  private applyCommandTrackingMetadata(
    terminalId: string,
    update: TerminalCommandTrackingUpdate
  ): void {
    const terminal = this.terminals.get(terminalId)
    if (!terminal) {
      return
    }
    if (update.cwd || update.homeDir) {
      this.getBackend(terminal.type).applyCommandProtocolMetadata?.(
        terminal.ptyId,
        {
          ...(update.cwd !== undefined ? { cwd: update.cwd } : {}),
          ...(update.homeDir !== undefined ? { homeDir: update.homeDir } : {}),
        }
      )
      this.hydrateTerminalRuntimeMetadata(terminalId)
    }
  }

  private applyCommandTrackingUpdate(
    terminalId: string,
    update: TerminalCommandTrackingUpdate
  ): void {
    if (update.mode !== 'windows-powershell-sidecar') {
      return
    }
    const activeTask = this.getActiveTask(terminalId)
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
      this.rememberWindowsPromptBaseline(
        terminalId,
        activeTask.completionTracking,
        update.sequence
      )
    }
    const manualWatcher =
      this.windowsManualPromptWatcherByTerminal.get(terminalId)
    // Sidecar completion follows the same rule as OSC: stdin may have been
    // consumed by this task, so do not gate release on an input revision.
    // A separately tracked manual submission still owns its own watcher.
    if (!manualWatcher) {
      this.shellInputStateByTerminal.set(terminalId, 'idle')
    }
    this.applyCommandTrackingMetadata(terminalId, update)
  }

  private assertSidecarTaskOutputIsConsistent(
    task: CommandTask,
    update: TerminalCommandTrackingUpdate
  ): void {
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
      update.outputRetainedUtf8Bytes !== undefined &&
      Buffer.byteLength(update.output, 'utf8') !==
        update.outputRetainedUtf8Bytes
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

  private stopCommandTrackingWatcher(taskId: string | undefined): void {
    if (!taskId) {
      return
    }
    const watcher = this.commandTrackingWatcherByTaskId.get(taskId)
    if (watcher) {
      watcher.cancelled = true
      this.commandTrackingWatcherByTaskId.delete(taskId)
    }
  }

  private startWindowsManualPromptWatcher(
    terminal: TerminalTab,
    token: TerminalCommandTrackingToken,
    expectedInputRevision: number,
    ownedInputReservation: symbol
  ): number {
    const terminalId = terminal.id
    const previous = this.windowsManualPromptWatcherByTerminal.get(terminalId)
    if (previous) previous.cancelled = true
    const previousIsUnsettled =
      previous !== undefined &&
      previous.expectedPromptSequence > token.baselineSequence
    const sequenceFloor =
      this.windowsPromptSequenceFloorByTerminal.get(terminalId) || 0
    // Raw Enter is ambiguous: it can submit a top-level command, complete a
    // multiline block, or feed a foreground program. Reserve one later prompt
    // for the whole unsettled interaction. The authenticated PSReadLine-idle
    // boundary, rather than the number of Enter bytes, proves when all queued
    // input has drained at an empty prompt. Input sent to an active agent task
    // remains owned by that task's exact completion marker instead.
    const expectedPromptSequence = previousIsUnsettled
      ? Math.max(previous.expectedPromptSequence, sequenceFloor)
      : Math.max(token.baselineSequence, sequenceFloor) + 1
    this.windowsPromptSequenceFloorByTerminal.set(
      terminalId,
      expectedPromptSequence
    )
    const runtimePtyId = terminal.ptyId
    const runtimeGeneration =
      this.backendRuntimeGenerationByTerminal.get(terminalId)
    const watcher: WindowsManualPromptWatcher = {
      ptyId: runtimePtyId,
      runtimeGeneration,
      expectedInputRevision,
      expectedPromptSequence,
      ownedInputReservation,
      cancelled: false,
    }
    this.windowsManualPromptWatcherByTerminal.set(terminalId, watcher)
    return expectedPromptSequence
  }

  private commitWindowsPowerShellInputRevision(
    terminal: TerminalTab,
    backend: TerminalBackend,
    revision: number,
    minimumPromptSequence: number
  ): void {
    const commit = backend.commitPowerShellInputRevision
    if (!commit || !Number.isSafeInteger(revision) || revision < 1) {
      return
    }
    const terminalId = terminal.id
    const runtimeGeneration =
      this.backendRuntimeGenerationByTerminal.get(terminalId)
    const previous = this.windowsInputRevisionCommitByTerminal.get(terminalId)
    const commitCurrentRevision = async (): Promise<void> => {
      let lastError: unknown
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        if (
          !this.isCurrentTerminalRuntime(
            terminalId,
            terminal.ptyId,
            runtimeGeneration
          )
        ) {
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
              Math.min(250, Math.max(10, this.commandTrackingPollIntervalMs))
            )
          }
        }
      }
      throw lastError instanceof Error
        ? lastError
        : new Error(String(lastError))
    }
    const pending =
      previous && previous.runtimeGeneration === runtimeGeneration
        ? previous.tail.then(commitCurrentRevision, commitCurrentRevision)
        : commitCurrentRevision()
    const settled = pending.catch((error) => {
      if (
        this.isCurrentTerminalRuntime(
          terminalId,
          terminal.ptyId,
          runtimeGeneration
        )
      ) {
        const watcher =
          this.windowsManualPromptWatcherByTerminal.get(terminalId)
        if (
          watcher?.expectedInputRevision === revision &&
          watcher.expectedPromptSequence === minimumPromptSequence
        ) {
          // Keep the watcher so a later human recovery submission can replace
          // it, but make the loss explicit instead of leaving a silent busy
          // state that looks like a running command.
          this.shellInputStateByTerminal.set(terminalId, 'unknown')
        }
        console.warn(
          `[TerminalService] Failed to commit PowerShell input revision for ${terminalId}.`,
          error
        )
      }
    })
    const entry = { runtimeGeneration, tail: settled }
    this.windowsInputRevisionCommitByTerminal.set(terminalId, entry)
    void settled.finally(() => {
      if (this.windowsInputRevisionCommitByTerminal.get(terminalId) === entry) {
        this.windowsInputRevisionCommitByTerminal.delete(terminalId)
      }
    })
  }

  private tryCompleteWindowsManualPromptWatcher(terminalId: string): boolean {
    const watcher = this.windowsManualPromptWatcherByTerminal.get(terminalId)
    if (
      !watcher ||
      watcher.cancelled ||
      this.windowsManualPromptWatcherByTerminal.get(terminalId) !== watcher ||
      !this.isCurrentTerminalRuntime(
        terminalId,
        watcher.ptyId,
        watcher.runtimeGeneration
      ) ||
      (watcher.inputIdleSequence || 0) < watcher.expectedPromptSequence
    ) {
      return false
    }

    const reservations = this.pendingInputReservationsByTerminal.get(terminalId)
    if (
      reservations?.has(watcher.ownedInputReservation) ||
      this.activeTaskByTerminal.has(terminalId) ||
      this.commandStartReservationByTerminal.has(terminalId)
    ) {
      return false
    }

    if (
      (this.terminalInputRevisionByTerminal.get(terminalId) || 0) ===
        watcher.expectedInputRevision &&
      (!reservations || reservations.size === 0)
    ) {
      this.shellInputStateByTerminal.set(terminalId, 'idle')
    }
    watcher.cancelled = true
    this.windowsManualPromptWatcherByTerminal.delete(terminalId)
    return true
  }

  private isWindowsPromptRendered(terminalId: string, cwd?: string): boolean {
    const headless = this.headlessPtys.get(terminalId)
    const buffer = headless?.buffer.active
    if (!buffer) {
      return true
    }

    const endAbsLine = buffer.baseY + buffer.cursorY
    const startAbsLine = Math.max(0, endAbsLine - 6)
    const tailLines: string[] = []
    for (let lineIndex = startAbsLine; lineIndex <= endAbsLine; lineIndex += 1) {
      const line = buffer.getLine(lineIndex)
      if (!line) {
        continue
      }
      tailLines.push(stripTerminalControlSequences(line.translateToString(true)).trimEnd())
    }

    const expectedPrompt = cwd ? `PS ${cwd.replace(/\//g, '\\')}>` : undefined
    for (let index = tailLines.length - 1; index >= 0; index -= 1) {
      const line = tailLines[index]
      if (!line) {
        continue
      }
      if (expectedPrompt ? line.startsWith(expectedPrompt) : WINDOWS_PROMPT_ONLY_PATTERN.test(line.trim())) {
        return true
      }
    }

    if (!expectedPrompt) {
      return false
    }
    return tailLines.join('').includes(expectedPrompt)
  }

  private async waitForWindowsPromptSync(
    terminalId: string,
    taskId: string,
    cwd?: string
  ): Promise<void> {
    const deadline = Date.now() + this.commandTrackingPromptSyncTimeoutMs
    while (true) {
      if (this.activeTaskByTerminal.get(terminalId) !== taskId) {
        return
      }
      if (this.isWindowsPromptRendered(terminalId, cwd)) {
        return
      }
      if (Date.now() >= deadline) {
        return
      }
      await new Promise((resolve) =>
        setTimeout(resolve, this.commandTrackingPromptSyncPollIntervalMs)
      )
    }
  }

  private startCommandTrackingWatcher(
    terminal: TerminalTab,
    taskId: string,
    token: TerminalCommandTrackingToken
  ): void {
    const backend = this.getBackend(terminal.type)
    if (typeof backend.pollCommandTracking !== 'function') {
      return
    }
    this.stopCommandTrackingWatcher(taskId)
    const watcher = { cancelled: false }
    this.commandTrackingWatcherByTaskId.set(taskId, watcher)
    const terminalId = terminal.id
    const runtimePtyId = terminal.ptyId
    const runtimeGeneration =
      this.backendRuntimeGenerationByTerminal.get(terminalId)
    const isCurrentTask = (): boolean => {
      const task = this.tasksByTerminal.get(terminalId)?.[taskId]
      return (
        !watcher.cancelled &&
        this.commandTrackingWatcherByTaskId.get(taskId) === watcher &&
        this.isCurrentTerminalRuntime(
          terminalId,
          runtimePtyId,
          runtimeGeneration
        ) &&
        this.activeTaskByTerminal.get(terminalId) === taskId &&
        task?.status === 'running'
      )
    }

    const poll = async (): Promise<void> => {
      let consecutivePollErrors = 0
      try {
        while (isCurrentTask()) {
          const task = this.tasksByTerminal.get(terminalId)?.[taskId]
          if (!task) {
            return
          }

          try {
            const update = await this.awaitCommandTrackingIo(
              backend.pollCommandTracking!(runtimePtyId, token),
              'Windows command completion poll'
            )
            if (!isCurrentTask()) {
              return
            }
            if (update) {
              this.assertSidecarTaskOutputIsConsistent(task, update)
              consecutivePollErrors = 0
              this.applyCommandTrackingUpdate(terminalId, update)
              if (task.displayMode === 'synthetic-transcript') {
                if (task.captureBoundaryState !== 'sealed') {
                  await this.waitForSyntheticTaskOutputQuiescence(terminalId, taskId)
                }
              } else {
                await this.waitForWindowsPromptSync(terminalId, taskId, update.cwd)
              }
              if (!isCurrentTask()) {
                return
              }
              this.finishActiveTask(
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
            if (consecutivePollErrors >= this.commandTrackingMaxConsecutiveErrors) {
              this.failActiveTaskDueToTrackingLoss(terminalId)
              return
            }
          }

          await new Promise((resolve) => setTimeout(resolve, this.commandTrackingPollIntervalMs))
        }
      } finally {
        if (this.commandTrackingWatcherByTaskId.get(taskId) === watcher) {
          this.commandTrackingWatcherByTaskId.delete(taskId)
        }
      }
    }

    void poll()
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
    const taskId = await this.executeCommandInternal(
      terminalId,
      command,
      'wait',
      opts?.onFinished,
      opts?.signal,
      opts?.runtimeGuard,
      opts?.activityContext
    )
    return this.waitForTask(terminalId, taskId, opts)
  }

  async waitForTask(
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
    const startTime = Date.now()
    const timeoutMs = 120_000
    let suppressionApplied = false
    const task = this.tasksByTerminal.get(terminalId)?.[taskId]
    if (!task) {
      throw new Error(`Task ${taskId} not found.`)
    }
    const taskRuntimeGuard =
      this.runtimeGuardByTaskId.get(taskId) ?? opts?.runtimeGuard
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
      this.getTaskCapture(taskId)?.getText() ?? task.output ?? ''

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
            this.activeTaskByTerminal.get(terminalId) === taskId
          ) {
            try {
              this.interrupt(terminalId, taskRuntimeGuard)
              this.markTaskAborted(terminalId, taskId)
            } catch (error) {
              this.finalizeAmbiguousCommandDispatch(
                terminalId,
                taskRuntimeGuard?.expectedTerminal ??
                  this.terminals.get(terminalId),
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
            task?.status === 'running' &&
            this.activeTaskByTerminal.get(terminalId) === taskId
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

      if (Date.now() - startTime > timeoutMs) {
        clearSuppressionIfStillRunning()
        return {
          stdoutDelta: currentTaskOutput(),
          exitCode: -1,
          history_command_match_id: taskId,
          executionState: 'running',
          ...(task.capture ? { capture: { ...task.capture } } : {}),
        }
      }

      await new Promise((resolve) => setTimeout(resolve, 500))
    }
  }

  private async executeCommandInternal(
    terminalId: string,
    command: string,
    type: 'wait' | 'nowait',
    onFinished?: (result: CommandResult) => void,
    signal?: AbortSignal,
    runtimeGuard?: TerminalRuntimeGuard,
    activityContext?: TerminalCommandActivityContext
  ): Promise<string> {
    throwIfTerminalOperationAborted(signal)
    const terminal = runtimeGuard
      ? this.getTerminalOrThrow(terminalId, runtimeGuard)
      : this.terminals.get(terminalId)
    if (!terminal) {
      throw new Error(`Terminal ${terminalId} not found`)
    }
    if (terminal.runtimeState !== 'ready') {
      throw new Error(`Terminal ${terminal.title || terminal.id} is not ready (state=${terminal.runtimeState || 'unknown'}).`)
    }
    const backend = this.getBackend(terminal.type)
    const commandProtocolAvailable =
      backend.getCommandProtocolAvailability?.(terminal.ptyId)
    if (commandProtocolAvailable === false) {
      throw new Error(
        `Terminal ${terminal.title || terminal.id} shell does not expose a reliable exec_command boundary protocol.`
      )
    }
    if (!this.shellAcceptsAgentCommand({
      terminal,
      commandProtocolAvailable,
      shellProtocolObserved: this.lastShellSequenceByTerminal.has(terminalId),
      trackedShellInputState: this.shellInputStateByTerminal.get(terminalId),
    })) {
      throw new Error(
        `Terminal ${terminal.title || terminal.id} shell is not at an idle prompt.`
      )
    }
    if ((this.pendingInputReservationsByTerminal.get(terminalId)?.size || 0) > 0) {
      throw new Error(
        `Terminal ${terminal.title || terminal.id} has a pending input sequence.`
      )
    }

    const reservationToken = this.reserveCommandStart(terminalId, command)
    let startedTaskId: string | undefined
    try {
      startedTaskId = await this.executeReservedCommand(
        terminal,
        command,
        type,
        onFinished,
        signal,
        reservationToken,
        runtimeGuard,
        activityContext
      )
      return startedTaskId
    } finally {
      const releasePromptFileIo =
        this.promptFileIoReleaseByCommandStartToken.get(reservationToken)
      this.promptFileIoReleaseByCommandStartToken.delete(reservationToken)
      releasePromptFileIo?.()
      this.releaseCommandStart(
        terminalId,
        reservationToken,
        startedTaskId
      )
    }
  }

  private reservePromptFileIo(
    terminalId: string,
    reservationToken?: symbol,
    runtimeGeneration =
      this.backendRuntimeGenerationByTerminal.get(terminalId)
  ): PromptFileIoLease {
    const promptFileIoKey = this.getPromptFileIoKey(
      terminalId,
      runtimeGeneration
    )
    const predecessor =
      this.promptFileIoTailByTerminal.get(promptFileIoKey) ?? Promise.resolve()
    let releaseTurn: () => void = () => {}
    const turn = new Promise<void>((resolve) => {
      releaseTurn = resolve
    })
    const queuedTail = predecessor.then(() => turn)
    this.promptFileIoTailByTerminal.set(promptFileIoKey, queuedTail)

    let released = false
    const release = (): void => {
      if (released) return
      released = true
      releaseTurn()
      void queuedTail.then(() => {
        if (
          this.promptFileIoTailByTerminal.get(promptFileIoKey) === queuedTail
        ) {
          this.promptFileIoTailByTerminal.delete(promptFileIoKey)
        }
      })
    }
    if (reservationToken) {
      this.promptFileIoReleaseByCommandStartToken.set(
        reservationToken,
        release
      )
    }
    return { waitForTurn: predecessor, release }
  }

  private getPromptFileIoKey(
    terminalId: string,
    runtimeGeneration =
      this.backendRuntimeGenerationByTerminal.get(terminalId)
  ): string {
    return `${terminalId}:${runtimeGeneration ?? 'unbound'}`
  }

  private reserveCommandStart(terminalId: string, command: string): symbol {
    const activeTaskId = this.activeTaskByTerminal.get(terminalId)
    const pendingStart = this.commandStartReservationByTerminal.get(terminalId)
    if (activeTaskId || pendingStart) {
      const activeTask = activeTaskId
        ? this.getTaskMap(terminalId)[activeTaskId]
        : undefined
      const commandName =
        activeTask?.command ?? pendingStart?.command ?? 'unknown'
      throw new Error(
        `There is a running exec_command in the terminal tab: "${commandName}". If you need to end the previous command, use write_stdin to end it, otherwise wait until it finishes.`
      )
    }

    const token = Symbol(terminalId)
    let releaseWaiters: () => void = () => {}
    const waitForRelease = new Promise<void>((resolve) => {
      releaseWaiters = resolve
    })
    this.commandStartReservationByTerminal.set(terminalId, {
      token,
      command,
      waitForRelease,
      releaseWaiters
    })
    return token
  }

  private cancelCommandStartReservation(terminalId: string): void {
    const reservation =
      this.commandStartReservationByTerminal.get(terminalId)
    this.commandStartReservationByTerminal.delete(terminalId)
    this.deferredWritesDuringCommandStartByTerminal.delete(terminalId)
    if (reservation) {
      const releasePromptFileIo =
        this.promptFileIoReleaseByCommandStartToken.get(reservation.token)
      this.promptFileIoReleaseByCommandStartToken.delete(reservation.token)
      releasePromptFileIo?.()
    }
    reservation?.releaseWaiters()
  }

  private releaseCommandStart(
    terminalId: string,
    token: symbol,
    startedTaskId?: string
  ): void {
    const reservation =
      this.commandStartReservationByTerminal.get(terminalId)
    if (reservation?.token !== token) return

    this.commandStartReservationByTerminal.delete(terminalId)
    const deferred =
      this.deferredWritesDuringCommandStartByTerminal.get(terminalId) || []
    this.deferredWritesDuringCommandStartByTerminal.delete(terminalId)
    try {
      reservation.startedTaskId = startedTaskId
      const startedTask = startedTaskId
        ? this.tasksByTerminal.get(terminalId)?.[startedTaskId]
        : undefined
      if (startedTask?.runtimeBoundary === true) {
        // Input queued behind an ambiguously dispatched command belongs to
        // neither a replacement runtime nor a shell whose prompt state is
        // unknown. Discard it instead of replaying it by public terminal ID.
      } else if (
        deferred.length > 0 &&
        startedTask?.status === 'running' &&
        startedTask.displayMode === 'synthetic-transcript'
      ) {
        // A sidecar marker and output file describe one hidden request. Input
        // buffered behind startup must not generate another prompt marker
        // before that exact request has been correlated and finalized.
        this.deferredWritesUntilTaskFinishByTaskId.set(
          startedTask.id,
          deferred
        )
      } else {
        this.replayDeferredTerminalWrites(terminalId, deferred)
      }
    } finally {
      reservation.releaseWaiters()
    }
  }

  private replayDeferredTerminalWrites(
    terminalId: string,
    deferred: readonly string[]
  ): void {
    const terminal = this.terminals.get(terminalId)
    if (!terminal || !this.canWriteToTerminal(terminal)) {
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

  private async waitForPromptFileRequestConsumption(options: {
    terminalId: string
    runtimePtyId: string
    backend: TerminalBackend & TerminalFileSystemBackend
    requestPath: string
    runtimeIsCurrent: () => boolean
  }): Promise<void> {
    const {
      terminalId,
      runtimePtyId,
      backend,
      requestPath,
      runtimeIsCurrent,
    } = options
    const deadline = Date.now() + this.promptFileRequestTimeoutMs
    let lastFailure = 'the request file still contains the user command'
    while (runtimeIsCurrent()) {
      try {
        const remainingMs = Math.max(1, deadline - Date.now())
        const requestContents = await this.awaitCommandTrackingIo(
          backend.readFile(runtimePtyId, requestPath),
          'Windows prompt-file request consumption read',
          Math.min(this.commandTrackingIoTimeoutMs, remainingMs)
        )
        if (!runtimeIsCurrent()) {
          break
        }
        if (requestContents.length === 0) {
          return
        }
        lastFailure = 'the request file still contains the user command'
      } catch (error) {
        if (!runtimeIsCurrent()) {
          break
        }
        lastFailure = error instanceof Error ? error.message : String(error)
      }
      if (Date.now() >= deadline) {
        throw new Error(
          `The Windows prompt-file hook did not consume the command for terminal ${terminalId}: ${lastFailure}.`
        )
      }
      await waitForTerminalDelay(this.commandTrackingPollIntervalMs)
    }
    throw new Error(
      `Terminal ${terminalId} changed before its Windows prompt-file command request was consumed.`
    )
  }

  private async executeReservedCommand(
    terminal: TerminalTab,
    command: string,
    type: 'wait' | 'nowait',
    onFinished: ((result: CommandResult) => void) | undefined,
    signal: AbortSignal | undefined,
    reservationToken: symbol,
    runtimeGuard?: TerminalRuntimeGuard,
    activityContext?: TerminalCommandActivityContext
  ): Promise<string> {
    const terminalId = terminal.id
    const runtimePtyId = terminal.ptyId
    const runtimeGeneration =
      this.backendRuntimeGenerationByTerminal.get(terminalId)
    const runtimeIsCurrent = (): boolean =>
      this.terminals.get(terminalId) === terminal &&
      terminal.ptyId === runtimePtyId &&
      terminal.runtimeState === 'ready' &&
      this.backendRuntimeGenerationByTerminal.get(terminalId) ===
        runtimeGeneration
    const assertPlannedRuntime = (
      operation: string,
      outcomeUnknown = false
    ): void => {
      if (runtimeGuard) {
        this.assertTerminalRuntimeGuard(runtimeGuard, operation, {
          outcomeUnknown,
          operationWasDispatched: outcomeUnknown
        })
      }
      if (!runtimeIsCurrent()) {
        throw new TerminalRuntimeChangedError(
          terminalId,
          outcomeUnknown,
          operation,
          { operationWasDispatched: outcomeUnknown }
        )
      }
    }

    assertPlannedRuntime('command preparation')
    const taskId = this.createUniqueCommandTaskId()
    // Preparation can mutate shared prompt-marker state and is not
    // cancellable. Keep the start reservation until it settles, then honor
    // stop before any dispatch.
    let completionTracking: TerminalCommandTrackingToken | undefined
    try {
      completionTracking = await this.prepareCommandTracking(terminal, {
        failClosed: true,
      })
    } catch (error) {
      if (this.isCommandTrackingIoTimeout(error)) {
        this.quarantineTerminalRuntime(
          terminalId,
          runtimePtyId,
          runtimeGeneration
        )
      }
      throw error
    }
    throwIfTerminalOperationAborted(signal)
    assertPlannedRuntime('command tracking preparation')
    const isolateUnixCommand =
      terminal.type === 'ssh' &&
      this.getCommandShellFamily(terminal) === 'unix' &&
      await shouldIsolateUnixAgentCommand(command)
    throwIfTerminalOperationAborted(signal)
    assertPlannedRuntime('command isolation preparation')
    const wireCommand = this.buildDispatchedCommand(
      terminal,
      command,
      taskId,
      isolateUnixCommand
    )

    const backend = this.getBackend(terminal.type)
    const eol = this.usesPowerShellCommandLifecycle(terminal) ? '\r' : '\n'
    let usedPromptFileDispatch = false
    let promptRequestPending = false
    let promptRequestCleanup: (() => Promise<boolean>) | undefined
    const shellInputStateBeforePromptDispatch =
      this.shellInputStateByTerminal.get(terminalId)
    const restoreShellStateAfterPromptDispatchFailure = (): void => {
      if (!runtimeIsCurrent()) {
        return
      }
      if (shellInputStateBeforePromptDispatch === undefined) {
        this.shellInputStateByTerminal.delete(terminalId)
      } else {
        this.shellInputStateByTerminal.set(
          terminalId,
          shellInputStateBeforePromptDispatch
        )
      }
    }
    const quarantineCurrentPromptFileRuntime = (): boolean =>
      this.quarantineTerminalRuntime(
        terminalId,
        runtimePtyId,
        runtimeGeneration
      )
    const clearPendingPromptRequest = async (): Promise<boolean> => {
      if (!promptRequestPending || !promptRequestCleanup) {
        return true
      }
      const cleared = await promptRequestCleanup()
      // A failed cleanup quarantines the runtime, so either outcome makes it
      // safe to release the command-start reservation.
      promptRequestPending = false
      return cleared
    }
    const requestsPromptFileDispatch =
      completionTracking?.dispatchMode === 'prompt-file'
    if (
      requestsPromptFileDispatch &&
      (!completionTracking?.dispatchInput ||
        !completionTracking?.commandRequestPath ||
        !completionTracking?.commandOutputPath ||
        !isTerminalFileSystemBackend(backend))
    ) {
      throw new Error(
        'The Windows prompt-file command protocol is missing a runtime-bound request, output, or dispatch channel.'
      )
    }
    const usesPromptFileDispatch = Boolean(requestsPromptFileDispatch)
    const promptFileIoKey = this.getPromptFileIoKey(
      terminalId,
      runtimeGeneration
    )
    if (
      usesPromptFileDispatch ||
      this.promptFileIoTailByTerminal.has(promptFileIoKey)
    ) {
      const promptFileIo = this.reservePromptFileIo(
        terminalId,
        reservationToken,
        runtimeGeneration
      )
      // Serialize request-file access only within one runtime. Every backend
      // runtime owns unique sidecar paths, so a permanently stalled old write
      // cannot freeze or later overwrite a replacement runtime.
      await waitForPromiseOrAbort(promptFileIo.waitForTurn, signal)
      throwIfTerminalOperationAborted(signal)
      assertPlannedRuntime('prompt-file command preparation')
    }
    if (
      usesPromptFileDispatch &&
      completionTracking?.commandRequestPath &&
      isTerminalFileSystemBackend(backend)
    ) {
      promptRequestCleanup = async (): Promise<boolean> => {
        try {
          await this.awaitCommandTrackingIo(
            backend.writeFile(
              runtimePtyId,
              completionTracking.commandRequestPath!,
              ''
            ),
            'Windows prompt-file request cleanup'
          )
          return true
        } catch (cleanupError) {
          // Every runtime owns a unique sidecar path. Cleanup failure is fatal
          // only while this exact runtime is still current; a late failure
          // from an abandoned runtime cannot make its replacement unsafe.
          const quarantined = quarantineCurrentPromptFileRuntime()
          console.warn(
            quarantined
              ? `[TerminalService] Failed to clear a pending prompt-file command for ${terminalId}; quarantined the current terminal runtime.`
              : `[TerminalService] Failed to clear an abandoned runtime's prompt-file command for ${terminalId}; its runtime-scoped path cannot affect the replacement.`,
            cleanupError
          )
          return false
        }
      }

      // Bootstrap readiness establishes the runtime-private dispatcher. The
      // request id, one-time file consumption, completion marker, and cleanup
      // quarantine then authenticate this exact user request. A separate
      // preflight dispatch is not atomic with the real request and only
      // duplicates shell input, prompts, history, and latency.
      completionTracking.expectCommandOutput = true
      const commandRequestId = taskId.replace(/-/g, '')
      completionTracking.expectedRequestId = commandRequestId
      const requestPayload = buildWindowsPowerShellDispatchRequest({
        requestId: commandRequestId,
        kind: 'command',
        command,
      })
      let promptWriteSucceeded = false
      promptRequestPending = true
      try {
        // The backend file write is not cancellable. Await it while retaining
        // the per-terminal start reservation; otherwise a late write can leave
        // a command that the next PowerShell prompt executes unexpectedly.
        await this.awaitCommandTrackingIo(
          backend.writeFile(
            runtimePtyId,
            completionTracking.commandRequestPath,
            requestPayload
          ),
          'Windows prompt-file user request write'
        )
        promptWriteSucceeded = true
      } catch (writeError) {
        await clearPendingPromptRequest()
        if (this.isCommandTrackingIoTimeout(writeError)) {
          quarantineCurrentPromptFileRuntime()
        }
        restoreShellStateAfterPromptDispatchFailure()
        if (signal?.aborted) {
          throwIfTerminalOperationAborted(signal)
        }
        // A raw-input fallback cannot use the sidecar output file safely: it
        // belongs to the most recent hidden request and may still contain a
        // previous command's transcript. Abort before any shell input is
        // delivered, even when cleanup succeeded.
        throw writeError
      }
      if (signal?.aborted) {
        await clearPendingPromptRequest()
        restoreShellStateAfterPromptDispatchFailure()
        throwIfTerminalOperationAborted(signal)
      }
      usedPromptFileDispatch = promptWriteSucceeded
    }

    throwIfTerminalOperationAborted(signal)
    try {
      assertPlannedRuntime('command dispatch')
    } catch (error) {
      await clearPendingPromptRequest()
      throw error
    }

    const usesPowerShellLifecycle =
      this.usesPowerShellCommandLifecycle(terminal)
    const usesSyntheticTranscript =
      usedPromptFileDispatch &&
      completionTracking?.displayMode === 'synthetic-transcript'
    const usesSyntheticCommandEcho =
      !usesPowerShellLifecycle && wireCommand !== command
    const capture = new CommandTranscriptCapture()
    const unverifiedCapture = new CommandTranscriptCapture()
    const lastShellSequence = this.lastShellSequenceByTerminal.get(terminalId)
    // Preparation and isolation may await filesystem/model work while
    // unrelated background PTY output remains visible. Anchor the activity
    // only once the command is ready to become the active terminal task.
    const startOffset = this.getCurrentOffset(terminalId)
    const task: CommandTask = {
      id: taskId,
      command,
      wireCommand,
      completionTracking,
      type,
      status: 'running',
      startOffset,
      startTime: Date.now(),
      output: '',
      ...(activityContext ? { activityContext: { ...activityContext } } : {}),
      capture: capture.getMetadata(),
      captureBoundaryState: usesSyntheticTranscript
        ? 'awaiting-start'
        : usesPowerShellLifecycle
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
    const taskMap = this.getTaskMap(terminalId)
    const commandRuntimeGuard =
      runtimeGuard ??
      this.createTerminalRuntimeGuard(terminalId, runtimeGeneration)
    taskMap[taskId] = task
    this.captureByTaskId.set(taskId, capture)
    this.unverifiedCaptureByTaskId.set(taskId, unverifiedCapture)
    this.runtimeGuardByTaskId.set(taskId, commandRuntimeGuard)
    this.activeTaskByTerminal.set(terminalId, taskId)
    let activityStarted = false
    this.startAgentCommandActivity(terminalId, task)
    this.persistAgentCommandRecord(terminalId, task)
    activityStarted = true
    if (usesSyntheticCommandEcho && lastShellSequence !== undefined) {
      const privateDispatcherName = wireCommand.split(' ', 1)[0] || wireCommand
      const runtimeTokenSuffix = privateDispatcherName
        .replace(/^__gyshell_/, '')
        .replace(/_dispatch$/, '')
        .slice(-8)
      this.pendingUnixCommandDisplayByTerminal.set(terminalId, {
        taskId,
        command,
        expectedSequence: lastShellSequence + 1,
        expectedNonce: taskId.replace(/-/g, ''),
        privateDispatcherName,
        privateEchoEndAnchor: `${runtimeTokenSuffix}_command_exit`,
        suppressedTextTail: '',
        privateEchoObserved: false,
        submissionBoundaryObserved: false,
        postSubmitDisplay: '',
        postSubmitDisplayOverflowed: false,
      })
    }
    if (onFinished) this.onTaskFinishedCallbacks.set(taskId, onFinished)
    if (task.displayMode === 'synthetic-transcript') {
      this.appendSyntheticDisplayData(
        terminalId,
        this.buildSyntheticTaskPrelude(terminalId, terminal, command)
      )
    }

    let commandWriteStarted = false
    let commandWasDispatched = false
    let commandRuntimeChangedDuringWrite = false
    try {
      const dispatchedInput = usedPromptFileDispatch
        ? `${completionTracking!.dispatchInput}${eol}`
        : `${wireCommand}${eol}`
      const previousShellInputState = shellInputStateBeforePromptDispatch
      this.shellInputStateByTerminal.set(terminalId, 'busy')
      if (completionTracking) {
        completionTracking.dispatchedAtMs = Date.now()
      }
      try {
        assertPlannedRuntime('command dispatch')
        commandWriteStarted = true
        backend.write(runtimePtyId, dispatchedInput)
        commandWasDispatched = true
        assertPlannedRuntime('command dispatch', true)
        // A draft submitted with this dispatch is not the next manual command.
        this.pendingManualActivityStartByTerminal.delete(terminalId)
        if (completionTracking) {
          this.reserveWindowsPromptSequence(
            terminalId,
            completionTracking
          )
        }
      } catch (error) {
        commandRuntimeChangedDuringWrite =
          commandWriteStarted && !runtimeIsCurrent()
        if (!commandWasDispatched && runtimeIsCurrent()) {
          if (previousShellInputState) {
            this.shellInputStateByTerminal.set(
              terminalId,
              previousShellInputState
            )
          } else {
            this.shellInputStateByTerminal.delete(terminalId)
          }
        } else if (commandWasDispatched && runtimeIsCurrent()) {
          this.shellInputStateByTerminal.set(terminalId, 'unknown')
        }
        throw error
      }
    } catch (error) {
      await clearPendingPromptRequest()
      if (commandWasDispatched || commandRuntimeChangedDuringWrite) {
        const detail = error instanceof Error ? error.message : String(error)
        this.finalizeAmbiguousCommandDispatch(
          terminalId,
          terminal,
          task,
          `Command dispatch outcome is unknown: ${detail}`
        )
        this.quarantineTerminalRuntime(
          terminalId,
          runtimePtyId,
          runtimeGeneration
        )
        return taskId
      }

      delete taskMap[taskId]
      this.captureByTaskId.delete(taskId)
      this.unverifiedCaptureByTaskId.delete(taskId)
      this.runtimeGuardByTaskId.delete(taskId)
      if (this.activeTaskByTerminal.get(terminalId) === taskId) {
        this.activeTaskByTerminal.delete(terminalId)
      }
      this.onTaskFinishedCallbacks.delete(taskId)
      this.terminalPersistenceStore?.deleteAgentCommand(terminalId, taskId)
      this.scheduleHistoryFlush()
      if (
        this.pendingUnixCommandDisplayByTerminal.get(terminalId)?.taskId ===
        taskId
      ) {
        this.pendingUnixCommandDisplayByTerminal.delete(terminalId)
      }
      if (activityStarted) {
        task.status = 'aborted'
        task.endTime = Date.now()
        task.exitCode = -1
        this.finishAgentCommandActivity(terminalId, task)
      }
      throw error
    }

    if (
      usedPromptFileDispatch &&
      completionTracking?.commandRequestPath &&
      isTerminalFileSystemBackend(backend)
    ) {
      try {
        await this.waitForPromptFileRequestConsumption({
          terminalId,
          runtimePtyId,
          backend,
          requestPath: completionTracking.commandRequestPath,
          runtimeIsCurrent,
        })
        promptRequestPending = false
      } catch (consumptionError) {
        await clearPendingPromptRequest()
        quarantineCurrentPromptFileRuntime()
        task.terminalStatus =
          consumptionError instanceof Error
            ? consumptionError.message
            : String(consumptionError)
        if (
          this.activeTaskByTerminal.get(terminalId) === taskId &&
          task.status === 'running'
        ) {
          this.failActiveTaskDueToTrackingLoss(terminalId)
        }
        return taskId
      }
    } else {
      promptRequestPending = false
    }
    if (completionTracking) {
      this.startCommandTrackingWatcher(terminal, taskId, completionTracking)
    }
    return taskId
  }

  getActiveTaskId(terminalId: string): string | undefined {
    return this.activeTaskByTerminal.get(terminalId)
  }

  private isCommandTaskIdAllocated(taskId: string): boolean {
    if (
      this.issuedCommandTaskIds.has(taskId) ||
      this.captureByTaskId.has(taskId) ||
      this.unverifiedCaptureByTaskId.has(taskId) ||
      this.runtimeGuardByTaskId.has(taskId) ||
      this.deferredWritesUntilTaskFinishByTaskId.has(taskId) ||
      this.commandTrackingWatcherByTaskId.has(taskId) ||
      this.onTaskFinishedCallbacks.has(taskId)
    ) {
      return true
    }
    if (
      Array.from(this.activeTaskByTerminal.values()).includes(taskId) ||
      Array.from(this.pendingTaskFinishByTerminal.values()).some(
        (pending) => pending.taskId === taskId
      ) ||
      Array.from(this.pendingUnixCommandDisplayByTerminal.values()).some(
        (pending) => pending.taskId === taskId
      ) ||
      Array.from(this.commandStartReservationByTerminal.values()).some(
        (reservation) => reservation.startedTaskId === taskId
      )
    ) {
      return true
    }
    const taskStores = [
      ...this.tasksByTerminal.values(),
      ...this.detachedTasksByTerminal.values(),
    ]
    return taskStores.some((tasks) =>
      Object.prototype.hasOwnProperty.call(tasks, taskId)
    )
  }

  private createUniqueCommandTaskId(): string {
    for (
      let attempt = 0;
      attempt < COMMAND_TASK_ID_ALLOCATION_MAX_ATTEMPTS;
      attempt += 1
    ) {
      const candidate = this.commandTaskIdFactory()
      if (
        typeof candidate !== 'string' ||
        !UUID_V4_PATTERN.test(candidate) ||
        this.isCommandTaskIdAllocated(candidate)
      ) {
        continue
      }
      // Never reuse an issued ID during this process, even after bounded
      // transcript retention evicts its record. Otherwise an old external
      // reference could silently bind to an unrelated future command.
      this.issuedCommandTaskIds.add(candidate)
      return candidate
    }
    throw new Error(
      `Unable to allocate a globally unique command task ID after ${COMMAND_TASK_ID_ALLOCATION_MAX_ATTEMPTS} attempts.`
    )
  }

  private getTaskMap(terminalId: string): Record<string, CommandTask> {
    const existing = this.tasksByTerminal.get(terminalId)
    if (existing) return existing
    const next: Record<string, CommandTask> = {}
    this.tasksByTerminal.set(terminalId, next)
    return next
  }

  private finalizeAmbiguousCommandDispatch(
    terminalId: string,
    terminal: TerminalTab | undefined,
    task: CommandTask,
    terminalStatus: string
  ): void {
    if (task.status === 'running' || task.status === 'timeout') {
      this.finalizeTaskCapture(terminalId, task, terminal, {
        runtimeBoundary: true,
      })
      task.output = this.getTaskCapture(task.id)?.getText() ?? task.output ?? ''
      task.status = 'aborted'
      task.endTime = Date.now()
      delete task.exitCode
      task.endOffset = task.startOffset + task.output.length
    }
    task.runtimeBoundary = true
    task.outcomeUnknown = true
    task.terminalStatus = terminalStatus

    this.stopCommandTrackingWatcher(task.id)
    this.unverifiedCaptureByTaskId.delete(task.id)
    this.runtimeGuardByTaskId.delete(task.id)
    if (this.activeTaskByTerminal.get(terminalId) === task.id) {
      this.activeTaskByTerminal.delete(terminalId)
    }
    this.pendingTaskFinishByTerminal.delete(terminalId)
    this.deferredWritesUntilTaskFinishByTaskId.delete(task.id)
    if (
      this.pendingUnixCommandDisplayByTerminal.get(terminalId)?.taskId ===
      task.id
    ) {
      this.pendingUnixCommandDisplayByTerminal.delete(terminalId)
    }

    const callback = this.onTaskFinishedCallbacks.get(task.id)
    this.onTaskFinishedCallbacks.delete(task.id)
    if (callback && !task.suppressFinishCallback) {
      try {
        callback({
          stdoutDelta: task.output || '',
          history_command_match_id: task.id,
          executionState: 'outcome_unknown',
          ...(task.capture ? { capture: { ...task.capture } } : {}),
          terminalStatus,
          runtimeBoundary: true,
        })
      } catch (error) {
        console.warn(
          `[TerminalService] Command completion callback failed after ambiguous dispatch for ${terminalId}.`,
          error
        )
      }
    }
    this.finishAgentCommandActivity(terminalId, task)
    this.compactFinalizedTask(task)
    this.enforceCommandCaptureRetention()
  }

  private appendActiveTaskOutput(terminalId: string, chunk: string): void {
    if (!chunk) return
    const taskId = this.activeTaskByTerminal.get(terminalId)
    if (!taskId) return
    const task = this.getTaskMap(terminalId)[taskId]
    if (!task || task.status !== 'running') return
    const terminal = this.terminals.get(terminalId)
    if (this.usesPowerShellCommandLifecycle(terminal)) {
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
      this.unverifiedCaptureByTaskId.get(task.id)?.append(chunk)
      return
    }
    task.lastOutputAtMs = Date.now()
    if (task.captureBoundaryState !== 'capturing') {
      if (task.captureBoundaryState === 'awaiting-start') {
        this.unverifiedCaptureByTaskId.get(task.id)?.append(chunk)
      }
      return
    }
    this.getTaskCapture(task.id)?.append(chunk)
    this.syncTaskCaptureMetadata(task)
  }

  private getTaskCapture(taskId: string): CommandTranscriptCapture | undefined {
    return this.captureByTaskId.get(taskId)
  }

  private promoteUnverifiedUnixCapture(
    terminalId: string,
    terminal: TerminalTab | undefined,
    task: CommandTask
  ): void {
    if (this.usesPowerShellCommandLifecycle(terminal)) {
      return
    }
    const pendingCapture = this.unverifiedCaptureByTaskId.get(task.id)
    if (!pendingCapture) {
      return
    }
    this.unverifiedCaptureByTaskId.delete(task.id)
    pendingCapture.seal()
    const pendingMetadata = pendingCapture.getMetadata()
    const capture = this.getTaskCapture(task.id)
    if (!capture) {
      return
    }

    capture.append(
      this.normalizeFinishedTaskOutput(
        terminalId,
        terminal,
        task,
        pendingCapture.getText()
      )
    )
    if (pendingMetadata.state === 'incomplete') {
      capture.markIncomplete(
        pendingMetadata.reason || 'retention_limit',
        pendingMetadata.observedUtf8Bytes
      )
    }
    if (pendingMetadata.terminalControlsObserved) {
      capture.markTerminalControlsObserved()
    }
    this.syncTaskCaptureMetadata(task)
  }

  private syncTaskCaptureMetadata(task: CommandTask): void {
    const capture = this.getTaskCapture(task.id)
    if (!capture) {
      return
    }
    task.capture = capture.getMetadata()
  }

  private finalizeActiveTask(
    terminalId: string,
    options?: {
      exitCode?: number
      outputOverride?: string
      runtimeBoundary?: boolean
      outcomeUnknown?: boolean
      captureUnknownReason?: 'tracking_lost'
    }
  ): void {
    const taskId = this.activeTaskByTerminal.get(terminalId)
    if (!taskId) return
    const task = this.getTaskMap(terminalId)[taskId]
    if (!task || (task.status !== 'running' && task.status !== 'timeout')) return
    const terminal = this.terminals.get(terminalId)
    this.finalizeTaskCapture(terminalId, task, terminal, {
      runtimeBoundary: options?.runtimeBoundary === true,
      outputOverride: options?.outputOverride,
      captureUnknownReason: options?.captureUnknownReason,
    })
    task.output = this.getTaskCapture(task.id)?.getText() ?? ''
    const syntheticCompletionOutput = task.syntheticRawDisplayObserved
      ? task.syntheticSidecarDisplayOutput || ''
      : task.output
    const rawToSidecarSeparator =
      task.syntheticRawDisplayObserved &&
      syntheticCompletionOutput.length > 0 &&
      !task.syntheticRawDisplayEndsWithLineBreak
        ? '\r\n'
        : ''
    const syntheticDisplay =
      terminal && task.displayMode === 'synthetic-transcript'
        ? rawToSidecarSeparator + this.buildSyntheticTaskCompletionDisplay(
            terminalId,
            terminal,
            syntheticCompletionOutput
          )
        : undefined

    task.status = 'finished'
    task.endTime = Date.now()
    task.exitCode = options?.exitCode
    task.runtimeBoundary = options?.runtimeBoundary === true
    task.outcomeUnknown = options?.outcomeUnknown === true
    if (task.outcomeUnknown && !task.terminalStatus) {
      task.terminalStatus =
        'The shell completed the command but did not provide a trustworthy exact exit code.'
    }
    task.endOffset = task.startOffset + task.output.length

    this.stopCommandTrackingWatcher(taskId)
    this.unverifiedCaptureByTaskId.delete(taskId)
    this.runtimeGuardByTaskId.delete(taskId)
    this.activeTaskByTerminal.delete(terminalId)
    this.pendingTaskFinishByTerminal.delete(terminalId)
    const deferredWrites =
      this.deferredWritesUntilTaskFinishByTaskId.get(taskId) || []
    this.deferredWritesUntilTaskFinishByTaskId.delete(taskId)
    if (syntheticDisplay) {
      this.appendSyntheticDisplayData(terminalId, syntheticDisplay)
      task.activityEndOffset = this.getCurrentOffset(terminalId)
    }

    // Hand buffered startup input back to the normal write path before
    // invoking completion callbacks, so callback work cannot overtake it.
    if (!task.runtimeBoundary) {
      this.replayDeferredTerminalWrites(terminalId, deferredWrites)
    }
    this.tryCompleteWindowsManualPromptWatcher(terminalId)

    const callback = this.onTaskFinishedCallbacks.get(taskId)
    if (callback) {
      this.onTaskFinishedCallbacks.delete(taskId)
    }
    if (callback && !task.suppressFinishCallback) {
      const outcomeUnknown =
        task.runtimeBoundary === true || task.outcomeUnknown === true
      callback({
        stdoutDelta: task.output,
        ...(!task.outcomeUnknown && options?.exitCode !== undefined
          ? { exitCode: options.exitCode }
          : {}),
        history_command_match_id: taskId,
        executionState: outcomeUnknown ? 'outcome_unknown' : 'finished',
        ...(task.capture ? { capture: { ...task.capture } } : {}),
        ...(task.terminalStatus ? { terminalStatus: task.terminalStatus } : {}),
        ...(task.runtimeBoundary ? { runtimeBoundary: true } : {})
      })
    }
    this.finishAgentCommandActivity(terminalId, task)
    this.compactFinalizedTask(task)
    this.enforceCommandCaptureRetention()
  }

  private finalizeTaskCapture(
    terminalId: string,
    task: CommandTask,
    terminal: TerminalTab | undefined,
    options: {
      runtimeBoundary: boolean
      outputOverride?: string
      captureUnknownReason?: 'tracking_lost'
    }
  ): void {
    const capture = this.getTaskCapture(task.id)
    if (!capture) {
      return
    }
    this.promoteUnverifiedUnixCapture(terminalId, terminal, task)
    const current = capture.getMetadata()
    if (
      this.usesPowerShellCommandLifecycle(terminal) &&
      this.unverifiedCaptureByTaskId.has(task.id)
    ) {
      const pendingCapture = this.unverifiedCaptureByTaskId.get(task.id)
      this.unverifiedCaptureByTaskId.delete(task.id)
      const hasSidecarOutput = task.capturedOutput !== undefined
      const hasRequestBoundSidecar =
        hasSidecarOutput && task.displayMode === 'synthetic-transcript'
      const rawBoundaryVerified =
        hasRequestBoundSidecar && task.captureBoundaryState === 'sealed'
      if (hasRequestBoundSidecar && !rawBoundaryVerified) {
        pendingCapture?.seal()
      }
      const pendingMetadata = pendingCapture?.getMetadata()
      const pendingText = pendingCapture?.getText() || ''

      if (hasRequestBoundSidecar) {
        capture.append(
          this.normalizeSyntheticWindowsTaskOutput(
            task.capturedOutput || '',
            task,
            { source: 'captured' }
          )
        )
        task.syntheticSidecarDisplayOutput = capture.getText()
        // The request-bound OSC pair excludes dispatcher echo and prompt
        // rendering without content heuristics. Raw bytes inside it can come
        // from Console/Host/TUI paths that bypass PowerShell streams. Preserve
        // their projected text, but never claim process attribution or an
        // ordering relative to the sidecar stream.
        if (rawBoundaryVerified || task.captureBoundaryState === 'capturing') {
          capture.append(pendingText)
        }
      } else {
        capture.append(
          this.normalizeFinishedTaskOutput(
            terminalId,
            terminal,
            task,
            pendingText
          )
        )
      }

      const capturedOutputBytes = hasSidecarOutput
        ? Buffer.byteLength(task.capturedOutput || '', 'utf8')
        : undefined
      const sidecarRetainedBytes =
        task.capturedOutputRetainedUtf8Bytes ?? capturedOutputBytes
      const sidecarObservedLoss =
        sidecarRetainedBytes !== undefined &&
        task.capturedOutputObservedUtf8Bytes !== undefined &&
        sidecarRetainedBytes < task.capturedOutputObservedUtf8Bytes
      const sidecarObservedLossBytes =
        sidecarRetainedBytes !== undefined &&
        task.capturedOutputObservedUtf8Bytes !== undefined
          ? Math.max(
              0,
              task.capturedOutputObservedUtf8Bytes - sidecarRetainedBytes
            )
          : 0
      const pendingObservedLossBytes = pendingMetadata
        ? Math.max(
            0,
            pendingMetadata.observedUtf8Bytes -
              pendingMetadata.retainedUtf8Bytes
          )
        : 0
      // The merged capture has already counted every retained projected byte.
      // Add each source's discarded delta; taking max(sourceObserved) loses
      // information whenever sidecar and request-bound raw capture both hit
      // their independent retention limits.
      const combinedObservedUtf8Bytes =
        capture.getMetadata().observedUtf8Bytes +
        sidecarObservedLossBytes +
        pendingObservedLossBytes
      if (
        !task.capturedOutputCaptureFailed &&
        (task.capturedOutputTruncated || sidecarObservedLoss)
      ) {
        if (capture.getMetadata().state === 'unknown') {
          capture.markUnknown(
            capture.getMetadata().reason || 'tracking_lost',
            combinedObservedUtf8Bytes
          )
        } else {
          capture.markIncomplete(
            'retention_limit',
            combinedObservedUtf8Bytes
          )
        }
      }
      if (task.capturedOutputCaptureFailed) {
        capture.markUnknown('tracking_lost', combinedObservedUtf8Bytes)
      }
      if (pendingMetadata?.state === 'incomplete') {
        if (capture.getMetadata().state === 'unknown') {
          capture.markUnknown(
            capture.getMetadata().reason || 'tracking_lost',
            combinedObservedUtf8Bytes
          )
        } else {
          capture.markIncomplete(
            pendingMetadata.reason || 'retention_limit',
            combinedObservedUtf8Bytes
          )
        }
      }
      if (pendingMetadata?.terminalControlsObserved) {
        capture.markTerminalControlsObserved()
      }
      if (
        hasRequestBoundSidecar &&
        rawBoundaryVerified &&
        (pendingText.length > 0 || pendingMetadata?.terminalControlsObserved) &&
        capture.getMetadata().state !== 'complete' &&
        capture.getMetadata().state !== 'unknown'
      ) {
        capture.markUnknown('projection_ambiguous')
      }
      if (
        hasRequestBoundSidecar &&
        !rawBoundaryVerified &&
        capture.getMetadata().state !== 'complete' &&
        capture.getMetadata().state !== 'unknown'
      ) {
        capture.markUnknown('tracking_lost')
      }
      if (
        !hasSidecarOutput &&
        !options.captureUnknownReason &&
        !options.runtimeBoundary &&
        capture.getMetadata().state === 'in_progress'
      ) {
        // The modern PowerShell prompt hook provides an end marker but no
        // task-bound start marker. Its best-effort transcript is useful, but
        // claiming completeness would overstate what the protocol proves.
        capture.markUnknown('tracking_unavailable')
      }
    } else if (options.outputOverride && current.retainedUtf8Bytes === 0) {
      capture.append(options.outputOverride)
    }

    const afterAppend = capture.getMetadata()
    if (options.captureUnknownReason) {
      capture.markUnknown(options.captureUnknownReason)
    } else if (options.runtimeBoundary) {
      capture.markUnknown('runtime_boundary')
    } else if (
      !this.usesPowerShellCommandLifecycle(terminal) &&
      task.captureBoundaryState !== 'sealed' &&
      afterAppend.state === 'in_progress'
    ) {
      capture.markUnknown('tracking_lost')
    } else {
      capture.seal()
    }
    this.syncTaskCaptureMetadata(task)
  }

  private finishActiveTask(
    terminalId: string,
    exitCode?: number,
    outcomeUnknown = exitCode === undefined
  ): void {
    this.finalizeActiveTask(terminalId, { exitCode, outcomeUnknown })
  }

  private failActiveTaskDueToTrackingLoss(terminalId: string): void {
    const taskId = this.activeTaskByTerminal.get(terminalId)
    if (!taskId) {
      return
    }
    const task = this.getTaskMap(terminalId)[taskId]
    if (!task || task.status !== 'running') {
      return
    }
    this.shellInputStateByTerminal.set(terminalId, 'unknown')
    this.finalizeActiveTask(terminalId, {
      exitCode: -1,
      runtimeBoundary: true,
      captureUnknownReason: 'tracking_lost',
    })
  }

  private markTaskAborted(terminalId: string, taskId: string): void {
    const task = this.getTaskMap(terminalId)[taskId]
    if (!task || task.status !== 'running') return
    const terminal = this.terminals.get(terminalId)
    this.finalizeTaskCapture(terminalId, task, terminal, {
      runtimeBoundary: false,
      captureUnknownReason: 'tracking_lost',
    })
    task.output = this.getTaskCapture(task.id)?.getText() ?? ''
    task.status = 'aborted'
    task.endTime = Date.now()
    task.exitCode = -2
    task.endOffset = task.startOffset + (task.output?.length || 0)
    this.stopCommandTrackingWatcher(taskId)
    this.unverifiedCaptureByTaskId.delete(taskId)
    this.runtimeGuardByTaskId.delete(taskId)
    this.activeTaskByTerminal.delete(terminalId)
    this.tryCompleteWindowsManualPromptWatcher(terminalId)
    this.pendingTaskFinishByTerminal.delete(terminalId)
    this.deferredWritesUntilTaskFinishByTaskId.delete(taskId)
    this.onTaskFinishedCallbacks.delete(taskId)
    this.finishAgentCommandActivity(terminalId, task)
    this.compactFinalizedTask(task)
    this.enforceCommandCaptureRetention()
  }

  private compactFinalizedTask(task: CommandTask): void {
    if (task.status === 'running') return
    const terminalId = this.findTaskTerminalId(task.id)
    if (terminalId) {
      this.persistAgentCommandRecord(terminalId, task)
    }
    task.command = this.takeTaskCommandPreview(task.command, 4096)
    delete task.output
    delete task.wireCommand
    delete task.activityEndOffset
    delete task.completionTracking
    delete task.capturedOutput
    delete task.capturedOutputObservedUtf8Bytes
    delete task.capturedOutputRetainedUtf8Bytes
    delete task.capturedOutputTruncated
    delete task.capturedOutputCaptureFailed
    delete task.syntheticSidecarDisplayOutput
    delete task.syntheticRawDisplayObserved
    delete task.syntheticRawDisplayEndsWithLineBreak
  }

  private takeTaskCommandPreview(command: string, maxUtf8Bytes: number): string {
    const source = String(command || '')
    if (Buffer.byteLength(source, 'utf8') <= maxUtf8Bytes) return source
    const suffix = '… [command preview truncated]'
    const contentBudget = Math.max(
      0,
      maxUtf8Bytes - Buffer.byteLength(suffix, 'utf8')
    )
    let preview = ''
    let retainedBytes = 0
    for (const scalar of source) {
      const scalarBytes = Buffer.byteLength(scalar, 'utf8')
      if (retainedBytes + scalarBytes > contentBudget) break
      preview += scalar
      retainedBytes += scalarBytes
    }
    return `${preview}${suffix}`
  }

  /**
   * Bounds aggregate in-memory transcripts without turning eviction into
   * silent data loss. Active and newest captures are never evicted; older
   * records remain as explicit tombstones for read_command_output.
   */
  private enforceCommandCaptureRetention(): void {
    const candidates: Array<{
      task: CommandTask
      capture: CommandTranscriptCapture
      retainedBytes: number
    }> = []
    let retainedBytes = 0

    const taskStores = [
      ...this.tasksByTerminal.entries(),
      ...this.detachedTasksByTerminal.entries(),
    ] as Array<[string, Record<string, CommandTask>]>
    for (const [terminalId, tasks] of taskStores) {
      const activeTaskId = this.activeTaskByTerminal.get(terminalId)
      for (const task of Object.values(tasks)) {
        if (task.id === activeTaskId || task.status === 'running') {
          continue
        }
        const capture = this.captureByTaskId.get(task.id)
        if (!capture) {
          continue
        }
        const bytes = capture.getMetadata().retainedUtf8Bytes
        retainedBytes += bytes
        candidates.push({ task, capture, retainedBytes: bytes })
      }
    }

    candidates.sort(
      (left, right) =>
        (left.task.endTime || left.task.startTime) -
        (right.task.endTime || right.task.startTime)
    )
    while (
      candidates.length > 1 &&
      (retainedBytes > this.commandCaptureRetentionBudgetBytes ||
        candidates.length > this.commandCaptureRetentionMaxRecords)
    ) {
      const expired = candidates.shift()
      if (!expired) {
        break
      }
      const metadata = expired.capture.getMetadata()
      retainedBytes -= expired.retainedBytes
      this.captureByTaskId.delete(expired.task.id)
      this.unverifiedCaptureByTaskId.delete(expired.task.id)
      this.compactFinalizedTask(expired.task)
      expired.task.command = this.takeTaskCommandPreview(
        expired.task.command,
        1024
      )
      expired.task.capture = {
        state: 'unknown',
        reason: 'record_expired',
        observedUtf8Bytes: metadata.observedUtf8Bytes,
        retainedUtf8Bytes: 0,
        availableLineCount: 0,
        revision: metadata.revision + 1,
        terminalControlsObserved: metadata.terminalControlsObserved,
      }
      const expiredTerminalId = this.findTaskTerminalId(expired.task.id)
      if (expiredTerminalId) {
        this.persistAgentCommandRecord(expiredTerminalId, expired.task)
      }
    }

    const tombstones: Array<{
      terminalId: string
      task: CommandTask
      tasks: Record<string, CommandTask>
      detached: boolean
    }> = []
    for (const [terminalId, tasks] of taskStores) {
      const detached = this.detachedTasksByTerminal.get(terminalId) === tasks
      for (const task of Object.values(tasks)) {
        if (
          task.status !== 'running' &&
          !this.captureByTaskId.has(task.id)
        ) {
          tombstones.push({ terminalId, task, tasks, detached })
        }
      }
    }
    tombstones.sort(
      (left, right) =>
        (left.task.endTime || left.task.startTime) -
        (right.task.endTime || right.task.startTime)
    )
    while (tombstones.length > this.commandHistoryTombstoneMaxRecords) {
      const expired = tombstones.shift()
      if (!expired) break
      delete expired.tasks[expired.task.id]
      this.terminalPersistenceStore?.deleteAgentCommand(
        expired.terminalId,
        expired.task.id,
      )
      this.scheduleHistoryFlush()
      this.unverifiedCaptureByTaskId.delete(expired.task.id)
      this.deferredWritesUntilTaskFinishByTaskId.delete(expired.task.id)
      if (
        expired.detached &&
        Object.keys(expired.tasks).length === 0 &&
        this.detachedTasksByTerminal.get(expired.terminalId) === expired.tasks
      ) {
        this.detachedTasksByTerminal.delete(expired.terminalId)
      }
    }
  }

  private stripEchoedCommand(output: string, command: string): string {
    if (!output) return output
    const lines = output.split(/\r?\n/)
    if (lines.length === 0) return output
    if (lines[0].includes(command)) {
      return lines.slice(1).join('\n').trimEnd()
    }
    return output.trimEnd()
  }

  private stripEchoedCommands(output: string, ...commands: Array<string | undefined>): string {
    return commands
      .filter((command): command is string => Boolean(command))
      .reduce((current, command) => this.stripEchoedCommand(current, command), output)
  }

  private normalizeFinishedTaskOutput(
    terminalId: string,
    terminal: TerminalTab | undefined,
    task: CommandTask,
    output: string
  ): string {
    const stripped = this.stripEchoedCommands(
      stripGyShellOscMarkers(output),
      task.command,
      task.wireCommand
    )
    if (this.usesPowerShellCommandLifecycle(terminal)) {
      return this.normalizeWindowsTaskOutput(terminalId, stripped, task)
    }
    return stripped.trimEnd()
  }

  private normalizeSyntheticWindowsTaskOutput(
    output: string,
    task: CommandTask,
    options?: { source?: 'captured' | 'raw' }
  ): string {
    if (!output) {
      return ''
    }

    if (options?.source === 'captured') {
      // Sidecar output is the authoritative command transcript. Feed it
      // unchanged into CommandTranscriptCapture so whitespace, blank lines,
      // carriage returns, and control-sequence metadata share one projector.
      return output
    }

    const logicalLineOutput = output.replace(/\x1b\[(\d+);(\d+)H/g, (_match, _row, col) =>
      String(col) === '1' ? '\n' : ''
    )

    const cleanedLines: string[] = []
    let previousWasBlank = false

    for (const rawLine of logicalLineOutput.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n')) {
      const withoutAnsi = stripTerminalControlSequences(rawLine)
      const normalizedLine = withoutAnsi.replace(/[ \t]+$/g, '')
      if (!normalizedLine.trim()) {
        if (cleanedLines.length > 0 && !previousWasBlank) {
          cleanedLines.push('')
          previousWasBlank = true
        }
        continue
      }

      if (WINDOWS_PROMPT_ONLY_PATTERN.test(normalizedLine.trim())) {
        continue
      }

      const withoutPrompt = normalizedLine.replace(WINDOWS_PROMPT_PREFIX_PATTERN, '')
      const strippedEcho =
        this.stripSyntheticCommandEchoPrefix(withoutPrompt, task.command) ??
        this.stripSyntheticCommandEchoPrefix(withoutPrompt, task.wireCommand)
      const effectiveLine = strippedEcho !== null ? strippedEcho : withoutPrompt
      if (!effectiveLine.trim()) {
        continue
      }
      if (this.isWindowsSyntheticProgressLine(effectiveLine, task)) {
        continue
      }
      if (this.isWindowsSshNoiseLine(effectiveLine.trim(), task)) {
        continue
      }

      cleanedLines.push(effectiveLine.replace(/[ \t]+$/g, ''))
      previousWasBlank = false
    }

    while (cleanedLines[0] === '') {
      cleanedLines.shift()
    }
    while (cleanedLines[cleanedLines.length - 1] === '') {
      cleanedLines.pop()
    }

    return cleanedLines.join('\n')
  }

  private stripSyntheticCommandEchoPrefix(
    line: string,
    command: string | undefined
  ): string | null {
    if (!command) {
      return null
    }
    const trimmedLine = line.trimStart()
    if (!trimmedLine.startsWith(command)) {
      return null
    }
    return trimmedLine.slice(command.length)
  }

  private isWindowsSyntheticProgressLine(line: string, task: CommandTask): boolean {
    const trimmed = line.trim()
    if (!trimmed) {
      return false
    }
    if (/^(?:PS>?|PS:?)$/i.test(trimmed)) {
      return true
    }
    if (/(正在加载|loading\s)/i.test(trimmed)) {
      return true
    }
    const commandHead = (task.command || '').split(/[|\s]/).find(Boolean)
    if (!commandHead) {
      return Boolean(task.command && trimmed.length >= 12 && task.command.includes(trimmed))
    }
    return (
      (trimmed.startsWith(commandHead) && trimmed.length <= commandHead.length + 24) ||
      Boolean(task.command && trimmed.length >= 12 && task.command.includes(trimmed))
    )
  }

  private shouldStripTrailingWindowsPromptLine(
    terminalId: string,
    cleanedLines: string[],
    rawOutput: string
  ): boolean {
    const trailingLine = cleanedLines[cleanedLines.length - 1]?.trim()
    if (!trailingLine || !WINDOWS_PROMPT_ONLY_PATTERN.test(trailingLine)) {
      return false
    }

    if (cleanedLines.length > 1) {
      return true
    }

    const visiblePromptLine = this.getVisibleWindowsPromptLine(terminalId)?.trim()
    if (visiblePromptLine && trailingLine !== visiblePromptLine) {
      return false
    }

    if (!visiblePromptLine) {
      const cwd = (this.getCwd(terminalId) || '').replace(/\//g, '\\').trim()
      if (cwd) {
        const expectedPowerShellPrompt = `PS ${cwd}>`
        const expectedCmdPrompt = `${cwd}>`
        if (trailingLine !== expectedPowerShellPrompt && trailingLine !== expectedCmdPrompt) {
          return false
        }
      }
    }

    return /[\r\n]/.test(rawOutput)
  }

  private normalizeWindowsTaskOutput(
    terminalId: string,
    output: string,
    task: CommandTask
  ): string {
    if (!output) return ''

    const cleanedLines: string[] = []
    let previousWasBlank = false

    for (const rawLine of output.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n')) {
      const withoutAnsi = stripTerminalControlSequences(rawLine)
      if (!withoutAnsi) {
        continue
      }

      const normalizedLine = withoutAnsi.replace(/[ \t]+$/g, '')
      const trimmedLine = normalizedLine.trim()
      const lineWithoutPrompt = normalizedLine.replace(WINDOWS_PROMPT_PREFIX_PATTERN, '')
      const trimmedWithoutPrompt = lineWithoutPrompt.trim()
      if (
        !trimmedLine ||
        this.isWindowsSshNoiseLine(trimmedWithoutPrompt, task)
      ) {
        if (!trimmedLine) {
          if (cleanedLines.length > 0 && !previousWasBlank) {
            cleanedLines.push('')
            previousWasBlank = true
          }
        }
        continue
      }

      cleanedLines.push(normalizedLine)
      previousWasBlank = false
    }

    while (cleanedLines[0] === '') {
      cleanedLines.shift()
    }
    while (cleanedLines[cleanedLines.length - 1] === '') {
      cleanedLines.pop()
    }
    if (this.shouldStripTrailingWindowsPromptLine(terminalId, cleanedLines, output)) {
      cleanedLines.pop()
    }
    while (cleanedLines[cleanedLines.length - 1] === '') {
      cleanedLines.pop()
    }

    return cleanedLines.join('\n')
  }

  private isWindowsSshNoiseLine(line: string, task: CommandTask): boolean {
    if (!line) return false
    if (task.command && this.isEchoedCommandLine(line, task.command)) return true
    if (task.wireCommand && this.isEchoedCommandLine(line, task.wireCommand)) return true
    return false
  }

  private isEchoedCommandLine(line: string, command: string): boolean {
    const normalizedLine = this.normalizeCommandEchoComparison(line)
    const normalizedCommand = this.normalizeCommandEchoComparison(command)
    if (!normalizedLine || !normalizedCommand) {
      return false
    }

    return (
      normalizedLine === normalizedCommand ||
      normalizedLine.startsWith(`${normalizedCommand} `) ||
      normalizedLine.startsWith(`${normalizedCommand};`)
    )
  }

  private normalizeCommandEchoComparison(value: string): string {
    return value.replace(/\s+/g, ' ').trim()
  }

  private sendToRenderer(channel: string, data: unknown): boolean {
    if (!this.rawEventPublisher) {
      console.warn(`[TerminalService] Missing rawEventPublisher, dropped event: ${channel}`)
      return false
    }
    try {
      this.rawEventPublisher(channel, data)
      return true
    } catch (error) {
      console.warn(
        `[TerminalService] raw event publisher failed for ${channel}:`,
        error
      )
      return false
    }
  }
}
