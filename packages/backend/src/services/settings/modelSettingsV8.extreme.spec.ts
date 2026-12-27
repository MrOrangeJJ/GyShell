import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  MODEL_PROFILE_KINDS,
  applyModelSettingsChange,
  modelImageInputSupport,
  normalizeModelCapabilityOverrides,
  normalizeModelRequestParameters,
  resolveModelEndpoint,
  validateModelReasoning
} from '@gyshell/shared'
import { NodeSettingsService } from '../../adapters/node/NodeSettingsService'
import { createBuiltinProviderRegistry } from '../model/adapters'
import { resolveProfileTargets } from '../model/registry'
import { BACKEND_SETTINGS_SCHEMA_VERSION, DEFAULT_BACKEND_SETTINGS, migrateBackendSettings } from './migrations'
import { PRE_V8_CAPABILITY_NAMES, PRE_V8_MODEL_FIELDS, PROFILE_ROLE_MODEL_FIELDS } from './modelSettingsV8'
import {
  backupSettingsFileBeforeUpgrade,
  buildSettingsBackupPath,
  moveUnreadableSettingsFile,
  storedSettingsSchemaVersion
} from './settingsFileSafety'

type Json = any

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

const json = (value: unknown) => JSON.stringify(value)
const clone = <T>(value: T): T => JSON.parse(json(value))
const ROLES = ['main', 'action', 'thinking', 'compaction'] as const

/** Runs `fn` with console output captured (settings code logs on odd input); returns the captured lines. */
function quietly<T>(fn: () => T): { result: T; lines: string[] } {
  const lines: string[] = []
  const saved = { log: console.log, warn: console.warn, error: console.error }
  const sink = (...args: unknown[]) => {
    lines.push(args.map((arg) => (arg instanceof Error ? `${arg.name}: ${arg.message}` : typeof arg === 'string' ? arg : json(arg))).join(' '))
  }
  console.log = sink
  console.warn = sink
  console.error = sink
  try {
    return { result: fn(), lines }
  } finally {
    Object.assign(console, saved)
  }
}

