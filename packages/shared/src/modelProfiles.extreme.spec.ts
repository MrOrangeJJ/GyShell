import assert from 'node:assert/strict'
import * as shared from './index'
import { REASONING_EFFORTS } from './modelReasoning'
import {
  MODEL_ROLE_CHAINS,
  MODEL_ROLES,
  PROFILE_BINDABLE_ROLES,
  PROFILE_ROLE_MODEL_ID_FIELDS,
  isModelRole,
  type ModelRole
} from './modelRoles'
import {
  profileEffortControl,
  profileEffortSummary,
  profileRequestedEffort,
  resolveProfileRoleModels,
  type ProfileEffortModelEntry,
  type ProfileModelEntry
} from './modelProfiles'

const runCase = (name: string, fn: () => void): void => {
  fn()
  console.log(`PASS ${name}`)
}

const json = (value: unknown) => JSON.stringify(value)

runCase('exported from the package root', () => {
  assert.equal(shared.resolveProfileRoleModels, resolveProfileRoleModels)
  assert.equal(shared.profileRequestedEffort, profileRequestedEffort)
  assert.equal(shared.profileEffortControl, profileEffortControl)
  assert.equal(shared.profileEffortSummary, profileEffortSummary)
  assert.equal(shared.MODEL_ROLES, MODEL_ROLES)
  assert.equal(shared.MODEL_ROLE_CHAINS, MODEL_ROLE_CHAINS)
  assert.equal(shared.PROFILE_ROLE_MODEL_ID_FIELDS, PROFILE_ROLE_MODEL_ID_FIELDS)
  assert.equal(shared.PROFILE_BINDABLE_ROLES, PROFILE_BINDABLE_ROLES)
  assert.equal(shared.isModelRole, isModelRole)
})

runCase('roles: four roles; each chain starts at its role, ends at main and names each role once; frozen tables', () => {
  assert.deepEqual([...MODEL_ROLES], ['main', 'action', 'thinking', 'compaction'])
  assert.deepEqual(MODEL_ROLE_CHAINS, {
    main: ['main'],
    action: ['action', 'main'],
    thinking: ['thinking', 'main'],
    compaction: ['compaction', 'thinking', 'main']
  })
  assert.deepEqual(Object.keys(MODEL_ROLE_CHAINS), [...MODEL_ROLES])
  for (const role of MODEL_ROLES) {
    const chain: readonly ModelRole[] = MODEL_ROLE_CHAINS[role]
    assert.equal(chain[0], role, role)
    assert.equal(chain[chain.length - 1], 'main', role)
    assert.equal(new Set(chain).size, chain.length, role)
    assert.ok(chain.every(isModelRole), role)
    assert.ok(Object.isFrozen(chain), role)
  }
  assert.ok(Object.isFrozen(MODEL_ROLE_CHAINS))
  assert.deepEqual(PROFILE_ROLE_MODEL_ID_FIELDS, {
    main: 'globalModelId',
    action: 'actionModelId',
    thinking: 'thinkingModelId',
    compaction: 'compactionModelId'
  })
  assert.ok(Object.isFrozen(PROFILE_ROLE_MODEL_ID_FIELDS))
  assert.deepEqual([...PROFILE_BINDABLE_ROLES], ['action', 'thinking', 'compaction'])
  assert.ok(Object.isFrozen(PROFILE_BINDABLE_ROLES))
  for (const role of MODEL_ROLES) assert.equal(isModelRole(role), true, role)
  for (const other of ['Main', 'main ', '', 'global', 0, null, undefined, ['main'], { main: 1 }]) {
    assert.equal(isModelRole(other), false, json(other))
  }
})

