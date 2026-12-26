import { type BaseMessage, ToolMessage } from "@langchain/core/messages";
import { RunnableLambda } from "@langchain/core/runnables";
import {
  deferTerminalMutationsAfterRuntimeBoundary,
  getParallelToolCallPrefix,
  getToolCallRuntimeBindingDriftReason,
  isParallelToolCallPrefixStillSafe,
  type PlannedToolCall,
  resolveToolCallTerminalIds,
  type ToolBatchPlanningEnvironment,
} from "../../../AgentHelper/tool_batch_planner";
import { isAbortError } from "../../../llmCore/error_predicates";
import { type AgentEventSink, throwIfAborted } from "../../agentPorts";
import { createSyntheticToolMessage } from "../../tools/toolCallResults";
import type { ToolPlanning } from "../../tools/toolPlanning";
import {
  type AgentGraphState,
  type AgentGraphUpdate,
  type AgentNodeConfig,
  pendingSupplementsOf,
  pendingToolCallsOf,
  requireStateSessionId,
} from "../graphState";

/** A node of the graph run on its own, for one isolated call. */
export interface SingleToolNode {
  invoke(state: any, config?: any): Promise<AgentGraphUpdate>;
}

export interface ParallelToolsNodePorts {
  planning: Pick<ToolPlanning, "createToolBatchPlanningEnvironment">;
  toolNodes: { getSingleToolNode(toolCall: PlannedToolCall): SingleToolNode };
  events: AgentEventSink;
}

interface ParallelCallResult {
  toolMessage: BaseMessage;
  supplementalMessages: BaseMessage[];
  runtimeTerminalBoundaryId?: string;
}

/** `parallel_tools`: runs the calls the planner grouped at once, and commits their results in call order. */
export function createParallelToolsNode(ports: ParallelToolsNodePorts) {
  return RunnableLambda.from(
    async (
      state: AgentGraphState,
      config?: AgentNodeConfig,
    ): Promise<AgentGraphUpdate> => {
      const sessionId = requireStateSessionId(state);
      throwIfAborted(config?.signal);

      const queue = pendingToolCallsOf(state);
      const parallelCalls = getParallelToolCallPrefix(queue);
      if (parallelCalls.length < 2) return state;

      // Planning and dispatch are separated by graph checkpoints. Revalidate
      // every concurrency assumption against the current runtime before any
      // call starts. On drift, remove only the parallel marker and let the
      // existing sequential router preserve order and all call results.
      const planningEnvironment =
        ports.planning.createToolBatchPlanningEnvironment();
      if (
        !isParallelToolCallPrefixStillSafe(parallelCalls, planningEnvironment)
      ) {
        for (const toolCall of parallelCalls) {
          delete toolCall._gyshellExecution.parallelGroupId;
        }
        return { ...state, pendingToolCalls: queue };
      }

      const messageHistory: BaseMessage[] = Array.isArray(state.messages)
        ? state.messages
        : [];
      const settled = await Promise.allSettled(
        parallelCalls.map((toolCall) =>
          runIsolatedCall(
            ports,
            planningEnvironment,
            { ...state, messages: messageHistory },
            config,
            toolCall,
          ),
        ),
      );
      throwIfAborted(config?.signal);

      const remainingCalls = queue.slice(parallelCalls.length);
      const toolMessages: BaseMessage[] = [];
      const supplementalMessages: BaseMessage[] = [];
      settled.forEach((outcome, index) => {
        const toolCall = parallelCalls[index];
        const boundaryId =
          outcome.status === "fulfilled"
            ? outcome.value.runtimeTerminalBoundaryId
            : rejectedCommandTerminalId(toolCall, planningEnvironment);
        if (boundaryId) {
          deferTerminalMutationsAfterRuntimeBoundary(
            remainingCalls,
            boundaryId,
            toolCall,
            planningEnvironment,
          );
        }
        if (outcome.status === "fulfilled") {
          toolMessages.push(outcome.value.toolMessage);
          supplementalMessages.push(...outcome.value.supplementalMessages);
        } else {
          toolMessages.push(
            reportRejectedCall(
              ports.events,
              sessionId,
              toolCall,
              outcome.reason,
            ),
          );
        }
      });

      return {
        messages: [...messageHistory, ...toolMessages],
        sessionId,
        pendingToolCalls: remainingCalls,
        pendingToolSupplementMessages: [
          ...pendingSupplementsOf(state),
          ...supplementalMessages,
        ],
      };
    },
  );
}

