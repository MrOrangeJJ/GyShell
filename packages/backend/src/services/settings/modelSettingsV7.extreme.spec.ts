import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  MODEL_API_TYPES,
  MODEL_CAPABILITY_NAMES,
  MODEL_CAPABILITY_STATES,
  MODEL_DIALECT_IDS,
  resolveModelEndpoint,
  type ModelSettingsChange
} from '@gyshell/shared'
import type { GyShellAPI } from '../../../../../apps/electron/src/preload/index'
import { NodeSettingsService } from '../../adapters/node/NodeSettingsService'
import type { BackendSettings, ModelDefinition, ModelProfile } from '../../types'
import { API_TYPES, CAPABILITY_NAMES, CAPABILITY_STATES, DIALECT_IDS } from '../model/contracts'
import { BACKEND_SETTINGS_SCHEMA_VERSION, DEFAULT_BACKEND_SETTINGS, migrateBackendSettings } from './migrations'
import { deepMerge } from './objectMerge'

const runCase = (name: string, fn: () => void): void => {
  fn()
  console.log(`PASS ${name}`)
}

// Compile-time drift guard: the preload copy (source of the renderer's settings types) must match the backend.
type PreloadSettings = Awaited<ReturnType<GyShellAPI['settings']['get']>>
type PreloadModel = PreloadSettings['models']['items'][number]
type PreloadProfile = PreloadSettings['models']['profiles'][number]
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false
const preloadModelParity: Same<PreloadModel, ModelDefinition> = true
// the 2.0.0 probe and structured-output fields are gone from both copies (settings v8 drops them from stored items)
type RemovedModelKeys = 'profile' | 'structuredOutputMode' | 'supportsStructuredOutput' | 'supportsObjectToolChoice'
const removedModelKeys: Same<Extract<keyof PreloadModel | keyof ModelDefinition, RemovedModelKeys>, never> = true
const preloadProfileParity: Same<PreloadProfile, ModelProfile> = true
const preloadVersionParity: Same<PreloadSettings['schemaVersion'], BackendSettings['schemaVersion']> = true
// the preload copy of a model settings change: the same kinds, each with the same fields
type PreloadChange = Parameters<GyShellAPI['settings']['changeModels']>[0]
type ChangeShape<C> = C extends { type: infer T } ? [T, keyof C] : never
const preloadChangeParity: Same<ChangeShape<PreloadChange>, ChangeShape<ModelSettingsChange>> = true

/** A pre-v7 model item as stored by the v6 app (every field the v6 UI could write). */
const legacyItem = (id: string, baseUrl: string | undefined, extra: Record<string, unknown> = {}) => ({
  id,
  name: `Model ${id}`,
  model: `vendor/${id}`,
  apiKey: `sk-${id}`,
  ...(baseUrl === undefined ? {} : { baseUrl }),
  maxTokens: 131072,
  requestParameters: { top_p: 0.9, reasoning: { effort: 'low' } },
  structuredOutputMode: 'auto',
  supportsStructuredOutput: true,
  supportsObjectToolChoice: false,
  profile: {
    imageInputs: true,
    textOutputs: true,
    supportsStructuredOutput: true,
    supportsObjectToolChoice: false,
    testedAt: 1760000000000,
    ok: true
  },
  ...extra
})

const legacyItems = () => [
  legacyItem('openrouter', 'https://openrouter.ai/api/v1'),
  legacyItem('deepseek', 'https://api.deepseek.com'),
  legacyItem('openai-default', undefined),
  legacyItem('empty-base', ''),
  legacyItem('gateway', 'https://llm-gateway.corp.example/v1/'),
  legacyItem('glm', 'https://open.bigmodel.cn/api/paas/v4', { structuredOutputMode: 'off', supportsStructuredOutput: false })
]

const legacyStore = (schemaVersion: number | undefined) => ({
  ...(schemaVersion === undefined ? {} : { schemaVersion }),
  commandPolicyMode: 'standard',
  models: {
    items: legacyItems(),
    profiles: [{ id: 'p1', name: 'P1', globalModelId: 'openrouter', actionModelId: 'deepseek' }],
    activeProfileId: 'p1'
  }
})

