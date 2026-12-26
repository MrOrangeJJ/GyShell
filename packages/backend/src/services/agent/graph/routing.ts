import { AIMessage, type BaseMessage } from "@langchain/core/messages";
import { END } from "@langchain/langgraph";
import {
  getParallelToolCallPrefix,
  type PlannedToolCall,
} from "../../AgentHelper/tool_batch_planner";
import {
  isFileMutationToolName,
  resolveBuiltInToolCapabilityName,
} from "../../AgentHelper/tool_capabilities";
import {
  hasEmptyMalformedToolCallFinishFlag,
  isEmptyMalformedToolCallFinish,
} from "../../llmCore/streamed_model_response";
import type { IMcpRuntime } from "../../runtimeContracts";
import type { AgentSettingsState } from "../agentSettingsState";
import {
  type AgentGraphState,
  pendingSupplementsOf,
  pendingToolCallsOf,
} from "./graphState";

export interface GraphRoutingPorts {
  settings: Pick<AgentSettingsState, "isBuiltInToolEnabled">;
  mcpToolService: Pick<IMcpRuntime, "isMcpToolName">;
}

/** The nodes that run one tool call. */
export type SingleToolNodeName =
  | "tools"
  | "command_tools"
  | "file_tools"
  | "read_file"
  | "mcp_tools";

export function getSingleToolNodeName(
  toolName: string,
  mcpToolService: Pick<IMcpRuntime, "isMcpToolName">,
): SingleToolNodeName {
  if (mcpToolService.isMcpToolName(toolName)) return "mcp_tools";
  if (toolName === "exec_command") return "command_tools";
  if (isFileMutationToolName(toolName)) return "file_tools";
  if (toolName === "read_file") return "read_file";
  return "tools";
}

/** Where the graph goes after a node, decided from the state alone. */
export function createGraphRouting(ports: GraphRoutingPorts) {
  /** A call whose tool was disabled meanwhile is marked, so that `tools` settles it without running it. */
  const refuseDisabledCall = (call: PlannedToolCall): boolean => {
    if (ports.settings.isBuiltInToolEnabled(call.name)) return false;
    call._gyshellExecution = {
      ...(call._gyshellExecution || { ordinal: 0 }),
      mode: "not_executed",
      reason: `Tool "${call.name}" was disabled before execution.`,
      retryable: true,
    };
    return true;
  };

  return {
    routeModelOutput: (state: AgentGraphState): string => {
      const queue = pendingToolCallsOf(state);
      const first = queue[0];

      if (first?._gyshellExecution?.mode === "not_executed") {
        return "tools";
      }
      if (first?.name) {
        // Security: Double-check if the tool is actually enabled before routing.
        // This prevents the Agent from calling tools that were disabled during the session.
        if (refuseDisabledCall(first)) {
          console.warn(
            `[AgentService_v2] LLM tried to call disabled tool: ${first.name} (capability=${resolveBuiltInToolCapabilityName(first.name)})`,
          );
          return "tools";
        }
        if (getParallelToolCallPrefix(queue).length >= 2) {
          return "parallel_tools";
        }
        if (first.name === "skill" || first.name === "create_skill") {
          return "tools";
        }
        return getSingleToolNodeName(first.name, ports.mcpToolService);
      }

      const messages: BaseMessage[] = Array.isArray(state.messages)
        ? state.messages
        : [];
      const lastMessage = messages[messages.length - 1];
      if (
        AIMessage.isInstance(lastMessage) &&
        (hasEmptyMalformedToolCallFinishFlag(lastMessage) ||
          isEmptyMalformedToolCallFinish(lastMessage, []))
      ) {
        return "final_output";
      }

      if (state.taskFinishGuardEnabled !== false) {
        return "task_completion_guard";
      }
      return "final_output";
    },

    routeAfterToolCall: (state: AgentGraphState): string => {
      const queue = pendingToolCallsOf(state);
      const first = queue[0];
      if (!first) {
        return pendingSupplementsOf(state).length > 0
          ? "flush_tool_supplements"
          : "token_pruner_runtime";
      }
      if (first._gyshellExecution?.mode === "not_executed") return "tools";
      if (first.name) {
        if (refuseDisabledCall(first)) return "tools";
        if (getParallelToolCallPrefix(queue).length >= 2) {
          return "parallel_tools";
        }
        return getSingleToolNodeName(first.name, ports.mcpToolService);
      }
      return "token_pruner_runtime";
    },

    routeCompletionGuardOutput: (state: AgentGraphState): string =>
      state.completionGuardDecision === "continue"
        ? "token_pruner_runtime"
        : "final_output",

    routeFinalOutput: (state: AgentGraphState): string =>
      state.completionGuardDecision === "continue"
        ? "token_pruner_runtime"
        : END,
  };
}

export type GraphRouting = ReturnType<typeof createGraphRouting>;
