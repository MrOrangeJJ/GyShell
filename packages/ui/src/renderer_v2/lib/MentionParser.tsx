import React from "react";
import {
  chatCiteDisplayText,
  getMentionTokenKind,
  mentionTokenToText,
  parseChatCiteMentionToken,
  splitMentionTokens,
  truncateMentionDisplayText,
} from "@gyshell/shared";
import { chatCiteTooltip } from "./chatCite";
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
    const kind = getMentionTokenKind(part);
    // a cite is decoded once more for its text (label and tooltip)
    const cite = kind === "cite" ? parseChatCiteMentionToken(part) : undefined;
    const mentionText = cite
      ? chatCiteDisplayText(cite.text)
      : kind === null
        ? null
        : mentionTokenToText(part);
    if (kind === null || mentionText === null) {
      return part;
    }

    // files and images share the file badge; a cite's tooltip is its cited text
    const cls = kind === "image" ? "file" : kind;
    return (
      <span
        key={`mention-${i}`}
        className={`mention-badge ${cls}`}
        title={cite ? chatCiteTooltip(cite.text) : mentionText}
      >
        {truncateMentionDisplayText(mentionText)}
      </span>
    );
  });
};