const expectedResolution: Record<string, { provider: string; dialect: string }> = {
  openrouter: { provider: 'openrouter', dialect: 'openrouter' },
  deepseek: { provider: 'deepseek', dialect: 'deepseek' },
  'openai-default': { provider: 'openai', dialect: 'none' },
  'empty-base': { provider: 'openai', dialect: 'none' },
  gateway: { provider: 'custom', dialect: 'none' },
  glm: { provider: 'zhipu', dialect: 'glm' }
}

const json = (value: unknown) => JSON.stringify(value)

runCase('schema version and contract vocabulary have one source of truth', () => {
  assert.equal(preloadModelParity, true)
  assert.equal(removedModelKeys, true)
  assert.equal(preloadProfileParity, true)
  assert.equal(preloadVersionParity, true)
  assert.equal(preloadChangeParity, true)
  assert.equal(BACKEND_SETTINGS_SCHEMA_VERSION, 8)
  assert.equal(DEFAULT_BACKEND_SETTINGS.schemaVersion, 8)
  assert.equal(API_TYPES, MODEL_API_TYPES)
  assert.equal(DIALECT_IDS, MODEL_DIALECT_IDS)
  assert.equal(CAPABILITY_NAMES, MODEL_CAPABILITY_NAMES)
  assert.equal(CAPABILITY_STATES, MODEL_CAPABILITY_STATES)
})

// fields the v8 step converts (modelSettingsV8.extreme.spec.ts covers each of them)
const V8_CONVERTED = new Set(['structuredOutputMode', 'supportsStructuredOutput', 'supportsObjectToolChoice', 'profile'])

runCase('v6 -> current keeps every stored model field, adds apiType openai-chat and converts only the v8 fields', () => {
  const raw = legacyStore(6)
  const before = json(raw)
  const migrated = migrateBackendSettings(raw)
  assert.equal(json(raw), before, 'migration must not mutate its input')
  assert.equal(migrated.schemaVersion, BACKEND_SETTINGS_SCHEMA_VERSION)
  assert.equal(migrated.models.items.length, raw.models.items.length)
  migrated.models.items.forEach((item, index) => {
    const original = raw.models.items[index] as Record<string, unknown>
    for (const [key, value] of Object.entries(original)) {
      if (V8_CONVERTED.has(key)) {
        assert.equal(key in item, false, `${original.id}.${key} is a pre-v8 field`)
      } else if (key === 'requestParameters' && item.id === 'openrouter') {
        // OpenRouter's reasoning.effort is the effort the reasoning section now sends
        assert.deepEqual(item.requestParameters, { top_p: 0.9 })
        assert.deepEqual(item.reasoning, { efforts: { low: 'low' }, defaultEffort: 'low' })
      } else {
        assert.deepEqual((item as any)[key], value, `${original.id}.${key} must survive the upgrade`)
      }
    }
    if (item.id !== 'openrouter') assert.equal(item.reasoning, undefined, `${item.id}: reasoning is not this dialect's field`)
    assert.equal(item.apiType, 'openai-chat', `${item.id} apiType`)
    assert.equal(item.provider, undefined, `${item.id} provider stays a resolvable default`)
    assert.equal(item.dialect, undefined, `${item.id} dialect stays a resolvable default`)
    assert.equal(item.maxOutputTokens, undefined)
    assert.deepEqual(item.capabilities, { imageInput: 'allowed' }, 'the probe saw images')
    const resolved = resolveModelEndpoint(item)
    assert.deepEqual(
      { provider: resolved.provider, dialect: resolved.dialect },
      expectedResolution[item.id],
      `${item.id} resolution`
    )
  })
  // the action role names another model: composable
  assert.deepEqual(migrated.models.profiles, raw.models.profiles.map((profile) => ({ ...profile, kind: 'composable' })))
  assert.equal(migrated.models.activeProfileId, 'p1')
  assert.equal(migrated.commandPolicyMode, 'standard')
  assert.equal(migrated.model, 'vendor/openrouter', 'legacy mirror of the active model is kept')
  assert.equal(migrated.baseUrl, 'https://openrouter.ai/api/v1')
})

