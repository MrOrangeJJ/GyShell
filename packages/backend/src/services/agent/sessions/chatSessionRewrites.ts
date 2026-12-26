import type { CommandOutputContractV1 } from "@gyshell/shared";
import {
  type BaseMessage,
  mapStoredMessagesToChatMessages,
} from "@langchain/core/messages";
import type { ChatSession } from "../../../types";
import { parseCommandOutputEnvelopeContract } from "../../AgentHelper/tools/command_output_contract";
import { COMPACTION_PROTECTED_NORMAL_USER_ROUNDS } from "../../AgentHelper/utils/compaction_plan";
import { sanitizeCompressionAfterRollback } from "../../AgentHelper/utils/history_compression_maintenance";
import {
  expireUnbackedStoredCommandOutputEnvelopes,
  sanitizeStoredMessagesForChatRuntime,
} from "../../AgentHelper/utils/model_messages";
import type { UIHistoryService } from "../../UIHistoryService";
import {
  type ChatSessionRewriteOptions,
  StaleChatSessionWriteError,
} from "../../history/historyTypes";
import type { IChatHistoryRuntime } from "../../runtimeContracts";
import type { FallbackCompactionExports } from "../compaction/fallbackExports";
import type { ModelInputSources } from "../modelInputSources";
import type { SessionTranscript } from "../run/sessionTranscript";

export interface ChatSessionRewritesPorts {
  chatHistoryService: Pick<
    IChatHistoryRuntime,
    "loadSession" | "loadSessionSnapshot" | "saveSession" | "deleteSession"
  >;
  uiHistoryService: Pick<
    UIHistoryService,
    | "getSession"
    | "getMessages"
    | "validateBranchFromMessage"
    | "branchFromMessage"
  >;
  modelInput: Pick<ModelInputSources, "getCommandOutputBackingSource">;
  transcript: Pick<SessionTranscript, "updateSessionFromMessages">;
  fallbackExports: Pick<
    FallbackCompactionExports,
    | "rewriteExportsForBranch"
    | "deleteUnreferencedExports"
    | "deleteExportsForSession"
  >;
}

/** Cuts of a stored chat: a branch copies the history up to a message, a rollback removes it from a message on. */
export class ChatSessionRewrites {
  constructor(private readonly ports: ChatSessionRewritesPorts) {}

