import {
  acknowledged,
  bridgeOperation,
  unavailable,
  type WebSocketOperations,
} from "./operation";
import {
  readInteger,
  readObject,
  readString,
  readStringArray,
  readText,
} from "./rpcParams";

const MAX_TERMINAL_SIZE = 1000;

export const terminalOperations = {
  "terminal:list": async (_params, { method, bridges }) => {
    if (!bridges.terminalBridge) {
      throw unavailable(
        method,
        "Terminal listing is not available on this websocket gateway.",
      );
    }
    return { terminals: bridges.terminalBridge.listTerminals() };
  },
  "terminal:createTab": bridgeOperation("terminalBridge", "createTab", {
    unavailable:
      "Terminal creation is not available on this websocket gateway.",
    params: (params) => [readObject(params, "config")],
    answer: (created) => ({ id: created.id }),
  }),
  "terminal:write": bridgeOperation("terminalBridge", "write", {
    unavailable: "Terminal write is not available on this websocket gateway.",
    params: (params) => [
      readString(params, "terminalId"),
      readString(params, "data"),
    ],
    answer: acknowledged,
  }),
  "terminal:writePaths": bridgeOperation("terminalBridge", "writePaths", {
    params: (params) => [
      readString(params, "terminalId"),
      readStringArray(params, "paths", "paths must be string array."),
    ],
    answer: acknowledged,
  }),
  "terminal:resize": bridgeOperation("terminalBridge", "resize", {
    unavailable: "Terminal resize is not available on this websocket gateway.",
    params: (params) => [
      readString(params, "terminalId"),
      readInteger(params, "cols", 1, MAX_TERMINAL_SIZE),
      readInteger(params, "rows", 1, MAX_TERMINAL_SIZE),
    ],
    answer: acknowledged,
  }),
  "terminal:kill": bridgeOperation("terminalBridge", "kill", {
    unavailable: "Terminal close is not available on this websocket gateway.",
    params: (params) => [readString(params, "terminalId")],
    answer: acknowledged,
  }),
  "terminal:reconnect": bridgeOperation("terminalBridge", "reconnect", {
    params: (params) => [readString(params, "terminalId")],
  }),
  "terminal:setSelection": bridgeOperation("terminalBridge", "setSelection", {
    params: (params) => [
      readString(params, "terminalId"),
      readText(params, "selectionText"),
    ],
    answer: acknowledged,
  }),
  "terminal:getBufferDelta": bridgeOperation(
    "terminalBridge",
    "getBufferDelta",
    {
      params: (params) => [
        readString(params, "terminalId"),
        readInteger(params, "fromOffset", 0, Number.MAX_SAFE_INTEGER),
      ],
    },
  ),
  "terminal:getActivities": bridgeOperation("terminalBridge", "getActivities", {
    params: (params) => [readString(params, "terminalId")],
  }),
  "terminal:generateCommandDraft": bridgeOperation(
    "terminalBridge",
    "generateCommandDraft",
    {
      params: (params) => [
        readString(params, "terminalId"),
        readString(params, "prompt"),
        readString(params, "profileId"),
      ],
    },
  ),
} satisfies WebSocketOperations;
