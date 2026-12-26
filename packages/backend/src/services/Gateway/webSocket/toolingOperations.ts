import { readAcknowledgedExperimentalToolNames } from "../sharedOperations";
import {
  bridgeOperation,
  unavailable,
  type WebSocketOperations,
} from "./operation";
import { readBoolean, readString, readText } from "./rpcParams";

/** What the agent works with: skills, memory, MCP servers and built-in tools. */
export const toolingOperations = {
  "skills:reload": bridgeOperation("skillBridge", "reload"),
  "skills:getAll": bridgeOperation("skillBridge", "getAll"),
  "skills:getEnabled": bridgeOperation("skillBridge", "getEnabled"),
  "skills:create": bridgeOperation("skillBridge", "create"),
  "skills:delete": bridgeOperation("skillBridge", "delete", {
    params: (params) => [readString(params, "fileName")],
  }),
  "skills:list": async (_params, { method, bridges }) => {
    if (!bridges.skillBridge) {
      throw unavailable(
        method,
        "Skill APIs are not available on this websocket gateway.",
      );
    }
    const skills = await bridges.skillBridge.listSkills();
    return { skills };
  },
  "skills:setEnabled": bridgeOperation("skillBridge", "setSkillEnabled", {
    unavailable:
      "Skill mutation APIs are not available on this websocket gateway.",
    params: (params) => [
      readString(params, "name"),
      readBoolean(params, "enabled"),
    ],
    answer: (skills) => ({ skills }),
  }),

  "memory:get": bridgeOperation("memoryBridge", "get"),
  "memory:setContent": bridgeOperation("memoryBridge", "setContent", {
    params: (params) => [readText(params, "content")],
  }),

  "tools:reloadMcp": bridgeOperation("toolsBridge", "reloadMcp"),
  "tools:getMcp": bridgeOperation("toolsBridge", "getMcp"),
  "tools:setMcpEnabled": bridgeOperation("toolsBridge", "setMcpEnabled", {
    params: (params) => [
      readString(params, "name"),
      readBoolean(params, "enabled"),
    ],
  }),
  "tools:getBuiltIn": bridgeOperation("toolsBridge", "getBuiltIn"),
  "tools:setBuiltInEnabled": bridgeOperation(
    "toolsBridge",
    "setBuiltInEnabled",
    {
      params: (params) => [
        readString(params, "name"),
        readBoolean(params, "enabled"),
        readAcknowledgedExperimentalToolNames(
          params.acknowledgedExperimentalToolNames,
        ),
      ],
    },
  ),
} satisfies WebSocketOperations;
