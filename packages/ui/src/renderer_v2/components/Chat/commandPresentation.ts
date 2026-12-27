import {
  parseCommandOutputContractV1,
  type CommandOutputContractV1,
} from '@gyshell/shared'
import type { ChatMessage } from '../../stores/ChatStore'
import { formatElapsedTime } from '../Terminal/terminalActivityModel'
import type { TerminalCommandTarget } from '../../lib/terminalCommandTarget'
import type { en } from '../../translations/en'

/**
 * What a chat row says about a command, for both chat modes: its state, whether output is missing, and the words for
 * them. A state that is normal (finished, all output there) has no words in a closed row; one that matters always has.
 */

export type ToolCallLabels = (typeof en)['chat']['toolCalls']

export type ToolCallTone = 'neutral' | 'warning' | 'error'

export type CommandState = keyof ToolCallLabels['states']

export interface CommandPresentation {
  state: CommandState
  /** The shell's exit code; absent for a command that has none (still running, stopped, never run). */
  exitCode?: number
  outputIssue?: keyof ToolCallLabels['outputIssues']
  tone: ToolCallTone
  isRunning: boolean
}

const NEVER_STARTED: ReadonlySet<CommandState> = new Set([
  'blocked',
  'denied',
  'expired',
  'not-run',
])

/** Lifecycle codes the backend sends where a command has no exit code of its own. */
const CONTINUES_IN_BACKGROUND = -3
const NO_EXIT_CODE = -1

const TONE_BY_STATE: Record<CommandState, ToolCallTone> = {
  running: 'neutral',
  background: 'neutral',
  finished: 'neutral',
  failed: 'error',
  stopped: 'warning',
  unknown: 'warning',
  blocked: 'error',
  denied: 'error',
  expired: 'error',
  'not-run': 'error',
}

/**
 * A command that ended without a contract never reached the shell, or is a row of an earlier version. The message the
 * backend put in place of the output says which.
 */
const stateFromOutputText = (output: string): CommandState => {
  if (output.startsWith('Command blocked by policy:')) return 'blocked'
  if (output.startsWith('User rejected command:')) return 'denied'
  if (output.startsWith('Approval request expired:')) return 'expired'
  if (output.startsWith('Error: There is a running exec_command'))
    return 'not-run'
  if (output.trimEnd().endsWith('[Session closed before command finished]')) {
    return 'unknown'
  }
  return 'failed'
}

const resolveOutputIssue = (
  contract: CommandOutputContractV1,
): CommandPresentation['outputIssue'] => {
  if (contract.capture.state === 'incomplete') return 'incomplete'
  if (contract.capture.state !== 'unknown') return undefined
  return contract.capture.reason === 'record_expired' &&
    contract.presentation.state === 'excerpt'
    ? 'excerpt'
    : 'unknown'
}

const resolveContractState = (
  contract: CommandOutputContractV1,
  isNowait: boolean,
): CommandState => {
  switch (contract.executionState) {
    case 'running':
      return isNowait ? 'background' : 'running'
    case 'finished':
      return contract.exitCode ? 'failed' : 'finished'
    case 'aborted':
      return 'stopped'
    case 'outcome_unknown':
      return 'unknown'
  }
}

/** The command's result as the backend describes it; absent until the first result, and in rows of earlier versions. */
const readContract = (
  message: ChatMessage,
): CommandOutputContractV1 | undefined =>
  parseCommandOutputContractV1(message.metadata?.commandOutput)

/** Whether the row tells about a command: exec_command itself, or a tool call that read a command's output. */
export const describesCommand = (message: ChatMessage): boolean =>
  message.type === 'command' || readContract(message) !== undefined

export const getCommandPresentation = (
  message: ChatMessage,
): CommandPresentation => {
  const isNowait = message.metadata?.isNowait === true
  const contract = readContract(message)
  if (contract) {
    const state = resolveContractState(contract, isNowait)
    const outputIssue = resolveOutputIssue(contract)
    const tone = TONE_BY_STATE[state]
    return {
      state,
      ...(typeof contract.exitCode === 'number'
        ? { exitCode: contract.exitCode }
        : {}),
      ...(outputIssue ? { outputIssue } : {}),
      tone: tone === 'neutral' && outputIssue ? 'warning' : tone,
      isRunning: contract.executionState === 'running',
    }
  }

  const exitCode = message.metadata?.exitCode
  if (message.streaming) {
    return {
      state: isNowait ? 'background' : 'running',
      tone: 'neutral',
      isRunning: true,
    }
  }
  if (
    isNowait &&
    (exitCode === undefined || exitCode === CONTINUES_IN_BACKGROUND)
  ) {
    return { state: 'background', tone: 'neutral', isRunning: false }
  }
  if (exitCode === undefined) {
    // its run was interrupted before the command's result came in
    return { state: 'unknown', tone: TONE_BY_STATE.unknown, isRunning: false }
  }
  if (exitCode === 0) {
    return { state: 'finished', exitCode, tone: 'neutral', isRunning: false }
  }
  const state =
    exitCode === NO_EXIT_CODE
      ? stateFromOutputText(message.metadata?.output || '')
      : 'failed'
  return {
    state,
    ...(exitCode === NO_EXIT_CODE ? {} : { exitCode }),
    tone: TONE_BY_STATE[state],
    isRunning: false,
  }
}

