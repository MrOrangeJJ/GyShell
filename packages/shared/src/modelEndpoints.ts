/**
 * Model endpoint vocabulary (backend settings schema v7). Backend settings normalization, the model registry and the
 * settings UI all read it from here so the three cannot drift.
 *
 * A model definition names one API contract (`apiType`). `provider` and `dialect` are optional overrides: when absent
 * they resolve from apiType + baseUrl, recognising only exact first-party hosts, so editing the base URL never leaves a
 * stale inferred dialect behind. Dialects are OpenAI Chat flavours; every other API type resolves to `none`.
 */

export const MODEL_API_TYPES = ['openai-chat', 'openai-responses', 'anthropic-messages'] as const
export type ModelApiType = (typeof MODEL_API_TYPES)[number]
/** The only API a pre-v7 model definition could use. */
export const DEFAULT_MODEL_API_TYPE: ModelApiType = 'openai-chat'
/** Context window (`maxTokens`) of a model definition that has no usable one of its own. */
export const DEFAULT_MODEL_MAX_TOKENS = 200_000
/**
 * Where a request goes when the definition has no base URL: the SDK default of each API. Endpoint identity reads the
 * host from it, the Anthropic adapter uses it as its explicit base and the settings editor shows it as the base URL
 * placeholder. Every API type has an adapter in this build (backend boundary spec: registered == MODEL_API_TYPES).
 */
export const MODEL_API_DEFAULT_BASE_URLS: Readonly<Record<ModelApiType, string>> = Object.freeze({
  'openai-chat': 'https://api.openai.com/v1',
  'openai-responses': 'https://api.openai.com/v1',
  'anthropic-messages': 'https://api.anthropic.com'
})

export const MODEL_DIALECT_IDS = ['none', 'deepseek', 'kimi', 'glm', 'openrouter'] as const
export type ModelDialectId = (typeof MODEL_DIALECT_IDS)[number]

export const MODEL_CAPABILITY_STATES = ['allowed', 'required', 'forbidden', 'unknown'] as const
/** Tri-state capability (+unknown). `required` = the target rejects requests without it. Unknown required fails closed. */
export type ModelCapabilityState = (typeof MODEL_CAPABILITY_STATES)[number]

/**
 * Capability switches of a model definition. Decisions always use one plain tool call, so no output-format or
 * forced-tool capability exists; reasoning lives in the definition's reasoning section, not here. GyShell sends no
 * temperature or top_p of its own (only the definition's request parameters do), so no sampling switch exists either.
 * Readable reasoning summaries (OpenAI Responses `reasoning.summary`) have no switch: the adapter asks for them, and a
 * `reasoning.summary` in the request parameters is sent instead.
 */
export const MODEL_CAPABILITY_NAMES = [
  'imageInput',
  /** a system-role message after the first non-system message */
  'midHistorySystem',
  /** provider-native reasoning material may be replayed to the same target */
  'nativeReasoningReplay'
] as const
export type ModelCapabilityName = (typeof MODEL_CAPABILITY_NAMES)[number]
/** User switches; they win over the dialect and API defaults. */
export type ModelCapabilityOverrides = { [K in ModelCapabilityName]?: ModelCapabilityState }
export type ModelCapabilityStates = Readonly<Record<ModelCapabilityName, ModelCapabilityState>>

/**
 * State of each capability when a model stores no switch for it, per API (the adapter descriptors declare exactly
 * these; a backend spec keeps them equal). The settings editor shows a switch without a stored state from here, so it
 * shows what calls do.
 * - midHistorySystem: Chat and Responses send system messages in place; Anthropic Messages wraps them unless switched
 *   on.
 * - nativeReasoningReplay: the Messages API contract (signed thinking goes back); elsewhere a dialect or the user
 *   turns it on.
 * - imageInput: settings normalization stores the switch on every model, so this default is never reached there.
 */
export const MODEL_API_CAPABILITY_DEFAULTS: Readonly<Record<ModelApiType, ModelCapabilityStates>> = Object.freeze({
  'openai-chat': Object.freeze({
    imageInput: 'unknown',
    midHistorySystem: 'allowed',
    nativeReasoningReplay: 'unknown'
  }),
  'openai-responses': Object.freeze({
    imageInput: 'unknown',
    midHistorySystem: 'allowed',
    nativeReasoningReplay: 'unknown'
  }),
  'anthropic-messages': Object.freeze({
    imageInput: 'unknown',
    midHistorySystem: 'unknown',
    nativeReasoningReplay: 'allowed'
  })
})

/**
 * Documented defaults of the OpenAI Chat dialects, layered over the Chat defaults (a stored switch still wins): each
 * vendor's thinking guide asks for the model's reasoning back with later requests.
 */
