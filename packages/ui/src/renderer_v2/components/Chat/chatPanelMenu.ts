import {
  ClipboardPaste,
  Copy,
  Quote,
  Scissors,
  TextSelect,
} from "lucide-react";
import type { ChatCite } from "@gyshell/shared";
import type { FloatingContextMenuItem } from "../Common/FloatingContextMenu";
import { copyTextToClipboard } from "../Common/useCopyFeedback";
import { formatMenuShortcut } from "../../lib/menuShortcuts";
import { isRecognizedImageFile, normalizePastedText } from "../../lib/userInput";

/** The chat panel's context menu, with what it acts on as it was when it opened. */
export type PanelContextMenu =
  | {
      kind: "transcript";
      anchor: { x: number; y: number };
      selectionText: string;
      cite: ChatCite | null;
    }
  | {
      kind: "composer";
      anchor: { x: number; y: number };
      selectionText: string;
      /** the composer's selection when the menu opened (null: the caret was elsewhere) */
      range: Range | null;
    }
  | { kind: "other"; anchor: { x: number; y: number }; selectionText: string };

interface ChatPanelMenuOptions {
  labels: {
    cut: string;
    copy: string;
    paste: string;
    selectAll: string;
    cite: string;
  };
  /** whether the panel's composer can take a cite and be edited (it shows a chat) */
  canCite: boolean;
  cite: (cite: ChatCite) => void;
  editor: () => HTMLElement | null;
  /** Attaches images to the composer's message (a paste of images). */
  attachImages: (files: File[]) => void;
}

/**
 * The clipboard as a keyboard paste in the composer reads it: its images (attached), else its text. Empty when it
 * cannot be read.
 */
const readClipboardForPaste = async (): Promise<
  { kind: "images"; files: File[] } | { kind: "text"; text: string }
> => {
  try {
    const files: File[] = [];
    for (const item of await navigator.clipboard.read()) {
      const type = item.types.find((candidate) => candidate.startsWith("image/"));
      if (!type) continue;
      const blob = await item.getType(type);
      const file = new File([blob], `pasted-image.${type.slice("image/".length).split("+")[0]}`, { type });
      if (isRecognizedImageFile(file)) files.push(file);
    }
    if (files.length > 0) return { kind: "images", files };
  } catch {
    // no rich clipboard access: text only
  }
  const text = await navigator.clipboard.readText().catch(() => "");
  return { kind: "text", text: normalizePastedText(text) };
};

/**
 * Gives the composer back its focus and the selection it had when the menu opened (the menu took the focus), so an
 * editing command acts where the user left off. False when the composer is gone.
 */
const restoreComposerSelection = (
  editor: HTMLElement | null,
  range: Range | null,
): editor is HTMLElement => {
  if (!editor) return false;
  editor.focus({ preventScroll: true });
  const selection = window.getSelection();
  if (selection && range && editor.contains(range.commonAncestorContainer)) {
    selection.removeAllRanges();
    selection.addRange(range);
  }
  return true;
};

/**
 * Rows of the chat panel's context menu: the transcript copies or cites its selection; the composer edits its text
 * (cut, copy, paste as plain text, select all, with the platform's shortcuts); elsewhere a selection can be copied.
 */
export const buildChatPanelMenuItems = (
  menu: PanelContextMenu,
  options: ChatPanelMenuOptions,
): FloatingContextMenuItem[] => {
  const { labels } = options;
  const hasSelection = menu.selectionText.trim().length > 0;
  const copy: FloatingContextMenuItem = {
    kind: "action",
    id: "copy",
    label: labels.copy,
    icon: Copy,
    hint: formatMenuShortcut("mod", "C"),
    disabled: !hasSelection,
    onSelect: () => void copyTextToClipboard(menu.selectionText),
  };

  if (menu.kind === "transcript") {
    return [
      copy,
      {
        kind: "action",
        id: "cite",
        label: labels.cite,
        icon: Quote,
        disabled: !menu.cite || !options.canCite,
        onSelect: () => {
          if (menu.cite) options.cite(menu.cite);
        },
      },
    ];
  }

  if (menu.kind === "composer") {
    const runInComposer = (command: (editor: HTMLElement) => void) => () => {
      const editor = options.editor();
      if (restoreComposerSelection(editor, menu.range)) command(editor);
    };
    return [
      {
        kind: "action",
        id: "cut",
        label: labels.cut,
        icon: Scissors,
        hint: formatMenuShortcut("mod", "X"),
        // a composer without a chat is read-only
        disabled: !hasSelection || !options.canCite,
        onSelect: runInComposer(() => {
          document.execCommand("cut");
        }),
      },
      // the editor's own copy, like Cut: its line breaks stay
      {
        ...copy,
        onSelect: runInComposer(() => {
          document.execCommand("copy");
        }),
      },
      {
        kind: "action",
        id: "paste",
        label: labels.paste,
        icon: ClipboardPaste,
        hint: formatMenuShortcut("mod", "V"),
        disabled: !options.canCite,
        onSelect: runInComposer(() => {
          // like the keyboard's paste: images are attached, text is inserted as plain text
          void readClipboardForPaste().then((paste) => {
            // the read took a moment: paste where the menu was opened, if the composer is still there
            const editor = options.editor();
            if (!editor?.isConnected) return;
            if (paste.kind === "images") {
              options.attachImages(paste.files);
              return;
            }
            if (paste.text && restoreComposerSelection(editor, menu.range)) {
              document.execCommand("insertText", false, paste.text);
            }
          });
        }),
      },
      { kind: "separator", id: "select-separator" },
      {
        kind: "action",
        id: "select-all",
        label: labels.selectAll,
        icon: TextSelect,
        hint: formatMenuShortcut("mod", "A"),
        onSelect: runInComposer((editor) => {
          const selection = window.getSelection();
          if (!selection) return;
          const range = document.createRange();
          range.selectNodeContents(editor);
          selection.removeAllRanges();
          selection.addRange(range);
        }),
      },
    ];
  }

  return hasSelection ? [copy] : [];
};
