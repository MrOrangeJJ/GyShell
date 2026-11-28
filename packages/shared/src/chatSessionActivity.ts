/**
 * Chat-session activity: the moments that make a chat the most recently
 * active one, which recency-ordered chat lists sort by (the session's
 * `updatedAt`).
 *
 * Only a user's own changes to the conversation count: a new user message
 * (typed, queued, or inserted into a running turn) and a rollback that
 * rewrites the conversation. A new chat or a branch starts at its creation
 * time. Assistant output, tool progress, approvals, renames and run lifecycle
 * updates never count, so chats that run at the same time keep a stable order
 * instead of overtaking each other with every streamed token.
 */
export interface ChatSessionActivityUpdateLike {
  type?: unknown
  message?: { role?: unknown; timestamp?: unknown } | null
  /** When the backend applied a ROLLBACK. */
  timestamp?: unknown
}

export const isChatSessionActivityUpdate = (
  update: ChatSessionActivityUpdateLike | null | undefined,
): boolean => {
  if (!update) return false
  switch (update.type) {
    case 'ADD_MESSAGE':
    case 'INSERT_MESSAGE':
      return update.message?.role === 'user'
    case 'ROLLBACK':
      return true
    default:
      return false
  }
}

const readTimestamp = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined

/**
 * The chat's recency after `update`: unchanged unless the update is chat
 * activity. The activity is dated by the backend's own time (a user message's
 * timestamp, a rollback's), so clients whose clocks differ still agree with
 * the backend's order; without one it is dated `now`. Recency never moves
 * backwards.
 */
export const resolveChatSessionActivityTime = (
  update: ChatSessionActivityUpdateLike | null | undefined,
  previousUpdatedAt: number | undefined,
  now: number,
): number | undefined => {
  if (!isChatSessionActivityUpdate(update)) return previousUpdatedAt
  const activityAt =
    readTimestamp(update?.message?.timestamp) ?? readTimestamp(update?.timestamp) ?? now
  return Math.max(previousUpdatedAt ?? 0, activityAt)
}
