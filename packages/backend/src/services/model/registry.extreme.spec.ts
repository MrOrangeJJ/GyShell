import assert from 'node:assert/strict'
import {
  DEFAULT_MODEL_MAX_TOKENS,
  MODEL_API_TYPES,
  MODEL_CAPABILITY_NAMES,
  MODEL_CAPABILITY_STATES,
  MODEL_DIALECT_IDS,
  MODEL_ROLES,
  modelCapabilityDefaults,
  normalizeModelCapabilityOverrides,
  resolveModelEndpoint,
  resolveProfileRoleModels,
  resolvedModelCapability,
  type ModelCapabilityStates,
  type ModelRole
} from '@gyshell/shared'
import type { ModelDefinition, ModelProfile } from '../../types'
import { capabilitySwitchesV8, withoutPreV8ModelFields } from '../settings/modelSettingsV8'
import { createBuiltinProviderRegistry } from './adapters'
import { OPENAI_CHAT_ADAPTER_VERSION, OPENAI_CHAT_DESCRIPTOR, OPENAI_CHAT_REGISTRATION } from './adapters/openaiChat'
import { CALL_SITE_SPECS, resolveCallPolicy } from './callPolicy'
import { canonicalJson, deepFreeze, digestOf, secretRef } from './canonical'
import type { CallSite, ProviderDescriptorV1, ProviderRegistrationV1 } from './contracts'
import {
  ModelTargetError,
  OPTIONAL_PROVIDER_REGISTRATION_METHODS,
  PROVIDER_REGISTRATION_METHODS,
  ProviderRegistrationError,
  ProviderRegistry,
  admitProviderRegistration,
  capabilityDefaultsFor,
  createProviderRegistrationRegistry,
  resolveCapabilities,
  resolveProfileTargets,
  resolveTargetIdentity,
  snapshotModelDefinition,
  type ProfileTargets
} from './registry'

const runCase = (name: string, fn: () => void): void => {
  fn()
  console.log(`PASS ${name}`)
}

const prng = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

const KEY = 'sk-live-THIS-IS-A-SECRET-0123456789'

const item = (overrides: Partial<ModelDefinition> = {}): ModelDefinition => ({
  id: 'm-main',
  name: 'Main',
  model: 'gpt-4o',
  apiKey: KEY,
  baseUrl: 'https://api.openai.com/v1',
  maxTokens: 128000,
  apiType: 'openai-chat',
  ...overrides
})

/** A model as 2.0.0 stored it: the current fields plus structured output and the probe result (upgrade input only). */
interface StoredModelV2 extends ModelDefinition {
  structuredOutputMode?: 'auto' | 'on' | 'off'
  supportsStructuredOutput: boolean
  supportsObjectToolChoice: boolean
  profile?: { imageInputs?: boolean; textOutputs?: boolean; testedAt?: number; ok?: boolean; error?: string; [key: string]: unknown }
}

const storedV2 = (overrides: Partial<StoredModelV2> = {}): StoredModelV2 => ({
  ...item(),
  structuredOutputMode: 'auto',
  supportsStructuredOutput: false,
  supportsObjectToolChoice: false,
  ...overrides
})

/** Fields a definition no longer has (2.0.0 or development files): resolution must not read them. */
const leftover = (fields: Record<string, unknown>): Partial<ModelDefinition> => fields as Partial<ModelDefinition>

const chatRegistry = (): ProviderRegistry => {
  const registry = new ProviderRegistry()
  registry.register(OPENAI_CHAT_DESCRIPTOR)
  return registry
}

const allCapabilities = (state: ModelCapabilityStates[keyof ModelCapabilityStates]): ModelCapabilityStates =>
  Object.fromEntries(MODEL_CAPABILITY_NAMES.map((name) => [name, state])) as unknown as ModelCapabilityStates

const testDescriptor = (overrides: Partial<ProviderDescriptorV1> = {}): ProviderDescriptorV1 => ({
  v: 1,
  apiType: 'openai-responses',
  adapterVersion: 'openai-responses/test',
  defaultCapabilities: allCapabilities('unknown'),
  ...overrides
})

const expectTargetError = (fn: () => unknown, code: string): void => {
  assert.throws(fn, (error: unknown) => error instanceof ModelTargetError && error.code === code)
}

runCase('legacy chat item resolves to the documented identity fields', () => {
  const target = resolveTargetIdentity(item({ baseUrl: 'https://api.openai.com/v1///' }), chatRegistry())
  const { targetFingerprint, ...fields } = target
  assert.deepEqual(fields, {
    apiType: 'openai-chat',
    provider: 'openai',
    model: 'gpt-4o',
    modelItemId: 'm-main',
    baseUrl: 'https://api.openai.com/v1',
    dialect: 'none',
    credentialRef: secretRef(KEY),
    capabilities: OPENAI_CHAT_DESCRIPTOR.defaultCapabilities,
    contextWindow: 128000,
    adapterVersion: OPENAI_CHAT_ADAPTER_VERSION
  })
  assert.equal(targetFingerprint, digestOf({ v: 1, target: fields }))
  assert.equal(Object.isFrozen(target) && Object.isFrozen(target.capabilities), true)
  assert.throws(() => {
    ;(target as any).model = 'other'
  }, TypeError)
})

runCase('the credential never appears in the identity (property over random keys)', () => {
  const rand = prng(7)
  for (let i = 0; i < 300; i += 1) {
    const key = `sk-${Math.floor(rand() * 1e12).toString(36)}-${Math.floor(rand() * 1e12).toString(36)}`
    const json = canonicalJson(resolveTargetIdentity(item({ apiKey: key }), chatRegistry()))
    assert.equal(json.includes(key), false)
    assert.equal(json.includes(key.slice(3, 11)), false)
  }
})

runCase('first-party hosts, gateways and custom endpoints resolve provider and dialect', () => {
  const registry = chatRegistry()
  const cases: Array<[string | undefined, string, string]> = [
    [undefined, 'openai', 'none'],
    ['https://openrouter.ai/api/v1', 'openrouter', 'openrouter'],
    ['https://api.deepseek.com', 'deepseek', 'deepseek'],
    ['https://api.moonshot.cn/v1', 'moonshot', 'kimi'],
    ['https://open.bigmodel.cn/api/paas/v4', 'zhipu', 'glm'],
    ['https://my-proxy.example.com/v1', 'custom', 'none']
  ]
  for (const [baseUrl, provider, dialect] of cases) {
    const target = resolveTargetIdentity(item({ baseUrl }), registry)
    assert.equal(target.provider, provider, String(baseUrl))
    assert.equal(target.dialect, dialect, String(baseUrl))
    assert.equal('baseUrl' in target, baseUrl !== undefined)
  }
  const explicit = resolveTargetIdentity(item({ baseUrl: 'https://my-proxy.example.com', provider: 'DeepSeek', dialect: 'deepseek' }), registry)
  assert.equal(explicit.provider, 'deepseek')
  assert.equal(explicit.dialect, 'deepseek')
})

