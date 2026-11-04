import assert from 'node:assert/strict'
import { StreamReasoningExtractor, createStreamReasoningExtractor } from './stream_reasoning_extractor'

const runCase = (name: string, fn: () => void): void => {
  fn()
  console.log(`PASS ${name}`)
}

const prng = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

const textChunk = (text: string) => ({ content: text })
const rawDelta = (delta: Record<string, unknown>) => ({ choices: [{ delta }] })

/** feeds text chunks (no provider reasoning fields) and returns the visible text, reasoning and per-chunk outputs */
const feed = (extractor: StreamReasoningExtractor, chunks: string[]) => {
  const outputs = chunks.map((chunk) => extractor.processChunk(textChunk(chunk), rawDelta({ content: chunk })))
  return {
    content: outputs.map((output) => output.content).join(''),
    reasoning: extractor.getReasoningContent(),
    outputs
  }
}

const splitRandomly = (text: string, rand: () => number): string[] => {
  const chunks: string[] = []
  let cursor = 0
  while (cursor < text.length) {
    const size = 1 + Math.floor(rand() * 6)
    chunks.push(text.slice(cursor, cursor + size))
    cursor += size
  }
  return chunks
}

runCase('<think> tags in the content are visible text and never reasoning', () => {
  const result = feed(createStreamReasoningExtractor(), ['<think>plan', ' it</think>', 'answer'])
  assert.equal(result.content, '<think>plan it</think>answer')
  assert.equal(result.reasoning, '')
})

runCase('text is never held back at a chunk boundary', () => {
  const extractor = createStreamReasoningExtractor()
  assert.equal(extractor.processChunk(textChunk('a <th'), rawDelta({})).content, 'a <th')
  assert.equal(extractor.processChunk(textChunk('ink> b'), rawDelta({})).content, 'ink> b')
  assert.equal(extractor.processChunk(textChunk('<'), rawDelta({})).content, '<', 'a lone tag prefix at the end')
  assert.equal(extractor.getReasoningContent(), '')
})

runCase('provider reasoning fields are reasoning; tags beside them stay text', () => {
  for (const field of ['reasoning_content', 'reasoning', 'thinking']) {
    const extractor = createStreamReasoningExtractor()
    const outputs = [
      extractor.processChunk(textChunk(''), rawDelta({ [field]: 'r1' })),
      extractor.processChunk(textChunk('<think>x</think>'), rawDelta({ [field]: 'r2' })),
      extractor.processChunk(textChunk('done'), rawDelta({}))
    ]
    assert.deepEqual(outputs.map((output) => output.reasoning), ['r1', 'r2', ''], field)
    assert.equal(outputs.map((output) => output.content).join(''), '<think>x</think>done', field)
    assert.equal(extractor.getReasoningContent(), 'r1r2', field)
  }
  // an empty string is no reasoning: the first non-empty field decides
  const emptyFirst = createStreamReasoningExtractor()
  emptyFirst.processChunk(textChunk(''), rawDelta({ reasoning_content: '', reasoning: 'r' }))
  assert.equal(emptyFirst.getReasoningContent(), 'r')
})

runCase('reasoning_details text is joined in index order, from an array or an object', () => {
  const fromArray = createStreamReasoningExtractor()
  const arrayOut = fromArray.processChunk(
    textChunk(''),
    rawDelta({ reasoning_details: [{ index: 1, text: 'b' }, { index: 0, text: 'a' }, { index: 2, data: 'opaque' }] })
  )
  assert.equal(arrayOut.reasoning, 'ab', 'entries without text (encrypted) carry no readable reasoning')
  const fromObject = createStreamReasoningExtractor()
  const objectOut = fromObject.processChunk(textChunk(''), rawDelta({ reasoning_details: { x: { index: 1, text: 'd' }, y: { index: 0, text: 'c' } } }))
  assert.equal(objectOut.reasoning, 'cd')
})

runCase('the first field that carries reasoning fixes the source for the rest of the stream', () => {
  const direct = createStreamReasoningExtractor()
  direct.processChunk(textChunk(''), rawDelta({ reasoning_content: 'a', reasoning_details: [{ text: 'A' }] }))
  direct.processChunk(textChunk(''), rawDelta({ reasoning_details: [{ text: 'B' }] }))
  direct.processChunk(textChunk(''), rawDelta({ reasoning_content: 'b' }))
  assert.equal(direct.getReasoningContent(), 'ab', 'the same text is not counted twice from both fields')
  const details = createStreamReasoningExtractor()
  details.processChunk(textChunk(''), rawDelta({ reasoning_details: [{ text: 'A' }] }))
  details.processChunk(textChunk(''), rawDelta({ reasoning: 'x', reasoning_details: [{ text: 'B' }] }))
  assert.equal(details.getReasoningContent(), 'AB')
})

runCase('property: the visible text is exactly the content, chunk by chunk, for any chunking', () => {
  const rand = prng(20261020)
  const alphabet = ['a', ' ', '<', '>', '/', 'think', 'thinking', '<think>', '</think>', '< think >', '<thought>', 'x<', '\n']
  for (let world = 0; world < 400; world += 1) {
    const parts = Array.from({ length: 1 + Math.floor(rand() * 12) }, () => alphabet[Math.floor(rand() * alphabet.length)])
    const text = parts.join('')
    const chunks = splitRandomly(text, rand)
    const result = feed(createStreamReasoningExtractor(), chunks)
    assert.equal(result.content, text, `world ${world}: ${JSON.stringify(chunks)}`)
    assert.equal(result.reasoning, '')
    result.outputs.forEach((output, index) => assert.equal(output.content, chunks[index]))
  }
})