/** A temporary data directory with the headless env bootstrap switched off. */
function withDataDir(label: string, fn: (dir: string) => void): void {
  const keys = ['GYBACKEND_MODEL', 'GYBACKEND_API_KEY', 'GYBACKEND_BASE_URL'] as const
  const saved = keys.map((key) => process.env[key])
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `gyshell-settings-v8-${label}-`))
  try {
    keys.forEach((key) => delete process.env[key])
    fn(dir)
  } finally {
    keys.forEach((key, index) => {
      if (saved[index] === undefined) delete process.env[key]
      else process.env[key] = saved[index]
    })
    fs.chmodSync(dir, 0o755)
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

const backupsIn = (dir: string) => fs.readdirSync(dir).filter((name) => name.includes('.backup-')).sort()

// ---------------------------------------------------------------- 2.0.0 settings (the lab upgrade check, ported)

/** A probe result as 2.0.0 stored it on Save (a failed test stored imageInputs false). */
const probe = (imageInputs: boolean, ok = true) => ({
  imageInputs,
  textOutputs: true,
  testedAt: 1,
  ok,
  ...(ok ? {} : { error: 'Probe failed' })
})
const item200 = (id: string, extra: Json = {}) => ({
  id,
  name: id,
  model: `vendor/${id}`,
  apiKey: `sk-SECRET-${id}`,
  baseUrl: 'https://example.invalid/v1',
  maxTokens: 128000,
  structuredOutputMode: 'auto',
  supportsStructuredOutput: false,
  supportsObjectToolChoice: false,
  ...extra
})
const items200 = () => [
  item200('g', { supportsStructuredOutput: true, profile: probe(true) }),
  item200('g2', { profile: probe(false) }),
  item200('n'), // never probed (CLI or env bootstrap)
  item200('f', { profile: probe(false, false) }), // probe failed (offline when saved)
  item200('k0', { apiKey: '', profile: probe(true) }), // no key
  item200('kw', { apiKey: '   ', profile: probe(false) }), // a key of only spaces
  item200('x', { profile: probe(true) }),
  item200('xd', { model: 'vendor/g', profile: probe(true) }), // the same model string as g, another entry
  item200('r', { requestParameters: { reasoning_effort: 'high' }, profile: probe(true) })
]
type Kind = (typeof MODEL_PROFILE_KINDS)[number]
const profileCases: Array<{ profile: Json; kind: Kind; image: boolean | null }> = [
  { profile: { id: 'only-global', globalModelId: 'g' }, kind: 'global', image: true },
  { profile: { id: 'action-same', globalModelId: 'g', actionModelId: 'g' }, kind: 'global', image: true },
  { profile: { id: 'all-same', globalModelId: 'g', actionModelId: 'g', thinkingModelId: 'g', compactionModelId: 'g' }, kind: 'global', image: true },
  { profile: { id: 'empty-strings', globalModelId: 'g', actionModelId: '', thinkingModelId: '  ' }, kind: 'global', image: true },
  { profile: { id: 'dangling', globalModelId: 'g', actionModelId: 'model-deleted' }, kind: 'global', image: true },
  { profile: { id: 'same-and-dangling', globalModelId: 'g', actionModelId: 'g', thinkingModelId: 'gone' }, kind: 'global', image: true },
  { profile: { id: 'global-missing', globalModelId: 'gone' }, kind: 'global', image: null },
  { profile: { id: 'n-only', globalModelId: 'n' }, kind: 'global', image: true },
  { profile: { id: 'failed-probe', globalModelId: 'f' }, kind: 'global', image: false },
  { profile: { id: 'reasoning-param', globalModelId: 'r' }, kind: 'global', image: true },
  { profile: { id: 'action-other', globalModelId: 'g', actionModelId: 'x' }, kind: 'composable', image: true },
  { profile: { id: 'thinking-other', globalModelId: 'g', thinkingModelId: 'x' }, kind: 'composable', image: true },
  { profile: { id: 'compaction-dup', globalModelId: 'g', compactionModelId: 'xd' }, kind: 'composable', image: true },
  { profile: { id: 'keyless-role', globalModelId: 'g', actionModelId: 'k0' }, kind: 'composable', image: true },
  { profile: { id: 'whitespace-key-role', globalModelId: 'g', thinkingModelId: 'kw' }, kind: 'composable', image: true },
  { profile: { id: 'noimg-mixed', globalModelId: 'g2', actionModelId: 'n' }, kind: 'composable', image: false },
  { profile: { id: 'n-role-on-g', globalModelId: 'g', actionModelId: 'n' }, kind: 'composable', image: true },
  // ids are compared exactly, as target resolution finds models: a padded id names no model
  { profile: { id: 'padded-id', globalModelId: 'g', actionModelId: ' x' }, kind: 'global', image: true }
]
const store200 = () => ({
  schemaVersion: 6,
  commandPolicyMode: 'standard',
  models: {
    items: items200(),
    profiles: profileCases.map(({ profile }) => ({ name: profile.id, ...profile })),
    activeProfileId: 'only-global'
  }
})

const registry = createBuiltinProviderRegistry()
/** Which model and which backing role serve each role; the error code when the profile cannot be resolved. */
function servedBy(profile: Json, items: Json[]): Json {
  try {
    const targets = resolveProfileTargets(profile, items, registry) as Json
    return Object.fromEntries(ROLES.map((role) => [role, { model: targets[role].definition.id, backing: targets[role].backingRole }]))
  } catch (error: any) {
    return { error: error?.code ?? String(error) }
  }
}
/** Whether a profile is offered images: every role bound to its own model must take them (the read_file rule). */
function offersImages(profile: Json, items: Json[], support: (item: Json) => boolean | undefined): boolean | null {
  const served = servedBy(profile, items)
  if (served.error) return null
  return ROLES.filter((role) => served[role].backing === role)
    .map((role) => items.find((item) => item.id === served[role].model))
    .every((item) => support(item) !== false)
}
/**
 * The image rule before v8 (the shared modelImageInputSupport while it still read the stored probe result), verbatim:
 * a switch decides, else the probe result; a model that was never probed does not restrict its profile.
 */
function preV8ImageInputSupport(definition: Json): boolean | undefined {
  const override = normalizeModelCapabilityOverrides(definition.capabilities)?.imageInput
  if (override !== undefined) return override === 'allowed' || override === 'required'
  if (definition.profile === undefined) return undefined
  return definition.profile?.imageInputs === true
}
/** The profile and items as the dev tree read them before v8: role ids honoured (composable), items pinned by v7. */
const before = (profile: Json) => ({ ...profile, kind: 'composable' })
const beforeItems = () => items200().map((item) => ({ ...item, apiType: 'openai-chat' }))

runCase('2.0.0 profiles: the kind rule, global ones without role ids, no old field left', () => {
  const migrated = migrateBackendSettings(store200())
  assert.equal(migrated.schemaVersion, BACKEND_SETTINGS_SCHEMA_VERSION)
  for (const { profile, kind } of profileCases) {
    const after = migrated.models.profiles.find((entry) => entry.id === profile.id) as Json
    assert.equal(after.kind, kind, profile.id)
    if (kind === 'global') {
      for (const field of PROFILE_ROLE_MODEL_FIELDS) assert.equal(field in after, false, `${profile.id}.${field}`)
    } else {
      for (const field of PROFILE_ROLE_MODEL_FIELDS) assert.equal(after[field], profile[field], `${profile.id}.${field} is kept`)
    }
    assert.equal(after.globalModelId, profile.globalModelId)
    assert.equal('efforts' in after, false, 'no efforts are stored: the model defaults apply')
  }
  assert.deepEqual(
    migrated.models.profiles.map((entry) => entry.id),
    profileCases.map(({ profile }) => profile.id),
    'every profile and its id are kept, in order'
  )
  assert.equal(migrated.models.activeProfileId, 'only-global')
  for (const entry of migrated.models.items as Json[]) {
    for (const field of PRE_V8_MODEL_FIELDS) assert.equal(field in entry, false, `${entry.id}.${field}`)
  }
})

runCase('2.0.0 profiles: every role is served by the same model; only the documented backing roles change', () => {
  const migrated = migrateBackendSettings(store200())
  const backingChanges: string[] = []
  for (const { profile } of profileCases) {
    const after = migrated.models.profiles.find((entry) => entry.id === profile.id)
    const s0 = servedBy(before(profile), beforeItems())
    const s1 = servedBy(after, migrated.models.items)
    if (s0.error || s1.error) {
      assert.equal(s1.error, s0.error, `${profile.id}: the same failure`)
      continue
    }
    for (const role of ROLES) {
      assert.equal(s1[role].model, s0[role].model, `${profile.id}/${role} served by the same model`)
      if (s1[role].backing !== s0[role].backing) backingChanges.push(`${profile.id}/${role}`)
    }
  }
  assert.equal(servedBy(before({ id: 'x', globalModelId: 'gone' }), beforeItems()).error, 'missing_definition', 'the failure case is real')
  // a role that named the main model now runs as the main role: plan 5.2 row 2
  assert.deepEqual(backingChanges, [
    'action-same/action',
    'all-same/action',
    'all-same/thinking',
    'all-same/compaction',
    'same-and-dangling/action'
  ])
})

runCase('2.0.0 profiles: images are offered exactly as before (dev rule before, v8 switch after)', () => {
  const migrated = migrateBackendSettings(store200())
  const switchOf = (entry: Json) => entry.capabilities.imageInput === 'allowed'
  for (const { profile, image } of profileCases) {
    const after = migrated.models.profiles.find((entry) => entry.id === profile.id)
    const was = offersImages(before(profile), beforeItems(), preV8ImageInputSupport)
    assert.equal(was, image, `${profile.id}: the expected value is today's`)
    assert.equal(offersImages(after, migrated.models.items, switchOf), image, `${profile.id}: v8 switch`)
    assert.equal(offersImages(after, migrated.models.items, modelImageInputSupport), image, `${profile.id}: shared rule`)
  }
  const switches = Object.fromEntries((migrated.models.items as Json[]).map((entry) => [entry.id, entry.capabilities.imageInput]))
  assert.deepEqual(switches, {
    g: 'allowed',
    g2: 'forbidden',
    n: 'allowed',
    f: 'forbidden',
    k0: 'allowed',
    kw: 'forbidden',
    x: 'allowed',
    xd: 'allowed',
    r: 'allowed'
  })
})

runCase('negative controls: a naive kind rule and "never tested = no images" are caught by the checks above', () => {
  // naive: composable whenever a role is set
  const naive = (profile: Json): Kind =>
    PROFILE_ROLE_MODEL_FIELDS.some((field) => typeof profile[field] === 'string' && profile[field].trim() !== '') ? 'composable' : 'global'
  const naiveMisses = profileCases.filter(({ profile, kind }) => naive(profile) !== kind).map(({ profile }) => profile.id)
  assert.deepEqual(naiveMisses, ['action-same', 'all-same', 'dangling', 'same-and-dangling', 'padded-id'])
  // wrong image mapping: a model that was never tested gets images off
  const migrated = migrateBackendSettings(store200())
  const neverTested = new Set(items200().filter((entry: Json) => entry.profile === undefined).map((entry) => entry.id))
  const wrong = (entry: Json) => !neverTested.has(entry.id) && entry.capabilities.imageInput === 'allowed'
  const imageMisses = profileCases
    .filter(({ profile, image }) => {
      const after = migrated.models.profiles.find((entry) => entry.id === profile.id)
      return offersImages(after, migrated.models.items, wrong) !== image
    })
    .map(({ profile }) => profile.id)
  assert.deepEqual(imageMisses, ['n-only', 'n-role-on-g'])
})

// ---------------------------------------------------------------- reasoning moved out of request parameters

const URLS = {
  none: 'https://api.openai.com/v1',
  openrouter: 'https://openrouter.ai/api/v1',
  deepseek: 'https://api.deepseek.com',
  kimi: 'https://api.moonshot.ai/v1',
  glm: 'https://open.bigmodel.cn/api/paas/v4',
  anthropic: 'https://api.anthropic.com'
} as const

interface ReasoningRow {
  readonly name: string
  /** stored schema version: 6 for a 2.0.0 file (Chat only), 7 for a development file */
  readonly version: 6 | 7
  readonly item: Json
  /** where the model resolves to, checked so that a fixture cannot silently test another dialect */
  readonly resolves: string
  /** the reasoning section the step makes; absent = the parameters stay raw */
  readonly reasoning?: Json
  /** the request parameters left after the move (converted rows only) */
  readonly rest?: Json
}
const chat = (dialect: keyof typeof URLS, requestParameters: Json) => ({ baseUrl: URLS[dialect], requestParameters })
const responses = (requestParameters: Json, capabilities?: Json) => ({
  apiType: 'openai-responses',
  baseUrl: URLS.none,
  requestParameters,
  ...(capabilities ? { capabilities } : {})
})
const anthropic = (requestParameters: Json) => ({ apiType: 'anthropic-messages', baseUrl: URLS.anthropic, requestParameters })
const section = (level: string, value: unknown) => ({ efforts: { [level]: value }, defaultEffort: level })

const reasoningRows: ReasoningRow[] = [
  // Chat, dialect none
  { name: 'chat effort', version: 6, resolves: 'openai-chat/none', item: chat('none', { reasoning_effort: 'high', top_p: 0.9 }), reasoning: section('high', 'high'), rest: { top_p: 0.9 } },
  { name: 'chat none = off', version: 6, resolves: 'openai-chat/none', item: chat('none', { reasoning_effort: 'none' }), reasoning: section('off', 'none'), rest: undefined },
  { name: 'chat custom value', version: 6, resolves: 'openai-chat/none', item: chat('none', { reasoning_effort: 'ultra' }), reasoning: section('high', 'ultra'), rest: undefined },
  { name: 'chat minimal', version: 6, resolves: 'openai-chat/none', item: chat('none', { reasoning_effort: 'minimal' }), reasoning: section('minimal', 'minimal'), rest: undefined },
  { name: 'chat number effort', version: 6, resolves: 'openai-chat/none', item: chat('none', { reasoning_effort: 5 }) },
  { name: 'chat blank effort', version: 6, resolves: 'openai-chat/none', item: chat('none', { reasoning_effort: '  ' }) },
  { name: 'chat OpenRouter field on dialect none', version: 6, resolves: 'openai-chat/none', item: chat('none', { reasoning: { effort: 'high' } }) },
  // Chat, OpenRouter
  { name: 'openrouter effort', version: 6, resolves: 'openai-chat/openrouter', item: chat('openrouter', { reasoning: { effort: 'low', exclude: true } }), reasoning: section('low', 'low'), rest: { reasoning: { exclude: true } } },
  { name: 'openrouter none = off', version: 6, resolves: 'openai-chat/openrouter', item: chat('openrouter', { reasoning: { effort: 'none' } }), reasoning: section('off', 'none'), rest: undefined },
  { name: 'openrouter top-level effort', version: 6, resolves: 'openai-chat/openrouter', item: chat('openrouter', { reasoning_effort: 'high' }) },
  { name: 'openrouter budget only', version: 6, resolves: 'openai-chat/openrouter', item: chat('openrouter', { reasoning: { max_tokens: 2000 } }) },
  // Chat, DeepSeek
  { name: 'deepseek disabled', version: 6, resolves: 'openai-chat/deepseek', item: chat('deepseek', { thinking: { type: 'disabled' } }), reasoning: section('off', null), rest: undefined },
  { name: 'deepseek disabled with effort', version: 6, resolves: 'openai-chat/deepseek', item: chat('deepseek', { thinking: { type: 'disabled' }, reasoning_effort: 'high' }) },
  { name: 'deepseek enabled with effort', version: 6, resolves: 'openai-chat/deepseek', item: chat('deepseek', { thinking: { type: 'enabled' }, reasoning_effort: 'max', top_p: 1 }), reasoning: section('max', 'max'), rest: { top_p: 1 } },
  { name: 'deepseek enabled with none', version: 6, resolves: 'openai-chat/deepseek', item: chat('deepseek', { thinking: { type: 'enabled' }, reasoning_effort: 'none' }) },
  { name: 'deepseek effort alone', version: 6, resolves: 'openai-chat/deepseek', item: chat('deepseek', { reasoning_effort: 'high' }) },
  { name: 'deepseek enabled alone', version: 6, resolves: 'openai-chat/deepseek', item: chat('deepseek', { thinking: { type: 'enabled' } }) },
  { name: 'deepseek thinking with other members', version: 6, resolves: 'openai-chat/deepseek', item: chat('deepseek', { thinking: { type: 'enabled', x: 1 }, reasoning_effort: 'high' }) },
  // Chat, Kimi and GLM: on/off only
  { name: 'kimi enabled', version: 6, resolves: 'openai-chat/kimi', item: chat('kimi', { thinking: { type: 'enabled' } }), reasoning: section('high', 'high'), rest: undefined },
  { name: 'kimi disabled', version: 6, resolves: 'openai-chat/kimi', item: chat('kimi', { thinking: { type: 'disabled' } }), reasoning: section('off', null), rest: undefined },
  { name: 'kimi thinking with other members', version: 6, resolves: 'openai-chat/kimi', item: chat('kimi', { thinking: { type: 'enabled', keep: 'all' } }) },
  { name: 'glm enabled', version: 6, resolves: 'openai-chat/glm', item: chat('glm', { thinking: { type: 'enabled' }, top_p: 0.5 }), reasoning: section('high', 'high'), rest: { top_p: 0.5 } },
  { name: 'glm auto', version: 6, resolves: 'openai-chat/glm', item: chat('glm', { thinking: { type: 'auto' } }) },
  { name: 'glm thinking with other members', version: 6, resolves: 'openai-chat/glm', item: chat('glm', { thinking: { type: 'enabled', clear_thinking: false } }) },
  // Responses (development files only)
  // the effort converts; a raw summary stays raw and is sent as before (instead of GyShell's)
  { name: 'responses effort and auto summary', version: 7, resolves: 'openai-responses/none', item: responses({ reasoning: { effort: 'medium', summary: 'auto' } }), reasoning: section('medium', 'medium'), rest: { reasoning: { summary: 'auto' } } },
  { name: 'responses effort', version: 7, resolves: 'openai-responses/none', item: responses({ reasoning: { effort: 'high' } }), reasoning: section('high', 'high'), rest: undefined },
  { name: 'responses other summary', version: 7, resolves: 'openai-responses/none', item: responses({ reasoning: { effort: 'low', summary: 'detailed' } }), reasoning: section('low', 'low'), rest: { reasoning: { summary: 'detailed' } } },
  { name: 'responses null summary at off', version: 7, resolves: 'openai-responses/none', item: responses({ reasoning: { effort: 'none', summary: null } }), reasoning: section('off', 'none'), rest: { reasoning: { summary: null } } },
  { name: 'responses summary alone', version: 7, resolves: 'openai-responses/none', item: responses({ reasoning: { summary: 'auto' } }) },
  // a stored summary switch of a development file no longer decides anything: summaries have no switch
  { name: 'responses summary with the old switch off', version: 7, resolves: 'openai-responses/none', item: responses({ reasoning: { effort: 'low', summary: 'auto' } }, { reasoningSummary: 'forbidden' }), reasoning: section('low', 'low'), rest: { reasoning: { summary: 'auto' } } },
  { name: 'responses summary with the old switch on', version: 7, resolves: 'openai-responses/none', item: responses({ reasoning: { effort: 'low', summary: 'auto' } }, { reasoningSummary: 'allowed' }), reasoning: section('low', 'low'), rest: { reasoning: { summary: 'auto' } } },
  { name: 'responses other members', version: 7, resolves: 'openai-responses/none', item: responses({ reasoning: { effort: 'xhigh', context: 'x' } }), reasoning: section('xhigh', 'xhigh'), rest: { reasoning: { context: 'x' } } },
  // the deprecated summary alias stays raw: converted, the model would send GyShell's summary beside it
  { name: 'responses generate_summary', version: 7, resolves: 'openai-responses/none', item: responses({ reasoning: { effort: 'high', generate_summary: 'auto' } }) },
  // Anthropic (development files only)
  { name: 'anthropic adaptive effort', version: 7, resolves: 'anthropic-messages/none', item: anthropic({ output_config: { effort: 'high' }, thinking: { type: 'adaptive', display: 'summarized' } }), reasoning: section('high', 'high'), rest: undefined },
  { name: 'anthropic effort alone', version: 7, resolves: 'anthropic-messages/none', item: anthropic({ output_config: { effort: 'high' } }) },
  { name: 'anthropic adaptive without display', version: 7, resolves: 'anthropic-messages/none', item: anthropic({ output_config: { effort: 'high' }, thinking: { type: 'adaptive' } }) },
  { name: 'anthropic effort with other output members', version: 7, resolves: 'anthropic-messages/none', item: anthropic({ output_config: { effort: 'max', task_budget: 1 }, thinking: { type: 'adaptive', display: 'summarized' } }), reasoning: section('max', 'max'), rest: { output_config: { task_budget: 1 } } },
  { name: 'anthropic none effort', version: 7, resolves: 'anthropic-messages/none', item: anthropic({ output_config: { effort: 'none' }, thinking: { type: 'adaptive', display: 'summarized' } }) },
  { name: 'anthropic budget', version: 7, resolves: 'anthropic-messages/none', item: anthropic({ thinking: { type: 'enabled', budget_tokens: 2048, display: 'summarized' } }), reasoning: section('high', 2048), rest: undefined },
  { name: 'anthropic budget without display', version: 7, resolves: 'anthropic-messages/none', item: anthropic({ thinking: { type: 'enabled', budget_tokens: 2048 } }) },
  { name: 'anthropic zero budget', version: 7, resolves: 'anthropic-messages/none', item: anthropic({ thinking: { type: 'enabled', budget_tokens: 0, display: 'summarized' } }) },
  { name: 'anthropic disabled', version: 7, resolves: 'anthropic-messages/none', item: anthropic({ thinking: { type: 'disabled' } }), reasoning: section('off', null), rest: undefined },
  { name: 'anthropic disabled with display', version: 7, resolves: 'anthropic-messages/none', item: anthropic({ thinking: { type: 'disabled', display: 'summarized' } }) }
]

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const mergeFields = (base: Json, fields: Json): Json => {
  const out: Json = { ...base }
  for (const [key, value] of Object.entries(fields)) out[key] = isRecord(value) && isRecord(out[key]) ? mergeFields(out[key], value) : value
  return out
}

/**
 * Independent model of plan 3.3 ("What is sent") for a chat turn at the model's default effort, merged over the
 * request parameters (GyShell's values win, plan 3.4). Number budgets assume budget <= max_tokens - 1024. A Responses
 * chat turn at a level asks for a summary (no switch), unless the request parameters set one: that one is sent.
 */
function sentOnChatTurn(entry: Json): Json {
  const reasoning = entry.reasoning
  const rest = entry.requestParameters ?? {}
  if (!reasoning) return rest
  const level = reasoning.defaultEffort
  const value = reasoning.efforts[level]
  const off = level === 'off'
  const endpoint = resolveModelEndpoint(entry)
  let fields: Json
  if (endpoint.apiType === 'openai-chat') {
    switch (endpoint.dialect) {
      case 'none': fields = off && value === null ? {} : { reasoning_effort: value }; break
      case 'deepseek': fields = off ? { thinking: { type: 'disabled' } } : { thinking: { type: 'enabled' }, reasoning_effort: value }; break
      case 'kimi':
      case 'glm': fields = { thinking: { type: off ? 'disabled' : 'enabled' } }; break
      case 'openrouter': fields = off && value === null ? {} : { reasoning: { effort: value } }; break
      default: throw new Error(`no row for dialect ${endpoint.dialect}`)
    }
  } else if (endpoint.apiType === 'openai-responses') {
    const configured = isRecord(rest.reasoning) && 'summary' in rest.reasoning
    const summary = off || configured ? {} : { summary: 'auto' }
    fields = off && value === null ? {} : { reasoning: { effort: value, ...summary } }
  } else {
    fields = off
      ? { thinking: { type: 'disabled' } }
      : typeof value === 'number'
        ? { thinking: { type: 'enabled', budget_tokens: value, display: 'summarized' } }
        : { thinking: { type: 'adaptive', display: 'summarized' }, output_config: { effort: value } }
  }
  return mergeFields(rest, fields)
}

/**
 * What a chat turn of the upgraded model must send: the raw parameters it sent before, and for a Responses model
 * converted at a level that sent no summary, the summary every Responses reasoning model asks for now. A raw summary
 * (or its deprecated alias `generate_summary`) is never dropped, joined or replaced: a conversion that does so is wrong.
 */
function sentAfterUpgrade(stored: Json, upgraded: Json): Json {
  const level = upgraded.reasoning?.defaultEffort
  const askedBefore = isRecord(stored.reasoning) && ('summary' in stored.reasoning || 'generate_summary' in stored.reasoning)
  if (resolveModelEndpoint(upgraded).apiType !== 'openai-responses' || level === undefined || level === 'off' || askedBefore) {
    return stored
  }
  return mergeFields(stored, { reasoning: { summary: 'auto' } })
}

const rowStore = (rows: readonly ReasoningRow[], version: number) => ({
  schemaVersion: version,
  models: {
    items: rows.map((row, index) => ({ id: `m${index}`, name: row.name, model: 'm', apiKey: 'sk-x', maxTokens: 1000, ...row.item })),
    profiles: [],
    activeProfileId: ''
  }
})

runCase('reasoning rows: each form converts only when the same fields and values are sent (plus the Responses summary); the rest stays raw', () => {
  let converted = 0
  for (const row of reasoningRows) {
    const [after] = migrateBackendSettings(rowStore([row], row.version)).models.items as Json[]
    const endpoint = resolveModelEndpoint(after)
    assert.equal(`${endpoint.apiType}/${endpoint.dialect}`, row.resolves, `${row.name}: fixture endpoint`)
    const stored = normalizeModelRequestParameters(row.item.requestParameters)
    if (row.reasoning) {
      converted += 1
      assert.deepEqual(after.reasoning, row.reasoning, `${row.name}: section`)
      assert.deepEqual(after.requestParameters, row.rest, `${row.name}: what is left`)
      assert.equal(validateModelReasoning(after.reasoning, endpoint.apiType).valid, true, `${row.name}: a valid section`)
    } else {
      assert.equal(after.reasoning, undefined, `${row.name}: no section`)
      assert.deepEqual(after.requestParameters, stored, `${row.name}: parameters untouched`)
    }
    // the request a chat turn makes is the request it made before (independent model of plan 3.3), plus the summary a
    // Responses model at a level now asks for (sentAfterUpgrade)
    assert.deepEqual(sentOnChatTurn(after), sentAfterUpgrade(stored, after), `${row.name}: same fields and values`)
  }
  assert.equal(converted, 22)
  // no summary switch is stored, whatever the development file held
  const items = migrateBackendSettings(rowStore(reasoningRows.filter((row) => row.name.startsWith('responses')), 7)).models.items as Json[]
  assert.equal(items.length, 9)
  for (const entry of items) assert.equal('reasoningSummary' in entry.capabilities, false, entry.name)
})

runCase('negative control: the request model catches a conversion that changes what is sent', () => {
  // what a looser rule would make of four raw rows: every key moved into a section
  const wrong: Array<[string, Json]> = [
    ['deepseek effort alone', { baseUrl: URLS.deepseek, reasoning: section('high', 'high') }],
    ['kimi thinking with other members', { baseUrl: URLS.kimi, reasoning: section('high', 'high') }],
    ['anthropic adaptive without display', { apiType: 'anthropic-messages', baseUrl: URLS.anthropic, reasoning: section('high', 'high') }],
    ['responses generate_summary', { apiType: 'openai-responses', baseUrl: URLS.none, reasoning: section('high', 'high') }]
  ]
  for (const [name, converted] of wrong) {
    const row = reasoningRows.find((entry) => entry.name === name)
    assert.ok(row && !row.reasoning, name)
    const stored = normalizeModelRequestParameters(row.item.requestParameters)
    assert.notDeepEqual(sentOnChatTurn(converted), sentAfterUpgrade(stored, converted), `${name} is caught`)
  }
  // and of converted Responses rows whose raw summary it dropped: GyShell's 'auto' would be sent instead (or none at off)
  for (const name of ['responses other summary', 'responses null summary at off']) {
    const row = reasoningRows.find((entry) => entry.name === name)
    assert.ok(row?.reasoning, name)
    const stored = normalizeModelRequestParameters(row.item.requestParameters)
    const dropped = { apiType: 'openai-responses', baseUrl: URLS.none, reasoning: row.reasoning }
    assert.notDeepEqual(sentOnChatTurn(dropped), sentAfterUpgrade(stored, dropped), `${name}: a dropped summary is caught`)
  }
})

runCase('reasoning: only the upgrade step moves raw keys; a usable section is kept; an invalid one is replaced', () => {
  const raw = { id: 'm', name: 'm', model: 'm', baseUrl: URLS.none, maxTokens: 1000, requestParameters: { reasoning_effort: 'low' } }
  // a v8 file: raw keys stay free without a section
  const current = migrateBackendSettings({ schemaVersion: 8, models: { items: [raw], profiles: [], activeProfileId: '' } }).models.items[0]
  assert.equal(current.reasoning, undefined)
  assert.deepEqual(current.requestParameters, { reasoning_effort: 'low' })
  // a v8 file stored again by 2.0.0 (schema 6) keeps its section and its parameters
  const kept = migrateBackendSettings({
    schemaVersion: 6,
    models: { items: [{ ...raw, reasoning: section('max', 'max') }], profiles: [], activeProfileId: '' }
  }).models.items[0]
  assert.deepEqual(kept.reasoning, section('max', 'max'))
  assert.deepEqual(kept.requestParameters, { reasoning_effort: 'low' })
  // an unusable section is no section: the raw form converts
  const replaced = migrateBackendSettings({
    schemaVersion: 6,
    models: { items: [{ ...raw, reasoning: { efforts: {}, defaultEffort: 'high' } }], profiles: [], activeProfileId: '' }
  }).models.items[0]
  assert.deepEqual(replaced.reasoning, section('low', 'low'))
  assert.equal(replaced.requestParameters, undefined)
  // a section that is repairable is repaired, not replaced
  const repaired = migrateBackendSettings({
    schemaVersion: 8,
    models: { items: [{ ...raw, reasoning: { efforts: { low: 'low', high: '' }, defaultEffort: 'high' } }], profiles: [], activeProfileId: '' }
  }).models.items[0]
  assert.deepEqual(repaired.reasoning, section('low', 'low'))
})

// ---------------------------------------------------------------- development v7 fields and stored kinds

runCase('development v7 fields: capability names dropped (from v8 files too, sampling included), probe evidence becomes switches, explicit switches win', () => {
  const store = {
    schemaVersion: 7,
    models: {
      items: [
        {
          id: 'dev',
          name: 'dev',
          model: 'gpt',
          apiType: 'openai-responses',
          baseUrl: URLS.none,
          maxTokens: 1000,
          capabilities: { thinking: 'required', structuredJsonSchema: 'allowed', forcedToolChoice: 'forbidden', sampling: 'forbidden', imageInput: 'required' },
          profile: { imageInputs: false, encryptedReasoning: true, reasoningSummaries: false, reasoningOutputs: true, testedAt: 1, ok: true }
        },
        {
          id: 'explicit',
          name: 'explicit',
          model: 'gpt',
          apiType: 'openai-responses',
          baseUrl: URLS.none,
          maxTokens: 1000,
          capabilities: { nativeReasoningReplay: 'forbidden', reasoningSummary: 'allowed' },
          profile: { imageInputs: true, encryptedReasoning: true, reasoningSummaries: false }
        }
      ],
      profiles: [],
      activeProfileId: ''
    }
  }
  const [dev, explicit] = migrateBackendSettings(store).models.items as Json[]
  // GyShell sends no temperature of its own and summaries have no switch: a stored sampling or summary switch goes
  // with the other removed names, and the probe's summary result makes no switch
  assert.ok(PRE_V8_CAPABILITY_NAMES.includes('sampling'))
  assert.ok(PRE_V8_CAPABILITY_NAMES.includes('reasoningSummary'))
  assert.deepEqual(dev.capabilities, { imageInput: 'allowed', nativeReasoningReplay: 'allowed' })
  for (const name of PRE_V8_CAPABILITY_NAMES) assert.equal(name in dev.capabilities, false, name)
  assert.deepEqual(explicit.capabilities, { imageInput: 'allowed', nativeReasoningReplay: 'forbidden' })
  for (const entry of [dev, explicit]) for (const field of PRE_V8_MODEL_FIELDS) assert.equal(field in entry, false, field)
  // settings normalization drops them from a v8 file too (every read and write), the sampling switch included
  const [devV8, explicitV8] = migrateBackendSettings({ ...store, schemaVersion: 8 }).models.items as Json[]
  assert.deepEqual(devV8.capabilities, dev.capabilities)
  assert.deepEqual(explicitV8.capabilities, explicit.capabilities)
  const [samplingV8] = migrateBackendSettings({
    schemaVersion: 8,
    models: { items: [{ id: 's', name: 's', model: 'm', maxTokens: 1000, capabilities: { sampling: 'forbidden', midHistorySystem: 'forbidden' } }], profiles: [], activeProfileId: '' }
  }).models.items as Json[]
  assert.deepEqual(samplingV8.capabilities, { imageInput: 'allowed', midHistorySystem: 'forbidden' })
  const [summaryV8] = migrateBackendSettings({
    schemaVersion: 8,
    models: { items: [{ id: 'r', name: 'r', model: 'm', apiType: 'openai-responses', maxTokens: 1000, capabilities: { reasoningSummary: 'allowed', imageInput: 'forbidden' } }], profiles: [], activeProfileId: '' }
  }).models.items as Json[]
  assert.deepEqual(summaryV8.capabilities, { imageInput: 'forbidden' })
})

runCase('images: explicit switch first, else the stored probe result, else allowed', () => {
  const cases: Array<[Json, string]> = [
    [{ capabilities: { imageInput: 'allowed' }, profile: probe(false) }, 'allowed'],
    [{ capabilities: { imageInput: 'required' } }, 'allowed'],
    [{ capabilities: { imageInput: 'forbidden' }, profile: probe(true) }, 'forbidden'],
    [{ capabilities: { imageInput: 'unknown' } }, 'forbidden'],
    [{ capabilities: { imageInput: 'maybe' }, profile: probe(true) }, 'allowed'], // an invalid switch is no switch
    [{ profile: probe(true) }, 'allowed'],
    [{ profile: probe(false) }, 'forbidden'],
    [{ profile: probe(false, false) }, 'forbidden'],
    [{ profile: null }, 'forbidden'],
    [{ profile: {} }, 'forbidden'],
    [{ profile: { imageInputs: 'true' } }, 'forbidden'],
    [{}, 'allowed']
  ]
  for (const version of [6, 7, 8]) {
    const items = cases.map(([extra], index) => ({ id: `i${index}`, name: 'i', model: 'm', maxTokens: 1000, ...extra }))
    const migrated = migrateBackendSettings({ schemaVersion: version, models: { items, profiles: [], activeProfileId: '' } })
    migrated.models.items.forEach((entry: Json, index) => {
      assert.equal(entry.capabilities.imageInput, cases[index][1], `v${version} ${json(cases[index][0])}`)
      // the shared image rule (read_file) reads the switch the same way
      assert.equal(modelImageInputSupport(entry), cases[index][1] === 'allowed')
      assert.equal('profile' in entry, false)
    })
  }
})

runCase('stored kinds: composable kept, global with another model becomes composable, efforts per kind', () => {
  const items = [{ id: 'a', name: 'a', model: 'a', maxTokens: 1 }, { id: 'b', name: 'b', model: 'b', maxTokens: 1 }]
  const profiles = [
    { id: 'c-empty', name: '', kind: 'composable', globalModelId: 'a', efforts: { thinking: 'low', main: 'high', bogus: 'max' } },
    { id: 'g-other', name: '', kind: 'global', globalModelId: 'a', actionModelId: 'b', efforts: { action: 'low', main: 'high' } },
    { id: 'g-same', name: '', kind: 'global', globalModelId: 'a', thinkingModelId: 'a', efforts: { thinking: 'low' } },
    { id: 'invalid-kind', name: '', kind: 'mixed', globalModelId: 'a', compactionModelId: 'b' },
    { id: 'number-kind', name: '', kind: 1, globalModelId: 'a' },
    { id: 'g-bad-efforts', name: '', kind: 'global', globalModelId: 'a', efforts: { main: 'HIGH' } }
  ]
  for (const version of [6, 8]) {
    const migrated = migrateBackendSettings({ schemaVersion: version, models: { items, profiles, activeProfileId: 'c-empty' } } as Json)
    const byId = Object.fromEntries((migrated.models.profiles as Json[]).map((profile) => [profile.id, profile]))
    assert.deepEqual(byId['c-empty'], { id: 'c-empty', name: '', kind: 'composable', globalModelId: 'a', efforts: { main: 'high', thinking: 'low' } })
    assert.equal(json(byId['c-empty'].efforts), json({ main: 'high', thinking: 'low' }), 'canonical role order')
    assert.deepEqual(byId['g-other'], { id: 'g-other', name: '', kind: 'composable', globalModelId: 'a', actionModelId: 'b', efforts: { main: 'high', action: 'low' } })
    assert.deepEqual(byId['g-same'], { id: 'g-same', name: '', kind: 'global', globalModelId: 'a' })
    assert.deepEqual(byId['invalid-kind'], { id: 'invalid-kind', name: '', kind: 'composable', globalModelId: 'a', compactionModelId: 'b' })
    assert.deepEqual(byId['number-kind'], { id: 'number-kind', name: '', kind: 'global', globalModelId: 'a' })
    assert.deepEqual(byId['g-bad-efforts'], { id: 'g-bad-efforts', name: '', kind: 'global', globalModelId: 'a' })
  }
})

// ---------------------------------------------------------------- repeat runs, downgrade, write paths

runCase('repeat runs and persistence round trips change nothing', () => {
  const stores = [store200(), rowStore(reasoningRows, 6), rowStore(reasoningRows, 7), clone(DEFAULT_BACKEND_SETTINGS)]
  for (const store of stores) {
    const once = migrateBackendSettings(clone(store))
    const twice = migrateBackendSettings(clone(once))
    assert.equal(json(twice), json(once))
    assert.equal(json(migrateBackendSettings(clone(twice))), json(once))
  }
})

/**
 * 2.0.0's normalization of a v8 file, as measured on 2.0.0's own code in the lab (exp/model-flow/upgrade-check-impl.mts
 * compares this model with it): unknown fields (kind, reasoning, capabilities) kept, schema 6, the structured-output
 * defaults added back to every model.
 */
const downgradeTo200 = (settings: Json): Json => {
  const next = clone(settings)
  next.schemaVersion = 6
  next.models.items = next.models.items.map((entry: Json) => ({
    ...entry,
    structuredOutputMode: entry.structuredOutputMode ?? 'auto',
    supportsStructuredOutput: entry.supportsStructuredOutput ?? false,
    supportsObjectToolChoice: entry.supportsObjectToolChoice ?? false
  }))
  return next
}

runCase('a downgrade to 2.0.0 and back keeps the models and profiles; an edit made under 2.0.0 survives', () => {
  for (const store of [store200(), rowStore(reasoningRows, 6), rowStore(reasoningRows, 7)]) {
    const v8 = migrateBackendSettings(store)
    const again = migrateBackendSettings(downgradeTo200(v8))
    assert.equal(json(again.models), json(v8.models))
  }
  const v8 = migrateBackendSettings(store200())
  const edited = downgradeTo200(v8)
  edited.models.profiles.find((profile: Json) => profile.id === 'only-global').actionModelId = 'x'
  const back = migrateBackendSettings(edited).models.profiles.find((profile) => profile.id === 'only-global') as Json
  assert.equal(back.kind, 'composable')
  assert.equal(back.actionModelId, 'x')
  // accepted (tracker): a Save test made under 2.0.0 writes a probe result; the v8 switch the user sees still applies
  const tested = downgradeTo200(v8)
  tested.models.items.find((entry: Json) => entry.id === 'n').profile = probe(false)
  const n = migrateBackendSettings(tested).models.items.find((entry) => entry.id === 'n') as Json
  assert.equal(n.capabilities.imageInput, 'allowed')
  assert.equal('profile' in n, false)
})

const oldClientModel = (id: string) => ({
  id,
  name: id,
  model: 'vendor/old',
  apiKey: 'sk-old',
  baseUrl: URLS.deepseek,
  maxTokens: 64000,
  requestParameters: { thinking: { type: 'disabled' } },
  structuredOutputMode: 'auto',
  supportsStructuredOutput: true,
  supportsObjectToolChoice: true,
  profile: probe(false)
})

runCase('every write path stores v8 shapes: settings:set, model and profile changes from an older client', () => {
  withDataDir('writes', (dir) => {
    fs.writeFileSync(path.join(dir, 'settings.json'), json(migrateBackendSettings(store200())), 'utf8')
    const service = quietly(() => new NodeSettingsService(dir)).result
    // a raw settings:set from an older client (an old gyll settings set, or 2.0.0's desktop window)
    service.setSettings({
      models: {
        ...service.getSettings().models,
        items: [...service.getSettings().models.items, oldClientModel('raw-old') as Json],
        profiles: [
          ...service.getSettings().models.profiles,
          { id: 'raw-profile', name: 'raw', globalModelId: 'g', actionModelId: 'raw-old' } as Json,
          { id: 'raw-global', name: 'raw', kind: 'global', globalModelId: 'g', thinkingModelId: 'x' } as Json
        ]
      }
    })
    // the change channel (AgentSettingProfileService.changeModelSettings: applyModelSettingsChange, then setSettings)
    let models = applyModelSettingsChange(service.getSettings().models as Json, { type: 'upsertModel', model: oldClientModel('upsert-old') })
    models = applyModelSettingsChange(models, { type: 'upsertProfile', profile: { id: 'upsert-profile', name: 'u', globalModelId: 'upsert-old', actionModelId: 'upsert-old' } })
    service.setSettings({ models })

    const stored = JSON.parse(fs.readFileSync(service.getSettingsPath(), 'utf8'))
    assert.equal(json(stored), json(service.getSettings()), 'the file is what the service holds')
    for (const id of ['raw-old', 'upsert-old']) {
      const entry = stored.models.items.find((candidate: Json) => candidate.id === id)
      for (const field of PRE_V8_MODEL_FIELDS) assert.equal(field in entry, false, `${id}.${field}`)
      assert.equal(entry.capabilities.imageInput, 'forbidden', `${id}: its probe saw no images`)
      // a write is not an upgrade: the raw thinking parameter stays raw
      assert.deepEqual(entry.requestParameters, { thinking: { type: 'disabled' } })
      assert.equal(entry.reasoning, undefined)
    }
    const byId = Object.fromEntries(stored.models.profiles.map((profile: Json) => [profile.id, profile]))
    assert.equal(byId['raw-profile'].kind, 'composable')
    assert.equal(byId['raw-global'].kind, 'composable', 'a global profile given another model keeps it')
    assert.equal(byId['raw-global'].thinkingModelId, 'x')
    assert.deepEqual(byId['upsert-profile'], { id: 'upsert-profile', name: 'u', kind: 'global', globalModelId: 'upsert-old' })
  })
})

runCase('the env bootstrap under an existing 2.0.0 file: the file wins, and nothing old is written', () => {
  withDataDir('bootstrap', (dir) => {
    fs.writeFileSync(path.join(dir, 'settings.json'), json(store200()), 'utf8')
    process.env.GYBACKEND_MODEL = 'deepseek-chat'
    process.env.GYBACKEND_API_KEY = 'sk-env'
    process.env.GYBACKEND_BASE_URL = URLS.deepseek
    const { result: service } = quietly(() => new NodeSettingsService(dir))
    const settings = service.getSettings()
    assert.deepEqual(settings.models.items.map((entry) => entry.id), items200().map((entry) => entry.id))
    assert.equal(settings.models.profiles.length, profileCases.length)
    for (const entry of settings.models.items as Json[]) {
      for (const field of PRE_V8_MODEL_FIELDS) assert.equal(field in entry, false, `${entry.id}.${field}`)
    }
  })
})

// ---------------------------------------------------------------- never throws

/** Arbitrary JSON, and settings-shaped JSON biased towards the shapes the v8 rules read. */
const arbitrary = (random: () => number, depth = 0): unknown => {
  const pick = <T>(values: readonly T[]): T => values[Math.floor(random() * values.length)]
  const roll = random()
  if (depth > 2 || roll < 0.4) return pick([null, true, false, 0, -1, 1.5, '', ' ', 'x', 'allowed', 'high', 'sk-SECRET-fuzz'])
  if (roll < 0.55) return Array.from({ length: Math.floor(random() * 3) }, () => arbitrary(random, depth + 1))
  const out: Record<string, unknown> = {}
  for (let i = Math.floor(random() * 4); i > 0; i -= 1) out[pick(['a', 'type', 'effort', 'id', 'imageInputs', '__proto__'])] = arbitrary(random, depth + 1)
  return out
}
const arbitrarySettings = (random: () => number): Json => {
  const pick = <T>(values: readonly T[]): T => values[Math.floor(random() * values.length)]
  const maybe = <T>(value: () => T, chance = 0.5): T | undefined => (random() < chance ? value() : undefined)
  const ids = ['a', 'b', 'c', ' a', '', 'gone']
  const efforts = ['off', 'low', 'high', 'max', 'none', 'ultra', '', 3]
  const parameters = () =>
    pick<() => unknown>([
      () => arbitrary(random),
      () => ({ reasoning_effort: pick(efforts), top_p: 0.5 }),
      () => ({ thinking: { type: pick(['enabled', 'disabled', 'adaptive', 'x']) }, ...(random() < 0.5 ? { reasoning_effort: pick(efforts) } : {}) }),
      () => ({ reasoning: { effort: pick(efforts), ...(random() < 0.5 ? { summary: pick(['auto', 'detailed']) } : {}) } }),
      () => ({ output_config: { effort: pick(efforts) }, thinking: { type: pick(['adaptive', 'enabled']), display: 'summarized', budget_tokens: pick([0, 2048, 'x']) } })
    ])()
  const item = () =>
    random() < 0.08
      ? arbitrary(random)
      : {
          id: pick(ids),
          name: maybe(() => pick(['n', 3])),
          model: maybe(() => pick(['m', ''])),
          apiKey: pick(['sk-SECRET-fuzz', '', '   ', 7, undefined]),
          baseUrl: maybe(() => pick([...Object.values(URLS), '', 'not a url', 5])),
          apiType: maybe(() => pick(['openai-chat', 'openai-responses', 'anthropic-messages', 'x', 1])),
          maxTokens: maybe(() => pick([1000, -1, '9'])),
          requestParameters: maybe(parameters, 0.7),
          capabilities: maybe(() => pick([arbitrary(random), { imageInput: pick(['allowed', 'required', 'forbidden', 'unknown', 'x']) }, { thinking: 'required', structuredJsonSchema: 'allowed' }])),
          profile: maybe(() => pick([null, probe(true), probe(false), { encryptedReasoning: random() < 0.5, reasoningSummaries: 'x' }, arbitrary(random)])),
          reasoning: maybe(() => pick([arbitrary(random), section('high', 'high'), { efforts: { off: null, max: pick(['max', '', 9]) }, defaultEffort: pick(['max', 'x']) }]), 0.3),
          structuredOutputMode: maybe(() => 'auto'),
          supportsStructuredOutput: maybe(() => true)
        }
  const profile = () =>
    random() < 0.08
      ? arbitrary(random)
      : {
          id: pick(['p', 'q', 3]),
          name: 'p',
          kind: maybe(() => pick(['global', 'composable', 'x', 1])),
          globalModelId: maybe(() => pick(ids), 0.9),
          actionModelId: maybe(() => pick(ids)),
          thinkingModelId: maybe(() => pick(ids)),
          compactionModelId: maybe(() => pick(ids)),
          efforts: maybe(() => pick([{ main: pick(efforts), action: pick(efforts), bogus: 'high' }, arbitrary(random)]))
        }
  const list = <T>(make: () => T) => (random() < 0.05 ? arbitrary(random) : Array.from({ length: Math.floor(random() * 5) }, make))
  return {
    schemaVersion: pick([undefined, 0, 2, 5, 6, 7, 8, 9, '8', null]),
    commandPolicyMode: maybe(() => pick(['standard', 'smart', 'x'])),
    models: random() < 0.05 ? arbitrary(random) : { items: list(item), profiles: list(profile), activeProfileId: maybe(() => pick(['p', 3, null])) }
  }
}

runCase('generated settings never throw, keep the v8 invariants, repeat to a fixed point and never log a key', () => {
  const seed = 0x0008_0008
  const random = prng(seed)
  const logged: string[] = []
  let reasoningModels = 0
  let inputsWithKey = 0
  for (let i = 0; i < 1500; i += 1) {
    const input = arbitrarySettings(random)
    const raw = JSON.parse(json(input))
    if (json(raw).includes('sk-SECRET-fuzz')) inputsWithKey += 1
    const { result: out, lines } = quietly(() => migrateBackendSettings(raw))
    logged.push(...lines)
    const label = `seed ${seed} #${i}`
    assert.equal(out.schemaVersion, BACKEND_SETTINGS_SCHEMA_VERSION, label)
    assert.ok(Array.isArray(out.models.items) && Array.isArray(out.models.profiles), label)
    // a string, or the first profile's id when none was stored (that id is copied as stored, as in 2.0.0)
    assert.ok(typeof out.models.activeProfileId === 'string' || out.models.activeProfileId === out.models.profiles[0]?.id, label)
    const upgraded = typeof raw.schemaVersion !== 'number' || raw.schemaVersion < 8
    const modelIds = new Set(out.models.items.map((entry: Json) => entry.id))
    for (const entry of out.models.items as Json[]) {
      assert.equal(isRecord(entry), true, label)
      for (const field of PRE_V8_MODEL_FIELDS) assert.equal(field in entry, false, `${label}: ${field}`)
      assert.ok(['allowed', 'forbidden'].includes(entry.capabilities?.imageInput), `${label}: image switch`)
      if (upgraded) for (const name of PRE_V8_CAPABILITY_NAMES) assert.equal(name in entry.capabilities, false, `${label}: ${name}`)
      if (entry.reasoning !== undefined) {
        reasoningModels += 1
        assert.equal(validateModelReasoning(entry.reasoning, resolveModelEndpoint(entry).apiType).valid, true, `${label}: section`)
      }
    }
    for (const profile of out.models.profiles as Json[]) {
      assert.ok(MODEL_PROFILE_KINDS.includes(profile.kind), `${label}: kind`)
      if (profile.kind === 'global') {
        for (const field of PROFILE_ROLE_MODEL_FIELDS) assert.equal(field in profile, false, `${label}: ${field}`)
        if (profile.efforts) assert.deepEqual(Object.keys(profile.efforts), ['main'], label)
      } else if (profile.kind === 'composable' && raw.models?.profiles?.find?.((p: Json) => p?.id === profile.id)?.kind !== 'composable') {
        // inferred composable: a role names another stored model
        assert.ok(
          PROFILE_ROLE_MODEL_FIELDS.some((field) => typeof profile[field] === 'string' && profile[field] !== profile.globalModelId && modelIds.has(profile[field])) ||
            out.models.profiles.filter((p: Json) => p.id === profile.id).length > 1,
          `${label}: composable for a reason`
        )
      }
    }
    const again = quietly(() => migrateBackendSettings(JSON.parse(json(out)))).result
    assert.equal(json(again), json(out), `${label}: fixed point`)
  }
  assert.ok(reasoningModels > 100, `the generator reaches reasoning sections (${reasoningModels})`)
  assert.ok(logged.length > 0, 'positive control: odd entries are logged')
  assert.ok(inputsWithKey > 500, `positive control: inputs carry the key (${inputsWithKey})`)
  assert.equal(logged.filter((line) => line.includes('SECRET')).length, 0, 'no log line carries a key')
})

runCase('an entry that cannot be normalized is kept (without old fields); the log names only its id and the error', () => {
  const entry: Json = { id: 'odd', name: 'odd', model: 'm', apiKey: 'sk-SECRET-odd', structuredOutputMode: 'auto', profile: probe(true) }
  Object.defineProperty(entry, 'requestParameters', {
    enumerable: false,
    get() {
      throw new Error('cannot read parameters')
    }
  })
  const profile: Json = { id: 'odd-profile', name: 'p', globalModelId: 'odd', actionModelId: 'gone' }
  Object.defineProperty(profile, 'efforts', {
    enumerable: false,
    get() {
      throw new Error('cannot read efforts')
    }
  })
  const store = { schemaVersion: 8, models: { items: [entry, { id: 'fine', name: 'f', model: 'm', maxTokens: 1 }, 7, null], profiles: [profile, 'p'], activeProfileId: 'odd-profile' } }
  const { result, lines } = quietly(() => migrateBackendSettings(store))
  assert.deepEqual(result.models.items.map((item) => item.id), ['odd', 'fine'], 'non-objects are dropped; the odd entry is kept')
  assert.deepEqual(result.models.items[0], { id: 'odd', name: 'odd', model: 'm', apiKey: 'sk-SECRET-odd' })
  assert.deepEqual(result.models.profiles, [{ id: 'odd-profile', name: 'p', globalModelId: 'odd', actionModelId: 'gone', kind: 'composable' }])
  assert.ok(lines.some((line) => line.includes('"odd"') && line.includes('cannot read parameters')), json(lines))
  assert.ok(lines.some((line) => line.includes('"odd-profile"') && line.includes('cannot read efforts')), json(lines))
  assert.equal(lines.filter((line) => line.includes('SECRET')).length, 0)
  assert.equal(lines.length, 5, json(lines))
})

// ---------------------------------------------------------------- the settings file during the upgrade

runCase('backup names: next to the file, local time, a suffix when taken; stored versions read safely', () => {
  withDataDir('names', (dir) => {
    const file = path.join(dir, 'settings.json')
    const at = new Date(2026, 9, 27, 7, 5, 9)
    assert.equal(buildSettingsBackupPath(file, at), path.join(dir, 'settings.backup-20261027-070509.json'))
    fs.writeFileSync(path.join(dir, 'settings.backup-20261027-070509.json'), '')
    fs.writeFileSync(path.join(dir, 'settings.backup-20261027-070509-1.json'), '')
    assert.equal(buildSettingsBackupPath(file, at), path.join(dir, 'settings.backup-20261027-070509-2.json'))
    assert.equal(buildSettingsBackupPath(path.join(dir, 'gyshell-settings'), at), path.join(dir, 'gyshell-settings.backup-20261027-070509'))
  })
  for (const [raw, version] of [[{ schemaVersion: 6 }, 6], [{ schemaVersion: '8' }, 0], [{}, 0], [null, 0], ['x', 0], [[8], 0], [undefined, 0]] as Array<[unknown, number]>) {
    assert.equal(storedSettingsSchemaVersion(raw), version, json(raw))
  }
})

runCase('headless upgrade: one byte-exact backup of the older file, none on the next start or for a current file', () => {
  withDataDir('backup', (dir) => {
    const file = path.join(dir, 'settings.json')
    const original = `${json(store200())}\n`
    fs.writeFileSync(file, original, 'utf8')
    const first = quietly(() => new NodeSettingsService(dir))
    const backups = backupsIn(dir)
    assert.equal(backups.length, 1)
    assert.equal(fs.readFileSync(path.join(dir, backups[0]), 'utf8'), original, 'the backup is the file 2.0.0 wrote')
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).schemaVersion, BACKEND_SETTINGS_SCHEMA_VERSION)
    assert.ok(first.lines.some((line) => line.includes(backups[0])), 'the log names the backup')
    assert.equal(first.lines.filter((line) => line.includes('SECRET')).length, 0)
    quietly(() => new NodeSettingsService(dir))
    assert.deepEqual(backupsIn(dir), backups, 'no second backup')
  })
  withDataDir('current', (dir) => {
    fs.writeFileSync(path.join(dir, 'settings.json'), json(migrateBackendSettings(store200())), 'utf8')
    quietly(() => new NodeSettingsService(dir))
    assert.deepEqual(backupsIn(dir), [])
  })
  withDataDir('fresh', (dir) => {
    quietly(() => new NodeSettingsService(dir))
    assert.deepEqual(backupsIn(dir), [], 'a fresh install has nothing to keep')
    assert.equal(backupSettingsFileBeforeUpgrade(path.join(dir, 'missing.json'), {}, 8), undefined)
  })
})

