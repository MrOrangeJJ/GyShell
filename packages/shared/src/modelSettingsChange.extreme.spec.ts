import assert from 'node:assert/strict'
import * as shared from './index'
import { applyModelSettingsChange, parseModelSettingsChange, type ModelSettingsChange } from './modelSettingsChange'
import type { ModelProfileKind, ProfileEfforts } from './modelReasoning'

const runCase = (name: string, fn: () => void): void => {
  fn()
  console.log(`PASS ${name}`)
}

// Seeded PRNG (mulberry32) so property failures are reproducible from the printed seed.
const prng = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

interface Item {
  id: string
  name: string
}
interface Lists {
  items: Item[]
  profiles: Item[]
  activeProfileId: string
  extra?: string
}

const json = (value: unknown) => JSON.stringify(value)
const lists = (): Lists => ({
  items: [
    { id: 'm1', name: 'm1-v0' },
    { id: 'm2', name: 'm2-v0' }
  ],
  profiles: [
    { id: 'p1', name: 'P1' },
    { id: 'p2', name: 'P2' }
  ],
  activeProfileId: 'p1',
  extra: 'kept'
})
const apply = (models: Lists, change: ModelSettingsChange<Item, Item>) => {
  const before = json(models)
  const next = applyModelSettingsChange(models, change)
  assert.equal(json(models), before, `${change.type}: the input is not modified`)
  return next
}

runCase('the package exports the one definition', () => {
  assert.equal(shared.applyModelSettingsChange, applyModelSettingsChange)
  assert.equal(shared.parseModelSettingsChange, parseModelSettingsChange)
})

runCase('each change changes only what it names', () => {
  const replaced = apply(lists(), { type: 'upsertModel', model: { id: 'm1', name: 'm1-v1' } })
  assert.equal(json(replaced.items), json([{ id: 'm1', name: 'm1-v1' }, { id: 'm2', name: 'm2-v0' }]), 'replaced in place')
  assert.equal(json({ ...replaced, items: undefined }), json({ ...lists(), items: undefined }), 'the rest is kept')

  const added = apply(lists(), { type: 'upsertModel', model: { id: 'm3', name: 'm3-v0' } })
  assert.deepEqual(added.items.map((item) => item.id), ['m1', 'm2', 'm3'], 'added at the end')

  const removed = apply(lists(), { type: 'removeModel', id: 'm1' })
  assert.deepEqual(removed.items.map((item) => item.id), ['m2'])
  assert.equal(json(removed.profiles), json(lists().profiles), 'profiles are not touched by a model delete')
  assert.equal(json(apply(lists(), { type: 'removeModel', id: 'none' })), json(lists()), 'removing an unknown model keeps all')

  const profile = apply(lists(), { type: 'upsertProfile', profile: { id: 'p2', name: 'P2-renamed' } })
  assert.deepEqual(profile.profiles.map((entry) => entry.name), ['P1', 'P2-renamed'])
  assert.equal(json(profile.items), json(lists().items))
  const newProfile = apply(lists(), { type: 'upsertProfile', profile: { id: 'p3', name: 'P3' } })
  assert.deepEqual(newProfile.profiles.map((entry) => entry.id), ['p1', 'p2', 'p3'])

  const active = apply(lists(), { type: 'setActiveProfile', id: 'p2' })
  assert.equal(active.activeProfileId, 'p2')
  assert.equal(json({ ...active, activeProfileId: 'p1' }), json(lists()))
  const unknown = apply(lists(), { type: 'setActiveProfile', id: 'deleted-meanwhile' })
  assert.equal(unknown.activeProfileId, 'p1', 'choosing a profile that does not exist changes nothing')
})

