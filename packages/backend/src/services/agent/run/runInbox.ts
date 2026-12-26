import { type BaseMessage, HumanMessage } from "@langchain/core/messages";
import { v4 as uuidv4 } from "uuid";
import type { RunBackgroundExecCommand } from "../../AgentHelper/queuedInsertions";
import type { AgentEventSink } from "../agentPorts";
import type { AgentHostCallbacks } from "../hostCallbacks";
import { emitRemoveMessageIfPresent } from "../uiRetractions";
import type { AgentRunRegistry } from "./runScope";

export interface RunInboxPorts {
  host: Readonly<
    Pick<
      AgentHostCallbacks,
      | "queuedInsertionProvider"
      | "queuedInsertionAcknowledger"
      | "unfinishedBackgroundExecCommandProvider"
      | "unfinishedBackgroundFileTransferProvider"
    >
  >;
  runs: Pick<AgentRunRegistry, "agentRunIdOf">;
  events: AgentEventSink;
}

/** What the gateway holds for a session's agent run: queued insertions and background work not finished yet. */
export class RunInbox {
  constructor(private readonly ports: RunInboxPorts) {}

  consumeQueuedInsertionMessages(sessionId: string): HumanMessage[] {
    const agentRunId = this.ports.runs.agentRunIdOf(sessionId);
    if (!agentRunId) return [];
    const items =
      this.ports.host.queuedInsertionProvider?.(sessionId, agentRunId) || [];
    return items.map((item) => {
      const message = new HumanMessage(item.content);
      (message as any).additional_kwargs = {
        _gyshellMessageId: item.id || uuidv4(),
        input_kind: "queued_insertion",
        queued_insertion_kind: item.kind,
        queued_insertion_created_at: item.createdAt,
        _gyshellQueuedInsertion: true,
      };
      return message;
    });
  }

  ackQueuedInsertionMessagesInState(
    sessionId: string,
    messages: BaseMessage[] | undefined,
  ): void {
    const agentRunId = this.ports.runs.agentRunIdOf(sessionId);
    if (!agentRunId || !this.ports.host.queuedInsertionAcknowledger) return;
    const itemIds = (messages || [])
      .map((message) => {
        const kwargs = (message as any)?.additional_kwargs || {};
        return kwargs._gyshellQueuedInsertion === true &&
          typeof kwargs._gyshellMessageId === "string"
          ? kwargs._gyshellMessageId
          : "";
      })
      .filter(Boolean);
    if (itemIds.length === 0) return;
    this.ports.host.queuedInsertionAcknowledger(sessionId, agentRunId, itemIds);
  }

  appendQueuedInsertionMessagesForContinue(
    sessionId: string,
    messages: BaseMessage[],
    removeMessageCandidate?: BaseMessage,
  ): { inserted: boolean; messages: BaseMessage[] } {
    const queuedInsertionMessages =
      this.consumeQueuedInsertionMessages(sessionId);
    if (queuedInsertionMessages.length === 0) {
      return { inserted: false, messages };
    }
    emitRemoveMessageIfPresent(
      this.ports.events,
      sessionId,
      removeMessageCandidate,
    );
    return {
      inserted: true,
      messages: [...messages, ...queuedInsertionMessages],
    };
  }

  consumeUnfinishedBackgroundExecCommandsForGuard(
    sessionId: string,
  ): RunBackgroundExecCommand[] {
    const agentRunId = this.ports.runs.agentRunIdOf(sessionId);
    if (!agentRunId) return [];
    return (
      this.ports.host.unfinishedBackgroundExecCommandProvider?.(
        sessionId,
        agentRunId,
      ) || []
    );
  }

  consumeUnfinishedBackgroundFileTransfersForGuard(sessionId: string) {
    const agentRunId = this.ports.runs.agentRunIdOf(sessionId);
    if (!agentRunId) return [];
    return (
      this.ports.host.unfinishedBackgroundFileTransferProvider?.(
        sessionId,
        agentRunId,
      ) || []
    );
  }
}
