import { compactChatCiteMentionTokens } from './chatCites'

/**
 * Title a chat gets from its first user message: the message on one line, its cites flattened to short quotations
 * (a cite token holds the whole cited text). Backend and desktop build titles with it, each from the message text it
 * has (a client may hold only a bounded preview of a long message until it loads the rest).
 */
export const buildAutoSessionTitle = (content: string): string => {
  const normalized = compactChatCiteMentionTokens(String(content || ''))
    .replace(/\s+/g, ' ')
    .trim()
  return normalized || 'New Chat'
}
