import type { OutputGap } from '../commands/outputGap'
import type {
  CommandResult,
  CommandTask,
  ConnectionType,
  TerminalBackend,
  TerminalFileSystemBackend,
  TerminalTab,
} from '../../../types'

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
  /**
   * 0-based lines of `output` that a carriage return replaced on the screen (a
   * progress bar), as [first, end) ranges. Known while GyShell runs.
   */
  overwrittenLines: ReadonlyArray<readonly [number, number]>
  /** What is missing in the middle of a long output. */
  gap?: OutputGap
  /** The last line may still be replaced, so a reader has to read it again. */
  lastLineIsOpen: boolean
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

export interface TerminalMetadataAccessOptions {
  /** Require an active filesystem-capable runtime before reading metadata. */
  filesystem?: boolean
}

export interface TerminalIdentityAccessOptions {
  /** Require an active filesystem-capable runtime before resolving identity. */
  requireActive?: boolean
}

export interface RestoreTerminalResult {
  restored: string[]
  failed: Array<{ id: string; reason: string }>
}
