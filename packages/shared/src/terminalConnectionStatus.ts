export type TerminalConnectionStatusLevel = 'info' | 'success' | 'warning' | 'error'

export interface TerminalConnectionStatusFlags {
  /** Still worth reading once connected: stays until the user hides it or reconnects. */
  keep?: true
  /** Advice that is the user's to follow: never handed to an agent. */
  userOnly?: true
}

/** One transport/setup progress line (e.g. "Connecting to host:22..."). */
export interface TerminalConnectionStatusLine extends TerminalConnectionStatusFlags {
  level: TerminalConnectionStatusLevel
  text: string
  at: number
}

/**
 * Transient connection status of a terminal runtime. This is runtime metadata,
 * never terminal content: it is not written into the visible stream, not
 * persisted, and not restored after an app restart. `connecting` lists setup
 * progress and is cleared once the shell is ready, except for the lines to keep,
 * which `notice` goes on showing; `failed` keeps only the failure reason until
 * the runtime is reconnected or the tab is closed.
 */
export interface TerminalConnectionStatus {
  phase: 'connecting' | 'notice' | 'failed'
  lines: TerminalConnectionStatusLine[]
  updatedAt: number
}

/** Plain-text progress or failure summary for agent/CLI consumers. */
export const describeTerminalConnectionStatus = (
  status: TerminalConnectionStatus | undefined,
): string | undefined => {
  if (!status || status.phase === 'notice') return undefined
  const lines = status.lines.filter((line) => !line.userOnly)
  if (lines.length === 0) return undefined
  const errors =
    status.phase === 'failed'
      ? lines.filter((line) => line.level === 'error')
      : []
  const text = (errors.length ? errors : lines.slice(-1))
    .map((line) => line.text)
    .join('; ')
  if (status.phase !== 'failed') return `Connecting: ${text}`
  const userDecides = status.lines.some((line) => line.userOnly)
    ? '. Only the user may decide how to go on: tell them, and neither reconnect nor change stored host keys yourself.'
    : ''
  return `Connection failed: ${text}${userDecides}`
}
