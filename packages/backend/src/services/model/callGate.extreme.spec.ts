import assert from 'node:assert/strict'
import { AIMessage, AIMessageChunk, ChatMessageChunk, HumanMessage, SystemMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages'
import { toJsonSchema } from '@langchain/core/utils/json_schema'
import { z } from 'zod'
import { isAbortError } from '../AgentHelper/utils/runtime'
import { OPENAI_CHAT_DESCRIPTOR, OPENAI_CHAT_REGISTRATION } from './adapters/openaiChat'
import {
  createModelCallGate,
  defaultPlainToolInstruction,
  defaultPlainToolName,
  type CallRunContext,
  type ModelCallSpan,
  type ModelRoleBinding
} from './callGate'
import { CallPolicyError } from './callPolicy'
import { digestOf } from './canonical'
import {
  isTerminalEvent,
  type CapabilityMap,
  type ModelRole,
  type NativeReplayEntry,
  type NormalizedEvent,
  type PreparedRequest,
  type ProviderRegistrationV1,
  type ReplayProjection,
  type TargetIdentity
} from './contracts'
import { ModelCallCancelledError, ModelCallError, ModelGateError } from './errors'
import type { NativeSidecarRecord } from './nativeSidecar'
import { prepareForTarget, withNativeReplay } from './prepareForTarget'
import { createProviderRegistrationRegistry } from './registry'

const runCase = async (name: string, fn: () => Promise<void> | void): Promise<void> => {
  await fn()
  console.log(`PASS ${name}`)
}

// Seeded PRNG (mulberry32) so property failures are reproducible from the printed seed.
const prng = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

const target = (capabilities: Partial<CapabilityMap> = {}, overrides: Partial<TargetIdentity> = {}): TargetIdentity => {
  const fields = {
    apiType: 'openai-chat' as const,
    provider: 'openai',
    model: 'gpt-4o',
    modelItemId: 'm',
    dialect: 'none' as const,
    credentialRef: 'ref',
    capabilities: { ...OPENAI_CHAT_DESCRIPTOR.defaultCapabilities, ...capabilities },
    contextWindow: 128000,
    adapterVersion: OPENAI_CHAT_DESCRIPTOR.adapterVersion,
    ...overrides
  }
  return { ...fields, targetFingerprint: digestOf(fields) } as TargetIdentity
}

const RUN: CallRunContext = { sessionId: 's1', turnId: 't1', physicalRunId: 'p1', attemptId: 'a1' }

const readFileTool = (name = 'read_file') => ({
  type: 'function' as const,
  function: {
    name,
    description: 'read a file',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] }
  }
})

const abortError = () => Object.assign(new Error('This operation was aborted'), { name: 'AbortError' })

const rawDelta = (delta: Record<string, unknown>, finish: string | null = null) => ({
  id: 'chatcmpl-1',
  choices: [{ index: 0, delta, finish_reason: finish }]
})

const textChunk = (text: string, raw?: Record<string, unknown>) =>
  new AIMessageChunk({ content: text, ...(raw ? { additional_kwargs: { __raw_response: raw } } : {}) })

const finishChunk = (reason: string) =>
  new AIMessageChunk({
    content: '',
    response_metadata: { finish_reason: reason },
    usage_metadata: { input_tokens: 10, output_tokens: 5, total_tokens: 15 }
  })

/** payload-free tool-call finish (GLM via OpenRouter), the pre-gate non-stream fallback trigger */
const emptyToolCallFinishChunk = () =>
  new ChatMessageChunk({
    content: '',
    role: '',
    response_metadata: { finish_reason: 'tool_calls', usage: { prompt_tokens: 9, completion_tokens: 1, total_tokens: 10 } }
  } as any)

interface StreamContext {
  readonly messages: BaseMessage[]
  readonly tools: any[]
  readonly signal?: AbortSignal
  readonly call: number
}

interface FakeScript {
  stream?: (ctx: StreamContext) => AsyncGenerator<unknown>
  invoke?: (ctx: StreamContext) => Promise<unknown>
  /** omit invoke() from bound runnables (transport cannot make a recovery request) */
  noInvoke?: boolean
}

/** LangChain-shaped chat transport (ChatOpenAI surface used by the openai-chat adapter). */
class FakeChat {
  readonly bindCalls: any[][] = []
  readonly streamRequests: BaseMessage[][] = []
  readonly invokeRequests: BaseMessage[][] = []
  streamCalls = 0
  invokeCalls = 0
  chunksYielded = 0
  closed = 0

  constructor(private readonly script: FakeScript) {}

  bindTools(tools: any[]) {
    this.bindCalls.push(tools)
    return this.runnable(tools)
  }

  stream(messages: BaseMessage[], options: { signal?: AbortSignal }) {
    return this.runnable([]).stream(messages, options)
  }

  private runnable(tools: any[]) {
    const self = this
    const bound: {
      stream: (messages: BaseMessage[], options: { signal?: AbortSignal }) => AsyncGenerator<unknown>
      invoke?: (messages: BaseMessage[], options: { signal?: AbortSignal }) => Promise<unknown>
    } = {
      stream: async function* (messages: BaseMessage[], options: { signal?: AbortSignal }) {
        self.streamCalls += 1
        self.streamRequests.push(messages)
        const ctx = { messages, tools, signal: options?.signal, call: self.streamCalls }
        if (!self.script.stream) throw new Error('no stream script')
        try {
          for await (const chunk of self.script.stream(ctx)) {
            self.chunksYielded += 1
            yield chunk
          }
        } finally {
          self.closed += 1
        }
      }
    }
    if (!this.script.noInvoke) {
      bound.invoke = async (messages: BaseMessage[], options: { signal?: AbortSignal }) => {
        self.invokeCalls += 1
        self.invokeRequests.push(messages)
        if (!self.script.invoke) throw new Error('no invoke script')
        return await self.script.invoke({ messages, tools, signal: options?.signal, call: self.invokeCalls })
      }
    }
    return bound
  }
}

const gateFor = (fake: FakeChat, options: { spans?: ModelCallSpan[]; builds?: unknown[][] } = {}) =>
  createModelCallGate({
    roles: {
      main: {
        target: target(),
        // records the arguments of each client build (the gate passes none: no policy, no temperature)
        transportFactory: (...args: unknown[]) => {
          options.builds?.push(args)
          return fake
        }
      }
    },
    ...(options.spans ? { onSpan: (span) => options.spans?.push(span) } : {}),
    createCallId: (() => {
      let next = 0
      return () => `call-${(next += 1)}`
    })()
  })

/** A streamed decision answer: one call of the decision tool named `name` (the plain-tool wire). */
const decisionAnswer = (name: string, args: unknown) =>
  async function* () {
    yield new AIMessageChunk({ content: '', tool_call_chunks: [{ index: 0, id: 'c1', name, args: JSON.stringify(args) }] })
  }

const collect = async (iterable: AsyncIterable<NormalizedEvent>): Promise<NormalizedEvent[]> => {
  const events: NormalizedEvent[] = []
  for await (const event of iterable) events.push(event)
  return events
}

/** envelope invariants every call's event sequence must satisfy */
const assertSequence = (events: NormalizedEvent[]): NormalizedEvent => {
  assert.ok(events.length >= 2, 'a call emits at least started + terminal')
  assert.equal(events[0].type, 'started')
  events.forEach((event, index) => {
    assert.equal(event.seq, index, 'seq is dense and monotonic')
    assert.equal(event.callId, events[0].callId)
    assert.equal(event.sessionId, RUN.sessionId)
    assert.equal(event.attemptId, RUN.attemptId)
  })
  const terminals = events.filter(isTerminalEvent)
  assert.equal(terminals.length, 1, 'exactly one terminal')
  assert.equal(events[events.length - 1], terminals[0], 'the terminal is last')
  assert.equal(events.filter((event) => event.type === 'started').length, 1)
  return terminals[0]
}

const textOf = (events: NormalizedEvent[], type: 'text_delta' | 'reasoning_delta' = 'text_delta') =>
  events.map((event) => (event.type === type ? event.delta : '')).join('')

