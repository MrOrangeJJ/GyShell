import { decodeOpaqueStringPair, encodeOpaqueStringPair } from './opaqueIdentifiers'

/**
 * Chat cites: text the user selected in a chat transcript and cited into a message.
 *
 * A cite is one mention token in the message text, `[MENTION_CITE:#<pair>#]`, where the pair is the cite's source
 * and its exact text in the delimiter-safe opaque pair encoding (URI-encoded: no `#`, `]` or line break). The token
 * carries the whole cite, so a cite moves through drafts, queued messages, rollback re-edits, history and every
 * client like any other mention. The model never reads the token: the backend replaces it with a numbered label and
 * quotes the text above the request.
 */

/** Where the cited text was selected: a message of one kind, or several parts of the chat (`mixed`). */
export const CHAT_CITE_SOURCES = ['user', 'assistant', 'reasoning', 'activity', 'mixed'] as const
export type ChatCiteSource = (typeof CHAT_CITE_SOURCES)[number]

export interface ChatCite {
  readonly source: ChatCiteSource
  readonly text: string
}

/** Longest cited text, in characters (code points). A longer selection is cut there and says so. */
export const CHAT_CITE_TEXT_CHAR_LIMIT = 20_000
/** Longest cited text shown where a cite is flattened to plain text (session titles and previews). */
export const CHAT_CITE_COMPACT_CHAR_LIMIT = 40

