import { extractCommandOutputDisplayText } from '@gyshell/shared'
import type { ChatMessage } from '../../stores/ChatStore'
import {
  commandStatusNote,
  describeCommandResult,
  describesCommand,
  getCommandPresentation,
  type ToolCallLabels,
  type ToolCallTone,
} from './commandPresentation'

export type SeamlessStepDetailKind = 'input' | 'output' | 'diff'
export type SeamlessDiffLineTone =
  | 'addition'
  | 'removal'
  | 'metadata'
  | 'context'

export interface SeamlessStepDetail {
  key: string
  label: keyof ToolCallLabels['details']
  content: string
  kind: SeamlessStepDetailKind
  truncated: boolean
}

export interface SeamlessStepPresentation {
  title: string
  subtitle?: string
  summary: string
  fullSummary: string
  meta?: string
  /** Everything known about a command's end and its output, shown in the opened step. */
  result?: string
  tone: ToolCallTone
  details: SeamlessStepDetail[]
}

export const SEAMLESS_DETAIL_PREVIEW_LIMIT = 12_000

export const isSeamlessGroupRunning = (
  messages: readonly ChatMessage[],
): boolean =>
  messages.some(
    (message) =>
      message.streaming === true ||
      (message.type === 'command' &&
        message.metadata?.commandOutput?.executionState === 'running'),
  )

const MAX_SUMMARY_LENGTH = 96
const MAX_INLINE_VALUE_LENGTH = 44
/** Room for the word before a file's path ("Edited · "), whatever the language. */
const MAX_FILE_ACTION_LENGTH = 14
const TOOL_FAILURE_OUTPUT_PATTERN =
  /^(?:error(?:\s|:)|parameter validation error\b|command blocked by policy\b|user rejected command\b|approval request expired\b|failed to\b|this call was blocked\b)/i

const compactWhitespace = (value: unknown): string =>
  String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim()

const isHighSurrogate = (codeUnit: number): boolean =>
  codeUnit >= 0xd800 && codeUnit <= 0xdbff

const isLowSurrogate = (codeUnit: number): boolean =>
  codeUnit >= 0xdc00 && codeUnit <= 0xdfff

export const sliceFromStartAtUnicodeBoundary = (
  value: string,
  maxCodeUnits: number,
): string => {
  let end = Math.min(value.length, Math.max(0, maxCodeUnits))
  if (
    end > 0 &&
    end < value.length &&
    isHighSurrogate(value.charCodeAt(end - 1)) &&
    isLowSurrogate(value.charCodeAt(end))
  ) {
    end -= 1
  }
  return value.slice(0, end)
}

const sliceFromEndAtUnicodeBoundary = (
  value: string,
  maxCodeUnits: number,
): string => {
  let start = Math.max(0, value.length - Math.max(0, maxCodeUnits))
  if (
    start > 0 &&
    start < value.length &&
    isHighSurrogate(value.charCodeAt(start - 1)) &&
    isLowSurrogate(value.charCodeAt(start))
  ) {
    start += 1
  }
  return value.slice(start)
}

const UI_PREVIEW_OMISSION_MARKER =
  '\n\n[UI preview omitted middle content; showing beginning and end.]\n\n'

const createBoundedDetailPreview = (content: string): string => {
  if (content.length <= SEAMLESS_DETAIL_PREVIEW_LIMIT) return content

  const availableCodeUnits = Math.max(
    0,
    SEAMLESS_DETAIL_PREVIEW_LIMIT - UI_PREVIEW_OMISSION_MARKER.length,
  )
  const headBudget = Math.ceil(availableCodeUnits / 2)
  const tailBudget = Math.floor(availableCodeUnits / 2)
  return `${sliceFromStartAtUnicodeBoundary(content, headBudget)}${UI_PREVIEW_OMISSION_MARKER}${sliceFromEndAtUnicodeBoundary(content, tailBudget)}`
}

const truncate = (value: string, maxLength: number): string => {
  if (value.length <= maxLength) return value
  return `${sliceFromStartAtUnicodeBoundary(value, maxLength - 1).trimEnd()}…`
}

const cleanHint = (value: unknown): string =>
  compactWhitespace(value).replace(/(?:\.{3}|…)\s*$/, '')

const formatInlineValue = (value: unknown): string => {
  if (value === null) return 'null'
  if (typeof value === 'string') {
    return truncate(compactWhitespace(value), MAX_INLINE_VALUE_LENGTH)
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value)
  }
  if (Array.isArray(value)) {
    return value.length === 0 ? '[]' : `[${value.length} items]`
  }
  if (typeof value === 'object') return '{…}'
  return truncate(compactWhitespace(value), MAX_INLINE_VALUE_LENGTH)
}

