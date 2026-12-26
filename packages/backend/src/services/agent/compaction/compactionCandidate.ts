import { type BaseMessage, HumanMessage } from "@langchain/core/messages";
import { v4 as uuidv4 } from "uuid";
import { TokenManager } from "../../AgentHelper/TokenManager";
import { WHAT_HAVE_DONE_IN_THE_PAST_TAG } from "../../AgentHelper/prompts";
import { countLeadingSystemMessages } from "../../AgentHelper/utils/compaction_plan";
import { globalMemoryCarryForCompaction } from "../../AgentHelper/utils/global_memory_message";
import { buildDynamicRequestHistory } from "../../AgentHelper/utils/model_messages";
import type { UIHistoryService } from "../../UIHistoryService";
import {
  getBaseMessageBackendId,
  getNearestPreviousBaseMessageBackendId,
} from "../messageIds";

/** A compacted history that is not committed yet: `messages` with the summary marker inserted. */
export interface CompactionCandidate {
  messages: BaseMessage[];
  insertionIndex: number;
  summaryMessageBackendId: string;
  boundaryTargetMessageId?: string;
  boundaryPreviousMessageId?: string;
  logLabel: string;
  protectedNormalRounds: number;
}

export interface FrozenCompactionUiSnapshot {
  title: string;
  messages: any[];
  boundaryPreviousMessageId?: string;
}

export function buildCompactionCandidate(options: {
  messages: BaseMessage[];
  insertionIndex: number;
  summaryText: string;
  logLabel: string;
  protectedNormalRounds: number;
  additionalKwargs?: Record<string, unknown>;
  boundaryPreviousMessageId?: string;
}): CompactionCandidate {
  const summaryMessageBackendId = uuidv4();
  const summaryMessage = new HumanMessage(
    `${WHAT_HAVE_DONE_IN_THE_PAST_TAG}${options.summaryText}`,
  );
  (summaryMessage as any).additional_kwargs = {
    _gyshellMessageId: summaryMessageBackendId,
    [TokenManager.LAST_COMPACTION_FLAG_KEY]: true,
    ...(options.protectedNormalRounds === 0
      ? {
          [TokenManager.COMPACTION_PROTECTED_ROUNDS_KEY]: 0,
        }
      : {}),
    ...(options.additionalKwargs || {}),
  };

  // the model sees only what follows the summary: keep the current memory visible
  const memoryCarry = globalMemoryCarryForCompaction(
    options.messages,
    options.insertionIndex,
    () => uuidv4(),
  );
  return {
    messages: [
      ...options.messages.slice(0, options.insertionIndex),
      summaryMessage,
      ...(memoryCarry ? [memoryCarry] : []),
      ...options.messages.slice(options.insertionIndex),
    ],
    insertionIndex: options.insertionIndex,
    summaryMessageBackendId,
    boundaryTargetMessageId: getBaseMessageBackendId(
      options.messages[options.insertionIndex],
    ),
    boundaryPreviousMessageId:
      options.boundaryPreviousMessageId ||
      getNearestPreviousBaseMessageBackendId(
        options.messages,
        options.insertionIndex,
      ),
    logLabel: options.logLabel,
    protectedNormalRounds: options.protectedNormalRounds,
  };
}

export function isCompactionCandidateOverflow(
  candidate: CompactionCandidate,
  maxTokens: number | undefined,
): boolean {
  if (maxTokens === undefined) return false;
  const estimatedTokens = TokenManager.estimateMessages(
    buildDynamicRequestHistory(candidate.messages),
  );
  return TokenManager.isOverflow(estimatedTokens, maxTokens);
}

/** The committed candidate without the messages the summary replaced: system prompts, the marker and what follows. */
export function materializeBoundedCompactionRuntime(
  messages: BaseMessage[],
  summaryMessageBackendId: string,
): BaseMessage[] {
  const leadingSystemCount = countLeadingSystemMessages(messages);
  const markerIndex = messages.findIndex(
    (message) =>
      TokenManager.hasLastCompactionFlag(message) &&
      getBaseMessageBackendId(message) === summaryMessageBackendId,
  );
  if (markerIndex < 0) {
    throw new Error(
      `Committed compaction marker is missing from the candidate (summaryMessageId=${summaryMessageBackendId}).`,
    );
  }
  return [
    ...messages.slice(0, leadingSystemCount),
    ...messages.slice(Math.max(markerIndex, leadingSystemCount)),
  ];
}

/** A copy of the chat view taken before the compaction's own progress row changes it. */
export function freezeCompactionUiSnapshot(
  uiHistoryService: Pick<UIHistoryService, "getSession">,
  sessionId: string,
): FrozenCompactionUiSnapshot | null {
  const session = uiHistoryService.getSession(sessionId);
  if (!session) return null;

  const messages = JSON.parse(JSON.stringify(session.messages || [])) as any[];
  let boundaryPreviousMessageId: string | undefined;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const messageId = messages[index]?.backendMessageId;
    if (typeof messageId === "string" && messageId.length > 0) {
      boundaryPreviousMessageId = messageId;
      break;
    }
  }
  return {
    title: String(session.title || "Conversation"),
    messages,
    boundaryPreviousMessageId,
  };
}