const CHAT_CITE_TOKEN_PREFIX = '[MENTION_CITE:#'
const CHAT_CITE_TOKEN_SUFFIX = '#]'
const CHAT_CITE_TOKEN_PATTERN = /^\[MENTION_CITE:#([^#\r\n]+)#\]$/
const CHAT_CITE_TOKEN_CANDIDATE_PATTERN = /\[MENTION_CITE:#[^#\r\n]+#\]/g

export const isChatCiteSource = (value: unknown): value is ChatCiteSource =>
  typeof value === 'string' && (CHAT_CITE_SOURCES as readonly string[]).includes(value)

/**
 * Selected text as it is cited: line breaks as `\n`, no-break spaces as spaces, no byte-order marks, trimmed, and
 * cut at CHAT_CITE_TEXT_CHAR_LIMIT with a note naming how much was left out. Empty when nothing is left to cite.
 */
export const normalizeChatCiteText = (value: string): string => {
  const text = String(value ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/\u00a0/g, ' ')
    .replace(/\ufeff/g, '')
    .trim()
  const chars = Array.from(text)
  if (chars.length <= CHAT_CITE_TEXT_CHAR_LIMIT) return text
  const omitted = chars.length - CHAT_CITE_TEXT_CHAR_LIMIT
  return `${chars.slice(0, CHAT_CITE_TEXT_CHAR_LIMIT).join('').trimEnd()}\n[… ${omitted} more characters were not cited]`
}

/** The cite token of a cite, or undefined for an unknown source, blank text or text that cannot be encoded. */
export const encodeChatCiteMentionToken = (cite: ChatCite): string | undefined => {
  if (!isChatCiteSource(cite?.source) || typeof cite.text !== 'string' || cite.text.trim().length === 0) {
    return undefined
  }
  const pair = encodeOpaqueStringPair(cite.source, cite.text)
  return pair === undefined ? undefined : `${CHAT_CITE_TOKEN_PREFIX}${pair}${CHAT_CITE_TOKEN_SUFFIX}`
}

/** The cite of a complete, canonical cite token; undefined for anything else. */
export const parseChatCiteMentionToken = (value: unknown): ChatCite | undefined => {
  if (typeof value !== 'string') return undefined
  const match = value.match(CHAT_CITE_TOKEN_PATTERN)
  if (!match) return undefined
  const pair = decodeOpaqueStringPair(match[1])
  if (!pair) return undefined
  const [source, text] = pair
  if (!isChatCiteSource(source) || text.trim().length === 0) return undefined
  return { source, text }
}

const singleLine = (text: string): string => text.replace(/\s+/g, ' ').trim()

/** How a cite reads in one line of text: its text on one line, in quotation marks (badges truncate it). */
export const chatCiteDisplayText = (text: string): string => `“${singleLine(text)}”`

/**
 * The text with each valid cite token replaced. Malformed cite-like tokens stay literal, so they cannot be turned
 * into a cite by any reader.
 */
export const replaceChatCiteMentionTokens = (
  value: string,
  replacer: (cite: ChatCite, token: string, offset: number) => string,
): string =>
  value.replace(CHAT_CITE_TOKEN_CANDIDATE_PATTERN, (token: string, offset: number) => {
    const cite = parseChatCiteMentionToken(token)
    return cite ? replacer(cite, token, offset) : token
  })

/** Mention labels quoted in cited text, broken with a zero-width space so that no reader takes them for mentions. */
const inertMentionLabels = (text: string): string => text.replace(/\[MENTION_/g, '[\u200bMENTION_')

/** The text with each cite flattened to a short quotation (session titles and previews hold no cite tokens). */
export const compactChatCiteMentionTokens = (value: string): string =>
  replaceChatCiteMentionTokens(value, (cite) => {
    const chars = Array.from(singleLine(cite.text))
    const shown =
      chars.length > CHAT_CITE_COMPACT_CHAR_LIMIT
        ? `${chars.slice(0, CHAT_CITE_COMPACT_CHAR_LIMIT).join('')}…`
        : chars.join('')
    return `“${inertMentionLabels(shown)}”`
  })

const CHAT_CITE_ELISION = '“…”'

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

// Fragments of a cut cite token, for previews whose full text is not at hand. The head ends inside a token (its end
// `#` included); the tail starts inside one: a suffix of its prefix, then characters of an encoded pair
// (URI-encoded components, their lengths and colons), then its end.
const CHAT_CITE_HEAD_FRAGMENT_PATTERN = /^\[MENTION_CITE:#[^#\]\r\n]*#?$/
/** A head ending in this much of the token prefix (`[MENTION_`) is a cut token without further evidence. */
const CHAT_CITE_EVIDENT_PREFIX_LENGTH = '[MENTION_'.length
/** What only an encoded pair (or the end of the token prefix) holds: a percent escape or the pair format tag. */
const CHAT_CITE_PAIR_EVIDENCE_PATTERN = /%[0-9A-F]{2}|gyshell-pair-v1:|CITE:#/
const CHAT_CITE_TAIL_FRAGMENT_PATTERN = new RegExp(
  `^(?:${Array.from({ length: CHAT_CITE_TOKEN_PREFIX.length - 1 }, (_, index) =>
    escapeRegExp(CHAT_CITE_TOKEN_PREFIX.slice(index + 1)),
  ).join('|')})?[A-Za-z0-9\\-_.!~*'()%:]*#\\]`,
)

/**
 * Head and tail of a long message joined into its bounded preview (the rest loads later). Where the cut goes through
 * a cite token, its fragments read `“…”`: a cut token cannot be decoded, and its encoded text is not readable.
 * With the full text (`full`, whose start is `head` and end is `tail`), the cuts move to the token boundaries; without
 * it, the fragments are recognized by their shape.
 */
export const joinChatPreviewAroundCites = (head: string, tail: string, full?: string): string => {
  if (full !== undefined) {
    let headEnd = head.length
    let tailStart = full.length - tail.length
    let cut = false
    for (const match of full.matchAll(CHAT_CITE_TOKEN_CANDIDATE_PATTERN)) {
      const start = match.index ?? 0
      const end = start + match[0].length
      if (headEnd > start && headEnd < end) {
        headEnd = start
        cut = true
      }
      if (tailStart > start && tailStart < end) {
        tailStart = end
        cut = true
      }
    }
    return `${full.slice(0, headEnd)}${cut ? CHAT_CITE_ELISION : ''}${full.slice(Math.max(headEnd, tailStart))}`
  }

  const bracket = head.lastIndexOf('[')
  const headRest = bracket < 0 ? '' : head.slice(bracket)
  const headInsidePrefix = headRest.length > 0 && CHAT_CITE_TOKEN_PREFIX.startsWith(headRest)
  // evident on its own: a head ending inside a token, or in its prefix from `[MENTION_` on
  const headEvident =
    CHAT_CITE_HEAD_FRAGMENT_PATTERN.test(headRest) ||
    (headInsidePrefix && headRest.length >= CHAT_CITE_EVIDENT_PREFIX_LENGTH)
  // after an evident head, a tail that starts with a bare `]` holds just that token's end
  const tailMatch =
    tail.match(CHAT_CITE_TAIL_FRAGMENT_PATTERN) ?? (headEvident ? tail.match(/^\]/) : null)
  // on its own, a tail is taken for a fragment only when it shows encoded-pair text (`#]` alone is common)
  const tailCut =
    tailMatch !== null && (headEvident || headInsidePrefix || CHAT_CITE_PAIR_EVIDENCE_PATTERN.test(tailMatch[0]))
  // a short prefix ("[M") is a fragment only when the tail is one too
  const headCut = headEvident || (headInsidePrefix && tailCut)
  if (!headCut && !tailCut) return `${head}${tail}`
  const keptHead = headCut ? head.slice(0, bracket) : head
  const keptTail = tailCut && tailMatch ? tail.slice(tailMatch[0].length) : tail
  return `${keptHead}${CHAT_CITE_ELISION}${keptTail}`
}

/** Where a cite was selected, as its quote names it. */
const CHAT_CITE_SOURCE_DESCRIPTIONS: Readonly<Record<ChatCiteSource, string>> = {
  user: 'user message',
  assistant: 'assistant reply',
  reasoning: 'assistant reasoning',
  activity: 'agent activity',
  mixed: 'conversation',
}

const quoteMarkdownLines = (text: string): string =>
  text
    .split('\n')
    .map((line) => (line.length > 0 ? `> ${line}` : '>'))
    .join('\n')

/**
 * A cite as a Markdown block quote: a first line naming where it was selected, then its text. Mention labels in the
 * text are broken with a zero-width space (`[\u200bMENTION_...`): inside a token they were inert, and a quote sent
 * again (a draft restored as text) must not turn them into live mentions.
 */
const quoteChatCite = (cite: ChatCite): string =>
  quoteMarkdownLines(`[Cited ${CHAT_CITE_SOURCE_DESCRIPTIONS[cite.source]}]\n${inertMentionLabels(cite.text)}`)

/**
 * The text with each cite as a Markdown block quote of its own (quoteChatCite), set apart from the surrounding text
 * by blank lines: readable exports of a chat, and drafts restored where cites cannot be shown as badges. Text without
 * a valid cite is returned unchanged.
 */
export const renderChatCiteMentionsAsMarkdown = (value: string): string => {
  const parts: Array<string | ChatCite> = []
  let cursor = 0
  for (const match of value.matchAll(CHAT_CITE_TOKEN_CANDIDATE_PATTERN)) {
    const cite = parseChatCiteMentionToken(match[0])
    if (!cite || match.index === undefined) continue
    parts.push(value.slice(cursor, match.index), cite)
    cursor = match.index + match[0].length
  }
  if (parts.length === 0) return value
  parts.push(value.slice(cursor))

  const blocks: string[] = []
  parts.forEach((part, index) => {
    if (typeof part !== 'string') {
      blocks.push(quoteChatCite(part))
      return
    }
    // text next to a cite loses the whitespace on that side: the blank line between blocks replaces it
    let text = part
    if (index > 0) text = text.replace(/^\s+/, '')
    if (index < parts.length - 1) text = text.replace(/\s+$/, '')
    if (text.length > 0) blocks.push(text)
  })
  return blocks.join('\n\n')
}
