import {
  AIMessage,
  type BaseMessage,
  mapChatMessagesToStoredMessages,
} from "@langchain/core/messages";
import { v4 as uuidv4 } from "uuid";
import type { ChatSession } from "../../../types";
import {
  normalizeToolCallIds,
  normalizeToolCallNames,
} from "../../AgentHelper/tool_batch_planner";
import { isEphemeral } from "../../AgentHelper/utils/common";
import {
  expireUnbackedStoredCommandOutputEnvelopes,
  sanitizeStoredMessagesForChatRuntime,
  stripRawResponseFromStoredMessages,
} from "../../AgentHelper/utils/model_messages";
import { RAW_RESPONSE_KEY } from "../../llmCore/raw_response";
import { completeUnmatchedToolCallsInHistory } from "../../llmCore/tool_call_history";
import type { AgentSettingsState } from "../agentSettingsState";
import type { ModelInputSources } from "../modelInputSources";
import type { CommandSettlements } from "./commandSettlements";

export interface SessionTranscriptPorts {
  settings: Pick<AgentSettingsState, "shouldKeepDebugPayloadInPersistence">;
  settlements: Pick<CommandSettlements, "preferDurableExecCommandSettlements">;
  modelInput: Pick<ModelInputSources, "getCommandOutputBackingSource">;
}

/** A stored message without its debug payload (a copy; the input is shared with run state). */
const withoutRawResponse = (storedMessage: any): any => {
  const additionalKwargs = storedMessage?.data?.additional_kwargs;
  if (!additionalKwargs || !(RAW_RESPONSE_KEY in additionalKwargs)) {
    return storedMessage;
  }
  const { [RAW_RESPONSE_KEY]: _dropped, ...rest } = additionalKwargs;
  return {
    ...storedMessage,
    data: { ...storedMessage.data, additional_kwargs: rest },
  };
};

/** Turns runtime messages into the stored messages of a chat session. */
export class SessionTranscript {
  constructor(private readonly ports: SessionTranscriptPorts) {}

  buildRawChatSessionFromMessages(
    session: ChatSession,
    messages: BaseMessage[],
    lastProfileMaxTokens?: number,
  ): ChatSession {
    const keepRawResponse =
      this.ports.settings.shouldKeepDebugPayloadInPersistence();
    const storedMessages = (
      mapChatMessagesToStoredMessages(
        messages.filter((message) => !isEphemeral(message)),
      ) as any[]
    ).map((storedMessage) =>
      keepRawResponse ? storedMessage : withoutRawResponse(storedMessage),
    );
    // Preserve monotonic command lifecycle state even when the raw checkpoint
    // arrives after a newer terminal settlement was already persisted.
    this.ports.settlements.preferDurableExecCommandSettlements(
      session.id,
      storedMessages,
    );
    const messageMap = new Map<string, any>();
    for (const storedMessage of storedMessages) {
      const id =
        storedMessage?.data?.additional_kwargs?._gyshellMessageId ||
        storedMessage?.additional_kwargs?._gyshellMessageId ||
        uuidv4();
      messageMap.set(String(id), storedMessage);
    }
    return {
      id: session.id,
      title: session.title,
      messages: messageMap,
      lastCheckpointOffset: session.lastCheckpointOffset,
      lastProfileMaxTokens:
        lastProfileMaxTokens ?? session.lastProfileMaxTokens,
    };
  }

