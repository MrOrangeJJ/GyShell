import { decodeOpaqueStringPair, encodeOpaqueStringPair, hasOnlyPairedUtf16Surrogates } from './opaqueIdentifiers'
import type { TerminalActivityActor, TerminalActivityStatus } from './terminalActivity'

/**
 * Cites: text the user selected (in a chat transcript or a terminal tab), or a whole terminal command, cited into a
 * chat message.
 *
 * A cite is one mention token in the message text, `[MENTION_CITE:#<pair>#]`, where the pair is the cite's origin and
 * its exact text in the delimiter-safe opaque pair encoding (URI-encoded: no `#`, `]` or line break). The origin is
 * the source name for chat cites, and a JSON object (source, terminal, command) for terminal cites. The token carries
 * the whole cite, so a cite moves through drafts, queued messages, rollback re-edits, history and every client like
 * any other mention. The model never reads the token: the backend replaces it with a numbered label and quotes the
 * text above the request.
 */

/**
 * Where the cited text comes from: a chat message of one kind, several parts of a chat (`mixed`), text selected in a
 * terminal tab (`terminal`), or one command of a terminal tab with its output (`command`).
 */
export const CHAT_CITE_SOURCES = ['user', 'assistant', 'reasoning', 'activity', 'mixed', 'terminal', 'command'] as const
export type ChatCiteSource = (typeof CHAT_CITE_SOURCES)[number]

/** The terminal tab a terminal or command cite comes from. */
export interface ChatCiteTerminal {
  readonly id: string
  readonly title: string
}

/** The command of a command cite (its text is the command's output). */
export interface ChatCiteCommand {
  /** The command as run (its lines joined by `\n`); empty when it could not be read. */
  readonly line: string
  readonly status?: TerminalActivityStatus
  readonly exitCode?: number
  readonly actor?: TerminalActivityActor
  /** Of an agent command: its history_command_match_id (read_command_output reads its full output). */
  readonly commandId?: string
}

export interface ChatCite {
  readonly source: ChatCiteSource
  /** The cited text: the selection, or a command's output (may be empty for a command without output). */
  readonly text: string
  /** Terminal and command cites only. */
  readonly terminal?: ChatCiteTerminal
  /** Command cites only. */
  readonly command?: ChatCiteCommand
}

/** Longest cited text, in characters (code points). A longer selection is cut there and says so. */
export const CHAT_CITE_TEXT_CHAR_LIMIT = 20_000
/** Longest cited text shown where a cite is flattened to plain text (session titles and previews). */
export const CHAT_CITE_COMPACT_CHAR_LIMIT = 40
/** Longest terminal title and command line a cite keeps. */
export const CHAT_CITE_TERMINAL_TITLE_CHAR_LIMIT = 120
export const CHAT_CITE_COMMAND_LINE_CHAR_LIMIT = 4096
const CHAT_CITE_IDENTIFIER_CHAR_LIMIT = 512

