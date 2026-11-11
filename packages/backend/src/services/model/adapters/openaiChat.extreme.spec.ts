import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { AIMessage, AIMessageChunk, HumanMessage } from '@langchain/core/messages'
import { ChatOpenAICompletions } from '@langchain/openai'
import { z } from 'zod'
import type { ModelCapabilityStates } from '@gyshell/shared'
import type { ModelDefinition } from '../../../types'
import { resolveCallPolicy } from '../callPolicy'
import { digestOf } from '../canonical'
import type { PreparedRequest, ResolvedCallPolicy, StreamDecoder, TargetIdentity } from '../contracts'
import { ModelGateError, classifyModelError } from '../errors'
import type { NativeSidecarRecord } from '../nativeSidecar'
import { prepareForTarget } from '../prepareForTarget'
import { ToolIdentityMap } from '../toolIdentityMap'
import { outputTokenCap } from './common'
import {
  ChatStreamDecoder,
  OPENAI_CHAT_ADAPTER_VERSION,
  OPENAI_CHAT_DESCRIPTOR,
  OPENAI_CHAT_REGISTRATION,
  createOpenAIChatTransport,
  normalizeChatUsage,
  toAppToolIdentities
} from './openaiChat'

const runCase = async (name: string, fn: () => Promise<void> | void): Promise<void> => {
  await fn()
  console.log(`PASS ${name}`)
}

const target = (capabilities: Partial<ModelCapabilityStates> = {}, overrides: Partial<TargetIdentity> = {}): TargetIdentity => {
  const fields = {
    apiType: 'openai-chat' as const,
    provider: 'openai',
    model: 'gpt-4o',
    modelItemId: 'm',
    dialect: 'none' as const,
    credentialRef: 'ref',
    capabilities: { ...OPENAI_CHAT_DESCRIPTOR.defaultCapabilities, ...capabilities },
    contextWindow: 128000,
    adapterVersion: OPENAI_CHAT_ADAPTER_VERSION,
    ...overrides
  }
  return { ...fields, targetFingerprint: digestOf(fields) } as TargetIdentity
}

const tool = (name: string) => ({
  type: 'function' as const,
  function: { name, description: 'd', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } }
})

const prepared = (tools: string[] = [], t: TargetIdentity = target()): PreparedRequest =>
  prepareForTarget({
    target: t,
    policy: resolveCallPolicy({ callSite: 'main_turn', role: 'main', backingRole: 'main', target: t }),
    messages: [new HumanMessage('q')],
    tools: tools.map(tool)
  })

/** A decision request: the decision call site's policy and its one decision tool. */
const decisionPrepared = (t: TargetIdentity = target()): PreparedRequest =>
  prepareForTarget({
    target: t,
    policy: resolveCallPolicy({ callSite: 'action_write_stdin', role: 'action', backingRole: 'action', target: t }),
    messages: [new HumanMessage('q')],
    tools: [tool('decision_d')]
  })

const isGateError = (code: string) => (error: unknown) => error instanceof ModelGateError && error.code === code

