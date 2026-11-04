import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { AIMessageChunk, HumanMessage } from '@langchain/core/messages'
import type { ModelReasoning, ReasoningEffort } from '@gyshell/shared'
import type { ModelDefinition, ModelProfile } from '../../types'
import { createBuiltinProviderRegistry } from './adapters'
import { OPENAI_CHAT_REGISTRATION } from './adapters/openaiChat'
import type { ModelCallGate, ModelCallSpan } from './callGate'
import { CallPolicyError } from './callPolicy'
import { isTerminalEvent, MODEL_ROLES, type CallSite, type ModelRole, type NormalizedEvent, type ProviderRegistrationV1 } from './contracts'
import { createProfileModelGate, createRoleBinding, createSingleModelGate, profileRoleEfforts } from './profileGate'
import { createProviderRegistrationRegistry, ModelTargetError, resolveTargetIdentity } from './registry'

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

const definition = (id: string, overrides: Partial<ModelDefinition> = {}): ModelDefinition => ({
  id,
  name: id,
  model: `${id}-model`,
  apiKey: `key-${id}`,
  maxTokens: 1000 + id.length,
  apiType: 'openai-chat',
  ...overrides
})

/** a client that streams one text answer and finishes */
class FakeChat {
  streams = 0
  constructor(readonly definitionId: string) {}
  bindTools() {
    return this.runnable()
  }
  stream(_messages: unknown[], _options: { signal?: AbortSignal }) {
    return this.runnable().stream()
  }
  private runnable() {
    const self = this
    return {
      stream: async function* () {
        self.streams += 1
        yield new AIMessageChunk({ content: `from ${self.definitionId}` })
        yield new AIMessageChunk({ content: '', response_metadata: { finish_reason: 'stop' } })
      }
    }
  }
}

interface TransportCall {
  readonly definition: Readonly<ModelDefinition>
  /** arguments after the definition: none (no temperature or other call option reaches the client) */
  readonly options: readonly unknown[]
}

const spyRegistry = () => {
  const calls: TransportCall[] = []
  const clients = new Map<string, FakeChat>()
  const registry = createProviderRegistrationRegistry([
    {
      ...OPENAI_CHAT_REGISTRATION,
      createTransport: (item: Readonly<ModelDefinition>, ...options: unknown[]) => {
        calls.push({ definition: item, options })
        const client = new FakeChat(item.id)
        clients.set(item.id, client)
        return client
      }
    } as unknown as ProviderRegistrationV1
  ])
  return { registry, calls, clients }
}

const RUN = { sessionId: 's', turnId: 't', physicalRunId: '', attemptId: '1' }

const streamText = async (events: AsyncIterable<NormalizedEvent>): Promise<string> => {
  let terminal: NormalizedEvent | undefined
  for await (const event of events) if (isTerminalEvent(event)) terminal = event
  assert.equal(terminal?.type, 'completed')
  const message = (terminal as Extract<NormalizedEvent, { type: 'completed' }>).result.message
  return String(message.content)
}

/** pre-gate session binding: which item each role's client came from */
const legacyClientItem = (profile: ModelProfile, items: ModelDefinition[], role: ModelRole): { id: string } => {
  const usable = (id?: string) => {
    const item = id ? items.find((candidate) => candidate.id === id) : undefined
    return item?.apiKey ? item : undefined
  }
  const main = { id: profile.globalModelId }
  const own = (id?: string) => {
    const item = usable(id)
    return item ? { id: item.id } : undefined
  }
  if (role === 'main') return main
  if (role === 'action') return own(profile.actionModelId) ?? main
  if (role === 'thinking') return own(profile.thinkingModelId) ?? main
  const thinking = usable(profile.thinkingModelId)
  return own(profile.compactionModelId) ?? (thinking ? { id: thinking.id } : main)
}

const BACKING_CALL_SITE_OF: Record<ModelRole, 'main_turn' | 'action_write_stdin' | 'compaction'> = {
  main: 'main_turn',
  action: 'action_write_stdin',
  thinking: 'main_turn',
  compaction: 'compaction'
}

