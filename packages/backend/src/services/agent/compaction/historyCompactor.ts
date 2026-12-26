import type { ModelRole } from "@gyshell/shared";
import type { BaseMessage } from "@langchain/core/messages";
import { TokenManager } from "../../AgentHelper/TokenManager";
import {
  type CompactionPlanResult,
  isRejectionExplainedByReasoning,
  type ReplayRejection,
  resolveCompactionPlan,
  resolveZeroRetentionResumePlan,
} from "../../AgentHelper/utils/compaction_plan";
import { buildDynamicRequestHistory } from "../../AgentHelper/utils/model_messages";
import type { UIHistoryService } from "../../UIHistoryService";
import { isAbortError } from "../../llmCore/error_predicates";
import { type AgentEventSink, throwIfAborted } from "../agentPorts";
import type { SessionModelBindings } from "../modelBindings";
import {
  maxReplayTokens,
  type NativeReplay,
  totalReplayTokens,
} from "../nativeReplay";
import {
  type CompactionCandidate,
  freezeCompactionUiSnapshot,
  isCompactionCandidateOverflow,
} from "./compactionCandidate";
import {
  type CompactionCommit,
  type CompactionResult,
  finishCompactionProgress,
  startCompactionProgress,
} from "./compactionCommit";
import type { FallbackCompactionExports } from "./fallbackExports";
import type { OrdinaryCompaction } from "./ordinaryCompaction";
import { ZERO_RETENTION_RECOVERY_CAPSULE_MAX_CHARS } from "./zeroRetentionCapsule";
import {
  type ActiveZeroRetentionRecovery,
  hasLatestZeroRetentionCompactionMarker,
} from "./zeroRetentionMarker";
import type { ZeroRetentionRecovery } from "./zeroRetentionRecovery";

export interface EmergencyCompactionOptions {
  maxTokens: number;
  physicalRunId?: string;
  /** role of the main request the compacted history is sent to (its target decides what is replayed); default main */
  role?: ModelRole;
  /** the provider rejected that request for its length; an estimate alone never forces a cut (resolveCompactionPlan) */
  providerRejected?: boolean;
  /**
   * the token check of the content alone (without the reasoning sent back) overflows too (default true); when false
   * a history that no tail fits with its reasoning stays as it is. A rejection decides it from the request instead
   * (planCompaction).
   */
  overflowsWithoutReplay?: boolean;
}

export interface HistoryCompactorPorts {
  modelBindings: Pick<
    SessionModelBindings,
    "getPrimaryModelMaxTokensForSession"
  >;
  nativeReplay: Pick<NativeReplay, "estimateReplayTokens">;
  uiHistoryService: Pick<UIHistoryService, "getSession">;
  ordinary: Pick<OrdinaryCompaction, "tryBuildOrdinaryCompactionCandidate">;
  zeroRetention: Pick<
    ZeroRetentionRecovery,
    | "findActiveZeroRetentionRecovery"
    | "buildZeroRetentionCompactionCandidate"
    | "buildZeroRetentionRecoveryRolloverCandidate"
  >;
  commit: Pick<CompactionCommit, "commitCompactionCandidate">;
  fallbackExports: Pick<FallbackCompactionExports, "deleteUnreferencedExports">;
  events: AgentEventSink;
}

/**
 * Shrinks a history that no longer fits, one layer after the other: an ordinary summary before a planned cut (model,
 * then deterministic fallback), and for a request that must be sent, zero retention.
 */
export class HistoryCompactor {
  constructor(private readonly ports: HistoryCompactorPorts) {}

