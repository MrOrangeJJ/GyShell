import { chatCiteDisplayText, parseChatCiteMentionToken } from "./chatCites";
import { getFileMentionDisplayName } from "./fileMentionPath";
import { parsePassChatMentionToken } from "./passChatMentions";

export const MENTION_DISPLAY_CHAR_LIMIT = 18;

export const truncateMentionDisplayText = (value: string): string => {
  const text = String(value || "");
  const chars = Array.from(text);
  if (chars.length <= MENTION_DISPLAY_CHAR_LIMIT) {
    return text;
  }
  return `${chars.slice(0, MENTION_DISPLAY_CHAR_LIMIT).join("")}...`;
};

const MENTION_TOKEN_REGEX =
  /(\[MENTION_(?:(?:SKILL|TAB|FILE|IMAGE|PASS_CHAT):#.+?#(?:#.+?#)?|PASS_CHAT_V2:#[^#\r\n]+#|CITE:#[^#\r\n]+#)\])/g;

const getFileDisplayName = (path: string): string => {
  return getFileMentionDisplayName(path) || path;
};

export type MentionTokenKind =
  | "skill"
  | "terminal"
  | "file"
  | "image"
  | "pass-chat"
  | "cite";

/** Kind of a complete, valid mention token; null for anything else. */
export const getMentionTokenKind = (token: string): MentionTokenKind | null => {
  if (/^\[MENTION_SKILL:#(.+?)#\]$/.test(token)) return "skill";
  if (/^\[MENTION_TAB:#(.+?)##(.+?)#\]$/.test(token)) return "terminal";
  if (/^\[MENTION_FILE:#(.+?)#\]$/.test(token)) return "file";
  if (/^\[MENTION_IMAGE:#(.+?)(?:##(.+?))?#\]$/.test(token)) return "image";
  if (parsePassChatMentionToken(token)) return "pass-chat";
  if (parseChatCiteMentionToken(token)) return "cite";
  return null;
};

export const mentionTokenToText = (token: string): string | null => {
  const skillMatch = token.match(/^\[MENTION_SKILL:#(.+?)#\]$/);
  if (skillMatch) {
    return `@${skillMatch[1]}`;
  }

  const terminalMatch = token.match(/^\[MENTION_TAB:#(.+?)##(.+?)#\]$/);
  if (terminalMatch) {
    return `@${terminalMatch[1]}`;
  }

  const fileMatch = token.match(/^\[MENTION_FILE:#(.+?)#\]$/);
  if (fileMatch) {
    return getFileDisplayName(fileMatch[1]);
  }

  const imageMatch = token.match(/^\[MENTION_IMAGE:#(.+?)(?:##(.+?))?#\]$/);
  if (imageMatch) {
    const explicitName = String(imageMatch[2] || "").trim();
    return explicitName || getFileDisplayName(imageMatch[1]);
  }

  const passChat = parsePassChatMentionToken(token);
  if (passChat) {
    return `@Pass Chat: ${passChat.title || "Chat"}`;
  }

  const cite = parseChatCiteMentionToken(token);
  if (cite) {
    return chatCiteDisplayText(cite.text);
  }

  return null;
};

/**
 * Split only validated mention tokens. A regex match that looks like a token
 * but fails the shared parser stays inside the surrounding literal text, so a
 * malformed canonical pass-chat token cannot be cosmetically reclassified.
 */
export const splitMentionTokens = (content: string): string[] => {
  const parts: string[] = [];
  let cursor = 0;

  for (const match of content.matchAll(MENTION_TOKEN_REGEX)) {
    const index = match.index;
    const token = match[1] ?? match[0];
    if (index === undefined || mentionTokenToText(token) === null) continue;

    parts.push(content.slice(cursor, index));
    parts.push(token);
    cursor = index + match[0].length;
  }

  parts.push(content.slice(cursor));
  return parts;
};

/**
 * Convert mention labels to plain display text.
 * This is intended for places like session titles where we only need text,
 * not badge-like styled labels.
 */
export const renderMentionText = (content: string): string => {
  if (!content) return "";

  let text = splitMentionTokens(content)
    .map((part) => mentionTokenToText(part) ?? part)
    .join("");

  // Session titles can be truncated (e.g. first 20 chars), leaving incomplete tags.
  // Fallback to the same visible text rule for dangling mention patterns.
  text = text
    .replace(
      /\[MENTION_TAB:#([^#\]\r\n]+)(?:##[^#\]\r\n]*)?(?:#\])?/g,
      (_m, name: string) => `@${name}`,
    )
    .replace(
      /\[MENTION_SKILL:#([^#\]\r\n]+)(?:#\])?/g,
      (_m, name: string) => `@${name}`,
    )
    .replace(
      /\[MENTION_FILE:#([^#\]\r\n]+)(?:##[^#\]\r\n]*)?(?:#\])?/g,
      (_m, path: string) => getFileDisplayName(path),
    )
    .replace(
      /\[MENTION_IMAGE:#([^#\]\r\n]+)(?:##([^#\]\r\n]+))?(?:#\])?/g,
      (_m, path: string, name: string) =>
        String(name || "").trim() || getFileDisplayName(path),
    )
    // a cut cite token cannot be decoded: it reads as an empty quotation
    .replace(/\[MENTION_CITE:#[^#\]\r\n]*#?$/, "“…”");

  return text;
};

/** Literal message text interleaved with the (possibly truncated) labels actually drawn on badges. */
export const getVisibleMentionText = (content: string): string =>
  splitMentionTokens(content).map((part) => {
    const label = mentionTokenToText(part);
    return label === null ? part : truncateMentionDisplayText(label);
  }).join("");
