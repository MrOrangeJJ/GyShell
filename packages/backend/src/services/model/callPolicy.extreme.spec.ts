import assert from 'node:assert/strict'
import {
  MODEL_CAPABILITY_NAMES,
  MODEL_CAPABILITY_STATES,
  MODEL_ROLES,
  REASONING_EFFORTS,
  clampReasoningEffort,
  type ModelCapabilityStates,
  type ModelReasoning,
  type ModelRole,
  type ReasoningEffort
} from '@gyshell/shared'
import { OPENAI_CHAT_DESCRIPTOR } from './adapters/openaiChat'
import {
  CALL_SITE_SPECS,
  CallPolicyError,
  callThinks,
  callTurnsThinkingOff,
  resolveCallPolicy
} from './callPolicy'
import { digestOf } from './canonical'
import { CALL_SITES, type CallSite, type TargetIdentity } from './contracts'

const runCase = (name: string, fn: () => void): void => {
  fn()
  console.log(`PASS ${name}`)
}

const target = (capabilities: Partial<ModelCapabilityStates> = {}, reasoning?: ModelReasoning): TargetIdentity => {
  const fields = {
    ...(reasoning ? { reasoning } : {}),
    apiType: 'openai-chat' as const,
    provider: 'openai',
    model: 'gpt-4o',
    modelItemId: 'm',
    dialect: 'none' as const,
    credentialRef: 'ref',
    capabilities: { ...OPENAI_CHAT_DESCRIPTOR.defaultCapabilities, ...capabilities },
    contextWindow: 128000,
    adapterVersion: OPENAI_CHAT_DESCRIPTOR.adapterVersion
  }
  return { ...fields, targetFingerprint: digestOf(fields) }
}

const BACKING: Record<ModelRole, ModelRole[]> = {
  main: ['main'],
  action: ['action', 'main'],
  thinking: ['thinking', 'main'],
  compaction: ['compaction', 'thinking', 'main']
}

/** Every (callSite, role, backingRole) the profile fallback chain can produce. */
const combinations = (): Array<{ callSite: CallSite; role: ModelRole; backingRole: ModelRole }> =>
  CALL_SITES.flatMap((callSite) =>
    CALL_SITE_SPECS[callSite].roles.flatMap((role) => BACKING[role].map((backingRole) => ({ callSite, role, backingRole })))
  )

runCase('every call site has a spec, a serving role and a known kind', () => {
  assert.deepEqual(Object.keys(CALL_SITE_SPECS).sort(), [...CALL_SITES].sort())
  for (const callSite of CALL_SITES) {
    const spec = CALL_SITE_SPECS[callSite]
    assert.ok(spec.roles.length > 0, callSite)
    for (const role of spec.roles) assert.ok((MODEL_ROLES as readonly string[]).includes(role), callSite)
    // roles and kind only: no call site has a temperature rule
    assert.deepEqual(Object.keys(spec).sort(), ['kind', 'roles'], callSite)
  }
  assert.equal(Object.isFrozen(CALL_SITE_SPECS.main_turn.roles), true)
})

runCase('no call sends a temperature of its own: no policy has one, on any target (a leftover sampling state included)', () => {
  const reasoning: ModelReasoning = { efforts: { off: null, low: 'low', high: 'high' }, defaultEffort: 'high' }
  let cases = 0
  for (const combo of combinations()) {
    for (const section of [undefined, reasoning]) {
      for (const effort of [undefined, ...REASONING_EFFORTS]) {
        const label = `${combo.callSite}/${combo.role}/${combo.backingRole} ${section ? 'reasoning' : 'plain'} ${effort}`
        const plain = resolveCallPolicy({ ...combo, effort, target: target({}, section) })
        assert.equal('temperature' in plain, false, label)
        // a hand-built target with a leftover `sampling` state (allowed/required once sent a temperature; a resolved
        // target never has one, resolveCapabilities keeps the known names only, see registry spec): it changes
        // nothing but the target fingerprint
        for (const sampling of MODEL_CAPABILITY_STATES) {
          const stale = target({ sampling } as Partial<ModelCapabilityStates>, section)
          const policy = resolveCallPolicy({ ...combo, effort, target: stale })
          assert.equal('temperature' in policy, false, `${label} sampling=${sampling}`)
          assert.deepEqual(policy, { ...plain, targetFingerprint: stale.targetFingerprint }, `${label} sampling=${sampling}`)
          cases += 1
        }
      }
    }
  }
  assert.ok(cases > 1000, `${cases} cases`)
})