runCase('fingerprint changes with every identity field and ignores display-only fields', () => {
  const registry = chatRegistry()
  registry.register(testDescriptor())
  const base = resolveTargetIdentity(item(), registry).targetFingerprint
  const sensitive: Array<[string, Partial<ModelDefinition>]> = [
    ['apiType', { apiType: 'openai-responses' }],
    ['provider', { provider: 'acme' }],
    ['model', { model: 'gpt-4o-mini' }],
    ['id', { id: 'm-other' }],
    ['baseUrl', { baseUrl: 'https://api.openai.com/v2' }],
    ['dialect', { dialect: 'kimi' }],
    ['apiKey', { apiKey: `${KEY}x` }],
    ['capability override', { capabilities: { midHistorySystem: 'forbidden' } }],
    // the section itself is fingerprinted (it decides what each call sends)
    ['reasoning section', { reasoning: { efforts: { low: 'low', high: 'high' }, defaultEffort: 'high' } }],
    ['reasoning default', { reasoning: { efforts: { low: 'low', high: 'high' }, defaultEffort: 'low' } }],
    ['reasoning off level', { reasoning: { efforts: { off: null, low: 'low', high: 'high' }, defaultEffort: 'high' } }],
    ['maxTokens', { maxTokens: 64000 }],
    ['maxOutputTokens', { maxOutputTokens: 4096 }],
    ['requestParameters', { requestParameters: { top_p: 0.5 } }]
  ]
  const seen = new Set([base])
  for (const [label, patch] of sensitive) {
    const fingerprint = resolveTargetIdentity(item(patch), registry).targetFingerprint
    assert.notEqual(fingerprint, base, label)
    seen.add(fingerprint)
  }
  assert.equal(seen.size, sensitive.length + 1, 'every sensitive field yields a distinct fingerprint')
  const insensitive: Array<[string, Partial<ModelDefinition>]> = [
    ['name', { name: 'Renamed' }],
    ['trailing slash', { baseUrl: 'https://api.openai.com/v1/' }],
    ['explicit inferred provider', { provider: 'openai' }],
    ['empty requestParameters', { requestParameters: {} }],
    ['invalid capability override', { capabilities: { midHistorySystem: 'maybe' as any, bogus: 'allowed' } as any }],
    // fields a definition no longer has are not read: 2.0.0 structured output (every decision is one plain tool call),
    // the stored probe result (settings normalization turned it into switches) and removed switches
    ['2.0.0 structured output', leftover({ structuredOutputMode: 'on', supportsStructuredOutput: true, supportsObjectToolChoice: true })],
    ['stored probe result', leftover({ profile: { imageInputs: true, reasoningOutputs: true, encryptedReasoning: false } })],
    ['removed switches', leftover({ capabilities: { thinking: 'required', structuredJsonSchema: 'allowed', forcedToolChoice: 'allowed', sampling: 'forbidden' } })],
    ['unusable reasoning section', { reasoning: { efforts: {}, defaultEffort: 'high' } as any }]
  ]
  for (const [label, patch] of insensitive) {
    assert.equal(resolveTargetIdentity(item(patch), registry).targetFingerprint, base, label)
  }
  // display names of levels are display only: a section with them is the same target as the section without them
  const section = { efforts: { off: null, low: 'low', high: 'high' }, defaultEffort: 'high' } as const
  const unnamed = resolveTargetIdentity(item({ reasoning: section }), registry)
  for (const names of [{ high: 'Ultra' }, { off: 'Instant', low: 'Lite', high: 'Deep' }, { high: ' bad' }, { medium: 'Mid' }]) {
    const named = resolveTargetIdentity(item({ reasoning: { ...section, names } as ModelDefinition['reasoning'] }), registry)
    assert.equal(named.targetFingerprint, unnamed.targetFingerprint, JSON.stringify(names))
    assert.deepEqual(named.reasoning, unnamed.reasoning, JSON.stringify(names))
    assert.equal('names' in (named.reasoning as object), false, JSON.stringify(names))
  }
  const ordered = resolveTargetIdentity(item({ requestParameters: { top_p: 0.5, seed: 1 } }), registry)
  const reordered = resolveTargetIdentity(item({ requestParameters: { seed: 1, top_p: 0.5 } }), registry)
  assert.equal(ordered.targetFingerprint, reordered.targetFingerprint)
  assert.equal(ordered.requestParametersDigest, digestOf({ seed: 1, top_p: 0.5 }))
  const versioned = new ProviderRegistry()
  versioned.register({ ...OPENAI_CHAT_DESCRIPTOR, adapterVersion: `${OPENAI_CHAT_DESCRIPTOR.adapterVersion}-next` })
  assert.notEqual(resolveTargetIdentity(item(), versioned).targetFingerprint, base, 'adapterVersion')
})

runCase('context window and output cap fall back exactly like the pre-boundary binding', () => {
  const registry = chatRegistry()
  assert.equal(resolveTargetIdentity(item({ maxTokens: undefined as any }), registry).contextWindow, DEFAULT_MODEL_MAX_TOKENS)
  assert.equal(resolveTargetIdentity(item({ maxTokens: 0 }), registry).contextWindow, DEFAULT_MODEL_MAX_TOKENS)
  assert.equal(resolveTargetIdentity(item({ maxTokens: Number.NaN }), registry).contextWindow, DEFAULT_MODEL_MAX_TOKENS)
  assert.equal(resolveTargetIdentity(item({ maxTokens: 1 }), registry).contextWindow, 1)
  for (const bad of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 2, '4096' as any]) {
    assert.equal('maxOutputTokens' in resolveTargetIdentity(item({ maxOutputTokens: bad }), registry), false, String(bad))
  }
  assert.equal(resolveTargetIdentity(item({ maxOutputTokens: 1 }), registry).maxOutputTokens, 1)
})

runCase('resolution fails closed instead of serving a definition through another adapter', () => {
  const registry = chatRegistry()
  expectTargetError(() => resolveTargetIdentity(item({ apiType: 'gemini' as any }), registry), 'invalid_definition')
  expectTargetError(() => resolveTargetIdentity(item({ apiType: 'openai-responses' }), registry), 'unregistered_api')
  expectTargetError(() => resolveTargetIdentity(item({ apiType: 'anthropic-messages' }), registry), 'unregistered_api')
  expectTargetError(() => resolveTargetIdentity(item({ apiKey: undefined }), registry), 'missing_credential')
  expectTargetError(() => resolveTargetIdentity(item({ apiKey: '' }), registry), 'missing_credential')
  expectTargetError(() => resolveTargetIdentity(item({ model: '  ' }), registry), 'invalid_definition')
  expectTargetError(() => resolveTargetIdentity(item({ id: '' }), registry), 'invalid_definition')
  expectTargetError(() => resolveTargetIdentity(item(), new ProviderRegistry()), 'unregistered_api')
  // a legacy item without apiType is openai-chat
  const legacy = item()
  delete (legacy as any).apiType
  assert.equal(resolveTargetIdentity(legacy, registry).apiType, 'openai-chat')
  assert.throws(
    () => resolveTargetIdentity(item({ apiKey: '' }), registry, 'action'),
    (error: unknown) =>
      error instanceof ModelTargetError &&
      canonicalJson(error.details) === canonicalJson({ role: 'action', modelItemId: 'm-main' }) &&
      !error.message.includes(KEY)
  )
})

