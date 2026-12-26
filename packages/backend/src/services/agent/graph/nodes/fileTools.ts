import { RunnableLambda } from "@langchain/core/runnables";
import type { PlannedToolCall } from "../../../AgentHelper/tool_batch_planner";
import {
  EDIT_FILE_TOOL_NAME,
  isFileMutationToolName,
  WRITE_FILE_TOOL_NAME,
} from "../../../AgentHelper/tool_capabilities";
import {
  editFileSchema,
  toolImplementations,
  writeAndEditSchema,
  writeFileSchema,
} from "../../../AgentHelper/tools";
import type { ToolExecutionContext } from "../../../AgentHelper/types";
import { isAbortError } from "../../../llmCore/error_predicates";
import { type AgentEventSink, throwIfAborted } from "../../agentPorts";
import type { FileMutationTurns } from "../../tools/fileMutationTurns";
import {
  completeToolCallWithoutExecution,
  createToolMessage,
} from "../../tools/toolCallResults";
import type { ToolExecutionContexts } from "../../tools/toolExecutionContexts";
import type { ToolPlanning } from "../../tools/toolPlanning";
import {
  type AgentGraphState,
  type AgentGraphUpdate,
  type AgentNodeConfig,
  pendingToolCallsOf,
  requireStateSessionId,
} from "../graphState";

export interface FileToolsNodePorts {
  mutationTurns: Pick<FileMutationTurns, "acquireFileMutationTurn">;
  planning: Pick<ToolPlanning, "getDispatchRefusalReason">;
  executionContexts: Pick<ToolExecutionContexts, "createExecutionContext">;
  events: AgentEventSink;
}

/** `file_tools`: writes and edits files, one call per machine at a time. */
export function createFileToolsNode(ports: FileToolsNodePorts) {
  return RunnableLambda.from(
    async (
      state: AgentGraphState,
      config?: AgentNodeConfig,
    ): Promise<AgentGraphUpdate> => {
      const sessionId = requireStateSessionId(state);
      throwIfAborted(config?.signal);

      const queue = pendingToolCallsOf(state);
      const toolCall = queue[0];
      if (!toolCall || !isFileMutationToolName(toolCall.name)) return state;

      const releaseMutationTurn =
        await ports.mutationTurns.acquireFileMutationTurn(toolCall);
      try {
        // the wait may have been long: a stop, a disabled tool or another terminal runtime cancels the edit
        throwIfAborted(config?.signal);
        const refusalReason = ports.planning.getDispatchRefusalReason(toolCall);
        if (refusalReason) {
          return completeToolCallWithoutExecution(
            ports.events,
            state,
            queue,
            toolCall,
            refusalReason,
          );
        }

        const toolMessage = createToolMessage(toolCall);
        const executionContext = ports.executionContexts.createExecutionContext(
          sessionId,
          toolMessage.additional_kwargs._gyshellMessageId as string,
          config,
          toolCall,
        );

        let result: string;
        try {
          result = await runFileMutation(toolCall, executionContext);
        } catch (err) {
          if (isAbortError(err)) throw err;
          throwIfAborted(config?.signal);
          result = `Parameter validation or execution error for ${toolCall.name}: ${(err as Error).message}`;
        }

        throwIfAborted(config?.signal);
        toolMessage.content = result;
        return {
          messages: [...state.messages, toolMessage],
          sessionId,
          pendingToolCalls: queue.slice(1),
        };
      } finally {
        releaseMutationTurn();
      }
    },
  );
}

function runFileMutation(
  toolCall: PlannedToolCall,
  executionContext: ToolExecutionContext,
): Promise<string> {
  const args = toolCall.args || {};
  if (toolCall.name === WRITE_FILE_TOOL_NAME) {
    return toolImplementations.writeFile(
      writeFileSchema.parse(args),
      executionContext,
    );
  }
  if (toolCall.name === EDIT_FILE_TOOL_NAME) {
    return toolImplementations.editFile(
      editFileSchema.parse(args),
      executionContext,
    );
  }
  return toolImplementations.writeAndEdit(
    writeAndEditSchema.parse(args),
    executionContext,
  );
}
