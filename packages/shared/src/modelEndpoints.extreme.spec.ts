import assert from 'node:assert/strict'
import {
  DEFAULT_MODEL_API_TYPE,
  MODEL_API_DEFAULT_BASE_URLS,
  MODEL_API_TYPES,
  MODEL_CAPABILITY_NAMES,
  MODEL_API_CAPABILITY_DEFAULTS,
  MODEL_CAPABILITY_STATES,
  MODEL_CHAT_DIALECT_CAPABILITY_DEFAULTS,
  MODEL_DIALECT_IDS,
  MODEL_PROVIDER_ID_MAX_LENGTH,
  modelCapabilityDefaults,
  modelEndpointHost,
  modelImageInputSupport,
  normalizeModelBaseUrl,
  normalizeModelCapabilityOverrides,
  normalizeModelEndpointSettings,
  normalizeModelProviderId,
  resolveModelEndpoint,
  resolvedModelCapability,
  type ModelImageInputSource
} from './modelEndpoints'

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

const deepFreeze = <T>(value: T): T => {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value
  Object.freeze(value)
  for (const key of Object.keys(value as Record<string, unknown>)) deepFreeze((value as any)[key])
  return value
}

const pick = (value: ReturnType<typeof resolveModelEndpoint>) => ({
  provider: value.provider,
  dialect: value.dialect,
  providerSource: value.providerSource,
  dialectSource: value.dialectSource
})

runCase('vocabulary is stable and duplicate-free', () => {
  assert.deepEqual([...MODEL_API_TYPES], ['openai-chat', 'openai-responses', 'anthropic-messages'])
  assert.deepEqual([...MODEL_DIALECT_IDS], ['none', 'deepseek', 'kimi', 'glm', 'openrouter'])
  assert.deepEqual([...MODEL_CAPABILITY_STATES], ['allowed', 'required', 'forbidden', 'unknown'])
  assert.equal(DEFAULT_MODEL_API_TYPE, 'openai-chat')
  for (const list of [MODEL_API_TYPES, MODEL_DIALECT_IDS, MODEL_CAPABILITY_STATES, MODEL_CAPABILITY_NAMES]) {
    assert.equal(new Set(list).size, list.length)
  }
  // GyShell sends no temperature of its own, so there is no sampling capability; the Responses adapter asks for a
  // reasoning summary on chat turns and the thinking pass at a level (a summary in the request parameters is sent
  // instead), so there is no summary switch either
  assert.deepEqual([...MODEL_CAPABILITY_NAMES], ['imageInput', 'midHistorySystem', 'nativeReasoningReplay'])
})

runCase('no base URL resolves to the SDK default host of each API type', () => {
  for (const baseUrl of [undefined, '', '   ', '/', '///']) {
    assert.deepEqual(pick(resolveModelEndpoint({ apiType: 'openai-chat', baseUrl })), {
      provider: 'openai',
      dialect: 'none',
      providerSource: 'inferred',
      dialectSource: 'inferred'
    })
    assert.equal(resolveModelEndpoint({ apiType: 'openai-responses', baseUrl }).provider, 'openai')
    assert.equal(resolveModelEndpoint({ apiType: 'anthropic-messages', baseUrl }).provider, 'anthropic')
  }
  // legacy items have no apiType at all
  assert.equal(resolveModelEndpoint({}).apiType, 'openai-chat')
  assert.equal(resolveModelEndpoint({}).provider, 'openai')
})

