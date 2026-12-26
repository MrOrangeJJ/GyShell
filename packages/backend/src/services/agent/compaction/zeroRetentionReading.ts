import type { BaseMessage } from "@langchain/core/messages";
import { hasAnyUserInputTag } from "../../AgentHelper/prompts";
import {
  getBaseMessageType,
  recoveryContentToText,
} from "./zeroRetentionCapsule";
import type { ActiveZeroRetentionRecovery } from "./zeroRetentionMarker";

/** How far the model has read the exported history (read_file line offsets). */
export interface ZeroRetentionReadProgress {
  resumeAfterLine?: number;
  safeSkipAfterLine?: number;
  recommendedReadLimit: number;
  historyReadComplete: boolean;
  unconsumedPage: boolean;
}

/** Whether every message after the marker only reads the exported history. */
export function isZeroRetentionRecoveryOnlyTail(
  messages: BaseMessage[],
  markerIndex: number,
  filePath: string,
  localTerminalId: string,
): boolean {
  const recoveryReadCallIds = new Set<string>();
  for (let index = markerIndex + 1; index < messages.length; index += 1) {
    const message = messages[index] as any;
    if (message.type === "human" && hasAnyUserInputTag(message.content)) {
      return false;
    }

    const toolCalls = getMessageToolCallsForRecovery(message);
    for (const toolCall of toolCalls) {
      const callId = String(toolCall?.id || "").trim();
      const name = String(
        toolCall?.name || toolCall?.function?.name || "",
      ).trim();
      const args = parseRecoveryToolCallArgs(
        toolCall?.args ?? toolCall?.function?.arguments,
      );
      const requestedPath =
        typeof args?.filePath === "string" ? args.filePath.trim() : "";
      const requestedTerminal =
        typeof args?.terminalId === "string" ? args.terminalId : "";
      const requestedOffset = args?.offset;
      const requestedLimit = args?.limit;
      if (
        !callId ||
        name !== "read_file" ||
        requestedPath !== filePath ||
        requestedTerminal !== localTerminalId ||
        (requestedOffset !== undefined &&
          (!Number.isSafeInteger(requestedOffset) ||
            Number(requestedOffset) < 0)) ||
        (requestedLimit !== undefined &&
          (!Number.isSafeInteger(requestedLimit) ||
            Number(requestedLimit) <= 0))
      ) {
        return false;
      }
      recoveryReadCallIds.add(callId);
    }

    if (getBaseMessageType(message) !== "tool") continue;
    const toolCallId = String(message.tool_call_id || "").trim();
    if (!toolCallId || !recoveryReadCallIds.has(toolCallId)) {
      return false;
    }
  }
  return true;
}