runCase('capability precedence: user switch > API default; the reasoning section is carried, not a capability; removed fields are not read', () => {
  const defaults = OPENAI_CHAT_DESCRIPTOR.defaultCapabilities
  assert.deepEqual(resolveCapabilities(item(), defaults), defaults)
  assert.deepEqual(Object.keys(defaults), [...MODEL_CAPABILITY_NAMES])
  // 2.0.0 structured flags, stored probe results and removed switches are not read (settings normalization removed
  // them; the probe result became switches)
  const leftovers = [
    { structuredOutputMode: 'on', supportsStructuredOutput: true, supportsObjectToolChoice: true },
    { profile: {} },
    { profile: { imageInputs: true } },
    { profile: { imageInputs: false, ok: false } },
    { profile: { reasoningOutputs: true, encryptedReasoning: false, reasoningSummaries: true } },
    { capabilities: { thinking: 'required', structuredJsonSchema: 'allowed', forcedToolChoice: 'allowed', sampling: 'forbidden' } },
    { capabilities: { reasoningSummary: 'allowed' } }
  ]
  for (const fields of leftovers) {
    assert.deepEqual(resolveCapabilities(item(leftover(fields)), defaults), defaults, JSON.stringify(fields))
  }
  const overridden = resolveCapabilities(
    item(
      leftover({
        supportsStructuredOutput: true,
        profile: { imageInputs: true },
        capabilities: { structuredJsonSchema: 'forbidden', imageInput: 'unknown', midHistorySystem: 'forbidden', sampling: 'forbidden', thinking: 'required' }
      })
    ),
    defaults
  )
  assert.equal(overridden.imageInput, 'unknown')
  assert.equal(overridden.midHistorySystem, 'forbidden')
  assert.deepEqual(Object.keys(overridden), [...MODEL_CAPABILITY_NAMES], 'only current capabilities, in canonical order')
  // whether a model thinks is its reasoning section (carried on the target in stored form), never a capability
  const registry = chatRegistry()
  const withSection = (reasoning: unknown) =>
    resolveTargetIdentity(item({ reasoning: reasoning as ModelDefinition['reasoning'] }), registry)
  for (const section of [
    { efforts: { off: null, high: 'high' }, defaultEffort: 'high' },
    { efforts: { off: 'none', high: 'high' }, defaultEffort: 'off' },
    { efforts: { low: 'low', high: 'high' }, defaultEffort: 'high' }
  ]) {
    const target = withSection(section)
    assert.deepEqual(target.reasoning, section, JSON.stringify(section))
    assert.deepEqual(target.capabilities, defaults, 'a section changes no capability')
    assert.equal(Object.isFrozen(target.reasoning), true)
  }
  // a section with nothing usable left is no section (a token budget is Anthropic-only)
  for (const unusable of [{ efforts: {}, defaultEffort: 'high' }, { efforts: { high: 8000 }, defaultEffort: 'high' }, 'high']) {
    assert.equal('reasoning' in withSection(unusable), false, JSON.stringify(unusable))
  }
  const polluted = Object.create({ midHistorySystem: 'forbidden' })
  assert.equal(resolveCapabilities(item({ capabilities: polluted }), defaults).midHistorySystem, 'allowed')
})

runCase('dialect defaults sit between the API defaults and the user switches; other APIs are unaffected', () => {
  const registry = chatRegistry()
  const chat = OPENAI_CHAT_DESCRIPTOR.defaultCapabilities
  const cases: Array<[string | undefined, string, string]> = [
    ['https://api.deepseek.com', 'deepseek', 'allowed'],
    ['https://api.moonshot.cn/v1', 'kimi', 'allowed'],
    ['https://open.bigmodel.cn/api/paas/v4', 'glm', 'allowed'],
    ['https://openrouter.ai/api/v1', 'openrouter', 'allowed'],
    ['https://my-proxy.example.com/v1', 'none', 'unknown'],
    [undefined, 'none', 'unknown']
  ]
  for (const [baseUrl, dialect, replay] of cases) {
    const target = resolveTargetIdentity(item({ baseUrl }), registry)
    assert.equal(target.dialect, dialect, String(baseUrl))
    assert.equal(target.capabilities.nativeReasoningReplay, replay, String(baseUrl))
    // only the documented replay default moves
    assert.deepEqual({ ...target.capabilities, nativeReasoningReplay: chat.nativeReasoningReplay }, chat, String(baseUrl))
  }
  const deepseek = (overrides: Partial<ModelDefinition> = {}) =>
    resolveTargetIdentity(item({ baseUrl: 'https://api.deepseek.com', ...overrides }), registry).capabilities
  // an explicit dialect on a custom host gets that dialect's defaults; an explicit `none` drops them
  assert.equal(resolveTargetIdentity(item({ baseUrl: 'https://proxy.example', dialect: 'glm' }), registry).capabilities.nativeReasoningReplay, 'allowed')
  assert.equal(deepseek({ dialect: 'none' }).nativeReasoningReplay, 'unknown')
  // user switches win over dialect defaults; a stored probe result and removed switches are not read; a reasoning
  // section changes no capability
  assert.equal(deepseek({ capabilities: { nativeReasoningReplay: 'forbidden' } }).nativeReasoningReplay, 'forbidden')
  assert.equal(deepseek(leftover({ profile: { encryptedReasoning: false } })).nativeReasoningReplay, 'allowed')
  assert.deepEqual(deepseek(leftover({ capabilities: { thinking: 'allowed', sampling: 'forbidden' }, profile: { reasoningOutputs: true } })), deepseek())
  assert.deepEqual(deepseek({ reasoning: { efforts: { off: null, high: 'high' }, defaultEffort: 'high' } }), deepseek())
  // no layer: the API defaults object itself
  assert.equal(capabilityDefaultsFor(OPENAI_CHAT_DESCRIPTOR, 'none'), chat)
  assert.equal(capabilityDefaultsFor({ defaultCapabilities: chat }, 'deepseek'), chat)
  assert.deepEqual(capabilityDefaultsFor(OPENAI_CHAT_DESCRIPTOR, 'kimi'), { ...chat, nativeReasoningReplay: 'allowed' })

  // dialects never apply to other API types, even when their descriptor declares a layer
  const anthropic = new ProviderRegistry()
  anthropic.register(testDescriptor({ apiType: 'anthropic-messages', dialectCapabilities: { openrouter: { midHistorySystem: 'forbidden' }, none: {} } }))
  const onGateway = resolveTargetIdentity(item({ apiType: 'anthropic-messages', baseUrl: 'https://openrouter.ai/api/v1', dialect: 'openrouter' }), anthropic)
  assert.equal(onGateway.dialect, 'none')
  assert.deepEqual(onGateway.capabilities, allCapabilities('unknown'))

  // the layer is part of the validated snapshot: read once, frozen, exposed on the admitted registration
  let reads = 0
  const shifting = {
    ...OPENAI_CHAT_REGISTRATION,
    get dialectCapabilities() {
      reads += 1
      return reads === 1 ? { deepseek: { midHistorySystem: 'forbidden' } } : { deepseek: { midHistorySystem: 'yes' } }
    }
  } as unknown as ProviderRegistrationV1
  const admitted = createProviderRegistrationRegistry([shifting])
  const snapshot = admitted.snapshotFor('openai-chat')
  assert.equal(reads, 1)
  assert.deepEqual(snapshot?.dialectCapabilities, { deepseek: { midHistorySystem: 'forbidden' } })
  assert.ok(Object.isFrozen(snapshot?.dialectCapabilities) && Object.isFrozen(snapshot?.dialectCapabilities.deepseek))
  assert.equal(admitted.get('openai-chat')?.dialectCapabilities, snapshot?.dialectCapabilities)
  assert.equal(resolveTargetIdentity(item({ baseUrl: 'https://api.deepseek.com' }), admitted).capabilities.midHistorySystem, 'forbidden')
  const plain = new ProviderRegistry()
  plain.register(testDescriptor())
  assert.deepEqual(plain.snapshotFor('openai-responses')?.dialectCapabilities, {}, 'no layer declared: an empty table')
})