runCase('exact first-party hosts infer provider and chat dialect', () => {
  const table: Array<[string, string, string]> = [
    ['https://api.openai.com/v1', 'openai', 'none'],
    ['https://api.anthropic.com/v1/', 'anthropic', 'none'],
    ['https://openrouter.ai/api/v1', 'openrouter', 'openrouter'],
    ['https://api.deepseek.com', 'deepseek', 'deepseek'],
    ['https://api.deepseek.com/v1///', 'deepseek', 'deepseek'],
    ['HTTPS://API.DEEPSEEK.COM/v1', 'deepseek', 'deepseek'],
    ['https://api.deepseek.com:443/v1', 'deepseek', 'deepseek'],
    ['http://api.deepseek.com', 'deepseek', 'deepseek'],
    ['  https://api.moonshot.ai/v1  ', 'moonshot', 'kimi'],
    ['https://api.moonshot.cn/v1', 'moonshot', 'kimi'],
    ['https://open.bigmodel.cn/api/paas/v4', 'zhipu', 'glm'],
    ['https://api.z.ai/api/paas/v4', 'zhipu', 'glm'],
    ['https://user:pw@openrouter.ai/api/v1', 'openrouter', 'openrouter']
  ]
  for (const [baseUrl, provider, dialect] of table) {
    const resolved = resolveModelEndpoint({ apiType: 'openai-chat', baseUrl })
    assert.equal(resolved.provider, provider, baseUrl)
    assert.equal(resolved.dialect, dialect, baseUrl)
    assert.equal(resolved.providerSource, 'inferred')
    assert.equal(resolved.dialectSource, 'inferred')
  }
})

runCase('lookalike, nested, proxied and unparseable hosts stay custom with no dialect', () => {
  const custom = [
    'https://api.deepseek.com.evil.example/v1',
    'https://evil-openrouter.ai/api/v1',
    'https://proxy.example/openrouter.ai/api/v1',
    'https://openrouter.ai@evil.example/api/v1',
    'https://eu.api.deepseek.com/v1',
    'https://openrouter.ai.',
    'https://localhost:11434/v1',
    'http://127.0.0.1:8080/v1',
    'https://__proto__/v1',
    'https://constructor/v1',
    'https://tostring/v1',
    'api.deepseek.com/v1',
    'openrouter.ai',
    'not a url'
  ]
  for (const baseUrl of custom) {
    const resolved = resolveModelEndpoint({ apiType: 'openai-chat', baseUrl })
    assert.equal(resolved.provider, 'custom', baseUrl)
    assert.equal(resolved.dialect, 'none', baseUrl)
  }
  assert.equal(modelEndpointHost('not a url'), undefined)
  assert.equal(modelEndpointHost('https://API.Example.COM:8443/x'), 'api.example.com')
})

runCase('dialects never apply outside openai-chat, even when set explicitly', () => {
  for (const apiType of ['openai-responses', 'anthropic-messages'] as const) {
    for (const dialect of [undefined, 'none', 'deepseek', 'openrouter']) {
      const resolved = resolveModelEndpoint({ apiType, baseUrl: 'https://api.deepseek.com/anthropic', dialect })
      assert.equal(resolved.provider, 'deepseek')
      assert.equal(resolved.dialect, 'none')
      assert.equal(resolved.dialectSource, 'inferred')
    }
  }
  assert.equal(
    resolveModelEndpoint({ apiType: 'openai-responses', baseUrl: 'https://openrouter.ai/api/v1' }).dialect,
    'none'
  )
})

runCase('valid explicit overrides win; invalid ones fall back to inference', () => {
  const deepseek = 'https://api.deepseek.com'
  assert.deepEqual(pick(resolveModelEndpoint({ baseUrl: deepseek, dialect: 'none' })), {
    provider: 'deepseek',
    dialect: 'none',
    providerSource: 'inferred',
    dialectSource: 'explicit'
  })
  assert.deepEqual(pick(resolveModelEndpoint({ baseUrl: 'https://gw.example/v1', provider: ' DeepSeek ', dialect: 'deepseek' })), {
    provider: 'deepseek',
    dialect: 'deepseek',
    providerSource: 'explicit',
    dialectSource: 'explicit'
  })
  for (const provider of ['', '  ', 'a b', 'Deep/Seek', '-x', 'x-', 'é', 42, null, {}]) {
    const resolved = resolveModelEndpoint({ baseUrl: deepseek, provider })
    assert.equal(resolved.provider, 'deepseek', String(provider))
    assert.equal(resolved.providerSource, 'inferred')
  }
  for (const dialect of ['', 'DeepSeek', 'auto', 'openai', 7, null]) {
    const resolved = resolveModelEndpoint({ baseUrl: deepseek, dialect })
    assert.equal(resolved.dialect, 'deepseek', String(dialect))
    assert.equal(resolved.dialectSource, 'inferred')
  }
  assert.equal(resolveModelEndpoint({ apiType: 'gemini', baseUrl: deepseek }).apiType, 'openai-chat')
})