export function resolveZeroRetentionReadProgress(
  messages: BaseMessage[],
  activeRecovery: ActiveZeroRetentionRecovery,
): ZeroRetentionReadProgress {
  const readCalls = new Map<
    string,
    {
      filePath: string;
      localTerminalId: string;
      offset: number;
      limit?: number;
    }
  >();
  let resumeAfterLine = activeRecovery.resumeAfterLine || 0;
  let safeSkipAfterLine = activeRecovery.safeSkipAfterLine;
  let recommendedReadLimit = activeRecovery.recommendedReadLimit;
  let historyReadComplete = activeRecovery.historyReadComplete;
  let unconsumedPage = false;

  for (
    let index = activeRecovery.markerIndex + 1;
    index < messages.length;
    index += 1
  ) {
    const message = messages[index] as any;
    for (const toolCall of getMessageToolCallsForRecovery(message)) {
      const callId = String(toolCall?.id || "").trim();
      if (!callId) continue;
      const name = String(
        toolCall?.name || toolCall?.function?.name || "",
      ).trim();
      if (name !== "read_file") continue;
      const args = parseRecoveryToolCallArgs(
        toolCall?.args ?? toolCall?.function?.arguments,
      );
      const filePath =
        typeof args?.filePath === "string" ? args.filePath.trim() : "";
      const localTerminalId =
        typeof args?.terminalId === "string" ? args.terminalId : "";
      const offset =
        Number.isSafeInteger(args?.offset) && Number(args?.offset) >= 0
          ? Math.floor(Number(args?.offset))
          : 0;
      const limit =
        Number.isSafeInteger(args?.limit) && Number(args?.limit) > 0
          ? Math.floor(Number(args?.limit))
          : undefined;
      if (filePath && localTerminalId) {
        readCalls.set(callId, {
          filePath,
          localTerminalId,
          offset,
          limit,
        });
      }
    }

    const toolCallId = String(message?.tool_call_id || "").trim();
    const readCall = readCalls.get(toolCallId);
    if (
      !toolCallId ||
      readCall?.filePath !== activeRecovery.filePath ||
      readCall.localTerminalId !== activeRecovery.localTerminalId ||
      typeof message.content !== "string"
    ) {
      continue;
    }

    const nextOffsetMatch = message.content.match(
      /\((?:Output truncated at \d+ bytes|File has more lines)\. Use 'offset' parameter to read beyond line (\d+)\)\s*\n<\/file>\s*$/,
    );
    const completeMatch = message.content.match(
      /\(End of file - total (\d+) lines\)\s*\n<\/file>\s*$/,
    );
    if (!nextOffsetMatch && !completeMatch) continue;

    const consumedByLaterModelPass = messages
      .slice(index + 1)
      .some((candidate) => hasDurableRecoveryAiState(candidate));
    if (!consumedByLaterModelPass) {
      unconsumedPage = true;
      const attemptedLimit = readCall.limit || recommendedReadLimit;
      recommendedReadLimit = Math.max(
        1,
        Math.floor(Math.min(recommendedReadLimit, attemptedLimit) / 2),
      );
      continue;
    }

    if (readCall.offset > resumeAfterLine) {
      if (readCall.offset !== safeSkipAfterLine) {
        continue;
      }
      resumeAfterLine = readCall.offset;
      safeSkipAfterLine = undefined;
    }
    const pageSafeSkip = findOpaqueWrappedLineSafeSkip(
      message.content,
      activeRecovery.physicalLineCount,
    );
    if (pageSafeSkip && pageSafeSkip > resumeAfterLine) {
      safeSkipAfterLine = Math.max(safeSkipAfterLine || 0, pageSafeSkip);
    }
    if (nextOffsetMatch) {
      const nextOffset = Number(nextOffsetMatch[1]);
      if (
        Number.isSafeInteger(nextOffset) &&
        nextOffset >= readCall.offset &&
        nextOffset <= activeRecovery.physicalLineCount
      ) {
        resumeAfterLine = Math.max(resumeAfterLine, nextOffset);
        if (
          safeSkipAfterLine !== undefined &&
          resumeAfterLine >= safeSkipAfterLine
        ) {
          safeSkipAfterLine = undefined;
        }
      }
      continue;
    }

    const totalLines = Number(completeMatch?.[1]);
    if (
      Number.isSafeInteger(totalLines) &&
      totalLines === activeRecovery.physicalLineCount
    ) {
      resumeAfterLine = totalLines;
      safeSkipAfterLine = undefined;
      historyReadComplete = true;
    }
  }

  return {
    resumeAfterLine,
    safeSkipAfterLine,
    recommendedReadLimit,
    historyReadComplete,
    unconsumedPage,
  };
}

export function getMessageToolCallsForRecovery(message: any): any[] {
  const parsed = Array.isArray(message?.tool_calls) ? message.tool_calls : [];
  const raw = Array.isArray(message?.additional_kwargs?.tool_calls)
    ? message.additional_kwargs.tool_calls
    : [];
  return parsed.length > 0 ? parsed : raw;
}

export function parseRecoveryToolCallArgs(
  value: unknown,
): Record<string, unknown> | null {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function hasDurableRecoveryAiState(message: BaseMessage): boolean {
  if (getBaseMessageType(message) !== "ai") return false;
  if (recoveryContentToText(message.content).trim()) return true;
  return Boolean(
    String((message as any)?.additional_kwargs?.reasoning_content || "").trim(),
  );
}

export function findOpaqueWrappedLineSafeSkip(
  content: string,
  physicalLineCount: number,
): number | undefined {
  let safeSkipAfterLine: number | undefined;
  for (const line of content.split("\n")) {
    const match = line.match(
      /^\s*(\d+)\| \[\[GYSHELL-WRAPPED-LINE-V1 logical=\d+ part=(\d+)\/(\d+)\]\] (.*)$/,
    );
    if (!match) continue;
    const physicalLine = Number(match[1]);
    const part = Number(match[2]);
    const totalParts = Number(match[3]);
    const payload = match[4];
    const encodedRun = payload.match(/[A-Za-z0-9+/=]{256,}/)?.[0] || "";
    const looksLikeOpaqueEncoding =
      /data:[^\s;,]+;base64,|\bbase64\b/i.test(payload) ||
      (encodedRun.length >= 256 &&
        /[0-9+/]/.test(encodedRun) &&
        new Set(encodedRun).size >= 12);
    if (
      !looksLikeOpaqueEncoding ||
      !Number.isSafeInteger(physicalLine) ||
      !Number.isSafeInteger(part) ||
      !Number.isSafeInteger(totalParts) ||
      part < 1 ||
      totalParts <= part
    ) {
      continue;
    }
    const candidate = physicalLine + (totalParts - part);
    if (candidate > 0 && candidate <= physicalLineCount) {
      safeSkipAfterLine = Math.max(safeSkipAfterLine || 0, candidate);
    }
  }
  return safeSkipAfterLine;
}