runCase('deleting the active profile makes the first one left active; deleting another keeps the active one', () => {
  const activeGone = apply(lists(), { type: 'removeProfile', id: 'p1' })
  assert.deepEqual(activeGone.profiles.map((entry) => entry.id), ['p2'])
  assert.equal(activeGone.activeProfileId, 'p2')
  const otherGone = apply({ ...lists(), activeProfileId: 'p2' }, { type: 'removeProfile', id: 'p1' })
  assert.equal(otherGone.activeProfileId, 'p2')
  const lastGone = apply({ ...lists(), profiles: [{ id: 'p1', name: 'P1' }] }, { type: 'removeProfile', id: 'p1' })
  assert.deepEqual(lastGone.profiles, [])
  assert.equal(lastGone.activeProfileId, '', 'none left: no active profile')
  assert.equal(json(apply(lists(), { type: 'removeProfile', id: 'none' })), json(lists()))
  assert.throws(() => applyModelSettingsChange(lists(), { type: 'bogus' } as never), /Unknown model settings change: bogus/)
})

runCase('a change from another process is taken only with a known type and a non-empty id', () => {
  const model = { id: 'm1', name: 'M', apiKey: 'k' }
  assert.deepEqual(parseModelSettingsChange({ type: 'upsertModel', model, extra: 1 }), { type: 'upsertModel', model })
  assert.deepEqual(parseModelSettingsChange({ type: 'upsertProfile', profile: { id: 'p' } }), {
    type: 'upsertProfile',
    profile: { id: 'p' }
  })
  for (const type of ['removeModel', 'removeProfile', 'setActiveProfile']) {
    assert.deepEqual(parseModelSettingsChange({ type, id: 'x', model }), { type, id: 'x' }, type)
    for (const id of ['', undefined, 7, null, {}]) {
      assert.equal(parseModelSettingsChange({ type, id }), undefined, `${type} ${json(id)}`)
    }
  }
  for (const value of [
    undefined,
    null,
    'upsertModel',
    7,
    [],
    [{ type: 'removeModel', id: 'x' }],
    {},
    { type: 'replaceAll', models: lists() },
    { type: 'upsertModel' },
    { type: 'upsertModel', model: null },
    { type: 'upsertModel', model: [] },
    { type: 'upsertModel', model: { id: '' } },
    { type: 'upsertModel', model: { id: 7 } },
    { type: 'upsertModel', profile: { id: 'p' } },
    { type: 'upsertProfile', model: { id: 'm' } },
    { type: 'upsertProfile', profile: 'p' }
  ]) {
    assert.equal(parseModelSettingsChange(value), undefined, json(value))
  }
  // arrays that carry the fields of a change or an entry (IPC structured clone keeps named properties of an array)
  for (const value of [
    Object.assign([], { type: 'removeModel', id: 'x' }),
    Object.assign([{ id: 'm' }], { type: 'upsertModel', model: { id: 'm' } }),
    { type: 'upsertModel', model: Object.assign([], { id: 'm' }) },
    { type: 'upsertProfile', profile: Object.assign(['p'], { id: 'p' }) }
  ]) {
    assert.equal(parseModelSettingsChange(value), undefined, `array ${json(value)} ${json(Object.keys(value))}`)
  }
})

interface EffortProfile extends Item {
  kind?: ModelProfileKind
  efforts?: ProfileEfforts
}
interface EffortLists {
  items: Item[]
  profiles: EffortProfile[]
  activeProfileId: string
}
const effortLists = (): EffortLists => ({
  items: [{ id: 'm1', name: 'm1' }],
  profiles: [
    { id: 'g', name: 'G', kind: 'global', efforts: { main: 'low' } },
    { id: 'c', name: 'C', kind: 'composable', efforts: { main: 'high' } },
    { id: 'n', name: 'N', kind: 'composable' }
  ],
  activeProfileId: 'g'
})
const applyEffort = (models: EffortLists, change: ModelSettingsChange<Item, EffortProfile>) => {
  const before = json(models)
  const next = applyModelSettingsChange(models, change)
  assert.equal(json(models), before, `${change.type}: the input is not modified`)
  return next
}