const formatToolInput = (
  rawInput: string,
): { inline: string; detail: string } => {
  const normalized = rawInput.trim()
  if (!normalized) return { inline: '', detail: '' }
  if (normalized.length > SEAMLESS_DETAIL_PREVIEW_LIMIT) {
    return {
      inline: truncate(
        compactWhitespace(
          normalized.slice(0, SEAMLESS_DETAIL_PREVIEW_LIMIT),
        ),
        MAX_SUMMARY_LENGTH,
      ),
      detail: normalized,
    }
  }

  try {
    const parsed = JSON.parse(normalized) as unknown
    const detail = JSON.stringify(parsed, null, 2) ?? normalized
    if (!parsed || Array.isArray(parsed) || typeof parsed !== 'object') {
      return {
        inline: truncate(formatInlineValue(parsed), MAX_SUMMARY_LENGTH),
        detail,
      }
    }

    const inlineParts: string[] = []
    for (const key in parsed) {
      if (!Object.prototype.hasOwnProperty.call(parsed, key)) continue
      inlineParts.push(
        `${key}: ${formatInlineValue((parsed as Record<string, unknown>)[key])}`,
      )
      if (inlineParts.length === 2) break
    }
    const inline = inlineParts.join(' · ')
    return { inline, detail }
  } catch {
    return {
      inline: truncate(compactWhitespace(normalized), MAX_SUMMARY_LENGTH),
      detail: normalized,
    }
  }
}

const createDetail = (
  key: string,
  label: SeamlessStepDetail['label'],
  rawContent: unknown,
  kind: SeamlessStepDetailKind,
): SeamlessStepDetail | null => {
  const content = String(rawContent ?? '')
  if (!content.trim()) return null
  const truncated = content.length > SEAMLESS_DETAIL_PREVIEW_LIMIT
  return {
    key,
    label,
    content: createBoundedDetailPreview(content),
    kind,
    truncated,
  }
}

const appendDetail = (
  details: SeamlessStepDetail[],
  detail: SeamlessStepDetail | null,
  duplicateCandidates: readonly string[] = [],
): void => {
  if (!detail) return
  const isDuplicate = duplicateCandidates.some(
    (candidate) => candidate === detail.content,
  )
  if (!isDuplicate) details.push(detail)
}

const isDiffFileHeader = (line: string, marker: '+++' | '---'): boolean =>
  line.startsWith(`${marker} `) ||
  line.startsWith(`${marker}\t`)

export const getSeamlessDiffLineTone = (
  line: string,
): SeamlessDiffLineTone => {
  if (line.startsWith('+') && !isDiffFileHeader(line, '+++')) {
    return 'addition'
  }
  if (line.startsWith('-') && !isDiffFileHeader(line, '---')) {
    return 'removal'
  }
  if (
    line.startsWith('@@') ||
    line.startsWith('diff ') ||
    line.startsWith('index ') ||
    isDiffFileHeader(line, '+++') ||
    isDiffFileHeader(line, '---')
  ) {
    return 'metadata'
  }
  return 'context'
}

const getDiffSummary = (diff: string): string | undefined => {
  let added = 0
  let removed = 0
  diff.split('\n').forEach((line) => {
    const tone = getSeamlessDiffLineTone(line)
    if (tone === 'addition') added += 1
    if (tone === 'removal') removed += 1
  })
  return added || removed ? `+${added} / −${removed}` : undefined
}

const joinSummary = (...parts: Array<string | undefined>): string =>
  parts.filter((part): part is string => !!part).join(' · ')

export const getSeamlessStepTone = (
  message: ChatMessage,
): ToolCallTone => {
  if (message.type === 'command') return getCommandPresentation(message).tone
  if (message.type === 'file_edit') {
    return message.metadata?.action === 'error' ? 'error' : 'neutral'
  }

  let tone: ToolCallTone = 'neutral'
  const explicitLevel = message.metadata?.subToolLevel
  if (explicitLevel === 'error') {
    tone = 'error'
  } else if (explicitLevel === 'warning') {
    tone = 'warning'
  } else {
    const output = String(message.metadata?.output ?? '').trimStart()
    if (TOOL_FAILURE_OUTPUT_PATTERN.test(output)) {
      tone = 'error'
    } else if (output.length <= SEAMLESS_DETAIL_PREVIEW_LIMIT) {
      try {
        const structured = JSON.parse(output) as unknown
        if (structured && !Array.isArray(structured) && typeof structured === 'object') {
          const result = structured as Record<string, unknown>
          const status = compactWhitespace(result.status).toLowerCase()
          if (
            ['error', 'failed', 'failure', 'denied', 'blocked'].includes(status) ||
            result.ok === false ||
            result.success === false
          ) {
            tone = 'error'
          }
        }
      } catch {
        // Plain-text tool output is expected; the prefix check above handles it.
      }
    }
  }

  const commandOutputTone =
    message.type === 'tool_call' && describesCommand(message)
      ? getCommandPresentation(message).tone
      : undefined
  if (tone === 'error' || commandOutputTone === 'error') return 'error'
  if (tone === 'warning' || commandOutputTone === 'warning') return 'warning'
  return 'neutral'
}

