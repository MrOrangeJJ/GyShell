import { AIMessage, type BaseMessage } from "@langchain/core/messages";
import type { AgentEventSink } from "./agentPorts";

/** Remove every bubble a discarded model response showed in the UI. */
export function retractModelResponseFromUi(
  events: AgentEventSink,
  sessionId: string,
  messageId: string,
  reasoningBannerIds: readonly string[],
): void {
  for (const bannerId of reasoningBannerIds) {
    events.sendEvent(sessionId, {
      type: "remove_message",
      messageId: bannerId,
    });
  }
  events.sendEvent(sessionId, {
    type: "remove_message",
    messageId,
  });
}

/** Removes the bubble of an assistant message that leaves the history. */
export function emitRemoveMessageIfPresent(
  events: AgentEventSink,
  sessionId: string,
  lastMessage: BaseMessage | undefined,
): void {
  if (!lastMessage || !AIMessage.isInstance(lastMessage)) return;
  const removedBackendMessageId = (lastMessage as any)?.additional_kwargs
    ?._gyshellMessageId as string | undefined;
  if (!removedBackendMessageId) return;
  events.sendEvent(sessionId, {
    type: "remove_message",
    messageId: removedBackendMessageId,
  });
}
