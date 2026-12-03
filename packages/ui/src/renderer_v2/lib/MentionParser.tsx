import React from "react";
import {
  chatCiteLabel,
  getMentionTokenKind,
  mentionTokenToText,
  parseChatCiteMentionToken,
  splitMentionTokens,
  truncateMentionDisplayText,
} from "@gyshell/shared";
import { chatCiteBadgeClassName, chatCiteTooltip } from "./chatCite";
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
    // a cite is decoded once more for its label, tooltip and kind
    const cite = kind === "cite" ? parseChatCiteMentionToken(part) : undefined;
    const mentionText = cite
      ? chatCiteLabel(cite)
      : kind === null
        ? null
        : mentionTokenToText(part);
    if (kind === null || mentionText === null) {
      return part;
    }

    // files and images share the file badge; a cite's tooltip is where it comes from and its text
    const cls = kind === "image" ? "file" : kind;
    const citeClass = cite ? chatCiteBadgeClassName(cite) : "";
    return (
      <span
        key={`mention-${i}`}
        className={`mention-badge ${cls}${citeClass ? ` ${citeClass}` : ""}`}
        title={cite ? chatCiteTooltip(cite) : mentionText}
      >
        {truncateMentionDisplayText(mentionText)}
      </span>
    );
  });
};
