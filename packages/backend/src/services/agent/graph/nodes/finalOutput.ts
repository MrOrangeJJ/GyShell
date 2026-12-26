import { AIMessage, type BaseMessage } from "@langchain/core/messages";
import { RunnableLambda } from "@langchain/core/runnables";
import type { UIHistoryService } from "../../../UIHistoryService";
import { redactHistoryValue } from "../../../history/historyRedaction";
import type { AgentEventSink } from "../../agentPorts";
import type { AgentSettingsState } from "../../agentSettingsState";
import type { RunInbox } from "../../run/runInbox";
import type { AgentGraphState, AgentGraphUpdate } from "../graphState";

export interface FinalOutputNodePorts {
  inbox: Pick<RunInbox, "appendQueuedInsertionMessagesForContinue">;
  uiHistoryService: Pick<UIHistoryService, "flush">;
  settings: Pick<AgentSettingsState, "shouldKeepDebugPayloadInPersistence">;
  events: AgentEventSink;
}

/** `final_output`: ends the turn in the chat, unless a queued insertion arrived meanwhile. */
export function createFinalOutputNode(ports: FinalOutputNodePorts) {
  return RunnableLambda.from(
    async (state: AgentGraphState): Promise<AgentGraphUpdate> => {
      const sessionId = state.sessionId;
      if (!sessionId) return state;

      const messages: BaseMessage[] = Array.isArray(state.messages)
        ? [...state.messages]
        : [];
      const lastMessage = messages[messages.length - 1];
      const finalBoundaryMessages =
        AIMessage.isInstance(lastMessage) || messages.length === 0
          ? messages
          : messages.slice(0, -1);
      const queuedInsertionResult =
        ports.inbox.appendQueuedInsertionMessagesForContinue(
          sessionId,
          finalBoundaryMessages,
          lastMessage,
        );
      if (queuedInsertionResult.inserted) {
        return {
          messages: queuedInsertionResult.messages,
          sessionId,
          pendingToolCalls: [],
          completionGuardDecision: "continue",
        };
      }

      // Persist UI history at task boundary (avoid sync disk writes during streaming).
      try {
        ports.uiHistoryService.flush(sessionId);
      } catch (e) {
        console.warn(
          "[AgentService_v2] Failed to flush UI history on done:",
          e,
        );
      }

      ports.events.sendEvent(sessionId, {
        type: "debug_history",
        history: redactHistoryValue(
          JSON.parse(JSON.stringify(finalBoundaryMessages)),
          {
            keepRawResponse:
              ports.settings.shouldKeepDebugPayloadInPersistence(),
          },
        ),
      });
      ports.events.sendEvent(sessionId, { type: "done" });
      return {
        ...state,
        messages: finalBoundaryMessages,
        completionGuardDecision: "end",
      };
    },
  );
}
