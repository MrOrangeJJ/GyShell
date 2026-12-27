import type { TerminalCommandAnnotation } from "./block/terminalBlockModel";
import type { HighlightSegment } from "../../lib/textSearch";
import {
  foldSearchText,
  highlightWords,
  matchesEveryWord,
  parseSearchWords,
} from "../../lib/wordSearch";

export const getTerminalCommandSearchHighlights = (
  text: string,
  query: string,
): HighlightSegment[] => highlightWords(text, parseSearchWords(query));

/** Only retained marker rows are navigable; rewritten rows belong to the latest boundary. */
export const getNavigableTerminalAnnotations = (
  annotations: readonly TerminalCommandAnnotation[],
): TerminalCommandAnnotation[] => {
  const byLine = new Map<number, TerminalCommandAnnotation>();
  for (const annotation of annotations) {
    const startLine = Math.floor(annotation.startLine);
    if (!Number.isSafeInteger(startLine) || startLine < 0) continue;
    byLine.set(
      startLine,
      startLine === annotation.startLine
        ? annotation
        : { ...annotation, startLine },
    );
  }
  return [...byLine.values()].sort(
    (left, right) => left.startLine - right.startLine,
  );
};

/** Search retained evidence without guessing shell syntax or treating an unknown outcome as failure. */
export const filterTerminalCommands = (
  annotations: readonly TerminalCommandAnnotation[],
  query: string,
  issuesOnly: boolean,
): TerminalCommandAnnotation[] => {
  const words = parseSearchWords(query);
  return getNavigableTerminalAnnotations(annotations)
    .filter(({ activity, bufferPreview }) => {
      if (
        issuesOnly &&
        activity.status !== "failed" &&
        activity.status !== "aborted" &&
        activity.status !== "outcome-unknown"
      ) {
        return false;
      }
      return matchesEveryWord(
        foldSearchText(activity.intent, activity.command, bufferPreview),
        words,
      );
    })
    .reverse();
};
