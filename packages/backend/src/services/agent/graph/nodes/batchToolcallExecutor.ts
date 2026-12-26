import { AIMessage, type BaseMessage } from "@langchain/core/messages";
import { RunnableLambda } from "@langchain/core/runnables";
import { v4 as uuidv4 } from "uuid";
import {
  normalizeToolCallIds,
  normalizeToolCallNames,
  planToolCallBatch,
} from "../../../AgentHelper/tool_batch_planner";
import {
  hasEmptyMalformedToolCallFinishFlag,
  isEmptyMalformedToolCallFinish,
} from "../../../llmCore/streamed_model_response";
import { reconcileStreamedToolCalls } from "../../../llmCore/streamed_tool_call_integrity";
import type { AgentEventSink } from "../../agentPorts";
import type { RunInbox } from "../../run/runInbox";
import { cleanupModelToolCallMetadata } from "../../tools/toolCallResults";
import type { ToolPlanning } from "../../tools/toolPlanning";
import {
  type AgentGraphState,
  type AgentGraphUpdate,
  requireStateSessionId,
} from "../graphState";

export interface BatchToolcallExecutorNodePorts {
  inbox: Pick<RunInbox, "ackQueuedInsertionMessagesInState">;
  planning: Pick<ToolPlanning, "createToolBatchPlanningEnvironment">;
  events: AgentEventSink;
}

/** `batch_toolcall_executor`: repairs the tool calls of the model's answer and plans them as one batch. */
export function createBatchToolcallExecutorNode(
  ports: BatchToolcallExecutorNodePorts,
) {
  return RunnableLambda.from(
    async (state: AgentGraphState): Promise<AgentGraphUpdate> => {
      const sessionId = requireStateSessionId(state);
      ports.inbox.ackQueuedInsertionMessagesInState(sessionId, state.messages);

      const messages: BaseMessage[] = [...state.messages];
      const lastMessage = messages[messages.length - 1];
      const noToolCalls: AgentGraphUpdate = {
        messages,
        sessionId,
        pendingToolCalls: [],
      };

      if (
        AIMessage.isInstance(lastMessage) &&
        (hasEmptyMalformedToolCallFinishFlag(lastMessage) ||
          isEmptyMalformedToolCallFinish(lastMessage, []))
      ) {
        ports.events.sendEvent(sessionId, {
          type: "alert",
          message:
            "The model ended with a tool-call finish signal but did not provide tool-call payload or assistant text. GyShell stopped this turn after a non-stream fallback also failed to produce a usable response.",
          level: "warning",
          messageId: `malformed-tool-call-finish-${uuidv4()}`,
        });
        return noToolCalls;
      }

      if (!AIMessage.isInstance(lastMessage)) return noToolCalls;

      foldInvalidToolCallsIntoCalls(lastMessage);
      const toolCalls: any[] = Array.isArray((lastMessage as any).tool_calls)
        ? (lastMessage as any).tool_calls
        : [];
      if (toolCalls.length === 0) {
        cleanupModelToolCallMetadata(lastMessage);
        return noToolCalls;
      }

      const pendingToolCalls = planToolCallBatch(
        repairToolCallIdentities(
          ports.events,
          sessionId,
          lastMessage,
          toolCalls,
        ),
        ports.planning.createToolBatchPlanningEnvironment(),
      );
      cleanupModelToolCallMetadata(lastMessage);
      return { messages, sessionId, pendingToolCalls };
    },
  );
}

/** Calls the provider's parser gave up on become calls that carry their integrity error. */
function foldInvalidToolCallsIntoCalls(message: BaseMessage): void {
  const invalidToolCalls = Array.isArray((message as any).invalid_tool_calls)
    ? (message as any).invalid_tool_calls
    : [];
  if (invalidToolCalls.length === 0) return;
  const finalIntegrity = reconcileStreamedToolCalls(message, []);
  (message as any).tool_calls = finalIntegrity.response.tool_calls;
  (message as any).invalid_tool_calls = [];
  (message as any).tool_call_chunks = finalIntegrity.response.tool_call_chunks;
  (message as any).additional_kwargs =
    finalIntegrity.response.additional_kwargs;
}

/**
 * Only malformed empty/duplicate ids and blank names are repaired. Every valid id remains unchanged and every call
 * still receives exactly one result.
 */
function repairToolCallIdentities(
  events: AgentEventSink,
  sessionId: string,
  message: BaseMessage,
  toolCalls: any[],
) {
  const normalized = normalizeToolCallIds(toolCalls, uuidv4);
  const normalizedNames = normalizeToolCallNames(normalized.toolCalls);
  if (
    normalized.repairs.length > 0 ||
    normalizedNames.repairedOrdinals.length > 0
  ) {
    (message as any).tool_calls = normalizedNames.toolCalls;
  }
  if (normalized.repairs.length > 0) {
    events.sendEvent(sessionId, {
      type: "alert",
      message: `The model returned ${normalized.repairs.length} empty or duplicate tool-call id(s). GyShell repaired those invalid ids before execution so no valid call or result is lost.`,
      level: "warning",
      messageId: `repaired-tool-call-ids-${uuidv4()}`,
    });
  }
  if (normalizedNames.repairedOrdinals.length > 0) {
    events.sendEvent(sessionId, {
      type: "alert",
      message: `The model returned ${normalizedNames.repairedOrdinals.length} tool call(s) with a missing or blank function name. GyShell preserved each call id and will return an explicit not_executed result.`,
      level: "warning",
      messageId: `repaired-tool-call-names-${uuidv4()}`,
    });
  }
  return normalizedNames.toolCalls;
}
