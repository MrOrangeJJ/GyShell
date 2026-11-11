/**
 * Compaction planning: where an ordinary compaction cuts the history, and where a session resuming after a
 * zero-retention marker may cut. Pure functions of the messages, the token budget, the estimated tokens of the
 * reasoning each message sends back, whether the content alone overflows and, for a request the provider rejected,
 * that rejection.
 */
import type { BaseMessage } from "@langchain/core/messages";
import { TokenManager } from "../TokenManager";
import { hasAnyNormalUserInputTag, hasAnyUserInputTag } from "../prompts";
import { buildDynamicRequestHistory } from "./model_messages";
import {
  globalMemoryCarryForCompaction,
  isGlobalMemoryMessage,
} from "./global_memory_message";

export const COMPACTION_PROTECTED_NORMAL_USER_ROUNDS = 2;
// Recent request-view tokens kept verbatim after an ordinary compaction. The
// cut point is chosen by token budget rather than by normal user rounds so that
// a single long autonomous run still compacts repeatedly.
const COMPACTION_KEEP_RECENT_TOKENS = 60_000;
// The retained tail must stay well under the usable window, otherwise a small
// context model could "keep" the entire overflowing history and never shrink.
const COMPACTION_KEEP_RECENT_USABLE_RATIO = 0.5;
// Space held back for the generated summary when checking whether a cut fits.
const COMPACTION_SUMMARY_RESERVE_USABLE_RATIO = 0.25;
// Longest deterministic fallback summary (AgentService_v2.buildDeterministicFallbackSummary clips to it); the summary
// reserve is its token estimate, capped by the ratio above.
export const FALLBACK_COMPACTION_SUMMARY_MAX_CHARS = 60_000;

/**
 * Where an ordinary compaction may cut the history.
 *
 * `cutIndex` never points at a tool message, so the retained tail can never
 * begin with an orphaned tool result. When the cut lands inside a turn rather
 * than on a user input, `turnStartIndex` marks that turn's user input and an
 * extra prefix summary preserves the original request.
 */
export interface CompactionPlan {
  cutIndex: number;
  turnStartIndex: number;
  isSplitTurn: boolean;
  /** Normal user rounds this cut actually keeps verbatim after the summary. */
  protectedNormalRounds: number;
}

/**
 * Outcome of planning an ordinary compaction.
 *
 * `no_compactable_history` means no cut keeps a tail that fits, and judged by its content alone (without the reasoning
 * sent back) the history stays as it is: there is no content cut here, or the content alone calls for no compaction.
 * The caller must leave it untouched. `tail_still_overflows` means only zero-retention recovery can resolve it: a
 * content cut exists but the retained tail overflows by its content alone, or the provider rejected a request that the
 * reasoning sent back explains, a cut exists, and no tail from it fits with the readable reasoning it still sends back
 * and the summary reserve (leaving the history would fail the turn).
 */
export type CompactionPlanResult =
  | { kind: "plan"; plan: CompactionPlan }
  | { kind: "no_compactable_history" }
  | { kind: "tail_still_overflows" };

export function countLeadingSystemMessages(messages: BaseMessage[]): number {
  let count = 0;
  while (count < messages.length && messages[count]?.type === "system") {
    count += 1;
  }
  return count;
}

/** Messages that may begin a retained compaction tail. */
function isCompactionCutCandidate(message: BaseMessage): boolean {
  const type = message.getType();
  // A memory message sits right before the turn input it belongs to: cutting at that input keeps the turn whole,
  // and compaction carries the memory across the cut.
  return (
    type !== "tool" && type !== "system" && !isGlobalMemoryMessage(message)
  );
}

function resolveCompactionKeepRecentTokens(
  maxTokens: number | undefined,
): number {
  if (maxTokens === undefined) return COMPACTION_KEEP_RECENT_TOKENS;
  const usableTokens = TokenManager.getUsableTokenBudget(maxTokens);
  return Math.max(
    1,
    Math.min(
      COMPACTION_KEEP_RECENT_TOKENS,
      Math.floor(usableTokens * COMPACTION_KEEP_RECENT_USABLE_RATIO),
    ),
  );
}

/** Replayed native reasoning of `messages`: the estimates of AgentService_v2.estimateReplayTokens, by persisted id. */
function sumReplayTokens(
  messages: readonly BaseMessage[],
  replayTokens: ReadonlyMap<string, number>,
): number {
  if (replayTokens.size === 0) return 0;
  let total = 0;
  for (const message of messages) {
    const messageId = (message as any)?.additional_kwargs?._gyshellMessageId;
    if (typeof messageId === "string") total += replayTokens.get(messageId) ?? 0;
  }
  return total;
}