runCase('every upgrade origin reaches the current schema with the same model items', () => {
  const reference = json(migrateBackendSettings(legacyStore(6)).models.items)
  for (const version of [undefined, 0, 2, 3, 4, 5, 6]) {
    const migrated = migrateBackendSettings(legacyStore(version))
    assert.equal(migrated.schemaVersion, BACKEND_SETTINGS_SCHEMA_VERSION, `from v${version}`)
    assert.equal(json(migrated.models.items), reference, `items from v${version}`)
  }
  const legacyOnly = migrateBackendSettings(undefined, legacyStore(2))
  assert.equal(legacyOnly.schemaVersion, BACKEND_SETTINGS_SCHEMA_VERSION)
  assert.equal(json(legacyOnly.models.items), reference, 'legacy electron settings file')
})

runCase('the v7 upgrade keeps a valid apiType and pins every other existing item to openai-chat', () => {
  // no pre-v7 build ever wrote apiType, so a valid one on a pre-v7 file was carried over from a v7 file by an older
  // build (which keeps fields it does not know and stores the file as v6): it is the user's choice and stays. Any
  // other value never selected an endpoint, and Chat Completions is what the item was served by.
  const items: Array<Record<string, unknown>> = [
    legacyItem('kept-responses', 'https://api.openai.com/v1', { apiType: 'openai-responses', model: 'gpt-5.1-codex' }),
    legacyItem('kept-anthropic', 'https://api.anthropic.com', { apiType: 'anthropic-messages' }),
    legacyItem('kept-chat', 'https://x.example/v1', { apiType: 'openai-chat' }),
    legacyItem('stray-unknown', 'https://x.example/v1', { apiType: 'gemini-native' }),
    legacyItem('stray-case', 'https://api.anthropic.com', { apiType: 'Anthropic-Messages' }),
    legacyItem('stray-null', 'https://x.example/v1', { apiType: null }),
    legacyItem('stray-number', 'https://x.example/v1', { apiType: 1 }),
    legacyItem('plain', 'https://openrouter.ai/api/v1', { model: 'openai/gpt-5.6-mini' })
  ]
  const expected = ['openai-responses', 'anthropic-messages', 'openai-chat', 'openai-chat', 'openai-chat', 'openai-chat', 'openai-chat', 'openai-chat']
  for (const version of [undefined, 0, 3, 5, 6]) {
    const raw = { ...legacyStore(version), models: { items, profiles: [], activeProfileId: '' } }
    const migrated = migrateBackendSettings(JSON.parse(json(raw)))
    assert.deepEqual(migrated.models.items.map((item) => item.apiType), expected, `from v${version}`)
    assert.equal(migrated.models.items[0].model, 'gpt-5.1-codex', 'other fields are untouched')
  }
  const legacyOnly = migrateBackendSettings(undefined, { schemaVersion: 2, models: { items, profiles: [], activeProfileId: '' } })
  assert.deepEqual(legacyOnly.models.items.map((item) => item.apiType), expected, 'legacy electron settings file')
  // a current-version store keeps the API type the user chose; an invalid one falls back the same way
  const current = migrateBackendSettings({ schemaVersion: 7, models: { items, profiles: [], activeProfileId: '' } })
  assert.deepEqual(current.models.items.map((item) => item.apiType), expected)
})

runCase('a downgrade to a pre-v7 build and back keeps every endpoint field the user set', () => {
  const chosen = migrateBackendSettings({
    schemaVersion: 7,
    models: {
      items: [
        { ...legacyItem('claude', 'https://api.anthropic.com'), apiType: 'anthropic-messages', maxOutputTokens: 8192 },
        { ...legacyItem('codex', 'https://api.openai.com/v1'), apiType: 'openai-responses', capabilities: { imageInput: 'forbidden' } },
        { ...legacyItem('ds-proxy', 'https://gw.example/v1'), apiType: 'openai-chat', dialect: 'deepseek', provider: 'deepseek' }
      ],
      profiles: [],
      activeProfileId: ''
    }
  } as any)
  // the pre-v7 build rewrites the file with every item spread as it was read and its own schema version
  const downgraded = { ...JSON.parse(json(chosen)), schemaVersion: 6 }
  const upgraded = migrateBackendSettings(downgraded)
  assert.equal(upgraded.schemaVersion, BACKEND_SETTINGS_SCHEMA_VERSION)
  assert.equal(json(upgraded.models.items), json(chosen.models.items))
})

