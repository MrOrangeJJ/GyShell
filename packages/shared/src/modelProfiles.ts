/**
 * Which model serves each role of a model profile and at which effort the role asks for it. The model layer resolves
 * a profile's targets and efforts with these, and the settings cards, the chat effort switch and the remote clients
 * show the same answers, so what a window shows is what calls do.
 */

import { modelApiKeyState } from './modelApiKey'
import { resolveModelEndpoint, type ModelEndpointInput } from './modelEndpoints'
import {
  effectiveReasoningEffort,
  isModelProfileKind,
  normalizeModelReasoning,
  normalizeProfileEfforts,
  offeredReasoningEfforts,
  type ModelProfileKind,
  type ReasoningEffort,
  type ReasoningLevelNames
} from './modelReasoning'
import { MODEL_ROLE_CHAINS, PROFILE_BINDABLE_ROLES, PROFILE_ROLE_MODEL_ID_FIELDS, type ModelRole } from './modelRoles'

/** The model ids a profile names per role (a global profile names only its main model). */
export interface ProfileRoleModelIds {
  readonly globalModelId: string
  readonly actionModelId?: string
  readonly thinkingModelId?: string
  readonly compactionModelId?: string
}

/** What resolving a role reads from a model definition. */
export interface ProfileModelEntry {
  readonly id: string
  readonly apiKey?: unknown
}

/** The model serving one role, and the role whose model it is (the role itself when the profile binds one for it). */
export interface ProfileRoleModel<Model extends ProfileModelEntry> {
  readonly backingRole: ModelRole
  readonly model: Model
}

export type ProfileRoleModels<Model extends ProfileModelEntry> = Readonly<Record<ModelRole, ProfileRoleModel<Model>>>

/**
 * Model of every role of `profile`: the model of the first role in the role's chain (MODEL_ROLE_CHAINS) that has one
 * of its own. Main has the model the profile names for it; any other role has its own model only when the profile
 * names one that exists and has an API key (a key of only whitespace is no key). Undefined when the main model does
 * not exist.
 */
export function resolveProfileRoleModels<Model extends ProfileModelEntry>(
  profile: ProfileRoleModelIds,
  items: readonly Model[]
): ProfileRoleModels<Model> | undefined {
  const find = (id: string | undefined): Model | undefined => (id ? items.find((item) => item.id === id) : undefined)
  const mainModel = find(profile.globalModelId)
  if (!mainModel) return undefined
  const owned = new Map<ModelRole, ProfileRoleModel<Model>>([['main', { backingRole: 'main', model: mainModel }]])
  for (const role of PROFILE_BINDABLE_ROLES) {
    const model = find(profile[PROFILE_ROLE_MODEL_ID_FIELDS[role]])
    if (model && modelApiKeyState(model.apiKey) !== 'missing') owned.set(role, { backingRole: role, model })
  }
  const served = (role: ModelRole): ProfileRoleModel<Model> => {
    for (const source of MODEL_ROLE_CHAINS[role]) {
      const own = owned.get(source)
      if (own) return own
    }
    throw new Error(`Role chain of ${role} does not end at main`)
  }
  return { main: served('main'), action: served('action'), thinking: served('thinking'), compaction: served('compaction') }
}

/** What reading a role's effort uses from a profile. */
export interface ProfileEffortSource {
  readonly kind?: unknown
  readonly efforts?: unknown
}

/**
 * The effort `role` asks for in `profile`: a global profile's one effort (`main`) for every role, otherwise the role's
 * own (also when the role uses another role's model); undefined when none is stored (the model's default applies).
 */
export function profileRequestedEffort(profile: ProfileEffortSource, role: ModelRole): ReasoningEffort | undefined {
  const global = profile.kind === 'global'
  return normalizeProfileEfforts(profile.efforts, global ? 'global' : 'composable')?.[global ? 'main' : role]
}

/** What showing a role's effort reads from a model definition. */
export interface ProfileEffortModelEntry extends ProfileModelEntry, ModelEndpointInput {
  readonly reasoning?: unknown
}

/** An effort select: the levels the role's model offers and the level its calls run at. */
export interface ProfileEffortControl {
  readonly options: readonly ReasoningEffort[]
  /** the effort calls of the role use: the stored one (or the model default) clamped to the model */
  readonly value: ReasoningEffort
  /** the model serving the role */
  readonly modelId: string
  /** the model's display names of offered levels (reasoningLevelLabel shows them); absent when it names none */
  readonly names?: ReasoningLevelNames
}

/**
 * The effort select of one role of a profile; undefined when the model serving the role has no reasoning section
 * (its calls send no reasoning field) or the profile's main model does not exist. The chat switch, the profile cards,
 * the remote profile summary and the gateway's effort check all read it, so every client shows what calls use.
 */
export function profileEffortControl<Model extends ProfileEffortModelEntry>(
  profile: ProfileRoleModelIds & ProfileEffortSource,
  items: readonly Model[],
  role: ModelRole
): ProfileEffortControl | undefined {
  const model = resolveProfileRoleModels(profile, items)?.[role].model
  if (!model) return undefined
  const section = normalizeModelReasoning(model.reasoning, resolveModelEndpoint(model).apiType)
  const value = effectiveReasoningEffort(section, profileRequestedEffort(profile, role))
  if (!section || value === undefined) return undefined
  return {
    options: offeredReasoningEfforts(section),
    value,
    modelId: model.id,
    ...(section.names ? { names: section.names } : {})
  }
}

/** What a remote client (phone, CLI) shows of a profile's effort: its kind and the chat switch of its main role. */
export interface ProfileEffortSummary {
  readonly kind?: ModelProfileKind
  /** the level calls of the main role run at; absent when the main model has no reasoning section */
  readonly effort?: ReasoningEffort
  /** the levels the main model offers; present exactly when `effort` is */
  readonly effortOptions?: readonly ReasoningEffort[]
  /** the main model's display names of offered levels; only with `effortOptions`, absent when it names none */
  readonly effortNames?: ReasoningLevelNames
}

/** One profile as remote clients (phone, CLI) list it (models:getProfiles). */
export interface ProfileSummary extends ProfileEffortSummary {
  readonly id: string
  readonly name: string
  readonly globalModelId: string
  /** the model name of the profile's main model; absent when that model does not exist */
  readonly modelName?: string
}

/** The effort fields of `profile` in the remote profile summary; only the known ones are present. */
export function profileEffortSummary<Model extends ProfileEffortModelEntry>(
  profile: ProfileRoleModelIds & ProfileEffortSource,
  items: readonly Model[]
): ProfileEffortSummary {
  const control = profileEffortControl(profile, items, 'main')
  return {
    ...(isModelProfileKind(profile.kind) ? { kind: profile.kind } : {}),
    ...(control
      ? {
          effort: control.value,
          effortOptions: control.options,
          ...(control.names ? { effortNames: control.names } : {})
        }
      : {})
  }
}