runCase('headless: an unreadable file is moved aside before the defaults are written; the log never quotes it', () => {
  withDataDir('unreadable', (dir) => {
    const file = path.join(dir, 'settings.json')
    const text = 'sk-SECRET-in-file {"schemaVersion": 6'
    fs.writeFileSync(file, text, 'utf8')
    let parseMessage = ''
    try {
      JSON.parse(text)
    } catch (error) {
      parseMessage = (error as Error).message
    }
    assert.ok(parseMessage.includes('SECRET'), 'positive control: the JSON error quotes the file')
    const { result: service, lines } = quietly(() => new NodeSettingsService(dir))
    const backups = backupsIn(dir)
    assert.equal(backups.length, 1)
    assert.equal(fs.readFileSync(path.join(dir, backups[0]), 'utf8'), text, 'the unreadable file is kept as it was')
    assert.equal(json(JSON.parse(fs.readFileSync(file, 'utf8'))), json(service.getSettings()), 'the defaults are written')
    assert.equal(service.getSettings().models.items.length, 0)
    assert.ok(lines.some((line) => line.includes(backups[0]) && line.includes('not valid JSON')), json(lines))
    assert.equal(lines.filter((line) => line.includes('SECRET')).length, 0)
  })
})

runCase('a failed backup does not stop the upgrade; a file that cannot be moved aside is never written over', () => {
  withDataDir('ro-backup', (dir) => {
    const file = path.join(dir, 'settings.json')
    fs.writeFileSync(file, json(store200()), 'utf8')
    fs.chmodSync(dir, 0o555) // the file can be rewritten in place, but no new file can be made next to it
    const { result: service, lines } = quietly(() => new NodeSettingsService(dir))
    fs.chmodSync(dir, 0o755)
    assert.deepEqual(backupsIn(dir), [])
    assert.ok(lines.some((line) => line.includes('upgrading anyway')), json(lines))
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).schemaVersion, BACKEND_SETTINGS_SCHEMA_VERSION)
    assert.equal(service.getSettings().models.items.length, items200().length)
  })
  withDataDir('ro-move', (dir) => {
    const file = path.join(dir, 'settings.json')
    fs.writeFileSync(file, '{ not json', 'utf8')
    fs.chmodSync(dir, 0o555)
    assert.throws(() => quietly(() => new NodeSettingsService(dir)), /could not be moved aside/)
    assert.throws(() => moveUnreadableSettingsFile(file), /nothing is written over it/)
    fs.chmodSync(dir, 0o755)
    assert.equal(fs.readFileSync(file, 'utf8'), '{ not json', 'the file is untouched')
    assert.deepEqual(backupsIn(dir), [])
  })
})

