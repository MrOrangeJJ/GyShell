import assert from 'node:assert/strict'
import type { ModelCapabilityStates, ModelRole } from '@gyshell/shared'
import {
  AIMessage,
  AIMessageChunk,
  FunctionMessage,
  HumanMessage,
  SystemMessage,
  ToolMessage,
  mapChatMessagesToStoredMessages,
  mapStoredMessagesToChatMessages,
  type BaseMessage
} from '@langchain/core/messages'
import { tool } from '@langchain/core/tools'
import { ChatOpenAI, convertMessagesToCompletionsMessageParams } from '@langchain/openai'
import { z } from 'zod'
import { completeUnmatchedToolCallsInHistory } from '../llmCore/tool_call_history'
import { projectAnthropicMessages } from './adapters/anthropicMessages'
import { OPENAI_CHAT_DESCRIPTOR } from './adapters/openaiChat'
import { projectInput } from './adapters/openaiResponses'
import { resolveCallPolicy } from './callPolicy'
import { canonicalJson, deepFreeze, digestOf } from './canonical'
import type { CallSite, NativeReplayEntry, ResolvedCallPolicy, TargetIdentity } from './contracts'
import { computeReplayKey } from './nativeSidecar'
import {
  TargetProjectionError,
  computePrefixDigests,
  prepareForTarget,
  withNativeReplay,
  type ProjectableTool
} from './prepareForTarget'
import { ToolIdentityMap } from './toolIdentityMap'

const runCase = async (name: string, fn: () => void | Promise<void>): Promise<void> => {
  await fn()
  console.log(`PASS ${name}`)
}

const prng = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

const WIRE_RE = /^[a-zA-Z0-9_-]{1,64}$/

const makeTarget = (
  capabilities: Partial<ModelCapabilityStates> = {},
  model = 'gpt-4o',
  adapterVersion = OPENAI_CHAT_DESCRIPTOR.adapterVersion
): TargetIdentity => {
  const fields = {
    apiType: 'openai-chat' as const,
    provider: 'openai',
    model,
    modelItemId: 'm',
    dialect: 'none' as const,
    credentialRef: 'ref',
    capabilities: { ...OPENAI_CHAT_DESCRIPTOR.defaultCapabilities, ...capabilities },
    contextWindow: 128000,
    adapterVersion
  }
  return deepFreeze({ ...fields, targetFingerprint: digestOf(fields) })
}
const TARGET = makeTarget()
const policyFor = (callSite: CallSite, role: ModelRole = 'main', target = TARGET): ResolvedCallPolicy =>
  resolveCallPolicy({ callSite, role, backingRole: role, target })
const MAIN = policyFor('main_turn')
const PLAIN_DECISION = policyFor('action_write_stdin', 'action')

const wire = (messages: readonly BaseMessage[], model = 'gpt-4o') =>
  convertMessagesToCompletionsMessageParams({ messages: [...messages], model })
const stored = (messages: readonly BaseMessage[]) => canonicalJson(mapChatMessagesToStoredMessages([...messages]))

/** OpenAI Chat protocol rule: an assistant tool_calls batch is followed by exactly one tool message per call, in order. */
const assertClosedWire = (out: any[], label = 'wire'): void => {
  for (let i = 0; i < out.length; i += 1) {
    if (out[i].role === 'tool') {
      const previous = out[i - 1]
      assert.ok(previous && (previous.role === 'tool' || Array.isArray(previous.tool_calls)), `${label}: tool message ${i} answers no batch`)
    }
    if (out[i].role !== 'assistant' || !Array.isArray(out[i].tool_calls)) continue
    const ids = out[i].tool_calls.map((call: any) => call.id)
    const results: unknown[] = []
    for (let j = i + 1; j < out.length && out[j].role === 'tool'; j += 1) results.push(out[j].tool_call_id)
    assert.deepEqual(results, ids, `${label}: batch at ${i} is closed in call order`)
    assert.equal(new Set(ids).size, ids.length, `${label}: batch at ${i} has unique ids`)
  }
}

const NOISE_KWARGS = {
  _gyshellMessageId: 'msg-1',
  gyshell_turn: { v: 2, turnId: 't', messageId: 'msg-1' },
  __raw_response: { id: 'chatcmpl-raw', choices: [] },
  reasoning_content: 'hidden chain of thought',
  usage: { prompt_tokens: 10 },
  finish_reason: 'tool_calls',
  last_compaction: true,
  zero_retention_compaction: 'x',
  input_kind: 'self_correction'
}

const builtInTool = (name: string) => ({
  type: 'function' as const,
  function: {
    name,
    description: `built-in ${name}`,
    parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] }
  }
})
const mcpTool = (name: string) =>
  tool(async () => 'ok', { name, description: `[srv] ${name}`, schema: z.object({ path: z.string().describe('p') }) })

