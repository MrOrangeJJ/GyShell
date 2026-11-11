import {
  DEFAULT_MODEL_MAX_TOKENS,
  MODEL_API_TYPES,
  MODEL_CAPABILITY_NAMES,
  MODEL_ROLES,
  isModelApiType,
  isModelCapabilityState,
  isModelDialectId,
  modelApiKeyState,
  normalizeModelApiKey,
  normalizeModelBaseUrl,
  normalizeModelCapabilityOverrides,
  normalizeModelReasoning,
  normalizeModelRequestParameters,
  resolveModelEndpoint,
  resolveProfileRoleModels,
  type ModelApiType,
  type ModelCapabilityName,
  type ModelCapabilityOverrides,
  type ModelCapabilityState,
  type ModelCapabilityStates,
  type ModelDialectId,
  type ModelRole
} from '@gyshell/shared'
import type { ModelDefinition, ModelProfile } from '../../types'
import { deepFreeze, digestOf, secretRef } from './canonical'
import type { DialectCapabilityDefaults, ProviderDescriptorV1, ProviderRegistrationV1, TargetIdentity } from './contracts'
import { nonEmptyString } from './guards'

/**
 * Model registry: turns model settings into immutable TargetIdentity values and
 * owns the apiType -> provider registration table. Nothing here talks to a network or constructs a client.
 */

export type ProviderRegistrationErrorCode = 'invalid_descriptor' | 'invalid_registration' | 'duplicate_registration'

export class ProviderRegistrationError extends Error {
  constructor(
    readonly code: ProviderRegistrationErrorCode,
    message: string
  ) {
    super(message)
    this.name = 'ProviderRegistrationError'
  }
}

export type ModelTargetErrorCode =
  | 'missing_definition'
  | 'missing_credential'
  | 'invalid_credential'
  | 'invalid_definition'
  | 'unregistered_api'

export class ModelTargetError extends Error {
  constructor(
    readonly code: ModelTargetErrorCode,
    message: string,
    readonly details: { readonly role?: ModelRole; readonly modelItemId?: string; readonly apiType?: string } = {}
  ) {
    super(message)
    this.name = 'ModelTargetError'
  }
}

/** Static descriptor fields captured at registration, so later mutation of the registered object changes nothing. */
export interface DescriptorSnapshot {
  readonly apiType: ModelApiType
  readonly adapterVersion: string
  readonly defaultCapabilities: ModelCapabilityStates
  /** `{}` when the descriptor declares no dialect defaults */
  readonly dialectCapabilities: DialectCapabilityDefaults
}

interface RegistryEntry<D> {
  readonly descriptor: D
  readonly snapshot: DescriptorSnapshot
}

/**
 * Validated copy of a descriptor's fields. Every field is read exactly once and the value that was validated is the
 * value stored, so accessor-backed descriptors cannot pass validation with one value and register another.
 */