runCase('provider id and base URL normalization boundaries', () => {
  assert.equal(normalizeModelProviderId('a'), 'a')
  assert.equal(normalizeModelProviderId('a'.repeat(MODEL_PROVIDER_ID_MAX_LENGTH)), 'a'.repeat(64))
  assert.equal(normalizeModelProviderId('a'.repeat(MODEL_PROVIDER_ID_MAX_LENGTH + 1)), undefined)
  assert.equal(normalizeModelProviderId(' Open.Router_x-1 '), 'open.router_x-1')
  for (const bad of ['', '.', '_a', 'a_', 'a b', 'a\nb', 'ä', undefined, 1]) {
    assert.equal(normalizeModelProviderId(bad), undefined, String(bad))
  }
  assert.equal(normalizeModelBaseUrl(' https://x.example/v1// '), 'https://x.example/v1')
  assert.equal(normalizeModelBaseUrl('https://x.example'), 'https://x.example')
  for (const empty of ['', ' ', '/', '//', undefined, null, 3]) {
    assert.equal(normalizeModelBaseUrl(empty), undefined, String(empty))
  }
})

runCase('stored endpoint settings: legacy defaults, invalid values dropped', () => {
  assert.deepEqual(normalizeModelEndpointSettings({}), {
    apiType: 'openai-chat',
    provider: undefined,
    dialect: undefined,
    maxOutputTokens: undefined,
    capabilities: undefined
  })
  assert.equal(normalizeModelEndpointSettings({ apiType: 'openai-response' }).apiType, 'openai-chat')
  assert.equal(normalizeModelEndpointSettings({ apiType: 'anthropic-messages' }).apiType, 'anthropic-messages')
  assert.equal(normalizeModelEndpointSettings({ apiType: 'openai-chat', dialect: 'glm' }).dialect, 'glm')
  assert.equal(normalizeModelEndpointSettings({ apiType: 'openai-chat', dialect: 'none' }).dialect, 'none')
  assert.equal(normalizeModelEndpointSettings({ apiType: 'openai-responses', dialect: 'glm' }).dialect, undefined)
  assert.equal(normalizeModelEndpointSettings({ apiType: 'anthropic-messages', dialect: 'none' }).dialect, undefined)
  for (const bad of [0, -1, 1.5, Number.NaN, Infinity, 2 ** 53, '100', null]) {
    assert.equal(normalizeModelEndpointSettings({ maxOutputTokens: bad }).maxOutputTokens, undefined, String(bad))
  }
  for (const good of [1, 8192, 2 ** 53 - 1]) {
    assert.equal(normalizeModelEndpointSettings({ maxOutputTokens: good }).maxOutputTokens, good)
  }
})

