import type { TerminalConfig } from '../../../types'
import { isValidTerminalRuntimeId } from '../terminalConnectionSupport'

export interface TerminalResizeTarget {
  cols: number
  rows: number
}

const cloneTerminalConfig = (config: TerminalConfig): TerminalConfig =>
  JSON.parse(JSON.stringify(config)) as TerminalConfig

export const normalizeTerminalConfigForRuntime = (config: TerminalConfig): TerminalConfig => {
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

export const resolveUniqueTerminalTitle = (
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

export const normalizeTerminalResizeTarget = (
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

/** Idempotent re-create: the identity of the existing terminal wins, everything else follows the caller. */
export const mergeTerminalConfigForIdempotent = (
  existing: TerminalConfig,
  incoming: TerminalConfig
): TerminalConfig => {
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