  async tryCompactHistory(
    sessionId: string,
    messages: BaseMessage[],
    signal: AbortSignal | undefined,
    emergency?: EmergencyCompactionOptions,
  ): Promise<CompactionResult> {
    if (!sessionId) {
      return { changed: false, messages };
    }

    const activeZeroRetentionRecovery = emergency
      ? this.ports.zeroRetention.findActiveZeroRetentionRecovery(
          sessionId,
          messages,
        )
      : null;
    if (activeZeroRetentionRecovery && emergency) {
      return await this.rolloverActiveZeroRetentionRecovery(
        sessionId,
        messages,
        signal,
        emergency,
        activeZeroRetentionRecovery,
      );
    }

    const planResult = await this.planCompaction(
      sessionId,
      messages,
      emergency,
    );
    // No cut keeps a tail that fits, and by its content alone (without the
    // reasoning sent back) the history stays as it is, so no layer can shrink
    // it. Escalating to zero retention here would discard context that
    // compaction was never able to summarize in the first place.
    if (planResult.kind === "no_compactable_history") {
      console.log(
        `[TokenManager] Overflow remains but compaction skipped: no compactable history before the protected tail (sessionId=${sessionId}).`,
      );
      return { changed: false, messages };
    }
    const plan = planResult.kind === "plan" ? planResult.plan : null;
    if (!plan) {
      console.log(
        `[TokenManager] Ordinary compaction tail still overflows; deferring to zero-retention recovery (sessionId=${sessionId}).`,
      );
    }

    // Freeze before the progress event can mutate UI history. Zero-retention
    // exports must be a complete pre-compaction snapshot.
    const uiSnapshot = emergency
      ? freezeCompactionUiSnapshot(this.ports.uiHistoryService, sessionId)
      : null;
    const compactionMessageId = startCompactionProgress(
      this.ports.events,
      sessionId,
    );

    try {
      const ordinaryCandidate = plan
        ? await this.ports.ordinary.tryBuildOrdinaryCompactionCandidate(
            sessionId,
            messages,
            plan,
            signal,
          )
        : null;

      throwIfAborted(signal);

      if (ordinaryCandidate) {
        return this.ports.commit.commitCompactionCandidate(
          sessionId,
          ordinaryCandidate,
          compactionMessageId,
          emergency?.physicalRunId,
        );
      }

      if (!emergency) {
        finishCompactionProgress(
          this.ports.events,
          sessionId,
          compactionMessageId,
        );
        return { changed: false, messages };
      }

      // Zero retention is reachable only after both the ordinary model summary
      // and deterministic emergency candidate have genuinely failed or
      // returned empty. Structural guard failures returned before this point.
      const zeroRetentionCandidate =
        await this.ports.zeroRetention.buildZeroRetentionCompactionCandidate(
          sessionId,
          messages,
          uiSnapshot,
          signal,
          ZERO_RETENTION_RECOVERY_CAPSULE_MAX_CHARS,
          emergency.maxTokens,
        );
      // checked and committed in one synchronous step: a stop cannot land in between
      this.requireCommittableZeroRetentionCandidate(
        sessionId,
        messages,
        zeroRetentionCandidate,
        emergency.maxTokens,
        signal,
      );
      return this.ports.commit.commitCompactionCandidate(
        sessionId,
        zeroRetentionCandidate,
        compactionMessageId,
        emergency.physicalRunId,
      );
    } catch (error) {
      finishCompactionProgress(
        this.ports.events,
        sessionId,
        compactionMessageId,
      );
      if (isAbortError(error) || signal?.aborted) {
        console.log(
          "[AgentService_v2][history_compaction_guard] Abort trigger received.",
        );
      }
      throw error;
    }
  }

