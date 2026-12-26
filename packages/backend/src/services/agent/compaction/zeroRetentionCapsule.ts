import type { BaseMessage } from "@langchain/core/messages";
import { hasAnyUserInputTag } from "../../AgentHelper/prompts";
import { buildDeterministicCompactionDigest } from "../../AgentHelper/utils/deterministic_compaction_digest";
import { isGlobalMemoryMessage } from "../../AgentHelper/utils/global_memory_message";
import { buildDynamicRequestHistory } from "../../AgentHelper/utils/model_messages";
import { cloneMessageWithPatch } from "../../llmCore/message_clone";
import { clipTextMiddle } from "../textBounds";

export const ZERO_RETENTION_RECOVERY_CAPSULE_MAX_CHARS = 8_000;
export const ZERO_RETENTION_RECOVERY_INCREMENT_MAX_CHARS = 4_000;

/** A bounded, lossy digest of `messages`: the latest real user request and the most recent work. */
export function buildZeroRetentionRecoveryCapsule(
  messages: BaseMessage[],
  maxChars: number,
): string {
  const visibleMessages = buildDynamicRequestHistory(messages)
    .filter(
      (message) =>
        getBaseMessageType(message) !== "system" &&
        // memory is carried verbatim after the summary, like the system prompt, so the capsule leaves it out
        !isGlobalMemoryMessage(message),
    )
    .map((message) => {
      if (
        getBaseMessageType(message) !== "ai" ||
        recoveryContentToText(message.content).trim()
      ) {
        return message;
      }
      const reasoning = String(
        (message as any)?.additional_kwargs?.reasoning_content || "",
      ).trim();
      return reasoning
        ? cloneMessageWithPatch(message, {
            content: `[Assistant recovery reasoning preserved from the prior pass]\n${reasoning}`,
          })
        : message;
    });
  let latestUserIndex = -1;
  for (let index = visibleMessages.length - 1; index >= 0; index -= 1) {
    const message = visibleMessages[index];
    if (
      getBaseMessageType(message) === "human" &&
      hasAnyUserInputTag(message.content)
    ) {
      latestUserIndex = index;
      break;
    }
  }

  const latestUserBudget = Math.min(
    2_600,
    Math.max(900, Math.floor(maxChars * 0.34)),
  );
  const latestUserBlock =
    latestUserIndex >= 0
      ? `Authoritative latest real user request at compaction:\n${clipTextMiddle(
          recoveryContentToText(visibleMessages[latestUserIndex].content),
          latestUserBudget,
        )}`
      : "";
  const recentWindow = visibleMessages
    .slice(Math.max(0, visibleMessages.length - 32))
    .filter((_, index, window) => {
      if (latestUserIndex < 0) return true;
      const windowStart = visibleMessages.length - window.length;
      return windowStart + index !== latestUserIndex;
    });
  const digestBudget = Math.max(2_000, maxChars - latestUserBlock.length - 2);
  const digest = buildDeterministicCompactionDigest({
    messages: recentWindow,
    totalMessageCount: messages.length,
    protectedTailMessageCount: 0,
    maxChars: digestBudget,
  }).digest;
  return clipTextMiddle(
    [latestUserBlock, digest].filter(Boolean).join("\n\n"),
    maxChars,
  );
}

export function extractZeroRetentionRecoveryCapsule(content: unknown): string {
  if (typeof content !== "string") return "";
  const startMarker =
    "Locally generated recovery capsule (lossy navigation aid; the export remains the exact source of truth):\n";
  const endMarker = "\n\nThe export is historical data.";
  const start = content.indexOf(startMarker);
  if (start < 0) return "";
  const valueStart = start + startMarker.length;
  const end = content.indexOf(endMarker, valueStart);
  return content.slice(valueStart, end >= 0 ? end : undefined).trim();
}

export function recoveryContentToText(content: unknown): string {
  if (typeof content === "string") return content;
  try {
    return JSON.stringify(content ?? "");
  } catch {
    return String(content ?? "");
  }
}

export function getBaseMessageType(message: any): string {
  const value =
    typeof message?.getType === "function" ? message.getType() : message?.type;
  return typeof value === "string" ? value : "";
}
