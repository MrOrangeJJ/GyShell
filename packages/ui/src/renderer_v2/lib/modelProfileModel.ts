import {
  PROFILE_BINDABLE_ROLES,
  PROFILE_ROLE_MODEL_ID_FIELDS,
  modelApiKeyState,
  profileEffortControl,
  resolveProfileRoleModels,
  type ModelProfileKind,
  type ModelRole,
  type ProfileBindableRole,
  type ProfileEffortControl,
  type ReasoningEffort,
} from "@gyshell/shared";
import type { AppSettings, ModelDefinition } from "./ipcTypes";

/**
 * Pure model of the model profile cards and the chat effort switch. Which
 * model serves a role and at which effort come from the shared helpers the
 * model layer resolves calls with (resolveProfileRoleModels,
 * profileEffortControl), so a card, the chat switch and the remote clients
 * show what calls use.
 */

// the effort select of one role (shared with the remote profile summary)
export { profileEffortControl, type ProfileEffortControl };

export type ModelProfile = AppSettings["models"]["profiles"][number];

export interface ProfileEffortStore {
  setProfileEffort(
    profileId: string,
    role: ModelRole,
    effort: ReasoningEffort,
  ): Promise<void>;
}

/**
 * What picking `effort` in an effort select does; the chat switch and the
 * cards both use it. Picking the level shown writes nothing: a select can
 * report its shown value again, and storing it would replace a choice the
 * model clamps (e.g. xhigh shown as high). Any other level is stored for the
 * role as chosen (setProfileEffort).
 */
export function selectProfileEffort(
  store: ProfileEffortStore,
  profileId: string,
  role: ModelRole,
  control: ProfileEffortControl,
  effort: ReasoningEffort,
): Promise<void> {
  if (effort === control.value) return Promise.resolve();
  return store.setProfileEffort(profileId, role, effort);
}

/** How one role row of a composable card reads. */
export interface ProfileRoleRow {
  /** the model select's value: the model the profile names for the role; "" = the role uses another role's model */
  readonly selected: string;
  /** whose model "" means: main, or thinking for compaction when thinking uses a model of its own */
  readonly inheritsFrom: "main" | "thinking";
  /** the role names a model without an API key, so its calls use the inheritsFrom model */
  readonly noKey: boolean;
  readonly effort?: ProfileEffortControl;
}

/**
 * One role row of a composable card, read with the chain calls use: a role
 * uses its own model only when the model exists and has an API key; action
 * and thinking otherwise use main, compaction the thinking role's model. A
 * role naming a model that no longer exists shows "" (it uses the inherited
 * model, nothing to warn about); one naming a model without a key keeps
 * showing it, with a note.
 */
export function profileRoleRow(
  profile: ModelProfile,
  items: readonly ModelDefinition[],
  role: ProfileBindableRole,
): ProfileRoleRow {
  const roles = resolveProfileRoleModels(profile, items);
  const id = profile[PROFILE_ROLE_MODEL_ID_FIELDS[role]] ?? "";
  const named = id ? items.find((item) => item.id === id) : undefined;
  return {
    selected: named ? id : "",
    inheritsFrom:
      role === "compaction" && roles?.thinking.backingRole === "thinking"
        ? "thinking"
        : "main",
    noKey: named !== undefined && modelApiKeyState(named.apiKey) === "missing",
    effort: profileEffortControl(profile, items, role),
  };
}

/** `profile` with `role` bound to `modelId` ("" = use the inherited model). */
export function withRoleModel(
  profile: ModelProfile,
  role: ProfileBindableRole,
  modelId: string,
): ModelProfile {
  const next: ModelProfile = { ...profile };
  const field = PROFILE_ROLE_MODEL_ID_FIELDS[role];
  if (modelId) next[field] = modelId;
  else delete next[field];
  return next;
}

/**
 * A new profile of `kind`: the first model with an API key (else
 * the first model, else none), no stored efforts, so model defaults apply.
 */
export function newProfile(
  kind: ModelProfileKind,
  items: readonly ModelDefinition[],
  id: string,
  name: string,
): ModelProfile {
  const model =
    items.find((item) => modelApiKeyState(item.apiKey) !== "missing") ??
    items[0];
  return { id, name, kind, globalModelId: model?.id ?? "" };
}

/**
 * `profile` as a global profile: the role models are dropped (settings
 * normalization would keep a "global" profile that names other role models
 * composable) and only the main effort stays (the store keeps stored efforts;
 * normalization drops the role ones).
 */
export function asGlobalProfile(profile: ModelProfile): ModelProfile {
  const next: ModelProfile = { ...profile, kind: "global" };
  for (const role of PROFILE_BINDABLE_ROLES) {
    delete next[PROFILE_ROLE_MODEL_ID_FIELDS[role]];
  }
  return next;
}

/** `profile` as a composable profile: the model and effort stay as the Global row; every other role inherits. */
export function asComposableProfile(profile: ModelProfile): ModelProfile {
  return { ...profile, kind: "composable" };
}
