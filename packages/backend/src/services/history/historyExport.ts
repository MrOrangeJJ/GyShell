import type { ChatMessage, UIChatSession } from "../../types/ui-chat";
import type { StoredChatSessionRecord } from "./historyTypes";
import { redactHistoryValue, type HistoryRedactionOptions } from "./historyRedaction";

/**
 * The history export, built in one place for the three that offer it: the Electron save dialog, the Electron gateway
 * bridge and the gybackend gateway bridge (AgentService_v2.exportHistory). An export never
 * carries opaque provider payloads or credentials.
 *
 * - `backendMessages`: the stored transcript through the redaction projection (history/historyRedaction.ts).
 * - `frontendMessages`, the chat view's copy, go through the same projection and lose their `details`. That field
 *   holds an error row's diagnostics (AgentHelper/utils/runtime.ts extractErrorDetails): the provider's raw error
 *   body and a stack trace, text of no known shape, so no projection can tell what in it is safe to hand out. The
 *   row keeps its message, and the chat view itself still shows the details.
 * - The Markdown export is rendered from the same projected chat view copy and holds only user and assistant rows
 *   (UIHistoryService.toReadableMarkdown).
 */
export type HistoryExportMode = "simple" | "detailed";

export interface SimpleHistoryExport {
  sessionId: string;
  mode: "simple";
  title: string;
  content: string;
}

export interface DetailedHistoryExport {
  sessionId: string;
  mode: "detailed";
  title: string;
  lastCheckpointOffset: number;
  createdAt: string;
  updatedAt: string;
  frontendMessages: ChatMessage[];
  backendMessages: Array<{ messageId: string; messageType: string; messageData: unknown }>;
}

export type HistoryExport = SimpleHistoryExport | DetailedHistoryExport;

export interface HistoryExportSources {
  /** The stored transcript, as stored. */
  storedSession: StoredChatSessionRecord;
  /** The chat view's copy, as stored (null: the session has no chat view history). */
  uiSession: UIChatSession | null;
  toReadableMarkdown: (messages: ChatMessage[], title: string) => string;
  /** The projection of the stored transcript (debug mode keeps the redacted raw responses). */
  redaction: HistoryRedactionOptions;
}

/** The chat view's messages as an export carries them (see the module comment). The input is not changed. */
export function projectUiMessagesForExport(messages: readonly ChatMessage[]): ChatMessage[] {
  // the chat view never holds a raw response; none goes out
  return redactHistoryValue(messages.slice(), { keepRawResponse: false }).map((message) => {
    if (!message.metadata || !("details" in message.metadata)) return message;
    const metadata = { ...message.metadata };
    delete metadata.details;
    return { ...message, metadata };
  });
}

export function buildHistoryExport(mode: HistoryExportMode, sources: HistoryExportSources): HistoryExport {
  const { uiSession } = sources;
  const storedSession = redactHistoryValue(sources.storedSession, sources.redaction);
  const title = uiSession?.title || storedSession.title;
  const uiMessages = projectUiMessagesForExport(uiSession?.messages || []);
  if (mode === "simple") {
    return {
      sessionId: storedSession.id,
      mode: "simple",
      title,
      content: sources.toReadableMarkdown(uiMessages, title),
    };
  }
  // any other mode is the detailed export, as before (the IPC handler's default)
  return {
    sessionId: storedSession.id,
    mode: "detailed",
    title,
    lastCheckpointOffset: storedSession.lastCheckpointOffset,
    createdAt: new Date(storedSession.createdAt).toISOString(),
    updatedAt: new Date(storedSession.updatedAt).toISOString(),
    frontendMessages: uiMessages,
    backendMessages: storedSession.messages.map((message) => ({
      messageId: message.id,
      messageType: message.type,
      messageData: message.data,
    })),
  };
}