runCase('a headless upgrade persists the explicit apiType before any service reads settings', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gyshell-settings-v7-upgrade-'))
  const keys = ['GYBACKEND_MODEL', 'GYBACKEND_API_KEY', 'GYBACKEND_BASE_URL'] as const
  const saved = keys.map((key) => process.env[key])
  try {
    keys.forEach((key) => delete process.env[key])
    const v6 = legacyStore(6)
    // one item carried over from a v7 file, one with a value that never selected an endpoint
    v6.models.items[0] = { ...v6.models.items[0], apiType: 'openai-responses' } as any
    v6.models.items[1] = { ...v6.models.items[1], apiType: 'gemini-native' } as any
    fs.writeFileSync(path.join(dir, 'settings.json'), json(v6), 'utf8')
    // startGyBackend constructs NodeSettingsService before every model consumer; the constructor migrates and writes
    const service = new NodeSettingsService(dir)
    const onDisk = JSON.parse(fs.readFileSync(service.getSettingsPath(), 'utf8'))
    assert.equal(onDisk.schemaVersion, BACKEND_SETTINGS_SCHEMA_VERSION)
    assert.equal(onDisk.models.items.length, v6.models.items.length)
    onDisk.models.items.forEach((item: any, index: number) =>
      assert.equal(item.apiType, index === 0 ? 'openai-responses' : 'openai-chat', `${item.id} on disk`)
    )
    assert.equal(json(service.getSettings().models.items), json(onDisk.models.items))
  } finally {
    keys.forEach((key, index) => {
      if (saved[index] === undefined) delete process.env[key]
      else process.env[key] = saved[index]
    })
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

runCase('migration is idempotent and survives persistence round trips', () => {
  for (const version of [undefined, 3, 6, 7]) {
    const once = migrateBackendSettings(legacyStore(version))
    const persisted = JSON.parse(json(once))
    const twice = migrateBackendSettings(persisted)
    assert.equal(json(twice), json(once), `from v${version}`)
    assert.equal(json(migrateBackendSettings(JSON.parse(json(twice)))), json(once))
  }
})

runCase('valid explicit v7 fields are preserved through read/write cycles', () => {
  const explicit: Record<string, unknown> = {
    ...legacyItem('responses', 'https://api.openai.com/v1'),
    apiType: 'openai-responses',
    provider: 'OpenAI',
    maxOutputTokens: 4096,
    capabilities: { midHistorySystem: 'forbidden', sampling: 'forbidden', thinking: 'required' }
  }
  const chatDialect = { ...legacyItem('ds-proxy', 'https://gw.example/v1'), dialect: 'deepseek', provider: 'deepseek' }
  const optOut = { ...legacyItem('or-plain', 'https://openrouter.ai/api/v1'), dialect: 'none' }
  const store = { schemaVersion: 7, models: { items: [explicit, chatDialect, optOut], profiles: [], activeProfileId: '' } }
  const migrated = migrateBackendSettings(JSON.parse(json(store)))
  const [responses, proxy, plain] = migrated.models.items
  assert.equal(responses.apiType, 'openai-responses')
  assert.equal(responses.provider, 'openai', 'provider id is canonicalized')
  assert.equal(responses.maxOutputTokens, 4096)
  // the v8 step drops the thinking and sampling overrides of a v7 file (thinking follows the reasoning section; GyShell
  // sends no temperature of its own), keeps the other switches and fills the image switch from the stored probe result
  assert.deepEqual(responses.capabilities, { imageInput: 'allowed', midHistorySystem: 'forbidden' })
  assert.equal(proxy.dialect, 'deepseek')
  assert.equal(resolveModelEndpoint(proxy).dialect, 'deepseek')
  assert.equal(plain.dialect, 'none', 'an explicit opt-out is kept')
  assert.equal(resolveModelEndpoint(plain).dialect, 'none')
  assert.equal(json(migrateBackendSettings(JSON.parse(json(migrated)))), json(migrated))
})

runCase('current-version writes cannot store invalid endpoint fields', () => {
  const bad = {
    ...legacyItem('bad', 'https://api.deepseek.com/anthropic'),
    apiType: 'anthropic-messages',
    dialect: 'deepseek',
    provider: 'Deep Seek!',
    maxOutputTokens: -5,
    capabilities: { midHistorySystem: 'maybe', sampling: 'forbidden', thinking: 'required', bogus: 'allowed' }
  }
  const unknownApi = { ...legacyItem('unknown-api', 'https://x.example/v1'), apiType: 'gemini-native', dialect: 'kimi' }
  const migrated = migrateBackendSettings({
    schemaVersion: BACKEND_SETTINGS_SCHEMA_VERSION,
    models: { items: [bad, unknownApi], profiles: [], activeProfileId: '' }
  } as any)
  const [anthropic, fallback] = migrated.models.items
  assert.equal(anthropic.apiType, 'anthropic-messages')
  assert.equal(anthropic.dialect, undefined, 'dialects only exist for openai-chat')
  assert.equal(anthropic.provider, undefined)
  assert.equal(resolveModelEndpoint(anthropic).provider, 'deepseek')
  assert.equal(anthropic.maxOutputTokens, undefined)
  // removed switches are not stored (thinking follows the reasoning section; GyShell sends no temperature of its own,
  // so no sampling switch), nor is an invalid state; every model has the image switch
  assert.deepEqual(anthropic.capabilities, { imageInput: 'allowed' })
  assert.equal(fallback.apiType, 'openai-chat')
  assert.equal(fallback.dialect, 'kimi')
})

runCase('a write from a pre-v7 client (no endpoint fields) keeps the invariants', () => {
  const current = migrateBackendSettings(legacyStore(6))
  // SettingsService.setSettings: deepMerge(current, patch) then migrate; arrays are replaced wholesale.
  const oldClientItem = legacyItem('old-client', 'https://api.moonshot.ai/v1')
  const merged = deepMerge(current, { models: { ...current.models, items: [oldClientItem as any] } })
  const written = migrateBackendSettings(merged)
  assert.equal(written.schemaVersion, BACKEND_SETTINGS_SCHEMA_VERSION)
  assert.equal(written.models.items.length, 1)
  assert.equal(written.models.items[0].apiType, 'openai-chat')
  const resolved = resolveModelEndpoint(written.models.items[0])
  assert.deepEqual({ provider: resolved.provider, dialect: resolved.dialect }, { provider: 'moonshot', dialect: 'kimi' })
  // editing the base URL of an item with inferred fields re-resolves instead of keeping a stale dialect
  const moved = migrateBackendSettings(
    deepMerge(written, {
      models: { ...written.models, items: [{ ...written.models.items[0], baseUrl: 'https://api.openai.com/v1' }] }
    })
  )
  assert.equal(resolveModelEndpoint(moved.models.items[0]).dialect, 'none')
  assert.equal(resolveModelEndpoint(moved.models.items[0]).provider, 'openai')
})

runCase('headless backend env bootstrap writes a current-schema model item and a global profile', () => {
  const keys = ['GYBACKEND_MODEL', 'GYBACKEND_API_KEY', 'GYBACKEND_BASE_URL'] as const
  const saved = keys.map((key) => process.env[key])
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gyshell-settings-v7-'))
  try {
    process.env.GYBACKEND_MODEL = 'deepseek-chat'
    process.env.GYBACKEND_API_KEY = 'sk-bootstrap'
    process.env.GYBACKEND_BASE_URL = 'https://api.deepseek.com'
    const service = new NodeSettingsService(dir)
    const settings = service.getSettings()
    assert.equal(settings.schemaVersion, BACKEND_SETTINGS_SCHEMA_VERSION)
    assert.equal(settings.models.items.length, 1)
    assert.equal(settings.models.items[0].apiType, 'openai-chat')
    assert.equal(resolveModelEndpoint(settings.models.items[0]).dialect, 'deepseek')
    // never probed: images allowed, as a model nobody tested always was; no structured-output fields
    assert.deepEqual(settings.models.items[0].capabilities, { imageInput: 'allowed' })
    for (const field of V8_CONVERTED) assert.equal(field in settings.models.items[0], false, field)
    assert.deepEqual(settings.models.profiles, [
      { id: 'default-profile', name: 'Default Profile', kind: 'global', globalModelId: 'default-model' }
    ])
    const onDisk = JSON.parse(fs.readFileSync(service.getSettingsPath(), 'utf8'))
    assert.equal(onDisk.schemaVersion, BACKEND_SETTINGS_SCHEMA_VERSION)
    assert.equal(onDisk.models.items[0].apiType, 'openai-chat')
    // restart reads the persisted file back unchanged
    assert.equal(json(new NodeSettingsService(dir).getSettings()), json(settings))
  } finally {
    keys.forEach((key, index) => {
      if (saved[index] === undefined) delete process.env[key]
      else process.env[key] = saved[index]
    })
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

runCase('API keys are stored without the whitespace around them, on restart and on every write', () => {
  const keys = ['GYBACKEND_MODEL', 'GYBACKEND_API_KEY', 'GYBACKEND_BASE_URL'] as const
  const saved = keys.map((key) => process.env[key])
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gyshell-settings-keys-'))
  try {
    keys.forEach((key) => delete process.env[key])
    const store = legacyStore(7)
    const raw = [
      ['padded', '  sk-padded \n'],
      ['blank', ' \t\r\n\u00a0 '],
      ['unsendable', ' sk-a\nX-Injected: yes '],
      ['spaced', 'my local key'],
      ['clean', 'sk-clean']
    ] as const
    store.models.items = raw.map(([id, apiKey]) => ({ ...legacyItem(id, 'https://api.example/v1'), apiKey })) as any
    const withoutKey = { ...legacyItem('none', 'https://api.example/v1') } as any
    delete withoutKey.apiKey
    store.models.items.push(withoutKey)
    store.models.profiles = [{ id: 'p', name: 'P', globalModelId: 'padded' }] as any
    store.models.activeProfileId = 'p'
    fs.writeFileSync(path.join(dir, 'settings.json'), json(store), 'utf8')
    const expected = ['sk-padded', '', 'sk-a\nX-Injected: yes', 'my local key', 'sk-clean']
    const check = (items: any[], label: string) => {
      expected.forEach((apiKey, index) => assert.equal(items[index].apiKey, apiKey, `${label}: ${items[index].id}`))
      assert.equal('apiKey' in items[expected.length], false, `${label}: an item without a key gets none`)
    }

    // restart: the file is read, canonicalized and written back
    const service = new NodeSettingsService(dir)
    check(service.getSettings().models.items, 'restart')
    check(JSON.parse(fs.readFileSync(service.getSettingsPath(), 'utf8')).models.items, 'on disk')
    // the legacy top-level key follows the active profile's main model
    assert.equal(service.getSettings().apiKey, 'sk-padded')

    // a write from any client (settings:set merges, then normalizes)
    service.setSettings({
      models: { ...service.getSettings().models, items: [{ ...service.getSettings().models.items[4], apiKey: '\tsk-new\r\n' }] }
    })
    assert.equal(service.getSettings().models.items[0].apiKey, 'sk-new')
    assert.equal(JSON.parse(fs.readFileSync(service.getSettingsPath(), 'utf8')).models.items[0].apiKey, 'sk-new')

    // the same rule in the shared migration path (Electron store), idempotent
    const migrated = migrateBackendSettings(JSON.parse(json(store)))
    check(migrated.models.items, 'migrate')
    assert.equal(json(migrateBackendSettings(JSON.parse(json(migrated)))), json(migrated))
    // a non-text value is left for target resolution to refuse as no key
    const odd = migrateBackendSettings({ ...store, models: { ...store.models, items: [{ ...legacyItem('n', undefined), apiKey: 7 }] } } as any)
    assert.equal((odd.models.items[0] as any).apiKey, 7)
  } finally {
    keys.forEach((key, index) => {
      if (saved[index] === undefined) delete process.env[key]
      else process.env[key] = saved[index]
    })
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

console.log('All model settings v7 extreme tests passed.')
