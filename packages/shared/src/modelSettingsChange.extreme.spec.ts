import assert from 'node:assert/strict'
import * as shared from './index'
import {
  ModelSettingsChangeRefusedError,
  applyModelSettingsChange,
  parseModelSettingsChange,
  type ModelSettingsChange
} from './modelSettingsChange'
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
interface ProfileItem extends Item {
  globalModelId: string
}
interface Lists {
  items: Item[]
  profiles: ProfileItem[]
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
    { id: 'p1', name: 'P1', globalModelId: 'm1' },
    { id: 'p2', name: 'P2', globalModelId: 'm1' }
  ],
  activeProfileId: 'p1',
  extra: 'kept'
})
const profileItem = (id: string, name: string): ProfileItem => ({ id, name, globalModelId: 'm1' })
const apply = (models: Lists, change: ModelSettingsChange<Item, ProfileItem>) => {
  const before = json(models)
  const next = applyModelSettingsChange(models, change)
  assert.equal(json(models), before, `${change.type}: the input is not modified`)
  return next
}

runCase('the package exports the one definition', () => {
  assert.equal(shared.applyModelSettingsChange, applyModelSettingsChange)
  assert.equal(shared.parseModelSettingsChange, parseModelSettingsChange)
  assert.equal(shared.ModelSettingsChangeRefusedError, ModelSettingsChangeRefusedError)
})

runCase('a refusal is a ModelSettingsChangeRefusedError (a client gets it as its own mistake)', () => {
  assert.throws(
    () => applyModelSettingsChange(lists(), { type: 'setActiveProfile', id: 'missing' }),
    (error: unknown) => error instanceof ModelSettingsChangeRefusedError && error instanceof Error
  )
  assert.equal(new ModelSettingsChangeRefusedError('x').name, 'ModelSettingsChangeRefusedError')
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

  const profile = apply(lists(), { type: 'upsertProfile', profile: profileItem('p2', 'P2-renamed') })
  assert.deepEqual(profile.profiles.map((entry) => entry.name), ['P1', 'P2-renamed'])
  assert.equal(json(profile.items), json(lists().items))
  const newProfile = apply(lists(), { type: 'upsertProfile', profile: profileItem('p3', 'P3') })
  assert.deepEqual(newProfile.profiles.map((entry) => entry.id), ['p1', 'p2', 'p3'])

  const active = apply(lists(), { type: 'setActiveProfile', id: 'p2' })
  assert.equal(active.activeProfileId, 'p2')
  assert.equal(json({ ...active, activeProfileId: 'p1' }), json(lists()))
  assert.throws(
    () => apply(lists(), { type: 'setActiveProfile', id: 'deleted-meanwhile' }),
    /^ModelSettingsChangeRefusedError: Unknown model profile: deleted-meanwhile$/,
    'choosing a profile that does not exist (deleted meanwhile) is refused'
  )
})

runCase('deleting the active profile makes the first one left active; deleting another keeps the active one', () => {
  const activeGone = apply(lists(), { type: 'removeProfile', id: 'p1' })
  assert.deepEqual(activeGone.profiles.map((entry) => entry.id), ['p2'])
  assert.equal(activeGone.activeProfileId, 'p2')
  const otherGone = apply({ ...lists(), activeProfileId: 'p2' }, { type: 'removeProfile', id: 'p1' })
  assert.equal(otherGone.activeProfileId, 'p2')
  const lastGone = apply({ ...lists(), profiles: [profileItem('p1', 'P1')] }, { type: 'removeProfile', id: 'p1' })
  assert.deepEqual(lastGone.profiles, [])
  assert.equal(lastGone.activeProfileId, '', 'none left: no active profile')
  assert.equal(json(apply(lists(), { type: 'removeProfile', id: 'none' })), json(lists()))
  assert.throws(() => applyModelSettingsChange(lists(), { type: 'bogus' } as never), /Unknown model settings change: bogus/)
})

