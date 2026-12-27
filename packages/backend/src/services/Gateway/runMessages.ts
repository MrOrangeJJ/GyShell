import type { ChatMessage } from "../../types/ui-chat";

/** What the session's last request led to so far: everything after the last message of the user. */
export const messagesOfLastRun = (
  messages: readonly ChatMessage[],
): ChatMessage[] => {
  let start = messages.length;
  while (start > 0 && messages[start - 1].role !== "user") start -= 1;
  return messages.slice(start);
};