/** A request the provider rejected for its length, by the estimate (AgentService_v2.tryCompactHistory). */
export interface ReplayRejection {
  /** its content and tools: the request without the reasoning it sent back */
  otherTokens: number;
  /** the reasoning it sent back */
  sentTokens: number;
  /** of that reasoning, the part not bound to the request prefix, by owning message id */
  prefixFree: ReadonlyMap<string, number>;
  maxTokens: number;
}

/**
 * Choose where an ordinary compaction should cut. CompactionPlanResult describes
 * the two outcomes without a plan and what the caller does with each.
 */
export function resolveCompactionPlan(
  messages: BaseMessage[],
  maxTokens: number | undefined,
  replayTokens: ReadonlyMap<string, number> = new Map(),
  rejection?: ReplayRejection,
  overflowsWithoutReplay = true,
): CompactionPlanResult {
  const floor = Math.max(
    findLastCompactionMarkerIndex(messages) + 1,
    countLeadingSystemMessages(messages),
  );

  // A tool message can never start the retained tail, otherwise its result
  // would be sent without the assistant call that produced it.
  const cutCandidates: number[] = [];
  for (let index = floor; index < messages.length; index += 1) {
    if (isCompactionCutCandidate(messages[index])) {
      cutCandidates.push(index);
    }
  }
  if (cutCandidates.length === 0) {
    return { kind: "no_compactable_history" };
  }

  const keepRecentTokens = resolveCompactionKeepRecentTokens(maxTokens);
  let accumulatedTokens = 0;
  let cutIndex = -1;
  for (let index = messages.length - 1; index >= floor; index -= 1) {
    // Measure the request view: pruned tool output is materialized as a short
    // placeholder, so the raw message length would overstate the tail.
    accumulatedTokens +=
      TokenManager.estimateMessages(
        buildDynamicRequestHistory([messages[index]]),
      ) + sumReplayTokens([messages[index]], replayTokens);
    if (accumulatedTokens < keepRecentTokens) continue;
    // Prefer the oldest cut that still fits the tail budget. When the budget
    // is already exhausted past the last candidate, the newest candidate is
    // the smallest tail available.
    cutIndex = cutCandidates[cutCandidates.length - 1];
    for (const candidate of cutCandidates) {
      if (candidate >= index) {
        cutIndex = candidate;
        break;
      }
    }
    break;
  }

  // A history smaller than the retained tail cannot be split by token budget.
  // Fall back to the conversation-shaped cut, which keeps the most recent
  // normal user rounds verbatim.
  let protectedNormalRounds = 0;
  if (cutIndex <= floor) {
    cutIndex = findProtectedNormalRoundCutIndex(messages, floor);
    protectedNormalRounds = COMPACTION_PROTECTED_NORMAL_USER_ROUNDS;
  }
  // The provider rejected this request: the oldest cut, from the one above (none: the oldest after the floor),
  // whose summary leaves out reasoning that explains the rejection. Without one (also when no reasoning the request
  // sent back explains it) the cut stays.
  if (rejection) {
    const leavingOut = findCutLeavingOutRejectedReplay(
      messages,
      cutIndex > floor ? cutIndex : floor + 1,
      cutCandidates,
      rejection,
    );
    if (leavingOut !== undefined && leavingOut !== cutIndex) {
      cutIndex = leavingOut;
      protectedNormalRounds = 0;
    }
  }
  // without a cut the tail is all the request sends after the floor; only the reasoning it sends can need a cut
  const hasCut = cutIndex > floor;
  const tailStart = hasCut ? cutIndex : floor;
  if (
    !isCompactionPlanWithinBudget(
      messages,
      tailStart,
      maxTokens,
      replayTokens,
    )
  ) {
    const newer = mayMoveCutForReplay(
      messages,
      tailStart,
      hasCut,
      maxTokens,
      replayTokens,
      overflowsWithoutReplay,
    )
      ? findNewerCutWithinReplayBudget(messages, tailStart, cutCandidates, maxTokens, replayTokens)
      : undefined;
    if (newer === undefined) {
      // no later cut fits, or none may be taken (mayMoveCutForReplay). A rejection the reasoning explains: every
      // later cut was tried, so no tail from the cut on fits with the readable reasoning it still sends back and the
      // summary reserve (a summary drops the bound reasoning), and the turn fails if the history stays; zero
      // retention sends no reasoning (the last resort), where a cut exists
      if (rejection && !overflowsWithoutReplay) {
        return hasCut ? { kind: "tail_still_overflows" } : { kind: "no_compactable_history" };
      }
      // a request not sent yet stays as it is where its content alone calls for no compaction (a rejection
      // comes back here)
      if (!rejection && !overflowsWithoutReplay) {
        return { kind: "no_compactable_history" };
      }
      // otherwise the plan by content alone (no reasoning counted), which a rejection the reasoning does not
      // explain takes too; without reasoning or a rejection this is that plan
      if (!rejection && replayTokens.size === 0) {
        return hasCut ? { kind: "tail_still_overflows" } : { kind: "no_compactable_history" };
      }
      return resolveCompactionPlan(messages, maxTokens);
    }
    cutIndex = newer;
    protectedNormalRounds = 0;
  }
  if (cutIndex <= floor) {
    return { kind: "no_compactable_history" };
  }

  const cutsAtUserInput =
    messages[cutIndex].type === "human" &&
    hasAnyUserInputTag(messages[cutIndex].content);
  const turnStartIndex = cutsAtUserInput
    ? -1
    : findCompactionTurnStartIndex(messages, cutIndex, floor);

  return {
    kind: "plan",
    plan: {
      cutIndex,
      turnStartIndex,
      isSplitTurn: !cutsAtUserInput && turnStartIndex >= 0,
      protectedNormalRounds,
    },
  };
}