function snapshotDescriptor(descriptor: ProviderDescriptorV1): DescriptorSnapshot {
  if (!descriptor || typeof descriptor !== 'object') {
    throw new ProviderRegistrationError('invalid_descriptor', 'Provider descriptor must be an object')
  }
  const { v, apiType, adapterVersion, dispose } = descriptor as { v: unknown; apiType: unknown; adapterVersion: unknown; dispose: unknown }
  if (v !== 1) {
    throw new ProviderRegistrationError('invalid_descriptor', 'Unsupported provider descriptor version')
  }
  if (!isModelApiType(apiType)) {
    throw new ProviderRegistrationError('invalid_descriptor', `Unknown apiType ${JSON.stringify(apiType)}`)
  }
  if (typeof adapterVersion !== 'string' || adapterVersion.trim().length === 0) {
    throw new ProviderRegistrationError('invalid_descriptor', 'Provider descriptor needs an adapterVersion')
  }
  if (dispose !== undefined && typeof dispose !== 'function') {
    throw new ProviderRegistrationError('invalid_descriptor', 'Provider descriptor dispose must be a function')
  }
  const defaults = descriptor.defaultCapabilities as Record<string, unknown> | null | undefined
  if (!defaults || typeof defaults !== 'object') {
    throw new ProviderRegistrationError('invalid_descriptor', 'Provider descriptor needs defaultCapabilities')
  }
  const known = MODEL_CAPABILITY_NAMES as readonly string[]
  for (const key of Object.keys(defaults)) {
    if (!known.includes(key)) {
      throw new ProviderRegistrationError('invalid_descriptor', `Unknown capability ${JSON.stringify(key)}`)
    }
  }
  const capabilities = {} as Record<ModelCapabilityName, ModelCapabilityState>
  for (const name of MODEL_CAPABILITY_NAMES) {
    const state = Object.prototype.hasOwnProperty.call(defaults, name) ? defaults[name] : undefined
    if (!isModelCapabilityState(state)) {
      throw new ProviderRegistrationError('invalid_descriptor', `Capability ${name} needs a default state`)
    }
    capabilities[name] = state
  }
  const dialectCapabilities = snapshotDialectCapabilities((descriptor as { dialectCapabilities?: unknown }).dialectCapabilities)
  return deepFreeze({ apiType, adapterVersion, defaultCapabilities: capabilities, dialectCapabilities })
}

/** Validated copy of the optional per-dialect defaults: known dialects, known capabilities, valid states only. */
function snapshotDialectCapabilities(raw: unknown): DialectCapabilityDefaults {
  if (raw === undefined) return {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ProviderRegistrationError('invalid_descriptor', 'Provider descriptor dialectCapabilities must be an object')
  }
  const known = MODEL_CAPABILITY_NAMES as readonly string[]
  const layers: Partial<Record<ModelDialectId, ModelCapabilityOverrides>> = {}
  for (const dialect of Object.keys(raw)) {
    if (!isModelDialectId(dialect)) {
      throw new ProviderRegistrationError('invalid_descriptor', `Unknown dialect ${JSON.stringify(dialect)}`)
    }
    const layer = (raw as Record<string, unknown>)[dialect]
    if (!layer || typeof layer !== 'object' || Array.isArray(layer)) {
      throw new ProviderRegistrationError('invalid_descriptor', `Dialect ${dialect} capabilities must be an object`)
    }
    const states: ModelCapabilityOverrides = {}
    for (const name of Object.keys(layer)) {
      const state = (layer as Record<string, unknown>)[name]
      if (!known.includes(name) || !isModelCapabilityState(state)) {
        throw new ProviderRegistrationError('invalid_descriptor', `Dialect ${dialect} capability ${JSON.stringify(name)} is invalid`)
      }
      states[name as ModelCapabilityName] = state
    }
    layers[dialect] = states
  }
  return layers
}

/**
 * Capability defaults of one target: the API defaults with the target dialect's documented defaults on top. The user's
 * switches are layered over this by resolveCapabilities.
 */
export function capabilityDefaultsFor(
  descriptor: Pick<ProviderDescriptorV1, 'defaultCapabilities' | 'dialectCapabilities'>,
  dialect: ModelDialectId
): ModelCapabilityStates {
  const layer = descriptor.dialectCapabilities?.[dialect]
  return layer ? { ...descriptor.defaultCapabilities, ...layer } : descriptor.defaultCapabilities
}

/**
 * apiType -> registration. One registration per apiType: re-registering requires removing the previous one first, so
 * a reload can never leave a stale adapter answering for an API. The returned handle removes only its own
 * registration (a stale handle cannot evict a newer one) and disposes it exactly once.
 */
export class ProviderRegistry<D extends ProviderDescriptorV1 = ProviderDescriptorV1> {
  private readonly entries = new Map<ModelApiType, RegistryEntry<D>>()

  /**
   * @param admit validates and may replace an entry after the descriptor checks (e.g. freeze a behaviour snapshot); it
   *   receives the validated descriptor fields and throws ProviderRegistrationError to refuse the registration
   */
  constructor(private readonly admit?: (candidate: D, snapshot: DescriptorSnapshot) => D) {}