  /**
   * Where an ordinary compaction of `messages` cuts. The reasoning the next request sends back counts with the history,
   * and a request the provider rejected is measured in two parts, so that the plan can tell whether that reasoning
   * explains the rejection.
   */
  async planCompaction(
    sessionId: string,
    messages: BaseMessage[],
    emergency: EmergencyCompactionOptions | undefined,
  ): Promise<CompactionPlanResult> {
    const resumesAfterInactiveZeroRetention =
      emergency !== undefined &&
      hasLatestZeroRetentionCompactionMarker(messages);
    const budgetForPlan =
      emergency?.maxTokens ??
      this.ports.modelBindings.getPrimaryModelMaxTokensForSession(sessionId);
    // the native reasoning a compacted tail still sends back counts with it
    const role = emergency?.role ?? "main";
    const replayTokens = await this.ports.nativeReplay.estimateReplayTokens(
      sessionId,
      emergency?.physicalRunId,
      messages,
      role,
    );
    // after a thinking pass the same turn's main passes send the kept tail with the main model's reasoning
    const tailReplayTokens =
      role === "main"
        ? replayTokens.prefixFree
        : maxReplayTokens(
            replayTokens.prefixFree,
            (
              await this.ports.nativeReplay.estimateReplayTokens(
                sessionId,
                emergency?.physicalRunId,
                messages,
                "main",
              )
            ).prefixFree,
          );
    // a rejected request in two parts: its content and tools without reasoning, and the reasoning it sent back
    const rejection: ReplayRejection | undefined =
      emergency?.providerRejected === true
        ? {
            otherTokens:
              TokenManager.estimateMessages(
                buildDynamicRequestHistory(messages),
              ) + replayTokens.toolTokens,
            sentTokens: totalReplayTokens(replayTokens.sent),
            prefixFree: replayTokens.prefixFree,
            maxTokens: emergency.maxTokens,
          }
        : undefined;
    // the content alone calls for compaction too: its token check overflows, or the rejection is not one that the
    // reasoning sent back explains (one it explains may take a later cut that fits; with none, zero retention where a
    // cut exists, else the history stays and the rejection is rethrown)
    const overflowsWithoutReplay =
      rejection === undefined
        ? emergency?.overflowsWithoutReplay !== false
        : !isRejectionExplainedByReasoning(
            rejection.otherTokens,
            rejection.sentTokens,
            rejection.maxTokens,
          );
    // A resumed zero-retention session must keep cutting after its own marker
    // so recovery pages are never re-summarized into the next tail.
    const resolvePlan = resumesAfterInactiveZeroRetention
      ? resolveZeroRetentionResumePlan
      : resolveCompactionPlan;
    return resolvePlan(
      messages,
      budgetForPlan,
      tailReplayTokens,
      rejection,
      overflowsWithoutReplay,
    );
  }

  /** Throws when the candidate must not be committed; its export goes with it. */
  private requireCommittableZeroRetentionCandidate(
    sessionId: string,
    messages: BaseMessage[],
    candidate: CompactionCandidate,
    maxTokens: number,
    signal: AbortSignal | undefined,
  ): void {
    if (isCompactionCandidateOverflow(candidate, maxTokens)) {
      this.ports.fallbackExports.deleteUnreferencedExports(
        sessionId,
        candidate.messages,
        messages,
      );
      throw new Error(
        `Zero-retention recovery prompt still exceeds the active context window (estimated=${TokenManager.estimateMessages(buildDynamicRequestHistory(candidate.messages))}, max=${maxTokens}). Model request was not sent.`,
      );
    }
    if (signal?.aborted) {
      // Stopped while the candidate was built: the run's abort save keeps the transcript, so commit nothing and
      // drop the export made for this candidate (same check as the ordinary path above).
      this.ports.fallbackExports.deleteUnreferencedExports(
        sessionId,
        candidate.messages,
        messages,
      );
      throwIfAborted(signal);
    }
  }

  private async rolloverActiveZeroRetentionRecovery(
    sessionId: string,
    messages: BaseMessage[],
    signal: AbortSignal | undefined,
    emergency: EmergencyCompactionOptions,
    activeRecovery: ActiveZeroRetentionRecovery,
  ): Promise<CompactionResult> {
    const uiSnapshot = freezeCompactionUiSnapshot(
      this.ports.uiHistoryService,
      sessionId,
    );
    const compactionMessageId = startCompactionProgress(
      this.ports.events,
      sessionId,
    );

    try {
      const candidate =
        this.ports.zeroRetention.buildZeroRetentionRecoveryRolloverCandidate(
          sessionId,
          messages,
          uiSnapshot,
          activeRecovery,
          signal,
          ZERO_RETENTION_RECOVERY_CAPSULE_MAX_CHARS,
          emergency.maxTokens,
        );
      if (isCompactionCandidateOverflow(candidate, emergency.maxTokens)) {
        throw new Error(
          `Zero-retention rollover prompt still exceeds the active context window (estimated=${TokenManager.estimateMessages(buildDynamicRequestHistory(candidate.messages))}, max=${emergency.maxTokens}). Model request was not sent.`,
        );
      }
      return this.ports.commit.commitCompactionCandidate(
        sessionId,
        candidate,
        compactionMessageId,
        emergency.physicalRunId,
      );
    } catch (error) {
      finishCompactionProgress(
        this.ports.events,
        sessionId,
        compactionMessageId,
      );
      throw error;
    }
  }
}