/**
 * Reject a cut whose retained tail would still overflow. Such a history can
 * only be rescued by pruning or zero-retention recovery. Without a known
 * budget the cut cannot be disproved, so it is accepted.
 */
export function isCompactionPlanWithinBudget(
  messages: BaseMessage[],
  cutIndex: number,
  maxTokens: number | undefined,
  replayTokens: ReadonlyMap<string, number> = new Map(),
): boolean {
  if (maxTokens === undefined) return true;
  const usableTokens = TokenManager.getUsableTokenBudget(maxTokens);
  const summaryReserve = Math.min(
    Math.ceil(FALLBACK_COMPACTION_SUMMARY_MAX_CHARS / 4),
    Math.floor(usableTokens * COMPACTION_SUMMARY_RESERVE_USABLE_RATIO),
  );
  // the summary carries the latest memory message across the cut (AgentService_v2.buildCompactionCandidate), so the
  // retained tail counts it next to the system prompt
  const memoryCarry = globalMemoryCarryForCompaction(messages, cutIndex, () => "");
  const retained = [
    ...messages.slice(0, countLeadingSystemMessages(messages)),
    ...(memoryCarry ? [memoryCarry] : []),
    ...messages.slice(cutIndex),
  ];
  const retainedView = buildDynamicRequestHistory(retained);
  const retainedTokens =
    TokenManager.estimateMessages(retainedView) +
    sumReplayTokens(retainedView, replayTokens);
  return retainedTokens + summaryReserve <= usableTokens;
}

/**
 * Whether `reasoningTokens` of the reasoning a rejected request sent back can explain why the provider rejected it,
 * its other tokens (content, tools, other reasoning) being `otherTokens` by the estimate: without that reasoning the
 * request fits `maxTokens`, and with it the estimate overflows, or it is at least the reserve the token check keeps
 * for the answer (a rejection the estimate did not see shows the estimate missed more than that reserve;
 * characters/4 estimates signed and encrypted payloads worst). A rejection this does not explain (the content and
 * tools alone, a little reasoning, a smaller real window) is not cured by leaving that reasoning out.
 */
export function isRejectionExplainedByReasoning(
  otherTokens: number,
  reasoningTokens: number,
  maxTokens: number,
): boolean {
  if (reasoningTokens <= 0) return false;
  if (TokenManager.isOverflow(otherTokens, maxTokens)) return false;
  const answerReserve =
    maxTokens - TokenManager.getUsableTokenBudget(maxTokens);
  return (
    reasoningTokens >= answerReserve ||
    TokenManager.isOverflow(otherTokens + reasoningTokens, maxTokens)
  );
}

/**
 * The oldest of `candidates` from `from` on whose summary leaves out reasoning that explains `rejection`: any
 * summary changes the request prefix, so the reasoning bound to it is never sent again, and the readable reasoning
 * of the answers before the cut goes with them. The reasoning the tail still sends back must not explain it.
 */