const CHAT_CITE_TOKEN_PREFIX = '[MENTION_CITE:#'
const CHAT_CITE_TOKEN_SUFFIX = '#]'
const CHAT_CITE_TOKEN_PATTERN = /^\[MENTION_CITE:#([^#\r\n]+)#\]$/
const CHAT_CITE_TOKEN_CANDIDATE_PATTERN = /\[MENTION_CITE:#[^#\r\n]+#\]/g

const TERMINAL_ACTIVITY_STATUSES: readonly TerminalActivityStatus[] = [
  'running',
  'succeeded',
  'failed',
  'aborted',
  'outcome-unknown',
]

export const isChatCiteSource = (value: unknown): value is ChatCiteSource =>
  typeof value === 'string' && (CHAT_CITE_SOURCES as readonly string[]).includes(value)

/** Cites of a terminal tab (selected terminal text, or a command). */
export const isTerminalChatCiteSource = (source: ChatCiteSource): source is 'terminal' | 'command' =>
  source === 'terminal' || source === 'command'

const cleanText = (value: string): string =>
  String(value ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/\u00a0/g, ' ')
    .replace(/\ufeff/g, '')

/**
 * Text as it is cited: line breaks as `\n`, no-break spaces as spaces, no byte-order marks, trimmed, and at most
 * CHAT_CITE_TEXT_CHAR_LIMIT characters with a note naming how much was left out. A selection keeps its start
 * (`keep: 'start'`); command output keeps its start and, larger, its end, where results and errors are
 * (`keep: 'ends'`). Text whose columns matter (terminal text: `indent: true`, and command output) keeps the leading
 * spaces of its first line, so it stays aligned with the lines below. Empty when nothing is left to cite.
 */
export const normalizeChatCiteText = (
  value: string,
  options: { keep?: 'start' | 'ends'; indent?: boolean } = {},
): string => {
  const text =
    options.keep === 'ends' || options.indent
      ? cleanText(value).replace(/^(?:[ \t]*\n)+/, '').trimEnd()
      : cleanText(value).trim()
  const chars = Array.from(text)
  if (chars.length <= CHAT_CITE_TEXT_CHAR_LIMIT) return text
  const omitted = chars.length - CHAT_CITE_TEXT_CHAR_LIMIT
  if (options.keep === 'ends') {
    const headLength = Math.floor(CHAT_CITE_TEXT_CHAR_LIMIT / 4)
    const tailLength = CHAT_CITE_TEXT_CHAR_LIMIT - headLength
    return `${chars.slice(0, headLength).join('').trimEnd()}\n[… ${omitted} characters omitted …]\n${chars.slice(-tailLength).join('')}`
  }
  return `${chars.slice(0, CHAT_CITE_TEXT_CHAR_LIMIT).join('').trimEnd()}\n[… ${omitted} more characters were not cited]`
}

const firstChars = (value: string, limit: number): string => {
  const chars = Array.from(value)
  return chars.length > limit ? `${chars.slice(0, limit - 1).join('')}…` : value
}

const isBoundedIdentifier = (value: unknown): value is string =>
  typeof value === 'string' &&
  value.trim().length > 0 &&
  value.length <= CHAT_CITE_IDENTIFIER_CHAR_LIMIT &&
  hasOnlyPairedUtf16Surrogates(value)

const isBoundedText = (value: unknown, limit: number): value is string =>
  typeof value === 'string' && Array.from(value).length <= limit && hasOnlyPairedUtf16Surrogates(value)

const readTerminal = (value: unknown): ChatCiteTerminal | undefined => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (Object.keys(record).some((key) => key !== 'id' && key !== 'title')) return undefined
  if (!isBoundedIdentifier(record.id) || !isBoundedText(record.title, CHAT_CITE_TERMINAL_TITLE_CHAR_LIMIT)) {
    return undefined
  }
  return { id: record.id, title: record.title }
}

const COMMAND_KEYS = ['line', 'status', 'exitCode', 'actor', 'commandId']

const readCommand = (value: unknown): ChatCiteCommand | undefined => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (Object.keys(record).some((key) => !COMMAND_KEYS.includes(key))) return undefined
  // a command may span lines (a continuation, a heredoc): `\n` only
  if (!isBoundedText(record.line, CHAT_CITE_COMMAND_LINE_CHAR_LIMIT) || /\r/.test(record.line)) return undefined
  const command: { -readonly [K in keyof ChatCiteCommand]: ChatCiteCommand[K] } = { line: record.line }
  if (record.status !== undefined) {
    if (!TERMINAL_ACTIVITY_STATUSES.includes(record.status as TerminalActivityStatus)) return undefined
    command.status = record.status as TerminalActivityStatus
  }
  if (record.exitCode !== undefined) {
    if (!Number.isSafeInteger(record.exitCode)) return undefined
    command.exitCode = record.exitCode as number
  }
  if (record.actor !== undefined) {
    if (record.actor !== 'user' && record.actor !== 'agent') return undefined
    command.actor = record.actor
  }
  if (record.commandId !== undefined) {
    if (!isBoundedIdentifier(record.commandId)) return undefined
    command.commandId = record.commandId
  }
  return command
}

/** The cite as checked for encoding (or as decoded): undefined when its parts do not fit its source. */
const readCite = (cite: unknown): ChatCite | undefined => {
  if (!cite || typeof cite !== 'object') return undefined
  const { source, text, terminal, command } = cite as Record<string, unknown>
  if (!isChatCiteSource(source) || typeof text !== 'string') return undefined
  if (source === 'command') {
    const readTerminalValue = readTerminal(terminal)
    const readCommandValue = readCommand(command)
    if (!readTerminalValue || !readCommandValue) return undefined
    // a command cite stands for its command: an empty line needs output to show
    if (!readCommandValue.line.trim() && !text.trim()) return undefined
    return { source, text, terminal: readTerminalValue, command: readCommandValue }
  }
  if (text.trim().length === 0 || command !== undefined) return undefined
  if (source === 'terminal') {
    const readTerminalValue = readTerminal(terminal)
    return readTerminalValue ? { source, text, terminal: readTerminalValue } : undefined
  }
  return terminal === undefined ? { source, text } : undefined
}

const originOf = (cite: ChatCite): string =>
  isTerminalChatCiteSource(cite.source)
    ? JSON.stringify({
        source: cite.source,
        terminal: cite.terminal,
        ...(cite.command ? { command: cite.command } : {}),
      })
    : cite.source

/** The cite token of a cite, or undefined when its parts do not fit its source or cannot be encoded. */
export const encodeChatCiteMentionToken = (cite: ChatCite): string | undefined => {
  const checked = readCite(cite)
  if (!checked) return undefined
  const pair = encodeOpaqueStringPair(originOf(checked), checked.text)
  return pair === undefined ? undefined : `${CHAT_CITE_TOKEN_PREFIX}${pair}${CHAT_CITE_TOKEN_SUFFIX}`
}