runCase('desktop order (modelled): the backup keeps the bytes on disk; a file that does not parse is not copied', () => {
  // ElectronAppSettingsMigration.run() calls backupSettingsFileBeforeUpgrade(file, parsed or undefined), then
  // `new Store` (conf writes defaults merged with the file at construction) and the migrated store. Modelled here
  // with the same calls on a file (the migration needs Electron).
  withDataDir('desktop', (dir) => {
    const file = path.join(dir, 'gyshell-backend-settings.json')
    const original = JSON.stringify(store200(), null, '\t')
    fs.writeFileSync(file, original, 'utf8')
    const backup = quietly(() => backupSettingsFileBeforeUpgrade(file, JSON.parse(original), BACKEND_SETTINGS_SCHEMA_VERSION)).result
    fs.writeFileSync(file, json({ ...DEFAULT_BACKEND_SETTINGS, ...JSON.parse(original) })) // conf at construction
    fs.writeFileSync(file, json(migrateBackendSettings(JSON.parse(fs.readFileSync(file, 'utf8')))))
    assert.ok(backup)
    assert.equal(fs.readFileSync(backup!, 'utf8'), original)
    assert.equal(backupsIn(dir).length, 1)
    // the desktop store refuses a file that does not parse and leaves it as it is: starting again must not copy it
    // again and again
    fs.writeFileSync(file, '{ broken', 'utf8')
    for (let start = 0; start < 2; start += 1) {
      assert.equal(backupSettingsFileBeforeUpgrade(file, undefined, BACKEND_SETTINGS_SCHEMA_VERSION), undefined)
    }
    assert.equal(backupsIn(dir).length, 1)
  })
})

console.log('All model settings v8 extreme tests passed.')
