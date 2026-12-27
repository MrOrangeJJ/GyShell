import type { TextEdit, TextEditReport } from "@gyshell/shared";
import { rewriteTextFile } from "../AgentHelper/tools/edit_tools";
import type { TerminalService } from "../TerminalService";
import { WebSocketRpcError } from "./webSocket/rpcErrors";

const lineNumberAt = (content: string, index: number): number =>
  content.slice(0, index).split("\n").length;

/** The whole file is read, compared and written. */
const MAX_EDITED_BYTES = 8 * 1024 * 1024;
/** Each edit reads the whole text once. */
const MAX_EDITS = 100;
const MAX_COMPARISONS = 2_000_000;
const EXCERPT_BEFORE = 30;
const EXCERPT_LENGTH = 100;

/** A line as JSON, so that spaces and tabs can be told apart; of a long one the part around `at`. */
const quoteLine = (line: string, at: number): string => {
  const start =
    line.length > EXCERPT_LENGTH ? Math.max(0, at - EXCERPT_BEFORE) : 0;
  const part = line.slice(start, start + EXCERPT_LENGTH);
  return `${start > 0 ? "…" : ""}${JSON.stringify(part)}${start + part.length < line.length ? "…" : ""}`;
};

const firstDifference = (left: string, right: string): number => {
  let at = 0;
  while (at < left.length && left[at] === right[at]) at += 1;
  return at;
};

/** Says where the text comes closest to being in the file, and the first line that is not the same there. */
const describeMiss = (
  content: string,
  oldText: string,
  wholeLines: boolean,
): string => {
  const rule = wholeLines ? " A block matches whole lines only." : "";
  const absent = `The old text is not in the file.${rule}`;
  const fileLines = content.split(/\r?\n/);
  const oldLines = oldText.replace(/\r?\n$/, "").split(/\r?\n/);
  const last = oldLines.length - 1;
  // Text given without whole lines may begin and end in the middle of one.
  const fits = (fileLine: string, index: number): boolean => {
    const oldLine = oldLines[index];
    if (wholeLines || (index > 0 && index < last)) return fileLine === oldLine;
    if (last === 0) return fileLine.includes(oldLine);
    return index === 0
      ? fileLine.endsWith(oldLine)
      : fileLine.startsWith(oldLine);
  };
  let best = { start: -1, lines: 0 };
  // A file of equal lines against a block of them would compare every line with every other.
  let comparisons = 0;
  fileLines.forEach((_, start) => {
    let lines = 0;
    while (
      (comparisons += 1) < MAX_COMPARISONS &&
      lines <= last &&
      start + lines < fileLines.length &&
      fits(fileLines[start + lines], lines)
    ) {
      lines += 1;
    }
    // Blank lines fit everywhere and say nothing.
    if (
      lines > best.lines &&
      oldLines.slice(0, lines).some((line) => line.trim())
    ) {
      best = { start, lines };
    }
  });
  if (best.lines === 0) {
    const wanted = oldLines[0].trim();
    const start = wanted
      ? fileLines.findIndex((line) => line.includes(wanted))
      : -1;
    if (start === -1) return absent;
    best = { start, lines: 0 };
  }
  if (best.lines > last) {
    return `Every line of the old text is in the file from line ${best.start + 1} on, but the line ends differ: the file mixes LF and CRLF, or ends without one.`;
  }
  const number = best.start + best.lines + 1;
  const oldLine = oldLines[best.lines];
  const fileLine = fileLines[number - 1];
  const lead =
    best.lines > 0
      ? `The old text fits the file from line ${best.start + 1} on, but not line ${number}.`
      : `The old text is not in the file as given. Line ${number} comes closest.`;
  if (fileLine === undefined) {
    return `${lead} The file ends before it. The old text goes on with ${quoteLine(oldLine, 0)}.${rule}`;
  }
  const at = firstDifference(fileLine, oldLine);
  return `${lead} The file has ${quoteLine(fileLine, at)}, the old text has ${quoteLine(oldLine, at)}.${rule}`;
};

