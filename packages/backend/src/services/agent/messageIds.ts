import type { BaseMessage } from "@langchain/core/messages";

export function getBaseMessageBackendId(
  message: BaseMessage | undefined,
): string | undefined {
  const value = (message as any)?.additional_kwargs?._gyshellMessageId;
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function getNearestPreviousBaseMessageBackendId(
  messages: BaseMessage[],
  beforeIndex: number,
): string | undefined {
  for (let index = beforeIndex - 1; index >= 0; index -= 1) {
    const messageId = getBaseMessageBackendId(messages[index]);
    if (messageId) return messageId;
  }
  return undefined;
}

export function getStoredMessageId(message: any): string | undefined {
  const messageId = message?.data?.additional_kwargs?._gyshellMessageId;
  return typeof messageId === "string" && messageId.length > 0
    ? messageId
    : undefined;
}