runCase('setProfileEffort stores one role level as chosen; unknown profile, role or level and a global non-main role throw', () => {
  const set = (profileId: string, role: string, effort: string) =>
    applyEffort(effortLists(), { type: 'setProfileEffort', profileId, role, effort } as ModelSettingsChange<Item, EffortProfile>)
  const composable = set('c', 'thinking', 'off')
  assert.deepEqual(composable.profiles[1].efforts, { main: 'high', thinking: 'off' })
  assert.equal(json({ ...composable, profiles: undefined }), json({ ...effortLists(), profiles: undefined }), 'the rest is kept')
  assert.equal(json([composable.profiles[0], composable.profiles[2]]), json([effortLists().profiles[0], effortLists().profiles[2]]))
  assert.deepEqual(set('c', 'main', 'max').profiles[1].efforts, { main: 'max' }, 'a stored level is replaced')
  assert.deepEqual(set('n', 'compaction', 'minimal').profiles[2].efforts, { compaction: 'minimal' }, 'the first effort of a profile')
  assert.deepEqual(set('g', 'main', 'xhigh').profiles[0].efforts, { main: 'xhigh' })
  assert.throws(() => set('missing', 'main', 'low'), /^Error: Unknown model profile: missing$/)
  assert.throws(() => set('c', 'judge', 'low'), /^Error: Unknown model role: judge$/)
  assert.throws(() => set('c', 'main', 'maximum'), /^Error: Unknown reasoning effort: maximum$/)
  for (const role of ['action', 'thinking', 'compaction']) {
    assert.throws(() => set('g', role, 'low'), /^Error: Profile g is global: it has one effort, for role main$/, role)
  }
})

runCase('saving a profile keeps its stored efforts: efforts change only through setProfileEffort', () => {
  const upsert = (profile: EffortProfile) => applyEffort(effortLists(), { type: 'upsertProfile', profile })
  // a copy taken before an effort was set elsewhere does not wipe it, nor does an edited copy change it
  const renamed = upsert({ id: 'c', name: 'C2', kind: 'composable' })
  assert.deepEqual(renamed.profiles[1], { id: 'c', name: 'C2', kind: 'composable', efforts: { main: 'high' } })
  assert.deepEqual(upsert({ id: 'c', name: 'C', kind: 'composable', efforts: { main: 'off', action: 'low' } }).profiles[1].efforts, { main: 'high' })
  // a kind change keeps them too (normalization keeps only main for a global profile)
  assert.deepEqual(upsert({ id: 'c', name: 'C', kind: 'global' }).profiles[1], { id: 'c', name: 'C', kind: 'global', efforts: { main: 'high' } })
  // a profile saved as global keeps only main, as settings normalization stores it: a window's copy shows no role
  // effort the backend dropped (changing back to composable starts the roles from their model defaults)
  const withRoles = applyEffort(effortLists(), { type: 'setProfileEffort', profileId: 'c', role: 'action', effort: 'off' })
  const toGlobal = applyEffort(withRoles, { type: 'upsertProfile', profile: { id: 'c', name: 'C', kind: 'global' } })
  assert.deepEqual(toGlobal.profiles[1].efforts, { main: 'high' })
  const backToComposable = applyEffort(toGlobal, { type: 'upsertProfile', profile: { id: 'c', name: 'C', kind: 'composable' } })
  assert.deepEqual(backToComposable.profiles[1].efforts, { main: 'high' })
  const onlyRoles = applyEffort(effortLists(), { type: 'setProfileEffort', profileId: 'n', role: 'thinking', effort: 'low' })
  assert.equal('efforts' in applyEffort(onlyRoles, { type: 'upsertProfile', profile: { id: 'n', name: 'N', kind: 'global' } }).profiles[2], false)
  // a composable profile keeps every role effort
  assert.deepEqual(applyEffort(withRoles, { type: 'upsertProfile', profile: { id: 'c', name: 'C', kind: 'composable' } }).profiles[1].efforts, { main: 'high', action: 'off' })
  // no stored efforts, or a new profile: none, whatever the copy carries
  assert.equal('efforts' in upsert({ id: 'n', name: 'N', kind: 'composable', efforts: { main: 'high' } }).profiles[2], false)
  const added = upsert({ id: 'p', name: 'P', kind: 'global', efforts: { main: 'high' } })
  assert.deepEqual(added.profiles[3], { id: 'p', name: 'P', kind: 'global' })
})

