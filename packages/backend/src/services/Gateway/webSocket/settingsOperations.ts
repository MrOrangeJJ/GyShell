import {
  isModelRole,
  isReasoningEffort,
  parseModelSettingsChange,
} from "@gyshell/shared";
import { readAcknowledgedExperimentalToolNames } from "../sharedOperations";
import {
  bridgeOperation,
  unavailable,
  type WebSocketOperations,
} from "./operation";
import { asModelSettingsRefusal, badRequest } from "./rpcErrors";
import {
  readObject,
  readPolicyListName,
  readString,
  type RpcParams,
} from "./rpcParams";

const MODEL_PROFILES_UNAVAILABLE =
  "Model profile APIs are not available on this websocket gateway.";

/** Settings, the model settings in them, the command policy, and the saved Agent Setting profiles. */
export const settingsOperations = {
  "models:getProfiles": async (_params, { method, bridges }) => {
    if (!bridges.profileBridge) {
      throw unavailable(method, MODEL_PROFILES_UNAVAILABLE);
    }
    return bridges.profileBridge.getProfiles();
  },
  "models:setActiveProfile": bridgeOperation(
    "profileBridge",
    "setActiveProfile",
    {
      unavailable: MODEL_PROFILES_UNAVAILABLE,
      params: (params) => [readString(params, "profileId")],
      failure: asModelSettingsRefusal,
    },
  ),
  /** The chat effort switch of the phone and the CLI: the same settings change as the window's selects. */
  "models:setProfileEffort": bridgeOperation(
    "profileBridge",
    "setProfileEffort",
    {
      unavailable: MODEL_PROFILES_UNAVAILABLE,
      params: (params) => [
        readString(params, "profileId"),
        readModelRole(params),
        readReasoningEffort(params),
      ],
      failure: asModelSettingsRefusal,
    },
  ),

  "settings:get": bridgeOperation("settingsBridge", "getSettings"),
  "settings:set": bridgeOperation("settingsBridge", "setSettings", {
    params: (params) => [readObject(params, "settings")],
    failure: asModelSettingsRefusal,
  }),
  /** The one way to change the model settings, as the window's settings:changeModels. */
  "settings:changeModels": bridgeOperation("settingsBridge", "changeModels", {
    params: (params) => {
      const change = parseModelSettingsChange(params.change);
      if (!change) {
        throw badRequest("Missing or invalid parameter: change");
      }
      return [change];
    },
    failure: asModelSettingsRefusal,
  }),

  "settings:getCommandPolicyLists": bridgeOperation(
    "commandPolicyBridge",
    "getLists",
  ),
  "settings:addCommandPolicyRule": bridgeOperation(
    "commandPolicyBridge",
    "addRule",
    {
      params: (params) => [
        readPolicyListName(params),
        readString(params, "rule"),
      ],
    },
  ),
  "settings:deleteCommandPolicyRule": bridgeOperation(
    "commandPolicyBridge",
    "deleteRule",
    {
      params: (params) => [
        readPolicyListName(params),
        readString(params, "rule"),
      ],
    },
  ),

  "agentSettings:get": bridgeOperation("agentSettingsBridge", "get"),
  "agentSettings:saveCurrent": bridgeOperation(
    "agentSettingsBridge",
    "saveCurrent",
  ),
  "agentSettings:apply": bridgeOperation("agentSettingsBridge", "apply", {
    params: (params) => [
      readString(params, "profileId"),
      readAcknowledgedExperimentalToolNames(
        params.acknowledgedExperimentalToolNames,
      ),
    ],
  }),
  "agentSettings:overwrite": bridgeOperation(
    "agentSettingsBridge",
    "overwrite",
    { params: (params) => [readString(params, "profileId")] },
  ),
  "agentSettings:delete": bridgeOperation("agentSettingsBridge", "delete", {
    params: (params) => [readString(params, "profileId")],
  }),
} satisfies WebSocketOperations;

/** No role means the main one. */
function readModelRole(params: RpcParams) {
  const role: unknown = params.role ?? "main";
  if (!isModelRole(role)) {
    throw badRequest("Missing or invalid parameter: role");
  }
  return role;
}

function readReasoningEffort(params: RpcParams) {
  const effort: unknown = params.effort;
  if (!isReasoningEffort(effort)) {
    throw badRequest("Missing or invalid parameter: effort");
  }
  return effort;
}
