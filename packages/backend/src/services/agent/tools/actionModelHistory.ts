import { AIMessage, type BaseMessage } from "@langchain/core/messages";
import { buildActionModelHistory } from "../../AgentHelper/utils/action_model_history";

/** The history an action-model policy check judges a call by; the batch being decided on is left out. */
export function buildActionModelHistoryBeforeActiveToolBatch(
  state: any,
): BaseMessage[] {
  const messages: BaseMessage[] = Array.isArray(state.messages)
    ? state.messages
    : [];
  const pendingCalls: any[] = Array.isArray(state.pendingToolCalls)
    ? state.pendingToolCalls
    : [];
  const pendingIds = new Set(
    pendingCalls
      .map((call) => String(call?.id || ""))
      .filter((id) => id.length > 0),
  );
  if (pendingIds.size === 0) {
    return buildActionModelHistory(messages);
  }

  let sourceIndex = -1;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!AIMessage.isInstance(message)) continue;
    const toolCalls: any[] = Array.isArray((message as any).tool_calls)
      ? (message as any).tool_calls
      : [];
    if (toolCalls.some((call) => pendingIds.has(String(call?.id || "")))) {
      sourceIndex = index;
      break;
    }
  }

  const completedHistory =
    sourceIndex >= 0 ? messages.slice(0, sourceIndex) : messages;
  return buildActionModelHistory(completedHistory);
}