/** The state in words: the exit code where there is one. */
export const commandStateLabel = (
  { state, exitCode }: CommandPresentation,
  labels: ToolCallLabels,
): string =>
  exitCode !== undefined && (state === 'failed' || state === 'finished')
    ? labels.exitCode(exitCode)
    : labels.states[state]

/** What a closed row has to say: nothing for a command that finished normally with all its output. */
export const commandStatusNote = (
  presentation: CommandPresentation,
  labels: ToolCallLabels,
): string => {
  const { state, outputIssue } = presentation
  return [
    state === 'finished' ? '' : commandStateLabel(presentation, labels),
    // an unknown outcome already says that its output cannot be relied on
    outputIssue && state !== 'unknown' ? labels.outputIssues[outputIssue] : '',
  ]
    .filter(Boolean)
    .join(' · ')
}

/** Everything known about a command's end and its output, for an opened row and for tooltips. */
export const describeCommandResult = (
  message: ChatMessage,
  labels: ToolCallLabels,
): string => {
  const presentation = getCommandPresentation(message)
  const parts = [commandStateLabel(presentation, labels)]
  const { durationMs } = message.metadata || {}
  if (durationMs !== undefined) parts.push(formatElapsedTime(durationMs))
  const contract = readContract(message)
  if (contract) {
    const { capture } = contract
    const details = [
      capture.reason ? labels.captureReasons[capture.reason] : '',
      capture.observedUtf8Bytes !== capture.retainedUtf8Bytes
        ? labels.retainedBytes(
            capture.retainedUtf8Bytes,
            capture.observedUtf8Bytes,
          )
        : '',
      capture.terminalControlsObserved ? labels.terminalControls : '',
    ].filter(Boolean)
    parts.push(
      `${labels.capture[capture.state]}${details.length > 0 ? ` (${details.join('; ')})` : ''}`,
    )
    const { state } = contract.presentation
    parts.push(
      state === 'none' && contract.executionState === 'running'
        ? labels.presentation.noneYet
        : labels.presentation[state],
    )
  }
  return parts.join(' · ')
}

/** How long the command took, in a closed row: only when it is worth a word. */
export const commandDurationNote = (message: ChatMessage): string => {
  const { durationMs } = message.metadata || {}
  return durationMs !== undefined && durationMs >= 1000
    ? formatElapsedTime(durationMs)
    : ''
}

/** Null for a row that is no command in a terminal: never run, not a command, or stored without its terminal. */
export const getCommandTerminalTarget = (
  message: ChatMessage,
): TerminalCommandTarget | null => {
  const contract = readContract(message)
  if (contract) {
    return {
      terminalId: contract.terminalId,
      command: { activityId: contract.historyCommandMatchId },
    }
  }
  const terminalId = message.metadata?.terminalId
  if (message.type !== 'command' || !terminalId || !message.backendMessageId) {
    return null
  }
  const { state } = getCommandPresentation(message)
  if (NEVER_STARTED.has(state)) return null
  return { terminalId, command: { messageId: message.backendMessageId } }
}

/** Lines of output a closed card shows, one row each. A longer output gives one of them to the fold line. */
export const OUTPUT_PREVIEW_ROWS = 4

export interface OutputPreview {
  lines: string[]
  /** Lines above the ones shown. */
  hiddenCount: number
}

export const resolveOutputPreviewRows = (
  lineCount: number,
): { shown: number; hidden: number } =>
  lineCount <= OUTPUT_PREVIEW_ROWS
    ? { shown: lineCount, hidden: 0 }
    : {
        shown: OUTPUT_PREVIEW_ROWS - 1,
        hidden: lineCount - (OUTPUT_PREVIEW_ROWS - 1),
      }

/** Marks around the terminal text in a tool result, made for the model. */
const TERMINAL_CONTENT_TAG = /^<\/?terminal_content>$/

/**
 * The end of an output, where results and errors are. Blank lines are left out: they say nothing in so little room,
 * and the row height follows from the number of lines alone (chatRowHeightEstimate.ts).
 */
export const previewOutput = (output: string): OutputPreview => {
  const lines = output
    .split('\n')
    .filter((line) => /\S/.test(line) && !TERMINAL_CONTENT_TAG.test(line))
  const { shown, hidden } = resolveOutputPreviewRows(lines.length)
  return { lines: shown > 0 ? lines.slice(-shown) : [], hiddenCount: hidden }
}

/**
 * Lines the command printed, where the chat has only an excerpt of them: the lines left out of a closed card are then
 * counted from this, not from the excerpt.
 */
export const getExcerptedLineCount = (
  message: ChatMessage,
): number | undefined => {
  const contract = readContract(message)
  return contract?.presentation.state === 'excerpt' &&
    contract.capture.availableLineCount > 0
    ? contract.capture.availableLineCount
    : undefined
}
