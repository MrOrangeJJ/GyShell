import { MODEL_ROLES, modelApiKeyState, profileRequestedEffort, type ModelRole, type ReasoningEffort } from '@gyshell/shared'
import type { ModelDefinition, ModelProfile } from '../../types'
import { createBuiltinProviderRegistry } from './adapters'
import { createModelCallGate, type ModelCallGate, type ModelCallSpan, type ModelRoleBinding, type RoleEfforts } from './callGate'
import type { ProviderRegistrationV1, TargetIdentity } from './contracts'
import {
  ModelTargetError,
  resolveProfileTargets,
  resolveTargetIdentity,
  snapshotModelDefinition,
  type ProfileTargets,
  type ProviderRegistry
} from './registry'

/**
 * Production wiring of the ModelCallGate (call sites receive a gate, never a raw client). A profile's
 * gate binds every role that has a model of its own; roles without one inherit through the gate's role chain, which is
 * the resolveProfileTargets fallback order. Each role's client comes from its target's adapter registration, so the
 * adapter, not the client library, picks the endpoint. Each calling role asks for the effort its profile stores.
 */

export interface ModelGateOptions {
  /** adapter registrations; defaults to the built-in adapters */
  readonly registry?: ProviderRegistry<ProviderRegistrationV1>
  readonly onSpan?: (span: ModelCallSpan) => void
}

export interface SingleModelGateOptions extends ModelGateOptions {
  /**
   * effort of every call, whichever role makes it (one model, one effort, as a global profile: its `efforts.main`);
   * undefined = the model's default level
   */
  readonly effort?: ReasoningEffort
}

export interface ProfileModelGate {
  readonly targets: ProfileTargets
  readonly gate: ModelCallGate
}

/** Gate binding of one resolved target: the client of `definition` built by the target's adapter. */
export function createRoleBinding(
  role: ModelRole,
  target: TargetIdentity,
  definition: Readonly<ModelDefinition>,
  registry: ProviderRegistry<ProviderRegistrationV1>
): ModelRoleBinding {
  const registration = registry.get(target.apiType)
  if (!registration) {
    throw new ModelTargetError('unregistered_api', `No adapter is registered for apiType ${target.apiType}`, {
      role,
      modelItemId: target.modelItemId,
      apiType: target.apiType
    })
  }
  return {
    target,
    transportFactory: () => registration.createTransport(definition)
  }
}

/**
 * Effort each calling role of a profile asks for: a global profile's one effort for every call, otherwise each role's
 * own (also when the role inherits another role's model). A role without one runs at its model's default level.
 */
export function profileRoleEfforts(profile: ModelProfile): RoleEfforts {
  const efforts: Partial<Record<ModelRole, ReasoningEffort>> = {}
  for (const role of MODEL_ROLES) {
    const effort = profileRequestedEffort(profile, role)
    if (effort !== undefined) efforts[role] = effort
  }
  return Object.freeze(efforts)
}

function oneEffortForEveryRole(effort: ReasoningEffort): RoleEfforts {
  return Object.freeze(Object.fromEntries(MODEL_ROLES.map((role) => [role, effort])))
}

/** Targets and gate of one model profile. Throws ModelTargetError when the profile cannot be served. */
export function createProfileModelGate(
  profile: ModelProfile,
  definitions: readonly ModelDefinition[],
  options: ModelGateOptions = {}
): ProfileModelGate {
  const registry = options.registry ?? createBuiltinProviderRegistry()
  const targets = resolveProfileTargets(profile, definitions, registry)
  const roles: Partial<Record<ModelRole, ModelRoleBinding>> = {}
  for (const role of MODEL_ROLES) {
    const resolved = targets[role]
    if (resolved.backingRole !== role) continue
    roles[role] = createRoleBinding(role, resolved.target, resolved.definition, registry)
  }
  const gate = createModelCallGate({
    roles,
    efforts: profileRoleEfforts(profile),
    registry,
    ...(options.onSpan ? { onSpan: options.onSpan } : {})
  })
  return { targets, gate }
}

/** Gate serving only the main role from one definition (callers that use a single model, e.g. the command draft). */
export function createSingleModelGate(
  definition: ModelDefinition,
  options: SingleModelGateOptions = {}
): { readonly target: TargetIdentity; readonly gate: ModelCallGate } {
  const registry = options.registry ?? createBuiltinProviderRegistry()
  const snapshot = snapshotModelDefinition(definition)
  const target = resolveTargetIdentity(snapshot, registry, 'main')
  const gate = createModelCallGate({
    roles: { main: createRoleBinding('main', target, snapshot, registry) },
    ...(options.effort !== undefined ? { efforts: oneEffortForEveryRole(options.effort) } : {}),
    registry,
    ...(options.onSpan ? { onSpan: options.onSpan } : {})
  })
  return { target, gate }
}

/** The gate made for a settings profile, or why there is none. */
export type ProfileGateResolution<G> =
  | { readonly kind: 'ok'; readonly profile: ModelProfile; readonly globalItem: ModelDefinition; readonly gate: G }
  | { readonly kind: 'profile_not_found' }
  | {
      readonly kind: 'global_model_unusable'
      readonly profile: ModelProfile
      /** undefined: the profile's global model is not defined */
      readonly globalItem: ModelDefinition | undefined
    }
  | {
      readonly kind: 'target_refused'
      readonly profile: ModelProfile
      readonly globalItem: ModelDefinition
      readonly error: ModelTargetError
    }

/**
 * The gate `build` makes from the profile `profileId` names and the profile's global model. That model must be defined
 * and have a key: a key of only whitespace is no key, a key that cannot be sent is refused by target resolution in
 * `build`. A ModelTargetError from `build` (e.g. an apiType without an adapter in this build) refuses the profile: it is
 * never served by another adapter. Any other error propagates.
 */
export function resolveProfileGate<G>(
  models: { readonly profiles: readonly ModelProfile[]; readonly items: readonly ModelDefinition[] },
  profileId: string,
  build: (profile: ModelProfile, globalItem: ModelDefinition) => G
): ProfileGateResolution<G> {
  const profile = models.profiles.find((candidate) => candidate.id === profileId)
  if (!profile) return { kind: 'profile_not_found' }
  const globalItem = models.items.find((item) => item.id === profile.globalModelId)
  if (!globalItem || modelApiKeyState(globalItem.apiKey) === 'missing') {
    return { kind: 'global_model_unusable', profile, globalItem }
  }
  try {
    return { kind: 'ok', profile, globalItem, gate: build(profile, globalItem) }
  } catch (error) {
    if (!(error instanceof ModelTargetError)) throw error
    return { kind: 'target_refused', profile, globalItem, error }
  }
}