  register(candidate: D): () => void {
    const snapshot = snapshotDescriptor(candidate)
    const descriptor = this.admit ? this.admit(candidate, snapshot) : candidate
    if (this.entries.has(snapshot.apiType)) {
      throw new ProviderRegistrationError('duplicate_registration', `apiType ${snapshot.apiType} is already registered`)
    }
    const entry: RegistryEntry<D> = { descriptor, snapshot }
    this.entries.set(snapshot.apiType, entry)
    return () => {
      if (this.entries.get(snapshot.apiType) !== entry) return
      this.entries.delete(snapshot.apiType)
      entry.descriptor.dispose?.()
    }
  }

  get(apiType: ModelApiType): D | undefined {
    return this.entries.get(apiType)?.descriptor
  }

  has(apiType: ModelApiType): boolean {
    return this.entries.has(apiType)
  }

  /** Registered API types in canonical order. */
  apiTypes(): ModelApiType[] {
    return MODEL_API_TYPES.filter((apiType) => this.entries.has(apiType))
  }

  /** Removes and disposes every registration; disposal errors surface after all registrations are removed. */
  clear(): void {
    const removed = Array.from(this.entries.values())
    this.entries.clear()
    let firstError: unknown
    for (const entry of removed) {
      try {
        entry.descriptor.dispose?.()
      } catch (error) {
        if (firstError === undefined) firstError = error
      }
    }
    if (firstError !== undefined) throw firstError
  }

  /** @internal registry-owned view used by target resolution */
  snapshotFor(apiType: ModelApiType): DescriptorSnapshot | undefined {
    return this.entries.get(apiType)?.snapshot
  }
}

/** What target resolution reads from a registry; every ProviderRegistry<D> provides it, whatever its entry type. */
export interface DescriptorSource {
  snapshotFor(apiType: ModelApiType): DescriptorSnapshot | undefined
}

/** Behaviour every adapter registration provides. */
export const PROVIDER_REGISTRATION_METHODS = [
  'createTransport',
  'validateCapabilities',
  'buildRequest',
  'decodeStream',
  'assembleResponse',
  'invokeDecision',
  'projectReplay',
  'classifyError'
] as const

/** Members a registration may omit; when present they must be functions and are bound like the required ones. */
export const OPTIONAL_PROVIDER_REGISTRATION_METHODS = ['dispose'] as const

/**
 * Admits an adapter registration: every behaviour member must be a function. The registry keeps a frozen copy with
 * the methods bound to the original, so mutating or re-prototyping the registered object later changes nothing.
 */
export function admitProviderRegistration(
  registration: ProviderRegistrationV1,
  snapshot: DescriptorSnapshot
): ProviderRegistrationV1 {
  const source = registration as unknown as Record<string, unknown>
  const methods: Record<string, unknown> = {}
  for (const method of PROVIDER_REGISTRATION_METHODS) {
    const member = source[method]
    if (typeof member !== 'function') {
      throw new ProviderRegistrationError(
        'invalid_registration',
        `Provider registration for ${snapshot.apiType} needs ${method}()`
      )
    }
    methods[method] = (member as (...args: unknown[]) => unknown).bind(registration)
  }
  const optional: Record<string, unknown> = {}
  for (const method of OPTIONAL_PROVIDER_REGISTRATION_METHODS) {
    const member = source[method]
    if (member === undefined) continue
    if (typeof member !== 'function') {
      throw new ProviderRegistrationError('invalid_registration', `Provider registration ${method} must be a function`)
    }
    optional[method] = (member as (...args: unknown[]) => unknown).bind(registration)
  }
  return Object.freeze({
    v: 1,
    apiType: snapshot.apiType,
    adapterVersion: snapshot.adapterVersion,
    defaultCapabilities: snapshot.defaultCapabilities,
    dialectCapabilities: snapshot.dialectCapabilities,
    ...optional,
    ...methods
  }) as unknown as ProviderRegistrationV1
}