runCase('every decision is one plain tool call and a free-form call carries the session tools, on every capability state', () => {
  for (const combo of combinations()) {
    const kind = CALL_SITE_SPECS[combo.callSite].kind
    for (const name of MODEL_CAPABILITY_NAMES) {
      for (const state of MODEL_CAPABILITY_STATES) {
        const policy = resolveCallPolicy({ ...combo, target: target({ [name]: state }) })
        assert.equal(policy.tools, kind === 'free_form' ? 'session' : 'decision', `${combo.callSite} ${name}=${state}`)
        // nothing else describes how a call answers: no output format, no forced tool
        assert.deepEqual(
          Object.keys(policy).sort(),
          ['backingRole', 'callSite', 'reasoning', 'role', 'targetFingerprint', 'tools', 'v'],
          combo.callSite
        )
      }
    }
  }
  // the main turn is the only free-form call; every other call site is a decision
  assert.deepEqual(
    CALL_SITES.filter((callSite) => CALL_SITE_SPECS[callSite].kind === 'free_form'),
    ['main_turn']
  )
})

/** Every non-empty set of offered levels, each sent as its own name (null on off), with each offered default. */
function* reasoningSections(): Generator<ModelReasoning> {
  for (let mask = 1; mask < 1 << REASONING_EFFORTS.length; mask += 1) {
    const offered = REASONING_EFFORTS.filter((_, index) => (mask & (1 << index)) !== 0)
    const efforts = Object.fromEntries(offered.map((level) => [level, level === 'off' ? null : `v-${level}`]))
    for (const defaultEffort of offered) yield { efforts, defaultEffort }
  }
}

runCase('reasoning: none without a section, whatever effort is asked; the reasoning switches change nothing', () => {
  for (const combo of combinations()) {
    for (const effort of [undefined, ...REASONING_EFFORTS]) {
      for (const state of MODEL_CAPABILITY_STATES) {
        const policy = resolveCallPolicy({ ...combo, effort, target: target({ nativeReasoningReplay: state }) })
        assert.equal(policy.reasoning, null, `${combo.callSite} ${effort} ${state}`)
        assert.equal(callThinks(policy), false)
        assert.equal(callTurnsThinkingOff(policy), false)
      }
    }
  }
})

runCase('reasoning: the requested effort (else the model default) clamped to the offered levels, with its value', () => {
  let cases = 0
  const sites = combinations().filter((combo, index, all) => all.findIndex((other) => other.callSite === combo.callSite) === index)
  for (const reasoning of reasoningSections()) {
    const t = target({}, reasoning)
    for (const effort of [undefined, ...REASONING_EFFORTS] as Array<ReasoningEffort | undefined>) {
      const level = clampReasoningEffort(reasoning, effort ?? reasoning.defaultEffort)
      for (const combo of sites) {
        const policy = resolveCallPolicy({ ...combo, effort, target: t })
        assert.deepEqual(policy.reasoning, { effort: level, value: reasoning.efforts[level] }, `${JSON.stringify(reasoning)} ${effort}`)
        assert.equal(callThinks(policy), level !== 'off')
        assert.equal(callTurnsThinkingOff(policy), level === 'off')
        cases += 1
      }
    }
  }
  assert.ok(cases > 30000, `${cases} cases`)
  // the clamp table: xhigh with high/max offered gives max; with only low offered, low
  const at = (efforts: ModelReasoning['efforts'], effort: ReasoningEffort) =>
    resolveCallPolicy({
      callSite: 'main_turn',
      role: 'main',
      backingRole: 'main',
      effort,
      target: target({}, { efforts, defaultEffort: Object.keys(efforts)[0] as ReasoningEffort })
    }).reasoning
  assert.deepEqual(at({ high: 'high', max: 'max' }, 'xhigh'), { effort: 'max', value: 'max' })
  assert.deepEqual(at({ low: 'low' }, 'xhigh'), { effort: 'low', value: 'low' })
  assert.deepEqual(at({ off: 'none', high: 'h' }, 'off'), { effort: 'off', value: 'none' })
  // a model that cannot turn thinking off thinks at off
  assert.deepEqual(at({ low: 'l', high: 'h' }, 'off'), { effort: 'low', value: 'l' })
})