  updateSessionFromMessages(
    session: ChatSession,
    messages: BaseMessage[],
    lastProfileMaxTokens?: number,
  ): void {
    let persisted = messages.filter((m) => !isEphemeral(m));
    let repairedInvalidToolCallIdCount = 0;
    let repairedInvalidToolCallNameCount = 0;
    for (const message of persisted) {
      if (!AIMessage.isInstance(message)) continue;
      const toolCalls = Array.isArray((message as any).tool_calls)
        ? (message as any).tool_calls
        : [];
      if (toolCalls.length === 0) continue;
      const normalized = normalizeToolCallIds(toolCalls, uuidv4);
      const normalizedNames = normalizeToolCallNames(normalized.toolCalls);
      if (
        normalized.repairs.length === 0 &&
        normalizedNames.repairedOrdinals.length === 0
      ) {
        continue;
      }
      (message as any).tool_calls = normalizedNames.toolCalls;
      repairedInvalidToolCallIdCount += normalized.repairs.length;
      repairedInvalidToolCallNameCount +=
        normalizedNames.repairedOrdinals.length;
    }
    if (repairedInvalidToolCallIdCount > 0) {
      console.warn(
        `[AgentService_v2] Repaired ${repairedInvalidToolCallIdCount} invalid tool-call id(s) before history persistence.`,
      );
    }
    if (repairedInvalidToolCallNameCount > 0) {
      console.warn(
        `[AgentService_v2] Repaired ${repairedInvalidToolCallNameCount} missing or blank tool-call name(s) before history persistence.`,
      );
    }
    const toolCallCompletion = completeUnmatchedToolCallsInHistory(persisted, {
      status: "unknown_outcome",
      reason:
        "The run ended before GyShell recorded a definitive result for this tool call. Do not assume success or replay a possible side effect automatically; inspect current state and replan.",
      retryable: false,
    });
    persisted = toolCallCompletion.messages;
    if (toolCallCompletion.addedToolMessageCount > 0) {
      console.warn(
        `[AgentService_v2] Completed ${toolCallCompletion.addedToolMessageCount} unresolved tool call(s) with unknown_outcome before history persistence.`,
      );
    }
    if (
      toolCallCompletion.invalidToolCallCount > 0 ||
      toolCallCompletion.duplicateToolCallIdCount > 0 ||
      toolCallCompletion.duplicateToolResponseCount > 0 ||
      toolCallCompletion.orphanToolResponseCount > 0
    ) {
      console.warn("[AgentService_v2] Malformed tool-call history detected", {
        invalidToolCallCount: toolCallCompletion.invalidToolCallCount,
        duplicateToolCallIdCount: toolCallCompletion.duplicateToolCallIdCount,
        duplicateToolResponseCount:
          toolCallCompletion.duplicateToolResponseCount,
        orphanToolResponseCount: toolCallCompletion.orphanToolResponseCount,
      });
    }

    let storedMessages = mapChatMessagesToStoredMessages(persisted) as any[];
    // A background completion can settle after another run has already
    // restored the earlier running snapshot. Preserve the more advanced
    // durable lifecycle before refreshing from the current terminal backing,
    // so an eventual whole-session save cannot move a command backwards.
    this.ports.settlements.preferDurableExecCommandSettlements(
      session.id,
      storedMessages,
    );
    expireUnbackedStoredCommandOutputEnvelopes(
      storedMessages,
      this.ports.modelInput.getCommandOutputBackingSource,
    );
    const sanitizedStoredMessages =
      sanitizeStoredMessagesForChatRuntime(storedMessages);
    if (sanitizedStoredMessages.removedCount > 0) {
      console.warn(
        `[AgentService_v2] Dropped ${sanitizedStoredMessages.removedCount} invalid stored message(s) before history persistence.`,
      );
    }
    storedMessages = sanitizedStoredMessages.messages as any[];
    if (!this.ports.settings.shouldKeepDebugPayloadInPersistence()) {
      stripRawResponseFromStoredMessages(storedMessages);
    }
    const newMessagesMap = new Map<string, (typeof storedMessages)[0]>();

    for (const msg of storedMessages) {
      const msgId =
        (msg as any)?.data?.additional_kwargs?._gyshellMessageId ||
        (msg as any)?.additional_kwargs?._gyshellMessageId ||
        uuidv4();
      newMessagesMap.set(msgId, msg);
    }

    session.messages = newMessagesMap;
    if (typeof lastProfileMaxTokens === "number") {
      session.lastProfileMaxTokens = lastProfileMaxTokens;
    }
  }
}
