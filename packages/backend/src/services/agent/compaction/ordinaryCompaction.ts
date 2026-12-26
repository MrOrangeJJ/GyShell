import type { BaseMessage } from "@langchain/core/messages";
import type { z } from "zod";
import {
  COMPACTION_SUMMARY_SCHEMA,
  createCompactionSummaryUserPrompt,
  createCompactionTurnPrefixSummaryUserPrompt,
} from "../../AgentHelper/prompts";
import {
  COMPACTION_PROTECTED_NORMAL_USER_ROUNDS,
  type CompactionPlan,
} from "../../AgentHelper/utils/compaction_plan";
import { isAbortError } from "../../llmCore/error_predicates";
import type { ModelDecisions } from "../modelDecisions";
import {
  buildCompactionCandidate,
  type CompactionCandidate,
} from "./compactionCandidate";
import type { FallbackSummary } from "./fallbackSummary";

export interface OrdinaryCompactionPorts {
  decisions: Pick<ModelDecisions, "getCompactionModelDecision">;
  fallbackSummary: Pick<FallbackSummary, "buildDeterministicFallbackSummary">;
}

/** Summarizes the history before a planned cut, by the compaction model or, when that fails, deterministically. */
export class OrdinaryCompaction {
  constructor(private readonly ports: OrdinaryCompactionPorts) {}

  async tryBuildOrdinaryCompactionCandidate(
    sessionId: string,
    messages: BaseMessage[],
    plan: CompactionPlan,
    signal: AbortSignal | undefined,
  ): Promise<CompactionCandidate | null> {
    // A split turn summarizes history up to the turn start, then summarizes the
    // turn prefix separately so the original request survives the cut.
    const historyEnd = plan.isSplitTurn ? plan.turnStartIndex : plan.cutIndex;
    const summaryRequestMessages = [
      ...messages.slice(0, historyEnd),
      createCompactionSummaryUserPrompt({
        protectedRounds: COMPACTION_PROTECTED_NORMAL_USER_ROUNDS,
      }),
    ];
    let fallbackCause: unknown = new Error("empty compaction summary");

    try {
      const summaryDecision: z.infer<typeof COMPACTION_SUMMARY_SCHEMA> =
        await this.ports.decisions.getCompactionModelDecision(
          sessionId,
          summaryRequestMessages,
          COMPACTION_SUMMARY_SCHEMA,
          signal,
          "history_compaction",
          "compaction",
        );
      const summaryText = String(summaryDecision.summary || "").trim();
      if (summaryText) {
        return buildCompactionCandidate({
          messages,
          insertionIndex: plan.cutIndex,
          summaryText: await this.appendCompactionTurnPrefixSummary(
            sessionId,
            messages,
            plan,
            summaryText,
            signal,
          ),
          logLabel: plan.isSplitTurn ? "Split-turn compaction" : "Compaction",
          protectedNormalRounds: plan.protectedNormalRounds,
        });
      }
    } catch (error) {
      if (isAbortError(error) || signal?.aborted) {
        throw error;
      }
      fallbackCause = error;
    }

    console.log(
      "[AgentService_v2][history_compaction_guard] Ordinary summary unavailable or empty; using deterministic fallback.",
    );
    try {
      const summaryText = String(
        await this.ports.fallbackSummary.buildDeterministicFallbackSummary(
          sessionId,
          messages,
          plan.cutIndex,
          fallbackCause,
          signal,
        ),
      ).trim();
      if (!summaryText) return null;

      return buildCompactionCandidate({
        messages,
        insertionIndex: plan.cutIndex,
        summaryText,
        logLabel: "Deterministic fallback compaction",
        protectedNormalRounds: plan.protectedNormalRounds,
        additionalKwargs: {
          fallback_compaction: true,
        },
      });
    } catch (fallbackError) {
      if (isAbortError(fallbackError) || signal?.aborted) {
        throw fallbackError;
      }
      console.warn(
        "[AgentService_v2][history_compaction_guard] Deterministic fallback compaction failed.",
        fallbackError,
      );
    }
    return null;
  }

  /**
   * Add a prefix summary when the cut splits a turn. The prefix carries the
   * original user request that the retained tail no longer contains. A failure
   * here degrades to the history summary alone rather than losing the whole
   * compaction.
   */
  private async appendCompactionTurnPrefixSummary(
    sessionId: string,
    messages: BaseMessage[],
    plan: CompactionPlan,
    historySummaryText: string,
    signal: AbortSignal | undefined,
  ): Promise<string> {
    if (!plan.isSplitTurn) return historySummaryText;

    try {
      const prefixDecision: z.infer<typeof COMPACTION_SUMMARY_SCHEMA> =
        await this.ports.decisions.getCompactionModelDecision(
          sessionId,
          [
            ...messages.slice(plan.turnStartIndex, plan.cutIndex),
            createCompactionTurnPrefixSummaryUserPrompt(),
          ],
          COMPACTION_SUMMARY_SCHEMA,
          signal,
          "history_compaction",
          "compaction_turn_prefix",
        );
      const prefixText = String(prefixDecision.summary || "").trim();
      if (!prefixText) return historySummaryText;
      return `${historySummaryText}\n\nTurn context (split turn):\n${prefixText}`;
    } catch (error) {
      if (isAbortError(error) || signal?.aborted) {
        throw error;
      }
      console.warn(
        "[AgentService_v2][history_compaction_guard] Turn prefix summary failed; keeping history summary only.",
        error,
      );
      return historySummaryText;
    }
  }
}
