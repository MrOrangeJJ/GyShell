import { extractText } from '../../llmCore/text'

type ReasoningMode = 'unknown' | 'raw_reasoning_content' | 'raw_reasoning_details'

function normalizeRawReasoning(rawChunk: any): { direct: string; fromDetails: string } {
  const delta = rawChunk?.choices?.[0]?.delta
  const directCandidates = [delta?.reasoning_content, delta?.reasoning, delta?.thinking]
  const direct = directCandidates.find((v) => typeof v === 'string' && v.length > 0) || ''

  const details = delta?.reasoning_details
  if (!details) {
    return { direct, fromDetails: '' }
  }

  if (Array.isArray(details)) {
    const text = details
      .filter((item) => item && typeof item.text === 'string')
      .sort((a, b) => Number(a?.index ?? 0) - Number(b?.index ?? 0))
      .map((item) => item.text as string)
      .join('')
    return { direct, fromDetails: text }
  }

  if (typeof details === 'object') {
    const text = Object.values(details as Record<string, any>)
      .filter((item) => item && typeof item.text === 'string')
      .sort((a, b) => Number(a?.index ?? 0) - Number(b?.index ?? 0))
      .map((item) => item.text as string)
      .join('')
    return { direct, fromDetails: text }
  }

  return { direct, fromDetails: '' }
}

/**
 * Splits one Chat Completions stream into visible text and reasoning. Reasoning comes only from provider fields
 * (reasoning_content / reasoning / thinking, or the text of reasoning_details); the first chunk that carries any
 * fixes which of the two the stream uses. Content text, `<think>`-style tags included, is always visible text and is
 * returned with the chunk it arrived in: raw tags are never parsed heuristically (a model may write such a tag as
 * ordinary text, and a guess would hide it), so nothing is held back.
 */
export class StreamReasoningExtractor {
  private mode: ReasoningMode = 'unknown'
  private reasoningBuffer = ''

  processChunk(processedChunk: any, rawChunk: any): { content: string; reasoning: string } {
    const content = extractText(processedChunk?.content)
    const raw = normalizeRawReasoning(rawChunk)

    if (this.mode === 'unknown') {
      if (raw.direct) {
        this.mode = 'raw_reasoning_content'
      } else if (raw.fromDetails) {
        this.mode = 'raw_reasoning_details'
      }
    }

    const reasoning =
      this.mode === 'raw_reasoning_content' ? raw.direct : this.mode === 'raw_reasoning_details' ? raw.fromDetails : ''
    this.reasoningBuffer += reasoning
    return { content, reasoning }
  }

  getReasoningContent(): string {
    return this.reasoningBuffer
  }
}

export function createStreamReasoningExtractor(): StreamReasoningExtractor {
  return new StreamReasoningExtractor()
}