runCase('role chain: own model only with an API key; action and thinking inherit main; compaction inherits thinking', () => {
  const items: ProfileModelEntry[] = [
    { id: 'g', apiKey: 'sk-g' },
    { id: 'a', apiKey: 'sk-a' },
    { id: 't', apiKey: 'sk-t' },
    { id: 'c', apiKey: 'sk-c' },
    { id: 'blank', apiKey: ' \t\n' },
    { id: 'none' },
    { id: 'bad', apiKey: 'sk-\nbad' }
  ]
  const roles = (profile: Parameters<typeof resolveProfileRoleModels>[0]) => {
    const resolved = resolveProfileRoleModels(profile, items)
    return resolved && Object.fromEntries(MODEL_ROLES.map((role) => [role, `${resolved[role].backingRole}:${resolved[role].model.id}`]))
  }
  assert.deepEqual(roles({ globalModelId: 'g' }), { main: 'main:g', action: 'main:g', thinking: 'main:g', compaction: 'main:g' })
  assert.deepEqual(roles({ globalModelId: 'g', actionModelId: 'a', thinkingModelId: 't', compactionModelId: 'c' }), {
    main: 'main:g',
    action: 'action:a',
    thinking: 'thinking:t',
    compaction: 'compaction:c'
  })
  // compaction inherits the thinking role's model (its own, or main)
  assert.deepEqual(roles({ globalModelId: 'g', thinkingModelId: 't' }), { main: 'main:g', action: 'main:g', thinking: 'thinking:t', compaction: 'thinking:t' })
  // no key, a blank key or a missing model: inherit; a key that cannot be sent is a key (the call fails closed)
  for (const id of ['blank', 'none', 'ghost', '']) {
    assert.deepEqual(roles({ globalModelId: 'g', thinkingModelId: id, actionModelId: id, compactionModelId: id }), roles({ globalModelId: 'g' }), id)
  }
  assert.equal(roles({ globalModelId: 'g', thinkingModelId: 'bad' })?.thinking, 'thinking:bad')
  // the main model is required; its key is not checked here (the target fails with missing_credential)
  assert.equal(resolveProfileRoleModels({ globalModelId: 'ghost' }, items), undefined)
  assert.equal(resolveProfileRoleModels({ globalModelId: '' }, items), undefined)
  assert.equal(roles({ globalModelId: 'blank' })?.main, 'main:blank')
  // the entries returned are the items themselves
  assert.equal(resolveProfileRoleModels({ globalModelId: 'g' }, items)?.main.model, items[0])
})

runCase('requested effort: a global profile asks for its main effort in every role; a composable one for each role\'s own', () => {
  const efforts = { main: 'high', action: 'low', thinking: 'max', compaction: 'off' }
  for (const role of MODEL_ROLES) {
    assert.equal(profileRequestedEffort({ kind: 'global', efforts }, role), 'high', role)
    assert.equal(profileRequestedEffort({ kind: 'composable', efforts }, role), efforts[role], role)
    // a missing kind reads as composable (normalization stores a kind; this only matters for raw input)
    assert.equal(profileRequestedEffort({ efforts }, role), efforts[role], role)
    assert.equal(profileRequestedEffort({ kind: 'global' }, role), undefined, role)
    assert.equal(profileRequestedEffort({ kind: 'composable', efforts: { main: 'high' } }, role), role === 'main' ? 'high' : undefined, role)
  }
  // junk is no request
  for (const junk of [null, 'high', [], { main: 'bogus' }, { main: 3 }, JSON.parse('{"__proto__":{"main":"high"}}')]) {
    for (const role of MODEL_ROLES) {
      assert.equal(profileRequestedEffort({ kind: 'global', efforts: junk }, role), undefined, `${json(junk)} ${role}`)
      assert.equal(profileRequestedEffort({ kind: 'composable', efforts: junk }, role), undefined, `${json(junk)} ${role}`)
    }
  }
  // every level is read as stored
  for (const level of REASONING_EFFORTS) {
    for (const role of MODEL_ROLES) {
      assert.equal(profileRequestedEffort({ kind: 'composable', efforts: { [role]: level } }, role as ModelRole), level)
    }
  }
})