await runCase('a main-only profile serves every role from main (write_stdin action check stays on)', async () => {
  const { registry, calls } = spyRegistry()
  const profile: ModelProfile = { id: 'p', name: 'P', kind: 'global', globalModelId: 'main' }
  const { gate, targets } = createProfileModelGate(profile, [definition('main')], { registry })
  // the pre-gate write_stdin action check ran whenever a session binding existed (actionModel fell back to model)
  assert.deepEqual([...gate.roles].sort(), [...MODEL_ROLES].sort())
  assert.ok(gate.roles.includes('action'))
  for (const role of MODEL_ROLES) {
    assert.equal(gate.target(role).modelItemId, 'main', role)
    assert.equal(targets[role].backingRole, 'main', role)
  }
  assert.equal(calls.length, 0, 'clients are built lazily, on the first call')
  // no call sends a temperature of its own, on main or on a role that inherits it
  assert.equal('temperature' in gate.policy('action', 'action_write_stdin'), false)
  assert.equal('temperature' in gate.policy('compaction', 'compaction'), false)
  assert.equal(await streamText(gate.stream({ role: 'thinking', callSite: 'main_turn', messages: [new HumanMessage('x')], run: RUN })), 'from main')
  assert.equal(await streamText(gate.stream({ role: 'main', callSite: 'main_turn', messages: [new HumanMessage('x')], run: RUN })), 'from main')
  // one client for the main binding, built from its definition alone (no temperature is passed to the client)
  assert.deepEqual(calls.map((call) => [call.definition.id, call.options]), [['main', []]])
})

await runCase('property: role -> item matches the pre-gate session binding; one client per binding, no temperature', async () => {
  const seed = 0x9a7e
  const random = prng(seed)
  const ids = ['main', 'act', 'think', 'compact']
  for (let iteration = 0; iteration < 80; iteration += 1) {
    const pick = () => (random() < 0.6 ? ids[1 + Math.floor(random() * 3)] : undefined)
    const items = ids.map((id) => definition(id, random() < 0.2 && id !== 'main' ? { apiKey: '' } : {}))
    const profile: ModelProfile = {
      id: 'p',
      name: 'P',
      kind: 'composable',
      globalModelId: 'main',
      ...(pick() ? { actionModelId: pick() } : {}),
      ...(pick() ? { thinkingModelId: pick() } : {}),
      ...(pick() ? { compactionModelId: pick() } : {})
    }
    const { registry, calls } = spyRegistry()
    const { gate, targets } = createProfileModelGate(profile, items, { registry })
    for (const role of MODEL_ROLES) {
      const expected = legacyClientItem(profile, items, role)
      const label = `seed ${seed} iteration ${iteration} role ${role} profile ${JSON.stringify(profile)}`
      assert.equal(gate.target(role).modelItemId, expected.id, label)
      // no call site sends a temperature of its own, whichever model backs the role
      assert.equal('temperature' in gate.policy(role, BACKING_CALL_SITE_OF[role]), false, label)
      if (role === 'main' || role === 'thinking') {
        // the client that served the call (one client per binding)
        const served = await streamText(gate.stream({ role, callSite: 'main_turn', messages: [new HumanMessage('x')], run: RUN }))
        assert.equal(served, `from ${expected.id}`, label)
      }
    }
    // main and thinking share one client when thinking inherits main, else each binding has its own; none is given a
    // temperature
    const bindings = new Set((['main', 'thinking'] as const).map((role) => targets[role].backingRole))
    assert.equal(calls.length, bindings.size, `seed ${seed} iteration ${iteration}`)
    assert.ok(calls.every((call) => call.options.length === 0), `seed ${seed} iteration ${iteration}`)
    for (const site of ['guard_task_completion', 'guard_task_continue', 'self_correction_audit', 'self_correction_instruction'] as const) {
      assert.equal('temperature' in gate.policy('thinking', site), false, `seed ${seed} iteration ${iteration} ${site}`)
    }
  }
})

await runCase('clients come from the resolved definition snapshot, never the caller-owned item', async () => {
  const { registry, calls } = spyRegistry()
  const main = definition('main')
  const profile: ModelProfile = { id: 'p', name: 'P', kind: 'composable', globalModelId: 'main', thinkingModelId: 'think' }
  const { gate } = createProfileModelGate(profile, [main, definition('think')], { registry })
  main.model = 'mutated-after-binding'
  main.apiKey = 'mutated-key'
  await streamText(gate.stream({ role: 'main', callSite: 'main_turn', messages: [new HumanMessage('x')], run: RUN }))
  assert.equal(calls[0].definition.model, 'main-model')
  assert.equal(calls[0].definition.apiKey, 'key-main')
  assert.ok(Object.isFrozen(calls[0].definition))
  assert.equal(gate.target('main').model, 'main-model')
})

