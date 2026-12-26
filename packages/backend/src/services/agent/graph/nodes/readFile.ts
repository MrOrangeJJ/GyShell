import type {
  AIMessage,
  BaseMessage,
  HumanMessage,
} from "@langchain/core/messages";
import { RunnableLambda } from "@langchain/core/runnables";
import { v4 as uuidv4 } from "uuid";
import {
  readFileSchema,
  toolImplementations,
} from "../../../AgentHelper/tools";
import { isAbortError } from "../../../llmCore/error_predicates";
import { type AgentEventSink, throwIfAborted } from "../../agentPorts";
import type { SessionModelBindings } from "../../modelBindings";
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
  pendingSupplementsOf,
  pendingToolCallsOf,
  requireStateSessionId,
} from "../graphState";

export interface ReadFileNodePorts {
  planning: Pick<ToolPlanning, "getDispatchRefusalReason">;
  modelBindings: Pick<SessionModelBindings, "getSessionModelBinding">;
  executionContexts: Pick<ToolExecutionContexts, "createExecutionContext">;
  events: AgentEventSink;
}

/** `read_file`: reads a file; an image it returns waits as a supplement until every result of the batch is in. */
export function createReadFileNode(ports: ReadFileNodePorts) {
  return RunnableLambda.from(
    async (
      state: AgentGraphState,
      config?: AgentNodeConfig,
    ): Promise<AgentGraphUpdate> => {
      const sessionId = requireStateSessionId(state);
      throwIfAborted(config?.signal);

      const queue = pendingToolCallsOf(state);
      const toolCall = queue[0];
      if (!toolCall || toolCall.name !== "read_file") return state;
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
      const sessionBinding =
        ports.modelBindings.getSessionModelBinding(sessionId);

      const toolMessage = createToolMessage(toolCall);
      const messageId = toolMessage.additional_kwargs
        ._gyshellMessageId as string;
      const executionContext = ports.executionContexts.createExecutionContext(
        sessionId,
        messageId,
        config,
        toolCall,
      );

      let resultText: string;
      let imageMessage: HumanMessage | null = null;
      let meaningLessAIMessage: AIMessage | null = null;

      try {
        const validatedArgs = readFileSchema.parse(toolCall.args || {});
        const result = await toolImplementations.runReadFile(
          validatedArgs,
          executionContext,
          sessionBinding.readFileSupport,
        );
        throwIfAborted(config?.signal);
        resultText = result.resultText;
        imageMessage = result.imageMessage ?? null;
        meaningLessAIMessage = result.meaningLessAIMessage ?? null;
      } catch (err) {
        if (isAbortError(err)) throw err;
        throwIfAborted(config?.signal);
        resultText = err instanceof Error ? err.message : String(err);
        // Ensure frontend gets a banner even on validation errors / unexpected failures.
        ports.events.sendEvent(sessionId, {
          messageId,
          type: "file_read",
          level: "warning",
          filePath: String((toolCall.args as any)?.filePath || "unknown file"),
          input: JSON.stringify(toolCall.args || {}),
          output: resultText,
        });
      }

      toolMessage.content = resultText;

      return {
        messages: [...state.messages, toolMessage],
        sessionId,
        pendingToolCalls: queue.slice(1),
        pendingToolSupplementMessages: [
          ...pendingSupplementsOf(state),
          ...buildImageSupplements(
            messageId,
            imageMessage,
            meaningLessAIMessage,
          ),
        ],
      };
    },
  );
}

/** The image message, after the assistant message that bridges the tool result to it, under ids of the tool message. */
function buildImageSupplements(
  messageId: string,
  imageMessage: HumanMessage | null,
  meaningLessAIMessage: AIMessage | null,
): BaseMessage[] {
  const supplementalMessages: BaseMessage[] = [];
  if (imageMessage) {
    const supplementBaseId = String(messageId || uuidv4());
    if (meaningLessAIMessage) {
      meaningLessAIMessage.additional_kwargs = {
        ...(meaningLessAIMessage.additional_kwargs || {}),
        _gyshellMessageId: `${supplementBaseId}:read-file-bridge`,
      };
      supplementalMessages.push(meaningLessAIMessage);
    }
    imageMessage.additional_kwargs = {
      ...(imageMessage.additional_kwargs || {}),
      _gyshellMessageId: `${supplementBaseId}:read-file-image`,
    };
    supplementalMessages.push(imageMessage);
  }
  return supplementalMessages;
}
