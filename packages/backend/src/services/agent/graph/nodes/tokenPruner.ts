import type { BaseMessage } from "@langchain/core/messages";
import { RunnableLambda } from "@langchain/core/runnables";
import { TokenManager } from "../../../AgentHelper/TokenManager";
import { buildDynamicRequestHistory } from "../../../AgentHelper/utils/model_messages";
import type { HistoryCompactor } from "../../compaction/historyCompactor";
import {
  getNextMainRequestMaxTokens,
  getNextMainRequestRole,
  type SessionModelBindings,
} from "../../modelBindings";
import { type NativeReplay, totalReplayTokens } from "../../nativeReplay";
import type { RunInbox } from "../../run/runInbox";
import type { AgentRunRegistry } from "../../run/runScope";
import {
  type AgentGraphState,
  type AgentGraphUpdate,
  type AgentNodeConfig,
  pendingSupplementsOf,
  pendingToolCallsOf,
} from "../graphState";

export interface TokenPrunerNodePorts {
  runs: Pick<AgentRunRegistry, "find">;
  inbox: Pick<RunInbox, "ackQueuedInsertionMessagesInState">;
  modelBindings: Pick<SessionModelBindings, "findSessionModelBinding">;
  nativeReplay: Pick<NativeReplay, "estimateReplayTokens">;
  compactor: Pick<HistoryCompactor, "tryCompactHistory">;
}

/** `token_pruner_runtime`: makes the next request fit, by pruning old tool output first and compaction second. */
export function createTokenPrunerNode(ports: TokenPrunerNodePorts) {
  return RunnableLambda.from(
    async (
      state: AgentGraphState,
      config?: AgentNodeConfig,
    ): Promise<AgentGraphUpdate> => {
      const run = ports.runs.find(state.physicalRunId);
      const physicalRunId = run?.physicalRunId;
      // The first node after the one that adds the run's input: from here on a stop saves the input.
      run?.markInputRecorded();
      if (
        pendingToolCallsOf(state).length > 0 ||
        pendingSupplementsOf(state).length > 0
      ) {
        throw new Error(
          "Tool batch invariant violation: token pruning/compaction cannot run before every tool result and supplemental message is committed.",
        );
      }
      if (state.sessionId) {
        ports.inbox.ackQueuedInsertionMessagesInState(
          state.sessionId,
          state.messages,
        );
      }
      const messages: BaseMessage[] = Array.isArray(state.messages)
        ? state.messages
        : [];
      const tokenState: Partial<AgentGraphState["token_state"]> =
        state.token_state || {};
      const sessionBinding = state.sessionId
        ? ports.modelBindings.findSessionModelBinding(state.sessionId) || null
        : null;
      const maxTokens = sessionBinding
        ? getNextMainRequestMaxTokens(sessionBinding, state)
        : tokenState.max_tokens || 0;
      const tokenStateUpdate: AgentGraphUpdate =
        tokenState.max_tokens === maxTokens
          ? {}
          : {
              // the channel's reducer keeps current_tokens
              token_state: {
                max_tokens: maxTokens,
              } as AgentGraphState["token_state"],
            };
      const dynamicRequestView = buildDynamicRequestHistory(messages);
      const nextRole = getNextMainRequestRole(state);
      // the native reasoning this request sends back counts like its content, as far as every provider reads it
      const replayTokens = await ports.nativeReplay.estimateReplayTokens(
        state.sessionId,
        physicalRunId,
        messages,
        nextRole,
      );
      const contentTokens = TokenManager.estimateMessages(dynamicRequestView);
      const estimatedRequestTokens =
        contentTokens + totalReplayTokens(replayTokens.read);
      const currentTokensForCheck = Math.max(
        tokenState.current_tokens || 0,
        estimatedRequestTokens,
      );
      if (!TokenManager.isOverflow(currentTokensForCheck, maxTokens)) {
        return tokenStateUpdate;
      }
      // whether the content alone (without the reasoning sent back) overflows. The reported usage cannot tell: it
      // also counts the reasoning the last request sent back, which the next one may not send (another role or
      // model, thinking off)
      const overflowsWithoutReplay = TokenManager.isOverflow(
        contentTokens,
        maxTokens,
      );

      const pruneResult = TokenManager.applyPruneLabels(messages);
      let nextMessages = pruneResult.messages;
      if (pruneResult.changed) {
        console.log(
          `[TokenManager] Labeled ${pruneResult.newlyTaggedCount} messages for dynamic pruning (~${pruneResult.estimatedPrunedTokens} tokens, sessionId=${state.sessionId || "unknown"})`,
        );
      }

      // A materialized prune must reach the provider before GyShell decides
      // that it was insufficient. Only a provider-confirmed context rejection
      // may compact that newly pruned request in the model-request node.
      if (pruneResult.newlyTaggedCount === 0) {
        const compactionResult = await ports.compactor.tryCompactHistory(
          state.sessionId,
          nextMessages,
          config?.signal,
          {
            maxTokens,
            physicalRunId,
            role: nextRole,
            overflowsWithoutReplay,
          },
        );
        if (compactionResult.changed) {
          nextMessages = compactionResult.messages;
        }
      }

      return nextMessages === messages
        ? tokenStateUpdate
        : { messages: nextMessages, ...tokenStateUpdate };
    },
  );
}