await runCase('unservable profiles fail with ModelTargetError (code, role, item, apiType)', () => {
  const profile: ModelProfile = { id: 'p', name: 'P', kind: 'global', globalModelId: 'main' }
  const expectTargetError = (fn: () => unknown, code: string, details: Record<string, unknown>) =>
    assert.throws(fn, (error: unknown) => {
      assert.ok(error instanceof ModelTargetError)
      assert.equal(error.code, code)
      for (const [key, value] of Object.entries(details)) assert.equal((error.details as Record<string, unknown>)[key], value, key)
      return true
    })
  expectTargetError(() => createProfileModelGate(profile, []), 'missing_definition', { role: 'main' })
  expectTargetError(() => createProfileModelGate(profile, [definition('main', { apiKey: '' })]), 'missing_credential', { role: 'main', modelItemId: 'main' })
  expectTargetError(
    () => createProfileModelGate(profile, [definition('main', { apiType: 'bogus' as never })]),
    'invalid_definition',
    { modelItemId: 'main', apiType: 'bogus' }
  )
  // a known API without an adapter in the registry: refused, never served through another API
  expectTargetError(
    () =>
      createProfileModelGate(profile, [definition('main', { apiType: 'anthropic-messages' })], {
        registry: createProviderRegistrationRegistry([OPENAI_CHAT_REGISTRATION])
      }),
    'unregistered_api',
    { modelItemId: 'main', apiType: 'anthropic-messages' }
  )
  expectTargetError(
    () => createProfileModelGate(profile, [definition('main')], { registry: createProviderRegistrationRegistry([]) }),
    'unregistered_api',
    { apiType: 'openai-chat' }
  )
})

await runCase('the built-in registry serves every API type, each role through its own adapter', () => {
  const profile: ModelProfile = { id: 'p', name: 'P', kind: 'composable', globalModelId: 'main', thinkingModelId: 'think', actionModelId: 'act' }
  const items = [
    definition('main', { apiType: 'anthropic-messages', baseUrl: 'https://openrouter.ai/api/v1' }),
    definition('think', { apiType: 'openai-responses' }),
    definition('act', { apiType: 'openai-chat', baseUrl: 'https://api.deepseek.com' })
  ]
  const { targets, gate } = createProfileModelGate(profile, items)
  const expected: Record<string, [string, string, string]> = {
    main: ['anthropic-messages', 'openrouter', 'anthropic-messages/3'],
    thinking: ['openai-responses', 'openai', 'openai-responses/4'],
    action: ['openai-chat', 'deepseek', 'openai-chat/5'],
    // compaction inherits through thinking
    compaction: ['openai-responses', 'openai', 'openai-responses/4']
  }
  for (const role of MODEL_ROLES) {
    const target = gate.target(role)
    assert.deepEqual([target.apiType, target.provider, target.adapterVersion], expected[role], role)
    assert.deepEqual(targets[role].target, target, role)
  }
  // the DeepSeek dialect documents reasoning replay (the Chat API default is unknown); an Anthropic target on the
  // OpenRouter host gets no dialect, so its own API default stays
  assert.deepEqual([gate.target('action').dialect, gate.target('action').capabilities.nativeReasoningReplay], ['deepseek', 'allowed'])
  assert.equal(OPENAI_CHAT_REGISTRATION.defaultCapabilities.nativeReasoningReplay, 'unknown')
  assert.deepEqual([gate.target('main').dialect, gate.target('main').capabilities.nativeReasoningReplay], ['none', 'allowed'])
  // the main role's client is the Anthropic adapter's, on the SDK base of the configured URL
  const main = createRoleBinding('main', targets.main.target, targets.main.definition, createBuiltinProviderRegistry())
  const client = main.transportFactory() as any
  assert.equal(client.constructor.name, 'ChatAnthropic')
  assert.equal(client.model, 'main-model')
  assert.equal(client.apiUrl, 'https://openrouter.ai/api')
  assert.equal(client.temperature, undefined, 'no temperature is passed to the client')
})