runCase('a change from another process is taken only with a known type, a non-empty id and a profile naming its main model', () => {
  const model = { id: 'm1', name: 'M', apiKey: 'k' }
  assert.deepEqual(parseModelSettingsChange({ type: 'upsertModel', model, extra: 1 }), { type: 'upsertModel', model })
  for (const globalModelId of ['m1', '']) {
    assert.deepEqual(parseModelSettingsChange({ type: 'upsertProfile', profile: { id: 'p', globalModelId } }), {
      type: 'upsertProfile',
      profile: { id: 'p', globalModelId }
    })
  }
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
    { type: 'upsertProfile', profile: 'p' },
    { type: 'upsertProfile', profile: { id: 'p' } },
    { type: 'upsertProfile', profile: { id: 'p', globalModelId: 7 } },
    { type: 'upsertProfile', profile: { id: 'p', globalModelId: null } }
  ]) {
    assert.equal(parseModelSettingsChange(value), undefined, json(value))
  }
  // arrays that carry the fields of a change or an entry (IPC structured clone keeps named properties of an array)
  for (const value of [
    Object.assign([], { type: 'removeModel', id: 'x' }),
    Object.assign([{ id: 'm' }], { type: 'upsertModel', model: { id: 'm' } }),
    { type: 'upsertModel', model: Object.assign([], { id: 'm' }) },
    { type: 'upsertProfile', profile: Object.assign(['p'], { id: 'p', globalModelId: 'm' }) }
  ]) {
    assert.equal(parseModelSettingsChange(value), undefined, `array ${json(value)} ${json(Object.keys(value))}`)
  }
})