/** A GyShell-shaped transcript: tagged user input, streamed tool-call turns, results, image supplement, final answer. */
const realisticHistory = (): BaseMessage[] => [
  new SystemMessage('You are GyShell.'),
  new HumanMessage({ content: '<user_input>list files</user_input>', additional_kwargs: { _gyshellMessageId: 'u1' } }),
  new AIMessageChunk({
    content: 'Let me look.',
    id: 'chatcmpl-1',
    tool_call_chunks: [{ id: 'call_1', name: 'exec_command', args: '{"command":"ls"}', index: 0, type: 'tool_call_chunk' }],
    additional_kwargs: { ...NOISE_KWARGS }
  }),
  new ToolMessage({ content: 'a.txt\nb.txt', tool_call_id: 'call_1', name: 'exec_command', additional_kwargs: { _gyshellMessageId: 't1' } }),
  new AIMessage({
    content: '',
    id: 'chatcmpl-2',
    tool_calls: [
      { id: 'call_2', name: 'read_file', args: { path: 'a.txt' }, type: 'tool_call' },
      { id: 'call_3', name: 'srv__read', args: { path: 'b.txt' }, type: 'tool_call' }
    ],
    additional_kwargs: {
      tool_calls: [
        { id: 'call_2', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.txt"}' } },
        { id: 'call_3', type: 'function', function: { name: 'srv__read', arguments: '{"path":"b.txt"}' } }
      ],
      _gyshellMessageId: 'a2'
    },
    response_metadata: { model_name: 'gpt-4o', finish_reason: 'tool_calls' }
  }),
  new ToolMessage({ content: 'A', tool_call_id: 'call_2', name: 'read_file' }),
  new ToolMessage({ content: 'B', tool_call_id: 'call_3', name: 'srv__read' }),
  new HumanMessage({
    content: [
      { type: 'text', text: 'image supplement' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }
    ]
  }),
  new SystemMessage('mid-history system note'),
  new AIMessage({ content: '<think>plan</think>Done: a.txt and b.txt.', id: 'chatcmpl-3', additional_kwargs: { reasoning_content: 'r' } })
]

const TOOLS: ProjectableTool[] = [builtInTool('exec_command'), builtInTool('read_file'), mcpTool('srv__read')]

const run = async (): Promise<void> => {
  await runCase('realistic chat transcript: projected wire bytes equal the unprojected request (3 models)', () => {
    const history = realisticHistory()
    const prepared = prepareForTarget({ target: TARGET, policy: MAIN, messages: history, tools: TOOLS })
    for (const model of ['gpt-4o', 'gpt-5', 'o3-mini']) {
      assert.deepEqual(wire(prepared.messages, model), wire(history, model), model)
    }
    assertClosedWire(wire(prepared.messages) as any[])
    assert.deepEqual(prepared.report, {
      // chunk noise 9, u1 id, t1 id, a2 id + redundant raw tool_calls, final reasoning_content
      strippedKwargs: 9 + 1 + 1 + 2 + 1,
      strippedNativeBlocks: 0,
      syntheticToolResults: 0,
      orphanToolResults: 0,
      duplicateToolResults: 0,
      repairedToolCallIds: 0,
      repairedToolCallNames: 0,
      droppedToolCalls: 0,
      legacyFunctionCalls: 0,
      toolNameRewrites: 0,
      toolIdRewrites: 0,
      midHistorySystemMessages: 1
    })
    assert.equal(prepared.messages.length, history.length)
  })

  await runCase('bound tools: projected tool dicts bind to the same request tools as the original tool objects', () => {
    const prepared = prepareForTarget({ target: TARGET, policy: MAIN, messages: [new HumanMessage('hi')], tools: TOOLS })
    const chat = new ChatOpenAI({ model: 'gpt-4o', apiKey: 'sk-test' })
    const toolsOf = (bound: any) => bound.config?.tools ?? bound.kwargs?.tools
    const original = toolsOf(chat.bindTools(TOOLS as any))
    const projected = toolsOf(chat.bindTools([...prepared.tools] as any))
    assert.deepEqual(projected, original)
    assert.deepEqual(chat.invocationParams({ tools: projected } as any).tools, chat.invocationParams({ tools: original } as any).tools)
    assert.equal(Object.isFrozen(prepared.tools[0].function), true, 'frozen tool dicts are accepted by bindTools')
  })

  await runCase('purity: deep-frozen inputs, unchanged stored form, no shared objects with the projection', () => {
    const history = realisticHistory().map((message) => deepFreeze(message))
    const tools = [deepFreeze(builtInTool('exec_command')), mcpTool('srv__do.thing')]
    const before = stored(history)
    const toolsBefore = JSON.stringify(tools[0])
    const prepared = prepareForTarget({ target: TARGET, policy: MAIN, messages: history, tools })
    assert.equal(stored(history), before)
    assert.equal(JSON.stringify(tools[0]), toolsBefore)
    assert.equal((tools[1] as any).name, 'srv__do.thing', 'tool object name is not rewritten')
    const inputs = new Set<unknown>(history)
    const inputKwargs = new Set<unknown>(history.map((message) => message.additional_kwargs))
    for (const message of prepared.messages) {
      assert.equal(inputs.has(message), false)
      assert.equal(inputKwargs.has(message.additional_kwargs), false)
    }
    assert.notEqual(prepared.tools[0], tools[0])
    ;(prepared.messages[1] as any).content = 'mutated copy'
    assert.equal(history[1].content, '<user_input>list files</user_input>')
  })

  await runCase('legacy function_call: one parsed call answered by its function result on every API wire', () => {
    const legacy = (functionCall: unknown) => new AIMessage({ content: '', additional_kwargs: { function_call: functionCall } as any })
    const history: BaseMessage[] = [
      new HumanMessage('q'),
      legacy({ name: 'unsafe.tool', arguments: '{"path":"a"}' }),
      new FunctionMessage({ content: 'A', name: 'unsafe.tool' }),
      // a second answer to the same call answers nothing: excluded like any orphan result
      new FunctionMessage({ content: 'again', name: 'unsafe.tool' }),
      new HumanMessage('next'),
      // object arguments; never answered: closure gives it a synthetic result
      legacy({ name: 'read_file', arguments: { path: 'b' } }),
      new HumanMessage('more'),
      // answers no converted call
      new FunctionMessage({ content: 'stray', name: 'other' }),
      new HumanMessage('end')
    ]
    const prepared = prepareForTarget({ target: TARGET, policy: MAIN, messages: history })
    const idOf = (record: number) => `gyshell_legacy_${digestOf({ v: 1, record, legacyFunctionCall: true }).slice(0, 24)}`
    const [first, second] = [idOf(1), idOf(5)]
    const wireName = new Map(prepared.toolMap.names).get('unsafe.tool')
    assert.ok(wireName && wireName !== 'unsafe.tool' && WIRE_RE.test(wireName), 'converted calls go through the identity map')
    assert.deepEqual(
      prepared.messages.map((message: any) => [message.getType(), message.tool_calls?.map((call: any) => [call.id, call.name, call.args]) ?? message.tool_call_id ?? message.content]),
      [
        ['human', 'q'],
        ['ai', [[first, wireName, { path: 'a' }]]],
        ['tool', first],
        ['human', 'next'],
        ['ai', [[second, 'read_file', { path: 'b' }]]],
        ['tool', second],
        ['human', 'more'],
        ['human', 'end']
      ]
    )
    assert.equal(prepared.messages[2].content, 'A')
    assert.match(String(prepared.messages[5].content), /unknown_outcome/)
    assert.deepEqual(prepared.report, {
      strippedKwargs: 2,
      strippedNativeBlocks: 0,
      syntheticToolResults: 1,
      orphanToolResults: 2,
      duplicateToolResults: 0,
      repairedToolCallIds: 0,
      repairedToolCallNames: 0,
      droppedToolCalls: 0,
      legacyFunctionCalls: 2,
      toolNameRewrites: 1,
      toolIdRewrites: 0,
      midHistorySystemMessages: 0
    })
    assert.equal(prepareForTarget({ target: TARGET, policy: MAIN, messages: history }).requestFingerprint, prepared.requestFingerprint)

    // Chat: tool_calls and tool messages only (no function_call carrier, no function role)
    const chat = wire(prepared.messages) as any[]
    assertClosedWire(chat, 'chat')
    assert.ok(chat.every((message) => message.role !== 'function' && message.function_call === undefined), JSON.stringify(chat))
    assert.deepEqual(chat[1].tool_calls, [{ id: first, type: 'function', function: { name: wireName, arguments: '{"path":"a"}' } }])
    assert.deepEqual([chat[2].role, chat[2].tool_call_id, chat[2].content], ['tool', first, 'A'])
    // Responses: the call and its output (the d568392 projection sent neither)
    const items = projectInput(prepared) as any[]
    const calls = items.filter((item) => item.type === 'function_call')
    assert.deepEqual(calls.map((item) => [item.call_id, item.name, JSON.parse(item.arguments)]), [[first, wireName, { path: 'a' }], [second, 'read_file', { path: 'b' }]])
    assert.deepEqual(items.filter((item) => item.type === 'function_call_output').map((item) => item.call_id), [first, second])
    assert.equal(items.find((item) => item.type === 'function_call_output').output, 'A')
    // Anthropic: tool_use answered by the next user turn's tool_result
    const turns = projectAnthropicMessages(prepared).messages as any[]
    const uses = turns.flatMap((turn, index) =>
      turn.role === 'assistant' ? turn.content.filter((block: any) => block.type === 'tool_use').map((block: any) => ({ block, index })) : []
    )
    assert.deepEqual(uses.map(({ block }) => [block.id, block.name, block.input]), [[first, wireName, { path: 'a' }], [second, 'read_file', { path: 'b' }]])
    for (const { block, index } of uses) assert.equal(turns[index + 1].content[0].tool_use_id, block.id)
    assert.equal(turns[uses[0].index + 1].content[0].content, 'A')
  })

  await runCase('legacy function_call: a carrier that is no call is dropped and counted; parsed tool_calls win over it', () => {
    const legacy = (functionCall: unknown, toolCalls: any[] = []) =>
      new AIMessage({ content: 'x', tool_calls: toolCalls, additional_kwargs: { function_call: functionCall } as any })
    const unusable = [
      { name: '', arguments: '{}' },
      { arguments: '{}' },
      { name: 'f', arguments: '[1]' },
      { name: 'f', arguments: '"text"' },
      { name: 'f', arguments: '{bad' },
      { name: 'f', arguments: 7 },
      'not a carrier'
    ]
    const dropped = prepareForTarget({ target: TARGET, policy: MAIN, messages: [new HumanMessage('q'), ...unusable.map((carrier) => legacy(carrier))] })
    assert.equal(dropped.report.droppedToolCalls, unusable.length)
    assert.equal(dropped.report.legacyFunctionCalls, 0)
    for (const message of dropped.messages.slice(1)) assert.deepEqual([(message as AIMessage).tool_calls, message.additional_kwargs], [[], {}])
    // missing or blank arguments are an empty argument object
    for (const args of [undefined, null, '', '  ']) {
      const prepared = prepareForTarget({ target: TARGET, policy: MAIN, messages: [new HumanMessage('q'), legacy({ name: 'f', arguments: args })] })
      assert.deepEqual((prepared.messages[1] as AIMessage).tool_calls?.map((call) => [call.name, call.args]), [['f', {}]], String(args))
    }
    // parsed calls present: the carrier is stripped, the parsed calls stay the only carrier
    const parsed = [{ id: 'call_1', name: 'read_file', args: { path: 'a' }, type: 'tool_call' as const }]
    const both = prepareForTarget({ target: TARGET, policy: MAIN, messages: [new HumanMessage('q'), legacy({ name: 'f', arguments: '{}' }, parsed)] })
    assert.deepEqual((both.messages[1] as AIMessage).tool_calls?.map((call) => [call.id, call.name]), [['call_1', 'read_file']])
    assert.deepEqual([both.report.legacyFunctionCalls, both.report.droppedToolCalls], [0, 0])
  })

  await runCase('copy & strip: no message keeps additional_kwargs; parsed tool_calls are the only call carrier', () => {
    const prepared = prepareForTarget({ target: TARGET, policy: MAIN, messages: realisticHistory(), tools: TOOLS })
    for (const message of prepared.messages) assert.deepEqual(Object.keys(message.additional_kwargs ?? {}), [])
    assert.equal((prepared.messages[4] as AIMessage).tool_calls!.length, 2, 'parsed calls survive the raw-carrier strip')
    const json = stored(prepared.messages)
    for (const forbidden of ['__raw_response', 'reasoning_content', '_gyshellMessageId', 'gyshell_turn', 'hidden chain of thought']) {
      assert.equal(json.includes(forbidden), false, forbidden)
    }
  })

  await runCase('content repair: native reasoning blocks leave assistant content (C3 redacted_thinking leak), <think> text stays', () => {
    const native = new AIMessage({
      content: [
        { type: 'thinking', thinking: 'secret', signature: 'sig' },
        { type: 'redacted_thinking', data: 'opaque' },
        { type: 'reasoning', summary: [] },
        { type: 'text', text: 'visible <think>x</think> answer' }
      ] as any
    })
    const history = [new HumanMessage('q'), native]
    const before = wire(history)
    assert.equal(JSON.stringify(before).includes('redacted_thinking'), true, 'library defect C3 is still present upstream')
    const prepared = prepareForTarget({ target: TARGET, policy: MAIN, messages: history })
    const after = wire(prepared.messages) as any[]
    assert.equal(JSON.stringify(after).includes('redacted_thinking'), false)
    assert.equal(JSON.stringify(after).includes('opaque'), false)
    assert.deepEqual(after[1].content, [{ type: 'text', text: 'visible <think>x</think> answer' }])
    assert.equal(prepared.report.strippedNativeBlocks, 3)
    const think = prepareForTarget({ target: TARGET, policy: MAIN, messages: [new AIMessage('<think>a</think>b')] })
    assert.equal(think.messages[0].content, '<think>a</think>b')
    const human = prepareForTarget({ target: TARGET, policy: MAIN, messages: [new HumanMessage({ content: [{ type: 'thinking', thinking: 'h' }] as any })] })
    assert.equal(human.report.strippedNativeBlocks, 0, 'only assistant content carries provider-native reasoning')
  })

  await runCase('close tool calls: synthetic unknown_outcome, orphan and duplicate results excluded, results before supplements', () => {
    const history = [
      new HumanMessage('q'),
      new AIMessage({
        content: '',
        tool_calls: [
          { id: 'c1', name: 'exec_command', args: {}, type: 'tool_call' },
          { id: 'c2', name: 'read_file', args: {}, type: 'tool_call' }
        ]
      }),
      new HumanMessage('supplement between call and result'),
      new ToolMessage({ content: 'one', tool_call_id: 'c1', name: 'exec_command' }),
      new ToolMessage({ content: 'one again', tool_call_id: 'c1', name: 'exec_command' }),
      new ToolMessage({ content: 'orphan', tool_call_id: 'zz', name: 'exec_command' })
    ]
    const prepared = prepareForTarget({ target: TARGET, policy: MAIN, messages: history })
    const out = wire(prepared.messages) as any[]
    assert.deepEqual(out.map((m) => m.role), ['user', 'assistant', 'tool', 'tool', 'user'])
    assert.equal(out[2].tool_call_id, 'c1')
    assert.equal(out[2].content, 'one')
    assert.equal(out[3].tool_call_id, 'c2')
    assert.equal(JSON.parse(out[3].content).status, 'unknown_outcome')
    assert.equal(out[4].content, 'supplement between call and result')
    assert.deepEqual(
      [prepared.report.syntheticToolResults, prepared.report.orphanToolResults, prepared.report.duplicateToolResults],
      [1, 1, 1]
    )
    assert.equal(history.length, 6, 'input array untouched')
    const again = prepareForTarget({ target: TARGET, policy: MAIN, messages: prepared.messages })
    assert.deepEqual(wire(again.messages), out, 'projection is idempotent')
    assert.equal(again.requestFingerprint, prepared.requestFingerprint)
  })

  await runCase('ID & name map: unsafe MCP names, long names and Kimi ids become wire-safe, paired and reversible', () => {
    const longName = `server__${'x'.repeat(90)}`
    const kimiId = 'functions.exec_command:0'
    const history = [
      new HumanMessage('q'),
      new AIMessage({
        content: '',
        tool_calls: [
          { id: kimiId, name: 'srv__do.thing', args: { path: 'a' }, type: 'tool_call' },
          { id: 'call_ok', name: longName, args: { path: 'b' }, type: 'tool_call' },
          { id: 'call_safe', name: 'exec_command', args: { command: 'ls' }, type: 'tool_call' }
        ],
        additional_kwargs: {
          tool_calls: [{ id: kimiId, type: 'function', function: { name: 'srv__do.thing', arguments: '{"path":"a"}' } }]
        }
      }),
      new ToolMessage({ content: 'r1', tool_call_id: kimiId, name: 'srv__do.thing' }),
      new ToolMessage({ content: 'r2', tool_call_id: 'call_ok', name: longName }),
      new ToolMessage({ content: 'r3', tool_call_id: 'call_safe', name: 'exec_command' })
    ]
    const tools = [mcpTool('srv__do.thing'), mcpTool(longName), builtInTool('exec_command')]
    const prepared = prepareForTarget({ target: TARGET, policy: MAIN, messages: history, tools })
    const out = wire(prepared.messages) as any[]
    const calls = out[1].tool_calls as any[]
    for (const call of calls) {
      assert.match(call.id, WIRE_RE)
      assert.match(call.function.name, WIRE_RE)
    }
    for (const result of out.slice(2)) {
      assert.match(result.tool_call_id, WIRE_RE)
      assert.match(result.name, WIRE_RE)
    }
    for (const definition of prepared.tools) assert.match(definition.function.name, WIRE_RE)
    assert.deepEqual(out.slice(2).map((m) => m.tool_call_id), calls.map((c) => c.id), 'results stay paired with their calls')
    assert.deepEqual(out.slice(2).map((m) => m.name), calls.map((c) => c.function.name))
    assert.deepEqual(prepared.tools.map((t) => t.function.name).sort(), calls.map((c) => c.function.name).sort())
    assert.equal(calls[2].id, 'call_safe')
    assert.equal(calls[2].function.name, 'exec_command', 'safe identifiers keep today\'s bytes')
    assert.equal((prepared.messages[1].additional_kwargs as any).tool_calls, undefined, 'no unmapped raw carrier remains')
    assert.equal(JSON.stringify(out).includes(kimiId), false)
    const map = ToolIdentityMap.fromSnapshot(prepared.toolMap)
    assert.equal(map.appCallId(calls[0].id), kimiId)
    assert.equal(map.appToolName(calls[0].function.name), 'srv__do.thing')
    assert.equal(map.appToolName(calls[1].function.name), longName)
    assert.equal(prepared.toolMap.scope.targetFingerprint, TARGET.targetFingerprint)
    assert.deepEqual([prepared.report.toolNameRewrites, prepared.report.toolIdRewrites], [2, 1])
    assert.equal((history[1] as AIMessage).tool_calls![0].id, kimiId, 'input ids untouched')
  })

  await runCase('close tool calls on malformed history: raw-only calls, blank and duplicate ids, blank names', () => {
    // Malformed arguments: the constructor parses nothing into tool_calls (only invalid_tool_calls), but the Chat
    // converter still sends the raw carrier (observed on the raw outgoing request).
    const rawOnly = new AIMessage({
      content: '',
      additional_kwargs: {
        tool_calls: [{ id: 'raw_1', type: 'function', function: { name: 'exec_command', arguments: '{"command":' } }]
      }
    })
    assert.deepEqual([rawOnly.tool_calls!.length, rawOnly.invalid_tool_calls!.length], [0, 1])
    const history = [
      new HumanMessage('q'),
      rawOnly,
      new ToolMessage({ content: 'raw result', tool_call_id: 'raw_1', name: 'exec_command' }),
      new AIMessage({
        content: '',
        tool_calls: [
          { id: 'dup', name: 'exec_command', args: {}, type: 'tool_call' },
          { id: 'dup', name: 'read_file', args: {}, type: 'tool_call' },
          { id: ' ', name: '  ', args: {}, type: 'tool_call' }
        ]
      }),
      new ToolMessage({ content: 'first dup', tool_call_id: 'dup', name: 'exec_command' }),
      new ToolMessage({ content: 'second dup', tool_call_id: 'dup', name: 'read_file' }),
      new ToolMessage({ content: 'blank result', tool_call_id: ' ', name: '  ' })
    ]
    // Negative control: closure on the unprojected history leaves the raw-only call unanswered on the wire.
    const legacy = wire(completeUnmatchedToolCallsInHistory(history.slice(0, 3)).messages) as any[]
    assert.deepEqual(legacy.map((m) => m.role), ['user', 'assistant'])
    assert.equal(legacy[1].tool_calls[0].id, 'raw_1', 'the pre-boundary request carries an unanswered call')

    const prepared = prepareForTarget({ target: TARGET, policy: MAIN, messages: history })
    const out = wire(prepared.messages) as any[]
    assertClosedWire(out)
    assert.deepEqual(out.map((m) => m.role), ['user', 'assistant', 'assistant', 'tool', 'tool', 'tool'])
    assert.equal(out[1].tool_calls, undefined, 'raw-only calls are not sent')
    const ids = out[2].tool_calls.map((c: any) => c.id)
    assert.equal(ids[0], 'dup', 'the first holder of an id keeps it byte-for-byte')
    assert.match(ids[1], /^gyshell_repaired_[0-9a-f]{24}$/)
    assert.match(ids[2], /^gyshell_repaired_[0-9a-f]{24}$/)
    assert.deepEqual(out[2].tool_calls.map((c: any) => c.function.name), ['exec_command', 'read_file', 'gyshell_invalid_tool_call'])
    assert.equal(out[3].content, 'first dup')
    assert.equal(JSON.parse(out[4].content).status, 'unknown_outcome')
    assert.equal(JSON.parse(out[5].content).status, 'unknown_outcome')
    const { report } = prepared
    assert.deepEqual(
      [report.repairedToolCallIds, report.repairedToolCallNames, report.droppedToolCalls, report.syntheticToolResults],
      [2, 1, 0, 2]
    )
    assert.deepEqual([report.orphanToolResults, report.duplicateToolResults, report.strippedKwargs], [2, 1, 1])
    const again = prepareForTarget({ target: TARGET, policy: MAIN, messages: history })
    assert.equal(again.requestFingerprint, prepared.requestFingerprint, 'repaired ids are deterministic')
    assert.deepEqual(wire(prepareForTarget({ target: TARGET, policy: MAIN, messages: prepared.messages }).messages), out, 'idempotent')
    assert.equal((history[3] as AIMessage).tool_calls![2].id, ' ', 'input calls untouched')
  })

  await runCase('close tool calls: non-object tool_calls entries are dropped instead of crashing the converter', () => {
    const history = [
      new HumanMessage('q'),
      new AIMessage({
        content: '',
        tool_calls: [{ id: 'c1', name: 'exec_command', args: {}, type: 'tool_call' }, null as any, 'junk' as any]
      }),
      new ToolMessage({ content: 'one', tool_call_id: 'c1', name: 'exec_command' })
    ]
    assert.throws(() => wire(history), TypeError, 'negative control: the unprojected request crashes the converter')
    let prepared: ReturnType<typeof prepareForTarget> | undefined
    assert.doesNotThrow(() => {
      prepared = prepareForTarget({ target: TARGET, policy: MAIN, messages: history })
      wire(prepared.messages)
    })
    const out = wire(prepared!.messages) as any[]
    assertClosedWire(out)
    assert.deepEqual(out[1].tool_calls.map((c: any) => c.id), ['c1'])
    assert.equal(out[2].content, 'one')
    assert.equal(prepared!.report.droppedToolCalls, 2)
  })

  await runCase('ID & name map property: random identifiers (blank ones included) project to safe, unique, closed wire ids', () => {
    const rand = prng(4242)
    const alphabet = ['a', 'Z', '0', '_', '-', '.', ':', '/', ' ', '工']
    const ident = () => {
      let out = ''
      const length = 1 + Math.floor(rand() * (rand() < 0.2 ? 100 : 12))
      for (let i = 0; i < length; i += 1) out += alphabet[Math.floor(rand() * alphabet.length)]
      return out
    }
    const blank = (value: string) => value.trim().length === 0
    let blankRounds = 0
    for (let round = 0; round < 300; round += 1) {
      const names = Array.from(new Set(Array.from({ length: 1 + Math.floor(rand() * 4) }, ident)))
      const ids = Array.from(new Set(Array.from({ length: names.length }, ident)))
      if (ids.length !== names.length) continue
      const ai = new AIMessage({
        content: '',
        tool_calls: names.map((name, i) => ({ id: ids[i], name, args: {}, type: 'tool_call' as const }))
      })
      const results = names.map((name, i) => new ToolMessage({ content: `r${i}`, tool_call_id: ids[i], name }))
      const prepared = prepareForTarget({
        target: TARGET,
        policy: MAIN,
        messages: [new HumanMessage('q'), ai, ...results],
        tools: names.map(builtInTool)
      })
      const out = wire(prepared.messages) as any[]
      assertClosedWire(out, `round ${round}`)
      const wireIds = out[1].tool_calls.map((c: any) => c.id)
      const wireNames = out[1].tool_calls.map((c: any) => c.function.name)
      for (const value of [...wireIds, ...wireNames]) assert.match(value, WIRE_RE)
      assert.equal(wireIds.length, ids.length, 'no call is lost')
      assert.equal(new Set(wireIds).size, ids.length)
      assert.deepEqual(out.slice(2).map((m) => m.tool_call_id), wireIds)
      const map = ToolIdentityMap.fromSnapshot(prepared.toolMap)
      ids.forEach((id, i) => {
        if (blank(id)) {
          assert.match(wireIds[i], /^gyshell_repaired_[0-9a-f]{24}$/)
          assert.equal(JSON.parse(out[2 + i].content).status, 'unknown_outcome')
        } else {
          assert.equal(map.appCallId(wireIds[i]), id)
          assert.equal(out[2 + i].content, `r${i}`)
        }
      })
      names.forEach((name, i) => {
        assert.equal(map.appToolName(wireNames[i]), blank(name) ? 'gyshell_invalid_tool_call' : name)
      })
      const blankIds = ids.filter(blank).length
      const { report } = prepared
      assert.deepEqual([report.repairedToolCallIds, report.syntheticToolResults, report.orphanToolResults], [blankIds, blankIds, blankIds])
      assert.equal(report.repairedToolCallNames, names.filter(blank).length)
      if (blankIds > 0) blankRounds += 1
    }
    assert.ok(blankRounds > 0, 'blank ids are exercised')
  })

  await runCase('random well-formed transcripts (seeded, 400): wire parity with the unprojected request', () => {
    const rand = prng(1789)
    const pick = <T>(values: readonly T[]): T => values[Math.floor(rand() * values.length)]
    const noise = () => (rand() < 0.5 ? { ...NOISE_KWARGS, _gyshellMessageId: `m${Math.floor(rand() * 1e6)}` } : {})
    for (let round = 0; round < 400; round += 1) {
      const history: BaseMessage[] = [new SystemMessage(`sys ${round}`)]
      let callCounter = 0
      for (let turn = 0; turn < 1 + Math.floor(rand() * 4); turn += 1) {
        history.push(
          rand() < 0.2
            ? new HumanMessage({ content: [{ type: 'text', text: `u${turn}` }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AA' } }] })
            : new HumanMessage({ content: `<user_input>u${turn}</user_input>`, additional_kwargs: noise() })
        )
        for (let step = 0; step < Math.floor(rand() * 3); step += 1) {
          const calls = Array.from({ length: 1 + Math.floor(rand() * 3) }, () => ({
            id: `call_${(callCounter += 1)}`,
            name: pick(['exec_command', 'read_file', 'srv__read', 'write_stdin']),
            args: { command: `c${callCounter}` },
            type: 'tool_call' as const
          }))
          history.push(
            rand() < 0.5
              ? new AIMessageChunk({
                  content: pick(['', 'thinking out loud', '<think>x</think>']),
                  tool_call_chunks: calls.map((call, index) => ({
                    id: call.id,
                    name: call.name,
                    args: JSON.stringify(call.args),
                    index,
                    type: 'tool_call_chunk' as const
                  })),
                  additional_kwargs: noise()
                })
              : new AIMessage({ content: '', tool_calls: calls, additional_kwargs: noise() })
          )
          for (const call of calls) {
            history.push(new ToolMessage({ content: `out ${call.id}`, tool_call_id: call.id, name: call.name, additional_kwargs: noise() }))
          }
          if (rand() < 0.2) history.push(new HumanMessage({ content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,BB' } }] }))
        }
        history.push(new AIMessage({ content: pick(['done', '<think>r</think>done', '']), additional_kwargs: noise() }))
        if (rand() < 0.1) history.push(new SystemMessage('compaction summary'))
      }
      const model = pick(['gpt-4o', 'gpt-5', 'deepseek-chat'])
      const prepared = prepareForTarget({ target: TARGET, policy: MAIN, messages: history, tools: TOOLS })
      const projected = wire(prepared.messages, model) as any[]
      assert.deepEqual(projected, wire(history, model), `round ${round}`)
      assertClosedWire(projected, `round ${round}`)
      assert.equal(prepared.report.syntheticToolResults + prepared.report.orphanToolResults + prepared.report.toolIdRewrites, 0)
    }
  })

  await runCase('request fingerprint: deterministic, blind to bookkeeping and message ids, sensitive to request content', () => {
    const base = prepareForTarget({ target: TARGET, policy: MAIN, messages: realisticHistory(), tools: TOOLS })
    assert.equal(prepareForTarget({ target: TARGET, policy: MAIN, messages: realisticHistory(), tools: TOOLS }).requestFingerprint, base.requestFingerprint)
    const relabeled = realisticHistory().map((message) => {
      const json = mapChatMessagesToStoredMessages([message])[0] as any
      json.data.additional_kwargs = { ...json.data.additional_kwargs, _gyshellMessageId: 'other', usage: { total: 1 } }
      if (json.type === 'ai') json.data.id = 'chatcmpl-other'
      return json
    })
    assert.equal(
      prepareForTarget({ target: TARGET, policy: MAIN, messages: mapStoredMessagesToChatMessages(relabeled), tools: TOOLS }).requestFingerprint,
      base.requestFingerprint
    )
    const variants: Array<[string, () => string]> = [
      ['content', () => prepareForTarget({ target: TARGET, policy: MAIN, messages: [...realisticHistory(), new HumanMessage('more')], tools: TOOLS }).requestFingerprint],
      ['tools', () => prepareForTarget({ target: TARGET, policy: MAIN, messages: realisticHistory(), tools: TOOLS.slice(1) }).requestFingerprint],
      ['policy', () => prepareForTarget({ target: TARGET, policy: policyFor('main_turn', 'thinking'), messages: realisticHistory(), tools: TOOLS }).requestFingerprint],
      ['target', () => {
        const target = makeTarget({}, 'gpt-4o-mini')
        return prepareForTarget({ target, policy: policyFor('main_turn', 'main', target), messages: realisticHistory(), tools: TOOLS }).requestFingerprint
      }]
    ]
    for (const [label, fingerprint] of variants) assert.notEqual(fingerprint(), base.requestFingerprint, label)
  })

  await runCase('policy and target must agree; tool policy is enforced; only named function tools project', () => {
    const projectionError = (code: string) => (error: unknown) => error instanceof TargetProjectionError && error.code === code
    const other = makeTarget({}, 'gpt-4o-mini')
    assert.throws(() => prepareForTarget({ target: other, policy: MAIN, messages: [] }), projectionError('policy_target_mismatch'))
    assert.throws(() => prepareForTarget({ target: TARGET, policy: undefined as any, messages: [] }), projectionError('policy_target_mismatch'))
    assert.throws(
      () => prepareForTarget({ target: TARGET, policy: PLAIN_DECISION, messages: [], tools: [] }),
      projectionError('tool_policy_violation')
    )
    assert.throws(
      () => prepareForTarget({ target: TARGET, policy: PLAIN_DECISION, messages: [], tools: [builtInTool('a'), builtInTool('b')] }),
      projectionError('tool_policy_violation')
    )
    const decision = prepareForTarget({
      target: TARGET,
      policy: PLAIN_DECISION,
      messages: [new HumanMessage('decide')],
      tools: [{ name: 'decision_write_stdin', description: 'd', schema: z.object({ allow: z.boolean() }) } as any]
    })
    assert.equal(decision.tools[0].function.name, 'decision_write_stdin')
    assert.throws(
      () => prepareForTarget({ target: TARGET, policy: MAIN, messages: [], tools: [{ type: 'web_search' } as any] }),
      projectionError('unsupported_tool')
    )
  })

  await runCase('message ids: every projected message keeps its persisted id through closure and identity rewrites; synthetic results have none', () => {
    const history: BaseMessage[] = [
      new SystemMessage({ content: 'sys', additional_kwargs: { _gyshellMessageId: 's0' } }),
      new HumanMessage({ content: 'question', additional_kwargs: { _gyshellMessageId: 'u1' } }),
      new AIMessage({
        content: 'calling',
        id: 'chatcmpl-a1',
        tool_calls: [
          { id: 'functions.exec:0', name: 'srv.exec', args: { command: 'ls' }, type: 'tool_call' },
          { id: 'call_open', name: 'read_file', args: { path: 'a' }, type: 'tool_call' }
        ],
        additional_kwargs: { _gyshellMessageId: 'a1' }
      }),
      new ToolMessage({ content: 'listing', tool_call_id: 'functions.exec:0', name: 'srv.exec', additional_kwargs: { _gyshellMessageId: 't1' } }),
      new ToolMessage({ content: 'orphan result', tool_call_id: 'call_gone', name: 'read_file', additional_kwargs: { _gyshellMessageId: 'orphan' } }),
      new HumanMessage({ content: 'blank id', additional_kwargs: { _gyshellMessageId: '' } }),
      new HumanMessage({ content: 'numeric id', additional_kwargs: { _gyshellMessageId: 7 as any } }),
      new AIMessage({ content: 'answer without a persisted id', id: 'chatcmpl-a2' }),
      new AIMessage({ content: 'final', additional_kwargs: { _gyshellMessageId: 'a3' } })
    ]
    const prepared = prepareForTarget({ target: TARGET, policy: MAIN, messages: history })
    assert.equal(prepared.report.syntheticToolResults, 1)
    assert.equal(prepared.report.orphanToolResults, 1)
    assert.ok(prepared.report.toolIdRewrites > 0 && prepared.report.toolNameRewrites > 0, 'identities were rewritten')
    assert.equal(prepared.messageIds.length, prepared.messages.length)
    assert.deepEqual([...prepared.messageIds], ['s0', 'u1', 'a1', 't1', undefined, undefined, undefined, undefined, 'a3'])
    // each id still names the message it was persisted with, now in wire identities
    const contentById = new Map(history.map((message) => [message.additional_kwargs?._gyshellMessageId, message.content]))
    prepared.messageIds.forEach((id, index) => {
      if (id !== undefined) assert.deepEqual(prepared.messages[index].content, contentById.get(id), id)
    })
    const synthetic = prepared.messages[4] as ToolMessage
    assert.equal(synthetic.getType(), 'tool')
    assert.equal(synthetic.tool_call_id, 'call_open', 'the synthetic result of the open call has no persisted id')
    assert.notEqual((prepared.messages[3] as ToolMessage).tool_call_id, 'functions.exec:0', 'and the rewritten result keeps its id')
    assert.equal(Object.isFrozen(prepared.messageIds), true)
    assert.ok(prepared.messages.every((message) => message.additional_kwargs?._gyshellMessageId === undefined), 'ids never reach the wire')

    const realistic = prepareForTarget({ target: TARGET, policy: MAIN, messages: realisticHistory(), tools: TOOLS })
    assert.deepEqual([...realistic.messageIds], [undefined, 'u1', 'msg-1', 't1', 'a2', undefined, undefined, undefined, undefined, undefined])
  })

  await runCase('prefix digests: entry i covers the request before message i; a longer request keeps the earlier entries', () => {
    const prepare = (messages: readonly BaseMessage[], policy = MAIN, target = TARGET, tools = TOOLS) =>
      prepareForTarget({ target, policy, messages, tools })
    const history = realisticHistory()
    const prepared = prepare(history)
    const digests = computePrefixDigests(prepared)
    assert.equal(digests.length, prepared.messages.length + 1)
    assert.equal(new Set(digests).size, digests.length, 'every prefix is distinct')
    assert.deepEqual(computePrefixDigests(prepare(realisticHistory())), digests, 'deterministic')

    // the request an answer was produced for is a prefix of every later request that contains the answer
    for (let k = 0; k <= history.length; k += 1) {
      const shorter = computePrefixDigests(prepare(history.slice(0, k)))
      assert.deepEqual(shorter.slice(0, k + 1), digests.slice(0, k + 1), `prefix of ${k} messages`)
    }
    // an edited message changes the entries after it, never the ones before
    const edited = realisticHistory()
    edited[3] = new ToolMessage({ content: 'a.txt', tool_call_id: 'call_1', name: 'exec_command' })
    const editedDigests = computePrefixDigests(prepare(edited))
    assert.deepEqual(editedDigests.slice(0, 4), digests.slice(0, 4))
    for (let i = 4; i < digests.length; i += 1) assert.notEqual(editedDigests[i], digests[i], `entry ${i} after the edit`)

    // bookkeeping (persisted ids, usage, response ids) is in no prefix
    const relabeled = realisticHistory().map((message) => {
      const json = mapChatMessagesToStoredMessages([message])[0] as any
      json.data.additional_kwargs = { ...json.data.additional_kwargs, _gyshellMessageId: 'other', usage: { total: 1 } }
      if (json.type === 'ai') json.data.id = 'chatcmpl-other'
      return json
    })
    assert.deepEqual(computePrefixDigests(prepare(mapStoredMessagesToChatMessages(relabeled))), digests)

    // call-site and role labels never reach the wire: a thinking pass on the main model shares the prefixes
    const thinkingPass = prepare(history, resolveCallPolicy({ callSite: 'main_turn', role: 'thinking', backingRole: 'main', target: TARGET }))
    assert.notEqual(thinkingPass.requestFingerprint, prepared.requestFingerprint)
    assert.deepEqual(computePrefixDigests(thinkingPass), digests)
    // the model is the replay key's concern: another model with the same wire policy shares the prefixes
    const mini = makeTarget({}, 'gpt-4o-mini')
    const onMini = prepare(history, policyFor('main_turn', 'main', mini), mini)
    assert.deepEqual(computePrefixDigests(onMini), digests)
    assert.notEqual(onMini.replayKey, prepared.replayKey)

    // the wire state before the first message seeds the chain: changing it changes every entry
    const everyEntryDiffers = (changed: string[], label: string) => {
      assert.equal(changed.length, digests.length, label)
      changed.forEach((digest, i) => assert.notEqual(digest, digests[i], `${label}: entry ${i}`))
    }
    const vary = (patch: Partial<ResolvedCallPolicy>) =>
      computePrefixDigests({ target: prepared.target, policy: { ...prepared.policy, ...patch }, messages: prepared.messages, tools: prepared.tools })
    const wirePatches: Array<[string, Partial<ResolvedCallPolicy>]> = [
      ['reasoning off', { reasoning: { effort: 'off', value: null } }],
      ['reasoning level', { reasoning: { effort: 'high', value: 'high' } }],
      ['tool policy', { tools: 'decision' }]
    ]
    for (const [label, patch] of wirePatches) everyEntryDiffers(vary(patch), label)
    // another effort (or another value for it) is another prefix; the same effort gives the same digests
    const high = vary({ reasoning: { effort: 'high', value: 'high' } })
    everyEntryDiffers(high, 'reasoning')
    assert.deepEqual(vary({ reasoning: { effort: 'high', value: 'high' } }), high)
    const varied = (patch: Partial<ResolvedCallPolicy>) => {
      const changed = vary(patch)
      assert.equal(changed.length, high.length)
      changed.forEach((digest, i) => assert.notEqual(digest, high[i], `${JSON.stringify(patch)}: entry ${i}`))
    }
    varied({ reasoning: { effort: 'low', value: 'high' } })
    varied({ reasoning: { effort: 'high', value: 'max' } })
    varied({ reasoning: { effort: 'high', value: 4096 } })
    // labels that never reach the wire
    const labelPatches: Array<Partial<ResolvedCallPolicy>> = [
      { callSite: 'compaction' },
      { role: 'thinking' },
      { backingRole: 'thinking' },
      { targetFingerprint: 'another target' }
    ]
    for (const patch of labelPatches) assert.deepEqual(vary(patch), digests, JSON.stringify(patch))
    const otherAdapter = makeTarget({}, 'gpt-4o', 'openai-chat/next')
    everyEntryDiffers(computePrefixDigests(prepare(history, policyFor('main_turn', 'main', otherAdapter), otherAdapter)), 'adapter version')
    everyEntryDiffers(computePrefixDigests(prepare(history, MAIN, TARGET, TOOLS.slice(1))), 'tools')
    const redescribed = [builtInTool('exec_command'), { ...builtInTool('read_file'), function: { ...builtInTool('read_file').function, description: 'other' } }, TOOLS[2]]
    everyEntryDiffers(computePrefixDigests(prepare(history, MAIN, TARGET, redescribed)), 'tool description')
  })

  await runCase('prefix digests: identities rewritten for later messages leave the earlier entries alone', () => {
    const tools = [builtInTool('srv.exec'), builtInTool('srv.read')]
    const first: BaseMessage[] = [
      new HumanMessage('question'),
      new AIMessage({ content: '', tool_calls: [{ id: 'functions.exec:0', name: 'srv.exec', args: { command: 'ls' }, type: 'tool_call' }] }),
      new ToolMessage({ content: 'listing', tool_call_id: 'functions.exec:0', name: 'srv.exec' })
    ]
    const later: BaseMessage[] = [
      ...first,
      new AIMessage({ content: '', tool_calls: [{ id: 'functions.read:1', name: 'srv.read', args: { path: 'a' }, type: 'tool_call' }] }),
      new ToolMessage({ content: 'A', tool_call_id: 'functions.read:1', name: 'srv.read' }),
      new AIMessage('done')
    ]
    const before = prepareForTarget({ target: TARGET, policy: MAIN, messages: first, tools })
    const after = prepareForTarget({ target: TARGET, policy: MAIN, messages: later, tools })
    assert.ok(before.report.toolIdRewrites > 0 && before.report.toolNameRewrites > 0, 'both requests rewrite identities')
    assert.ok(after.toolMap.ids.length > before.toolMap.ids.length, 'the map grew with the later call')
    // the answer at index 3 was produced for `before`; the later request must reproduce that prefix exactly
    assert.deepEqual(computePrefixDigests(after).slice(0, first.length + 1), computePrefixDigests(before))
  })

  await runCase('native replay: no entries keeps the request; entries are sorted, copied, frozen and change the fingerprint', () => {
    const prepared = prepareForTarget({ target: TARGET, policy: MAIN, messages: realisticHistory(), tools: TOOLS })
    assert.equal(withNativeReplay(prepared, []), prepared)
    const body = (id: string) => ({
      kind: 'openai-responses.items' as const,
      payload: { items: [{ type: 'reasoning' as const, id, summary: [], encrypted_content: `enc-${id}` }] }
    })
    const late: NativeReplayEntry = { messageIndex: 4, sidecarId: 'sc-late', body: body('rs_late') }
    const early: NativeReplayEntry = { messageIndex: 2, sidecarId: 'sc-early', body: body('rs_early') }
    const input = [late, early]
    const replayed = withNativeReplay(prepared, input)
    assert.deepEqual(
      replayed.nativeReplay.map((entry) => [entry.messageIndex, entry.sidecarId]),
      [[2, 'sc-early'], [4, 'sc-late']]
    )
    assert.deepEqual(input.map((entry) => entry.sidecarId), ['sc-late', 'sc-early'], 'the caller array is not reordered')
    assert.equal(Object.isFrozen(replayed), true)
    assert.equal(Object.isFrozen((replayed.nativeReplay[1].body.payload as any).items[0]), true)
    assert.equal(Object.isFrozen(late.body.payload), false, 'caller records are neither aliased nor frozen')
    ;(late.body.payload as any).items[0].encrypted_content = 'changed'
    assert.equal((replayed.nativeReplay[1].body.payload as any).items[0].encrypted_content, 'enc-rs_late')

    // the projection itself is untouched
    for (const key of ['messages', 'messageIds', 'tools', 'toolMap', 'target', 'policy', 'replayKey', 'report'] as const) {
      assert.equal(replayed[key], prepared[key], key)
    }
    assert.deepEqual(computePrefixDigests(replayed), computePrefixDigests(prepared))
    assert.equal(prepared.nativeReplay.length, 0)

    const fingerprint = (entries: NativeReplayEntry[]) => withNativeReplay(prepared, entries).requestFingerprint
    assert.notEqual(replayed.requestFingerprint, prepared.requestFingerprint)
    assert.equal(fingerprint([early, late]), replayed.requestFingerprint, 'input order does not matter')
    const others = [
      fingerprint([early]),
      fingerprint([late]),
      fingerprint([{ ...early, sidecarId: 'sc-other' }, late]),
      fingerprint([{ ...early, messageIndex: 3 }, late])
    ]
    assert.equal(new Set([...others, replayed.requestFingerprint, prepared.requestFingerprint]).size, others.length + 2)
    const otherRequest = prepareForTarget({ target: TARGET, policy: MAIN, messages: [...realisticHistory(), new HumanMessage('more')], tools: TOOLS })
    assert.notEqual(withNativeReplay(otherRequest, [early, late]).requestFingerprint, replayed.requestFingerprint, 'the same replay on another request')
  })

  await runCase('prepared request is frozen and carries replay key, target and policy', () => {
    const prepared = prepareForTarget({ target: TARGET, policy: MAIN, messages: realisticHistory(), tools: TOOLS })
    assert.equal(Object.isFrozen(prepared), true)
    assert.equal(Object.isFrozen(prepared.messages), true)
    assert.equal(Object.isFrozen(prepared.tools[0].function.parameters), true)
    assert.equal(Object.isFrozen(prepared.toolMap.names), true)
    assert.equal(Object.isFrozen(prepared.report), true)
    assert.equal(prepared.replayKey, computeReplayKey(TARGET))
    assert.equal(prepared.target, TARGET)
    assert.equal(prepared.policy, MAIN)
    assert.throws(() => (prepared.messages as BaseMessage[]).push(new HumanMessage('x')), TypeError)
  })
}

await run()