await runCase('createRoleBinding refuses a target whose adapter is missing from the registry it is given', () => {
  const { registry } = spyRegistry()
  const item = definition('main')
  const target = resolveTargetIdentity(item, registry, 'main')
  assert.throws(
    () => createRoleBinding('thinking', target, item, createProviderRegistrationRegistry([])),
    (error: unknown) =>
      error instanceof ModelTargetError &&
      error.code === 'unregistered_api' &&
      error.details.role === 'thinking' &&
      error.details.modelItemId === 'main'
  )
  const binding = createRoleBinding('main', target, item, registry)
  assert.equal(binding.target, target)
  assert.equal(binding.backingRole, undefined)
})

await runCase('spans reach onSpan, redacted (no key, no content)', async () => {
  const { registry } = spyRegistry()
  const spans: ModelCallSpan[] = []
  const profile: ModelProfile = { id: 'p', name: 'P', kind: 'global', globalModelId: 'main' }
  const { gate } = createProfileModelGate(profile, [definition('main')], { registry, onSpan: (span) => spans.push(span) })
  await streamText(gate.stream({ role: 'main', callSite: 'main_turn', messages: [new HumanMessage('secret prompt')], run: RUN }))
  assert.equal(spans.length, 1)
  assert.equal(spans[0].outcome, 'completed')
  assert.equal(spans[0].model, 'main-model')
  const serialized = JSON.stringify(spans)
  assert.ok(!serialized.includes('key-main'))
  assert.ok(!serialized.includes('secret prompt'))
})

await runCase('efforts: a global profile and a single-model gate have one effort for every call; composable roles their own', () => {
  const { registry } = spyRegistry()
  const reasoning: ModelReasoning = { efforts: { off: null, low: 'low', medium: 'medium', high: 'high' }, defaultEffort: 'medium' }
  const coarse: ModelReasoning = { efforts: { low: 'low', high: 'high' }, defaultEffort: 'low' }
  const items = [definition('main', { reasoning }), definition('think', { reasoning: coarse }), definition('plain')]
  const SITE: Record<ModelRole, CallSite> = { main: 'main_turn', action: 'action_write_stdin', thinking: 'guard_task_completion', compaction: 'compaction' }
  const effortsOf = (gate: ModelCallGate) => Object.fromEntries(MODEL_ROLES.map((role) => [role, gate.policy(role, SITE[role]).reasoning?.effort ?? null]))
  const every = (effort: ReasoningEffort | null) => Object.fromEntries(MODEL_ROLES.map((role) => [role, effort]))

  // global: efforts.main for every call; stored efforts of other roles are not read
  const global: ModelProfile = { id: 'p', name: 'P', kind: 'global', globalModelId: 'main', efforts: { main: 'low', thinking: 'high' } }
  assert.deepEqual(profileRoleEfforts(global), every('low'))
  assert.deepEqual(effortsOf(createProfileModelGate(global, items, { registry }).gate), every('low'))
  assert.deepEqual(profileRoleEfforts({ ...global, efforts: { thinking: 'high' } }), {})
  assert.deepEqual(effortsOf(createProfileModelGate({ ...global, efforts: { thinking: 'high' } }, items, { registry }).gate), every('medium'))
  // composable: each role its own effort, also a role that inherits another role's model (action runs on main at off);
  // a role without one runs at its model's default; every call is clamped to the levels of the model it runs on
  const composable: ModelProfile = {
    id: 'p',
    name: 'P',
    kind: 'composable',
    globalModelId: 'main',
    thinkingModelId: 'think',
    efforts: { main: 'high', action: 'off', compaction: 'medium' }
  }
  assert.deepEqual(profileRoleEfforts(composable), { main: 'high', action: 'off', compaction: 'medium' })
  assert.deepEqual(effortsOf(createProfileModelGate(composable, items, { registry }).gate), {
    main: 'high',
    action: 'off',
    thinking: 'low',
    compaction: 'high'
  })
  // a model without a reasoning section: no reasoning whatever the effort
  const plain: ModelProfile = { id: 'p', name: 'P', kind: 'global', globalModelId: 'plain', efforts: { main: 'high' } }
  assert.deepEqual(effortsOf(createProfileModelGate(plain, items, { registry }).gate), every(null))
  // single-model gate: one effort for every call, whichever role makes it
  assert.deepEqual(effortsOf(createSingleModelGate(definition('main', { reasoning }), { effort: 'off', registry }).gate), every('off'))
  assert.deepEqual(effortsOf(createSingleModelGate(definition('main', { reasoning }), { registry }).gate), every('medium'))
  assert.throws(
    () => createSingleModelGate(definition('main', { reasoning }), { effort: 'maximum' as ReasoningEffort, registry }),
    (error: unknown) => error instanceof CallPolicyError && /Unknown reasoning effort "maximum" for role main/.test(error.message)
  )
})