export const MODEL_CHAT_DIALECT_CAPABILITY_DEFAULTS: Readonly<Partial<Record<ModelDialectId, ModelCapabilityOverrides>>> =
  Object.freeze({
    deepseek: Object.freeze({ nativeReasoningReplay: 'allowed' }),
    kimi: Object.freeze({ nativeReasoningReplay: 'allowed' }),
    glm: Object.freeze({ nativeReasoningReplay: 'allowed' }),
    openrouter: Object.freeze({ nativeReasoningReplay: 'allowed' })
  })

export const MODEL_PROVIDER_ID_MAX_LENGTH = 64
const PROVIDER_ID_PATTERN = /^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/

interface FirstPartyEndpoint {
  readonly provider: string
  /** dialect when the host is reached through apiType openai-chat */
  readonly chatDialect: ModelDialectId
}

/** Exact hostnames only: a proxy or self-hosted gateway is `custom` until the user says otherwise. */
const FIRST_PARTY_HOSTS: ReadonlyMap<string, FirstPartyEndpoint> = new Map([
  ['api.openai.com', { provider: 'openai', chatDialect: 'none' }],
  ['api.anthropic.com', { provider: 'anthropic', chatDialect: 'none' }],
  ['openrouter.ai', { provider: 'openrouter', chatDialect: 'openrouter' }],
  ['api.deepseek.com', { provider: 'deepseek', chatDialect: 'deepseek' }],
  ['api.moonshot.ai', { provider: 'moonshot', chatDialect: 'kimi' }],
  ['api.moonshot.cn', { provider: 'moonshot', chatDialect: 'kimi' }],
  ['open.bigmodel.cn', { provider: 'zhipu', chatDialect: 'glm' }],
  ['api.z.ai', { provider: 'zhipu', chatDialect: 'glm' }]
])

export function isModelApiType(value: unknown): value is ModelApiType {
  return typeof value === 'string' && (MODEL_API_TYPES as readonly string[]).includes(value)
}

export function isModelDialectId(value: unknown): value is ModelDialectId {
  return typeof value === 'string' && (MODEL_DIALECT_IDS as readonly string[]).includes(value)
}

export function isModelCapabilityName(value: unknown): value is ModelCapabilityName {
  return typeof value === 'string' && (MODEL_CAPABILITY_NAMES as readonly string[]).includes(value)
}

export function isModelCapabilityState(value: unknown): value is ModelCapabilityState {
  return typeof value === 'string' && (MODEL_CAPABILITY_STATES as readonly string[]).includes(value)
}

/** Canonical provider id (trimmed, lower-case, [a-z0-9._-], at most 64 chars) or undefined when unusable. */
export function normalizeModelProviderId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const id = value.trim().toLowerCase()
  if (id.length === 0 || id.length > MODEL_PROVIDER_ID_MAX_LENGTH) return undefined
  return PROVIDER_ID_PATTERN.test(id) ? id : undefined
}

/** Base URL as endpoint identity sees it: trimmed, trailing slashes removed. Empty = SDK default (undefined). */
export function normalizeModelBaseUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim().replace(/\/+$/, '')
  return trimmed.length > 0 ? trimmed : undefined
}

/** Lower-case hostname of a base URL; undefined when the URL cannot be parsed (the SDK would reject it too). */
export function modelEndpointHost(baseUrl: string): string | undefined {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase()
    return host.length > 0 ? host : undefined
  } catch {
    return undefined
  }
}

export type ModelEndpointFieldSource = 'explicit' | 'inferred'

export interface ResolvedModelEndpoint {
  readonly apiType: ModelApiType
  readonly provider: string
  readonly dialect: ModelDialectId
  readonly providerSource: ModelEndpointFieldSource
  readonly dialectSource: ModelEndpointFieldSource
}

export interface ModelEndpointInput {
  apiType?: unknown
  baseUrl?: unknown
  provider?: unknown
  dialect?: unknown
}

/**
 * Resolve the effective provider and dialect of a model definition. Explicit valid overrides win; otherwise the
 * provider comes from a first-party host (else `custom`) and the dialect from the same host when apiType is
 * openai-chat (else `none`). Dialects never apply to non-chat API types, even when set explicitly.
 */
