import assert from 'node:assert/strict'
import { MODEL_ROLES, type ModelRole } from '@gyshell/shared'
import { AIMessageChunk, HumanMessage } from '@langchain/core/messages'
import { z } from 'zod'
import { isTerminalEvent, type CallSite, type NormalizedEvent } from './contracts'
import { createFakeSessionModelBinding, type LegacySessionBindingShape } from './testing'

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

type Method = 'plainTool' | 'stream'

/** A pre-gate fake client: records which of its methods a call used, then fails with a non-retryable 401. */
class RecordingFake {
  readonly calls: Method[] = []
  constructor(readonly model: string) {}
  private fail(method: Method): never {
    this.calls.push(method)
    throw Object.assign(new Error(`401 from ${this.model}`), { status: 401 })
  }
  bindTools() {
    return { stream: async () => this.fail('plainTool'), invoke: async () => this.fail('plainTool') }
  }
  stream(): AsyncIterable<AIMessageChunk> {
    const self = this
    return (async function* () {
      self.calls.push('stream')
      yield new AIMessageChunk({ content: `from ${self.model}` })
      yield new AIMessageChunk({ content: '', response_metadata: { finish_reason: 'stop' } })
    })()
  }
  invoke() {
    return this.fail('stream')
  }
}

const RUN = { sessionId: 's', turnId: 't', physicalRunId: '', attemptId: '1' }
const DECISION_SITE: Record<Exclude<ModelRole, 'main'>, CallSite> = {
  action: 'action_write_stdin',
  thinking: 'guard_task_completion',
  compaction: 'compaction'
}

/** pre-gate binding semantics: which fake each role's decision ran on */
const legacyClient = (legacy: LegacySessionBindingShape, role: ModelRole): unknown => {
  if (role === 'main') return legacy.model
  if (role === 'action') return legacy.actionModel ?? legacy.model
  if (role === 'thinking') return legacy.thinkingModel ?? legacy.model
  return legacy.compactionModel ?? legacy.thinkingModel ?? legacy.model
}

const decide = async (binding: ReturnType<typeof createFakeSessionModelBinding>, role: Exclude<ModelRole, 'main'>) => {
  await assert.rejects(
    binding.gate.invokeDecision({
      role,
      callSite: DECISION_SITE[role],
      decisionName: 'decision',
      schema: z.object({ ok: z.boolean() }),
      messages: [new HumanMessage('q')],
      run: RUN
    }),
    (error: unknown) => (error as { classification?: { kind?: string } }).classification?.kind === 'auth'
  )
}

await runCase('property: each role decides on the fake it used before the gate, always with the plain decision tool; old structured flags change nothing', async () => {
  const seed = 0x7e57
  const random = prng(seed)
  for (let iteration = 0; iteration < 120; iteration += 1) {
    const fakes = { model: new RecordingFake('main'), actionModel: new RecordingFake('action'), thinkingModel: new RecordingFake('thinking'), compactionModel: new RecordingFake('compaction') }
    const flag = () => random() < 0.5
    // the structured flags pre-gate literals carried: the shape no longer has them and the binding ignores them
    const legacy = {
      model: fakes.model,
      ...(random() < 0.5 ? { actionModel: fakes.actionModel } : {}),
      ...(random() < 0.5 ? { thinkingModel: fakes.thinkingModel } : {}),
      ...(random() < 0.5 ? { compactionModel: fakes.compactionModel } : {}),
      actionModelSupportsStructuredOutput: flag(),
      actionModelSupportsObjectToolChoice: flag(),
      thinkingModelSupportsStructuredOutput: flag(),
      thinkingModelSupportsObjectToolChoice: flag(),
      compactionModelSupportsStructuredOutput: flag(),
      compactionModelSupportsObjectToolChoice: flag()
    } as LegacySessionBindingShape
    const binding = createFakeSessionModelBinding(legacy)
    for (const role of ['action', 'thinking', 'compaction'] as const) {
      const label = `seed ${seed} iteration ${iteration} role ${role} legacy ${JSON.stringify({ ...legacy, model: undefined, actionModel: !!legacy.actionModel, thinkingModel: !!legacy.thinkingModel, compactionModel: !!legacy.compactionModel })}`
      for (const fake of Object.values(fakes)) fake.calls.length = 0
      await decide(binding, role)
      const expectedFake = legacyClient(legacy, role) as RecordingFake
      const policy = binding.gate.policy(role, DECISION_SITE[role])
      assert.equal(policy.tools, 'decision', label)
      assert.ok(!('structured' in policy) && !('toolChoice' in policy), label)
      assert.deepEqual(expectedFake.calls, ['plainTool'], label)
      for (const fake of Object.values(fakes)) if (fake !== expectedFake) assert.deepEqual(fake.calls, [], `${label} ${fake.model}`)
    }
  }
})

