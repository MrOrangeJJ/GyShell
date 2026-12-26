import { ToolMessage } from "@langchain/core/messages";
import { v4 as uuidv4 } from "uuid";
import {
  createSyntheticToolOutcomeContent,
  type PlannedToolCall,
} from "../../AgentHelper/tool_batch_planner";
import type { AgentEventSink } from "../agentPorts";
import type { AgentGraphState, AgentGraphUpdate } from "../graph/graphState";

/** The result message of a tool call, still empty. */
export function createToolMessage(toolCall: any): ToolMessage {
  const toolMessage = new ToolMessage({
    content: "",
    tool_call_id: toolCall.id || "",
    name: toolCall.name,
  });
  const messageId = uuidv4();
  (toolMessage as any).additional_kwargs = { _gyshellMessageId: messageId };
  return toolMessage;
}

/** The result message of a call no tool ran for (or none finished), naming its outcome. */
export function createSyntheticToolMessage(
  toolCall: any,
  outcome: Parameters<typeof createSyntheticToolOutcomeContent>[0],
): ToolMessage {
  const toolMessage = createToolMessage(toolCall);
  toolMessage.content = createSyntheticToolOutcomeContent(outcome);
  return toolMessage;
}

/** Settles the first call of the queue without running it, and shows why in the chat. */
export function completeToolCallWithoutExecution(
  events: AgentEventSink,
  state: AgentGraphState,
  queue: PlannedToolCall[],
  toolCall: PlannedToolCall,
  reason: string,
  retryable = true,
): AgentGraphUpdate {
  const sessionId = state.sessionId;
  const toolMessage = createSyntheticToolMessage(toolCall, {
    status: toolCall?._gyshellExecution?.outcomeStatus || "not_executed",
    reason,
    retryable,
  });
  events.sendEvent(sessionId, {
    messageId: (toolMessage as any).additional_kwargs?._gyshellMessageId,
    type: "tool_call",
    toolName: toolCall.name,
    input: JSON.stringify(toolCall.args || {}),
    output: String(toolMessage.content),
    level: "error",
  });
  return {
    messages: [...state.messages, toolMessage],
    sessionId,
    pendingToolCalls: queue.slice(1),
  };
}

export function cleanupModelToolCallMetadata(msg: any): void {
  // Valid tool_calls are model output and must remain intact. Only redundant
  // streaming/parser artifacts are removed before the message is persisted.
  if (
    Array.isArray(msg?.invalid_tool_calls) &&
    msg.invalid_tool_calls.length > 0
  ) {
    throw new Error(
      "Tool-call integrity invariant failed: invalid_tool_calls reached metadata cleanup without an explicit result.",
    );
  }
  if (Array.isArray(msg?.invalid_tool_calls)) {
    msg.invalid_tool_calls = [];
  }
  if (Array.isArray(msg?.tool_call_chunks)) {
    msg.tool_call_chunks = [];
  }
  if (msg?.additional_kwargs?.tool_calls) {
    delete msg.additional_kwargs.tool_calls;
  }
}