runCase('capability overrides: known names, valid states, canonical order, no prototype leaks', () => {
  assert.deepEqual(
    normalizeModelCapabilityOverrides({
      nativeReasoningReplay: 'forbidden',
      bogus: 'allowed',
      midHistorySystem: 'maybe',
      // removed names are unknown ones (sampling: GyShell sends no temperature of its own; reasoningSummary: the
      // Responses adapter asks for summaries without a switch)
      thinking: 'required',
      structuredJsonSchema: 'allowed',
      sampling: 'forbidden',
      reasoningSummary: 'required',
      imageInput: 'unknown'
    }),
    { imageInput: 'unknown', nativeReasoningReplay: 'forbidden' }
  )
  // a stored summary switch is dropped like sampling
  assert.equal(normalizeModelCapabilityOverrides({ reasoningSummary: 'allowed' }), undefined)
  assert.deepEqual(
    Object.keys(normalizeModelCapabilityOverrides({ midHistorySystem: 'allowed', imageInput: 'forbidden' })!),
    ['imageInput', 'midHistorySystem']
  )
  // a stored sampling switch is dropped; endpoint settings whose only override it was store no overrides
  assert.deepEqual(normalizeModelCapabilityOverrides({ sampling: 'forbidden', imageInput: 'allowed' }), { imageInput: 'allowed' })
  assert.equal(normalizeModelEndpointSettings({ capabilities: { sampling: 'allowed' } }).capabilities, undefined)
  const removed = { thinking: 'allowed', structuredJsonSchema: 'allowed', forcedToolChoice: 'allowed', sampling: 'allowed' }
  for (const empty of [undefined, null, [], 'x', 1, {}, { bogus: 'allowed' }, { imageInput: 'yes' }, removed, new Date()]) {
    assert.equal(normalizeModelCapabilityOverrides(empty), undefined)
  }
  const nullProto = Object.create(null)
  nullProto.imageInput = 'forbidden'
  assert.deepEqual(normalizeModelCapabilityOverrides(nullProto), { imageInput: 'forbidden' })
  const polluted = JSON.parse('{"__proto__":{"imageInput":"forbidden"},"midHistorySystem":"allowed"}')
  const normalized = normalizeModelCapabilityOverrides(polluted)!
  assert.deepEqual(normalized, { midHistorySystem: 'allowed' })
  assert.equal((normalized as any).imageInput, undefined)
  assert.equal(({} as any).imageInput, undefined)
  const inherited = Object.create({ imageInput: 'forbidden' })
  assert.equal(normalizeModelCapabilityOverrides(inherited), undefined)
})

runCase('capability overrides ignore a polluted Object.prototype', () => {
  const proto = Object.prototype as Record<string, unknown>
  assert.equal(Object.prototype.hasOwnProperty.call(proto, 'imageInput'), false)
  proto.imageInput = 'forbidden'
  try {
    assert.deepEqual(normalizeModelCapabilityOverrides({ midHistorySystem: 'allowed' }), { midHistorySystem: 'allowed' })
    assert.equal(normalizeModelCapabilityOverrides({ bogus: 'allowed' }), undefined)
    assert.equal(normalizeModelEndpointSettings({}).capabilities, undefined)
  } finally {
    delete proto.imageInput
  }
  assert.equal(({} as Record<string, unknown>).imageInput, undefined)
})

const randomInput = (rand: () => number): Record<string, unknown> => {
  const choose = <T>(items: readonly T[]): T => items[Math.floor(rand() * items.length)]
  const input: Record<string, unknown> = {}
  if (rand() < 0.8) input.apiType = choose([...MODEL_API_TYPES, 'gemini', '', null, 3])
  if (rand() < 0.8) {
    input.baseUrl = choose([
      'https://api.deepseek.com/v1',
      'https://openrouter.ai/api/v1/',
      'https://api.moonshot.cn/v1',
      'https://open.bigmodel.cn/api/paas/v4',
      'https://api.anthropic.com',
      'https://gw.example/v1',
      'api.deepseek.com',
      '',
      ' / ',
      undefined
    ])
  }
  if (rand() < 0.5) input.provider = choose(['openai', ' DeepSeek ', 'bad id', '', 'x'.repeat(70), 9])
  if (rand() < 0.6) input.dialect = choose([...MODEL_DIALECT_IDS, 'auto', 'DeepSeek', null])
  if (rand() < 0.5) input.maxOutputTokens = choose([1, 4096, 0, -3, 2.5, '8', Number.NaN])
  if (rand() < 0.5) {
    const caps: Record<string, unknown> = {}
    for (const name of [...MODEL_CAPABILITY_NAMES, 'bogus']) {
      if (rand() < 0.4) caps[name] = choose([...MODEL_CAPABILITY_STATES, 'yes', 1])
    }
    input.capabilities = rand() < 0.9 ? caps : choose([null, [], 'x'])
  }
  return input
}