// models as settings store them (schema v8); the cases below read them typed and as raw JSON (the phone's path)
const EFFORT_ITEMS: ProfileEffortModelEntry[] = [
  {
    id: 'chat',
    apiKey: 'sk-1',
    apiType: 'openai-chat',
    reasoning: { efforts: { off: 'none', low: 'low', medium: 'medium', high: 'high' }, defaultEffort: 'medium' }
  },
  // no apiType: the default API (Chat), as normalization reads it
  { id: 'chat-default-api', apiKey: 'sk-1', reasoning: { efforts: { low: 'low', high: 'high' }, defaultEffort: 'low' } },
  {
    id: 'anth',
    apiKey: 'sk-1',
    apiType: 'anthropic-messages',
    reasoning: { efforts: { off: null, low: 1024, high: 8192 }, defaultEffort: 'high' }
  },
  { id: 'plain', apiKey: 'sk-1', apiType: 'openai-chat' },
  // budgets are Anthropic only: not a reasoning model on Chat
  { id: 'junk', apiKey: 'sk-1', apiType: 'openai-chat', reasoning: { efforts: { high: 4096 }, defaultEffort: 'high' } },
  // the main role never checks a key
  { id: 'nokey', apiType: 'openai-chat', reasoning: { efforts: { high: 'high', max: 'max' }, defaultEffort: 'high' } },
  // display names: only valid names of offered levels are shown
  {
    id: 'named',
    apiKey: 'sk-1',
    apiType: 'openai-chat',
    reasoning: {
      efforts: { off: 'none', high: 'high', max: 'ultra' },
      defaultEffort: 'high',
      names: { max: 'Ultra', medium: 'Mid', high: ' bad' }
    }
  }
]

runCase('effort select: raw settings (JSON) read the same as typed ones, for every role', () => {
  const raw = JSON.parse(json(EFFORT_ITEMS)) as unknown[]
  const profiles = [
    { globalModelId: 'chat', kind: 'global', efforts: { main: 'xhigh' } },
    { globalModelId: 'anth', kind: 'composable', actionModelId: 'chat', efforts: { main: 'medium', action: 'off' } },
    { globalModelId: 'plain', kind: 'composable', thinkingModelId: 'anth', efforts: { thinking: 'max' } },
    { globalModelId: 'chat-default-api', kind: 'global' },
    { globalModelId: 'nokey', kind: 'global', efforts: { main: 'xhigh' } },
    { globalModelId: 'junk', kind: 'global', efforts: { main: 'high' } },
    { globalModelId: 'ghost', kind: 'global' }
  ]
  for (const profile of profiles) {
    for (const role of MODEL_ROLES) {
      const typed = profileEffortControl(profile, EFFORT_ITEMS, role)
      const fromJson = profileEffortControl(JSON.parse(json(profile)), raw as ProfileEffortModelEntry[], role)
      assert.deepEqual(fromJson, typed, `${profile.globalModelId} ${role}`)
    }
  }
  // spot values: clamped, defaulted, Anthropic budgets, no key on main, no section
  assert.deepEqual(profileEffortControl(profiles[0], EFFORT_ITEMS, 'main'), {
    options: ['off', 'low', 'medium', 'high'],
    value: 'high',
    modelId: 'chat'
  })
  assert.equal(profileEffortControl(profiles[1], EFFORT_ITEMS, 'main')?.value, 'high')
  assert.equal(profileEffortControl(profiles[1], EFFORT_ITEMS, 'action')?.value, 'off')
  assert.equal(profileEffortControl(profiles[2], EFFORT_ITEMS, 'main'), undefined)
  assert.equal(profileEffortControl(profiles[2], EFFORT_ITEMS, 'compaction')?.value, 'high')
  assert.equal(profileEffortControl(profiles[3], EFFORT_ITEMS, 'main')?.value, 'low')
  assert.deepEqual(profileEffortControl(profiles[4], EFFORT_ITEMS, 'main')?.value, 'max')
  assert.equal(profileEffortControl(profiles[5], EFFORT_ITEMS, 'main'), undefined)
  assert.equal(profileEffortControl(profiles[6], EFFORT_ITEMS, 'main'), undefined)
})

