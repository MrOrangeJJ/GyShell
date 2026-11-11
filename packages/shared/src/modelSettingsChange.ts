import {
  isReasoningEffort,
  normalizeProfileEfforts,
  type ModelProfileKind,
  type ProfileEfforts,
  type ReasoningEffort
} from './modelReasoning'
import { isModelRole, type ModelRole } from './modelRoles'
import { profileEffortControl, type ProfileEffortModelEntry, type ProfileRoleModelIds } from './modelProfiles'

/**
 * One change to the model settings: a model or a profile saved or deleted, the active profile chosen, or the effort
 * of one profile role set. It is the only way any client (a window, the phone, the terminal app) changes the model
 * settings. A window applies it at once to the copy it shows, and the backend applies it, inside its settings queue,
 * to the settings as they are stored when it runs. A change names only what it changes, so it never restores an older
 * copy of anything else: edits made meanwhile by this window, another window or another client are all kept.
 */

/** What applying a change reads from a stored model. */
export interface ModelSettingsEntry extends ProfileEffortModelEntry {
  readonly id: string
}

/** What applying a change reads from a stored profile. */
export interface ModelSettingsProfileEntry extends ProfileRoleModelIds {
  readonly id: string
  readonly kind?: ModelProfileKind
  readonly efforts?: ProfileEfforts
}

export type ModelSettingsChange<
  Model extends ModelSettingsEntry = ModelSettingsEntry,
  Profile extends ModelSettingsProfileEntry = ModelSettingsProfileEntry
> =
  | { readonly type: 'upsertModel'; readonly model: Model }
  | { readonly type: 'removeModel'; readonly id: string }
  | { readonly type: 'upsertProfile'; readonly profile: Profile }
  | { readonly type: 'removeProfile'; readonly id: string }
  | { readonly type: 'setActiveProfile'; readonly id: string }
  | {
      readonly type: 'setProfileEffort'
      readonly profileId: string
      readonly role: ModelRole
      readonly effort: ReasoningEffort
    }

export interface ModelSettingsLists<Model extends ModelSettingsEntry, Profile extends ModelSettingsProfileEntry> {
  readonly items: readonly Model[]
  readonly profiles: readonly Profile[]
  readonly activeProfileId: string
}

/**
 * A model settings change refused for what it asks (an unknown profile, role or level, an effort the profile cannot
 * have): nothing was stored, and the same change would be refused again. Other failures of a change are not this.
 */
export class ModelSettingsChangeRefusedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ModelSettingsChangeRefusedError'
  }
}

const refused = (message: string): ModelSettingsChangeRefusedError => new ModelSettingsChangeRefusedError(message)

const upsert = <T extends { readonly id: string }>(list: readonly T[], entry: T): T[] => {
  const index = list.findIndex((existing) => existing.id === entry.id)
  if (index === -1) return [...list, entry]
  const next = list.slice()
  next[index] = entry
  return next
}

/**
 * `incoming` with the efforts of the stored profile of its id (none for a new profile). Efforts change only through
 * setProfileEffort: a profile saved from a copy taken before an effort was set elsewhere (the phone, another window)
 * would otherwise wipe that effort. A profile saved as global keeps only its `main` effort, as settings normalization
 * stores it, so a window's copy shows no role effort the backend has dropped.
 */
function withStoredEfforts<Profile extends ModelSettingsProfileEntry>(incoming: Profile, stored: Profile | undefined): Profile {
  const { efforts: _ignored, ...rest } = incoming
  const efforts =
    incoming.kind === 'global' && stored?.efforts !== undefined
      ? normalizeProfileEfforts(stored.efforts, 'global')
      : stored?.efforts
  return (efforts !== undefined ? { ...rest, efforts } : rest) as Profile
}

/**
 * The model settings with `change` applied; `models` is not modified. A saved entry replaces the one with its id in
 * place, or is added at the end; a saved profile keeps the stored efforts and ignores its own. Deleting the active
 * profile makes the first one left active (none left: no active profile). Choosing a profile throws when it does not
 * exist (deleted meanwhile). Setting an effort stores the level as chosen (calls clamp it to the model) and throws
 * for an unknown profile, role or level, for a role other than `main` of a global profile (one effort for every
 * call), and for a role whose model offers no effort levels (profileEffortControl: the windows show no select for it).
 * Each refusal throws a ModelSettingsChangeRefusedError.
 */
