import React, {
  useRef,
  useState,
  useCallback,
  useImperativeHandle,
  forwardRef,
} from "react";
import { createPortal } from "react-dom";
import { autorun } from "mobx";
import { observer } from "mobx-react-lite";
import { X } from "lucide-react";
import {
  chatCiteLabel,
  encodeChatCiteMentionToken,
  encodePassChatMentionToken,
  parseChatCiteMentionToken,
  parsePassChatMentionToken,
  readOpaqueNonBlankWellFormedString,
  splitMentionTokens,
  type ChatCite,
} from "@gyshell/shared";
import { AppStore } from "../../stores/AppStore";
import type { ChatDraft, ChatDraftBody } from "../../stores/ChatDraft";
import { chatCiteBadgeClassName, chatCiteTooltip } from "../../lib/chatCite";
import {
  isRecognizedImageFile,
  resolveRichInputClipboardPaste,
} from "../../lib/userInput";
import {
  admitFileSystemPanelDragPayload,
  encodeTerminalScopedFilePath,
  getFileMentionDisplayName,
  getNativeFilePathResolver,
  type FileSystemPanelDragPayload,
  resolveNativeFilePath,
} from "../../lib/filesystemDragDrop";
import {
  createImeCompositionTracker,
  disposeImeCompositionTracker,
  markImeCompositionEnd,
  markImeCompositionStart,
  shouldLetImeHandleKeyDown,
  shouldSuppressPostCompositionEnter,
} from "../../lib/imeComposition";
import {
  resolveActiveMenuItemScrollTop,
  resolveFloatingMenuPlacement,
} from "../../lib/menuPlacement";
import {
  MENTION_SUGGESTION_GAP,
  MENTION_SUGGESTION_MARGIN,
  resolveMentionSuggestionMenuDimensions,
  truncatePassChatSuggestionTitle,
  type MentionSuggestionMode,
} from "../../lib/mentionSuggestionPresentation";
import { truncateMentionDisplayText } from "../../lib/mentionDisplay";
import { CARET_MARKER, readEditorText } from "./richInputText";
import "./richInput.scss";

export interface RichInputHandle {
  /** Gives the composer the keyboard, with the caret where it last was (at the end when it never was there). */
  focus: () => void;
  /**
   * Inserts a cite badge where the caret last was in the composer (at the end when it never was there), focuses the
   * composer and puts the caret after the badge. False when the composer is disabled or the cite cannot be encoded.
   */
  insertCite: (cite: ChatCite) => boolean;
  /** The editable element (the panel's context menu edits its text). */
  getEditorElement: () => HTMLElement | null;
  /** Attaches pasted images, like a keyboard paste of images (the panel's context menu pastes with it). */
  attachImages: (files: File[]) => void;
}

interface RichInputProps {
  store: AppStore;
  /** The message written here: every change goes into it, and what else changes it is shown. */
  draft: ChatDraft;
  placeholder?: string;
  /** Enter was pressed on a message (`draft` is not empty). */
  onSend: () => void;
  disabled?: boolean;
}

type RichMentionItem =
  | {
      type: "skill" | "terminal" | "file" | "pass-chat-spec" | "pass-chat";
      name: string;
      id?: string;
      preview?: string;
    }
  | { type: "cite"; cite: ChatCite; token: string };

type SuggestionItem = Exclude<RichMentionItem, { type: "cite" }>;

type StoredChatHistorySummary = {
  id: string;
  title: string;
  updatedAt: number;
  messagesCount: number;
  lastMessagePreview?: string;
};

type MentionSuggestionAnchorRect = {
  left: number;
  top: number;
  width: number;
  height: number;
};

const toMentionSuggestionAnchorRect = (
  rect: Pick<DOMRect, "left" | "top" | "width" | "height">,
): MentionSuggestionAnchorRect => ({
  left: rect.left,
  top: rect.top,
  width: Math.max(1, rect.width),
  height: Math.max(1, rect.height),
});

const escapeHtml = (value: string): string =>
  String(value || "").replace(/[&<>"']/g, (char) => {
    switch (char) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      case "'":
        return "&#39;";
      default:
        return char;
    }
  });

const setMentionDisplayText = (span: HTMLElement, rawText: string): void => {
  span.textContent = truncateMentionDisplayText(rawText);
  span.title = rawText;
};

const getMentionTagClassName = (type: RichMentionItem["type"]): string => {
  if (type === "pass-chat-spec") return "mention-tag";
  return `mention-tag mention-${type}`;
};

