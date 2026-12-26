import { parseCommandOutputEnvelopeContract } from "../../AgentHelper/tools/command_output_contract";
import type { IChatHistoryRuntime } from "../../runtimeContracts";
import { getStoredMessageId } from "../messageIds";

export interface CommandSettlementsPorts {
  chatHistoryService: Pick<
    IChatHistoryRuntime,
    "loadRuntimeSession" | "saveRuntimeSession"
  >;
}

/** Stored exec_command results: a result only ever moves forward, from running to its settled state. */
export class CommandSettlements {
  constructor(private readonly ports: CommandSettlementsPorts) {}

  preferDurableExecCommandSettlements(
    sessionId: string,
    incomingMessages: any[],
  ): void {
    const durableSession =
      this.ports.chatHistoryService.loadRuntimeSession(sessionId);
    if (!durableSession) return;

    const durableByMessageId = new Map<string, any>();
    for (const [key, message] of durableSession.messages.entries()) {
      const messageId = getStoredMessageId(message) || key;
      durableByMessageId.set(messageId, message);
    }

    for (const incoming of incomingMessages) {
      const messageId = getStoredMessageId(incoming);
      const incomingContract = getStoredExecCommandContract(incoming);
      if (!messageId || !incomingContract) continue;
      const durable = durableByMessageId.get(messageId);
      const durableContract = getStoredExecCommandContract(durable);
      if (
        !durableContract ||
        durableContract.terminalId !== incomingContract.terminalId ||
        durableContract.historyCommandMatchId !==
          incomingContract.historyCommandMatchId ||
        commandSettlementRank(durableContract) <=
          commandSettlementRank(incomingContract)
      ) {
        continue;
      }
      incoming.data.content = durable.data.content;
    }
  }

  persistSettledExecCommandToolResult(params: {
    sessionId: string;
    messageId: string;
    content: string;
    terminalId: string;
    historyCommandMatchId: string;
  }): boolean {
    const settledContract = parseCommandOutputEnvelopeContract(params.content);
    if (
      !settledContract ||
      settledContract.executionState === "running" ||
      settledContract.terminalId !== params.terminalId ||
      settledContract.historyCommandMatchId !== params.historyCommandMatchId
    ) {
      return false;
    }

    try {
      const session = this.ports.chatHistoryService.loadRuntimeSession(
        params.sessionId,
      );
      if (!session) return false;
      const entry = Array.from(session.messages.entries()).find(
        ([key, message]) =>
          key === params.messageId ||
          getStoredMessageId(message) === params.messageId,
      );
      if (!entry) return false;
      const [storedKey, storedMessage] = entry;
      if (getStoredMessageId(storedMessage) !== params.messageId) {
        return false;
      }
      const currentContract = getStoredExecCommandContract(storedMessage);
      if (
        !currentContract ||
        currentContract.terminalId !== params.terminalId ||
        currentContract.historyCommandMatchId !== params.historyCommandMatchId
      ) {
        return false;
      }
      if (storedMessage.data.content === params.content) return true;
      if (
        commandSettlementRank(currentContract) >=
        commandSettlementRank(settledContract)
      ) {
        return false;
      }

      session.messages.set(storedKey, {
        ...storedMessage,
        data: {
          ...storedMessage.data,
          content: params.content,
        },
      });
      this.ports.chatHistoryService.saveRuntimeSession(session);
      return true;
    } catch (error) {
      console.warn(
        `[AgentService_v2] Failed to persist settled exec_command result (sessionId=${params.sessionId}, messageId=${params.messageId}).`,
        error,
      );
      return false;
    }
  }
}

export function commandSettlementRank(
  contract: ReturnType<typeof parseCommandOutputEnvelopeContract>,
): number {
  if (!contract || contract.executionState === "running") return 0;
  if (
    contract.executionState === "outcome_unknown" &&
    contract.capture.reason === "tracking_lost"
  ) {
    return 1;
  }
  if (contract.executionState === "outcome_unknown") return 2;
  return 3;
}

export function getStoredExecCommandContract(message: any) {
  if (
    message?.type !== "tool" ||
    message?.data?.name !== "exec_command" ||
    typeof message?.data?.content !== "string"
  ) {
    return undefined;
  }
  return parseCommandOutputEnvelopeContract(message.data.content);
}
