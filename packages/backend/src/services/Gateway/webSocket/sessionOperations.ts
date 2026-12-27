import { readOpaqueNonBlankWellFormedString } from "@gyshell/shared";
import { listSessions } from "../sharedOperations";
import {
  acknowledged,
  bridgeOperation,
  type WebSocketOperations,
} from "./operation";
import { badRequest, WebSocketRpcError } from "./rpcErrors";
import {
  readApprovalDecision,
  readSessionId,
  readString,
  readStringArray,
  type RpcParams,
} from "./rpcParams";
import {
  readSaveImageAttachmentPayload,
  readStartTaskInput,
  readStartTaskOptions,
} from "./taskInputParams";

/** The connection itself, the chats, and the agent runs in them. */
export const sessionOperations = {
  "gateway:ping": async () => ({ pong: true, ts: Date.now() }),

  "gateway:isSameMachine": async (_params, { isSameMachine }) => ({
    sameMachine: isSameMachine,
  }),

  "gateway:createSession": async (_params, { gateway }) => {
    const sessionId = await gateway.createSession();
    return { sessionId };
  },

  "session:list": async (_params, { gateway }) => listSessions(gateway),

  "session:get": async (params, { gateway }) => {
    const sessionId = readSessionId(params, "sessionId");
    const session = gateway.getSessionSnapshot(sessionId);
    if (!session) {
      throw new WebSocketRpcError(
        "NOT_FOUND",
        `Session not found: ${sessionId}`,
      );
    }
    return { session };
  },

  "agent:exportHistory": bridgeOperation("agentBridge", "exportHistory", {
    params: (params) => [
      readSessionId(params, "sessionId"),
      readExportMode(params),
    ],
  }),
  "agent:getAllChatHistory": bridgeOperation(
    "agentBridge",
    "getAllChatHistory",
  ),
  "agent:loadChatSession": bridgeOperation("agentBridge", "loadChatSession", {
    params: (params) => [readSessionId(params, "id")],
  }),
  "agent:getUiMessages": bridgeOperation("agentBridge", "getUiMessages", {
    params: (params) => [readSessionId(params, "id")],
  }),
  /** Updates carry long texts cut; this is the way to all of one. */
  "agent:getFullUiMessages": bridgeOperation(
    "agentBridge",
    "getFullUiMessages",
    {
      params: (params) => [
        readSessionId(params, "sessionId"),
        readStringArray(
          params,
          "messageIds",
          "messageIds must be an array of strings.",
        ),
      ],
    },
  ),

  "system:saveImageAttachment": bridgeOperation(
    "systemBridge",
    "saveImageAttachment",
    { params: (params) => [readSaveImageAttachmentPayload(params.payload)] },
  ),

  "agent:startTask": async (params, { gateway }) => {
    const { sessionId, input, options } = readStartTaskParams(params);
    await gateway.dispatchTask(sessionId, input, options);
    return acknowledged();
  },

  /** Answers as soon as the task is dispatched; the client follows the run through its events. */
  "agent:startTaskAsync": async (params, { gateway, logger }) => {
    const { sessionId, input, options } = readStartTaskParams(params);
    void gateway.dispatchTask(sessionId, input, options).catch((error) => {
      logger.error(
        `[WebSocketGatewayAdapter] Async task failed (session=${sessionId}).`,
        error,
      );
    });
    return acknowledged();
  },

  "agent:stopTask": async (params, { gateway }) => {
    await gateway.stopTask(readSessionId(params, "sessionId"));
    return acknowledged();
  },

  "agent:replyMessage": async (params, { gateway }) =>
    gateway.submitFeedback(readString(params, "messageId"), params.payload),

  "agent:replyCommandApproval": async (params, { gateway }) => {
    const approvalId = readString(params, "approvalId");
    const decision = readApprovalDecision(params);
    return gateway.submitFeedback(approvalId, { decision });
  },

  "agent:deleteChatSession": async (params, { gateway }) => {
    await gateway.deleteChatSession(readSessionId(params, "sessionId"));
    return acknowledged();
  },

  "agent:deleteChatSessions": async (params, { gateway }) => {
    await gateway.deleteChatSessions(readSessionIds(params));
    return acknowledged();
  },

  "agent:renameSession": async (params, { gateway }) => {
    const sessionId = readSessionId(params, "sessionId");
    const newTitle = readString(params, "newTitle");
    gateway.renameSession(sessionId, newTitle);
    return acknowledged();
  },

  "agent:branchFromMessage": async (params, { gateway }) => {
    const sessionId = readSessionId(params, "sessionId");
    const messageId = readString(params, "messageId");
    return await gateway.branchSessionFromMessage(sessionId, messageId);
  },

  "agent:rollbackToMessage": async (params, { gateway }) => {
    const sessionId = readSessionId(params, "sessionId");
    const messageId = readString(params, "messageId");
    return await gateway.rollbackSessionToMessage(sessionId, messageId);
  },
} satisfies WebSocketOperations;

function readStartTaskParams(params: RpcParams) {
  return {
    sessionId: readSessionId(params, "sessionId"),
    input: readStartTaskInput(params),
    options: readStartTaskOptions(params.options),
  };
}

/** Anything but "simple" is the detailed export. */
function readExportMode(params: RpcParams): "simple" | "detailed" {
  return params.mode === "simple" ? "simple" : "detailed";
}

function readSessionIds(params: RpcParams): string[] {
  const invalid = "sessionIds must be a non-empty string array.";
  if (!Array.isArray(params.sessionIds) || params.sessionIds.length === 0) {
    throw badRequest(invalid);
  }
  return params.sessionIds.map((value) => {
    const sessionId = readOpaqueNonBlankWellFormedString(value);
    if (sessionId === undefined) {
      throw badRequest(invalid);
    }
    return sessionId;
  });
}