/** Registry of adapter registrations (the ModelCallGate's dispatch table). */
export function createProviderRegistrationRegistry(
  registrations: readonly ProviderRegistrationV1[] = []
): ProviderRegistry<ProviderRegistrationV1> {
  const registry = new ProviderRegistry<ProviderRegistrationV1>(admitProviderRegistration)
  for (const registration of registrations) registry.register(registration)
  return registry
}

/**
 * Capability map of one definition. Precedence: user switch > `defaults` (the API defaults with the target dialect's
 * defaults on top, see capabilityDefaultsFor). Whether the model thinks is not a capability: it is the target's
 * reasoning section (fingerprinted) and the level of each call (callThinks).
 */
export function resolveCapabilities(definition: ModelDefinition, defaults: ModelCapabilityStates): ModelCapabilityStates {
  const overrides = normalizeModelCapabilityOverrides(definition.capabilities) ?? {}
  const capabilities = {} as Record<ModelCapabilityName, ModelCapabilityState>
  for (const name of MODEL_CAPABILITY_NAMES) {
    capabilities[name] = overrides[name] ?? defaults[name]
  }
  return capabilities
}

/**
 * Frozen plain copy of a definition with its API key in stored form (normalizeModelApiKey). Targets are resolved from
 * this copy and transports are built from it, so the key that is fingerprinted is the key that is sent, whatever
 * the caller passed in.
 */
export function snapshotModelDefinition(definition: ModelDefinition): Readonly<ModelDefinition> {
  const copy = JSON.parse(JSON.stringify(definition)) as ModelDefinition
  if (typeof copy.apiKey === 'string') copy.apiKey = normalizeModelApiKey(copy.apiKey)
  return deepFreeze(copy)
}

/**
 * Resolve one model definition into a frozen TargetIdentity. Fails closed: a definition whose apiType has no
 * registered adapter, or whose apiType is not a known API contract, is never silently served by another adapter;
 * a definition without a usable API key in stored form (see modelApiKeyState) is never bound.
 */
export function resolveTargetIdentity(
  definition: ModelDefinition,
  registry: DescriptorSource,
  role?: ModelRole
): TargetIdentity {
  const details = { role, modelItemId: typeof definition?.id === 'string' ? definition.id : undefined }
  if (!definition || typeof definition !== 'object' || !nonEmptyString(definition.id)) {
    throw new ModelTargetError('invalid_definition', 'Model definition needs an id', details)
  }
  if (typeof definition.model !== 'string' || definition.model.trim().length === 0) {
    throw new ModelTargetError('invalid_definition', 'Model definition needs a model name', details)
  }
  const keyState = modelApiKeyState(definition.apiKey)
  if (keyState === 'missing') {
    throw new ModelTargetError('missing_credential', 'Model definition has no API key', details)
  }
  if (keyState === 'invalid') {
    throw new ModelTargetError(
      'invalid_credential',
      'its API key contains a line break, a control character or a non-ASCII character and cannot be sent; ' +
        'enter it again in Settings > Model',
      details
    )
  }
  if (definition.apiKey !== normalizeModelApiKey(definition.apiKey as string)) {
    // callers resolve a snapshotModelDefinition copy; a key with whitespace around it would be sent as it is
    throw new ModelTargetError('invalid_credential', 'Model definition API key is not in stored form', details)
  }
  const rawApiType: unknown = definition.apiType
  if (rawApiType !== undefined && !isModelApiType(rawApiType)) {
    throw new ModelTargetError('invalid_definition', `Unknown apiType ${JSON.stringify(rawApiType)}`, {
      ...details,
      apiType: String(rawApiType)
    })
  }
  const endpoint = resolveModelEndpoint(definition)
  const descriptor = registry.snapshotFor(endpoint.apiType)
  if (!descriptor) {
    throw new ModelTargetError('unregistered_api', `No adapter is registered for apiType ${endpoint.apiType}`, {
      ...details,
      apiType: endpoint.apiType
    })
  }

  const baseUrl = normalizeModelBaseUrl(definition.baseUrl)
  const maxTokens = definition.maxTokens
  const contextWindow =
    typeof maxTokens === 'number' && Number.isFinite(maxTokens) && maxTokens > 0 ? maxTokens : DEFAULT_MODEL_MAX_TOKENS
  const maxOutputTokens = definition.maxOutputTokens
  const requestParameters = normalizeModelRequestParameters(definition.requestParameters)
  const reasoning = normalizeModelReasoning(definition.reasoning, endpoint.apiType)

  const fields = {
    apiType: endpoint.apiType,
    provider: endpoint.provider,
    model: definition.model,
    modelItemId: definition.id,
    ...(baseUrl !== undefined ? { baseUrl } : {}),
    dialect: endpoint.dialect,
    credentialRef: secretRef(definition.apiKey),
    capabilities: resolveCapabilities(definition, capabilityDefaultsFor(descriptor, endpoint.dialect)),
    contextWindow,
    ...(typeof maxOutputTokens === 'number' && Number.isSafeInteger(maxOutputTokens) && maxOutputTokens > 0
      ? { maxOutputTokens }
      : {}),
    ...(Object.keys(requestParameters).length > 0 ? { requestParametersDigest: digestOf(requestParameters) } : {}),
    // the levels and the default only: display names are never sent, so renaming a level keeps the fingerprint (and
    // the reasoning stored for earlier turns replayable)
    ...(reasoning !== undefined
      ? { reasoning: { efforts: reasoning.efforts, defaultEffort: reasoning.defaultEffort } }
      : {}),
    adapterVersion: descriptor.adapterVersion
  }
  return deepFreeze({ ...fields, targetFingerprint: digestOf({ v: 1, target: fields }) })
}

