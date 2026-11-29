/** Loaded only for history search. Use the same GFM tokenizer, AST-to-HTML-tree
 * transform and defaults as ChatMarkdown's ReactMarkdown + remark-gfm. Neither
 * HTML nor a React component is evaluated here, and no image/link is resolved. */
import { fromMarkdown } from 'mdast-util-from-markdown'
import { gfmFromMarkdown } from 'mdast-util-gfm'
import { toHast } from 'mdast-util-to-hast'
import { gfm } from 'micromark-extension-gfm'
import type { Nodes } from 'hast'
import { CHAT_SEARCH_BLOCK_TAGS } from './chatSearch'
import { getVisibleMentionText } from './chatMentions'

const gfmSyntax = { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] }

export function getChatSearchBlocks(role: string, content: string): string[] {
  if (!content) return []
  if (role === 'user') return [getVisibleMentionText(content)]
  // System rows are hidden by chatRenderModel in both transcript modes.
  if (role !== 'assistant') return []

  // A single line of letters/numbers/spaces cannot contain GFM syntax.
  // CommonMark's four-space indentation is still code (whitespace-preserving).
  if (!content.startsWith('    ') && !/[^\p{L}\p{N} ]/u.test(content)) {
    return [content.trim().replace(/ +/g, ' ')]
  }
  const root = toHast(fromMarkdown(content, gfmSyntax), { allowDangerousHtml: true })
  const blocks: string[] = []
  let block = ''
  let pendingSpace = false
  const flush = () => {
    if (block) blocks.push(block)
    block = ''
    pendingSpace = false
  }
  // With normal whitespace, trim collapsible space at block boundaries and
  // collapse it across inline nodes. NBSP and other Unicode spaces are literal.
  const text = (value: string, preserve: boolean) => {
    if (!value) return
    if (!preserve) {
      const normalized = value.replace(/[\t\n\f\r ]+/g, ' ')
      const body = normalized.replace(/^ | $/g, '')
      if (normalized.startsWith(' ')) pendingSpace = true
      if (!body) return
      if (pendingSpace && block) block += ' '
      block += body
      pendingSpace = normalized.endsWith(' ')
    } else {
      if (pendingSpace && block) block += ' '
      block += value
      pendingSpace = false
    }
  }
  const visit = (node: Nodes, preserve: boolean): void => {
    if (node.type === 'text' || node.type === 'raw') {
      // ReactMarkdown renders raw HTML nodes as literal strings (not HTML).
      text(node.value, preserve)
    } else if (node.type === 'root') {
      node.children.forEach((child) => visit(child, preserve))
    } else if (node.type === 'element') {
      const { tagName, properties } = node
      if (tagName === 'img') {
        // ChatMarkdownImage draws data: alt text as a plain inline string.
        // Other image widgets depend on runtime state and aren't body text.
        if (/^\s*data:/i.test(String(properties.src))) text(String(properties.alt || ''), preserve)
        else flush()
      } else if (tagName === 'br' || tagName === 'hr') {
        flush()
      } else if (tagName !== 'input' && !('dataFootnoteBackref' in properties) &&
          !(Array.isArray(properties.className) && properties.className.includes('sr-only'))) {
        const boundary = CHAT_SEARCH_BLOCK_TAGS.has(tagName)
        if (boundary) flush()
        node.children.forEach((child) => visit(child, preserve || tagName === 'code' || tagName === 'pre'))
        if (boundary) flush()
      }
    }
  }
  visit(root, false)
  flush()
  return blocks
}
