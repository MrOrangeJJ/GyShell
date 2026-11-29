import React from "react";
import { splitMentionTokens, mentionTokenToText, truncateMentionDisplayText } from "@gyshell/shared";
export { renderMentionText } from "@gyshell/shared";

/**
 * Unified logic for parsing and rendering Mention tags.
 * Converts text in the format [MENTION_XXX:#...#] into an array of React nodes.
 */
export const renderMentionContent = (
  content: string,
): (string | React.ReactElement)[] => {
  if (!content) return [];

  const parts = splitMentionTokens(content);

  return parts.map((part, i) => {
    const mentionText = mentionTokenToText(part);
    if (!mentionText) {
      return part;
    }

    if (mentionText.startsWith("@")) {
      const cls = part.startsWith("[MENTION_TAB:")
        ? "terminal"
        : part.startsWith("[MENTION_SKILL:")
          ? "skill"
          : part.startsWith("[MENTION_PASS_CHAT:") ||
              part.startsWith("[MENTION_PASS_CHAT_V2:")
            ? "pass-chat"
            : "terminal";
      return (
        <span
          key={`mention-${i}`}
          className={`mention-badge ${cls}`}
          title={mentionText}
        >
          {truncateMentionDisplayText(mentionText)}
        </span>
      );
    }

    if (
      part.startsWith("[MENTION_FILE:") ||
      part.startsWith("[MENTION_IMAGE:")
    ) {
      return (
        <span
          key={`mention-${i}`}
          className="mention-badge file"
          title={mentionText}
        >
          {truncateMentionDisplayText(mentionText)}
        </span>
      );
    }

    return part;
  });
};