export interface ResolvedRoleTarget {
  readonly role: ModelRole
  /** role whose model definition backs this role; equals `role` when the profile binds a model of its own */
  readonly backingRole: ModelRole
  readonly target: TargetIdentity
  /** frozen snapshot of the backing definition. It carries the API key: never log, persist or export it. */
  readonly definition: Readonly<ModelDefinition>
}

export type ProfileTargets = Readonly<Record<ModelRole, ResolvedRoleTarget>>

/**
 * Per-role targets of a profile. Each role is served by the model resolveProfileRoleModels picks (the settings cards
 * show the same): its own model when the profile names one that has an API key, otherwise the model of the next role
 * in its chain (MODEL_ROLE_CHAINS). The main model is required.
 * A key of only whitespace is no key (the role inherits). A key that cannot be sent is a key: that role fails with
 * invalid_credential instead of silently running on another model.
 */
export function resolveProfileTargets(
  profile: ModelProfile,
  definitions: readonly ModelDefinition[],
  registry: DescriptorSource
): ProfileTargets {
  const roles = resolveProfileRoleModels(profile, definitions)
  if (!roles) {
    throw new ModelTargetError('missing_definition', 'Profile main model is not defined', {
      role: 'main',
      modelItemId: profile.globalModelId
    })
  }
  // a target for each role served by its own model, in role order; every other role shares its backing role's target
  const owned = new Map<ModelRole, ResolvedRoleTarget>()
  for (const role of MODEL_ROLES) {
    if (roles[role].backingRole !== role) continue
    const snapshot = snapshotModelDefinition(roles[role].model)
    owned.set(
      role,
      deepFreeze({ role, backingRole: role, target: resolveTargetIdentity(snapshot, registry, role), definition: snapshot })
    )
  }
  const targetOf = (role: ModelRole): ResolvedRoleTarget => {
    const backing = owned.get(roles[role].backingRole)
    if (!backing) throw new Error(`Role ${role} is backed by role ${roles[role].backingRole}, which has no model of its own`)
    if (backing.role === role) return backing
    return deepFreeze({ role, backingRole: backing.backingRole, target: backing.target, definition: backing.definition })
  }
  return deepFreeze({
    main: targetOf('main'),
    action: targetOf('action'),
    thinking: targetOf('thinking'),
    compaction: targetOf('compaction')
  })
}