function findCutLeavingOutRejectedReplay(
  messages: BaseMessage[],
  from: number,
  candidates: readonly number[],
  rejection: ReplayRejection,
): number | undefined {
  return candidates.find((candidate) => {
    if (candidate < from) return false;
    const kept = sumReplayTokens(
      buildDynamicRequestHistory(messages.slice(candidate)),
      rejection.prefixFree,
    );
    return isRejectionExplainedByReasoning(
      rejection.otherTokens + kept,
      rejection.sentTokens - kept,
      rejection.maxTokens,
    );
  });
}

/**
 * Whether a tail from `tailStart` that overflows with the reasoning it sends back may move to a later cut
 * (findNewerCutWithinReplayBudget). The reasoning must be what overflows: by its content alone this request calls
 * for no compaction (also a rejection that reasoning explains), or its tail fits by the content alone (after the
 * content cut with the summary reserve; without a cut, the whole request). A tail that the content alone overflows
 * keeps the content outcome, and without readable reasoning only a content cut can move (an estimate of
 * prefix-bound reasoning alone never cuts where the content has no cut).
 */
function mayMoveCutForReplay(
  messages: BaseMessage[],
  tailStart: number,
  hasCut: boolean,
  maxTokens: number | undefined,
  replayTokens: ReadonlyMap<string, number>,
  overflowsWithoutReplay: boolean,
): boolean {
  if (replayTokens.size === 0) return hasCut && !overflowsWithoutReplay;
  if (!overflowsWithoutReplay) return true;
  if (hasCut) {
    return isCompactionPlanWithinBudget(messages, tailStart, maxTokens);
  }
  return (
    maxTokens === undefined ||
    !TokenManager.isOverflow(
      TokenManager.estimateMessages(buildDynamicRequestHistory(messages)),
      maxTokens,
    )
  );
}

/**
 * The oldest of `candidates` after `cutIndex` whose tail fits with the reasoning its answers send back: that cut
 * leaves the answers carrying the excess out and keeps the most history.
 */
function findNewerCutWithinReplayBudget(
  messages: BaseMessage[],
  cutIndex: number,
  candidates: readonly number[],
  maxTokens: number | undefined,
  replayTokens: ReadonlyMap<string, number>,
): number | undefined {
  return candidates.find(
    (candidate) =>
      candidate > cutIndex &&
      isCompactionPlanWithinBudget(
        messages,
        candidate,
        maxTokens,
        replayTokens,
      ),
  );
}

/**
 * Cut before the most recent protected normal user rounds. Used when the
 * history is too small for the token budget to select a cut.
 */
export function findProtectedNormalRoundCutIndex(
  messages: BaseMessage[],
  floor: number,
): number {
  const normalUserRoundIndices: number[] = [];
  for (let index = floor; index < messages.length; index += 1) {
    const message = messages[index];
    if (message.type !== "human") continue;
    if (hasAnyNormalUserInputTag(message.content)) {
      normalUserRoundIndices.push(index);
    }
  }
  if (
    normalUserRoundIndices.length <= COMPACTION_PROTECTED_NORMAL_USER_ROUNDS
  ) {
    return -1;
  }
  return normalUserRoundIndices[
    normalUserRoundIndices.length - COMPACTION_PROTECTED_NORMAL_USER_ROUNDS
  ];
}

/** Index of the user input that started the turn containing `fromIndex`. */
function findCompactionTurnStartIndex(
  messages: BaseMessage[],
  fromIndex: number,
  floor: number,
): number {
  for (let index = fromIndex; index >= floor; index -= 1) {
    const message = messages[index];
    if (message.type !== "human") continue;
    if (hasAnyUserInputTag(message.content)) return index;
  }
  return -1;
}

function findLastCompactionMarkerIndex(messages: BaseMessage[]): number {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (TokenManager.hasLastCompactionFlag(messages[index])) return index;
  }
  return -1;
}

/**
 * Plan for a session resuming after an inactive zero-retention marker. The
 * cut must stay strictly after that marker so recovery pages already read
 * back into context are not summarized away again.
 */