  branchFromMessage(
    sourceSessionId: string,
    messageId: string,
    branchSessionId: string,
  ): {
    ok: boolean;
    sessionId?: string;
    title?: string;
    messageCount?: number;
    reason?: string;
  } {
    const sourceSession =
      this.ports.chatHistoryService.loadSession(sourceSessionId);
    if (!sourceSession) {
      return { ok: false, reason: "Source session not found." };
    }
    const entries = Array.from(sourceSession.messages.entries());
    const storedTargetIndex = findStoredMessageIndex(entries, messageId);
    const branchCutIndex =
      storedTargetIndex >= 0
        ? storedTargetIndex + 1
        : this.findUiAnchoredBranchCutIndex(
            entries,
            sourceSessionId,
            messageId,
          );
    if (branchCutIndex === null) {
      return { ok: false, reason: "Branch target message not found." };
    }

    // A live command may be older than the UI tail or absent from model
    // history. Consult its terminal backing even after UI restart recovery.
    const isCommandRunning = (contract: CommandOutputContractV1): boolean =>
      this.ports.modelInput.getCommandOutputBackingSource(
        contract.terminalId,
        contract.historyCommandMatchId,
      )?.executionState === "running";
    const uiValidation = this.ports.uiHistoryService.validateBranchFromMessage(
      sourceSessionId,
      messageId,
      isCommandRunning,
    );
    if (!uiValidation.ok) {
      return uiValidation;
    }
    if (this.branchCutContainsRunningCommand(entries, branchCutIndex)) {
      return {
        ok: false,
        reason:
          "Cannot branch through a running command. Wait for it to settle, then try again.",
      };
    }

    const branchTitle = buildBranchTitle(
      this.resolveBranchSourceTitle(sourceSessionId, sourceSession.title),
    );
    const branchMessages = this.ports.fallbackExports.rewriteExportsForBranch(
      this.prepareMessagesBeforeCutIndex(
        entries,
        branchCutIndex,
        sourceSessionId,
      ),
      sourceSessionId,
      branchSessionId,
    );
    const branchSession: ChatSession = {
      id: branchSessionId,
      title: branchTitle,
      messages: new Map(),
      lastCheckpointOffset: 0,
      lastProfileMaxTokens: sourceSession.lastProfileMaxTokens,
    };
    this.ports.transcript.updateSessionFromMessages(
      branchSession,
      branchMessages,
      sourceSession.lastProfileMaxTokens,
    );

    // the branch is a new session: never write over one that exists under its id
    if (
      !this.rewriteChatSession(branchSession, {
        copyNativeRecordsFrom: sourceSession.id,
        expectedRevision: null,
      })
    ) {
      return {
        ok: false,
        reason: "The branch could not be saved. Try again.",
      };
    }
    const uiBranch = this.ports.uiHistoryService.branchFromMessage(
      sourceSessionId,
      branchSessionId,
      messageId,
      branchTitle,
      isCommandRunning,
    );
    if (!uiBranch.ok) {
      this.ports.chatHistoryService.deleteSession(branchSessionId);
      this.ports.fallbackExports.deleteExportsForSession(branchSessionId);
      return uiBranch;
    }

    return {
      ok: true,
      sessionId: branchSessionId,
      title: branchTitle,
      messageCount: uiBranch.messageCount ?? branchMessages.length,
    };
  }

  rollbackToMessage(
    sessionId: string,
    messageId: string,
  ): { ok: boolean; removedCount: number } {
    // one read: the rewrite is fenced with the revision the session was read at
    const snapshot =
      this.ports.chatHistoryService.loadSessionSnapshot(sessionId);
    if (!snapshot) {
      return { ok: false, removedCount: 0 };
    }
    const { session, revision } = snapshot;

    const entries = Array.from(session.messages.entries());
    const idx = findStoredMessageIndex(entries, messageId);
    if (idx === -1) {
      return { ok: false, removedCount: 0 };
    }

    const nextMessages = this.prepareMessagesBeforeCutIndex(
      entries,
      idx,
      sessionId,
    );
    const originalMessages = mapStoredMessagesToChatMessages(
      sanitizeStoredMessagesForChatRuntime(
        entries.map(([, msg]) => msg) as any[],
      ).messages as any[],
    );
    this.ports.transcript.updateSessionFromMessages(
      session,
      nextMessages,
      session.lastProfileMaxTokens,
    );
    // fenced with the snapshot's revision: a transcript another writer changed since it was read is not overwritten
    if (!this.rewriteChatSession(session, { expectedRevision: revision })) {
      return { ok: false, removedCount: 0 };
    }
    this.ports.fallbackExports.deleteUnreferencedExports(
      sessionId,
      originalMessages,
      nextMessages,
    );

    return { ok: true, removedCount: entries.length - idx };
  }

  /**
   * Authoritative rewrite (rollback, branch) under its fence. Returns false, having written nothing, when the fence no
   * longer holds: for a rollback, another writer (a newer run) moved the session since the snapshot; for a branch, the
   * new id is already in use. Logged, not reported in the chat.
   */
  private rewriteChatSession(
    session: ChatSession,
    options: ChatSessionRewriteOptions,
  ): boolean {
    try {
      this.ports.chatHistoryService.saveSession(session, options);
      return true;
    } catch (error) {
      if (!(error instanceof StaleChatSessionWriteError)) throw error;
      console.warn(
        `[AgentService_v2] Dropped a history rewrite (sessionId=${session.id}): ${error.message}`,
      );
      return false;
    }
  }