runCase('reasoning: an unknown effort, or a section that is not in stored form, is refused', () => {
  const section = target({}, { efforts: { off: null, high: 'high' }, defaultEffort: 'high' })
  for (const effort of ['none', 'High', '', 1, null]) {
    assert.throws(
      () => resolveCallPolicy({ callSite: 'main_turn', role: 'main', backingRole: 'main', effort: effort as any, target: section }),
      (error: unknown) => error instanceof CallPolicyError && /Unknown reasoning effort/.test(error.message),
      String(effort)
    )
  }
  for (const efforts of [{ high: null }, { high: undefined }]) {
    const broken = target({}, { efforts: efforts as any, defaultEffort: 'high' })
    assert.throws(
      () => resolveCallPolicy({ callSite: 'main_turn', role: 'main', backingRole: 'main', target: broken }),
      (error: unknown) => error instanceof CallPolicyError && /no value for level high/.test(error.message)
    )
  }
})

runCase('miswired calls are refused', () => {
  const t = target()
  const refuse = (input: any, label: string) =>
    assert.throws(() => resolveCallPolicy(input), (error: unknown) => error instanceof CallPolicyError, label)
  refuse({ callSite: 'chat', role: 'main', backingRole: 'main', target: t }, 'unknown call site')
  refuse({ callSite: 'main_turn', role: 'judge', backingRole: 'main', target: t }, 'unknown role')
  refuse({ callSite: 'main_turn', role: 'action', backingRole: 'action', target: t }, 'role does not serve call site')
  refuse({ callSite: 'guard_task_completion', role: 'main', backingRole: 'main', target: t }, 'guard on main')
  refuse({ callSite: 'action_write_stdin', role: 'action', backingRole: 'thinking', target: t }, 'action backed by thinking')
  refuse({ callSite: 'main_turn', role: 'main', backingRole: 'thinking', target: t }, 'main backed by thinking')
  refuse({ callSite: 'main_turn', role: 'main', backingRole: 'main', target: { ...t, targetFingerprint: '' } }, 'no target')
  refuse({ callSite: 'main_turn', role: 'main', backingRole: 'main', target: undefined }, 'missing target')
})

runCase('policies are frozen, deterministic and bound to their target', () => {
  for (const combo of combinations()) {
    const t = target()
    const a = resolveCallPolicy({ ...combo, target: t })
    const b = resolveCallPolicy({ ...combo, target: t })
    assert.deepEqual(a, b)
    assert.equal(Object.isFrozen(a), true)
    assert.equal(a.targetFingerprint, t.targetFingerprint)
    assert.equal(a.v, 1)
    assert.deepEqual([a.callSite, a.role, a.backingRole], [combo.callSite, combo.role, combo.backingRole])
  }
  const other = target({ imageInput: 'forbidden' })
  assert.notEqual(
    resolveCallPolicy({ callSite: 'main_turn', role: 'main', backingRole: 'main', target: other }).targetFingerprint,
    resolveCallPolicy({ callSite: 'main_turn', role: 'main', backingRole: 'main', target: target() }).targetFingerprint
  )
})