/** The step's title and parameters, before they are cut to one line. */
const describeStep = (
  message: ChatMessage,
  labels: ToolCallLabels,
): { title: string; subtitle?: string; tooltip?: string } => {
  if (message.type === 'command') {
    const command = compactWhitespace(message.content) || labels.details.command
    const intent = compactWhitespace(message.metadata?.intent)
    const tabName = compactWhitespace(message.metadata?.tabName)
    // the command itself is one click away; a row without an intent (an older chat) shows it instead
    return {
      title: intent || `$ ${command}`,
      tooltip: joinSummary(
        intent || undefined,
        `$ ${command}`,
        tabName ? labels.onTab(tabName) : undefined,
      ),
    }
  }
  if (message.type === 'tool_call') {
    return {
      title: compactWhitespace(message.metadata?.toolName) || labels.toolCall,
      subtitle: formatToolInput(String(message.content || '')).inline || undefined,
    }
  }
  if (message.type === 'file_edit') {
    return {
      title: labels.fileActions[message.metadata?.action || 'edited'],
      subtitle:
        compactWhitespace(message.metadata?.filePath || message.content) ||
        labels.unknownFile,
    }
  }
  return {
    title:
      compactWhitespace(message.metadata?.subToolTitle || message.content) ||
      labels.activity,
    subtitle: cleanHint(message.metadata?.subToolHint) || undefined,
  }
}

/** What an opened step shows. Independent of the language: a detail names its label. */
export const buildSeamlessStepDetails = (
  message: ChatMessage,
): SeamlessStepDetail[] => {
  const details: SeamlessStepDetail[] = []

  if (message.type === 'command') {
    const rawCommand = String(message.content ?? '')
    const command = compactWhitespace(rawCommand)
    const isWholeInSummary =
      !compactWhitespace(message.metadata?.intent) &&
      rawCommand.trim() === command &&
      command.length + 2 <= MAX_SUMMARY_LENGTH
    if (!isWholeInSummary) {
      appendDetail(details, createDetail('input', 'command', rawCommand, 'input'))
    }
    appendDetail(
      details,
      createDetail(
        'output',
        'output',
        extractCommandOutputDisplayText(message.metadata?.output || ''),
        'output',
      ),
      isWholeInSummary ? [command, `$ ${command}`] : [],
    )
    return details
  }

  if (message.type === 'tool_call') {
    const title = compactWhitespace(message.metadata?.toolName)
    const input = formatToolInput(String(message.content || ''))
    appendDetail(details, createDetail('input', 'input', input.detail, 'input'), [
      title,
    ])
    appendDetail(
      details,
      createDetail(
        'result',
        'result',
        extractCommandOutputDisplayText(message.metadata?.output || ''),
        'output',
      ),
      [title, input.detail],
    )
    return details
  }

  if (message.type === 'file_edit') {
    const diff = String(message.metadata?.diff || '')
    if (diff.trim()) {
      appendDetail(details, createDetail('diff', 'diff', diff, 'diff'))
      return details
    }
    const target = compactWhitespace(message.metadata?.filePath || message.content)
    const isCut = target.length + MAX_FILE_ACTION_LENGTH > MAX_SUMMARY_LENGTH
    appendDetail(
      details,
      createDetail(
        'result',
        'result',
        message.metadata?.output || message.content,
        'output',
      ),
      isCut ? [] : [target],
    )
    if (details.length === 0 && isCut) {
      const isPath = !!message.metadata?.filePath
      appendDetail(
        details,
        createDetail(
          'path',
          isPath ? 'path' : 'result',
          target,
          isPath ? 'input' : 'output',
        ),
      )
    }
    return details
  }

  appendDetail(
    details,
    createDetail('result', 'result', message.metadata?.output, 'output'),
    [
      compactWhitespace(message.metadata?.subToolTitle || message.content),
      cleanHint(message.metadata?.subToolHint),
    ],
  )
  return details
}

/** Rows below an opened step: one per detail, and a command's result. */
export const countSeamlessStepRows = (message: ChatMessage): number =>
  buildSeamlessStepDetails(message).length + (describesCommand(message) ? 1 : 0)

export const buildSeamlessStepPresentation = (
  message: ChatMessage,
  labels: ToolCallLabels,
): SeamlessStepPresentation => {
  const { title, subtitle, tooltip } = describeStep(message, labels)
  const summary = joinSummary(title, subtitle)
  const meta =
    message.type === 'file_edit'
      ? getDiffSummary(String(message.metadata?.diff || ''))
      : describesCommand(message)
        ? commandStatusNote(getCommandPresentation(message), labels) || undefined
        : undefined
  return {
    title,
    subtitle,
    summary: truncate(summary, MAX_SUMMARY_LENGTH),
    fullSummary: tooltip ?? summary,
    meta,
    ...(describesCommand(message)
      ? { result: describeCommandResult(message, labels) }
      : {}),
    tone: getSeamlessStepTone(message),
    details: buildSeamlessStepDetails(message),
  }
}

/** A group's worst state, and how many of its steps failed. */
export const summarizeSeamlessGroup = (
  messages: readonly ChatMessage[],
): { tone: ToolCallTone; failedCount: number } => {
  const tones = messages.map(getSeamlessStepTone)
  const failedCount = tones.filter((tone) => tone === 'error').length
  return {
    tone: failedCount > 0 ? 'error' : tones.includes('warning') ? 'warning' : 'neutral',
    failedCount,
  }
}