runCase('provider registry lifecycle: no duplicates, handles remove only their own registration, dispose once', () => {
  const registry = new ProviderRegistry()
  let disposed = 0
  const first = registry.register({ ...OPENAI_CHAT_DESCRIPTOR, dispose: () => (disposed += 1) })
  assert.throws(
    () => registry.register(OPENAI_CHAT_DESCRIPTOR),
    (error: unknown) => error instanceof ProviderRegistrationError && error.code === 'duplicate_registration'
  )
  first()
  first()
  assert.equal(disposed, 1)
  assert.equal(registry.has('openai-chat'), false)
  const second = registry.register(OPENAI_CHAT_DESCRIPTOR)
  first()
  assert.equal(registry.has('openai-chat'), true, 'a stale handle cannot evict a newer registration')
  assert.equal(disposed, 1)
  second()
  assert.equal(registry.has('openai-chat'), false)

  const order: string[] = []
  registry.register(testDescriptor({ apiType: 'anthropic-messages', dispose: () => order.push('anthropic') }))
  registry.register({ ...OPENAI_CHAT_DESCRIPTOR, dispose: () => { order.push('chat'); throw new Error('dispose failed') } })
  registry.register(testDescriptor({ dispose: () => order.push('responses') }))
  assert.deepEqual(registry.apiTypes(), ['openai-chat', 'openai-responses', 'anthropic-messages'])
  assert.throws(() => registry.clear(), /dispose failed/)
  assert.deepEqual(order.sort(), ['anthropic', 'chat', 'responses'])
  assert.deepEqual(registry.apiTypes(), [])
})

runCase('descriptor validation rejects incomplete or unknown capability tables', () => {
  const registry = new ProviderRegistry()
  const invalid = (descriptor: unknown, label: string) =>
    assert.throws(
      () => registry.register(descriptor as ProviderDescriptorV1),
      (error: unknown) => error instanceof ProviderRegistrationError && error.code === 'invalid_descriptor',
      label
    )
  const { midHistorySystem: _midHistorySystem, ...missing } = OPENAI_CHAT_DESCRIPTOR.defaultCapabilities
  invalid(null, 'null')
  invalid({ ...OPENAI_CHAT_DESCRIPTOR, v: 2 }, 'version')
  invalid({ ...OPENAI_CHAT_DESCRIPTOR, apiType: 'gemini' }, 'apiType')
  invalid({ ...OPENAI_CHAT_DESCRIPTOR, adapterVersion: ' ' }, 'adapterVersion')
  invalid({ ...OPENAI_CHAT_DESCRIPTOR, dispose: 'no' }, 'dispose')
  invalid({ ...OPENAI_CHAT_DESCRIPTOR, defaultCapabilities: missing }, 'missing capability')
  invalid({ ...OPENAI_CHAT_DESCRIPTOR, defaultCapabilities: { ...OPENAI_CHAT_DESCRIPTOR.defaultCapabilities, midHistorySystem: 'yes' } }, 'state')
  invalid({ ...OPENAI_CHAT_DESCRIPTOR, defaultCapabilities: { ...OPENAI_CHAT_DESCRIPTOR.defaultCapabilities, extra: 'allowed' } }, 'extra')
  // a removed capability is an unknown one
  for (const removed of ['thinking', 'structuredJsonSchema', 'forcedToolChoice', 'sampling']) {
    invalid({ ...OPENAI_CHAT_DESCRIPTOR, defaultCapabilities: { ...OPENAI_CHAT_DESCRIPTOR.defaultCapabilities, [removed]: 'allowed' } }, removed)
  }
  invalid({ ...OPENAI_CHAT_DESCRIPTOR, defaultCapabilities: Object.create(OPENAI_CHAT_DESCRIPTOR.defaultCapabilities) }, 'inherited')
  for (const [label, layer] of [
    ['dialect table null', null],
    ['dialect table string', 'deepseek'],
    ['dialect table array', [{ nativeReasoningReplay: 'allowed' }]],
    // non-objects without own keys: rejected by shape, not by an unknown key
    ['dialect table empty array', []],
    ['dialect table boolean', true],
    ['dialect table number', 5],
    ['dialect layer empty array', { deepseek: [] }],
    ['dialect layer boolean', { deepseek: true }],
    ['unknown dialect', { gemini: { nativeReasoningReplay: 'allowed' } }],
    ['dialect layer null', { deepseek: null }],
    ['dialect layer array', { deepseek: ['allowed'] }],
    ['dialect layer capability', { deepseek: { extra: 'allowed' } }],
    ['dialect layer removed capability', { deepseek: { forcedToolChoice: 'allowed' } }],
    ['dialect layer state', { deepseek: { midHistorySystem: 'yes' } }],
    ['dialect layer undefined state', { deepseek: { midHistorySystem: undefined } }]
  ] as Array<[string, unknown]>) {
    invalid({ ...OPENAI_CHAT_DESCRIPTOR, dialectCapabilities: layer }, label)
  }
  assert.deepEqual(registry.apiTypes(), [])
})

runCase('mutating a descriptor after registration cannot change resolved identities', () => {
  const descriptor = JSON.parse(JSON.stringify(OPENAI_CHAT_DESCRIPTOR)) as any
  const registry = new ProviderRegistry()
  registry.register(descriptor)
  const before = resolveTargetIdentity(item(), registry)
  descriptor.adapterVersion = 'tampered'
  descriptor.defaultCapabilities.midHistorySystem = 'forbidden'
  const after = resolveTargetIdentity(item(), registry)
  assert.equal(after.targetFingerprint, before.targetFingerprint)
  assert.equal(after.capabilities.midHistorySystem, 'allowed')
})