runCase('property: normalization is idempotent, pure and never changes the resolved endpoint', () => {
  const seed = 0x5e77_1a7
  const rand = prng(seed)
  for (let i = 0; i < 3000; i += 1) {
    const input = deepFreeze(randomInput(rand))
    const before = JSON.stringify(input)
    const once = normalizeModelEndpointSettings(input)
    const twice = normalizeModelEndpointSettings(once)
    assert.deepEqual(twice, once, `idempotence seed=${seed} i=${i} input=${before}`)
    assert.equal(JSON.stringify(input), before, `input mutated seed=${seed} i=${i}`)
    // stored settings resolve exactly like the raw input they came from
    const stored = { ...input, ...once }
    assert.deepEqual(resolveModelEndpoint(stored), resolveModelEndpoint(input), `resolution seed=${seed} i=${i} input=${before}`)
    // a JSON round trip (persistence) does not change normalization either
    assert.deepEqual(normalizeModelEndpointSettings(JSON.parse(JSON.stringify(stored))), once, `persist seed=${seed} i=${i}`)
    // invariant: any stored dialect (including an explicit 'none') implies openai-chat
    if (once.dialect !== undefined) assert.equal(once.apiType, 'openai-chat')
  }
})

runCase('a blank base URL means the SDK default of the API: the same identity as typing that URL', () => {
  assert.ok(Object.isFrozen(MODEL_API_DEFAULT_BASE_URLS))
  assert.deepEqual(Object.keys(MODEL_API_DEFAULT_BASE_URLS).sort(), [...MODEL_API_TYPES].sort())
  const expectedProvider: Record<string, string> = {
    'openai-chat': 'openai',
    'openai-responses': 'openai',
    'anthropic-messages': 'anthropic'
  }
  for (const apiType of MODEL_API_TYPES) {
    const url = MODEL_API_DEFAULT_BASE_URLS[apiType]
    assert.equal(new URL(url).protocol, 'https:', apiType)
    assert.equal(normalizeModelBaseUrl(url), url, `${apiType}: already normalized`)
    for (const blank of [undefined, '', '   ', '/']) {
      const resolved = resolveModelEndpoint({ apiType, baseUrl: blank })
      assert.equal(resolved.provider, expectedProvider[apiType], `${apiType} ${JSON.stringify(blank)}`)
      // metamorphic: blank and the default URL typed out resolve the same endpoint
      assert.deepEqual(resolved, resolveModelEndpoint({ apiType, baseUrl: url }), `${apiType} ${JSON.stringify(blank)}`)
    }
  }
})

runCase('image input support: the images switch decides; a model without one does not restrict', () => {
  assert.equal(modelImageInputSupport({}), undefined, 'no switch')
  for (const state of MODEL_CAPABILITY_STATES) {
    assert.equal(modelImageInputSupport({ capabilities: { imageInput: state } }), state === 'allowed' || state === 'required', state)
  }
  // invalid or foreign switch values are no switch (normalization drops them)
  for (const capabilities of [{ imageInput: 'yes' }, { imageInput: true }, { sampling: 'forbidden' }, [], null, 'allowed']) {
    assert.equal(modelImageInputSupport({ capabilities }), undefined, JSON.stringify(capabilities))
  }
  // an inherited switch is not a switch; a null-prototype record is read
  assert.equal(modelImageInputSupport({ capabilities: Object.create({ imageInput: 'allowed' }) }), undefined)
  assert.equal(modelImageInputSupport({ capabilities: Object.assign(Object.create(null), { imageInput: 'forbidden' }) }), false)
  // a 2.0.0 probe result is not read: settings normalization turns it into the switch on upgrade
  const upgraded: ModelImageInputSource & { profile: unknown } = { profile: { imageInputs: false } }
  assert.equal(modelImageInputSupport(upgraded), undefined)
  assert.equal(modelImageInputSupport({ ...upgraded, capabilities: { imageInput: 'allowed' } }), true)
})

