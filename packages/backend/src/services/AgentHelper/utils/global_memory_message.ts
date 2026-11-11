import { createHash } from 'node:crypto'
import { HumanMessage, type BaseMessage } from '@langchain/core/messages'
import { TokenManager } from '../TokenManager'
import { buildMemoryPromptBlock } from '../prompts'
import { cloneMessageWithPatch } from '../../llmCore/message_clone'

/**
 * The user's global memory (MEMORY.md) reaches the main model as its own user-role message (GLOBAL_MEMORY_MD block),
 * not inside the system prompt, so the system prompt stays byte-stable (and the provider's prompt cache keeps
 * matching when the memory changes). The message is inserted
 * before a turn's input only when the model would otherwise not see the current memory, and compaction carries it
 * across the cut.
 */

export const GLOBAL_MEMORY_KWARG = 'gyshell_memory'

export interface GlobalMemoryMarker {
  readonly v: 1
  /** sha256 hex of the exact memory block text */
  readonly digest: string
}

export function globalMemoryDigest(blockText: string): string {
  return createHash('sha256').update(blockText, 'utf8').digest('hex')
}

/** Memory block text the model sees and its digest. */
export function buildGlobalMemoryBlock(snapshot: { memoryFilePath: string; memoryContent: string }): {
  text: string
  digest: string
} {
  const text = buildMemoryPromptBlock(snapshot)
  return { text, digest: globalMemoryDigest(text) }
}

export function createGlobalMemoryMessage(block: { text: string; digest: string }, messageId: string): HumanMessage {
  const marker: GlobalMemoryMarker = { v: 1, digest: block.digest }
  return new HumanMessage({
    content: block.text,
    additional_kwargs: { _gyshellMessageId: messageId, [GLOBAL_MEMORY_KWARG]: marker }
  })
}

/** Digest of a global memory message, or null for any other message. */
export function readGlobalMemoryDigest(message: BaseMessage | null | undefined): string | null {
  if (!message || message.type !== 'human') return null
  const marker = (message as any).additional_kwargs?.[GLOBAL_MEMORY_KWARG]
  if (!marker || typeof marker !== 'object' || marker.v !== 1) return null
  return typeof marker.digest === 'string' && marker.digest.length > 0 ? marker.digest : null
}

export function isGlobalMemoryMessage(message: BaseMessage | null | undefined): boolean {
  return readGlobalMemoryDigest(message) !== null
}

/**
 * First index of the conversation the model sees after the leading system messages: the last compaction marker
 * (same boundary as the request history and the bounded runtime window), or the first non-system message.
 */
export function modelVisibleTailStart(messages: readonly BaseMessage[]): number {
  let leadingSystemCount = 0
  while (leadingSystemCount < messages.length && messages[leadingSystemCount]?.type === 'system') leadingSystemCount += 1
  let lastCompactionIndex = -1
  for (let index = 0; index < messages.length; index += 1) {
    if (TokenManager.hasLastCompactionFlag(messages[index])) lastCompactionIndex = index
  }
  return Math.max(lastCompactionIndex, leadingSystemCount)
}

/** Index of the latest global memory message at or after `from`, or -1. */
function latestGlobalMemoryIndex(messages: readonly BaseMessage[], from = 0): number {
  for (let index = messages.length - 1; index >= from; index -= 1) {
    if (isGlobalMemoryMessage(messages[index])) return index
  }
  return -1
}

/**
 * True when the model would not see memory `digest` as its latest memory: no memory message in the visible window,
 * or the latest visible one holds other content (memory changed, also when it changed back to older content).
 */
export function needsGlobalMemoryMessage(messages: readonly BaseMessage[], digest: string): boolean {
  const index = latestGlobalMemoryIndex(messages, modelVisibleTailStart(messages))
  return index < 0 || readGlobalMemoryDigest(messages[index]) !== digest
}

export function withoutGlobalMemoryMessages(messages: BaseMessage[]): BaseMessage[] {
  const kept = messages.filter((message) => !isGlobalMemoryMessage(message))
  return kept.length === messages.length ? messages : kept
}

/**
 * Compaction inserts a summary at `insertionIndex` and the model then sees only what follows it. When the latest
 * memory message lies before the cut, returns a copy (new id) to place right after the summary; otherwise null.
 */
export function globalMemoryCarryForCompaction(
  messages: readonly BaseMessage[],
  insertionIndex: number,
  newMessageId: () => string
): BaseMessage | null {
  const index = latestGlobalMemoryIndex(messages)
  if (index < 0 || index >= insertionIndex) return null
  const source = messages[index]
  // exact copy (content and marker) under a new id
  return cloneMessageWithPatch(source, {
    additionalKwargs: { ...((source as any).additional_kwargs || {}), _gyshellMessageId: newMessageId() }
  })
}
