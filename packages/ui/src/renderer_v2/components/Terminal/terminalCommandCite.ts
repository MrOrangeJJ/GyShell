import type { Terminal } from "@xterm/xterm";
import type { ChatCite } from "@gyshell/shared";
import {
  buildTerminalCommandCite,
  type TerminalCiteTab,
} from "../../lib/terminalCite";
import { getTerminalActivityCommandPreview } from "./terminalActivityModel";
import {
  getBlockOutputText,
  resolveBlockCommand,
  resolveBlockRange,
} from "./block/blockRange";
import {
  getTerminalBlockLineCount,
  type TerminalCommandAnnotation,
} from "./block/terminalBlockModel";
import { getNavigableTerminalAnnotations } from "./terminalCommandNavigation";

/** A command's one-line preview, as its block header shows it (menus name the command they cite). */
export const terminalCommandPreview = (
  terminal: Terminal,
  annotation: TerminalCommandAnnotation,
): string =>
  getTerminalActivityCommandPreview({
    ...annotation.activity,
    command: resolveBlockCommand(terminal, annotation),
  }) || "";

/**
 * One command of the terminal as its block shows it: the command as run and the output rows of its block (the Block
 * view's range: from the end of the command echo to the next command, without trailing blank rows), unshortened.
 * Null when the command is no longer retained.
 */
export const resolveTerminalCommandText = (
  terminal: Terminal,
  annotations: readonly TerminalCommandAnnotation[],
  activityId: string,
): {
  annotation: TerminalCommandAnnotation;
  command: string | undefined;
  output: string;
} | null => {
  const blocks = getNavigableTerminalAnnotations(annotations);
  const index = blocks.findIndex((block) => block.id === activityId);
  if (index < 0) return null;
  const annotation = blocks[index];
  const lineCount = getTerminalBlockLineCount(
    terminal.buffer.normal,
    terminal.cols,
  );
  const range = resolveBlockRange(
    terminal,
    annotation,
    blocks[index + 1]?.startLine ?? lineCount,
    lineCount,
  );
  return {
    annotation,
    command: resolveBlockCommand(terminal, annotation),
    output: getBlockOutputText(terminal, range),
  };
};

/**
 * The cite of one command of the terminal (resolveTerminalCommandText, bounded by buildTerminalCommandCite). Null
 * when the command is no longer retained or has nothing to cite.
 */
export const resolveTerminalCommandCite = (
  terminal: Terminal,
  annotations: readonly TerminalCommandAnnotation[],
  activityId: string,
  tab: TerminalCiteTab,
): ChatCite | null => {
  const resolved = resolveTerminalCommandText(
    terminal,
    annotations,
    activityId,
  );
  return resolved
    ? buildTerminalCommandCite(tab, {
        activity: resolved.annotation.activity,
        command: resolved.command,
        output: resolved.output,
      })
    : null;
};