export function resolveModelEndpoint(input: ModelEndpointInput): ResolvedModelEndpoint {
  const apiType = isModelApiType(input.apiType) ? input.apiType : DEFAULT_MODEL_API_TYPE
  const baseUrl = normalizeModelBaseUrl(input.baseUrl)
  const host = modelEndpointHost(baseUrl ?? MODEL_API_DEFAULT_BASE_URLS[apiType])
  const known = host === undefined ? undefined : FIRST_PARTY_HOSTS.get(host)

  const explicitProvider = normalizeModelProviderId(input.provider)
  const provider = explicitProvider ?? known?.provider ?? 'custom'
  const providerSource: ModelEndpointFieldSource = explicitProvider === undefined ? 'inferred' : 'explicit'

  if (apiType !== 'openai-chat') {
    return { apiType, provider, providerSource, dialect: 'none', dialectSource: 'inferred' }
  }
  if (isModelDialectId(input.dialect)) {
    return { apiType, provider, providerSource, dialect: input.dialect, dialectSource: 'explicit' }
  }
  return { apiType, provider, providerSource, dialect: known?.chatDialect ?? 'none', dialectSource: 'inferred' }
}

export interface ModelEndpointSettings {
  apiType: ModelApiType
  provider?: string
  dialect?: ModelDialectId
  maxOutputTokens?: number
  capabilities?: ModelCapabilityOverrides
}

export interface ModelEndpointSettingsInput extends ModelEndpointInput {
  maxOutputTokens?: unknown
  capabilities?: unknown
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

/**
 * Valid overrides in canonical name order; undefined when none survive. Unknown names are dropped, including the
 * removed capability names that development v7/v8 files may hold (backend settings/modelSettingsV8.ts lists them).
 */
export function normalizeModelCapabilityOverrides(value: unknown): ModelCapabilityOverrides | undefined {
  if (!isPlainRecord(value)) return undefined
  const out: ModelCapabilityOverrides = {}
  let count = 0
  for (const name of MODEL_CAPABILITY_NAMES) {
    if (!Object.prototype.hasOwnProperty.call(value, name)) continue
    const state = value[name]
    if (!isModelCapabilityState(state)) continue
    out[name] = state
    count += 1
  }
  return count > 0 ? out : undefined
}

export interface ModelImageInputSource {
  capabilities?: unknown
}

/**
 * Whether one model definition takes image input (read_file images), read from its images switch
 * (`capabilities.imageInput`): allowed/required -> true, forbidden/unknown -> false. `undefined` = no switch; such a
 * model does not restrict its profile (settings normalization stores a switch for every model, so this is only a
 * definition that has not been through it).
 */
export function modelImageInputSupport(definition: ModelImageInputSource): boolean | undefined {
  const override = normalizeModelCapabilityOverrides(definition.capabilities)?.imageInput
  if (override === undefined) return undefined
  return override === 'allowed' || override === 'required'
}

/**
 * Stored v7 endpoint fields of one model definition. Missing or invalid apiType becomes openai-chat (legacy items);
 * invalid overrides are dropped so they resolve again; a dialect is kept only for openai-chat.
 */
export function normalizeModelEndpointSettings(input: ModelEndpointSettingsInput): ModelEndpointSettings {
  const apiType = isModelApiType(input.apiType) ? input.apiType : DEFAULT_MODEL_API_TYPE
  const maxOutputTokens = input.maxOutputTokens
  return {
    apiType,
    provider: normalizeModelProviderId(input.provider),
    dialect: apiType === 'openai-chat' && isModelDialectId(input.dialect) ? input.dialect : undefined,
    maxOutputTokens:
      typeof maxOutputTokens === 'number' && Number.isSafeInteger(maxOutputTokens) && maxOutputTokens > 0
        ? maxOutputTokens
        : undefined,
    capabilities: normalizeModelCapabilityOverrides(input.capabilities)
  }
}

/** Capability states of a model of `apiType` / `dialect` that stores no switch: the API defaults, then its dialect's. */
export function modelCapabilityDefaults(apiType: ModelApiType, dialect: ModelDialectId): ModelCapabilityStates {
  const layer = apiType === 'openai-chat' ? MODEL_CHAT_DIALECT_CAPABILITY_DEFAULTS[dialect] : undefined
  const defaults = MODEL_API_CAPABILITY_DEFAULTS[apiType]
  return layer ? { ...defaults, ...layer } : defaults
}

export interface ModelCapabilitySource extends ModelEndpointInput {
  capabilities?: unknown
}

/** The state a call reads for one capability of a model: its stored switch, else the default of its API and dialect. */
export function resolvedModelCapability(model: ModelCapabilitySource, name: ModelCapabilityName): ModelCapabilityState {
  const stored = normalizeModelCapabilityOverrides(model.capabilities)?.[name]
  if (stored !== undefined) return stored
  const { apiType, dialect } = resolveModelEndpoint(model)
  return modelCapabilityDefaults(apiType, dialect)[name]
}