  private prepareMessagesBeforeCutIndex(
    entries: Array<[string, any]>,
    cutIndex: number,
    sessionId: string,
  ): BaseMessage[] {
    const keptMessages = entries
      .slice(0, cutIndex)
      .map(([, msg]) => JSON.parse(JSON.stringify(msg)));
    const sanitizedKeptStoredMessages = sanitizeStoredMessagesForChatRuntime(
      keptMessages as any[],
    );
    if (sanitizedKeptStoredMessages.removedCount > 0) {
      console.warn(
        `[AgentService_v2] Dropped ${sanitizedKeptStoredMessages.removedCount} invalid stored message(s) while preparing branch/rollback history (sessionId=${sessionId}).`,
      );
    }
    expireUnbackedStoredCommandOutputEnvelopes(
      sanitizedKeptStoredMessages.messages as any[],
      this.ports.modelInput.getCommandOutputBackingSource,
    );
    const chatMessages = mapStoredMessagesToChatMessages(
      sanitizedKeptStoredMessages.messages as any[],
    );
    return sanitizeCompressionAfterRollback(chatMessages, {
      pruneToolWindow: 10,
      protectedNormalRounds: COMPACTION_PROTECTED_NORMAL_USER_ROUNDS,
    }).messages;
  }

  private resolveBranchSourceTitle(
    sourceSessionId: string,
    fallbackTitle: string,
  ): string {
    const uiTitle =
      this.ports.uiHistoryService.getSession(sourceSessionId)?.title;
    const normalizedUiTitle = String(uiTitle || "")
      .replace(/\s+/g, " ")
      .trim();
    if (normalizedUiTitle) {
      return normalizedUiTitle;
    }
    return fallbackTitle;
  }

  private findUiAnchoredBranchCutIndex(
    entries: Array<[string, any]>,
    sourceSessionId: string,
    messageId: string,
  ): number | null {
    const uiMessages = this.ports.uiHistoryService.getMessages(sourceSessionId);
    const targetUiIndex = uiMessages.findIndex(
      (message) => message.backendMessageId === messageId,
    );
    if (targetUiIndex === -1) {
      return null;
    }

    const agentIndexByMessageId = new Map<string, number>();
    entries.forEach(([id, msg], index) => {
      agentIndexByMessageId.set(id, index);
      const storedId = (msg as any)?.data?.additional_kwargs?._gyshellMessageId;
      if (typeof storedId === "string" && storedId.length > 0) {
        agentIndexByMessageId.set(storedId, index);
      }
    });

    for (let index = targetUiIndex - 1; index >= 0; index -= 1) {
      const backendMessageId = uiMessages[index]?.backendMessageId;
      if (!backendMessageId) continue;
      const agentIndex = agentIndexByMessageId.get(backendMessageId);
      if (typeof agentIndex === "number") {
        return agentIndex + 1;
      }
    }

    return 0;
  }

  private branchCutContainsRunningCommand(
    entries: Array<[string, any]>,
    cutIndex: number,
  ): boolean {
    return entries.slice(0, cutIndex).some(([, message]) => {
      const content = message?.data?.content;
      if (typeof content !== "string") return false;
      const contract = parseCommandOutputEnvelopeContract(content);
      if (contract?.executionState !== "running") return false;
      return (
        this.ports.modelInput.getCommandOutputBackingSource(
          contract.terminalId,
          contract.historyCommandMatchId,
        )?.executionState === "running"
      );
    });
  }
}

export function findStoredMessageIndex(
  entries: Array<[string, any]>,
  messageId: string,
): number {
  return entries.findIndex(([id, msg]) => {
    if (id === messageId) return true;
    const storedId = (msg as any)?.data?.additional_kwargs?._gyshellMessageId;
    return storedId === messageId;
  });
}

export function buildBranchTitle(sourceTitle: string): string {
  const normalized = String(sourceTitle || "")
    .replace(/\s+/g, " ")
    .trim();
  return normalized ? `${normalized}_branch` : "Branch";
}