/** The cite of a complete, canonical cite token; undefined for anything else. */
export const parseChatCiteMentionToken = (value: unknown): ChatCite | undefined => {
  if (typeof value !== 'string') return undefined
  const match = value.match(CHAT_CITE_TOKEN_PATTERN)
  if (!match) return undefined
  const pair = decodeOpaqueStringPair(match[1])
  if (!pair) return undefined
  const [origin, text] = pair
  if (isChatCiteSource(origin)) {
    return isTerminalChatCiteSource(origin) ? undefined : readCite({ source: origin, text })
  }
  if (!origin.startsWith('{')) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(origin)
  } catch {
    return undefined
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
  const { source, terminal, command, ...rest } = parsed as Record<string, unknown>
  if (Object.keys(rest).length > 0 || !isChatCiteSource(source) || !isTerminalChatCiteSource(source)) return undefined
  const cite = readCite({ source, text, terminal, command })
  // canonical only: the origin must be exactly what encoding writes
  return cite && originOf(cite) === origin ? cite : undefined
}

const singleLine = (text: string): string => text.replace(/\s+/g, ' ').trim()

/** A command cite as one line: `$ <command>`. */
const commandLabel = (cite: ChatCite): string => `$ ${singleLine(cite.command?.line ?? '') || '…'}`

/**
 * A command as quoted above its output: `$ <command>`, each further line of the command (a continuation, a heredoc)
 * marked `> ` like a shell's continuation prompt, so where the command ends and its output starts stays clear.
 */
export const chatCiteCommandTranscript = (line: string): string => `$ ${line.split('\n').join('\n> ')}`

/**
 * How a cite reads in one line of text: a command cite as `$ <command>`, any other as its text on one line, in
 * quotation marks (badges truncate it).
 */
export const chatCiteLabel = (cite: ChatCite): string =>
  cite.source === 'command' ? commandLabel(cite) : `“${singleLine(cite.text)}”`

/** The command's outcome as a cite names it: `exit 1`, `failed`, `running` … (empty for a plain success). */
export const chatCiteCommandOutcome = (command: ChatCiteCommand): string => {
  if (command.exitCode !== undefined && command.exitCode !== 0) return `exit ${command.exitCode}`
  switch (command.status) {
    case 'running':
      return 'running'
    case 'failed':
      return 'failed'
    case 'aborted':
      return 'aborted'
    case 'outcome-unknown':
      return 'outcome unknown'
    default:
      return ''
  }
}

/**
 * Where a terminal or command cite comes from, in one line: `Local · $ npm test · exit 1` (empty for chat cites).
 */
export const chatCiteOrigin = (cite: ChatCite): string => {
  if (!cite.terminal) return ''
  const parts = [cite.terminal.title || cite.terminal.id]
  if (cite.command) {
    parts.push(firstChars(commandLabel(cite), 80))
    const outcome = chatCiteCommandOutcome(cite.command)
    if (outcome) parts.push(outcome)
  }
  return parts.join(' · ')
}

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
    const label = cite.source === 'command' ? commandLabel(cite) : singleLine(cite.text)
    const shown = firstChars(label, CHAT_CITE_COMPACT_CHAR_LIMIT + 1)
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
 * it, the fragments are recognized by their shape. `gap` stands for what is missing between the two; a cut
 * cite says it itself.
 */
export const joinChatPreviewAroundCites = (head: string, tail: string, gap: string, full?: string): string => {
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
    return `${full.slice(0, headEnd)}${cut ? CHAT_CITE_ELISION : gap}${full.slice(Math.max(headEnd, tailStart))}`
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
  if (!headCut && !tailCut) return `${head}${gap}${tail}`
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
  terminal: 'terminal output',
  command: 'command',
}

const quoteMarkdownLines = (text: string): string =>
  text
    .split('\n')
    .map((line) => (line.length > 0 ? `> ${line}` : '>'))
    .join('\n')

/**
 * A cite as a Markdown block quote: a first line naming where it was selected (and for terminal cites, the tab and
 * the command's outcome), then its text (a command cite: `$ <command>`, then its output). Mention labels in the
 * text are broken with a zero-width space (`[\u200bMENTION_...`): inside a token they were inert, and a quote sent
 * again (a draft restored as text) must not turn them into live mentions.
 */
const quoteChatCite = (cite: ChatCite): string => {
  // the heading is plain text sent again with a restored draft: no line break, no live mention label
  const terminal = cite.terminal ? ` · ${inertMentionLabels(singleLine(cite.terminal.title || cite.terminal.id))}` : ''
  const outcome = cite.command ? chatCiteCommandOutcome(cite.command) : ''
  const heading = `[Cited ${CHAT_CITE_SOURCE_DESCRIPTIONS[cite.source]}${terminal}${outcome ? ` · ${outcome}` : ''}]`
  const body = cite.command
    ? [chatCiteCommandTranscript(cite.command.line), ...(cite.text ? [cite.text] : [])].join('\n')
    : cite.text
  return quoteMarkdownLines(`${heading}\n${inertMentionLabels(body)}`)
}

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