await runCase('createSingleModelGate: one frozen snapshot serving main (draft call site)', async () => {
  const { registry, calls } = spyRegistry()
  const item = definition('draft')
  const { gate, target } = createSingleModelGate(item, { registry })
  item.model = 'mutated'
  assert.equal(target.model, 'draft-model')
  assert.deepEqual([...gate.roles].sort(), [...MODEL_ROLES].sort())
  assert.equal(gate.target('action').modelItemId, 'draft')
  assert.equal('temperature' in gate.policy('main', 'terminal_command_draft'), false)
  await streamText(gate.stream({ role: 'main', callSite: 'main_turn', messages: [new HumanMessage('x')], run: RUN }))
  assert.equal(calls[0].definition.model, 'draft-model')
  assert.ok(Object.isFrozen(calls[0].definition))
  assert.notEqual(calls[0].definition, item)

  assert.throws(() => createSingleModelGate(definition('draft', { apiKey: '' }), { registry }), (error: unknown) => error instanceof ModelTargetError && error.code === 'missing_credential')
  assert.throws(() => createSingleModelGate(definition('draft', { apiType: 'openai-responses' }), { registry }), (error: unknown) => error instanceof ModelTargetError && error.code === 'unregistered_api')
})

/** a local endpoint that records each request's credential headers and answers 401 (not retried: one request) */
const captureServer = async () => {
  const seen: Array<{ path: string; authorization?: string; xApiKey?: string }> = []
  const server = http.createServer((request, response) => {
    seen.push({
      path: String(request.url),
      authorization: request.headers.authorization,
      xApiKey: request.headers['x-api-key'] as string | undefined
    })
    request.resume()
    response.writeHead(401, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ error: { message: 'unauthorized', type: 'invalid_request_error' } }))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  return { seen, url: `http://127.0.0.1:${port}/v1`, close: () => new Promise<void>((resolve) => server.close(() => resolve())) }
}

const drain = async (events: AsyncIterable<NormalizedEvent>): Promise<string | undefined> => {
  let terminal: NormalizedEvent | undefined
  for await (const event of events) if (isTerminalEvent(event)) terminal = event
  return terminal?.type
}

await runCase('every API sends the key in its stored form: whitespace pasted around it never reaches the wire', async () => {
  const server = await captureServer()
  const KEY = 'sk-wire-0123456789'
  try {
    for (const apiType of ['openai-chat', 'openai-responses', 'anthropic-messages'] as const) {
      for (const apiKey of [KEY, `  ${KEY}\n`, `\t${KEY} \r\n`, `\u00a0${KEY}\ufeff`]) {
        const item = definition('main', { apiType, apiKey, baseUrl: server.url })
        const gates = [
          createProfileModelGate({ id: 'p', name: 'P', kind: 'global', globalModelId: 'main' }, [item]).gate,
          createSingleModelGate(item).gate
        ]
        for (const gate of gates) {
          server.seen.length = 0
          assert.equal(await drain(gate.stream({ role: 'main', callSite: 'main_turn', messages: [new HumanMessage('x')], run: RUN })), 'failed')
          assert.equal(server.seen.length, 1, `${apiType} ${JSON.stringify(apiKey)}: one request`)
          const [request] = server.seen
          if (apiType === 'anthropic-messages') {
            assert.equal(request.xApiKey, KEY, `${apiType} ${JSON.stringify(apiKey)}`)
          } else {
            assert.equal(request.authorization, `Bearer ${KEY}`, `${apiType} ${JSON.stringify(apiKey)}`)
          }
        }
      }
    }
    // negative control: a transport built from the caller's item instead of the snapshot sends the padding
    server.seen.length = 0
    const padded = definition('main', { apiType: 'openai-chat', apiKey: `  ${KEY}`, baseUrl: server.url })
    const target = createSingleModelGate(padded).target
    const raw = createRoleBinding('main', target, padded, createBuiltinProviderRegistry())
    const client = raw.transportFactory() as any
    await client.invoke([new HumanMessage('x')]).catch(() => undefined)
    assert.equal(server.seen[0]?.authorization, `Bearer   ${KEY}`, 'the control reaches the wire with the padding')
  } finally {
    await server.close()
  }
})
