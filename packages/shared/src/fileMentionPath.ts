import { hasOnlyPairedUtf16Surrogates, isValidTerminalRuntimeId } from './opaqueIdentifiers'

export interface TerminalScopedFilePath {
  terminalId: string
  filePath: string
}

const TERMINAL_SCOPED_FILE_PATTERN = /^@terminal\(([^)]*)\):([\s\S]+)$/

const encodeTerminalScopeComponent = (terminalId: string): string =>
  encodeURIComponent(terminalId).replace(/[!'()*]/g, (character) =>
    `%${character.charCodeAt(0).toString(16).toUpperCase()}`
  )

export const encodeTerminalScopedFilePath = (
  terminalId: string,
  filePath: string
): string => {
  if (terminalId === '') {
    if (
      typeof filePath !== 'string' ||
      !hasOnlyPairedUtf16Surrogates(filePath) ||
      filePath.trim().length === 0
    ) {
      throw new TypeError('filePath must be a non-blank well-formed string')
    }
    return filePath
  }
  if (!isValidTerminalRuntimeId(terminalId)) {
    throw new TypeError('terminalId must be a valid terminal runtime id')
  }
  if (
    typeof filePath !== 'string' ||
    !hasOnlyPairedUtf16Surrogates(filePath) ||
    filePath.trim().length === 0
  ) {
    throw new TypeError('filePath must be a non-blank well-formed string')
  }
  return `@terminal(${encodeTerminalScopeComponent(terminalId)}):${filePath}`
}

export const decodeTerminalScopedFilePath = (
  rawPath: string
): TerminalScopedFilePath | null => {
  if (typeof rawPath !== 'string' || !hasOnlyPairedUtf16Surrogates(rawPath)) {
    return null
  }
  const matched = rawPath.match(TERMINAL_SCOPED_FILE_PATTERN)
  if (!matched) return null
  const encodedTerminalId = matched[1]
  const filePath = matched[2]
  if (!encodedTerminalId || !filePath || !hasOnlyPairedUtf16Surrogates(filePath)) {
    return null
  }
  try {
    const terminalId = decodeURIComponent(encodedTerminalId)
    if (
      !isValidTerminalRuntimeId(terminalId) ||
      encodeTerminalScopeComponent(terminalId) !== encodedTerminalId
    ) {
      return null
    }
    return {
      terminalId,
      filePath
    }
  } catch {
    return null
  }
}

export const getFileMentionDisplayName = (rawPath: string): string => {
  if (typeof rawPath !== 'string') return ''
  const normalized = decodeTerminalScopedFilePath(rawPath)?.filePath ?? rawPath
  const trimmed = normalized.trim()
  if (!trimmed) return ''
  return trimmed.split(/[/\\]/).pop() || trimmed
}
