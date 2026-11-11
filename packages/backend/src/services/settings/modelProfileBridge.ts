import {
  profileEffortSummary,
  type ModelRole,
  type ProfileSummary,
  type ReasoningEffort,
} from "@gyshell/shared";
import type { BackendSettings } from "../../types";
import type { AgentSettingProfileService } from "../AgentSettingProfileService";
import type { ISettingsRuntime } from "../runtimeContracts";

/** The profile list remote clients get (models:getProfiles and the profile changes answer with it). */
export interface ModelProfileList {
  activeProfileId: string;
  profiles: ProfileSummary[];
}

/** What the gateway's model profile methods call; the same for the desktop app and the headless backend. */
export interface ModelProfileBridge {
  getProfiles(): ModelProfileList;
  setActiveProfile(profileId: string): Promise<ModelProfileList>;
  setProfileEffort(
    profileId: string,
    role: ModelRole,
    effort: ReasoningEffort,
  ): Promise<ModelProfileList>;
}

/**
 * The model profiles as remote clients (phone, CLI) list them: each with the model name of its main model, its kind
 * and the effort its chat switch shows (the window's rule, profileEffortSummary).
 */
export function summarizeModelProfiles(
  settings: BackendSettings,
): ModelProfileList {
  const items = settings.models.items;
  const modelNameById = new Map(items.map((item) => [item.id, item.model]));
  return {
    activeProfileId: settings.models.activeProfileId,
    profiles: settings.models.profiles.map((profile) => ({
      id: profile.id,
      name: profile.name,
      globalModelId: profile.globalModelId,
      modelName: modelNameById.get(profile.globalModelId),
      ...profileEffortSummary(profile, items),
    })),
  };
}

/**
 * The model profile part of the gateway's profile bridge, the same for the desktop app and the headless backend.
 * Choosing the active profile and setting an effort are each one model settings change, applied to the settings as
 * stored when it runs in the settings queue, so a model or profile saved meanwhile by a window or another client is
 * kept. The change itself refuses what cannot be set (applyModelSettingsChange): every client gets the same answer.
 */
export function createModelProfileBridge(deps: {
  settingsService: ISettingsRuntime;
  agentSettingProfileService: Pick<
    AgentSettingProfileService,
    "changeModelSettings"
  >;
}): ModelProfileBridge {
  return {
    getProfiles: () =>
      summarizeModelProfiles(deps.settingsService.getSettings()),
    setActiveProfile: async (profileId) =>
      summarizeModelProfiles(
        await deps.agentSettingProfileService.changeModelSettings({
          type: "setActiveProfile",
          id: profileId,
        }),
      ),
    /**
     * Sets the effort of one role, as the window's effort selects do. The level is stored as chosen; calls and the
     * summary clamp it to the model.
     */
    setProfileEffort: async (profileId, role, effort) =>
      summarizeModelProfiles(
        await deps.agentSettingProfileService.changeModelSettings({
          type: "setProfileEffort",
          profileId,
          role,
          effort,
        }),
      ),
  };
}