/** Runs one call through its own node on a state that holds only this call. */
async function runIsolatedCall(
  ports: ParallelToolsNodePorts,
  planningEnvironment: ToolBatchPlanningEnvironment,
  state: AgentGraphState,
  config: AgentNodeConfig | undefined,
  toolCall: PlannedToolCall,
): Promise<ParallelCallResult> {
  // A final per-call check keeps a settings change from crossing the
  // dispatch boundary between group validation and Runnable startup.
  const refusalReason = getIsolatedCallRefusalReason(
    toolCall,
    planningEnvironment,
  );
  if (refusalReason) {
    return {
      toolMessage: createSyntheticToolMessage(toolCall, {
        status: "not_executed",
        reason: refusalReason,
        retryable: true,
      }),
      supplementalMessages: [],
    };
  }
  const isolatedState: AgentGraphState = {
    ...state,
    pendingToolCalls: [toolCall],
    pendingToolSupplementMessages: [],
    _gyshellParallelToolIsolation: true,
  };
  const isolatedResult = await ports.toolNodes
    .getSingleToolNode(toolCall)
    .invoke(isolatedState, config);
  const resultMessages: BaseMessage[] = Array.isArray(isolatedResult?.messages)
    ? isolatedResult.messages.slice(state.messages.length)
    : [];
  const toolMessage = resultMessages.find(
    (message) =>
      ToolMessage.isInstance(message) &&
      String((message as ToolMessage).tool_call_id) === toolCall.id,
  );
  if (!toolMessage) {
    throw new Error(
      `Tool executor returned no result for call "${toolCall.id}".`,
    );
  }
  const boundaryId = isolatedResult?._gyshellRuntimeTerminalBoundaryId;
  return {
    toolMessage,
    supplementalMessages: Array.isArray(
      isolatedResult?.pendingToolSupplementMessages,
    )
      ? isolatedResult.pendingToolSupplementMessages
      : [],
    ...(typeof boundaryId === "string"
      ? { runtimeTerminalBoundaryId: boundaryId }
      : {}),
  };
}

function getIsolatedCallRefusalReason(
  toolCall: PlannedToolCall,
  planningEnvironment: ToolBatchPlanningEnvironment,
): string | null {
  const runtimeBindingDriftReason = getToolCallRuntimeBindingDriftReason(
    toolCall,
    planningEnvironment,
  );
  if (runtimeBindingDriftReason) return runtimeBindingDriftReason;
  if (!planningEnvironment.isToolEnabled(toolCall.name)) {
    return `Tool "${toolCall.name}" was disabled before execution.`;
  }
  if (
    planningEnvironment.isMcpTool(toolCall.name) &&
    !planningEnvironment.isMcpToolReadOnly(toolCall.name) &&
    toolCall.name !== "exec_command"
  ) {
    return `MCP tool "${toolCall.name}" is no longer declared read-only; GyShell refused to dispatch it in parallel.`;
  }
  return null;
}

/** The terminal a rejected exec_command may still be running on. */
function rejectedCommandTerminalId(
  toolCall: PlannedToolCall,
  planningEnvironment: ToolBatchPlanningEnvironment,
): string | undefined {
  return toolCall.name === "exec_command"
    ? resolveToolCallTerminalIds(toolCall, planningEnvironment)[0]
    : undefined;
}

/** The result of a call whose node threw, shown in the chat. */
function reportRejectedCall(
  events: AgentEventSink,
  sessionId: string,
  toolCall: PlannedToolCall,
  error: unknown,
): ToolMessage {
  const aborted = isAbortError(error);
  const isCommand = toolCall.name === "exec_command";
  const status = isCommand
    ? "unknown_outcome"
    : aborted
      ? "cancelled"
      : "error";
  const reason = isCommand
    ? aborted
      ? "The run stopped while this cross-machine command was in flight. Its external outcome is unknown and it must not be replayed automatically."
      : "The cross-machine command executor rejected without a definitive pre-dispatch result. Its external outcome is unknown and it must not be replayed automatically."
    : aborted
      ? "The run stopped before this read-only call returned a definitive result."
      : error instanceof Error
        ? error.message
        : String(error);
  const toolMessage = createSyntheticToolMessage(toolCall, {
    status,
    reason,
    retryable: !isCommand,
  });
  events.sendEvent(sessionId, {
    messageId: (toolMessage as any).additional_kwargs?._gyshellMessageId,
    type: "tool_call",
    toolName: toolCall.name,
    input: JSON.stringify(toolCall.args || {}),
    output: String(toolMessage.content),
    level: status === "error" ? "error" : "warning",
  });
  return toolMessage;
}