runCase('remote summary: the kind when valid, and the main role select flattened (both fields or neither)', () => {
  const summary = (profile: Parameters<typeof profileEffortSummary>[0]) => profileEffortSummary(profile, EFFORT_ITEMS)
  assert.deepEqual(summary({ globalModelId: 'chat', kind: 'global', efforts: { main: 'xhigh' } }), {
    kind: 'global',
    effort: 'high',
    effortOptions: ['off', 'low', 'medium', 'high']
  })
  // composable: the main role's own effort only (the chat switch sets the global model)
  assert.deepEqual(summary({ globalModelId: 'chat', kind: 'composable', actionModelId: 'anth', efforts: { main: 'low', action: 'high' } }), {
    kind: 'composable',
    effort: 'low',
    effortOptions: ['off', 'low', 'medium', 'high']
  })
  // a main model without a section (even when another role has one), with a section its API cannot use, or none
  for (const globalModelId of ['plain', 'junk', 'ghost', '']) {
    const read = summary({ globalModelId, kind: 'composable', thinkingModelId: 'anth', efforts: { main: 'high' } })
    assert.deepEqual(read, { kind: 'composable' }, globalModelId)
    assert.deepEqual(Object.keys(read), ['kind'], `${globalModelId}: no effort keys at all`)
  }
  // an unknown or missing kind is left out; the effort reads as composable (profileRequestedEffort)
  for (const kind of [undefined, 'bogus', 3, null, 'Global']) {
    const read = summary({ globalModelId: 'chat', kind, efforts: { main: 'off' } })
    assert.deepEqual(read, { effort: 'off', effortOptions: ['off', 'low', 'medium', 'high'] }, json(kind))
  }
  assert.deepEqual(summary({ globalModelId: 'ghost', kind: 'bogus' }), {})
  // it is the main role's select, field by field, for every model and stored level
  for (const item of EFFORT_ITEMS) {
    for (const level of [undefined, ...REASONING_EFFORTS]) {
      for (const kind of ['global', 'composable'] as const) {
        const profile = { globalModelId: item.id, kind, ...(level ? { efforts: { main: level } } : {}) }
        const control = profileEffortControl(profile, EFFORT_ITEMS, 'main')
        const read = summary(profile)
        assert.equal(read.effort, control?.value, `${item.id} ${level} ${kind}`)
        assert.deepEqual(read.effortOptions, control?.options, `${item.id} ${level} ${kind}`)
        assert.equal('effort' in read, 'effortOptions' in read, `${item.id} ${level} ${kind}: both or neither`)
        if (read.effort !== undefined) assert.ok(read.effortOptions?.includes(read.effort), 'the shown level is offered')
        assert.deepEqual(read.effortNames, control?.names, `${item.id} ${level} ${kind}: names`)
        assert.equal('effortNames' in read, control?.names !== undefined, `${item.id} ${level} ${kind}: names only when named`)
        if (read.effortNames) assert.ok(Object.keys(read.effortNames).every((name) => read.effortOptions?.includes(name as never)))
      }
    }
  }
})

runCase('display names: the select and the summary carry the model\'s valid names of offered levels, only when it has some', () => {
  const profile = { globalModelId: 'named', kind: 'composable', actionModelId: 'chat', efforts: { main: 'max' } }
  assert.deepEqual(profileEffortControl(profile, EFFORT_ITEMS, 'main'), {
    options: ['off', 'high', 'max'],
    value: 'max',
    modelId: 'named',
    names: { max: 'Ultra' }
  })
  // a role on another model shows that model's names (none here), not the main model's
  const action = profileEffortControl(profile, EFFORT_ITEMS, 'action')
  assert.equal(action?.modelId, 'chat')
  assert.equal(action && 'names' in action, false)
  // the thinking role uses the main model: its names too
  assert.deepEqual(profileEffortControl(profile, EFFORT_ITEMS, 'thinking')?.names, { max: 'Ultra' })
  assert.deepEqual(profileEffortSummary(profile, EFFORT_ITEMS), {
    kind: 'composable',
    effort: 'max',
    effortOptions: ['off', 'high', 'max'],
    effortNames: { max: 'Ultra' }
  })
  // names never change the levels, the clamp or the default
  const unnamed = EFFORT_ITEMS.map((item) => {
    if (item.id !== 'named') return item
    const { names: _names, ...reasoning } = item.reasoning as { names?: unknown }
    return { ...item, reasoning }
  })
  for (const role of MODEL_ROLES) {
    for (const main of [undefined, ...REASONING_EFFORTS]) {
      const stored = { ...profile, efforts: main ? { main } : {} }
      const { names: _a, ...withNames } = profileEffortControl(stored, EFFORT_ITEMS, role) ?? {}
      const withoutNames = profileEffortControl(stored, unnamed, role) ?? {}
      assert.deepEqual(withNames, withoutNames, `${role} ${main}`)
    }
  }
})

console.log('All model profile extreme tests passed.')
