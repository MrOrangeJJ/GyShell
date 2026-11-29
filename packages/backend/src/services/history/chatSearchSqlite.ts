import { createChatSearch, type ChatSearchResult } from '@gyshell/shared'
import { getChatSearchBlocks } from '@gyshell/shared/chatSearchProjection'
import type { DatabaseHandle } from './betterSqlite3Runtime'

/** Worker-local and ephemeral: nothing is written to history. Carrying the exact
 * source in the cache key check avoids stale results for streamed/rewritten rows. */
export function createSqliteChatSearch(db: DatabaseHandle): (sessionId: string, query: string, limit?: number) => ChatSearchResult {
  const cache = new Map<string, { role: string; content: string; blocks: string[]; cost: number }>()
  let cacheBytes = 0
  const maxBytes = 8 * 1024 * 1024
  const project = (id: string, role: string, content: string) => {
    const old = cache.get(id)
    if (old) {
      cache.delete(id)
      if (old.role === role && old.content === content) {
        cache.set(id, old)
        return old.blocks
      }
      cacheBytes -= old.cost
    }
    const blocks = getChatSearchBlocks(role, content)
    const cost = (id.length + content.length) * 2 + blocks.reduce((n, s) => n + 48 + s.length * 2, 128)
    if (cost <= maxBytes) {
      cache.set(id, { role, content, blocks, cost })
      cacheBytes += cost
      while (cacheBytes > maxBytes || cache.size > 4_096) {
        const first = cache.keys().next().value!
        cacheBytes -= cache.get(first)!.cost
        cache.delete(first)
      }
    }
    return blocks
  }
  const rows = db.prepare<[string], { position: number; ui_message_id: string; role: string; content: string }>(
    `SELECT position, ui_message_id, role, content FROM ui_session_messages
     WHERE session_id = ? AND message_type = 'text' AND role IN ('user', 'assistant') ORDER BY position`,
  )
  const revision = db.prepare<[string], number>('SELECT ui_revision FROM ui_sessions WHERE id = ?').pluck()
  // WAL read transaction: one consistent snapshot while other threads keep writing.
  // Consume one row at a time; never materialize the whole transcript in an IPC payload.
  return db.transaction((sessionId: string, query: string, limit?: number): ChatSearchResult => {
    const { result, add } = createChatSearch(sessionId, query, revision.get(sessionId) ?? 0, limit)
    if (result.query) {
      for (const row of rows.iterate(sessionId)) {
        add(row.ui_message_id, row.position, project(row.ui_message_id, row.role, row.content))
      }
    }
    return result
  })
}