const main = async () => {
  await runCase('free-form call: started on the first chunk, ordered deltas, completed result in app identities', async () => {
    const fake = new FakeChat({
      stream: async function* () {
        yield textChunk('Hel')
        yield textChunk('lo')
        yield new AIMessageChunk({
          content: '',
          tool_call_chunks: [{ index: 0, id: 'call_1', name: 'read_file', args: '{"path":' }]
        })
        yield new AIMessageChunk({ content: '', tool_call_chunks: [{ index: 0, args: '"a.txt"}' }] })
        yield finishChunk('tool_calls')
      }
    })
    const spans: ModelCallSpan[] = []
    const builds: unknown[][] = []
    const gate = gateFor(fake, { spans, builds })
    const transcript = [new SystemMessage('sys'), new HumanMessage('hi')]
    const before = JSON.stringify(transcript)
    let chunksAtStarted = -1
    const events: NormalizedEvent[] = []
    for await (const event of gate.stream({ role: 'main', callSite: 'main_turn', messages: transcript, tools: [readFileTool()], run: RUN })) {
      if (event.type === 'started') chunksAtStarted = fake.chunksYielded
      events.push(event)
    }
    const terminal = assertSequence(events)
    assert.equal(chunksAtStarted, 1, 'started is emitted with the first provider chunk, not before')
    assert.equal(textOf(events), 'Hello')
    assert.deepEqual(
      events.filter((event) => event.type === 'text_delta').map((event) => (event as any).delta),
      ['Hel', 'lo']
    )
    const toolDeltas = events.filter((event) => event.type === 'tool_call_delta')
    assert.equal(toolDeltas.length, 2)
    assert.deepEqual((toolDeltas[0] as any).toolCalls, [{ index: 0, wireCallId: 'call_1', wireToolName: 'read_file', argsDelta: '{"path":' }])
    assert.ok(events.some((event) => event.type === 'usage'))
    assert.equal(terminal.type, 'completed')
    const result = (terminal as any).result
    assert.equal(result.message.content, 'Hello')
    assert.deepEqual(
      result.message.tool_calls.map((call: any) => ({ name: call.name, id: call.id, args: call.args })),
      [{ name: 'read_file', id: 'call_1', args: { path: 'a.txt' } }]
    )
    assert.deepEqual(result.stop, { reason: 'tool_calls' })
    assert.deepEqual(result.usage, { inputTokens: 10, outputTokens: 5, totalTokens: 15 })
    assert.equal(result.reasoningText, '')
    assert.equal(result.fallback, undefined)
    assert.equal(result.skippedEmptyChunks, undefined, 'no metadata-only chunk was skipped')
    assert.equal(typeof result.requestFingerprint, 'string')
    // wire construction: bindTools([tools]) exactly once, with a mutable copy of the frozen prepared tools
    assert.equal(fake.bindCalls.length, 1)
    assert.deepEqual(fake.bindCalls[0], [readFileTool()])
    assert.equal(Object.isFrozen(fake.bindCalls[0][0].function), false)
    assert.deepEqual(builds, [[]], 'one client, built without call options (no temperature)')
    // projection purity: the transport got copies; the caller's transcript is untouched
    assert.notEqual(fake.streamRequests[0][1], transcript[1])
    ;(fake.streamRequests[0][1] as any).content = 'mutated'
    assert.equal(JSON.stringify(transcript), before)
    assert.equal(spans.length, 1)
    assert.equal(spans[0].outcome, 'completed')
    assert.equal(spans[0].providerChunks, 5)
    assert.equal(spans[0].requestFingerprint, result.requestFingerprint)
  })

  await runCase('raw <think> stays visible text; provider reasoning fields become reasoning deltas', async () => {
    const tagged = new FakeChat({
      stream: async function* () {
        yield textChunk('<think>abc')
        yield textChunk('</think>answer')
        yield finishChunk('stop')
      }
    })
    const taggedEvents = await collect(gateFor(tagged).stream({ role: 'main', callSite: 'main_turn', messages: [new HumanMessage('q')], run: RUN }))
    assertSequence(taggedEvents)
    assert.equal(textOf(taggedEvents), '<think>abc</think>answer')
    assert.equal(textOf(taggedEvents, 'reasoning_delta'), '')
    assert.equal((taggedEvents[taggedEvents.length - 1] as any).result.reasoningText, '')

    const native = new FakeChat({
      stream: async function* () {
        yield textChunk('', rawDelta({ reasoning_content: 'step 1. ' }))
        yield textChunk('', rawDelta({ reasoning_content: 'step 2.' }))
        yield textChunk('done', rawDelta({ content: 'done' }))
        yield finishChunk('stop')
      }
    })
    const nativeEvents = await collect(gateFor(native).stream({ role: 'main', callSite: 'main_turn', messages: [new HumanMessage('q')], run: RUN }))
    assertSequence(nativeEvents)
    assert.equal(textOf(nativeEvents, 'reasoning_delta'), 'step 1. step 2.')
    assert.equal(textOf(nativeEvents), 'done')
    const result = (nativeEvents[nativeEvents.length - 1] as any).result
    assert.equal(result.reasoningText, 'step 1. step 2.')
    assert.equal(result.rawChunks.length, 3, 'raw provider chunks are kept for debug persistence')
    // reasoning precedes text within a chunk, and the first reasoning delta precedes the first text delta
    assert.ok(nativeEvents.findIndex((e) => e.type === 'reasoning_delta') < nativeEvents.findIndex((e) => e.type === 'text_delta'))
  })

  await runCase('stop reason is the provider finish reason of the final response, not the aggregated metadata', async () => {
    // OpenRouter repeats finish_reason on its usage chunk; LangChain concatenates string metadata ("stopstop")
    const spans: ModelCallSpan[] = []
    const repeated = new FakeChat({
      stream: async function* () {
        yield textChunk('OK', rawDelta({ role: 'assistant', content: 'OK' }))
        yield new AIMessageChunk({ content: '', response_metadata: { finish_reason: 'stop' }, additional_kwargs: { __raw_response: rawDelta({}, 'stop') } })
        yield new AIMessageChunk({
          content: '',
          response_metadata: { finish_reason: 'stop' },
          usage_metadata: { input_tokens: 12, output_tokens: 2, total_tokens: 14 },
          additional_kwargs: { __raw_response: { ...rawDelta({}, 'stop'), usage: { prompt_tokens: 12, completion_tokens: 2, total_tokens: 14 } } }
        })
      }
    })
    const events = await collect(gateFor(repeated, { spans }).stream({ role: 'main', callSite: 'main_turn', messages: [new HumanMessage('q')], run: RUN }))
    const terminal = assertSequence(events) as any
    assert.equal(terminal.type, 'completed')
    assert.equal(terminal.result.message.response_metadata.finish_reason, 'stopstop', 'precondition: the aggregate is concatenated')
    assert.deepEqual(terminal.result.stop, { reason: 'stop' })
    assert.equal(spans[0].stopReason, 'stop')

    // after a recovery, the reason is the recovery response's own (the stream said tool_calls)
    const recovered = new FakeChat({
      stream: async function* () {
        yield textChunk('', rawDelta({}, 'tool_calls'))
        yield emptyToolCallFinishChunk()
      },
      invoke: async () => new AIMessage({ content: 'answer', response_metadata: { finish_reason: 'stop' } })
    })
    const recoveredEvents = await collect(
      gateFor(recovered).stream({ role: 'main', callSite: 'main_turn', messages: [new HumanMessage('q')], tools: [readFileTool()], run: RUN })
    )
    const recoveredTerminal = assertSequence(recoveredEvents) as any
    assert.equal(recoveredTerminal.result.fallback.reason, 'non_stream_fallback')
    assert.deepEqual(recoveredTerminal.result.stop, { reason: 'stop' })
    assert.equal(recoveredTerminal.result.rawChunks.length, 1, 'the stream raw payload is still kept')

    // no finish reason anywhere: no stop field
    const silent = new FakeChat({
      stream: async function* () {
        yield textChunk('x')
      }
    })
    const silentTerminal = assertSequence(await collect(gateFor(silent).stream({ role: 'main', callSite: 'main_turn', messages: [new HumanMessage('q')], run: RUN }))) as any
    assert.equal(silentTerminal.result.stop, undefined)
  })

  await runCase('a call without tools streams from the bare transport (no bindTools); skipped metadata-only chunks are counted', async () => {
    const fake = new FakeChat({
      stream: async function* () {
        // a metadata-free generic chunk before any output is skipped by the aggregate (pre-gate SKIPPED_EMPTY_GENERIC_CHUNKS_KEY)
        yield new ChatMessageChunk({ content: '', role: '' } as any)
        yield textChunk('ok')
      }
    })
    const events = await collect(gateFor(fake).stream({ role: 'main', callSite: 'main_turn', messages: [new HumanMessage('q')], run: RUN }))
    const terminal = assertSequence(events) as any
    assert.equal(terminal.type, 'completed')
    assert.equal(terminal.result.message.content, 'ok')
    assert.equal(terminal.result.skippedEmptyChunks, 1)
    assert.equal(fake.bindCalls.length, 0)
    assert.equal(fake.streamCalls, 1)
  })

  await runCase('errors before the first chunk: started is synthesized, stage pre-header, classification decides retry', async () => {
    const unauthorized = new FakeChat({
      // eslint-disable-next-line require-yield
      stream: async function* () {
        throw Object.assign(new Error('401 Incorrect API key provided'), { status: 401 })
      }
    })
    const events = await collect(gateFor(unauthorized).stream({ role: 'main', callSite: 'main_turn', messages: [new HumanMessage('q')], run: RUN }))
    assert.deepEqual(events.map((event) => event.type), ['started', 'failed'])
    const failed = events[1] as any
    assert.equal(failed.classification.kind, 'auth')
    assert.equal(failed.classification.retryable, false)
    assert.equal(failed.classification.stage, 'pre-header')
    assert.equal(failed.afterStream, undefined)
    assert.equal(failed.partial.message, null)
    assert.equal(failed.partial.partialText, '')

    // stream() itself rejecting (request construction in the transport) is the same stage
    const rejecting = {
      bindTools: () => ({
        stream: async () => {
          throw Object.assign(new Error('rate limited'), { status: 429 })
        }
      })
    }
    const gate = createModelCallGate({ roles: { main: { target: target(), transportFactory: () => rejecting } } })
    const rejected = await collect(gate.stream({ role: 'main', callSite: 'main_turn', messages: [new HumanMessage('q')], tools: [readFileTool()], run: RUN }))
    assert.deepEqual(rejected.map((event) => event.type), ['started', 'failed'])
    assert.equal((rejected[1] as any).classification.kind, 'rate_limit')
    assert.equal((rejected[1] as any).classification.retryable, true)
    assert.equal((rejected[1] as any).classification.stage, 'pre-header')
  })

  await runCase('a stream that ends without any chunk fails as empty_response (no provider output)', async () => {
    const fake = new FakeChat({ stream: async function* () {} })
    const events = await collect(gateFor(fake).stream({ role: 'main', callSite: 'main_turn', messages: [new HumanMessage('q')], run: RUN }))
    assert.deepEqual(events.map((event) => event.type), ['started', 'failed'])
    const failed = events[1] as any
    assert.equal(failed.classification.kind, 'empty_response')
    assert.equal(failed.classification.retryable, true)
    assert.equal(failed.classification.stage, 'pre-header')
    assert.equal(failed.afterStream, true)
  })

  await runCase('mid-stream failure keeps the partial turn (text, raw chunks, reconciled message)', async () => {
    const fake = new FakeChat({
      stream: async function* () {
        yield textChunk('partial ', rawDelta({ content: 'partial ' }))
        yield textChunk('answer')
        throw new TypeError('terminated')
      }
    })
    const events = await collect(gateFor(fake).stream({ role: 'main', callSite: 'main_turn', messages: [new HumanMessage('q')], run: RUN }))
    const terminal = assertSequence(events) as any
    assert.equal(terminal.type, 'failed')
    assert.equal(terminal.classification.kind, 'network')
    assert.equal(terminal.classification.retryable, true)
    assert.equal(terminal.classification.stage, 'streaming')
    assert.equal(terminal.partial.partialText, 'partial answer')
    assert.equal(terminal.partial.message.content, 'partial answer')
    assert.equal(terminal.partial.rawChunks.length, 1)
    assert.equal(textOf(events), 'partial answer')
  })

  await runCase('cancellation: caller abort mid-stream, timeout reason, pre-aborted signal never builds a transport', async () => {
    const controller = new AbortController()
    const fake = new FakeChat({
      stream: async function* (ctx) {
        yield textChunk('first')
        if (ctx.signal?.aborted) throw abortError()
        yield textChunk('never')
      }
    })
    const events: NormalizedEvent[] = []
    for await (const event of gateFor(fake).stream({ role: 'main', callSite: 'main_turn', messages: [new HumanMessage('q')], run: RUN, signal: controller.signal })) {
      events.push(event)
      if (event.type === 'text_delta') controller.abort()
    }
    const cancelled = assertSequence(events) as any
    assert.equal(cancelled.type, 'cancelled')
    assert.equal(cancelled.reason, 'caller_abort')
    assert.equal(cancelled.stage, 'streaming')
    assert.equal(cancelled.error.name, 'AbortError')
    assert.equal(cancelled.partial.partialText, 'first')
    assert.equal(textOf(events), 'first')

    const timeout = new AbortController()
    timeout.abort(Object.assign(new Error('timed out'), { name: 'TimeoutError' }))
    let built = 0
    const gate = createModelCallGate({
      roles: {
        main: {
          target: target(),
          transportFactory: () => {
            built += 1
            return fake
          }
        }
      }
    })
    const pre = await collect(gate.stream({ role: 'main', callSite: 'main_turn', messages: [new HumanMessage('q')], run: RUN, signal: timeout.signal }))
    assert.deepEqual(pre.map((event) => event.type), ['started', 'cancelled'])
    assert.equal((pre[1] as any).reason, 'timeout')
    assert.equal((pre[1] as any).stage, 'pre-request')
    assert.equal(built, 0)
  })

  await runCase('an aborted call that ends quietly is cancelled and never makes a recovery request', async () => {
    const controller = new AbortController()
    const fake = new FakeChat({
      stream: async function* () {
        yield emptyToolCallFinishChunk()
        controller.abort()
      },
      invoke: async () => new AIMessage('recovered')
    })
    const events = await collect(
      gateFor(fake).stream({ role: 'main', callSite: 'main_turn', messages: [new HumanMessage('q')], tools: [readFileTool()], run: RUN, signal: controller.signal })
    )
    const terminal = assertSequence(events) as any
    assert.equal(terminal.type, 'cancelled')
    assert.equal(terminal.afterStream, true)
    assert.equal(fake.invokeCalls, 0)
  })

  await runCase('an abort during the recovery request is a cancellation even when the request still resolves', async () => {
    const controller = new AbortController()
    const spans: ModelCallSpan[] = []
    const fake = new FakeChat({
      stream: async function* () {
        yield emptyToolCallFinishChunk()
      },
      invoke: async () => {
        controller.abort()
        return new AIMessage('recovered')
      }
    })
    const events = await collect(
      gateFor(fake, { spans }).stream({ role: 'main', callSite: 'main_turn', messages: [new HumanMessage('q')], tools: [readFileTool()], run: RUN, signal: controller.signal })
    )
    const terminal = assertSequence(events) as any
    assert.equal(fake.invokeCalls, 1, 'the recovery request was made')
    assert.equal(terminal.type, 'cancelled')
    assert.equal(terminal.reason, 'caller_abort')
    assert.equal(terminal.afterStream, true)
    assert.equal(terminal.result, undefined)
    assert.equal(spans[0].outcome, 'cancelled')
  })

  await runCase('a decoder that throws still emits started first, on the first chunk and on later ones', async () => {
    for (const throwOn of [1, 2]) {
      let decoded = 0
      const throwing: ProviderRegistrationV1 = {
        ...OPENAI_CHAT_REGISTRATION,
        decodeStream: (prepared) => {
          const inner = OPENAI_CHAT_REGISTRATION.decodeStream(prepared)
          return {
            decode: (chunk) => {
              decoded += 1
              if (decoded === throwOn) throw new Error('provider error event')
              return inner.decode(chunk)
            },
            flush: () => inner.flush(),
            partial: () => inner.partial()
          }
        }
      }
      const fake = new FakeChat({
        stream: async function* () {
          yield textChunk('a')
          yield textChunk('b')
        }
      })
      const gate = createModelCallGate({
        roles: { main: { target: target(), transportFactory: () => fake } },
        registry: createProviderRegistrationRegistry([throwing])
      })
      const events = await collect(gate.stream({ role: 'main', callSite: 'main_turn', messages: [new HumanMessage('q')], run: RUN }))
      const terminal = assertSequence(events) as any
      assert.equal(terminal.type, 'failed', `throw on chunk ${throwOn}`)
      assert.deepEqual(
        events.map((event) => event.type),
        throwOn === 1 ? ['started', 'failed'] : ['started', 'text_delta', 'failed']
      )
      assert.equal(fake.closed, 1, 'the provider stream is closed')
    }
  })

  await runCase('a consumer that stops reading closes the provider stream; the span says abandoned', async () => {
    const spans: ModelCallSpan[] = []
    const fake = new FakeChat({
      stream: async function* () {
        yield textChunk('a')
        yield textChunk('b')
        yield textChunk('c')
      }
    })
    for await (const event of gateFor(fake, { spans }).stream({ role: 'main', callSite: 'main_turn', messages: [new HumanMessage('q')], run: RUN })) {
      if (event.type === 'text_delta') break
    }
    assert.equal(fake.closed, 1, 'provider iterator was returned')
    assert.equal(fake.chunksYielded, 1)
    assert.equal(spans.length, 1)
    assert.equal(spans[0].outcome, 'abandoned')
  })

  await runCase('non-stream fallback: one stream + one invoke over a fresh projection (state changed during the stream)', async () => {
    const state = { revision: 1 }
    let refreshes = 0
    const recoveryRaw = { id: 'chatcmpl-recovery', choices: [{ index: 0, message: { role: 'assistant', content: 'fallback answer' }, finish_reason: 'stop' }] }
    const fake = new FakeChat({
      stream: async function* () {
        yield textChunk('')
        state.revision = 2
        yield emptyToolCallFinishChunk()
      },
      invoke: async () =>
        new AIMessage({
          content: 'fallback answer',
          additional_kwargs: { __raw_response: recoveryRaw },
          response_metadata: { finish_reason: 'stop' },
          usage_metadata: { input_tokens: 3, output_tokens: 2, total_tokens: 5 }
        })
    })
    const view = () => [new HumanMessage(`revision ${state.revision}`)]
    const events = await collect(
      gateFor(fake).stream({
        role: 'main',
        callSite: 'main_turn',
        messages: view(),
        refreshMessages: () => {
          refreshes += 1
          return view()
        },
        tools: [readFileTool()],
        run: RUN
      })
    )
    const terminal = assertSequence(events) as any
    assert.equal(terminal.type, 'completed')
    assert.equal(fake.streamCalls, 1)
    assert.equal(fake.invokeCalls, 1)
    assert.equal(refreshes, 1)
    assert.equal(fake.streamRequests[0][0].content, 'revision 1')
    assert.equal(fake.invokeRequests[0][0].content, 'revision 2', 'the recovery request is built from the refreshed view')
    assert.equal(fake.bindCalls.length, 2, 'the recovery request binds the fresh projection')
    const result = terminal.result
    assert.equal(result.message.content, 'fallback answer')
    assert.equal(result.fallback.reason, 'non_stream_fallback')
    assert.equal(result.fallback.streamedMessage.content, '')
    assert.deepEqual(result.rawChunks, [recoveryRaw], 'the call raw payload is the stream followed by the recovery response')
    assert.equal(result.message.additional_kwargs.__raw_response, undefined, 'the raw payload is not left on the message')
    assert.notEqual(
      result.requestFingerprint,
      prepareForTarget({ target: target(), policy: (createModelCallGate({ roles: { main: { target: target(), transportFactory: () => fake } } })).policy('main', 'main_turn'), messages: [new HumanMessage('revision 1')], tools: [readFileTool()] }).requestFingerprint,
      'the result names the request that produced it'
    )
    // a transport without invoke() cannot recover: the streamed (empty tool-call finish) message is the result
    const noInvoke = new FakeChat({
      stream: async function* () {
        yield emptyToolCallFinishChunk()
      },
      noInvoke: true
    })
    const plain = await collect(gateFor(noInvoke).stream({ role: 'main', callSite: 'main_turn', messages: view(), tools: [readFileTool()], run: RUN }))
    const plainTerminal = assertSequence(plain) as any
    assert.equal(plainTerminal.type, 'completed')
    assert.equal(plainTerminal.result.fallback, undefined)

    // the pre-gate trigger is `requiresNonStreamingFallback || isEmptyMalformedToolCallFinish`: the second also reads
    // camelCase finish reasons, which the integrity check does not, so it alone must still recover
    const camel = new FakeChat({
      stream: async function* () {
        yield new ChatMessageChunk({ content: '', role: '', response_metadata: { finishReason: 'tool_calls' } } as any)
      },
      invoke: async () => new AIMessage({ content: 'camel recovered', response_metadata: { finish_reason: 'stop' } })
    })
    const camelEvents = await collect(gateFor(camel).stream({ role: 'main', callSite: 'main_turn', messages: view(), tools: [readFileTool()], run: RUN }))
    const camelTerminal = assertSequence(camelEvents) as any
    assert.equal(camelTerminal.type, 'completed')
    assert.equal(camel.invokeCalls, 1)
    assert.equal(camelTerminal.result.message.content, 'camel recovered')
    assert.equal(camelTerminal.result.fallback.reason, 'non_stream_fallback')
  })

  await runCase('recovery outcomes: unusable recovery keeps the stream, failing recovery fails after the stream', async () => {
    const unusable = new FakeChat({
      stream: async function* () {
        yield emptyToolCallFinishChunk()
      },
      invoke: async () => new AIMessage({ content: '', response_metadata: { finish_reason: 'tool_calls' } })
    })
    const kept = await collect(gateFor(unusable).stream({ role: 'main', callSite: 'main_turn', messages: [new HumanMessage('q')], tools: [readFileTool()], run: RUN }))
    const keptTerminal = assertSequence(kept) as any
    assert.equal(keptTerminal.type, 'completed')
    assert.equal(keptTerminal.result.fallback, undefined)
    assert.equal(unusable.invokeCalls, 1)

    // an empty answer with a non-tool finish is unusable too: the streamed message stays the result
    const empty = new FakeChat({
      stream: async function* () {
        yield emptyToolCallFinishChunk()
      },
      invoke: async () => new AIMessage({ content: '', response_metadata: { finish_reason: 'stop' } })
    })
    const emptyKept = await collect(gateFor(empty).stream({ role: 'main', callSite: 'main_turn', messages: [new HumanMessage('q')], tools: [readFileTool()], run: RUN }))
    const emptyKeptTerminal = assertSequence(emptyKept) as any
    assert.equal(emptyKeptTerminal.type, 'completed', 'the payload-free tool-call finish is returned for the caller to handle')
    assert.equal(emptyKeptTerminal.result.fallback, undefined)
    assert.equal(emptyKeptTerminal.result.stop.reason, 'tool_calls')
    assert.equal(empty.invokeCalls, 1)

    const failing = new FakeChat({
      stream: async function* () {
        yield textChunk('so far')
        yield emptyToolCallFinishChunk()
      },
      invoke: async () => {
        throw Object.assign(new Error('upstream'), { status: 502 })
      }
    })
    const failed = await collect(gateFor(failing).stream({ role: 'main', callSite: 'main_turn', messages: [new HumanMessage('q')], tools: [readFileTool()], run: RUN }))
    const failedTerminal = assertSequence(failed) as any
    assert.equal(failedTerminal.type, 'failed')
    assert.equal(failedTerminal.afterStream, true)
    assert.equal(failedTerminal.classification.kind, 'server')
    assert.equal(failedTerminal.classification.stage, 'streaming')
    assert.equal(failedTerminal.partial.partialText, 'so far')
  })

  await runCase('empty streams fail as empty_response after the stream, with the pre-gate messages', async () => {
    const run = async (chunk: unknown) => {
      const fake = new FakeChat({
        stream: async function* () {
          yield chunk
        }
      })
      const events = await collect(gateFor(fake).stream({ role: 'main', callSite: 'main_turn', messages: [new HumanMessage('q')], run: RUN }))
      const terminal = assertSequence(events) as any
      assert.equal(terminal.type, 'failed')
      assert.equal(terminal.classification.kind, 'empty_response')
      assert.equal(terminal.classification.retryable, true)
      assert.equal(terminal.classification.stage, 'streaming')
      assert.equal(terminal.afterStream, true)
      return String(terminal.error.message)
    }
    // a merged but empty assistant message (AgentService 2221-2235)
    assert.equal(
      await run(new AIMessageChunk({ content: '', response_metadata: { finish_reason: 'stop' } })),
      'Model stream ended with an empty unusable response (finish_reason=stop).'
    )
    // only metadata-only generic chunks, which the aggregate skips (AgentService 2100-2101)
    assert.equal(
      await run(new ChatMessageChunk({ content: '', role: '', response_metadata: { finish_reason: 'stop' } } as any)),
      'Model stream ended without a usable response.'
    )
  })

  await runCase('tool identities: unsafe app names/ids are rewritten on the wire and mapped back in results', async () => {
    const appName = 'mcp.server/read:file'
    const history = [
      new HumanMessage('q'),
      new AIMessage({ content: '', tool_calls: [{ id: 'call:1/x', name: appName, args: { path: 'old' }, type: 'tool_call' }] }),
      new ToolMessage({ content: 'old contents', tool_call_id: 'call:1/x' })
    ]
    let wireName = ''
    const fake = new FakeChat({
      stream: async function* (ctx) {
        wireName = ctx.tools[0].function.name
        yield new AIMessageChunk({ content: '', tool_call_chunks: [{ index: 0, id: 'call_2', name: wireName, args: '{"path":"new"}' }] })
        yield finishChunk('tool_calls')
      }
    })
    const events = await collect(gateFor(fake).stream({ role: 'main', callSite: 'main_turn', messages: history, tools: [readFileTool(appName)], run: RUN }))
    const terminal = assertSequence(events) as any
    assert.equal(terminal.type, 'completed')
    assert.notEqual(wireName, appName)
    assert.match(wireName, /^[a-zA-Z0-9_-]{1,64}$/)
    const sentAssistant = fake.streamRequests[0][1] as any
    assert.equal(sentAssistant.tool_calls[0].name, wireName, 'history uses the wire name')
    assert.match(sentAssistant.tool_calls[0].id, /^[a-zA-Z0-9_-]{1,64}$/)
    assert.equal((fake.streamRequests[0][2] as any).tool_call_id, sentAssistant.tool_calls[0].id)
    const delta = events.find((event) => event.type === 'tool_call_delta') as any
    assert.equal(delta.toolCalls[0].wireToolName, wireName, 'deltas keep wire identities')
    const call = terminal.result.message.tool_calls[0]
    assert.equal(call.name, appName, 'the result is in application identities')
    assert.equal(call.id, 'call_2')
    assert.deepEqual(call.args, { path: 'new' })
    // the caller's history keeps its own identities
    assert.equal((history[1] as any).tool_calls[0].name, appName)
  })

  await runCase('native replay: the projection is applied, counted in the span and checked before any request', async () => {
    const record = (sidecarId: string) =>
      ({
        sidecarId,
        kind: 'openai-responses.items',
        payload: { items: [{ type: 'reasoning', id: `rs_${sidecarId}`, summary: [], encrypted_content: 'enc-secret-material' }] }
      }) as unknown as NativeSidecarRecord
    const entryFor = (messageIndex: number, sidecarId: string): NativeReplayEntry => ({
      messageIndex,
      sidecarId,
      body: { kind: 'openai-responses.items', payload: { items: [{ type: 'reasoning', id: `rs_${sidecarId}`, summary: [], encrypted_content: 'enc-secret-material' }] } }
    })
    const offered = [record('sc-1'), record('sc-2'), record('sc-3')]
    const history = () => [new HumanMessage('first question'), new AIMessage('earlier answer'), new HumanMessage('next question')]
    const projections: Array<{ prepared: PreparedRequest; sidecars: readonly NativeSidecarRecord[] }> = []
    let project: (prepared: PreparedRequest) => ReplayProjection = (prepared) => ({ prepared, injected: 0, skipped: [] })
    const replaying: ProviderRegistrationV1 = {
      ...OPENAI_CHAT_REGISTRATION,
      projectReplay: (prepared, sidecars) => {
        projections.push({ prepared, sidecars })
        return project(prepared)
      }
    }
    const setup = (script: FakeScript) => {
      const fake = new FakeChat(script)
      const spans: ModelCallSpan[] = []
      const gate = createModelCallGate({
        roles: { main: { target: target(), transportFactory: () => fake } },
        registry: createProviderRegistrationRegistry([replaying]),
        onSpan: (span) => spans.push(span)
      })
      return { fake, spans, gate }
    }
    const answering: FakeScript = {
      stream: async function* () {
        yield textChunk('replayed answer')
        yield finishChunk('stop')
      }
    }

    // applied: the projection's entries go into the request, its skips are counted by (log-safe) reason
    // (the span counts the entries actually attached, not what the projection claims)
    project = (prepared) => ({
      prepared: { ...prepared, nativeReplay: [entryFor(1, 'sc-1')] },
      injected: 7,
      skipped: [
        { sidecarId: 'sc-2', reason: 'prefix' },
        { sidecarId: 'sc-3', reason: 'prefix' },
        { sidecarId: 'sc-4', reason: 'Not a token!' },
        { sidecarId: 'sc-5', reason: undefined as any }
      ]
    })
    const applied = setup(answering)
    const events = await collect(
      applied.gate.stream({ role: 'main', callSite: 'main_turn', messages: history(), tools: [readFileTool()], nativeSidecars: offered, run: RUN })
    )
    const terminal = assertSequence(events) as any
    assert.equal(terminal.type, 'completed')
    assert.equal(projections.length, 1)
    assert.equal(projections[0].sidecars, offered, 'the offered records reach the registration')
    assert.equal(projections[0].prepared.nativeReplay.length, 0, 'it is given the plain projection')
    const plain = projections[0].prepared
    const expected = withNativeReplay(plain, [entryFor(1, 'sc-1')]).requestFingerprint
    assert.notEqual(expected, plain.requestFingerprint)
    assert.equal(terminal.result.requestFingerprint, expected, 'the result names the replayed request')
    assert.equal(applied.spans.length, 1)
    assert.equal(applied.spans[0].requestFingerprint, expected)
    assert.deepEqual(applied.spans[0].replay, { injected: 1, skipped: { prefix: 2, other: 2 } })
    assert.ok(!JSON.stringify(applied.spans).includes('enc-secret-material'), 'spans never carry native material')
    assert.equal(applied.fake.streamCalls, 1)

    // nothing offered and nothing skipped: no replay in the span, the plain request is sent
    project = (prepared) => ({ prepared, injected: 0, skipped: [] })
    const quiet = setup(answering)
    const quietEvents = await collect(quiet.gate.stream({ role: 'main', callSite: 'main_turn', messages: history(), run: RUN }))
    assert.equal((assertSequence(quietEvents) as any).result.requestFingerprint, projections[projections.length - 1].prepared.requestFingerprint)
    assert.deepEqual(projections[projections.length - 1].sidecars, [], 'no records: an empty list')
    assert.equal('replay' in quiet.spans[0], false)
    // only skips: the span still reports them
    project = (prepared) => ({ prepared, injected: 0, skipped: [{ sidecarId: 'sc-1', reason: 'replay_key' }] })
    const skippedOnly = setup(answering)
    await collect(skippedOnly.gate.stream({ role: 'main', callSite: 'main_turn', messages: history(), nativeSidecars: offered, run: RUN }))
    assert.deepEqual(skippedOnly.spans[0].replay, { injected: 0, skipped: { replay_key: 1 } })

    // a projection that is not the request it was given, or attaches an entry the request cannot carry, is an adapter
    // defect: the call fails before any request is made
    const invalid: Array<[string, (prepared: PreparedRequest) => ReplayProjection, RegExp]> = [
      ['no projection', () => undefined as any, /changed the prepared request/],
      ['no prepared request', () => ({ prepared: undefined as any, injected: 0, skipped: [] }), /changed the prepared request/],
      ['other target', (p) => ({ prepared: { ...p, target: { ...p.target } }, injected: 0, skipped: [] }), /changed the prepared request/],
      ['other policy', (p) => ({ prepared: { ...p, policy: { ...p.policy } }, injected: 0, skipped: [] }), /changed the prepared request/],
      ['other messages', (p) => ({ prepared: { ...p, messages: [...p.messages] }, injected: 0, skipped: [] }), /changed the prepared request/],
      ['other tools', (p) => ({ prepared: { ...p, tools: [...p.tools] }, injected: 0, skipped: [] }), /changed the prepared request/],
      ['entries not a list', (p) => ({ prepared: { ...p, nativeReplay: { 0: entryFor(1, 'sc-1') } as any }, injected: 1, skipped: [] }), /changed the prepared request/],
      ['index past the request', (p) => ({ prepared: { ...p, nativeReplay: [entryFor(3, 'sc-1')] }, injected: 1, skipped: [] }), /attached an invalid entry/],
      ['negative index', (p) => ({ prepared: { ...p, nativeReplay: [entryFor(-1, 'sc-1')] }, injected: 1, skipped: [] }), /attached an invalid entry/],
      ['fractional index', (p) => ({ prepared: { ...p, nativeReplay: [entryFor(0.5, 'sc-1')] }, injected: 1, skipped: [] }), /attached an invalid entry/],
      ['index as text', (p) => ({ prepared: { ...p, nativeReplay: [entryFor('1' as any, 'sc-1')] }, injected: 1, skipped: [] }), /attached an invalid entry/],
      ['user message', (p) => ({ prepared: { ...p, nativeReplay: [entryFor(0, 'sc-1')] }, injected: 1, skipped: [] }), /attached an invalid entry/],
      ['two entries on one message', (p) => ({ prepared: { ...p, nativeReplay: [entryFor(1, 'sc-1'), entryFor(1, 'sc-2')] }, injected: 2, skipped: [] }), /attached an invalid entry/],
      ['a record that was not offered', (p) => ({ prepared: { ...p, nativeReplay: [entryFor(1, 'sc-9')] }, injected: 1, skipped: [] }), /attached an invalid entry/],
      ['a missing entry', (p) => ({ prepared: { ...p, nativeReplay: [null as any] }, injected: 1, skipped: [] }), /attached an invalid entry/]
    ]
    for (const [label, projection, message] of invalid) {
      project = projection
      const refused = setup(answering)
      const refusedEvents = await collect(
        refused.gate.stream({ role: 'main', callSite: 'main_turn', messages: history(), tools: [readFileTool()], nativeSidecars: offered, run: RUN })
      )
      assert.deepEqual(refusedEvents.map((event) => event.type), ['started', 'failed'], label)
      const failed = refusedEvents[1] as any
      assert.equal(failed.classification.code, 'invalid_transport', label)
      assert.equal(failed.classification.stage, 'pre-request', label)
      assert.match(String(failed.error?.message), message, label)
      assert.equal(refused.fake.streamCalls + refused.fake.bindCalls.length, 0, `${label}: no request`)
      assert.equal('replay' in refused.spans[0], false, label)
    }

    // the recovery request gets the same rules over its fresh projection
    const recovering: FakeScript = {
      stream: async function* () {
        yield emptyToolCallFinishChunk()
      },
      invoke: async () => new AIMessage({ content: 'recovered', response_metadata: { finish_reason: 'stop' } })
    }
    const before = projections.length
    project = (prepared) => ({ prepared: { ...prepared, nativeReplay: [entryFor(1, 'sc-2')] }, injected: 1, skipped: [] })
    let refreshed = 0
    const recovery = setup(recovering)
    const recoveryEvents = await collect(
      recovery.gate.stream({
        role: 'main',
        callSite: 'main_turn',
        messages: history(),
        refreshMessages: () => {
          refreshed += 1
          return [...history(), new HumanMessage('arrived during the stream')]
        },
        tools: [readFileTool()],
        nativeSidecars: offered,
        run: RUN
      })
    )
    const recovered = assertSequence(recoveryEvents) as any
    assert.equal(recovered.type, 'completed')
    assert.equal(recovered.result.fallback.reason, 'non_stream_fallback')
    assert.equal(refreshed, 1)
    assert.equal(projections.length - before, 2, 'projected for the stream and for the recovery request')
    const fresh = projections[projections.length - 1]
    assert.equal(fresh.sidecars, offered)
    assert.equal(fresh.prepared.messages.length, 4, 'over the refreshed view')
    assert.equal(recovered.result.requestFingerprint, withNativeReplay(fresh.prepared, [entryFor(1, 'sc-2')]).requestFingerprint)
    assert.deepEqual(recovery.spans[0].replay, { injected: 1, skipped: {} }, 'an injection alone is reported')
    // an invalid projection of the recovery request fails the call after the stream
    let calls = 0
    project = (prepared) => {
      calls += 1
      return calls === 1
        ? { prepared, injected: 0, skipped: [] }
        : { prepared: { ...prepared, nativeReplay: [entryFor(0, 'sc-1')] }, injected: 1, skipped: [] }
    }
    const badRecovery = setup(recovering)
    const badEvents = await collect(
      badRecovery.gate.stream({ role: 'main', callSite: 'main_turn', messages: history(), tools: [readFileTool()], nativeSidecars: offered, run: RUN })
    )
    const badTerminal = assertSequence(badEvents) as any
    assert.equal(badTerminal.type, 'failed')
    assert.equal(badTerminal.classification.code, 'invalid_transport')
    assert.equal(badRecovery.fake.streamCalls, 1)
    assert.equal(badRecovery.fake.invokeCalls, 0, 'the invalid recovery request is never sent')

    // the replay preview is the replay of the request stream sends, without a request or a span
    project = (prepared) => ({ prepared: { ...prepared, nativeReplay: [entryFor(1, 'sc-1')] }, injected: 1, skipped: [] })
    const previewing = setup(answering)
    const previewInput = {
      role: 'main' as const,
      callSite: 'main_turn' as const,
      messages: history(),
      tools: [readFileTool()],
      nativeSidecars: offered
    }
    const beforePreview = projections.length
    assert.deepEqual(previewing.gate.replayPreview(previewInput), [entryFor(1, 'sc-1')])
    assert.equal(projections.length - beforePreview, 1)
    assert.equal(projections[beforePreview].sidecars, offered)
    assert.equal(previewing.fake.streamCalls + previewing.fake.bindCalls.length, 0, 'the preview makes no request')
    assert.equal(previewing.spans.length, 0, 'nor reports a call')
    await collect(previewing.gate.stream({ ...previewInput, run: RUN }))
    assert.equal(
      projections[beforePreview].prepared.requestFingerprint,
      projections[beforePreview + 1].prepared.requestFingerprint,
      'the preview projects the request the call sends'
    )
    // an invalid projection fails the preview as it fails the call
    project = (prepared) => ({ prepared: { ...prepared, nativeReplay: [entryFor(0, 'sc-1')] }, injected: 1, skipped: [] })
    assert.throws(() => previewing.gate.replayPreview(previewInput), /attached an invalid entry/)
    const beforeDecisionPreview = projections.length
    assert.throws(
      () => previewing.gate.replayPreview({ ...previewInput, role: 'thinking', callSite: 'guard_task_completion' }),
      /is a decision/
    )
    assert.equal(projections.length, beforeDecisionPreview, 'a decision site is never projected')

    // decisions never replay native material
    const decisions = setup({ stream: decisionAnswer(defaultPlainToolName('guard'), { done: true, reason: 'ok' }) })
    const beforeDecision = projections.length
    await decisions.gate.invokeDecision({
      role: 'thinking',
      callSite: 'guard_task_completion',
      decisionName: 'guard',
      schema: z.object({ done: z.boolean(), reason: z.string() }),
      messages: history(),
      run: RUN
    })
    assert.equal(projections.length, beforeDecision, 'a decision is never offered to projectReplay')
  })

  await runCase('pre-request refusals: unregistered api, stale adapter version, capability violation, decision site on stream', async () => {
    const make = (t: TargetIdentity, registry?: ReturnType<typeof createProviderRegistrationRegistry>) => {
      let built = 0
      const gate = createModelCallGate({
        roles: {
          main: {
            target: t,
            transportFactory: () => {
              built += 1
              return new FakeChat({})
            }
          }
        },
        ...(registry ? { registry } : {})
      })
      return { gate, built: () => built }
    }
    const expectFailed = async (gate: ReturnType<typeof createModelCallGate>, callSite: any, kind: string, code?: string, role: ModelRole = 'main') => {
      const events = await collect(gate.stream({ role, callSite, messages: [new HumanMessage('q')], run: RUN }))
      assert.deepEqual(events.map((event) => event.type), ['started', 'failed'])
      const failed = events[1] as any
      assert.equal(failed.classification.kind, kind)
      assert.equal(failed.classification.retryable, false)
      assert.equal(failed.classification.stage, 'pre-request')
      if (code) assert.equal(failed.classification.code, code)
      return failed
    }
    // a registry without the target's adapter (the built-in one serves every API type)
    const anthropic = make(target({}, { apiType: 'anthropic-messages' }), createProviderRegistrationRegistry([OPENAI_CHAT_REGISTRATION]))
    await expectFailed(anthropic.gate, 'main_turn', 'invalid_request', 'unregistered_api')
    const stale = make(target({}, { adapterVersion: 'openai-chat/0' }))
    await expectFailed(stale.gate, 'main_turn', 'invalid_request', 'unregistered_api')
    const refusing: ProviderRegistrationV1 = {
      ...OPENAI_CHAT_REGISTRATION,
      validateCapabilities: () => [{ capability: 'policy', reason: 'this target cannot serve the call' }]
    }
    const violation = make(target(), createProviderRegistrationRegistry([refusing]))
    await expectFailed(violation.gate, 'main_turn', 'capability', 'capability_violation')
    // a decision site on stream() is refused by the gate itself (before projection), on a role that does serve the site
    const decisionSite = make(target())
    assert.equal(decisionSite.gate.policy('thinking', 'guard_task_completion').tools, 'decision')
    const decisionFailed = await expectFailed(decisionSite.gate, 'guard_task_completion', 'invalid_request', undefined, 'thinking')
    assert.ok(decisionFailed.error instanceof CallPolicyError)
    assert.match(String(decisionFailed.error.message), /is a decision; use invokeDecision/)
    // a site the role does not serve is refused by the call policy
    const unserved = make(target())
    const unservedFailed = await expectFailed(unserved.gate, 'guard_task_completion', 'invalid_request')
    assert.match(String(unservedFailed.error.message), /not served by role main/)
    const built = [anthropic, stale, violation, unserved, decisionSite].reduce((sum, item) => sum + item.built(), 0)
    assert.equal(built, 0, 'no transport was built')
  })

  await runCase('efforts: each calling role reads its own; the table is checked and copied when the gate is built', () => {
    const reasoning = { efforts: { off: null, low: 'low', high: 'high' }, defaultEffort: 'high' } as const
    const mainTarget = target({}, { reasoning })
    const binding: ModelRoleBinding = { target: mainTarget, transportFactory: () => new FakeChat({}) }
    const efforts: Record<string, unknown> = { main: 'low', action: 'off', compaction: undefined }
    const gate = createModelCallGate({ roles: { main: binding }, efforts: efforts as never })
    efforts.main = 'high'
    assert.deepEqual(gate.policy('main', 'main_turn').reasoning, { effort: 'low', value: 'low' }, 'a copy: later edits are not read')
    assert.deepEqual(gate.policy('action', 'action_write_stdin').reasoning, { effort: 'off', value: null }, 'the inheriting role reads its own')
    assert.deepEqual(gate.policy('thinking', 'guard_task_completion').reasoning, { effort: 'high', value: 'high' }, 'none: the model default')
    assert.deepEqual(gate.policy('compaction', 'compaction').reasoning, { effort: 'high', value: 'high' }, 'undefined: the model default')
    const refused = (table: unknown, message: RegExp) =>
      assert.throws(
        () => createModelCallGate({ roles: { main: binding }, efforts: table as never }),
        (error: unknown) => error instanceof CallPolicyError && message.test(error.message),
        String(message)
      )
    refused(null, /efforts must be a table of roles/)
    refused(['low'], /efforts must be a table of roles/)
    refused('low', /efforts must be a table of roles/)
    refused({ judge: 'low' }, /Unknown model role "judge" in the effort table/)
    refused({ main: 'maximum' }, /Unknown reasoning effort "maximum" for role main/)
    refused({ thinking: 7 }, /Unknown reasoning effort 7 for role thinking/)
  })

  await runCase('roles: inheritance chain, unconfigured roles, one client per binding reused by every call site', async () => {
    const mainTarget = target()
    let built = 0
    // free-form calls answer with text, decisions with a call of their one decision tool
    const answering: FakeScript = {
      stream: async function* (ctx) {
        const decisionTool = ctx.tools[0]?.function?.name
        if (decisionTool) yield* decisionAnswer(decisionTool, { ok: true })()
        else yield textChunk('x')
      }
    }
    const fake = new FakeChat(answering)
    const binding: ModelRoleBinding = {
      target: mainTarget,
      transportFactory: () => {
        built += 1
        return fake
      }
    }
    const decide = (gate: ReturnType<typeof createModelCallGate>, role: ModelRole, callSite: 'guard_task_completion' | 'guard_task_continue' | 'action_write_stdin' | 'compaction') =>
      gate.invokeDecision({ role, callSite, decisionName: 'check', schema: z.object({ ok: z.boolean() }), messages: [new HumanMessage('q')], run: RUN })
    const gate = createModelCallGate({ roles: { main: binding } })
    assert.deepEqual(gate.roles, ['main', 'action', 'thinking', 'compaction'])
    assert.equal(gate.target('compaction'), mainTarget)
    const actionPolicy = gate.policy('action', 'action_write_stdin')
    assert.equal(actionPolicy.backingRole, 'main')
    assert.equal('temperature' in actionPolicy, false, 'an action decision sends no temperature of its own, also on the main model')
    assert.equal(built, 0, 'the client is built on the first call, not with the gate')
    await collect(gate.stream({ role: 'main', callSite: 'main_turn', messages: [new HumanMessage('q')], run: RUN }))
    assert.equal(built, 1)
    await collect(gate.stream({ role: 'thinking', callSite: 'main_turn', messages: [new HumanMessage('q')], run: RUN }))
    await decide(gate, 'thinking', 'guard_task_completion')
    await decide(gate, 'thinking', 'guard_task_continue')
    await decide(gate, 'action', 'action_write_stdin')
    await decide(gate, 'compaction', 'compaction')
    assert.equal(fake.streamCalls, 6, 'every call was served')
    assert.equal(built, 1, 'one client per binding, reused by every later call of any call site and inheriting role')

    // a factory that returned no client (null or undefined) is asked again next call (an unusable client is never
    // cached); the first client it returns is kept
    let attempts = 0
    const flaky = createModelCallGate({
      roles: {
        main: {
          target: mainTarget,
          transportFactory: () => {
            attempts += 1
            return attempts === 1 ? (null as any) : attempts === 2 ? (undefined as any) : fake
          }
        }
      }
    })
    for (const label of ['null', 'undefined']) {
      const refused = await collect(flaky.stream({ role: 'main', callSite: 'main_turn', messages: [new HumanMessage('q')], run: RUN }))
      assert.equal((assertSequence(refused) as any).classification.code, 'invalid_transport', label)
    }
    for (let call = 0; call < 2; call += 1) {
      const served = await collect(flaky.stream({ role: 'main', callSite: 'main_turn', messages: [new HumanMessage('q')], run: RUN }))
      assert.equal(assertSequence(served).type, 'completed')
    }
    await decide(flaky, 'thinking', 'guard_task_completion')
    assert.equal(attempts, 3)

    // another binding is another client: a distinct thinking model has its own, which compaction inherits
    let thinkingBuilt = 0
    const thinkingFake = new FakeChat(answering)
    const withThinking = createModelCallGate({
      roles: {
        main: binding,
        thinking: { target: target({}, { modelItemId: 't' }), transportFactory: () => ((thinkingBuilt += 1), thinkingFake) }
      }
    })
    assert.equal(withThinking.policy('compaction', 'compaction').backingRole, 'thinking')
    const mainBuilt = built
    await collect(withThinking.stream({ role: 'main', callSite: 'main_turn', messages: [new HumanMessage('q')], run: RUN }))
    await collect(withThinking.stream({ role: 'thinking', callSite: 'main_turn', messages: [new HumanMessage('q')], run: RUN }))
    await decide(withThinking, 'thinking', 'guard_task_completion')
    await decide(withThinking, 'compaction', 'compaction')
    await decide(withThinking, 'action', 'action_write_stdin')
    assert.deepEqual([built - mainBuilt, thinkingBuilt], [1, 1], 'one client per binding of this gate')
    assert.equal(thinkingFake.streamCalls, 3, 'thinking and compaction calls run on the thinking client')

    const actionOnly = createModelCallGate({ roles: { action: binding } })
    assert.deepEqual(actionOnly.roles, ['action'])
    assert.throws(() => actionOnly.target('main'), (error: unknown) => error instanceof ModelGateError && error.code === 'role_not_configured')
    const events = await collect(actionOnly.stream({ role: 'main', callSite: 'main_turn', messages: [new HumanMessage('q')], run: RUN }))
    assert.equal((events[1] as any).classification.code, 'role_not_configured')
    assert.equal(events[1].callId, events[0].callId)

    assert.throws(
      () => createModelCallGate({ roles: { main: { target: mainTarget, transportFactory: 'no' as any } } }),
      (error: unknown) => error instanceof ModelGateError && error.code === 'invalid_transport'
    )
    assert.throws(
      () => createModelCallGate({ roles: { boss: binding } as any }),
      (error: unknown) => error instanceof ModelGateError && error.code === 'role_not_configured'
    )
  })

  const decisionSchema = z.object({ done: z.boolean(), reason: z.string() })

  await runCase('decision: no temperature in the policy or the client, the decision tool and instruction in the request fingerprint, equal requests equal fingerprints', async () => {
    const spans: ModelCallSpan[] = []
    const builds: unknown[][] = []
    const name = defaultPlainToolName('write_stdin_policy')
    const fake = new FakeChat({ stream: decisionAnswer(name, { done: false, reason: 'more' }) })
    const gate = gateFor(fake, { spans, builds })
    const input = {
      role: 'action' as const,
      callSite: 'action_write_stdin' as const,
      decisionName: 'write_stdin_policy',
      schema: decisionSchema,
      messages: [new HumanMessage('q')],
      run: RUN
    }
    assert.deepEqual(await gate.invokeDecision(input), { done: false, reason: 'more' })
    assert.equal('temperature' in gate.policy('action', 'action_write_stdin'), false, 'an action decision sends no temperature of its own')
    assert.deepEqual(builds, [[]], 'the client is built without call options (no temperature)')
    assert.equal(fake.bindCalls.length, 1)
    assert.equal(fake.invokeCalls, 0, 'a decision is streamed')
    const expected = prepareForTarget({
      target: target(),
      policy: gate.policy('action', 'action_write_stdin'),
      messages: [...input.messages, new HumanMessage(defaultPlainToolInstruction(name))],
      tools: [
        {
          type: 'function',
          function: { name, description: 'Return the structured decision payload for write_stdin_policy.', parameters: toJsonSchema(decisionSchema) }
        }
      ]
    })
    assert.equal(spans[0].requestFingerprint, expected.requestFingerprint)
    assert.deepEqual([spans[0].operation, spans[0].decisionName, spans[0].outcome], ['decision', 'write_stdin_policy', 'completed'])
    await gate.invokeDecision(input)
    assert.equal(spans[1].requestFingerprint, spans[0].requestFingerprint, 'equal requests have equal fingerprints')
    assert.equal(builds.length, 1, 'the second decision reuses the client')
  })

  await runCase('an abort during a decision is a cancellation even when the transport still returns a decision', async () => {
    const controller = new AbortController()
    const spans: ModelCallSpan[] = []
    const fake = new FakeChat({
      stream: async function* () {
        yield* decisionAnswer(defaultPlainToolName('guard'), { done: true, reason: 'late' })()
        controller.abort()
      }
    })
    const gate = gateFor(fake, { spans })
    await assert.rejects(
      gate.invokeDecision({
        role: 'thinking',
        callSite: 'guard_task_completion',
        decisionName: 'guard',
        schema: decisionSchema,
        messages: [new HumanMessage('q')],
        run: RUN,
        signal: controller.signal
      }),
      (error: unknown) => {
        assert.ok(error instanceof ModelCallCancelledError)
        assert.equal(error.reason, 'caller_abort')
        assert.equal(error.stage, 'streaming')
        return true
      }
    )
    assert.equal(fake.chunksYielded, 1, 'the transport did return the decision')
    assert.equal(spans.length, 1)
    assert.equal(spans[0].outcome, 'cancelled')
    assert.equal(spans[0].cancelReason, 'caller_abort')
  })

  await runCase('decision: the 2.0.0 plain tool, its instruction and first-matching-call parsing', async () => {
    let boundTools: any[] = []
    let sentMessages: BaseMessage[] = []
    const reply = (calls: any[]) =>
      new FakeChat({
        stream: async function* (ctx) {
          boundTools = ctx.tools
          sentMessages = ctx.messages
          yield new AIMessageChunk({ content: '', tool_call_chunks: calls })
        }
      })
    const input = {
      role: 'thinking' as const,
      callSite: 'guard_task_completion' as const,
      decisionName: 'task-completion guard',
      schema: decisionSchema,
      messages: [new HumanMessage('q')],
      run: RUN
    }
    const name = defaultPlainToolName(input.decisionName)
    assert.equal(name, 'decision_task_completion_guard')
    // 2.0.0's name: other characters become '_', and the whole name is cut at 60 characters
    assert.equal(defaultPlainToolName('x'.repeat(80)), `decision_${'x'.repeat(51)}`)
    assert.equal(defaultPlainToolName('a.b c'), 'decision_a_b_c')
    const fake = reply([
      { index: 0, id: 'c0', name: 'other', args: '{"done":false,"reason":"wrong tool"}' },
      { index: 1, id: 'c1', name, args: '{"done":true,"reason":"matched"}' }
    ])
    assert.deepEqual(await gateFor(fake).invokeDecision(input), { done: true, reason: 'matched' })
    assert.equal(boundTools.length, 1)
    assert.deepEqual(boundTools[0], {
      type: 'function',
      function: {
        name,
        description: 'Return the structured decision payload for task-completion guard.',
        parameters: toJsonSchema(decisionSchema)
      }
    })
    assert.equal(sentMessages.length, 2)
    assert.equal(sentMessages[1].getType(), 'human')
    assert.equal(sentMessages[1].content, defaultPlainToolInstruction(name))
    assert.equal(
      defaultPlainToolInstruction(name),
      `You must return the decision by calling tool "${name}".\nDo not return plain text. Return only one tool call.`
    )

    // custom wiring (TerminalCommandDraftService)
    const draft = reply([{ index: 0, id: 'c0', name: 'exec_command', args: '{"done":true,"reason":"draft"}' }])
    await gateFor(draft).invokeDecision({
      ...input,
      role: 'main',
      callSite: 'terminal_command_draft',
      plainTool: { name: 'exec_command', description: 'Return the command draft.', instruction: 'Call exec_command.' }
    })
    assert.equal(boundTools[0].function.name, 'exec_command')
    assert.equal(boundTools[0].function.description, 'Return the command draft.')
    assert.equal(sentMessages[1].content, 'Call exec_command.')

    // no call / bad arguments / schema mismatch are retryable output-contract failures
    const expectInvalidOutput = async (calls: any[]) => {
      await assert.rejects(gateFor(reply(calls)).invokeDecision(input), (error: unknown) => {
        assert.ok(error instanceof ModelCallError)
        assert.equal(error.classification.kind, 'invalid_output')
        assert.equal(error.classification.retryable, true)
        assert.equal(error.classification.stage, 'streaming')
        assert.equal(error.origin.callSite, 'guard_task_completion')
        return true
      })
    }
    await expectInvalidOutput([])
    await expectInvalidOutput([{ index: 0, id: 'c0', name, args: '{"done":"yes"}' }])
    await assert.rejects(gateFor(reply([])).invokeDecision(input), (error: any) => error.cause?.details?.strategy === 'plain_tool_call_without_tool_choice_stream')

    // a name the wire would rewrite is refused before any request
    let built = 0
    const gate = createModelCallGate({ roles: { main: { target: target(), transportFactory: () => (built += 1, fake) } } })
    await assert.rejects(gate.invokeDecision({ ...input, plainTool: { name: 'not valid!' } }), (error: unknown) => {
      assert.ok(error instanceof ModelCallError)
      assert.equal(error.classification.kind, 'invalid_request')
      assert.equal(error.classification.stage, 'pre-request')
      return true
    })
    // every decision needs a zod schema (its JSON schema is the decision tool), on every role
    const notZod = { parse: (value: unknown) => value }
    const expectSchemaRefused = (error: unknown) => {
      assert.ok(error instanceof ModelCallError)
      assert.ok(error.cause instanceof CallPolicyError, 'refused by the gate, not by a later stage')
      assert.match(error.message, /must be a zod schema/)
      assert.equal(error.classification.kind, 'invalid_request')
      assert.equal(error.classification.stage, 'pre-request')
      return true
    }
    await assert.rejects(gate.invokeDecision({ ...input, schema: notZod }), expectSchemaRefused)
    await assert.rejects(gate.invokeDecision({ ...input, role: 'action', callSite: 'action_write_stdin', schema: notZod }), expectSchemaRefused)
    assert.equal(built, 0)
  })

  await runCase('decision failures: provider errors, cancellation, call-site misuse', async () => {
    const limited = new FakeChat({
      // eslint-disable-next-line require-yield
      stream: async function* () {
        throw Object.assign(new Error('Rate limit reached'), { status: 429 })
      }
    })
    const input = {
      role: 'thinking' as const,
      callSite: 'guard_task_completion' as const,
      decisionName: 'guard',
      schema: decisionSchema,
      messages: [new HumanMessage('q')],
      run: RUN
    }
    const gate = gateFor(limited)
    await assert.rejects(gate.invokeDecision(input), (error: unknown) => {
      assert.ok(error instanceof ModelCallError)
      assert.equal(error.message, 'Rate limit reached', 'legacy message-based helpers keep working')
      assert.equal(error.classification.kind, 'rate_limit')
      assert.equal(error.classification.status, 429)
      assert.equal(error.classification.stage, 'pre-header')
      assert.equal((error.cause as any).status, 429)
      assert.equal(error.origin.role, 'thinking')
      assert.match(error.origin.callId, /^call-\d+$/)
      return true
    })

    const controller = new AbortController()
    const aborting = new FakeChat({
      // eslint-disable-next-line require-yield
      stream: async function* () {
        controller.abort()
        throw abortError()
      }
    })
    await assert.rejects(gateFor(aborting).invokeDecision({ ...input, signal: controller.signal }), (error: unknown) => {
      assert.ok(error instanceof ModelCallCancelledError)
      assert.equal(error.reason, 'caller_abort')
      assert.ok(isAbortError(error), 'call sites keep treating it as a user stop')
      return true
    })

    const pre = new AbortController()
    pre.abort()
    let built = 0
    const lazy = createModelCallGate({ roles: { main: { target: target(), transportFactory: () => (built += 1, aborting) } } })
    await assert.rejects(lazy.invokeDecision({ ...input, signal: pre.signal }), (error: unknown) => error instanceof ModelCallCancelledError && error.stage === 'pre-request')
    assert.equal(built, 0)

    await assert.rejects(gate.invokeDecision({ ...input, callSite: 'main_turn' as any }), (error: unknown) => {
      assert.ok(error instanceof ModelCallError)
      assert.equal(error.classification.kind, 'invalid_request')
      return true
    })
    await assert.rejects(gate.invokeDecision({ ...input, role: 'main' }), (error: unknown) => error instanceof ModelCallError && error.classification.kind === 'invalid_request')
  })

  await runCase('spans are redacted and a throwing span sink never changes the outcome', async () => {
    const spans: ModelCallSpan[] = []
    const secretText = 'SECRET-CONTENT-7f3a'
    const secretError = 'SECRET-ERROR-91bc'
    const ok = new FakeChat({
      stream: async function* () {
        yield textChunk(`echo ${secretText}`)
      }
    })
    const broken = new FakeChat({
      // eslint-disable-next-line require-yield
      stream: async function* () {
        throw Object.assign(new Error(secretError), { status: 400, code: 'free text with spaces' })
      }
    })
    await collect(gateFor(ok, { spans }).stream({ role: 'main', callSite: 'main_turn', messages: [new HumanMessage(secretText)], run: RUN }))
    await collect(gateFor(broken, { spans }).stream({ role: 'main', callSite: 'main_turn', messages: [new HumanMessage(secretText)], run: RUN }))
    const serialized = JSON.stringify(spans)
    assert.ok(!serialized.includes(secretText), 'no message content')
    assert.ok(!serialized.includes(secretError), 'no error messages')
    assert.ok(!serialized.includes('free text'), 'no free-text provider codes')
    assert.ok(!serialized.includes('ref"'), 'no credential reference')
    assert.equal(spans[1].outcome, 'failed')
    assert.equal(spans[1].errorKind, 'invalid_request')
    assert.equal(spans[1].status, 400)

    // the gate filters codes itself: an adapter classifier is not trusted to return span-safe codes
    const leaky: ProviderRegistrationV1 = {
      ...OPENAI_CHAT_REGISTRATION,
      classifyError: (_error, context) => ({ kind: 'server', retryable: true, safety: 'safe', stage: context.stage, code: 'provider said SECRET-CODE-55' })
    }
    const leakSpans: ModelCallSpan[] = []
    const leakGate = createModelCallGate({
      roles: { main: { target: target(), transportFactory: () => broken } },
      registry: createProviderRegistrationRegistry([leaky]),
      onSpan: (span) => leakSpans.push(span)
    })
    const leaked = await collect(leakGate.stream({ role: 'main', callSite: 'main_turn', messages: [new HumanMessage('q')], run: RUN }))
    assert.equal((assertSequence(leaked) as any).classification.kind, 'server', 'the adapter classification decides the outcome')
    assert.equal(leakSpans[0].errorKind, 'server')
    assert.equal(leakSpans[0].code, undefined)
    assert.ok(!JSON.stringify(leakSpans).includes('SECRET-CODE'))

    const throwingSink = createModelCallGate({
      roles: { main: { target: target(), transportFactory: () => ok } },
      onSpan: () => {
        throw new Error('sink down')
      }
    })
    let events: NormalizedEvent[] = []
    await assert.doesNotReject(async () => {
      events = await collect(throwingSink.stream({ role: 'main', callSite: 'main_turn', messages: [new HumanMessage('q')], run: RUN }))
    }, 'a throwing span sink is ignored')
    assert.equal(assertSequence(events).type, 'completed')
  })

  await runCase('property: random chunkings and failure points keep the event contract and conserve text', async () => {
    const seed = 0x1c9a7e
    const rand = prng(seed)
    for (let world = 0; world < 300; world += 1) {
      const text = Array.from({ length: 1 + Math.floor(rand() * 40) }, () => 'ab c\n<é>'[Math.floor(rand() * 8)]).join('')
      const args = JSON.stringify({ path: `f${world}.txt` })
      const pieces: Array<{ text?: string; args?: string }> = []
      let rest = text
      while (rest.length > 0) {
        const size = 1 + Math.floor(rand() * 6)
        pieces.push({ text: rest.slice(0, size) })
        rest = rest.slice(size)
      }
      const withTool = rand() < 0.5
      if (withTool) {
        let restArgs = args
        while (restArgs.length > 0) {
          const size = 1 + Math.floor(rand() * 8)
          pieces.push({ args: restArgs.slice(0, size) })
          restArgs = restArgs.slice(size)
        }
      }
      const failAt = rand() < 0.3 ? Math.floor(rand() * (pieces.length + 1)) : -1
      const fake = new FakeChat({
        stream: async function* () {
          for (let index = 0; index < pieces.length; index += 1) {
            if (index === failAt) throw Object.assign(new Error('boom'), { status: 500 })
            const piece = pieces[index]
            if (piece.text !== undefined) yield textChunk(piece.text)
            else {
              const first = pieces.findIndex((item) => item.args !== undefined) === index
              yield new AIMessageChunk({
                content: '',
                tool_call_chunks: [{ index: 0, ...(first ? { id: 'call_p', name: 'read_file' } : {}), args: piece.args }]
              })
            }
          }
          if (failAt === pieces.length) throw Object.assign(new Error('boom'), { status: 500 })
          yield finishChunk(withTool ? 'tool_calls' : 'stop')
        }
      })
      const events = await collect(
        gateFor(fake).stream({ role: 'main', callSite: 'main_turn', messages: [new HumanMessage('q')], tools: [readFileTool()], run: RUN })
      )
      const terminal = assertSequence(events) as any
      const streamedText = textOf(events)
      if (failAt === -1) {
        assert.equal(terminal.type, 'completed', `seed ${seed} world ${world}`)
        assert.equal(streamedText, text)
        assert.equal(terminal.result.message.content, text)
        if (withTool) assert.deepEqual(terminal.result.message.tool_calls[0].args, { path: `f${world}.txt` })
        else assert.equal(terminal.result.message.tool_calls?.length ?? 0, 0)
      } else {
        assert.equal(terminal.type, 'failed', `seed ${seed} world ${world}`)
        assert.equal(terminal.classification.kind, 'server')
        assert.equal(terminal.classification.stage, failAt === 0 ? 'pre-header' : 'streaming')
        assert.equal(terminal.partial.partialText, streamedText, 'partial text equals what was streamed')
        assert.ok(text.startsWith(streamedText))
      }
    }
  })
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
