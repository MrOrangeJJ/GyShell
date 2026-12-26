import {
  AIMessage,
  type AIMessageChunk,
  type BaseMessage,
} from "@langchain/core/messages";
import { v4 as uuidv4 } from "uuid";
import {
  normalizeToolCallIds,
  normalizeToolCallNames,
} from "../../../AgentHelper/tool_batch_planner";
import { extractText } from "../../../llmCore/text";
import type { PartialTurn } from "../../../model/contracts";
import {
  cleanupModelToolCallMetadata,
  createSyntheticToolMessage,
} from "../../tools/toolCallResults";

/**
 * What persists a reply the provider did not finish. When its message cannot be reconciled, only the text it showed is
 * kept.
 */
export function buildInterruptedReplyMessages(
  partial: PartialTurn | undefined,
  messageId: string,
): BaseMessage[] {
  const partialText = partial?.partialText ?? "";
  const textOnly = (integrityError: unknown): BaseMessage[] => {
    console.warn(
      "[AgentService_v2] Failed to reconcile an interrupted model stream; preserving text-only output.",
      integrityError,
    );
    return partialText.trim()
      ? [
          new AIMessage({
            content: partialText,
            additional_kwargs: {
              _gyshellMessageId: messageId,
              _gyshellAborted: true,
            },
          }),
        ]
      : [];
  };
  if (partial?.integrityError !== undefined) {
    return textOnly(partial.integrityError);
  }
  try {
    return buildAbortedModelStreamMessages({
      assistant: partial?.message ?? null,
      partialText,
      messageId,
    });
  } catch (integrityError) {
    return textOnly(integrityError);
  }
}

/**
 * Messages that persist an interrupted model stream: the assistant message
 * the stream produced so far (tool calls already reconciled by the model
 * layer) or its visible text, plus a cancelled result for each tool call.
 */
export function buildAbortedModelStreamMessages(options: {
  assistant: AIMessage | AIMessageChunk | null;
  partialText: string;
  messageId: string;
}): BaseMessage[] {
  let assistant: any = options.assistant;
  if (!assistant && options.partialText.trim()) {
    assistant = new AIMessage({ content: options.partialText });
  }
  if (!assistant) return [];

  const toolCalls: any[] = Array.isArray(assistant.tool_calls)
    ? assistant.tool_calls
    : [];
  const assistantText = extractText(assistant.content);
  if (!assistantText && options.partialText) {
    assistant.content = options.partialText;
  }
  if (!options.partialText.trim() && toolCalls.length === 0) return [];

  assistant.additional_kwargs = {
    ...(assistant.additional_kwargs || {}),
    _gyshellMessageId: options.messageId,
    _gyshellAborted: true,
  };

  if (toolCalls.length === 0) return [assistant];

  const normalizedIds = normalizeToolCallIds(toolCalls, uuidv4);
  const normalizedNames = normalizeToolCallNames(normalizedIds.toolCalls);
  assistant.tool_calls = normalizedNames.toolCalls;
  cleanupModelToolCallMetadata(assistant);

  const cancelledResults = normalizedNames.toolCalls.map((toolCall) =>
    createSyntheticToolMessage(toolCall, {
      status: "cancelled",
      reason:
        "The model stream stopped before GyShell dispatched this tool call. The call identity was preserved and no tool execution was attempted.",
      retryable: true,
    }),
  );
  return [assistant, ...cancelledResults];
}
