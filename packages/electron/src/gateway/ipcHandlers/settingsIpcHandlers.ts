import { parseModelSettingsChange } from "@gyshell/shared";
import type { AgentSettingOperationResult } from "../../../../backend/src/services/AgentSettingProfileService";
import {
  broadcastAgentSettingResult,
  readAcknowledgedExperimentalToolNames,
} from "../../../../backend/src/services/Gateway/sharedOperations";
import {
  assertSettingsPatchDoesNotEnableExperimentalTools,
  isExperimentalToolConfirmationRequired,
} from "../../../../backend/src/services/settings/experimentalToolConsent";
import type { BackendSettings } from "../../../../backend/src/types";
import type {
  AccessTokenIpcRequests,
  AgentSettingsIpcRequests,
  SettingsIpcRequests,
  SettingsIpcSyncRequests,
  UiSettingsIpcRequests,
} from "../ipcContract/settingsIpc";
import type {
  IpcRequestHandlers,
  IpcSyncRequestHandlers,
} from "../ipcRegistration";
import { normalizeSyncSettingsPatch } from "../settingsSyncPatch";
import type {
  AccessTokenRuntime,
  ElectronGatewayIpcServices,
} from "./services";
import { updateWindowsTitleBarTheme } from "./windowsTitleBarTheme";
import { applyWsGatewayConfig } from "./wsGatewayConfig";

const NO_ACCESS_TOKENS: AccessTokenRuntime = {
  listTokens: async () => [],
  createToken: async () => {
    throw new Error("Access token service is not configured.");
  },
  deleteToken: async () => false,
};

type SettingsHandlerServices = Pick<
  ElectronGatewayIpcServices,
  | "gateway"
  | "agentService"
  | "commandPolicyService"
  | "settingsService"
  | "uiSettingsStore"
  | "themeStore"
  | "wsGatewayControlService"
  | "agentSettingProfileService"
  | "accessTokenService"
>;

/** Backend and UI settings, the command policy, access tokens, and the saved Agent Setting profiles. */
export function createSettingsIpcHandlers(services: SettingsHandlerServices): {
  requests: IpcRequestHandlers<
    SettingsIpcRequests &
      UiSettingsIpcRequests &
      AccessTokenIpcRequests &
      AgentSettingsIpcRequests
  >;
  syncRequests: IpcSyncRequestHandlers<SettingsIpcSyncRequests>;
} {
  const {
    agentService,
    commandPolicyService,
    settingsService,
    uiSettingsStore,
    agentSettingProfileService,
    accessTokenService = NO_ACCESS_TOKENS,
  } = services;
  return {
    requests: {
      "settings:get": async () => {
        return settingsService.getSettings();
      },
      "settings:set": async (_event, settings) => {
        const ws = settings?.gateway?.ws;
        await agentSettingProfileService.applySettingsPatch(
          // the contract's copy names the tunnel types by their values, the backend's by its enum
          settings as Partial<BackendSettings>,
          ws
            ? async () => {
                await applyWsGatewayConfig(services, ws);
              }
            : undefined,
        );
      },
      // one change to the model settings, applied to the stored settings in the settings queue
      "settings:changeModels": async (_event, value: unknown) => {
        const change = parseModelSettingsChange(value);
        if (!change) throw new Error("Invalid model settings change");
        await agentSettingProfileService.changeModelSettings(change);
      },
      "settings:setWsGatewayAccess": async (_event, access) => {
        const current = settingsService.getSettings();
        return applyWsGatewayConfig(services, {
          access,
          port: current.gateway.ws.port,
          allowedCidrs: current.gateway.ws.allowedCidrs,
        });
      },
      "settings:setWsGatewayConfig": async (_event, ws) => {
        return applyWsGatewayConfig(services, ws);
      },
      "settings:openCommandPolicyFile": async () => {
        await commandPolicyService.openPolicyFile();
      },
      "settings:getCommandPolicyLists": async () => {
        return await commandPolicyService.getLists();
      },
      "settings:addCommandPolicyRule": async (_event, listName, rule) => {
        return await agentSettingProfileService.addCommandPolicyRule(
          listName,
          rule,
        );
      },
      "settings:deleteCommandPolicyRule": async (_event, listName, rule) => {
        return await agentSettingProfileService.deleteCommandPolicyRule(
          listName,
          rule,
        );
      },

      "ui-settings:get": async () => {
        return uiSettingsStore.getSettings();
      },
      "ui-settings:set": async (_event, settings) => {
        uiSettingsStore.setSettings(settings);
        updateWindowsTitleBarTheme(services);
      },

      "access-tokens:list": async () => {
        return await accessTokenService.listTokens();
      },
      "access-tokens:create": async (_event, name) => {
        return await accessTokenService.createToken(name);
      },
      "access-tokens:delete": async (_event, id) => {
        return await accessTokenService.deleteToken(id);
      },

      ...createAgentSettingsHandlers(services),
    },
    syncRequests: {
      "settings:setSync": (_event, settings) => {
        try {
          const patch = normalizeSyncSettingsPatch(settings);
          assertSettingsPatchDoesNotEnableExperimentalTools(
            settingsService.getSettings().tools?.builtIn,
            patch,
          );
          settingsService.setSettings(patch);
          const currentSettings = settingsService.getSettings();
          agentService.updateSettings(currentSettings);
          return { ok: true };
        } catch (error) {
          return {
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          };
        }
      },
    },
  };
}

function createAgentSettingsHandlers({
  gateway,
  agentService,
  settingsService,
  agentSettingProfileService,
}: SettingsHandlerServices): IpcRequestHandlers<AgentSettingsIpcRequests> {
  const announce = (result: AgentSettingOperationResult): void => {
    agentService.updateSettings(settingsService.getSettings());
    broadcastAgentSettingResult(gateway, result);
  };
  return {
    "agentSettings:get": async () => {
      return agentSettingProfileService.getState();
    },
    "agentSettings:saveCurrent": async () => {
      const result = await agentSettingProfileService.saveCurrent();
      announce(result);
      return result;
    },
    "agentSettings:apply": async (
      _event,
      profileId,
      acknowledgedExperimentalToolNames,
    ) => {
      const result = await agentSettingProfileService.apply(
        profileId,
        readAcknowledgedExperimentalToolNames(
          acknowledgedExperimentalToolNames,
        ),
      );
      if (!isExperimentalToolConfirmationRequired(result)) {
        announce(result);
      }
      return result;
    },
    "agentSettings:overwrite": async (_event, profileId) => {
      const result = await agentSettingProfileService.overwrite(profileId);
      announce(result);
      return result;
    },
    "agentSettings:delete": async (_event, profileId) => {
      const result = await agentSettingProfileService.delete(profileId);
      announce(result);
      return result;
    },
  };
}
