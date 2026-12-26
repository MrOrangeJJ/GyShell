import type {
  TerminalConnectionStatus,
  TerminalConnectionStatusLine,
} from '@gyshell/shared'

export const MAX_CONNECTION_STATUS_LINES = 12

const CLOSED_BEFORE_READY_TEXT =
  'Connection closed before the shell became ready.'

const keptLines = (
  status: TerminalConnectionStatus | undefined,
): TerminalConnectionStatusLine[] =>
  status?.lines.filter((line) => line.keep) ?? []

/** Bounded, but a line to keep is never pushed out. */
const appendLine = (
  lines: TerminalConnectionStatusLine[],
  line: TerminalConnectionStatusLine,
): TerminalConnectionStatusLine[] => {
  const all = [...lines, line]
  const recent = all.slice(-MAX_CONNECTION_STATUS_LINES)
  return all.filter((entry) => entry.keep || recent.includes(entry))
}

/**
 * Fold one backend status line into the transient connection status.
 * Errors accumulate in `failed`; progress accumulates in `connecting` and is
 * ignored once the shell is ready or the connection already failed. Lines to
 * keep survive an error: they may be the only time their subject is shown.
 * Returns the previous object unchanged when the line is ignored.
 */
export const reduceConnectionStatus = (
  previous: TerminalConnectionStatus | undefined,
  line: TerminalConnectionStatusLine,
  runtimeReady: boolean,
): TerminalConnectionStatus | undefined => {
  if (line.level === 'error') {
    const before =
      previous?.phase === 'failed' ? previous.lines : keptLines(previous)
    return {
      phase: 'failed',
      lines: appendLine(before, line),
      updatedAt: line.at,
    }
  }
  if (runtimeReady) return previous
  if (previous?.phase === 'failed' && !line.keep) return previous
  return {
    phase: previous?.phase === 'failed' ? 'failed' : 'connecting',
    lines: appendLine(previous?.lines ?? [], line),
    updatedAt: line.at,
  }
}

/** Clear progress on success; keep only the reason on failure. Lines to keep stay in both. */
export const settleConnectionStatus = (
  status: TerminalConnectionStatus | undefined,
  outcome: 'ready' | 'failed',
  now: number,
): TerminalConnectionStatus | undefined => {
  if (!status) return undefined
  const kept = keptLines(status)
  if (outcome === 'ready') {
    return kept.length ? { phase: 'notice', lines: kept, updatedAt: now } : undefined
  }
  // The end of a shell that had been ready is no failure, and leaves a notice.
  if (status.phase !== 'connecting') return status
  return {
    phase: 'failed',
    lines: [...kept, { level: 'error', text: CLOSED_BEFORE_READY_TEXT, at: now }],
    updatedAt: now,
  }
}

/** Settle the status of a tab in place; an unchanged status is not written. */
export const settleTabConnectionStatus = (
  tab: { connectionStatus?: TerminalConnectionStatus },
  outcome: 'ready' | 'failed',
): void => {
  const next = settleConnectionStatus(tab.connectionStatus, outcome, Date.now())
  if (next === tab.connectionStatus) return
  tab.connectionStatus = next
}