runCase('adapter registrations: every behaviour member is required, then frozen and bound at registration', () => {
  const registry = createProviderRegistrationRegistry([OPENAI_CHAT_REGISTRATION])
  const admitted = registry.get('openai-chat') as ProviderRegistrationV1
  assert.notEqual(admitted, OPENAI_CHAT_REGISTRATION)
  assert.ok(Object.isFrozen(admitted))
  assert.ok(Object.isFrozen(admitted.defaultCapabilities))
  assert.equal(admitted.adapterVersion, OPENAI_CHAT_ADAPTER_VERSION)
  assert.deepEqual(
    [...PROVIDER_REGISTRATION_METHODS].sort(),
    [
      'assembleResponse',
      'buildRequest',
      'classifyError',
      'createTransport',
      'decodeStream',
      'invokeDecision',
      'projectReplay',
      'validateCapabilities'
    ],
    'every behaviour member of ProviderRegistrationV1 is required (the adapter, not the library, builds the client)'
  )
  for (const method of PROVIDER_REGISTRATION_METHODS) assert.equal(typeof admitted[method], 'function', method)
  assert.equal(resolveTargetIdentity(item(), registry).adapterVersion, OPENAI_CHAT_ADAPTER_VERSION, 'resolution works on it')

  const empty = createProviderRegistrationRegistry()
  for (const method of PROVIDER_REGISTRATION_METHODS) {
    for (const value of [undefined, 'not a function', null]) {
      assert.throws(
        () => empty.register({ ...OPENAI_CHAT_REGISTRATION, [method]: value } as unknown as ProviderRegistrationV1),
        (error: unknown) => error instanceof ProviderRegistrationError && error.code === 'invalid_registration',
        `${method}=${String(value)}`
      )
    }
  }
  assert.throws(
    () => empty.register({ ...OPENAI_CHAT_REGISTRATION, v: 2 } as unknown as ProviderRegistrationV1),
    (error: unknown) => error instanceof ProviderRegistrationError && error.code === 'invalid_descriptor',
    'descriptor checks run first'
  )
  assert.deepEqual(empty.apiTypes(), [])

  // methods stay bound to the registered object; replacing them on it afterwards changes nothing
  class Adapter {
    readonly v = 1 as const
    readonly apiType = 'openai-chat' as const
    readonly adapterVersion = 'openai-chat/test'
    readonly defaultCapabilities = OPENAI_CHAT_DESCRIPTOR.defaultCapabilities
    disposed = 0
    readonly label = 'bound'
    validateCapabilities() {
      return []
    }
    createTransport = OPENAI_CHAT_REGISTRATION.createTransport
    buildRequest = OPENAI_CHAT_REGISTRATION.buildRequest
    decodeStream = OPENAI_CHAT_REGISTRATION.decodeStream
    assembleResponse = OPENAI_CHAT_REGISTRATION.assembleResponse
    invokeDecision = OPENAI_CHAT_REGISTRATION.invokeDecision
    projectReplay = OPENAI_CHAT_REGISTRATION.projectReplay
    classifyError() {
      return { kind: 'unknown' as const, retryable: false, safety: 'safe' as const, stage: 'pre-request' as const, code: this.label }
    }
    dispose() {
      this.disposed += 1
    }
  }
  const adapter = new Adapter()
  const own = createProviderRegistrationRegistry()
  const remove = own.register(adapter as unknown as ProviderRegistrationV1)
  const registered = own.get('openai-chat') as ProviderRegistrationV1
  const { classifyError } = registered
  let detachedCode: unknown
  assert.doesNotThrow(() => {
    detachedCode = classifyError(new Error('x'), { stage: 'pre-request', aborted: false }).code
  }, 'a detached call keeps `this`')
  assert.equal(detachedCode, 'bound')
  ;(adapter as any).classifyError = () => ({ kind: 'auth', retryable: false, safety: 'safe', stage: 'pre-request', code: 'swapped' })
  assert.equal(registered.classifyError(new Error('x'), { stage: 'pre-request', aborted: false }).code, 'bound')
  assert.throws(() => {
    ;(registered as any).classifyError = null
  }, TypeError)
  remove()
  remove()
  assert.equal(adapter.disposed, 1, 'dispose is bound and runs once')

  // descriptor fields come from the validated snapshot: a getter-backed registration cannot answer differently later
  let versionReads = 0
  let capabilityReads = 0
  const shifting = {
    ...OPENAI_CHAT_REGISTRATION,
    get adapterVersion() {
      versionReads += 1
      // valid on the first read only: a validator that reads twice would store an unvalidated value
      return versionReads === 1 ? 'openai-chat/first' : 42
    },
    get defaultCapabilities() {
      capabilityReads += 1
      return capabilityReads === 1
        ? OPENAI_CHAT_DESCRIPTOR.defaultCapabilities
        : { ...OPENAI_CHAT_DESCRIPTOR.defaultCapabilities, midHistorySystem: 'forbidden' }
    }
  } as unknown as ProviderRegistrationV1
  let shiftingRegistry = createProviderRegistrationRegistry()
  assert.doesNotThrow(() => {
    shiftingRegistry = createProviderRegistrationRegistry([shifting])
  }, 'the value read once is the value validated')
  const admittedShifting = shiftingRegistry.get('openai-chat') as ProviderRegistrationV1
  const snapshot = shiftingRegistry.snapshotFor('openai-chat')
  assert.equal(snapshot?.adapterVersion, 'openai-chat/first')
  assert.equal(admittedShifting.adapterVersion, 'openai-chat/first')
  assert.equal(admittedShifting.defaultCapabilities.midHistorySystem, 'allowed')
  assert.equal(admittedShifting.defaultCapabilities, snapshot?.defaultCapabilities)
  assert.equal(admittedShifting.adapterVersion, 'openai-chat/first', 'stable on every read')
  assert.deepEqual([versionReads, capabilityReads], [1, 1], 'each descriptor field is read once')

  // admission refuses a dispose that is not a function (register() also refuses it earlier, at the descriptor check)
  const validSnapshot = createProviderRegistrationRegistry([OPENAI_CHAT_REGISTRATION]).snapshotFor('openai-chat')
  assert.ok(validSnapshot)
  assert.throws(
    () => admitProviderRegistration({ ...OPENAI_CHAT_REGISTRATION, dispose: 'nope' } as unknown as ProviderRegistrationV1, validSnapshot),
    (error: unknown) => error instanceof ProviderRegistrationError && error.code === 'invalid_registration'
  )
  assert.equal(admitProviderRegistration(OPENAI_CHAT_REGISTRATION, validSnapshot).dispose, undefined, 'no dispose is invented')
  // dispose is the only optional member; a member a registration no longer has (the model probe, structured
  // invocation) is not carried onto the admitted registration
  assert.deepEqual([...OPTIONAL_PROVIDER_REGISTRATION_METHODS], ['dispose'])
  const outdated = { ...OPENAI_CHAT_REGISTRATION, probeEvidence: () => Promise.resolve({}), invokeStructured: () => Promise.resolve({}) }
  const admittedOutdated = admitProviderRegistration(outdated as unknown as ProviderRegistrationV1, validSnapshot)
  assert.equal('probeEvidence' in admittedOutdated, false)
  assert.equal('invokeStructured' in admittedOutdated, false)
  assert.deepEqual(
    Object.keys(admittedOutdated).sort(),
    ['adapterVersion', 'apiType', 'defaultCapabilities', 'dialectCapabilities', 'v', ...PROVIDER_REGISTRATION_METHODS].sort()
  )
})

runCase('resolution is pure: frozen inputs, identical output, no input mutation', () => {
  const registry = chatRegistry()
  const input = deepFreeze(
    item({
      capabilities: { midHistorySystem: 'forbidden' },
      requestParameters: { top_p: 0.1 },
      reasoning: { efforts: { off: null, high: 'high' }, defaultEffort: 'high' }
    })
  )
  const before = JSON.stringify(input)
  const a = resolveTargetIdentity(input, registry)
  const b = resolveTargetIdentity(input, registry)
  assert.equal(JSON.stringify(input), before)
  assert.deepEqual(a, b)
  assert.notEqual(a, b)
})

// ---- Legacy binding oracle: the role/temperature/flag logic of AgentService_v2.buildModelBindingFromProfileId at
// d568392 (lines 1124-1238), reduced to observable values. It was checked against the real method
// before that method was rewritten; this spec keeps it so the parity proof survives the rewrite.
export interface LegacyBinding {
  models: Record<ModelRole, { itemId: string; temperature: number }>
  structured: Record<'action' | 'thinking' | 'compaction', boolean>
  objectToolChoice: Record<'action' | 'thinking' | 'compaction', boolean>
  image: boolean
  globalMaxTokens: number
  thinkingMaxTokens: number
  compactionMaxTokens: number
}

