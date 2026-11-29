import assert from 'node:assert/strict'
import { runInAction } from 'mobx'
import { createChatSearch, type ChatSearchResult } from '@gyshell/shared'
import { ChatStore } from './ChatStore'

const agent: { searchUiMessages?: () => Promise<ChatSearchResult | null> } = {}
Object.defineProperty(globalThis, 'window', { configurable: true, value: { gyshell: { agent } } })
const store = new ChatStore()
const session = store.activeSession!
runInAction(() => {
  session.loadedStartPosition = 52
  session.messageIds = ['text', 'system', 'banner', 'mention']
  session.messagesById.set('text', { id: 'text', role: 'assistant', type: 'text', content: 'B**oo**k book\n\nBOOK', timestamp: 1 })
  session.messagesById.set('system', { id: 'system', role: 'system', type: 'text', content: 'book', timestamp: 2 })
  session.messagesById.set('banner', { id: 'banner', role: 'assistant', type: 'command', content: 'book', timestamp: 3 })
  session.messagesById.set('mention', { id: 'mention', role: 'user', type: 'text', content: '[MENTION_FILE:#/hidden/book#]', timestamp: 4 })
  session.uiRevision = 4
})
const search = (query: string, limit?: number) => store.searchMessages(session.id, query, limit)
const fallback = await search('book', 3)
assert.deepEqual(fallback, {
  sessionId: session.id, query: 'book', uiRevision: 4, truncated: true, totalMatches: 4,
  matches: [0, 1, 2].map((occurrence) => ({ messageId: 'text', position: 52, occurrence })),
})
assert.deepEqual((await search('book'))?.matches.at(-1), { messageId: 'mention', position: 55, occurrence: 0 })
assert.equal((await search('hidden'))?.totalMatches, 0)
runInAction(() => { session.geometryLoaded = true; session.messagePositionById!.set('mention', 700) })
assert.equal((await search('book'))?.matches.at(-1)?.position, 700)
console.log('PASS fallback searches loaded visible bodies and reports absolute positions, bounded hits and exact totals')

let calls = 0
const reply = (revision: number) => createChatSearch(session.id, 'book', revision).result
agent.searchUiMessages = async () => ++calls === 1 ? null : reply(4)
assert.equal((await search('book'))?.uiRevision, 4)
assert.equal(calls, 2)
// The retry's response may also be overtaken by a newer live revision.
calls = 0
agent.searchUiMessages = async () => {
  if (++calls === 1) return reply(3)
  runInAction(() => { session.uiRevision = 5 })
  return reply(4)
}
assert.equal(await search('book'), null)
assert.equal(calls, 2)
console.log('PASS IPC retries invalid/stale scans once and rechecks the revision after each await')