const main = async () => {
  await runCase('registration: frozen descriptor + behaviour, API defaults, classifier delegation', () => {
    assert.ok(Object.isFrozen(OPENAI_CHAT_REGISTRATION))
    assert.equal(OPENAI_CHAT_REGISTRATION.apiType, 'openai-chat')
    assert.equal(OPENAI_CHAT_REGISTRATION.adapterVersion, OPENAI_CHAT_ADAPTER_VERSION)
    assert.deepEqual(OPENAI_CHAT_REGISTRATION.defaultCapabilities, OPENAI_CHAT_DESCRIPTOR.defaultCapabilities)
    assert.equal(OPENAI_CHAT_DESCRIPTOR.defaultCapabilities.midHistorySystem, 'allowed')
    for (const name of ['imageInput', 'nativeReasoningReplay'] as const) {
      assert.equal(OPENAI_CHAT_DESCRIPTOR.defaultCapabilities[name], 'unknown', name)
    }
    assert.deepEqual(Object.keys(OPENAI_CHAT_DESCRIPTOR.defaultCapabilities).sort(), [
      'imageInput',
      'midHistorySystem',
      'nativeReasoningReplay'
    ])
    const error = Object.assign(new Error('x'), { status: 503 })
    const context = { stage: 'streaming' as const, aborted: false }
    assert.deepEqual(OPENAI_CHAT_REGISTRATION.classifyError(error, context), classifyModelError(error, context))
  })

  await runCase('transport: every model name goes to Chat Completions, streamed, with LangChain retries off and no temperature', async () => {
    assert.equal(OPENAI_CHAT_REGISTRATION.createTransport, createOpenAIChatTransport)
    const requests: Array<{ path: string; body: any }> = []
    const server = http.createServer((req, res) => {
      let body = ''
      req.on('data', (chunk) => (body += chunk))
      req.on('end', () => {
        requests.push({ path: req.url ?? '', body: JSON.parse(body) })
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'captured', type: 'server_error' } }))
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    try {
      const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`
      // names LangChain's ChatOpenAI sends to the Responses API on its own (1.2.1: gpt-5.2-pro; 1.6.2: + codex, gpt-5.6,
      // gpt-5.4-pro, gpt-5.5-pro)
      const models = ['gpt-4o', 'gpt-5.2-pro', 'openai/gpt-5.1-codex', 'gpt-5.6-mini', 'gpt-5.4-pro', 'openai/gpt-5.5-pro']
      for (const model of models) {
        const definition = {
          id: 'm',
          name: 'm',
          model,
          apiKey: 'sk-test',
          baseUrl,
          maxTokens: 1000,
          apiType: 'openai-chat' as const,
        }
        const transport = createOpenAIChatTransport(definition)
        assert.ok(transport instanceof ChatOpenAICompletions)
        await assert.rejects(async () => {
          for await (const _chunk of await transport.bindTools([tool('read_file')]).stream([new HumanMessage('q')])) {
            // drained
          }
        })
        const request = requests[requests.length - 1]
        assert.equal(request.path, '/v1/chat/completions', model)
        assert.equal(request.body.model, model)
        assert.equal(request.body.stream, true)
        assert.equal('temperature' in request.body, false, `${model}: GyShell sends no temperature of its own`)
      }
      assert.equal(requests.length, models.length, 'one request each: a 500 is not retried (retries belong to call sites)')
    } finally {
      server.close()
    }
  })

  await runCase('transport: the output cap is sent as max_completion_tokens for reasoning model names, else max_tokens', async () => {
    const requests: any[] = []
    const server = http.createServer((req, res) => {
      let body = ''
      req.on('data', (chunk) => (body += chunk))
      req.on('end', () => {
        requests.push(JSON.parse(body))
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'captured', type: 'server_error' } }))
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    try {
      const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`
      const send = async (model: string, maxOutputTokens?: unknown) => {
        // maxOutputTokens may be garbage on purpose: stored settings are not trusted to be well-formed
        const definition: ModelDefinition = {
          id: 'm',
          name: 'm',
          model,
          apiKey: 'sk-test',
          baseUrl,
          maxTokens: 128000,
          apiType: 'openai-chat',
          ...(maxOutputTokens !== undefined ? { maxOutputTokens: maxOutputTokens as number } : {})
        }
        await assert.rejects(async () => {
          for await (const _chunk of await createOpenAIChatTransport(definition).stream([new HumanMessage('q')])) {
            // drained
          }
        })
        const body = requests[requests.length - 1]
        return { max_tokens: body.max_tokens, max_completion_tokens: body.max_completion_tokens }
      }
      // LangChain 1.6.2 isReasoningModel: o<digit>..., gpt-5... except gpt-5-chat..., gpt-6... except gpt-6-chat...
      const reasoningNames = ['o1', 'o3-mini', 'o4-mini', 'gpt-5', 'gpt-5-nano', 'gpt-5.1', 'gpt-6-mini']
      // everything else, including gateway-prefixed names (the gateway maps the field for its upstream)
      const plainNames = ['gpt-4o', 'gpt-4.1-nano', 'gpt-5-chat-latest', 'openai/gpt-5-nano', 'openai/o3', 'deepseek-chat', 'omni-x']
      for (const model of reasoningNames) assert.deepEqual(await send(model, 4096), { max_tokens: undefined, max_completion_tokens: 4096 }, model)
      for (const model of plainNames) assert.deepEqual(await send(model, 4096), { max_tokens: 4096, max_completion_tokens: undefined }, model)
      // no usable cap: neither field (the provider default)
      for (const cap of [undefined, 0, -1, 1.5, Number.NaN, '4096', 2 ** 53]) {
        assert.deepEqual(await send('gpt-4o', cap), { max_tokens: undefined, max_completion_tokens: undefined }, `gpt-4o ${String(cap)}`)
        assert.deepEqual(await send('gpt-5', cap), { max_tokens: undefined, max_completion_tokens: undefined }, `gpt-5 ${String(cap)}`)
      }
      assert.equal(outputTokenCap({ maxOutputTokens: 1 }), 1)
      assert.equal(outputTokenCap({}), undefined)
    } finally {
      server.close()
    }
  })

  await runCase('usage normalization accepts LangChain and raw OpenAI shapes and drops garbage', () => {
    assert.deepEqual(
      normalizeChatUsage({
        input_tokens: 10,
        output_tokens: 4,
        total_tokens: 14,
        input_token_details: { cache_read: 3 },
        output_token_details: { reasoning: 2 }
      }),
      { inputTokens: 10, outputTokens: 4, totalTokens: 14, reasoningTokens: 2, cachedInputTokens: 3 }
    )
    assert.deepEqual(
      normalizeChatUsage({
        prompt_tokens: 7,
        completion_tokens: 1,
        total_tokens: 8,
        prompt_tokens_details: { cached_tokens: 5 },
        completion_tokens_details: { reasoning_tokens: 0 }
      }),
      { inputTokens: 7, outputTokens: 1, totalTokens: 8, reasoningTokens: 0, cachedInputTokens: 5 }
    )
    assert.deepEqual(normalizeChatUsage({ input_tokens: -1, output_tokens: Number.NaN, total_tokens: '9' }), undefined)
    for (const garbage of [undefined, null, 3, 'x', [1]]) assert.equal(normalizeChatUsage(garbage), undefined)
  })

  await runCase('decoder: per-chunk delta order reasoning -> text -> tool calls -> usage; fragments keep chunk order', () => {
    const decoder = new ChatStreamDecoder(prepared(['read_file']))
    const deltas = decoder.decode(
      new AIMessageChunk({
        content: 'visible',
        additional_kwargs: { __raw_response: { choices: [{ index: 0, delta: { reasoning_content: 'why' } }] } },
        tool_call_chunks: [
          { index: 0, id: 'c0', name: 'read_file', args: '{"pa' },
          { index: 1.5, id: 'c1', name: 'read_file', args: '' } as any,
          { args: 'th":"a"}' } as any
        ],
        usage_metadata: { input_tokens: 1, output_tokens: 2, total_tokens: 3 }
      })
    )
    assert.deepEqual(
      deltas.map((delta) => delta.body.type),
      ['reasoning_delta', 'text_delta', 'tool_call_delta', 'usage']
    )
    const calls = (deltas[2].body as any).toolCalls
    assert.deepEqual(calls[0], { index: 0, wireCallId: 'c0', wireToolName: 'read_file', argsDelta: '{"pa' })
    assert.equal('index' in calls[1], false, 'a non-integer index is omitted, never coerced')
    assert.deepEqual(calls[2], { argsDelta: 'th":"a"}' })
    assert.equal(decoder.rawChunks.length, 1)
    assert.equal(decoder.reasoningText(), 'why')
    assert.equal(decoder.partialText, 'visible')
    assert.deepEqual(decoder.flush(), [], 'nothing is held back')
    // a chunk without content or calls yields nothing
    assert.deepEqual(decoder.decode(new AIMessageChunk({ content: '' })), [])
  })

  await runCase('decoder partial: null before output, reconciled message after, integrity failure is reported', () => {
    const decoder = new ChatStreamDecoder(prepared())
    const empty = decoder.partial()
    assert.equal(empty.message, null)
    assert.equal(empty.partialText, '')
    decoder.decode(new AIMessageChunk({ content: 'abc' }))
    const partial = decoder.partial()
    assert.equal((partial.message as any).content, 'abc')
    assert.equal(partial.integrityError, undefined)
    assert.notEqual(partial.rawChunks, decoder.rawChunks, 'the partial owns its raw chunk list')

    decoder.response = new Proxy(
      {},
      {
        get() {
          throw new Error('broken aggregate')
        }
      }
    )
    const broken = decoder.partial()
    assert.equal(broken.message, null)
    assert.ok(broken.integrityError instanceof Error, 'the reconciliation failure is reported')
    assert.match(broken.integrityError.message, /broken aggregate/)
    assert.equal(broken.partialText, 'abc', 'visible text survives a failed reconciliation')
  })

  await runCase('identity mapping: untouched without rewrites, every representation mapped with rewrites', () => {
    const plain = ToolIdentityMap.fromSnapshot(prepared(['read_file']).toolMap)
    const message = new AIMessage({ content: '', tool_calls: [{ id: 'c', name: 'read_file', args: {}, type: 'tool_call' }] })
    assert.equal(toAppToolIdentities(message, plain), message, 'no copy on the common path')

    const map = new ToolIdentityMap({ targetFingerprint: 't' })
    map.registerToolNames(['mcp.x/y', 'read_file'])
    map.registerCallIds(['call:1'])
    const wireName = map.wireToolName('mcp.x/y')
    const wireId = map.wireCallId('call:1')
    assert.notEqual(wireName, 'mcp.x/y')
    const wire = new AIMessage({
      content: 'text',
      id: 'msg-1',
      tool_calls: [
        { id: wireId, name: wireName, args: { a: 1 }, type: 'tool_call' },
        { id: 'fresh', name: 'read_file', args: {}, type: 'tool_call' }
      ],
      invalid_tool_calls: [{ id: wireId, name: wireName, args: '{', error: 'bad', type: 'invalid_tool_call' }],
      additional_kwargs: { tool_calls: [{ id: wireId, type: 'function', function: { name: wireName, arguments: '{"a":1}' } }] }
    })
    const before = JSON.stringify(wire)
    const app = toAppToolIdentities(wire, map) as AIMessage
    assert.equal(JSON.stringify(wire), before, 'the provider message is not mutated')
    assert.equal(app.content, 'text')
    assert.equal(app.id, 'msg-1')
    assert.deepEqual(app.tool_calls?.map((call) => [call.id, call.name]), [
      ['call:1', 'mcp.x/y'],
      ['fresh', 'read_file']
    ])
    assert.deepEqual(app.invalid_tool_calls?.map((call) => [call.id, call.name]), [['call:1', 'mcp.x/y']])
    assert.deepEqual((app.additional_kwargs as any).tool_calls[0].function.name, 'mcp.x/y')
    assert.equal((app.additional_kwargs as any).tool_calls[0].id, 'call:1')

    const chunk = new AIMessageChunk({ content: '', tool_call_chunks: [{ index: 0, id: wireId, name: wireName, args: '{}' }] })
    const appChunk = toAppToolIdentities(chunk, map) as AIMessageChunk
    assert.ok(AIMessageChunk.isInstance(appChunk))
    assert.deepEqual(appChunk.tool_call_chunks?.map((call) => [call.id, call.name]), [['call:1', 'mcp.x/y']])
    assert.deepEqual(appChunk.tool_calls?.map((call) => [call.id, call.name]), [['call:1', 'mcp.x/y']])
  })

  await runCase('validateCapabilities: consistent policies pass; every inconsistency is named', () => {
    const t = target()
    const policy = resolveCallPolicy({ callSite: 'guard_task_completion', role: 'thinking', backingRole: 'thinking', target: t })
    assert.equal(policy.tools, 'decision')
    assert.deepEqual(OPENAI_CHAT_REGISTRATION.validateCapabilities(t, policy), [])
    const violations = (tt: TargetIdentity, pp: ResolvedCallPolicy) =>
      OPENAI_CHAT_REGISTRATION.validateCapabilities(tt, pp).map((item) => item.capability)
    const anthropic = target({}, { apiType: 'anthropic-messages' })
    assert.deepEqual(violations(anthropic, { ...policy, targetFingerprint: anthropic.targetFingerprint }), ['policy'])
    assert.deepEqual(violations(target({ imageInput: 'allowed' }), policy), ['policy'], 'policy of another target')
    // temperature is not a capability: a sampling state left in stored capabilities (normalization drops it) refuses nothing
    const legacy = target({ sampling: 'forbidden' } as unknown as Partial<ModelCapabilityStates>)
    assert.deepEqual(violations(legacy, { ...policy, targetFingerprint: legacy.targetFingerprint }), [])
    // a decision is one plain tool call: no capability state of the target refuses it
    for (const state of ['allowed', 'required', 'forbidden', 'unknown'] as const) {
      for (const name of ['imageInput', 'midHistorySystem', 'nativeReasoningReplay'] as const) {
        const other = target({ [name]: state })
        assert.deepEqual(violations(other, { ...policy, targetFingerprint: other.targetFingerprint }), [], `${name} ${state}`)
      }
    }
  })

  await runCase('transport shape checks fail as invalid_transport before any request', async () => {
    const withTools = prepared(['read_file'])
    const withoutTools = prepared()
    assert.throws(() => OPENAI_CHAT_REGISTRATION.buildRequest({ prepared: withoutTools, transport: {} }), isGateError('invalid_transport'))
    assert.throws(() => OPENAI_CHAT_REGISTRATION.buildRequest({ prepared: withTools, transport: { stream() {} } }), isGateError('invalid_transport'))
    assert.throws(
      () => OPENAI_CHAT_REGISTRATION.buildRequest({ prepared: withTools, transport: { bindTools: () => ({}) } }),
      isGateError('invalid_transport')
    )
    assert.throws(() => OPENAI_CHAT_REGISTRATION.buildRequest({ prepared: withoutTools, transport: null }), isGateError('invalid_transport'))
    // a runnable without invoke() yields a request without recovery
    const request = OPENAI_CHAT_REGISTRATION.buildRequest({ prepared: withoutTools, transport: { stream: async function* () {} } })
    assert.equal(request.invoke, undefined)

    const invocation = { schema: z.object({}), decisionName: 'd', toolName: 'decision_d' }
    const decision = decisionPrepared()
    await assert.rejects(OPENAI_CHAT_REGISTRATION.invokeDecision({ prepared: decision, transport: {} }, invocation), isGateError('invalid_transport'))
    await assert.rejects(
      OPENAI_CHAT_REGISTRATION.invokeDecision({ prepared: decision, transport: { bindTools: () => ({}) } }, invocation),
      isGateError('invalid_transport')
    )
  })

  await runCase('decision: the one decision tool bound without options, streamed, its call parsed (else the first call)', async () => {
    const answer = (...calls: Array<{ name: string; args: unknown }>) => {
      const bound: unknown[][] = []
      const streamed: unknown[][] = []
      const transport = {
        bindTools: (...args: unknown[]) => {
          bound.push(args)
          return {
            stream: async function* (...streamArgs: unknown[]) {
              streamed.push(streamArgs)
              yield new AIMessageChunk({
                content: 'visible text',
                tool_call_chunks: calls.map((call, index) => ({
                  index,
                  id: `call-${index}`,
                  name: call.name,
                  args: typeof call.args === 'string' ? call.args : JSON.stringify(call.args)
                }))
              })
            }
          }
        }
      }
      return { transport, bound, streamed }
    }
    const invocation = { schema: z.object({ ok: z.boolean() }), decisionName: 'd', toolName: 'decision_d' }
    const decision = decisionPrepared()
    const signal = new AbortController().signal
    const run = (transport: unknown) => OPENAI_CHAT_REGISTRATION.invokeDecision({ prepared: decision, transport, signal }, invocation)

    const named = answer({ name: 'other', args: { ok: false } }, { name: 'decision_d', args: { ok: true } })
    assert.deepEqual(await run(named.transport), { ok: true }, 'the decision tool call wins over an earlier call')
    assert.equal(named.bound.length, 1)
    assert.equal(named.bound[0].length, 1, 'bindTools gets the tools only (no tool_choice, no strict)')
    assert.deepEqual((named.bound[0][0] as any[]).map((item) => item.function.name), ['decision_d'])
    assert.deepEqual(named.streamed.map((args) => (args[1] as { signal?: unknown }).signal), [signal])

    assert.deepEqual(await run(answer({ name: 'renamed', args: { ok: false } }).transport), { ok: false }, 'else the first call')
    await assert.rejects(run(answer().transport), (error: unknown) => {
      assert.ok(isGateError('invalid_output')(error))
      const details = (error as ModelGateError).details as Record<string, unknown>
      assert.equal(details.modelToolName, 'decision_d')
      assert.equal(details.strategy, 'plain_tool_call_without_tool_choice_stream')
      assert.equal(details.responseText, 'visible text')
      return true
    }, 'no tool call')
    // the error keeps at most 2000 characters of the response text
    const longTransport = {
      bindTools: () => ({
        stream: async function* () {
          yield new AIMessageChunk({ content: 'y'.repeat(2500) })
        }
      })
    }
    await assert.rejects(run(longTransport), (error: unknown) => {
      assert.equal(((error as ModelGateError).details as Record<string, unknown>).responseText, 'y'.repeat(2000))
      return true
    }, 'bounded text')
    // LangChain turns streamed arguments it cannot parse into {}: the schema decides
    await assert.rejects(run(answer({ name: 'decision_d', args: '{"ok":' }).transport), z.ZodError, 'unparseable arguments')
    await assert.rejects(run(answer({ name: 'decision_d', args: { ok: 'yes' } }).transport), z.ZodError, 'the schema decides')
  })

  await runCase('assembly refuses a foreign decoder; replay projection skips material of other kinds', async () => {
    const p = prepared()
    const foreign: StreamDecoder = { decode: () => [], flush: () => [], partial: () => ({ message: null, rawChunks: [], partialText: '', reasoningText: '' }) }
    const outcome = await OPENAI_CHAT_REGISTRATION.assembleResponse({
      prepared: p,
      transport: {},
      request: { open: async () => [] as any },
      decoder: foreign,
      reprepare: () => p
    })
    assert.equal(outcome.ok, false)
    assert.ok(!outcome.ok && isGateError('invalid_transport')(outcome.error))

    const sidecars = [
      { sidecarId: 's1' },
      { sidecarId: 's2', kind: 'openai-responses.items' },
      { sidecarId: 's3', kind: 'anthropic.thinking' }
    ] as unknown as NativeSidecarRecord[]
    const projection = OPENAI_CHAT_REGISTRATION.projectReplay(p, sidecars)
    // the projection stays the request it was given (callGate applyReplay checks these identities)
    assert.equal(projection.prepared.messages, p.messages)
    assert.equal(projection.prepared.target, p.target)
    assert.equal(projection.prepared.policy, p.policy)
    assert.equal(projection.prepared.tools, p.tools)
    assert.deepEqual(projection.prepared.nativeReplay, [])
    assert.equal(projection.injected, 0)
    assert.deepEqual(projection.skipped, [
      { sidecarId: 's1', reason: 'kind' },
      { sidecarId: 's2', reason: 'kind' },
      { sidecarId: 's3', reason: 'kind' }
    ])
  })
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