runCase('capability defaults: one frozen table per API, dialect layers on Chat only, every name with a valid state', () => {
  assert.deepEqual(Object.keys(MODEL_API_CAPABILITY_DEFAULTS).sort(), [...MODEL_API_TYPES].sort())
  assert.ok(Object.isFrozen(MODEL_API_CAPABILITY_DEFAULTS))
  assert.ok(Object.isFrozen(MODEL_CHAT_DIALECT_CAPABILITY_DEFAULTS))
  for (const apiType of MODEL_API_TYPES) {
    const table = MODEL_API_CAPABILITY_DEFAULTS[apiType]
    assert.ok(Object.isFrozen(table), apiType)
    assert.deepEqual(Object.keys(table).sort(), [...MODEL_CAPABILITY_NAMES].sort(), apiType)
    for (const name of MODEL_CAPABILITY_NAMES) assert.ok(MODEL_CAPABILITY_STATES.includes(table[name]), `${apiType} ${name}`)
  }
  for (const [dialect, layer] of Object.entries(MODEL_CHAT_DIALECT_CAPABILITY_DEFAULTS)) {
    assert.ok((MODEL_DIALECT_IDS as readonly string[]).includes(dialect), dialect)
    assert.ok(Object.isFrozen(layer), dialect)
  }
  // the documented values (plan 2.4): no API has a sampling default (GyShell sends no temperature of its own);
  // mid-chat system messages unknown on Anthropic; replay on for Anthropic and the vendor dialects; no summary default
  // (the Responses adapter asks for summaries without a switch)
  for (const apiType of MODEL_API_TYPES) {
    assert.equal('sampling' in MODEL_API_CAPABILITY_DEFAULTS[apiType], false, apiType)
    assert.equal('reasoningSummary' in MODEL_API_CAPABILITY_DEFAULTS[apiType], false, apiType)
  }
  assert.equal(MODEL_API_CAPABILITY_DEFAULTS['anthropic-messages'].midHistorySystem, 'unknown')
  assert.equal(MODEL_API_CAPABILITY_DEFAULTS['anthropic-messages'].nativeReasoningReplay, 'allowed')
  assert.deepEqual(Object.keys(MODEL_CHAT_DIALECT_CAPABILITY_DEFAULTS).sort(), ['deepseek', 'glm', 'kimi', 'openrouter'])
  for (const apiType of MODEL_API_TYPES) {
    for (const dialect of MODEL_DIALECT_IDS) {
      const label = `${apiType}/${dialect}`
      const defaults = modelCapabilityDefaults(apiType, dialect)
      const layer = apiType === 'openai-chat' ? MODEL_CHAT_DIALECT_CAPABILITY_DEFAULTS[dialect] : undefined
      assert.deepEqual(defaults, { ...MODEL_API_CAPABILITY_DEFAULTS[apiType], ...(layer ?? {}) }, label)
      // no layer: the API table itself, never a copy that could drift
      if (!layer) assert.equal(defaults, MODEL_API_CAPABILITY_DEFAULTS[apiType], label)
    }
  }
})

runCase('a resolved capability: the stored switch, else the default of the endpoint the model resolves to (6000 models)', () => {
  const seed = 0xca9_5
  const rand = prng(seed)
  const pick = <T>(values: readonly T[]): T => values[Math.floor(rand() * values.length)]
  const hosts = [undefined, 'https://api.deepseek.com', 'https://api.moonshot.cn/v1', 'https://open.bigmodel.cn/api', 'https://openrouter.ai/api/v1', 'https://proxy.example/v1']
  for (let i = 0; i < 6000; i += 1) {
    const capabilities: Record<string, unknown> = {}
    for (const name of [...MODEL_CAPABILITY_NAMES, 'thinking']) {
      if (rand() < 0.4) capabilities[name] = pick([...MODEL_CAPABILITY_STATES, 'junk'])
    }
    const model = {
      apiType: pick([...MODEL_API_TYPES, undefined, 'bogus']),
      baseUrl: pick(hosts),
      dialect: pick([undefined, 'junk', ...MODEL_DIALECT_IDS]),
      capabilities: pick([capabilities, undefined, 'junk'])
    }
    const label = `seed=${seed} i=${i} ${JSON.stringify(model)}`
    const { apiType, dialect } = resolveModelEndpoint(model)
    for (const name of MODEL_CAPABILITY_NAMES) {
      const stored = normalizeModelCapabilityOverrides(model.capabilities)?.[name]
      assert.equal(resolvedModelCapability(model, name), stored ?? modelCapabilityDefaults(apiType, dialect)[name], `${label} ${name}`)
    }
  }
})

console.log('All model endpoint vocabulary extreme tests passed.')