interface EffortModel extends Item {
  apiKey?: string
  apiType?: string
  reasoning?: unknown
}
interface EffortProfile extends ProfileItem {
  kind?: ModelProfileKind
  efforts?: ProfileEfforts
  actionModelId?: string
  thinkingModelId?: string
  compactionModelId?: string
}
interface EffortLists {
  items: EffortModel[]
  profiles: EffortProfile[]
  activeProfileId: string
}
// every level, so any stored level is one the model offers
const LEVELS = {
  efforts: { off: 'none', minimal: 'minimal', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' },
  defaultEffort: 'low'
}
const effortLists = (): EffortLists => ({
  items: [
    { id: 'm1', name: 'm1', apiKey: 'k', apiType: 'openai-chat', reasoning: LEVELS },
    { id: 'plain', name: 'plain', apiKey: 'k', apiType: 'openai-chat' },
    { id: 'keyless', name: 'keyless', apiType: 'openai-chat', reasoning: LEVELS }
  ],
  profiles: [
    { id: 'g', name: 'G', kind: 'global', globalModelId: 'm1', efforts: { main: 'low' } },
    { id: 'c', name: 'C', kind: 'composable', globalModelId: 'm1', efforts: { main: 'high' } },
    { id: 'n', name: 'N', kind: 'composable', globalModelId: 'm1' },
    { id: 'mix', name: 'Mix', kind: 'composable', globalModelId: 'm1', thinkingModelId: 'plain', actionModelId: 'keyless' },
    { id: 'flat', name: 'Flat', kind: 'composable', globalModelId: 'plain', thinkingModelId: 'm1' },
    { id: 'orphan', name: 'Orphan', kind: 'global', globalModelId: 'deleted' }
  ],
  activeProfileId: 'g'
})
const applyEffort = (models: EffortLists, change: ModelSettingsChange<EffortModel, EffortProfile>) => {
  const before = json(models)
  const next = applyModelSettingsChange(models, change)
  assert.equal(json(models), before, `${change.type}: the input is not modified`)
  return next
}

runCase('setProfileEffort stores one role level as chosen; unknown profile, role or level and a global non-main role throw', () => {
  const set = (profileId: string, role: string, effort: string) =>
    applyEffort(effortLists(), { type: 'setProfileEffort', profileId, role, effort } as ModelSettingsChange<EffortModel, EffortProfile>)
  const composable = set('c', 'thinking', 'off')
  assert.deepEqual(composable.profiles[1].efforts, { main: 'high', thinking: 'off' })
  assert.equal(json({ ...composable, profiles: undefined }), json({ ...effortLists(), profiles: undefined }), 'the rest is kept')
  const others = (lists: EffortLists) => lists.profiles.filter((profile) => profile.id !== 'c')
  assert.equal(json(others(composable)), json(others(effortLists())))
  assert.deepEqual(set('c', 'main', 'max').profiles[1].efforts, { main: 'max' }, 'a stored level is replaced')
  assert.deepEqual(set('n', 'compaction', 'minimal').profiles[2].efforts, { compaction: 'minimal' }, 'the first effort of a profile')
  assert.deepEqual(set('g', 'main', 'xhigh').profiles[0].efforts, { main: 'xhigh' })
  assert.throws(() => set('missing', 'main', 'low'), /^ModelSettingsChangeRefusedError: Unknown model profile: missing$/)
  assert.throws(() => set('c', 'judge', 'low'), /^ModelSettingsChangeRefusedError: Unknown model role: judge$/)
  assert.throws(() => set('c', 'main', 'maximum'), /^ModelSettingsChangeRefusedError: Unknown reasoning effort: maximum$/)
  for (const role of ['action', 'thinking', 'compaction']) {
    assert.throws(() => set('g', role, 'low'), /^ModelSettingsChangeRefusedError: Profile g is global: it has one effort, for role main$/, role)
  }
})

runCase('setProfileEffort refuses a role whose model offers no effort levels, as the windows show no select for it', () => {
  const set = (models: EffortLists, profileId: string, role: string) =>
    applyEffort(models, { type: 'setProfileEffort', profileId, role, effort: 'low' } as ModelSettingsChange<EffortModel, EffortProfile>)
  const refused = (profileId: string, role: string) => new RegExp(`^ModelSettingsChangeRefusedError: Profile ${profileId}: the ${role} model has no effort levels$`)
  // the role's own model has no reasoning section
  assert.throws(() => set(effortLists(), 'mix', 'thinking'), refused('mix', 'thinking'))
  assert.throws(() => set(effortLists(), 'flat', 'main'), refused('flat', 'main'))
  // a role uses the model of the next role in its chain: compaction uses the thinking model here
  assert.throws(() => set(effortLists(), 'mix', 'compaction'), refused('mix', 'compaction'))
  // and the main model's levels when its own model has no API key (keyless) or it names none
  assert.deepEqual(set(effortLists(), 'mix', 'action').profiles[3].efforts, { action: 'low' })
  assert.deepEqual(set(effortLists(), 'c', 'compaction').profiles[1].efforts, { main: 'high', compaction: 'low' })
  // a role served by a model with levels, in a profile whose main model has none
  assert.deepEqual(set(effortLists(), 'flat', 'thinking').profiles[4].efforts, { thinking: 'low' })
  // the main model does not exist (deleted meanwhile)
  assert.throws(() => set(effortLists(), 'orphan', 'main'), refused('orphan', 'main'))
  // the rule reads the models as they are when the change applies: a model edited meanwhile decides
  const edited = applyEffort(effortLists(), { type: 'upsertModel', model: { id: 'm1', name: 'm1', apiKey: 'k', apiType: 'openai-chat' } })
  assert.throws(() => set(edited, 'c', 'main'), refused('c', 'main'), 'the main model lost its reasoning section')
  const removed = applyEffort(effortLists(), { type: 'removeModel', id: 'm1' })
  assert.throws(() => set(removed, 'n', 'main'), refused('n', 'main'), 'the main model was deleted')
})

runCase('saving a profile keeps its stored efforts: efforts change only through setProfileEffort', () => {
  const upsert = (profile: EffortProfile) => applyEffort(effortLists(), { type: 'upsertProfile', profile })
  // a copy taken before an effort was set elsewhere does not wipe it, nor does an edited copy change it
  const renamed = upsert({ id: 'c', name: 'C2', globalModelId: 'm1', kind: 'composable' })
  assert.deepEqual(renamed.profiles[1], { id: 'c', name: 'C2', globalModelId: 'm1', kind: 'composable', efforts: { main: 'high' } })
  assert.deepEqual(upsert({ id: 'c', name: 'C', globalModelId: 'm1', kind: 'composable', efforts: { main: 'off', action: 'low' } }).profiles[1].efforts, { main: 'high' })
  // a kind change keeps them too (normalization keeps only main for a global profile)
  assert.deepEqual(upsert({ id: 'c', name: 'C', globalModelId: 'm1', kind: 'global' }).profiles[1], { id: 'c', name: 'C', globalModelId: 'm1', kind: 'global', efforts: { main: 'high' } })
  // a profile saved as global keeps only main, as settings normalization stores it: a window's copy shows no role
  // effort the backend dropped (changing back to composable starts the roles from their model defaults)
  const withRoles = applyEffort(effortLists(), { type: 'setProfileEffort', profileId: 'c', role: 'action', effort: 'off' })
  const toGlobal = applyEffort(withRoles, { type: 'upsertProfile', profile: { id: 'c', name: 'C', globalModelId: 'm1', kind: 'global' } })
  assert.deepEqual(toGlobal.profiles[1].efforts, { main: 'high' })
  const backToComposable = applyEffort(toGlobal, { type: 'upsertProfile', profile: { id: 'c', name: 'C', globalModelId: 'm1', kind: 'composable' } })
  assert.deepEqual(backToComposable.profiles[1].efforts, { main: 'high' })
  const onlyRoles = applyEffort(effortLists(), { type: 'setProfileEffort', profileId: 'n', role: 'thinking', effort: 'low' })
  assert.equal('efforts' in applyEffort(onlyRoles, { type: 'upsertProfile', profile: { id: 'n', name: 'N', globalModelId: 'm1', kind: 'global' } }).profiles[2], false)
  // a composable profile keeps every role effort
  assert.deepEqual(applyEffort(withRoles, { type: 'upsertProfile', profile: { id: 'c', name: 'C', globalModelId: 'm1', kind: 'composable' } }).profiles[1].efforts, { main: 'high', action: 'off' })
  // no stored efforts, or a new profile: none, whatever the copy carries
  assert.equal('efforts' in upsert({ id: 'n', name: 'N', globalModelId: 'm1', kind: 'composable', efforts: { main: 'high' } }).profiles[2], false)
  const added = upsert({ id: 'p', name: 'P', globalModelId: 'm1', kind: 'global', efforts: { main: 'high' } })
  assert.deepEqual(added.profiles[6], { id: 'p', name: 'P', globalModelId: 'm1', kind: 'global' })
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
      let change: ModelSettingsChange<Item, ProfileItem>
      let refused = false
      if (kind === 0) {
        change = { type: 'upsertModel', model: { id, name } }
        items.set(id, name)
      } else if (kind === 1) {
        change = { type: 'removeModel', id }
        items.delete(id)
      } else if (kind === 2) {
        change = { type: 'upsertProfile', profile: profileItem(id, name) }
        profiles.set(id, name)
      } else if (kind === 3) {
        change = { type: 'removeProfile', id }
        profiles.delete(id)
        if (active === id) active = profiles.size > 0 ? Array.from(profiles.keys())[0] : ''
      } else {
        change = { type: 'setActiveProfile', id }
        if (profiles.has(id)) active = id
        else refused = true
      }
      const label = `seed=${seed} sequence=${sequence} step=${step} ${json(change)}`
      if (refused) assert.throws(() => apply(models, change), /Unknown model profile/, label)
      else models = apply(models, change)
      assert.equal(json(models.items), json(Array.from(items, ([key, value]) => ({ id: key, name: value }))), label)
      assert.equal(json(models.profiles), json(Array.from(profiles, ([key, value]) => profileItem(key, value))), label)
      assert.equal(models.activeProfileId, active, label)
      assert.equal(models.extra, 'kept', label)
      // a change survives the trip to another process unchanged
      assert.deepEqual(parseModelSettingsChange(JSON.parse(json(change))), change, label)
    }
  }
})

console.log('All model settings change extreme tests passed.')