/** d568392 computeReadFileSupport (AgentHelper/utils/model_config.ts), verbatim */
function computeReadFileSupport(...profiles: Array<StoredModelV2['profile'] | undefined>): { image: boolean } {
  const image = profiles
    .filter((profile) => profile !== undefined)
    .every((profile) => profile?.imageInputs === true)
  return { image }
}

export function legacyBinding(profile: ModelProfile, items: StoredModelV2[]): LegacyBinding | null {
  const globalItem = items.find((m) => m.id === profile.globalModelId)
  if (!globalItem || !globalItem.apiKey) return null
  const actionItem = profile.actionModelId ? items.find((m) => m.id === profile.actionModelId) : undefined
  const thinkingItem = profile.thinkingModelId ? items.find((m) => m.id === profile.thinkingModelId) : undefined
  const compactionItem = profile.compactionModelId ? items.find((m) => m.id === profile.compactionModelId) : undefined
  const model = { itemId: globalItem.id, temperature: 0.7 }
  const actionModel = actionItem?.apiKey ? { itemId: actionItem.id, temperature: 0.1 } : model
  const thinkingModel = thinkingItem?.apiKey ? { itemId: thinkingItem.id, temperature: 0.2 } : model
  const compactionModel = compactionItem?.apiKey
    ? { itemId: compactionItem.id, temperature: 0.2 }
    : thinkingItem?.apiKey
      ? thinkingModel
      : model
  const flag = (key: 'supportsStructuredOutput' | 'supportsObjectToolChoice') => ({
    action: actionItem?.apiKey ? actionItem[key] === true : globalItem[key] === true,
    thinking: thinkingItem?.apiKey ? thinkingItem[key] === true : globalItem[key] === true,
    compaction: compactionItem?.apiKey
      ? compactionItem[key] === true
      : thinkingItem?.apiKey
        ? thinkingItem[key] === true
        : globalItem[key] === true
  })
  const image = computeReadFileSupport(
    globalItem.profile,
    actionItem?.apiKey ? actionItem.profile : undefined,
    thinkingItem?.apiKey ? thinkingItem.profile : undefined,
    compactionItem?.apiKey ? compactionItem.profile : undefined
  ).image
  const tokens = (value: unknown, fallback: number) => (typeof value === 'number' ? value : fallback)
  const globalMaxTokens = tokens(globalItem.maxTokens, 200000)
  const thinkingMaxTokens = tokens(thinkingItem?.maxTokens, globalMaxTokens)
  return {
    models: { main: model, action: actionModel, thinking: thinkingModel, compaction: compactionModel },
    structured: flag('supportsStructuredOutput'),
    objectToolChoice: flag('supportsObjectToolChoice'),
    image,
    globalMaxTokens,
    thinkingMaxTokens,
    compactionMaxTokens: tokens(compactionItem?.maxTokens, thinkingMaxTokens)
  }
}

export function randomProfileWorld(rand: () => number): { profile: ModelProfile; items: StoredModelV2[] } {
  const pick = <T>(values: readonly T[]): T => values[Math.floor(rand() * values.length)]
  const ids = ['g', 'a', 'b', 'c', 'd']
  const items: StoredModelV2[] = ids
    .filter(() => rand() < 0.85)
    .map((id) =>
      storedV2({
        id,
        model: `model-${id}`,
        apiKey: pick([`key-${id}`, `key-${id}`, `key-${id}`, '', undefined]),
        maxTokens: pick([8000, 32000, 128000, 200000]),
        supportsStructuredOutput: rand() < 0.5,
        supportsObjectToolChoice: rand() < 0.5,
        profile: pick([undefined, {}, { imageInputs: true }, { imageInputs: true }, { imageInputs: false }])
      })
    )
  const optional = () => pick([undefined, undefined, 'g', 'a', 'b', 'c', 'd', 'missing'])
  return {
    profile: {
      id: 'p',
      name: 'P',
      kind: 'composable',
      globalModelId: pick(['g', 'g', 'g', 'a', 'missing']),
      actionModelId: optional(),
      thinkingModelId: optional(),
      compactionModelId: optional()
    },
    items
  }
}

/**
 * A 2.0.0 stored model after the model part of settings normalization (migrations.ts normalizeModelItem): its probe
 * result becomes switches, and the fields the current definition does not have (structured output, the probe result)
 * are removed.
 */
function upgraded(stored: StoredModelV2): ModelDefinition {
  const switches = capabilitySwitchesV8(stored, normalizeModelCapabilityOverrides(stored.capabilities))
  const definition: ModelDefinition = { ...withoutPreV8ModelFields(stored), capabilities: switches }
  for (const field of ['structuredOutputMode', 'supportsStructuredOutput', 'supportsObjectToolChoice', 'profile']) {
    assert.equal(field in definition, false, field)
  }
  return definition
}

/** The decision call site each role answers (callPolicy CALL_SITE_SPECS), so the differential covers one per role. */
const DECISION_SITE_OF_ROLE: Record<ModelRole, CallSite> = {
  main: 'terminal_command_draft',
  action: 'action_write_stdin',
  thinking: 'guard_task_completion',
  compaction: 'compaction'
}

runCase('differential vs legacy binding: backing model, image support; no temperature, decisions are plain tools (3000 worlds)', () => {
  const registry = chatRegistry()
  const rand = prng(20261019)
  let resolved = 0
  let thinkingTokenQuirks = 0
  let structuredDecisionRoles = 0
  for (let i = 0; i < 3000; i += 1) {
    const { profile, items: stored } = randomProfileWorld(rand)
    const legacy = legacyBinding(profile, stored)
    // targets resolve the models as settings normalization stores them: the probe result became the image switch
    const items = stored.map(upgraded)
    let targets: ProfileTargets
    try {
      targets = resolveProfileTargets(profile, items, registry)
    } catch (error) {
      assert.ok(error instanceof ModelTargetError, String(error))
      assert.equal(legacy, null, `world ${i}: legacy bound a profile the registry rejected (${(error as Error).message})`)
      continue
    }
    assert.notEqual(legacy, null, `world ${i}: registry bound a profile the legacy binding rejected`)
    resolved += 1
    for (const role of MODEL_ROLES) {
      const entry = targets[role]
      assert.equal(entry.role, role)
      assert.equal(entry.target.modelItemId, legacy!.models[role].itemId, `world ${i} ${role} backing item`)
      assert.equal(entry.definition.id, entry.target.modelItemId)
    }
    // Intended change: 2.0.0 asked a role whose model had a structured flag for JSON-schema output or a forced tool;
    // every decision is now one plain tool call, whatever the flags were
    for (const role of ['action', 'thinking', 'compaction'] as const) {
      if (legacy!.structured[role] || legacy!.objectToolChoice[role]) structuredDecisionRoles += 1
    }
    for (const role of MODEL_ROLES) {
      const callSite = DECISION_SITE_OF_ROLE[role]
      assert.equal(CALL_SITE_SPECS[callSite].kind, 'decision', callSite)
      const policy = resolveCallPolicy({ callSite, role, backingRole: targets[role].backingRole, target: targets[role].target })
      assert.equal(policy.tools, 'decision', `world ${i} ${role} decision`)
      // Intended change: 2.0.0 ran each role at its model's temperature (legacy.models[role].temperature); GyShell
      // sends no temperature of its own (only the model's request parameters can set one)
      assert.equal('temperature' in policy, false, `world ${i} ${role} temperature`)
    }
    const distinct = MODEL_ROLES.filter((role) => targets[role].backingRole === role)
    const image = distinct.every((role) => targets[role].target.capabilities.imageInput !== 'forbidden')
    assert.equal(image, legacy!.image, `world ${i} image support`)
    assert.equal(targets.main.target.contextWindow, legacy!.globalMaxTokens)
    if (targets.thinking.target.contextWindow !== legacy!.thinkingMaxTokens) thinkingTokenQuirks += 1
  }
  // P(bound) = P(main id is g|a) 0.8 * P(item present) 0.85 * P(non-empty key) 0.6 = 0.408, i.e. ~1224 of 3000.
  assert.ok(resolved > 1000 && 3000 - resolved > 1000, `both branches exercised (bound ${resolved})`)
  assert.ok(structuredDecisionRoles > 500, `the structured-flag change is exercised (${structuredDecisionRoles} roles)`)
  // Legacy quirk, deliberately not kept: thinkingMaxTokens read a thinking item's maxTokens even when that item had
  // no API key and the thinking pass ran on the main model. Targets always carry the context window of the model used.
  console.log(`INFO bound=${resolved} thinkingMaxTokensQuirk=${thinkingTokenQuirks} structuredDecisionRoles=${structuredDecisionRoles}`)
})

