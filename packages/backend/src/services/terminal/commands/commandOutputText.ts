import type { CommandTask } from '../../../types'

const ANSI_CSI_SEQUENCE_PATTERN = /\x1b\[[0-9;?]*[ -/]*[@-~]/g
const ANSI_OSC_SEQUENCE_PATTERN = /\x1b\][^\x07]*(?:\x07|\x1b\\)/g
const OTHER_CONTROL_CHAR_PATTERN = /[\u0000-\u0008\u000b-\u001a\u001c-\u001f\u007f]/g
const WINDOWS_PROMPT_ONLY_PATTERN = /^(?:PS (?:[A-Za-z]:\\|\/).*?>|[A-Za-z]:\\.*?>)\s*$/
const WINDOWS_PROMPT_PREFIX_PATTERN = /^(?:PS (?:[A-Za-z]:\\|\/).*?>|[A-Za-z]:\\.*?>)\s*/

type EchoSource = Pick<CommandTask, 'command' | 'wireCommand'>

/**
 * Prompt and echo matching depends on these exact patterns. They are narrower
 * than `terminalVisibleText.ts`, which decides whether anything is visible.
 */
export const stripPromptControlSequences = (text: string): string =>
  text
    .replace(ANSI_OSC_SEQUENCE_PATTERN, '')
    .replace(ANSI_CSI_SEQUENCE_PATTERN, '')
    .replace(OTHER_CONTROL_CHAR_PATTERN, '')

/** True for a line that holds a PowerShell or cmd.exe prompt and nothing else. */
export const isWindowsPromptLine = (line: string): boolean =>
  WINDOWS_PROMPT_ONLY_PATTERN.test(line)

const stripGyShellOscMarkers = (text: string): string =>
  text.replace(
    /\x1b]1337;gyshell_(?:[0-9a-f]{32}_)?(?:preexec|preend|precmd)[^\x07]*\x07/g,
    ''
  )

const stripEchoedCommand = (output: string, command: string): string => {
  if (!output) return output
  const lines = output.split(/\r?\n/)
  if (lines.length === 0) return output
  if (lines[0].includes(command)) {
    return lines.slice(1).join('\n').trimEnd()
  }
  return output.trimEnd()
}

const stripProtocolMarkersAndEcho = (output: string, task: EchoSource): string =>
  [task.command, task.wireCommand]
    .filter((command): command is string => Boolean(command))
    .reduce(stripEchoedCommand, stripGyShellOscMarkers(output))

const normalizeCommandEchoComparison = (value: string): string =>
  value.replace(/\s+/g, ' ').trim()

const isEchoedCommandLine = (line: string, command: string): boolean => {
  const normalizedLine = normalizeCommandEchoComparison(line)
  const normalizedCommand = normalizeCommandEchoComparison(command)
  if (!normalizedLine || !normalizedCommand) {
    return false
  }

  return (
    normalizedLine === normalizedCommand ||
    normalizedLine.startsWith(`${normalizedCommand} `) ||
    normalizedLine.startsWith(`${normalizedCommand};`)
  )
}

const isWindowsSshNoiseLine = (line: string, task: EchoSource): boolean => {
  if (!line) return false
  if (task.command && isEchoedCommandLine(line, task.command)) return true
  if (task.wireCommand && isEchoedCommandLine(line, task.wireCommand)) return true
  return false
}

/** Live prompt state, read only when a single trailing line is ambiguous. */
export interface WindowsPromptContext {
  visiblePromptLine: () => string | undefined
  cwd: () => string | undefined
}

const shouldStripTrailingWindowsPromptLine = (
  cleanedLines: string[],
  rawOutput: string,
  prompt: WindowsPromptContext
): boolean => {
  const trailingLine = cleanedLines[cleanedLines.length - 1]?.trim()
  if (!trailingLine || !isWindowsPromptLine(trailingLine)) {
    return false
  }

  if (cleanedLines.length > 1) {
    return true
  }

  const visiblePromptLine = prompt.visiblePromptLine()?.trim()
  if (visiblePromptLine && trailingLine !== visiblePromptLine) {
    return false
  }

  if (!visiblePromptLine) {
    const cwd = (prompt.cwd() || '').replace(/\//g, '\\').trim()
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

/** Best-effort transcript of a Unix command whose start was never confirmed. */
export const normalizeUnixTaskOutput = (output: string, task: EchoSource): string =>
  stripProtocolMarkersAndEcho(output, task).trimEnd()

/** Best-effort transcript of a PowerShell command captured from the terminal. */
export const normalizeWindowsTaskOutput = (
  output: string,
  task: EchoSource,
  prompt: WindowsPromptContext
): string => {
  const stripped = stripProtocolMarkersAndEcho(output, task)
  if (!stripped) return ''

  const cleanedLines: string[] = []
  let previousWasBlank = false

  for (const rawLine of stripped.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n')) {
    const withoutAnsi = stripPromptControlSequences(rawLine)
    if (!withoutAnsi) {
      continue
    }

    const normalizedLine = withoutAnsi.replace(/[ \t]+$/g, '')
    const trimmedLine = normalizedLine.trim()
    const lineWithoutPrompt = normalizedLine.replace(WINDOWS_PROMPT_PREFIX_PATTERN, '')
    const trimmedWithoutPrompt = lineWithoutPrompt.trim()
    if (
      !trimmedLine ||
      isWindowsSshNoiseLine(trimmedWithoutPrompt, task)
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
  if (shouldStripTrailingWindowsPromptLine(cleanedLines, stripped, prompt)) {
    cleanedLines.pop()
  }
  while (cleanedLines[cleanedLines.length - 1] === '') {
    cleanedLines.pop()
  }

  return cleanedLines.join('\n')
}
