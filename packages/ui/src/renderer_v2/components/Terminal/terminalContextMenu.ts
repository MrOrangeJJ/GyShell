import {
  ClipboardPaste,
  Copy,
  MessageSquareQuote,
  Quote,
  TextSelect,
} from "lucide-react";
import type { FloatingContextMenuItem } from "../Common/FloatingContextMenu";
import { formatMenuShortcut, isMacMenuPlatform } from "../../lib/menuShortcuts";

/** Localized strings of the terminal's context menu. */
export interface TerminalContextMenuLabels {
  copy: string;
  paste: string;
  selectAll: string;
  /** Cites selected text. */
  cite: string;
  /** Cites one command with its output. */
  citeCommand: string;
  /** Cites several commands (selected blocks) with their output. */
  citeAllCommands: string;
}

/**
 * What the terminal's context menu acts on, as it was when it opened:
 * - `text`: the Classic view's text (with or without a selection);
 * - `command-mark`: a command's mark in the Classic view's gutter;
 * - `block-text`: text selected in an open block of the Block view;
 * - `block`: one block of the Block view;
 * - `blocks`: several selected blocks of the Block view.
 */
export type TerminalContextMenuTarget =
  | { kind: "text"; selectionText: string }
  | { kind: "command-mark"; activityId: string; commandPreview?: string }
  | { kind: "block-text"; selectionText: string }
  | { kind: "block"; activityId: string; commandPreview?: string }
  | { kind: "blocks"; activityIds: string[] };

export interface TerminalContextMenuActions {
  /** Copies what the menu acts on: the selected text, or the blocks' commands with their output. */
  copy: () => void;
  /** Classic view only (the Block view takes no input). */
  paste: () => void;
  selectAll: () => void;
  cite: () => void;
}

const actionRow = (
  row: Omit<Extract<FloatingContextMenuItem, { kind: "action" }>, "kind">,
): FloatingContextMenuItem => ({ kind: "action", ...row });

/**
 * Rows of a terminal's context menu: the clipboard rows that apply, then the one cite that fits what was
 * right-clicked: selected text → Cite, a command (its gutter mark, or a block) → Cite Command, several selected
 * blocks → Cite All Commands. Rows that cannot act are not offered (FloatingContextMenu leaves them out). Copy shows
 * its shortcut where it is the real one: on macOS in the Classic view (elsewhere Ctrl+C belongs to the shell), and
 * in the Block view.
 */
export const buildTerminalContextMenuItems = (
  target: TerminalContextMenuTarget,
  options: {
    labels: TerminalContextMenuLabels;
    /** whether a chat composer of this window can take a cite */
    chatAvailable: boolean;
    actions: TerminalContextMenuActions;
  },
): FloatingContextMenuItem[] => {
  const { labels, chatAvailable, actions } = options;
  const copyHint = formatMenuShortcut("mod", "C");
  const cite = (
    label: string,
    icon: typeof Quote,
    options: { detail?: string; available?: boolean } = {},
  ): FloatingContextMenuItem =>
    actionRow({
      id: "cite",
      label,
      icon,
      detail: options.detail,
      disabled: !chatAvailable || options.available === false,
      onSelect: actions.cite,
    });
  const separator: FloatingContextMenuItem = { kind: "separator", id: "cite-separator" };

  switch (target.kind) {
    case "text": {
      const hasSelection = target.selectionText.trim().length > 0;
      return [
        actionRow({
          id: "copy",
          label: labels.copy,
          icon: Copy,
          hint: isMacMenuPlatform() ? copyHint : undefined,
          disabled: !hasSelection,
          onSelect: actions.copy,
        }),
        actionRow({ id: "paste", label: labels.paste, icon: ClipboardPaste, onSelect: actions.paste }),
        actionRow({ id: "select-all", label: labels.selectAll, icon: TextSelect, onSelect: actions.selectAll }),
        separator,
        cite(labels.cite, Quote, { available: hasSelection }),
      ];
    }
    case "command-mark":
      return [
        cite(labels.citeCommand, MessageSquareQuote, {
          detail: target.commandPreview,
        }),
      ];
    case "block-text":
      return [
        actionRow({ id: "copy", label: labels.copy, icon: Copy, hint: copyHint, onSelect: actions.copy }),
        separator,
        cite(labels.cite, Quote),
      ];
    case "block":
      return [
        actionRow({ id: "copy", label: labels.copy, icon: Copy, hint: copyHint, onSelect: actions.copy }),
        separator,
        cite(labels.citeCommand, MessageSquareQuote, {
          detail: target.commandPreview,
        }),
      ];
    case "blocks":
      return [
        actionRow({ id: "copy", label: labels.copy, icon: Copy, hint: copyHint, onSelect: actions.copy }),
        separator,
        cite(labels.citeAllCommands, MessageSquareQuote, {
          detail: String(target.activityIds.length),
        }),
      ];
  }
};
