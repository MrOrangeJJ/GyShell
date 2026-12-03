import {
  chatCiteOrigin,
  isChatCiteSource,
  normalizeChatCiteText,
  type ChatCite,
  type ChatCiteSource,
} from "@gyshell/shared";

/**
 * Selecting chat transcript text to cite. The transcript element (ChatMessageList) carries CHAT_TRANSCRIPT_ATTRIBUTE
 * and each of its rows (MessageRow) CHAT_CITE_SOURCE_ATTRIBUTE: where its text comes from. A cite is the selected
 * text as displayed, from inside one transcript; its source is its rows' source, or `mixed` when the selection spans
 * rows of several sources.
 */

export const CHAT_TRANSCRIPT_ATTRIBUTE = "data-chat-transcript";
export const CHAT_CITE_SOURCE_ATTRIBUTE = "data-cite-source";

/** Longest cite text shown in a badge tooltip (the badge itself shows a short label). */
const CHAT_CITE_TOOLTIP_CHAR_LIMIT = 1_000;

type CitableMessage = {
  role: "user" | "assistant" | "system";
  type: string;
};

/** Source of the text of a transcript row showing `message`; null for rows without citable text. */
export const chatCiteSourceOfMessage = (
  message: CitableMessage,
): ChatCiteSource | null => {
  if (message.role === "user") return "user";
  if (message.role !== "assistant") return null;
  if (message.type === "text") return "assistant";
  if (message.type === "reasoning") return "reasoning";
  if (message.type === "compaction_boundary" || message.type === "tokens_count") {
    return null;
  }
  // commands and their output, tool calls, file edits, approvals, alerts and compaction notes
  return "activity";
};

/** Source of a selection over rows of the given sources: theirs when they agree, `mixed` otherwise. */
export const resolveChatCiteSource = (
  sources: Iterable<ChatCiteSource>,
): ChatCiteSource | null => {
  const distinct = new Set(sources);
  if (distinct.size === 0) return null;
  if (distinct.size > 1) return "mixed";
  return distinct.values().next().value ?? null;
};

const elementOf = (node: Node | null): Element | null =>
  !node ? null : node instanceof Element ? node : node.parentElement;

/**
 * Whether the range selects text of the row: a range that only touches it (a triple-click ends at the start of the
 * next row) does not make that row a source.
 */
const selectsTextOf = (range: Range, row: Element): boolean => {
  if (!range.intersectsNode(row)) return false;
  const part = document.createRange();
  part.selectNodeContents(row);
  if (range.compareBoundaryPoints(Range.START_TO_START, part) > 0) {
    part.setStart(range.startContainer, range.startOffset);
  }
  if (range.compareBoundaryPoints(Range.END_TO_END, part) < 0) {
    part.setEnd(range.endContainer, range.endOffset);
  }
  return !part.collapsed && part.toString().trim().length > 0;
};

/**
 * The range cut to the element, when what it covers outside the element is no text: a multi-click on a reply's last
 * paragraph selects up to the next selectable place after the transcript (the composer), with nothing in between.
 * Null when the range selects text outside the element, or misses it.
 */
const clampRangeTo = (range: Range, element: Element): Range | null => {
  if (!range.intersectsNode(element)) return null;
  const inner = document.createRange();
  inner.selectNodeContents(element);
  const clamped = range.cloneRange();
  if (range.compareBoundaryPoints(Range.START_TO_START, inner) < 0) {
    const outside = document.createRange();
    outside.setStart(range.startContainer, range.startOffset);
    outside.setEnd(inner.startContainer, inner.startOffset);
    if (outside.toString().trim()) return null;
    clamped.setStart(inner.startContainer, inner.startOffset);
  }
  if (range.compareBoundaryPoints(Range.END_TO_END, inner) > 0) {
    const outside = document.createRange();
    outside.setStart(inner.endContainer, inner.endOffset);
    outside.setEnd(range.endContainer, range.endOffset);
    if (outside.toString().trim()) return null;
    clamped.setEnd(inner.endContainer, inner.endOffset);
  }
  return clamped;
};

/** The chat transcript an element is part of, if any. */
export const chatTranscriptOf = (element: Element | null): Element | null =>
  element?.closest(`[${CHAT_TRANSCRIPT_ATTRIBUTE}]`) ?? null;

/**
 * The cite of the current selection in `transcript` (the one whose menu is open: a cite comes from the chat it is
 * put into), or null when it cannot be cited: nothing (or only whitespace) is selected, the selection takes in text
 * outside that transcript, or it touches no citable row.
 */
export const readChatCiteSelection = (
  transcript: Element | null,
  selection: Selection | null = window.getSelection(),
): ChatCite | null => {
  if (!transcript || !selection || selection.rangeCount !== 1 || selection.isCollapsed) {
    return null;
  }
  // a selection running past the transcript over no text (a multi-click on the last paragraph) is cut to it
  const selected = selection.getRangeAt(0);
  const range = transcript.contains(selected.commonAncestorContainer)
    ? selected
    : clampRangeTo(selected, transcript);
  if (!range) return null;

  const sources: ChatCiteSource[] = [];
  // a selection inside one row: that row (its ancestor); otherwise every row it touches
  const enclosingRow = elementOf(range.commonAncestorContainer)?.closest(
    `[${CHAT_CITE_SOURCE_ATTRIBUTE}]`,
  );
  const rows =
    enclosingRow && transcript.contains(enclosingRow)
      ? [enclosingRow]
      : Array.from(
          transcript.querySelectorAll(`[${CHAT_CITE_SOURCE_ATTRIBUTE}]`),
        ).filter((row) => selectsTextOf(range, row));
  for (const row of rows) {
    const source = row.getAttribute(CHAT_CITE_SOURCE_ATTRIBUTE);
    if (isChatCiteSource(source)) sources.push(source);
  }
  const source = resolveChatCiteSource(sources);
  if (!source) return null;

  // the selection as displayed (line breaks between blocks), not the range's raw text nodes
  const text = normalizeChatCiteText(selection.toString());
  return text ? { source, text } : null;
};

/**
 * Tooltip of a cite badge: where a terminal cite comes from (`Local · $ npm test · exit 1`), then the cited text,
 * shortened when very long.
 */
export const chatCiteTooltip = (cite: ChatCite): string => {
  const chars = Array.from(cite.text);
  const text =
    chars.length > CHAT_CITE_TOOLTIP_CHAR_LIMIT
      ? `${chars.slice(0, CHAT_CITE_TOOLTIP_CHAR_LIMIT).join("")}…`
      : cite.text;
  const origin = chatCiteOrigin(cite);
  return origin ? (text ? `${origin}\n\n${text}` : origin) : text;
};

/** Modifier class of a cite badge: terminal and command cites wear the terminal's color (and a command, mono). */
export const chatCiteBadgeClassName = (cite: ChatCite): string =>
  cite.source === "command"
    ? "is-terminal-cite is-command-cite"
    : cite.source === "terminal"
      ? "is-terminal-cite"
      : "";