runCase('no call site carries a temperature on resolved roles, where 2.0.0 sent its role temperatures (0.7 / 0.1 / 0.2)', () => {
  const registry = chatRegistry()
  const rand = prng(99)
  const callSites = Object.keys(CALL_SITE_SPECS) as CallSite[]
  const legacyTemperatures = new Set<number>()
  let policies = 0
  for (let i = 0; i < 1500; i += 1) {
    const { profile, items: stored } = randomProfileWorld(rand)
    const legacy = legacyBinding(profile, stored)
    if (!legacy) continue
    const targets = resolveProfileTargets(profile, stored.map(upgraded), registry)
    for (const callSite of callSites) {
      for (const role of CALL_SITE_SPECS[callSite].roles) {
        const policy = resolveCallPolicy({ callSite, role, backingRole: targets[role].backingRole, target: targets[role].target })
        assert.equal('temperature' in policy, false, `world ${i} ${callSite} ${role}`)
        legacyTemperatures.add(legacy.models[role].temperature)
        policies += 1
      }
    }
  }
  assert.deepEqual([...legacyTemperatures].sort((a, b) => a - b), [0.1, 0.2, 0.7], 'every 2.0.0 role temperature is exercised')
  console.log(`INFO policiesWithoutTemperature=${policies}`)
})

runCase('profile targets snapshot their definitions and share identities across inheriting roles', () => {
  const registry = chatRegistry()
  const items = [item({ id: 'g' }), item({ id: 't', model: 'thinker', apiKey: 'k2' })]
  const profile: ModelProfile = { id: 'p', name: 'P', kind: 'composable', globalModelId: 'g', thinkingModelId: 't' }
  const targets = resolveProfileTargets(profile, items, registry)
  assert.equal(targets.action.target, targets.main.target)
  assert.equal(targets.action.backingRole, 'main')
  assert.equal(targets.compaction.target, targets.thinking.target)
  assert.equal(targets.compaction.backingRole, 'thinking')
  assert.equal(Object.isFrozen(targets.main.definition), true)
  items[0].model = 'mutated'
  items[0].apiKey = 'rotated'
  assert.equal(targets.main.definition.model, 'gpt-4o')
  assert.equal(targets.main.definition.apiKey, KEY)
  assert.equal(targets.main.target.model, 'gpt-4o')
  expectTargetError(
    () => resolveProfileTargets({ ...profile, thinkingModelId: 'x', actionModelId: 'r' }, [...items, item({ id: 'r', apiType: 'openai-responses' })], registry),
    'unregistered_api'
  )
  expectTargetError(() => resolveProfileTargets({ ...profile, globalModelId: 'nope' }, items, registry), 'missing_definition')
})

// API keys: the stored form is the trimmed text; a key with a character outside printable ASCII is refused
const AROUND = [' ', '\t', '\n', '\r', '\u00a0', '\ufeff', '\u2028', '\u3000']
const UNSENDABLE = ['\n', '\r', '\t', '\u0000', '\u001b', '\u007f', '\u0080', '\u00e9', '\u200b', '\u4e2d', '\ud83d\udd11']

const expectInvalidKey = (fn: () => unknown, key: string, details: Record<string, unknown> = {}): void => {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof ModelTargetError, String(error))
    assert.equal(error.code, 'invalid_credential')
    for (const [name, value] of Object.entries(details)) assert.equal((error.details as Record<string, unknown>)[name], value, name)
    assert.equal(error.message.includes(key.trim()), false, 'the key is not in the error')
    assert.equal(JSON.stringify(error.details).includes(key.trim()), false, 'the key is not in the details')
    return true
  })
}

/** A resolution that must succeed: a ModelTargetError fails the case by assertion, with its code. */
const mustResolve = <T>(fn: () => T, label: string): T => {
  try {
    return fn()
  } catch (error) {
    return assert.fail(`${label}: must resolve, threw ${error instanceof ModelTargetError ? error.code : String(error)}`)
  }
}

runCase('API keys: only whitespace is no key; a key that cannot be sent is refused; a space inside is kept', () => {
  const registry = chatRegistry()
  for (const blank of [' ', ' \t\n ', ...AROUND, AROUND.join('')]) {
    expectTargetError(() => resolveTargetIdentity(item({ apiKey: blank }), registry), 'missing_credential')
  }
  expectTargetError(() => resolveTargetIdentity(item({ apiKey: 42 as never }), registry), 'missing_credential')
  for (const bad of UNSENDABLE) {
    // at either end only a character that is not whitespace (whitespace there is removed, not refused)
    const ends = bad.trim() === bad ? [`${bad}sk-ab`, `sk-ab${bad}`] : []
    for (const key of [`sk-a${bad}b`, `sk-ab${bad}x`, ...ends]) {
      expectInvalidKey(() => resolveTargetIdentity(item({ apiKey: key }), registry, 'thinking'), key, { role: 'thinking', modelItemId: 'm-main' })
    }
  }
  expectInvalidKey(() => resolveTargetIdentity(item({ apiKey: `${KEY}\nX-Injected: yes` }), registry), KEY)
  // whitespace around the key: resolveTargetIdentity resolves stored-form definitions only (it would be sent as it is)
  for (const space of AROUND) expectInvalidKey(() => resolveTargetIdentity(item({ apiKey: `${space}${KEY}` }), registry), KEY)
  expectInvalidKey(() => resolveTargetIdentity(item({ apiKey: `${KEY}\n` }), registry), KEY)
  // every printable ASCII character can be sent, a space inside included
  const printable = Array.from({ length: 0x7e - 0x20 + 1 }, (_, index) => String.fromCharCode(0x20 + index)).join('')
  for (const key of ['my local key', `x${printable}x`, '!', '~']) {
    assert.equal(resolveTargetIdentity(item({ apiKey: key }), registry).credentialRef, secretRef(key), key)
  }
})