await runCase('main and thinking turns stream on their pre-gate fakes; the fake model name becomes the target model', async () => {
  const main = new RecordingFake('main-model-name')
  const thinking = new RecordingFake('thinking-model-name')
  const binding = createFakeSessionModelBinding({ model: main, thinkingModel: thinking })
  const text = async (events: AsyncIterable<NormalizedEvent>) => {
    let terminal: NormalizedEvent | undefined
    for await (const event of events) if (isTerminalEvent(event)) terminal = event
    assert.equal(terminal?.type, 'completed')
    return String((terminal as Extract<NormalizedEvent, { type: 'completed' }>).result.message.content)
  }
  assert.equal(await text(binding.gate.stream({ role: 'main', callSite: 'main_turn', messages: [new HumanMessage('x')], run: RUN })), 'from main-model-name')
  assert.equal(await text(binding.gate.stream({ role: 'thinking', callSite: 'main_turn', messages: [new HumanMessage('x')], run: RUN })), 'from thinking-model-name')
  assert.deepEqual([main.calls, thinking.calls], [['stream'], ['stream']])
  assert.equal(binding.gate.target('main').model, 'main-model-name')
  assert.equal(binding.gate.target('action').model, 'main-model-name', 'action ran on the main fake')
  assert.equal(binding.gate.target('compaction').model, 'thinking-model-name', 'compaction ran on the thinking fake')
  // a fake without a name gets a placeholder (the target needs one)
  assert.equal(createFakeSessionModelBinding({ model: {} }).gate.target('main').model, 'fake-main-model')
})

await runCase('token budgets default like the pre-gate binding literals and become each role target context window', () => {
  const fake = new RecordingFake('m')
  const defaults = createFakeSessionModelBinding({ model: fake })
  assert.deepEqual([defaults.globalMaxTokens, defaults.thinkingMaxTokens, defaults.compactionMaxTokens], [200000, 200000, 200000])
  const chained = createFakeSessionModelBinding({ model: fake, globalMaxTokens: 1000, thinkingMaxTokens: 700 })
  assert.deepEqual([chained.globalMaxTokens, chained.thinkingMaxTokens, chained.compactionMaxTokens], [1000, 700, 700])
  const expectedWindow: Record<ModelRole, number> = { main: 1000, action: 1000, thinking: 700, compaction: 700 }
  for (const role of MODEL_ROLES) assert.equal(chained.gate.target(role).contextWindow, expectedWindow[role], role)
  assert.deepEqual([defaults.profileId, defaults.readFileSupport, defaults.toolsForModel], ['fake-profile', { image: false }, []])
  const custom = createFakeSessionModelBinding({ model: fake, profileId: 'p1', readFileSupport: { image: true }, toolsForModel: [{ name: 't' }] })
  assert.deepEqual([custom.profileId, custom.readFileSupport, custom.toolsForModel], ['p1', { image: true }, [{ name: 't' }]])
  // the fake key never reaches a real endpoint: targets carry only a key reference
  assert.ok(!JSON.stringify(MODEL_ROLES.map((role) => custom.gate.target(role))).includes('fake-spec-key'))
})

await runCase('a binding without any client has no roles to serve', () => {
  const binding = createFakeSessionModelBinding({})
  assert.deepEqual([...binding.gate.roles], [])
})