/** Where the text is; `wholeLines` skips a find in the middle of a line. */
const findAll = (
  content: string,
  text: string,
  wholeLines: boolean,
): number[] => {
  const found: number[] = [];
  // Empty text is everywhere, and the search for it would never move on.
  if (!text) return found;
  for (
    let at = content.indexOf(text);
    at !== -1;
    at = content.indexOf(text, found.at(-1) === at ? at + text.length : at + 1)
  ) {
    if (!wholeLines || at === 0 || content[at - 1] === "\n") found.push(at);
  }
  return found;
};

/** All edits, in order, or none. Text is matched exactly, except that LF also finds the CRLF of a Windows file. */
export const applyTextEdits = (
  original: string,
  edits: readonly TextEdit[],
): { content: string; replacements: number } => {
  if (edits.length > MAX_EDITS) {
    throw new WebSocketRpcError(
      "BAD_REQUEST",
      `${edits.length} edits at once are too many (at most ${MAX_EDITS}). Write the whole file instead.`,
    );
  }
  const usesCrLf = original.includes("\r\n");
  const withFileLineEnds = (text: string): string =>
    usesCrLf ? text.replace(/\r?\n/g, "\r\n") : text;
  let content = original;
  let replacements = 0;
  edits.forEach((edit, index) => {
    const label = edits.length > 1 ? `Edit ${index + 1}: ` : "";
    const refuse = (message: string): never => {
      throw new WebSocketRpcError("BAD_REQUEST", `${label}${message}`);
    };
    const wholeLines = edit.wholeLines === true;
    let oldText = withFileLineEnds(edit.oldText);
    let newText = withFileLineEnds(edit.newText);
    if (oldText === newText) refuse("The old and the new text are the same.");
    let found = findAll(content, oldText, wholeLines);
    if (found.length === 0 && wholeLines && oldText.endsWith("\n")) {
      // The last line of a file may have no line end.
      const [unended, newUnended] = [oldText, newText].map((text) =>
        text.replace(/\r?\n$/, ""),
      );
      const at = content.length - unended.length;
      if (findAll(content, unended, true).includes(at)) {
        oldText = unended;
        newText = newUnended;
        found = [at];
      }
    }
    if (found.length === 0) refuse(describeMiss(content, oldText, wholeLines));
    if (found.length > 1 && !edit.replaceAll) {
      const lines = [
        ...new Set(found.slice(0, 10).map((at) => lineNumberAt(content, at))),
      ];
      refuse(
        `The old text is in the file ${found.length} times (lines ${lines.join(", ")}). Add lines around it to name one, or replace all.`,
      );
    }
    // A few characters replaced by many, many times, would fill the memory.
    const length =
      content.length + found.length * (newText.length - oldText.length);
    if (length > MAX_EDITED_BYTES * 2) {
      refuse(
        `Replacing ${found.length} places would make the file ${length} characters long. Change it with a program on the host.`,
      );
    }
    const kept: string[] = [];
    let copiedTo = 0;
    for (const at of found) {
      kept.push(content.slice(copiedTo, at), newText);
      copiedTo = at + oldText.length;
    }
    content = kept.join("") + content.slice(copiedTo);
    replacements += found.length;
  });
  return { content, replacements };
};

/**
 * The edit of a client that means what it says: unlike the agent's edit_file it never settles for similar text.
 */
export const editTextFileExactly = async (
  terminalService: TerminalService,
  terminalId: string,
  filePath: string,
  edits: readonly TextEdit[],
  signal: AbortSignal,
): Promise<TextEditReport> => {
  let replacements = 0;
  const { size } = await terminalService.statFile(terminalId, filePath);
  if (size !== undefined && size > MAX_EDITED_BYTES) {
    throw new WebSocketRpcError(
      "UNSUPPORTED",
      `${filePath} has ${size} bytes; only files up to ${MAX_EDITED_BYTES} are edited this way. Change it with a program on the host, such as sed.`,
    );
  }
  const { diff } = await rewriteTextFile({
    terminalService,
    terminalId,
    filePath,
    runtimeGuard: terminalService.createTerminalRuntimeGuard(terminalId),
    signal,
    rewrite: (content) => {
      const edited = applyTextEdits(content, edits);
      replacements = edited.replacements;
      return edited.content;
    },
  });
  return { path: filePath, replacements, diff };
};