export function applyModelSettingsChange<
  Model extends ModelSettingsEntry,
  Profile extends ModelSettingsProfileEntry,
  Lists extends ModelSettingsLists<Model, Profile>
>(models: Lists, change: ModelSettingsChange<Model, Profile>): Lists {
  switch (change.type) {
    case 'upsertModel':
      return { ...models, items: upsert(models.items, change.model) }
    case 'removeModel':
      return { ...models, items: models.items.filter((item) => item.id !== change.id) }
    case 'upsertProfile': {
      const stored = models.profiles.find((profile) => profile.id === change.profile.id)
      return { ...models, profiles: upsert(models.profiles, withStoredEfforts(change.profile, stored)) }
    }
    case 'removeProfile': {
      const profiles = models.profiles.filter((profile) => profile.id !== change.id)
      const activeProfileId =
        models.activeProfileId === change.id ? (profiles.length > 0 ? profiles[0].id : '') : models.activeProfileId
      return { ...models, profiles, activeProfileId }
    }
    case 'setActiveProfile':
      if (!models.profiles.some((profile) => profile.id === change.id)) {
        throw refused(`Unknown model profile: ${change.id}`)
      }
      return { ...models, activeProfileId: change.id }
    case 'setProfileEffort': {
      const index = models.profiles.findIndex((profile) => profile.id === change.profileId)
      if (index === -1) throw refused(`Unknown model profile: ${change.profileId}`)
      if (!isModelRole(change.role)) throw refused(`Unknown model role: ${String(change.role)}`)
      if (!isReasoningEffort(change.effort)) throw refused(`Unknown reasoning effort: ${String(change.effort)}`)
      const stored = models.profiles[index]
      if (stored.kind === 'global' && change.role !== 'main') {
        throw refused(`Profile ${change.profileId} is global: it has one effort, for role main`)
      }
      if (!profileEffortControl(stored, models.items, change.role)) {
        throw refused(`Profile ${change.profileId}: the ${change.role} model has no effort levels`)
      }
      const profiles = models.profiles.slice()
      profiles[index] = { ...stored, efforts: { ...stored.efforts, [change.role]: change.effort } }
      return { ...models, profiles }
    }
    default:
      throw refused(`Unknown model settings change: ${String((change as { type?: unknown }).type)}`)
  }
}

const isEntry = (value: unknown): value is ModelSettingsEntry =>
  typeof value === 'object' &&
  value !== null &&
  !Array.isArray(value) &&
  typeof (value as { id?: unknown }).id === 'string' &&
  (value as { id: string }).id.length > 0

const isProfileEntry = (value: unknown): value is ModelSettingsProfileEntry =>
  isEntry(value) && typeof (value as { globalModelId?: unknown }).globalModelId === 'string'

/**
 * A change received from another process, or undefined when it is not one: an unknown type, a missing or empty id,
 * a profile without the id of its main model, or an effort change without a known role and level. The other fields
 * of a saved model or profile are normalized where settings are written.
 */
export function parseModelSettingsChange(value: unknown): ModelSettingsChange | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const change = value as {
    type?: unknown
    id?: unknown
    model?: unknown
    profile?: unknown
    profileId?: unknown
    role?: unknown
    effort?: unknown
  }
  switch (change.type) {
    case 'upsertModel':
      return isEntry(change.model) ? { type: 'upsertModel', model: change.model } : undefined
    case 'upsertProfile':
      return isProfileEntry(change.profile) ? { type: 'upsertProfile', profile: change.profile } : undefined
    case 'removeModel':
    case 'removeProfile':
    case 'setActiveProfile':
      return typeof change.id === 'string' && change.id.length > 0 ? { type: change.type, id: change.id } : undefined
    case 'setProfileEffort':
      return typeof change.profileId === 'string' &&
        change.profileId.length > 0 &&
        isModelRole(change.role) &&
        isReasoningEffort(change.effort)
        ? { type: 'setProfileEffort', profileId: change.profileId, role: change.role, effort: change.effort }
        : undefined
    default:
      return undefined
  }
}