const appendRestoredMentionToken = (
  editor: HTMLElement,
  token: string,
): boolean => {
  const skillMatch = token.match(/^\[MENTION_SKILL:#(.+?)#\]$/);
  if (skillMatch) {
    const span = document.createElement("span");
    span.className = getMentionTagClassName("skill");
    span.contentEditable = "false";
    span.dataset.type = "skill";
    span.dataset.name = skillMatch[1];
    setMentionDisplayText(span, `@${skillMatch[1]}`);
    editor.appendChild(span);
    return true;
  }

  const terminalMatch = token.match(
    /^\[MENTION_TAB:#(.+?)##(.+?)#\]$/,
  );
  if (terminalMatch) {
    const span = document.createElement("span");
    span.className = getMentionTagClassName("terminal");
    span.contentEditable = "false";
    span.dataset.type = "terminal";
    span.dataset.name = terminalMatch[1];
    span.dataset.id = terminalMatch[2];
    setMentionDisplayText(span, `@${terminalMatch[1]}`);
    editor.appendChild(span);
    return true;
  }

  const fileMatch = token.match(/^\[MENTION_FILE:#(.+?)#\]$/);
  if (fileMatch) {
    const span = document.createElement("span");
    span.className = getMentionTagClassName("file");
    span.contentEditable = "false";
    span.dataset.type = "file";
    span.dataset.name = fileMatch[1];
    setMentionDisplayText(
      span,
      getFileMentionDisplayName(fileMatch[1]) || fileMatch[1],
    );
    editor.appendChild(span);
    return true;
  }

  const imageMatch = token.match(
    /^\[MENTION_IMAGE:#(.+?)(?:##(.+?))?#\]$/,
  );
  if (imageMatch) {
    const span = document.createElement("span");
    span.className = getMentionTagClassName("file");
    span.contentEditable = "false";
    span.dataset.type = "file";
    span.dataset.name = imageMatch[1];
    setMentionDisplayText(
      span,
      imageMatch[2] ||
        getFileMentionDisplayName(imageMatch[1]) ||
        imageMatch[1],
    );
    editor.appendChild(span);
    return true;
  }

  const passChat = parsePassChatMentionToken(token);
  if (passChat) {
    const span = document.createElement("span");
    span.className = getMentionTagClassName("pass-chat");
    span.contentEditable = "false";
    span.dataset.type = "pass-chat";
    span.dataset.id = passChat.sessionId;
    span.dataset.name = passChat.title || "Chat";
    setMentionDisplayText(span, `@Pass Chat: ${span.dataset.name}`);
    editor.appendChild(span);
    return true;
  }

  const cite = parseChatCiteMentionToken(token);
  if (!cite) return false;
  const span = document.createElement("span");
  span.className = `${getMentionTagClassName("cite")} ${chatCiteBadgeClassName(cite)}`;
  span.contentEditable = "false";
  span.dataset.type = "cite";
  span.dataset.citeToken = token;
  span.textContent = truncateMentionDisplayText(chatCiteLabel(cite));
  span.title = chatCiteTooltip(cite);
  editor.appendChild(span);
  return true;
};

/** The token a mention of the composer is sent as, or undefined for any other element. */
const readMentionToken = (element: HTMLElement): string | undefined => {
  if (!element.classList.contains("mention-tag")) return undefined;
  const { type, name, id } = element.dataset;
  switch (type) {
    case "skill":
      return `[MENTION_SKILL:#${name}#]`;
    case "terminal":
      return `[MENTION_TAB:#${name}##${id}#]`;
    case "file":
      return `[MENTION_FILE:#${name}#]`;
    case "pass-chat":
      return id
        ? encodePassChatMentionToken(id, name || "Chat") ||
            `@Pass Chat: ${name || "Chat"}`
        : "";
    case "cite":
      return readCiteTagToken(element) ?? "";
    default:
      return "";
  }
};

/** The cite token a cite badge of the composer stands for (the whole cite), or undefined for any other element. */
const readCiteTagToken = (element: HTMLElement): string | undefined => {
  if (element.dataset.type !== "cite") return undefined;
  const token = element.dataset.citeToken;
  return token && parseChatCiteMentionToken(token) ? token : undefined;
};

const isCiteTag = (element: unknown): element is HTMLElement =>
  element instanceof HTMLElement &&
  element.classList.contains("mention-tag") &&
  element.dataset.type === "cite";

/**
 * Puts other content into the editor. The browser's undo history is of the content it recorded, and repeats its steps
 * in whatever is there by then; it ends when the editor leaves the page, so the editor does for that moment.
 */
const replaceContent = (editor: HTMLElement, fill: () => void): void => {
  const { parentNode, nextSibling } = editor;
  const hasFocus = document.activeElement === editor;
  editor.remove();
  fill();
  parentNode?.insertBefore(editor, nextSibling);
  if (hasFocus) editor.focus({ preventScroll: true });
};

const restoreRichInputText = (editor: HTMLElement, value: string): void => {
  const parts = splitMentionTokens(value);
  editor.innerHTML = "";
  for (const part of parts) {
    if (appendRestoredMentionToken(editor, part)) continue;
    if (!part) continue;
    editor.appendChild(
      document.createTextNode(
        part.replace(/\u00A0/g, " ").replace(/\uFEFF/g, ""),
      ),
    );
  }
};

/** Where a caret is in the editor: child indexes down to its node, then the offset in it. */
const pathOfCaret = (editor: HTMLElement, caret: Range): number[] => {
  const path = [caret.startOffset];
  for (
    let node: Node = caret.startContainer;
    node !== editor && node.parentNode;
    node = node.parentNode
  ) {
    path.unshift(Array.prototype.indexOf.call(node.parentNode.childNodes, node));
  }
  return path;
};

const rangeAtPath = (
  editor: HTMLElement,
  path: readonly number[],
): Range | null => {
  let node: Node | undefined = editor;
  for (const index of path.slice(0, -1)) node = node?.childNodes[index];
  const offset = path[path.length - 1];
  if (!node || offset === undefined) return null;
  const length =
    node.nodeType === Node.TEXT_NODE
      ? (node.textContent ?? "").length
      : node.childNodes.length;
  const range = document.createRange();
  range.setStart(node, Math.min(offset, length));
  range.collapse(true);
  return range;
};

export const RichInput = observer(
  forwardRef<RichInputHandle, RichInputProps>(
    ({ store, draft, placeholder, onSend, disabled }, ref) => {
      const editorRef = useRef<HTMLDivElement>(null);
      const suggestionMenuRef = useRef<HTMLDivElement>(null);
      const suggestionItemRefs = useRef<Array<HTMLDivElement | null>>([]);
      const [showSuggestions, setShowSuggestions] = useState(false);
      const [suggestions, setSuggestions] = useState<SuggestionItem[]>([]);
      const [suggestionMode, setSuggestionMode] =
        useState<MentionSuggestionMode>("mention");
      const [passChatLoading, setPassChatLoading] = useState(false);
      const [passChatError, setPassChatError] = useState("");
      const [selectedIndex, setSelectedIndex] = useState(0);
      const [suggestionAnchorRect, setSuggestionAnchorRect] =
        useState<MentionSuggestionAnchorRect | null>(null);
      const [suggestionStyle, setSuggestionStyle] = useState<
        React.CSSProperties | undefined
      >(undefined);
      // the draft in the editor (a drop that takes a while can end when it is another chat's), and its content there:
      // any other content of the draft is shown
      const shownDraftRef = useRef<ChatDraft>(draft);
      const shownBodyRef = useRef<ChatDraftBody | null>(null);
      const pendingMentionDeleteRef = useRef<HTMLElement | null>(null);
      const imeCompositionRef = useRef(createImeCompositionTracker());
      const passChatLoadRequestRef = useRef(0);
      // where the caret last was in the editor: a cite chosen elsewhere (the transcript) is inserted there
      const lastCaretRangeRef = useRef<Range | null>(null);
      const cursorMarker = CARET_MARKER;

      /** Writes the editor's content into its draft. */
      const writeDraft = () => {
        const editor = editorRef.current;
        if (!editor) return;
        const body: ChatDraftBody = {
          text: serialize(),
          html: editor.innerHTML,
        };
        shownBodyRef.current = body;
        shownDraftRef.current.write(body);
      };

      const getMentionInfo = () => {
        const selection = window.getSelection();
        if (!selection || selection.rangeCount === 0) return null;
        const range = selection.getRangeAt(0);

        if (!range.collapsed) return null;

        const textNode = range.startContainer;

        // Case 1: Cursor is in an element node (like the editor div)
        if (textNode.nodeType !== Node.TEXT_NODE) {
          const siblingBefore = textNode.childNodes[range.startOffset - 1];
          if (
            siblingBefore instanceof HTMLElement &&
            siblingBefore.classList.contains("mention-tag")
          ) {
            return {
              query: siblingBefore.dataset.name || "",
              index: 0,
              isReSelect: true,
              targetTag: siblingBefore,
            };
          }
          return null;
        }

        // Case 2: Cursor is in a text node
        const textBefore =
          textNode.textContent?.slice(0, range.startOffset) || "";

        // Check if we are at the beginning of a text node that follows a tag
        const siblingBefore = textNode.previousSibling;
        if (
          range.startOffset === 0 &&
          siblingBefore instanceof HTMLElement &&
          siblingBefore.classList.contains("mention-tag")
        ) {
          return {
            query: siblingBefore.dataset.name || "",
            index: 0,
            isReSelect: true,
            targetTag: siblingBefore,
          };
        }

        // If cursor is after one or more marker chars right after a mention tag, still treat as re-select.
        if (
          siblingBefore instanceof HTMLElement &&
          siblingBefore.classList.contains("mention-tag") &&
          textBefore.length > 0 &&
          new RegExp(`^${cursorMarker}+$`).test(textBefore)
        ) {
          return {
            query: siblingBefore.dataset.name || "",
            index: 0,
            isReSelect: true,
            targetTag: siblingBefore,
          };
        }

        const lastAtIdx = textBefore.lastIndexOf("@");
        if (lastAtIdx === -1) return null;

        return { query: textBefore.slice(lastAtIdx + 1), index: lastAtIdx };
      };

      const resolveSuggestionAnchorRect = useCallback(
        (
          info: ReturnType<typeof getMentionInfo>,
        ): MentionSuggestionAnchorRect | null => {
          const targetTag = (info as { targetTag?: unknown } | null)?.targetTag;
          if (targetTag instanceof HTMLElement) {
            return toMentionSuggestionAnchorRect(
              targetTag.getBoundingClientRect(),
            );
          }

          const selection = window.getSelection();
          if (selection && selection.rangeCount > 0) {
            const range = selection.getRangeAt(0).cloneRange();
            const rects = range.getClientRects();
            const rect =
              rects.length > 0 ? rects[0] : range.getBoundingClientRect();
            if (rect.width > 0 || rect.height > 0) {
              return toMentionSuggestionAnchorRect(rect);
            }
          }

          const editorRect = editorRef.current?.getBoundingClientRect();
          if (!editorRect) return null;
          return {
            left: editorRect.left + 8,
            top: editorRect.top,
            width: 1,
            height: Math.max(1, editorRect.height),
          };
        },
        [],
      );

      const recomputeSuggestionPlacement = useCallback(() => {
        const menu = suggestionMenuRef.current;
        const anchorRect = suggestionAnchorRect;
        if (!menu || !anchorRect) return;

        const dimensions = resolveMentionSuggestionMenuDimensions(
          suggestionMode,
          window.innerWidth,
          MENTION_SUGGESTION_MARGIN,
        );
        const measured = menu.getBoundingClientRect();
        const placement = resolveFloatingMenuPlacement({
          anchorRect,
          menuWidth: dimensions.width,
          menuHeight: Math.ceil(
            measured.height || dimensions.preferredMaxHeight,
          ),
          viewportWidth: window.innerWidth,
          viewportHeight: window.innerHeight,
          margin: MENTION_SUGGESTION_MARGIN,
          gap: MENTION_SUGGESTION_GAP,
          preferredMaxHeight: dimensions.preferredMaxHeight,
        });
        const nextWidth = Math.min(dimensions.width, placement.maxWidth);

        setSuggestionStyle((current) => {
          if (suggestionMode === "pass-chat" && current) {
            return current;
          }
          if (
            current?.top === placement.top &&
            current?.left === placement.left &&
            current?.maxHeight === placement.maxHeight &&
            current?.maxWidth === nextWidth &&
            current?.width === nextWidth
          ) {
            return current;
          }
          return {
            position: "fixed",
            top: placement.top,
            left: placement.left,
            width: nextWidth,
            maxHeight: placement.maxHeight,
            maxWidth: nextWidth,
            zIndex: 10000,
          };
        });
      }, [suggestionAnchorRect, suggestionMode]);

      const updateSuggestions = useCallback(() => {
        const info = getMentionInfo();
        // a cite is not chosen from suggestions, so the caret after one offers no replacement
        if (!info || (info.isReSelect && isCiteTag(info.targetTag))) {
          setShowSuggestions(false);
          setSuggestionMode("mention");
          return;
        }

        const query = info.query.toLowerCase();

        // Only show enabled skills
        const enabledSkills = store.skills.filter(
          (s) => store.settings?.tools?.skills?.[s.name] !== false,
        );
        const skills = enabledSkills.map((s) => ({
          type: "skill" as const,
          name: s.name,
        }));
        const tabs = store.terminalTabs.map((t) => ({
          type: "terminal" as const,
          name: t.title,
          id: t.id,
        }));
        const passChatSpec: SuggestionItem = {
          type: "pass-chat-spec",
          name: "Pass Chat",
          preview: "Reference a chat history",
        };
        const shouldShowPassChatSpec =
          query.length === 0 ||
          "[spec] pass chat".includes(query) ||
          "pass chat".includes(query) ||
          "past chat".includes(query) ||
          "chat history".includes(query);

        const filtered = [
          ...(shouldShowPassChatSpec ? [passChatSpec] : []),
          ...skills,
          ...tabs,
        ]
          .filter(
            (item) =>
              item.type === "pass-chat-spec" ||
              item.name.toLowerCase().includes(query),
          )
          .sort((a, b) => {
            if (a.type === "pass-chat-spec" && b.type !== "pass-chat-spec")
              return -1;
            if (b.type === "pass-chat-spec" && a.type !== "pass-chat-spec")
              return 1;
            const aLower = a.name.toLowerCase();
            const bLower = b.name.toLowerCase();
            if (aLower === query && bLower !== query) return -1;
            if (bLower === query && aLower !== query) return 1;
            const aStarts = aLower.startsWith(query);
            const bStarts = bLower.startsWith(query);
            if (aStarts && !bStarts) return -1;
            if (bStarts && !aStarts) return 1;
            if (a.name.length !== b.name.length)
              return a.name.length - b.name.length;
            return a.name.localeCompare(b.name);
          })
          .slice(0, 10);

        if (filtered.length > 0) {
          const anchorRect = resolveSuggestionAnchorRect(info);
          if (!anchorRect) {
            setShowSuggestions(false);
            return;
          }
          setSuggestions(filtered);
          setSuggestionMode("mention");
          setPassChatLoading(false);
          setPassChatError("");
          setSelectedIndex(0);
          setSuggestionAnchorRect(anchorRect);
          setSuggestionStyle(undefined);
          setShowSuggestions(true);
        } else {
          setShowSuggestions(false);
        }
      }, [
        resolveSuggestionAnchorRect,
        store.settings?.tools?.skills,
        store.skills,
        store.terminalTabs,
      ]);

      const formatPassChatMeta = (
        session: StoredChatHistorySummary,
      ): string => {
        const date = new Date(session.updatedAt || 0);
        const dateText = Number.isFinite(date.getTime())
          ? date.toLocaleString()
          : "Unknown time";
        return `${dateText} · ${session.messagesCount || 0} messages`;
      };

      const openPassChatPicker = async () => {
        const requestId = passChatLoadRequestRef.current + 1;
        passChatLoadRequestRef.current = requestId;
        setSuggestionMode("pass-chat");
        setPassChatLoading(true);
        setPassChatError("");
        setSuggestions([]);
        setSelectedIndex(0);
        setShowSuggestions(true);

        try {
          const history =
            (await store.chat.getAllChatHistory()) as StoredChatHistorySummary[];
          if (passChatLoadRequestRef.current !== requestId) return;
          const nextSuggestions = history.map((session) => {
            const sessionId = readOpaqueNonBlankWellFormedString(session?.id);
            if (sessionId === undefined) {
              throw new Error("Chat history returned an invalid session id.");
            }
            return {
              type: "pass-chat" as const,
              id: sessionId,
              name:
                String(session.title || "")
                  .replace(/\s+/g, " ")
                  .trim() || "Untitled Chat",
              preview: formatPassChatMeta(session),
            };
          });
          setSuggestions(nextSuggestions);
          setSelectedIndex(0);
        } catch (error) {
          if (passChatLoadRequestRef.current !== requestId) return;
          console.error(
            "Failed to load chat history for pass-chat mention:",
            error,
          );
          setPassChatError("Failed to load chat history");
          setSuggestions([]);
        } finally {
          if (passChatLoadRequestRef.current === requestId) {
            setPassChatLoading(false);
          }
        }
      };

      const buildMentionHtml = (item: RichMentionItem, uid: string): string => {
        if (item.type === "cite") {
          const citeAttributes = [
            `class="${escapeHtml(`${getMentionTagClassName("cite")} ${chatCiteBadgeClassName(item.cite)}`)}"`,
            `contenteditable="false"`,
            `title="${escapeHtml(chatCiteTooltip(item.cite))}"`,
            `data-insert-id="${escapeHtml(uid)}"`,
            `data-type="cite"`,
            `data-cite-token="${escapeHtml(item.token)}"`,
          ].join(" ");
          const citeLabel = truncateMentionDisplayText(chatCiteLabel(item.cite));
          return `<span ${citeAttributes}>${escapeHtml(citeLabel)}</span>${cursorMarker}`;
        }
        const fileName = getFileMentionDisplayName(item.name) || item.name;
        const rawDisplayText =
          item.type === "file"
            ? item.preview || fileName
            : item.type === "pass-chat"
              ? `@Pass Chat: ${item.name}`
              : `@${item.name}`;
        const displayText = truncateMentionDisplayText(rawDisplayText);
        const attributes = [
          `class="${escapeHtml(getMentionTagClassName(item.type))}"`,
          `contenteditable="false"`,
          `title="${escapeHtml(rawDisplayText)}"`,
          `data-insert-id="${escapeHtml(uid)}"`,
          `data-type="${escapeHtml(item.type)}"`,
          `data-name="${escapeHtml(item.name)}"`,
          item.id ? `data-id="${escapeHtml(item.id)}"` : "",
          item.preview ? `data-preview="${escapeHtml(item.preview)}"` : "",
        ]
          .filter(Boolean)
          .join(" ");
        return `<span ${attributes}>${escapeHtml(displayText)}</span>${cursorMarker}`;
      };

      const setSelectionRange = (range: Range) => {
        const selection = window.getSelection();
        if (!selection) return;
        selection.removeAllRanges();
        selection.addRange(range);
      };

      const createEditorEndRange = (): Range | null => {
        const editor = editorRef.current;
        if (!editor) return null;
        const range = document.createRange();
        range.selectNodeContents(editor);
        range.collapse(false);
        return range;
      };

      const placeCaretAfterInsertedTag = (tag: HTMLElement) => {
        const selection = window.getSelection();
        if (!selection) return;

        const range = document.createRange();
        const nextSibling = tag.nextSibling;
        if (nextSibling?.nodeType === Node.TEXT_NODE) {
          const textNode = nextSibling as Text;
          const text = textNode.textContent || "";
          let markerLen = 0;
          while (markerLen < text.length && text[markerLen] === cursorMarker)
            markerLen++;
          range.setStart(textNode, markerLen);
        } else {
          range.setStartAfter(tag);
        }
        range.collapse(true);
        selection.removeAllRanges();
        selection.addRange(range);
      };

      /** Where the caret last was in the editor, when that place is still in it. */
      const readLastCaretRange = (): Range | null => {
        const editor = editorRef.current;
        const range = lastCaretRangeRef.current;
        if (!editor || !range) return null;
        return editor.contains(range.startContainer) ? range : null;
      };

      const insertMention = (
        item: RichMentionItem,
        options?: {
          replaceExisting?: boolean;
          /** insert at the caret as it is, never replacing an `@` query or a mention before it */
          atCaret?: boolean;
          /** where to insert when the caret is not in the editor (default: its end) */
          fallbackRange?: Range | null;
        },
      ) => {
        const editor = editorRef.current;
        if (!editor) return;

        const selection = window.getSelection();
        const activeRange =
          selection && selection.rangeCount > 0
            ? selection.getRangeAt(0)
            : null;
        const activeRangeInEditor = activeRange
          ? editor.contains(activeRange.commonAncestorContainer)
          : false;

        // A caret resting right after a mention means the user wants to replace
        // that mention. Batch insertions leave the caret in exactly that spot,
        // so they must opt out or each file would overwrite the previous one.
        const allowReplaceExisting = options?.replaceExisting !== false;
        const info =
          activeRangeInEditor && !options?.atCaret
            ? (getMentionInfo() as any)
            : null;
        const replacementRange = document.createRange();

        // 1. Handle the re-select case where we have a direct targetTag (a cite is never replaced this way)
        if (
          allowReplaceExisting &&
          info?.isReSelect &&
          info.targetTag &&
          !isCiteTag(info.targetTag)
        ) {
          replacementRange.setStartBefore(info.targetTag);
          const nextSibling = info.targetTag.nextSibling;
          if (nextSibling?.nodeType === Node.TEXT_NODE) {
            const nextText = (nextSibling as Text).textContent || "";
            const markerMatch = nextText.match(/^\uFEFF+/);
            if (markerMatch && markerMatch[0].length > 0) {
              replacementRange.setEnd(nextSibling, markerMatch[0].length);
            } else {
              replacementRange.setEndAfter(info.targetTag);
            }
          } else {
            replacementRange.setEndAfter(info.targetTag);
          }
        } else if (info && !info.isReSelect) {
          // 2. Standard insertion case (triggered by '@')
          if (!activeRange) return;
          const textNode = activeRange.startContainer;
          if (textNode.nodeType !== Node.TEXT_NODE) return;
          replacementRange.setStart(textNode, info.index);
          replacementRange.setEnd(textNode, activeRange.startOffset);
        } else {
          // 3. Fallback for file drops and programmatic insertions (no '@' context)
          const fallbackRange =
            activeRange && activeRangeInEditor
              ? activeRange
              : options?.fallbackRange || createEditorEndRange();
          if (!fallbackRange) return;
          replacementRange.setStart(
            fallbackRange.startContainer,
            fallbackRange.startOffset,
          );
          replacementRange.setEnd(
            fallbackRange.startContainer,
            fallbackRange.startOffset,
          );
        }

        editor.focus();
        setSelectionRange(replacementRange);
        const insertId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const html = buildMentionHtml(item, insertId);
        document.execCommand("insertHTML", false, html);
        const insertedTag = editorRef.current?.querySelector(
          `.mention-tag[data-insert-id="${insertId}"]`,
        ) as HTMLElement | null;
        if (insertedTag) {
          insertedTag.removeAttribute("data-insert-id");
          placeCaretAfterInsertedTag(insertedTag);
        }

        editorRef.current?.focus();
        pendingMentionDeleteRef.current = null;
        setSuggestionMode("mention");
        setPassChatLoading(false);
        setPassChatError("");
        setShowSuggestions(false);
        writeDraft();
      };

      const acceptSuggestion = (item: SuggestionItem | undefined) => {
        if (!item) return;
        if (item.type === "pass-chat-spec") {
          void openPassChatPicker();
          return;
        }
        insertMention(item);
      };

      const serialize = (): string =>
        editorRef.current
          ? readEditorText(editorRef.current, readMentionToken)
          : "";

      useImperativeHandle(ref, () => ({
        focus: () => {
          const editor = editorRef.current;
          if (!editor) return;
          const caret = readLastCaretRange() ?? createEditorEndRange();
          editor.focus();
          if (caret) setSelectionRange(caret);
        },
        getEditorElement: () => editorRef.current,
        attachImages: (files: File[]) => {
          attachLocalImages(files);
        },
        insertCite: (cite: ChatCite) => {
          if (disabled || !editorRef.current) return false;
          const token = encodeChatCiteMentionToken(cite);
          if (token === undefined) return false;
          insertMention(
            { type: "cite", cite, token },
            { atCaret: true, fallbackRange: readLastCaretRange() },
          );
          return true;
        },
      }));

      // The caret is remembered while the user works in the focused editor, so a cite chosen in the transcript
      // later goes where they left off. Content that replaces the draft forgets it (the caret a replacement leaves
      // behind was not placed by the user).
      React.useEffect(() => {
        const rememberCaret = () => {
          const editor = editorRef.current;
          const selection = window.getSelection();
          if (!editor || document.activeElement !== editor) return;
          if (!selection || selection.rangeCount === 0) return;
          const range = selection.getRangeAt(0);
          if (
            !editor.contains(range.startContainer) ||
            !editor.contains(range.endContainer)
          ) {
            return;
          }
          const caret = range.cloneRange();
          caret.collapse(false);
          lastCaretRangeRef.current = caret;
        };
        document.addEventListener("selectionchange", rememberCaret);
        return () =>
          document.removeEventListener("selectionchange", rememberCaret);
      }, []);

      // The editor shows the draft as it is at every moment, without waiting for a render: a key pressed right after
      // the message was sent, or given back, is written on what the draft has then.
      React.useLayoutEffect(() => {
        const editor = editorRef.current;
        if (!editor) return undefined;
        shownDraftRef.current = draft;
        const stop = autorun(() => {
          const body = draft.body;
          if (body === shownBodyRef.current) return;
          shownBodyRef.current = body;
          pendingMentionDeleteRef.current = null;
          setShowSuggestions(false);
          replaceContent(editor, () => {
            if (body.html === undefined) restoreRichInputText(editor, body.text);
            else editor.innerHTML = body.html;
          });
          lastCaretRangeRef.current = body.caret
            ? rangeAtPath(editor, body.caret)
            : null;
          if (document.activeElement === editor) {
            const caret = lastCaretRangeRef.current ?? createEditorEndRange();
            if (caret) setSelectionRange(caret);
          }
        });
        return () => {
          stop();
          shownBodyRef.current = null;
          // For the next composer of this chat. Joined text nodes are what its copy of the content has.
          editor.normalize();
          const caret = readLastCaretRange();
          draft.write({
            text: serialize(),
            html: editor.innerHTML,
            ...(caret ? { caret: pathOfCaret(editor, caret) } : {}),
          });
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps -- what it calls reads the editor, which stays
      }, [draft]);

      const removeReselectedMentionTag = (targetTag: HTMLElement) => {
        const range = document.createRange();
        range.setStartBefore(targetTag);
        const nextSibling = targetTag.nextSibling;
        if (nextSibling?.nodeType === Node.TEXT_NODE) {
          const nextText = (nextSibling as Text).textContent || "";
          const markerMatch = nextText.match(/^\uFEFF+/);
          if (markerMatch && markerMatch[0].length > 0) {
            range.setEnd(nextSibling, markerMatch[0].length);
          } else {
            range.setEndAfter(targetTag);
          }
        } else {
          range.setEndAfter(targetTag);
        }
        setSelectionRange(range);
        document.execCommand("delete");
      };

      const handleKeyDown = (e: React.KeyboardEvent) => {
        if (shouldLetImeHandleKeyDown(imeCompositionRef.current, e)) {
          return;
        }
        if (shouldSuppressPostCompositionEnter(imeCompositionRef.current, e)) {
          e.preventDefault();
          return;
        }

        if (e.key === "Backspace") {
          const info = getMentionInfo() as any;
          if (info?.isReSelect && info.targetTag instanceof HTMLElement) {
            e.preventDefault();
            // a cite has no replacement to offer: one press removes it
            if (
              isCiteTag(info.targetTag) ||
              pendingMentionDeleteRef.current === info.targetTag
            ) {
              removeReselectedMentionTag(info.targetTag);
              pendingMentionDeleteRef.current = null;
              setShowSuggestions(false);
              writeDraft();
            } else {
              pendingMentionDeleteRef.current = info.targetTag;
              updateSuggestions();
            }
            return;
          }
          pendingMentionDeleteRef.current = null;
        }

        if (showSuggestions) {
          if (e.key === "ArrowDown") {
            e.preventDefault();
            if (suggestions.length > 0) {
              setSelectedIndex((i) => (i + 1) % suggestions.length);
            }
            return;
          }
          if (e.key === "ArrowUp") {
            e.preventDefault();
            if (suggestions.length > 0) {
              setSelectedIndex(
                (i) => (i - 1 + suggestions.length) % suggestions.length,
              );
            }
            return;
          }
          if (e.key === "Enter" || e.key === "Tab") {
            e.preventDefault();
            acceptSuggestion(suggestions[selectedIndex]);
            return;
          }
          if (e.key === "Escape") {
            e.preventDefault();
            pendingMentionDeleteRef.current = null;
            if (suggestionMode === "pass-chat") {
              passChatLoadRequestRef.current += 1;
              setSuggestionMode("mention");
              setPassChatLoading(false);
              setPassChatError("");
              updateSuggestions();
              return;
            }
            setShowSuggestions(false);
            return;
          }
        }

        if (e.key === "Enter" && !e.shiftKey) {
          e.preventDefault();
          writeDraft();
          if (!draft.isEmpty) onSend();
        }
      };

      const handleInput = () => {
        pendingMentionDeleteRef.current = null;
        updateSuggestions();
        writeDraft();
      };

      const handleCompositionEnd = () => {
        markImeCompositionEnd(imeCompositionRef.current);
        writeDraft();
      };

      // Close suggestions when disabled or when overlay opens
      React.useEffect(() => {
        if (disabled || store.view !== "main") {
          setShowSuggestions(false);
          setSuggestionMode("mention");
          setPassChatLoading(false);
          setPassChatError("");
        }
      }, [disabled, store.view]);

      React.useLayoutEffect(() => {
        if (!showSuggestions) return;
        recomputeSuggestionPlacement();
      }, [
        recomputeSuggestionPlacement,
        showSuggestions,
        suggestionAnchorRect,
        suggestions.length,
      ]);

      React.useLayoutEffect(() => {
        if (!showSuggestions) return;
        const menu = suggestionMenuRef.current;
        const activeItem = suggestionItemRefs.current[selectedIndex] || null;
        if (!menu || !activeItem) return;

        const nextScrollTop = resolveActiveMenuItemScrollTop({
          itemTop: activeItem.offsetTop,
          itemHeight: activeItem.offsetHeight,
          viewportScrollTop: menu.scrollTop,
          viewportHeight: menu.clientHeight,
        });
        if (nextScrollTop !== menu.scrollTop) {
          menu.scrollTop = nextScrollTop;
        }
      }, [selectedIndex, showSuggestions, suggestions.length]);

      React.useEffect(() => {
        if (!showSuggestions) {
          setSuggestionAnchorRect(null);
          setSuggestionStyle(undefined);
          suggestionItemRefs.current = [];
          return;
        }

        const handleReflow = () => {
          const info = getMentionInfo();
          const anchorRect = info ? resolveSuggestionAnchorRect(info) : null;
          if (anchorRect) {
            setSuggestionAnchorRect(anchorRect);
          } else {
            recomputeSuggestionPlacement();
          }
        };

        window.addEventListener("resize", handleReflow);
        window.addEventListener("scroll", handleReflow, true);
        return () => {
          window.removeEventListener("resize", handleReflow);
          window.removeEventListener("scroll", handleReflow, true);
        };
      }, [
        recomputeSuggestionPlacement,
        resolveSuggestionAnchorRect,
        showSuggestions,
      ]);

      const attachLocalImages = (files: File[]): void =>
        draft.attach(
          files.filter(isRecognizedImageFile).map((file) => ({
            fileName: file.name || "image",
            mimeType: file.type || undefined,
            read: async () => file,
          })),
        );

      const decodeBase64ToFile = (
        contentBase64: string,
        fileName: string,
        mimeType?: string,
      ): File => {
        const cleaned = String(contentBase64 || "").replace(/^data:[^,]+,/, "");
        const binary = atob(cleaned);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i += 1) {
          bytes[i] = binary.charCodeAt(i);
        }
        const resolvedType =
          String(mimeType || "").trim() || "application/octet-stream";
        return new File([bytes], fileName || "attachment", {
          type: resolvedType,
          lastModified: Date.now(),
        });
      };

      /** Everything of a drop goes into the draft it was dropped on, before anything of it is read. */
      const handleFileSystemPanelDrop = (
        payload: FileSystemPanelDragPayload,
      ): void => {
        const { sourceTerminalId } = payload;
        const sourceTerminal = store.terminalTabs.find(
          (tab) => tab.id === sourceTerminalId,
        );
        // Images of a remote machine are mentioned like other files: reading them would be a slow download.
        const attachesImages = sourceTerminal?.config?.type === "local";
        const isImage = (entry: (typeof payload.entries)[number]) =>
          attachesImages &&
          !entry.isDirectory &&
          isRecognizedImageFile({ name: entry.name, type: "" });
        draft.attach(
          payload.entries.filter(isImage).map((entry) => ({
            fileName: entry.name,
            read: async () => {
              const read = await window.gyshell.filesystem.readFileBase64(
                sourceTerminalId,
                entry.path,
              );
              return decodeBase64ToFile(
                read.contentBase64,
                entry.name || read.path,
                read.mimeType,
              );
            },
          })),
        );
        payload.entries
          .filter((entry) => !isImage(entry))
          .forEach((entry) =>
            insertMention(
              {
                type: "file",
                name: encodeTerminalScopedFilePath(
                  sourceTerminalId,
                  entry.path,
                ),
                preview: entry.name || getFileMentionDisplayName(entry.path),
              },
              { replaceExisting: false },
            ),
          );
      };

      const handlePaste = (e: React.ClipboardEvent) => {
        const paste = resolveRichInputClipboardPaste(e.clipboardData);
        if (paste.kind === "imageFiles") {
          e.preventDefault();
          attachLocalImages(paste.files);
          return;
        }

        e.preventDefault();
        document.execCommand("insertText", false, paste.text);
      };

      const handleDrop = (e: React.DragEvent) => {
        e.preventDefault();
        const filesystemAdmission = admitFileSystemPanelDragPayload(
          e.dataTransfer,
        );
        if (filesystemAdmission.kind !== "absent") {
          if (filesystemAdmission.kind === "rejected") return;
          const sourceTerminal = store.terminalTabs.find(
            (tab) => tab.id === filesystemAdmission.payload.sourceTerminalId,
          );
          if (sourceTerminal?.capabilities?.supportsFilesystem !== true) return;
          handleFileSystemPanelDrop(filesystemAdmission.payload);
          return;
        }
        const files = Array.from(e.dataTransfer.files);
        if (files.length > 0) {
          const imageCandidates = files.filter((file) =>
            isRecognizedImageFile(file),
          );
          if (imageCandidates.length > 0) {
            attachLocalImages(imageCandidates);
          }
          const localTerminalId = store.getPreferredLocalTerminalId();
          const getPathForFile = getNativeFilePathResolver();
          files.forEach((f) => {
            const path = resolveNativeFilePath(f, getPathForFile);
            if (path && !isRecognizedImageFile(f)) {
              const mentionPath = localTerminalId
                ? encodeTerminalScopedFilePath(localTerminalId, path)
                : path;
              insertMention(
                {
                  type: "file",
                  name: mentionPath,
                  preview: getFileMentionDisplayName(path),
                },
                { replaceExisting: false },
              );
            }
          });
        }
      };

      React.useEffect(() => {
        return () => {
          disposeImeCompositionTracker(imeCompositionRef.current);
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, []);

      return (
        <div className="rich-input-wrapper">
          {draft.images.length > 0 && (
            <div className="rich-input-image-strip">
              <button
                type="button"
                className="rich-input-image-clear-all"
                onClick={() => draft.removeImages()}
                aria-label="Remove all images"
                title="Remove all images"
              >
                <X size={18} strokeWidth={2.5} />
              </button>
              {draft.images.map((image) => (
                <div
                  key={image.id}
                  className={`rich-input-image-chip ${image.reading ? "is-reading" : ""} ${image.unreadable ? "is-unreadable" : ""}`}
                  title={
                    image.unreadable
                      ? `${image.fileName}: ${store.i18n.t.chat.draft.unreadableImage}`
                      : image.fileName
                  }
                >
                  <button
                    type="button"
                    className="rich-input-image-remove"
                    onClick={() => draft.removeImages(image.id)}
                    aria-label="Remove image"
                    title="Remove image"
                  >
                    <X size={13} strokeWidth={2.7} />
                  </button>
                  {image.previewDataUrl ? (
                    <img src={image.previewDataUrl} alt="Attached image" />
                  ) : (
                    <div className="rich-input-image-missing">IMG</div>
                  )}
                </div>
              ))}
            </div>
          )}
          <div
            ref={editorRef}
            className={`rich-input-editor ${disabled ? "disabled" : ""}`}
            contentEditable={!disabled}
            onInput={handleInput}
            onKeyDown={handleKeyDown}
            onCompositionStart={() =>
              markImeCompositionStart(imeCompositionRef.current)
            }
            onCompositionEnd={handleCompositionEnd}
            onPaste={handlePaste}
            onDrop={handleDrop}
            onDragOver={(e) => e.preventDefault()}
            data-placeholder={placeholder}
          />

          {showSuggestions &&
            createPortal(
              <div
                ref={suggestionMenuRef}
                className={`mention-suggestions ${suggestionMode === "pass-chat" ? "pass-chat-mode" : ""}`}
                style={{
                  position: "fixed",
                  top: suggestionStyle?.top ?? 0,
                  left: suggestionStyle?.left ?? 0,
                  width: suggestionStyle?.width,
                  maxHeight: suggestionStyle?.maxHeight,
                  maxWidth: suggestionStyle?.maxWidth,
                  visibility: suggestionStyle ? undefined : "hidden",
                  zIndex: 10000,
                }}
              >
                {passChatLoading ? (
                  <div className="suggestion-status">Loading chats...</div>
                ) : passChatError ? (
                  <div className="suggestion-status warning">
                    {passChatError}
                  </div>
                ) : suggestionMode === "pass-chat" &&
                  suggestions.length === 0 ? (
                  <div className="suggestion-status">No chat history</div>
                ) : (
                  suggestions.map((item, i) => (
                    <div
                      key={`${item.type}-${item.id || item.name}-${i}`}
                      ref={(node) => {
                        suggestionItemRefs.current[i] = node;
                      }}
                      className={`suggestion-item suggestion-${item.type} ${i === selectedIndex ? "active" : ""}`}
                      title={
                        item.preview ? `${item.name}\n${item.preview}` : item.name
                      }
                      onMouseDown={(e) => {
                        e.preventDefault();
                        acceptSuggestion(item);
                      }}
                    >
                      <div className="item-content">
                        <span className={`item-type ${item.type}`}>
                          {item.type === "skill"
                            ? "Skill"
                            : item.type === "terminal"
                              ? "Tab"
                              : item.type === "pass-chat-spec"
                                ? "SPEC"
                                : item.type === "pass-chat"
                                  ? "Chat"
                                  : "File"}
                        </span>
                        <span className="item-name">
                          {item.type === "pass-chat"
                            ? truncatePassChatSuggestionTitle(item.name)
                            : item.name}
                        </span>
                      </div>
                    </div>
                  ))
                )}
              </div>,
              document.body,
            )}
        </div>
      );
    },
  ),
);
