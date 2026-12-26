import { RunnableLambda } from "@langchain/core/runnables";
import {
  type AgentGraphState,
  type AgentGraphUpdate,
  pendingSupplementsOf,
} from "../graphState";

/** `flush_tool_supplements`: commits the messages that had to wait for every tool result of the batch. */
export function createFlushToolSupplementsNode() {
  return RunnableLambda.from(
    async (state: AgentGraphState): Promise<AgentGraphUpdate> => {
      const supplementalMessages = pendingSupplementsOf(state);
      if (supplementalMessages.length === 0) return state;
      return {
        ...state,
        messages: [...state.messages, ...supplementalMessages],
        pendingToolSupplementMessages: [],
      };
    },
  );
}