runCase('targets are resolved from the stored form of the key: padded and clean keys are one target, sent clean', () => {
  const registry = chatRegistry()
  const clean = resolveProfileTargets({ id: 'p', name: 'P', kind: 'global', globalModelId: 'm-main' }, [item()], registry)
  const rand = prng(0x5e7)
  for (let i = 0; i < 300; i += 1) {
    const pad = () => Array.from({ length: Math.floor(rand() * 4) }, () => AROUND[Math.floor(rand() * AROUND.length)]).join('')
    const padded = item({ apiKey: `${pad()}${KEY}${pad()}` })
    const before = JSON.stringify(padded)
    const targets = mustResolve(
      () => resolveProfileTargets({ id: 'p', name: 'P', kind: 'global', globalModelId: 'm-main' }, [padded], registry),
      `iteration ${i}`
    )
    assert.equal(targets.main.definition.apiKey, KEY, `iteration ${i}`)
    assert.equal(targets.main.target.credentialRef, secretRef(KEY))
    assert.equal(targets.main.target.targetFingerprint, clean.main.target.targetFingerprint, `iteration ${i}`)
    assert.equal(JSON.stringify(padded), before, 'the caller-owned item is not changed')
  }
  const snapshot = snapshotModelDefinition(item({ apiKey: ' \tk\n' }))
  assert.equal(snapshot.apiKey, 'k')
  assert.equal(Object.isFrozen(snapshot), true)
  const withoutKey = item()
  delete (withoutKey as any).apiKey
  assert.equal('apiKey' in snapshotModelDefinition(withoutKey), false)
  assert.equal(snapshotModelDefinition(item({ apiKey: 7 as never })).apiKey, 7 as never, 'a non-text key is left for resolution to refuse')
  // a key that cannot be sent stays as it is in the snapshot (only whitespace around it goes), and is refused
  assert.equal(snapshotModelDefinition(item({ apiKey: ' a\nb ' })).apiKey, 'a\nb')
})

runCase('roles: a key of only whitespace inherits like no key; a key that cannot be sent fails that role closed', () => {
  const registry = chatRegistry()
  const profile: ModelProfile = { id: 'p', name: 'P', kind: 'composable', globalModelId: 'g', thinkingModelId: 't', actionModelId: 'a', compactionModelId: 'c' }
  const blankRoles = [item({ id: 'g' }), item({ id: 't', apiKey: ' \n ' }), item({ id: 'a', apiKey: '\u00a0' }), item({ id: 'c', apiKey: '\t' })]
  const targets = mustResolve(() => resolveProfileTargets(profile, blankRoles, registry), 'roles with only whitespace')
  for (const role of MODEL_ROLES) {
    assert.equal(targets[role].backingRole, 'main', role)
    assert.equal(targets[role].target.modelItemId, 'g', role)
  }
  expectTargetError(() => resolveProfileTargets(profile, [item({ id: 'g', apiKey: ' \r\n' })], registry), 'missing_credential')
  for (const [role, id] of [['thinking', 't'], ['action', 'a'], ['compaction', 'c']] as const) {
    const items = [item({ id: 'g' }), item({ id, apiKey: 'sk-\nbad' })]
    expectInvalidKey(() => resolveProfileTargets(profile, items, registry), 'sk-\nbad', { role, modelItemId: id })
  }
  expectInvalidKey(() => resolveProfileTargets(profile, [item({ id: 'g', apiKey: 'sk-\u200bbad' })], registry), 'sk-\u200bbad', { role: 'main', modelItemId: 'g' })
})

runCase('the settings window reads switches and role models as calls do: shared defaults = adapter defaults, shared reading = resolved target (4000 worlds)', () => {
  const registry = createBuiltinProviderRegistry()
  // the defaults table the editor shows equals each adapter's, for every API x dialect
  for (const apiType of MODEL_API_TYPES) {
    const registration = registry.get(apiType)
    assert.ok(registration, apiType)
    for (const dialect of MODEL_DIALECT_IDS) {
      const expected = modelCapabilityDefaults(apiType, apiType === 'openai-chat' ? dialect : 'none')
      assert.deepEqual(capabilityDefaultsFor(registration, apiType === 'openai-chat' ? dialect : 'none'), expected, `${apiType}/${dialect}`)
    }
  }
  const seed = 0x5e7_71e
  const rand = prng(seed)
  const pick = <T>(values: readonly T[]): T => values[Math.floor(rand() * values.length)]
  const baseUrls = [undefined, 'https://api.openai.com/v1', 'https://api.deepseek.com', 'https://api.moonshot.ai/v1', 'https://api.z.ai/api/paas/v4', 'https://openrouter.ai/api/v1', 'https://proxy.example/v1']
  const keys = [KEY, '', '  ', undefined]
  let roleChecks = 0
  for (let i = 0; i < 4000; i += 1) {
    const definitions = Array.from({ length: 1 + Math.floor(rand() * 4) }, (_, n) => {
      const capabilities: Record<string, string> = {}
      for (const name of MODEL_CAPABILITY_NAMES) {
        if (rand() < 0.4) capabilities[name] = pick(MODEL_CAPABILITY_STATES)
      }
      return item({
        id: `m${n}`,
        apiType: pick(MODEL_API_TYPES),
        baseUrl: pick(baseUrls),
        dialect: pick([undefined, ...MODEL_DIALECT_IDS]),
        apiKey: n === 0 ? KEY : pick(keys),
        ...(rand() < 0.8 ? { capabilities: capabilities as never } : {})
      })
    })
    const label = `seed=${seed} i=${i} ${JSON.stringify(definitions.map(({ apiKey: _key, ...rest }) => rest))}`
    for (const definition of definitions) {
      if (!definition.apiKey || !definition.apiKey.trim()) continue
      const target = resolveTargetIdentity(definition, registry)
      assert.equal(target.apiType, resolveModelEndpoint(definition).apiType, label)
      assert.equal(target.dialect, resolveModelEndpoint(definition).dialect, label)
      for (const name of MODEL_CAPABILITY_NAMES) {
        // resolvedModelCapability is what the editor's switches and the image tags read
        assert.equal(target.capabilities[name], resolvedModelCapability(definition, name), `${label} ${definition.id} ${name}`)
      }
    }
    const ids = [undefined, 'ghost', ...definitions.map((definition) => definition.id)]
    const bind = (field: 'actionModelId' | 'thinkingModelId' | 'compactionModelId') => {
      const id = pick(ids)
      return id ? { [field]: id } : {}
    }
    const profile: ModelProfile = {
      id: 'p',
      name: 'P',
      kind: 'composable',
      globalModelId: 'm0',
      ...bind('actionModelId'),
      ...bind('thinkingModelId'),
      ...bind('compactionModelId')
    }
    const shown = resolveProfileRoleModels(profile, definitions)
    assert.ok(shown, label)
    const targets = resolveProfileTargets(profile, definitions, registry)
    for (const role of MODEL_ROLES) {
      assert.equal(targets[role].target.modelItemId, shown[role].model.id, `${label} ${role}`)
      assert.equal(targets[role].backingRole, shown[role].backingRole, `${label} ${role}`)
      roleChecks += 1
    }
  }
  assert.ok(roleChecks === 16000, `role checks: ${roleChecks}`)
})
