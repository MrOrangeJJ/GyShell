import { RunnableLambda } from "@langchain/core/runnables";
import { isAbortError } from "../../../llmCore/error_predicates";
import { parseStrictJsonObject } from "../../../llmCore/text";
import type { IMcpRuntime } from "../../../runtimeContracts";
import { type AgentEventSink, throwIfAborted } from "../../agentPorts";
import {
  completeToolCallWithoutExecution,
  createToolMessage,
} from "../../tools/toolCallResults";
import {
  type AgentGraphState,
  type AgentGraphUpdate,
  type AgentNodeConfig,
  pendingToolCallsOf,
  requireStateSessionId,
} from "../graphState";

export interface McpToolsNodePorts {
  mcpToolService: Pick<IMcpRuntime, "isMcpToolName" | "invokeTool">;
  events: AgentEventSink;
}

/** `mcp_tools`: invokes a tool of an MCP server. */
export function createMcpToolsNode(ports: McpToolsNodePorts) {
  return RunnableLambda.from(
    async (
      state: AgentGraphState,
      config?: AgentNodeConfig,
    ): Promise<AgentGraphUpdate> => {
      const sessionId = requireStateSessionId(state);
      const signal = config?.signal;
      throwIfAborted(signal);

      const queue = pendingToolCallsOf(state);
      const toolCall = queue[0];
      if (!toolCall) return state;
      if (!ports.mcpToolService.isMcpToolName(toolCall.name)) {
        return completeToolCallWithoutExecution(
          ports.events,
          state,
          queue,
          toolCall,
          `MCP tool "${toolCall.name}" is no longer active.`,
        );
      }

      const toolMessage = createToolMessage(toolCall);
      const messageId = toolMessage.additional_kwargs
        ._gyshellMessageId as string;

      let args: any = toolCall.args || {};
      if (typeof args === "string") {
        try {
          args = parseStrictJsonObject(args);
        } catch {}
      }

      let resultText: string;
      let resultLevel: "error" | undefined;
      try {
        const result = await ports.mcpToolService.invokeTool(
          toolCall.name,
          args,
          signal,
        );
        throwIfAborted(signal);
        resultText =
          typeof result === "string" ? result : JSON.stringify(result, null, 2);
      } catch (err) {
        if (isAbortError(err)) throw err;
        throwIfAborted(signal);
        resultText = err instanceof Error ? err.message : String(err);
        resultLevel = "error";
      }

      ports.events.sendEvent(sessionId, {
        messageId,
        type: "tool_call",
        toolName: toolCall.name,
        input: JSON.stringify(args ?? {}),
        output: resultText,
        level: resultLevel,
      });

      toolMessage.content = resultText;
      return {
        messages: [...state.messages, toolMessage],
        sessionId,
        pendingToolCalls: queue.slice(1),
      };
    },
  );
}