export function resolveZeroRetentionResumePlan(
  messages: BaseMessage[],
  maxTokens: number | undefined,
  replayTokens: ReadonlyMap<string, number> = new Map(),
  rejection?: ReplayRejection,
  overflowsWithoutReplay = true,
): CompactionPlanResult {
  // the request sends the marker and every message after it (the marker's own turn may continue there, with no
  // user input); every cut lands after `floor`, so after the marker
  const floor = findLastCompactionMarkerIndex(messages) + 1;
  // -1 with the protected rounds or fewer after the marker (no content cut then)
  let cutIndex = findCompactionInsertionIndexAfterLatestMarker(messages);
  let protectedNormalRounds = COMPACTION_PROTECTED_NORMAL_USER_ROUNDS;
  if (rejection) {
    // as in resolveCompactionPlan: the oldest cut after the marker whose summary leaves out the rejected reasoning
    const candidates: number[] = [];
    for (let index = floor + 1; index < messages.length; index += 1) {
      if (isCompactionCutCandidate(messages[index])) candidates.push(index);
    }
    const leavingOut = findCutLeavingOutRejectedReplay(
      messages,
      cutIndex >= 0 ? cutIndex : floor + 1,
      candidates,
      rejection,
    );
    if (leavingOut !== undefined && leavingOut !== cutIndex) {
      cutIndex = leavingOut;
      protectedNormalRounds = 0;
    }
  }
  // without a cut the tail is all the request sends after the marker; only reasoning it sends can be cut away
  const tailStart = cutIndex >= 0 ? cutIndex : floor;
  if (
    !isCompactionPlanWithinBudget(
      messages,
      tailStart,
      maxTokens,
      replayTokens,
    )
  ) {
    // a later user input keeps the cut after the marker and the turn whole; when none fits, a cut inside the
    // latest turn (after its input, or after the tail start without one) leaves the answers carrying the excess out
    const laterUserInputs: number[] = [];
    for (let index = tailStart + 1; index < messages.length; index += 1) {
      const message = messages[index];
      if (message.type === "human" && hasAnyNormalUserInputTag(message.content)) {
        laterUserInputs.push(index);
      }
    }
    const latestInput = laterUserInputs[laterUserInputs.length - 1] ?? tailStart;
    const insideLatestTurn: number[] = [];
    for (let index = latestInput + 1; index < messages.length; index += 1) {
      if (isCompactionCutCandidate(messages[index])) insideLatestTurn.push(index);
    }
    const newer = mayMoveCutForReplay(
      messages,
      tailStart,
      cutIndex >= 0,
      maxTokens,
      replayTokens,
      overflowsWithoutReplay,
    )
      ? findNewerCutWithinReplayBudget(
          messages,
          tailStart,
          [...laterUserInputs, ...insideLatestTurn],
          maxTokens,
          replayTokens,
        )
      : undefined;
    // no later cut fits, or none may be taken: as in resolveCompactionPlan (zero retention for a rejection the
    // reasoning explains, where a cut exists; otherwise the resumed plan by content alone, or the history stays
    // where its content alone calls for no compaction)
    if (newer === undefined) {
      if (rejection && !overflowsWithoutReplay) {
        return cutIndex < 0 ? { kind: "no_compactable_history" } : { kind: "tail_still_overflows" };
      }
      if (!rejection && !overflowsWithoutReplay) {
        return { kind: "no_compactable_history" };
      }
      if (!rejection && replayTokens.size === 0) {
        return cutIndex < 0 ? { kind: "no_compactable_history" } : { kind: "tail_still_overflows" };
      }
      return resolveZeroRetentionResumePlan(messages, maxTokens);
    }
    cutIndex = newer;
    protectedNormalRounds = 0;
  }
  if (cutIndex < 0) return { kind: "no_compactable_history" };
  const cutsAtUserInput =
    messages[cutIndex].type === "human" &&
    hasAnyUserInputTag(messages[cutIndex].content);
  const turnStartIndex = cutsAtUserInput
    ? -1
    : findCompactionTurnStartIndex(messages, cutIndex, floor);
  return {
    kind: "plan",
    plan: {
      cutIndex,
      turnStartIndex,
      isSplitTurn: !cutsAtUserInput && turnStartIndex >= 0,
      protectedNormalRounds,
    },
  };
}

export function findCompactionInsertionIndexAfterLatestMarker(
  messages: BaseMessage[],
): number {
  let markerIndex = -1;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (!TokenManager.hasLastCompactionFlag(messages[index])) continue;
    markerIndex = index;
    break;
  }

  const normalUserRoundIndices: number[] = [];
  for (let index = markerIndex + 1; index < messages.length; index += 1) {
    const message = messages[index];
    if (message.type !== "human") continue;
    if (hasAnyNormalUserInputTag(message.content)) {
      normalUserRoundIndices.push(index);
    }
  }
  if (
    normalUserRoundIndices.length <= COMPACTION_PROTECTED_NORMAL_USER_ROUNDS
  ) {
    return -1;
  }

  return normalUserRoundIndices[
    normalUserRoundIndices.length - COMPACTION_PROTECTED_NORMAL_USER_ROUNDS
  ];
}
