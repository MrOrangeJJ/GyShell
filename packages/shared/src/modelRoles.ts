/**
 * The roles of a model profile. Every model call is made for one role. A role is served by its own model when the
 * profile names a usable one, and otherwise by the model of the next role in its chain. The settings, the model layer
 * and every client read the roles and the chains from here.
 */

export const MODEL_ROLES = ['main', 'action', 'thinking', 'compaction'] as const
export type ModelRole = (typeof MODEL_ROLES)[number]

export function isModelRole(value: unknown): value is ModelRole {
  return typeof value === 'string' && (MODEL_ROLES as readonly string[]).includes(value)
}

/** The roles a composable profile may name a model of their own for. Main's model is the profile's global model. */
export type ProfileBindableRole = Exclude<ModelRole, 'main'>
export const PROFILE_BINDABLE_ROLES: readonly ProfileBindableRole[] = Object.freeze(
  MODEL_ROLES.filter((role): role is ProfileBindableRole => role !== 'main')
)

/** The profile field that names each role's model. A global profile names only main's. */
export const PROFILE_ROLE_MODEL_ID_FIELDS = Object.freeze({
  main: 'globalModelId',
  action: 'actionModelId',
  thinking: 'thinkingModelId',
  compaction: 'compactionModelId'
} as const)

/**
 * The roles whose model may serve each role, in the order they are tried: the role itself, then the roles it falls
 * back to. Action and thinking fall back to main; compaction falls back to thinking, then main. Every chain ends at
 * main, because a profile always names a main model.
 */
export const MODEL_ROLE_CHAINS: Readonly<Record<ModelRole, readonly ModelRole[]>> = Object.freeze({
  main: Object.freeze(['main'] as const),
  action: Object.freeze(['action', 'main'] as const),
  thinking: Object.freeze(['thinking', 'main'] as const),
  compaction: Object.freeze(['compaction', 'thinking', 'main'] as const)
})
