import { listSessions } from "../../../../backend/src/services/Gateway/sharedOperations";
import type {
  AgentIpcRequests,
  SessionIpcRequests,
} from "../ipcContract/agentIpc";
import type { IpcRequestHandlers } from "../ipcRegistration";
import { saveConversationExport } from "./conversationExport";
import type { ElectronGatewayIpcServices } from "./services";

/** The chats, the agent runs in them, and what a window reads of their history. */
export function createAgentIpcHandlers({
  gateway,
  agentService,
  uiHistoryService,
}: Pick<
  ElectronGatewayIpcServices,
  "gateway" | "agentService" | "uiHistoryService"
>): IpcRequestHandlers<AgentIpcRequests & SessionIpcRequests> {
  return {
    "agent:startTask": async (_event, sessionId, userInput, options) => {
      return gateway.dispatchTask(sessionId, userInput, options);
    },
    "agent:stopTask": async (_event, sessionId) => {
      return gateway.stopTask(sessionId);
    },
    "agent:replyMessage": async (_event, messageId, payload) => {
      console.log(
        `[ElectronGatewayIpcAdapter] Received replyMessage for messageId=${messageId}:`,
        payload,
      );
      return gateway.submitFeedback(messageId, payload);
    },
    "agent:replyCommandApproval": async (_event, approvalId, decision) => {
      return gateway.submitFeedback(approvalId, { decision });
    },
    "agent:deleteChatSession": async (_event, sessionId) => {
      await gateway.deleteChatSession(sessionId);
    },
    "agent:deleteChatSessions": async (_event, sessionIds) => {
      await gateway.deleteChatSessions(sessionIds);
    },
    "agent:renameSession": async (_event, sessionId, newTitle) => {
      gateway.renameSession(sessionId, newTitle);
    },
    "agent:rollbackToMessage": async (_event, sessionId, messageId) => {
      return gateway.rollbackSessionToMessage(sessionId, messageId);
    },
    "agent:branchFromMessage": async (_event, sessionId, messageId) => {
      return gateway.branchSessionFromMessage(sessionId, messageId);
    },

    "agent:exportHistory": async (_event, sessionId, mode = "detailed") => {
      await gateway.waitForRunCompletion(sessionId);
      const exported = agentService.exportHistory(sessionId, mode);
      if (!exported) {
        throw new Error(`Session with ID ${sessionId} not found`);
      }
      await saveConversationExport(exported);
    },

    "agent:getAllChatHistory": () => agentService.getAllChatHistory(),
    "agent:loadChatSession": (_event, id) => agentService.loadChatSession(id),
    "agent:loadChatRuntimeSession": (_event, id) =>
      agentService.loadChatRuntimeSession(id),
    "agent:getUiMessages": (_event, id) => uiHistoryService.getMessages(id),
    "agent:getUiMessagePage": (_event, sessionId, request) => {
      const page = uiHistoryService.getMessagePage(sessionId, request);
      if (!page) return null;
      return {
        ...page,
        metadata: gateway.getSessionMetadata(sessionId),
      };
    },
    "agent:getUiMessageGeometry": (_event, sessionId) =>
      uiHistoryService.getMessageGeometryIndex(sessionId),
    "agent:getFullUiMessages": (_event, sessionId, messageIds) =>
      uiHistoryService.getFullMessagesByIds(sessionId, messageIds),
    "agent:searchUiMessages": (_event, sessionId, query, limit) =>
      uiHistoryService.searchMessages(sessionId, query, limit),
    "agent:formatMessagesMarkdown": (_event, sessionId, messageIds) => {
      return uiHistoryService.toReadableMarkdownFragmentByMessageIds(
        sessionId,
        messageIds,
      );
    },

    "session:list": () => listSessions(gateway),
    "session:metadata": (_event, sessionId) => {
      const metadata = gateway.getSessionMetadata(sessionId);
      if (!metadata) {
        throw new Error(`Session not found: ${sessionId}`);
      }
      return { metadata };
    },
    "session:get": (_event, sessionId) => {
      const session = gateway.getSessionSnapshot(sessionId);
      if (!session) {
        throw new Error(`Session not found: ${sessionId}`);
      }
      return { session };
    },
  };
}