runCase('an effort change from another process is taken only with a profile id, a known role and a known level', () => {
  const change = { type: 'setProfileEffort', profileId: 'p', role: 'thinking', effort: 'high' }
  assert.deepEqual(parseModelSettingsChange({ ...change, id: 'x', extra: 1 }), change)
  assert.deepEqual(parseModelSettingsChange(JSON.parse(json(change))), change)
  for (const [field, values] of [
    ['profileId', ['', undefined, 7, null, {}]],
    ['role', ['judge', '', undefined, 'MAIN', 0]],
    ['effort', ['maximum', '', undefined, 'HIGH', 3, null]]
  ] as const) {
    for (const value of values) {
      const candidate: Record<string, unknown> = { ...change, [field]: value }
      if (value === undefined) delete candidate[field]
      assert.equal(parseModelSettingsChange(candidate), undefined, `${field} ${json(value)}`)
    }
  }
  assert.equal(parseModelSettingsChange(Object.assign([], change)), undefined, 'an array with the fields')
  assert.equal(parseModelSettingsChange({ type: 'setProfileEffort', id: 'p', role: 'main', effort: 'low' }), undefined, 'id is not profileId')
})

runCase('property: any sequence of changes equals the same edits on a plain reference (5000 sequences)', () => {
  const seed = 0x6d6f6463
  const random = prng(seed)
  const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)]
  for (let sequence = 0; sequence < 5000; sequence += 1) {
    let models: Lists = lists()
    // reference: ordered maps
    const items = new Map(models.items.map((item) => [item.id, item.name]))
    const profiles = new Map(models.profiles.map((profile) => [profile.id, profile.name]))
    let active = models.activeProfileId
    const length = 1 + Math.floor(random() * 12)
    for (let step = 0; step < length; step += 1) {
      const id = pick(['m1', 'm2', 'm3', 'p1', 'p2', 'p3'])
      const name = `${id}-s${step}`
      const kind = Math.floor(random() * 5)
      let change: ModelSettingsChange<Item, Item>
      if (kind === 0) {
        change = { type: 'upsertModel', model: { id, name } }
        items.set(id, name)
      } else if (kind === 1) {
        change = { type: 'removeModel', id }
        items.delete(id)
      } else if (kind === 2) {
        change = { type: 'upsertProfile', profile: { id, name } }
        profiles.set(id, name)
      } else if (kind === 3) {
        change = { type: 'removeProfile', id }
        profiles.delete(id)
        if (active === id) active = profiles.size > 0 ? Array.from(profiles.keys())[0] : ''
      } else {
        change = { type: 'setActiveProfile', id }
        if (profiles.has(id)) active = id
      }
      models = apply(models, change)
      const label = `seed=${seed} sequence=${sequence} step=${step} ${json(change)}`
      assert.equal(json(models.items), json(Array.from(items, ([key, value]) => ({ id: key, name: value }))), label)
      assert.equal(json(models.profiles), json(Array.from(profiles, ([key, value]) => ({ id: key, name: value }))), label)
      assert.equal(models.activeProfileId, active, label)
      assert.equal(models.extra, 'kept', label)
      // a change survives the trip to another process unchanged
      assert.deepEqual(parseModelSettingsChange(JSON.parse(json(change))), change, label)
    }
  }
})

console.log('All model settings change extreme tests passed.')
