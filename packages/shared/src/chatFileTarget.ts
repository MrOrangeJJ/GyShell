import { isCwdRelativeChatFilePath } from './chatLinks'

/** The stat answer `resolveChatFileTarget` needs (desktop IPC and gateway `filesystem:stat`). */
export interface ChatFileTargetStat {
  /** Absolute path after resolving `~` and cwd-relative input on the terminal's machine. */
  path: string
  exists: boolean
  isDirectory: boolean
  size?: number
  /** Last modification, in milliseconds since the epoch, when the backend reports it. */
  modifiedAt?: number
}

/** What resolving a chat file link needs to know about the open terminal tabs. */
export interface ChatFileTargetEnvironment {
  terminals: ReadonlyArray<{ id: string; supportsFilesystem: boolean }>
  /** A local terminal tab, preferably the active one. */
  preferredLocalTerminalId: string | null
  /** The terminal the chat's latest command ran in. */
  recentChatTerminalId: string | null
  stat: (terminalId: string, path: string) => Promise<ChatFileTargetStat>
}

export type ChatFileTargetResolution =
  | {
      ok: true
      terminalId: string
      /** Absolute path on that terminal's machine. */
      path: string
      exists: boolean
      isDirectory: boolean
      size?: number
      modifiedAt?: number
    }
  | { ok: false; reason: 'terminalClosed' | 'noTerminal' }
  /** every candidate terminal failed to answer (disconnected, permission denied...) */
  | { ok: false; reason: 'statFailed'; error: string }

interface ChatTimelineMessage {
  type: string
  metadata?: { commandOutput?: { terminalId?: string } }
}

/** The terminal of the most recent command message in a chat, if any. */
export const findRecentChatCommandTerminalId = (
  messages: Iterable<ChatTimelineMessage | undefined> | null | undefined,
): string | null => {
  if (!messages) return null
  let terminalId: string | null = null
  for (const message of messages) {
    const candidate = message?.type === 'command' ? message.metadata?.commandOutput?.terminalId : undefined
    if (candidate) terminalId = candidate
  }
  return terminalId
}

/**
 * Finds the terminal tab and absolute path a chat file link points at, at the
 * moment it is used (as DeepSeek Harness and Codex resolve links on click).
 *
 * A link scoped with `@terminal(<id>):` uses that tab only. The agent is told
 * to scope every file that is not on this computer, so an unscoped absolute or
 * `~` path means this computer: it is tried there first, then on the terminal
 * the chat last ran a command in (a scope the agent left out). A cwd-relative
 * path only has a meaning in a shell, so the chat's terminal comes first.
 * The first candidate where the path exists wins; when it exists nowhere, the
 * first candidate that answered is returned with `exists: false`. When none
 * could answer, `statFailed`.
 */
export async function resolveChatFileTarget(
  environment: ChatFileTargetEnvironment,
  link: { terminalId?: string; path: string },
): Promise<ChatFileTargetResolution> {
  const isUsable = (id: string | null | undefined): id is string =>
    !!id && environment.terminals.some((terminal) => terminal.id === id && terminal.supportsFilesystem)

  let candidates: string[]
  if (link.terminalId !== undefined) {
    if (!isUsable(link.terminalId)) {
      return { ok: false, reason: 'terminalClosed' }
    }
    candidates = [link.terminalId]
  } else {
    const ordered = isCwdRelativeChatFilePath(link.path)
      ? [environment.recentChatTerminalId, environment.preferredLocalTerminalId]
      : [environment.preferredLocalTerminalId, environment.recentChatTerminalId]
    candidates = Array.from(new Set(ordered.filter(isUsable)))
    if (candidates.length === 0) {
      return { ok: false, reason: 'noTerminal' }
    }
  }

  let missing: { terminalId: string; path: string } | null = null
  let lastError: unknown
  for (const terminalId of candidates) {
    try {
      const stat = await environment.stat(terminalId, link.path)
      if (stat.exists) {
        return {
          ok: true,
          terminalId,
          path: stat.path,
          exists: true,
          isDirectory: stat.isDirectory,
          ...(stat.size !== undefined ? { size: stat.size } : {}),
          ...(stat.modifiedAt !== undefined ? { modifiedAt: stat.modifiedAt } : {}),
        }
      }
      missing ??= { terminalId, path: stat.path }
    } catch (error) {
      lastError = error
    }
  }
  if (!missing) {
    const error =
      lastError instanceof Error && lastError.message ? lastError.message : String(lastError)
    return { ok: false, reason: 'statFailed', error }
  }
  return { ok: true, ...missing, exists: false, isDirectory: false }
}
