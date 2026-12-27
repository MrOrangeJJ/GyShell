import type { ChatSearchResult } from "@gyshell/shared";

export type AgentEventType =
  | "say"
  | "remove_message"
  | "command_started"
  | "command_finished"
  | "command_ask"
  | "tool_call"
  | "file_edit"
  | "file_read"
  | "sub_tool_started"
  | "sub_tool_delta"
  | "sub_tool_finished"
  | "done"
  | "alert"
  | "error"
  | "debug_history"
  | "user_input"
  | "rollback"
  | "compaction_boundary"
  | "tokens_count";

export interface AgentEvent {
  type: AgentEventType;
  messageId?: string;
  inputKind?: "normal" | "inserted";
  inputImages?: InputImageAttachment[];
  level?: "info" | "warning" | "error";
  content?: string;
  command?: string;
  commandId?: string;
  intent?: string;
  terminalId?: string;
  tabName?: string;
  durationMs?: number;
  toolName?: string;
  approvalId?: string;
  title?: string;
  hint?: string;
  input?: string;
  output?: string;
  filePath?: string;
  action?: "created" | "edited" | "error";
  diff?: string;
  exitCode?: number;
  outputDelta?: string;
  commandOutput?: unknown;
  outputMode?: "append" | "replace";
  isNowait?: boolean;
  summary?: string;
  message?: string;
  details?: string;
  history?: any[];
  modelName?: string;
  totalTokens?: number;
  maxTokens?: number;
  boundaryTargetMessageId?: string;
  boundaryPreviousMessageId?: string;
  summaryMessageId?: string;
  protectedNormalRounds?: number;
}

export interface InputImageAttachment {
  attachmentId?: string;
  fileName?: string;
  mimeType?: string;
  sizeBytes?: number;
  sha256?: string;
  previewDataUrl?: string;
  status?: "ready" | "missing";
}

export interface UserInputPayload {
  text: string;
  images?: InputImageAttachment[];
}

/**
 * Which window has a chat open. Registered before the first window is created, so they are not part of AgentIpcRequests
 * (see RendererSessionRegistrationGate).
 */
export interface SessionOwnershipIpcRequests {
  "agent:registerSession": (sessionId: string) => void;
  "agent:unregisterSession": (sessionId: string) => void;
}

export interface AgentIpcRequests {
  "agent:startTask": (
    sessionId: string,
    userInput: string | UserInputPayload,
    options?: { startMode?: "normal" | "inserted" },
  ) => void;
  "agent:stopTask": (sessionId: string) => void;
  /** `ok: false`: the approval it answers is not waited for any more. */
  "agent:replyMessage": (messageId: string, payload: any) => { ok: boolean };
  "agent:replyCommandApproval": (
    approvalId: string,
    decision: "allow" | "deny",
  ) => { ok: boolean };
  "agent:deleteChatSession": (sessionId: string) => void;
  "agent:deleteChatSessions": (sessionIds: string[]) => void;
  "agent:renameSession": (sessionId: string, newTitle: string) => void;
  "agent:rollbackToMessage": (
    sessionId: string,
    messageId: string,
  ) => { ok: boolean; removedCount: number };
  "agent:branchFromMessage": (
    sessionId: string,
    messageId: string,
  ) => {
    ok: boolean;
    sessionId?: string;
    title?: string;
    messageCount?: number;
    reason?: string;
  };
  /** Asks the user for a file and writes the export there. */
  "agent:exportHistory": (
    sessionId: string,
    mode?: "simple" | "detailed",
  ) => void;
  "agent:getAllChatHistory": () => any[];
  "agent:loadChatSession": (sessionId: string) => any;
  "agent:loadChatRuntimeSession": (sessionId: string) => any;
  "agent:getUiMessages": (sessionId: string) => any[];
  "agent:getUiMessagePage": (
    sessionId: string,
    request?: {
      limit?: number;
      beforePosition?: number;
      afterPosition?: number;
      aroundPosition?: number;
    },
  ) => any;
  "agent:getUiMessageGeometry": (sessionId: string) => any;
  "agent:getFullUiMessages": (sessionId: string, messageIds: string[]) => any;
  "agent:searchUiMessages": (
    sessionId: string,
    query: string,
    limit?: number,
  ) => ChatSearchResult | null;
  "agent:formatMessagesMarkdown": (
    sessionId: string,
    messageIds: string[],
  ) => string;
}

export interface SessionMetadata {
  id: string;
  title: string;
  updatedAt: number;
  messagesCount: number;
  isBusy: boolean;
  lockedProfileId: string | null;
  uiRevision: number;
}

export interface SessionSnapshot {
  id: string;
  title: string;
  updatedAt: number;
  messages: any[];
  isBusy: boolean;
  lockedProfileId: string | null;
  uiRevision: number;
}

export interface SessionIpcRequests {
  "session:list": () => { sessions: any[]; uiRevision: number };
  "session:metadata": (sessionId: string) => { metadata: SessionMetadata };
  "session:get": (sessionId: string) => { session: SessionSnapshot };
}

export interface AgentIpcEvents {
  "agent:ui-update": any;
}
