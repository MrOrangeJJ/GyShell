import type { CommandCaptureState, CommandExecutionState } from './commandOutput'

/**
 * Answers of the gateway operations that exist for clients which act on their own, such as the `gyll` CLI. The backend
 * builds them and the CLI prints them. They carry no credentials, no message previews, and no connection advice that
 * only the user may follow.
 */

/** Which GyShell a client is talking to. */
export interface GatewayInstanceDescription {
  version: string
  hostname: string
  platform: string
  dataDir: string
}

export interface RunningCommandDescription {
  /** Only a command that was started as one has an id; what a person typed has none. */
  commandId?: string
  command?: string
  intent?: string
  startedAt: number
  by: 'user' | 'gyshell-agent' | 'external'
}

/**
 * `idle`: a command can start. `busy`: something runs, or the shell is not at its prompt. `untracked`: the shell cannot
 * report commands; only input and the screen work.
 */
export type TerminalTabState =
  | 'idle'
  | 'busy'
  | 'untracked'
  | 'initializing'
  | 'disconnected'

export interface TerminalTabDescription {
  id: string
  title: string
  type: string
  /** `user@host:port` of an SSH tab, and ` via ` the jump host (`user@host:port`) or proxy (`type://host:port`). */
  host?: string
  /** The saved connection it belongs to. Several can have one address; left out where it cannot be known. */
  connection?: { id: string; name: string }
  os?: 'unix' | 'windows'
  shell?: 'unix' | 'powershell'
  state: TerminalTabState
  cwd?: string
  running?: RunningCommandDescription
  /** Text stands at the prompt that was typed and not sent. A command would be added to it, so none can start. */
  unsentInput?: boolean
  /** Only for a disconnected tab. */
  reconnectable?: boolean
  /** Why it is not connected yet, or not any more. */
  connectionNote?: string
}

export interface SavedConnectionDescription {
  id: string
  name: string
  host: string
}

export interface CommandReportOutputPart {
  text: string
  fromLine: number
  fromByte: number
}

/** Lines and bytes are counted in the whole output, also where a part of it is not kept. */
export interface OutputRange {
  fromLine: number
  toLine: number
  fromByte: number
  bytes: number
}

export interface CommandReport {
  commandId: string
  terminalId: string
  /** The command's beginning, on one line. */
  command: string
  state: CommandExecutionState
  exitCode?: number
  /** What GyShell knows about an end that was not the command's own. */
  note?: string
  startedAt: number
  endedAt?: number
  /** It ran in a subshell, so its directory and variables are gone. */
  isolated?: boolean
  untilMatched?: boolean
  /** It has been silent while the screen looks like a question or a full-screen program. */
  waitingForInput?: { line: string; fullScreen: boolean }
  output: {
    parts: CommandReportOutputPart[]
    omitted?: OutputRange
    /** Of what was asked for, the part in the middle of a long output that GyShell has not kept. */
    lost?: OutputRange
    totalLines: number
    totalBytes: number
    nextLine: number
  }
  capture: {
    state: CommandCaptureState
    /** Bytes GyShell saw but did not keep. */
    lostBytes: number
    /** The record is so old that only its outcome is left. */
    expired: boolean
  }
}

export interface CommandHistoryEntry extends RunningCommandDescription {
  status: 'running' | 'succeeded' | 'failed' | 'aborted' | 'outcome-unknown'
  exitCode?: number
  endedAt?: number
}

export interface TerminalScreenReport {
  text: string
  state: TerminalTabState
  fullScreen: boolean
  /** Text stands at the prompt that was typed and not sent: this one, or the whole line where the prompt's end is not known. */
  unsentInput?: boolean
  unsentText?: string
  /** Set when a pattern or idleness was waited for. */
  reached?: boolean
}

/** What input led to: more output of the command it was for, or else the screen. */
export interface TerminalInputReport {
  report?: CommandReport
  screen?: TerminalScreenReport
}

export interface PendingApprovalDescription {
  approvalId: string
  sessionId: string
  command: string
  toolName: string
  askedAt: number
  /** Without an answer by then, the command is refused. */
  expiresAt: number
}

/** What an agent did in a run, apart from what it says about it. */
export interface AgentRunActivity {
  /** Commands that were started. */
  commands: number
  /** Of those: ended with an exit code other than 0. */
  failedCommands: number
  /** Of those: still running, or ended without a known result. */
  openCommands: number
  /** Commands that were not started: blocked by a rule, refused, or not allowed in time. */
  refusedCommands: number
  /** Files it changed with its own tools; what its commands changed is not known. */
  changedFiles: number
}

export interface AgentRunReport {
  sessionId: string
  title: string
  /**
   * `stopped`: ended by the user or a client before the agent was done. `unknown`: GyShell has been restarted since, so
   * the reply may not be the last word.
   */
  state: 'completed' | 'failed' | 'stopped' | 'unknown' | 'running' | 'approval'
  /** The agent's last text of this run; while it runs, what it said so far. */
  reply?: string
  error?: string
  approvals: PendingApprovalDescription[]
  activity: AgentRunActivity
}

export interface TextEdit {
  oldText: string
  newText: string
  replaceAll?: boolean
  /** The old text is whole lines: it is found only where a line starts. */
  wholeLines?: boolean
}

export interface TextEditReport {
  path: string
  replacements: number
  diff: string
}
