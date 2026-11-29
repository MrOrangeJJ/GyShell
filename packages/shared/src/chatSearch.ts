/** A literal match in the visible body of a chat row, in transcript/reading order. */
export interface ChatSearchHit {
  messageId: string
  position: number
  occurrence: number // zero-based within this row, across all its text blocks
}

export interface ChatSearchResult {
  sessionId: string
  query: string
  matches: ChatSearchHit[]
  totalMatches: number
  truncated: boolean
  uiRevision: number
}

export const CHAT_SEARCH_MAX_HITS = 2_000

/** A phrase may cross inline markup, never block boundaries, image widgets or a hard break. */
export const CHAT_SEARCH_BLOCK_TAGS: ReadonlySet<string> = new Set([
  'blockquote', 'div', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'ol', 'p', 'pre',
  'section', 'table', 'tbody', 'td', 'th', 'thead', 'tr', 'ul',
])

// Unicode case folding without lowercasing an entire string: e.g. lowercasing İ
// inserts a code unit, invalidating every subsequent DOM Range offset.
const literalPattern = (query: string): RegExp =>
  new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu')

export function findChatTextMatches(text: string, query: string, limit = Infinity): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = []
  if (!query || !(limit >= 1)) return spans
  for (const match of text.matchAll(literalPattern(query))) {
    spans.push({ start: match.index!, end: match.index! + match[0].length })
    if (spans.length >= limit) break
  }
  return spans
}

/** Count beyond the IPC cap without allocating a Range/hit per match in a huge message. */
export function createChatSearch(sessionId: string, query: string, uiRevision: number, limit = CHAT_SEARCH_MAX_HITS) {
  const cap = Number.isFinite(limit) ? Math.min(CHAT_SEARCH_MAX_HITS, Math.max(1, Math.floor(limit))) : CHAT_SEARCH_MAX_HITS
  const result: ChatSearchResult = { sessionId, query: typeof query === 'string' ? query.trim() : '', matches: [], totalMatches: 0, truncated: false, uiRevision }
  const pattern = result.query && literalPattern(result.query)
  const add = (messageId: string, position: number, textBlocks: string[]): void => {
    if (!pattern) return
    let occurrence = 0
    for (const text of textBlocks) {
      // A failed global .test resets lastIndex for the next block. Matches never overlap.
      while (pattern.test(text)) {
        if (result.matches.length < cap) result.matches.push({ messageId, position, occurrence })
        occurrence++
      }
    }
    result.totalMatches += occurrence
    result.truncated = result.totalMatches > cap
  }
  return { result, add }
}
