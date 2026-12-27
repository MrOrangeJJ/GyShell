import {
  findTextMatches,
  splitTextForHighlights,
  type HighlightSegment,
  type TextSearchMatch,
} from "./textSearch";

/**
 * Search by words: every word of the query must be somewhere in the text, in any order, ignoring case. The one
 * matching of the lists a user looks a thing up in by what they remember of it (tabs, chats, terminal commands).
 */

/** Text as it is searched. A list keeps it with its entries instead of folding every entry on each key press. */
export const foldSearchText = (...texts: readonly (string | undefined)[]): string =>
  // a line break keeps a word from matching across two texts
  texts.filter(Boolean).join("\n").toLowerCase();

export const parseSearchWords = (query: string): string[] => [
  ...new Set(foldSearchText(query).split(/\s+/).filter(Boolean)),
];

export const matchesEveryWord = (
  foldedText: string,
  words: readonly string[],
): boolean => words.every((word) => foldedText.includes(word));

/** What is kept of the text before a match that would otherwise lie out of view, when the width is not known. */
const LEAD_BEFORE_MATCH = 12;
const ELLIPSIS = "...";

const WIDE_CHARACTER =
  /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]/;

const columnsOf = (character: string): number =>
  WIDE_CHARACTER.test(character) ? 2 : 1;

/** How wide a text is, in columns of a Latin letter. */
export const textColumns = (text: string): number =>
  text.split("").reduce((sum, character) => sum + columnsOf(character), 0);

/** The earliest start from which the text up to `end` fits in the columns; 0 when all of it does. */
const startThatFits = (text: string, end: number, columns: number): number => {
  let start = end;
  let room = columns;
  while (start > 0) {
    room -= columnsOf(text[start - 1]);
    if (room < 0) break;
    start -= 1;
  }
  return start;
};

const resolveCut = (
  text: string,
  match: TextSearchMatch,
  visibleColumns: number | undefined,
): number => {
  if (visibleColumns === undefined) {
    return Math.max(0, match.start - LEAD_BEFORE_MATCH);
  }
  if (startThatFits(text, match.end, visibleColumns) === 0) return 0;
  return Math.min(
    match.start,
    startThatFits(text, match.end, visibleColumns - ELLIPSIS.length),
  );
};

/**
 * The text in parts, the found words marked. The first match stays visible in a line that cuts long text short:
 * when it ends past `visibleColumns` (columns of a Latin letter), the text is cut at its start instead.
 */
export const highlightWords = (
  text: string,
  words: readonly string[],
  visibleColumns?: number,
): HighlightSegment[] => {
  const matches = words
    .flatMap((word) => findTextMatches(text, word))
    .sort((left, right) => left.start - right.start);
  const merged: TextSearchMatch[] = [];
  for (const match of matches) {
    const previous = merged.at(-1);
    if (previous && match.start <= previous.end) {
      previous.end = Math.max(previous.end, match.end);
    } else {
      merged.push({ ...match });
    }
  }
  const offset = merged[0] ? resolveCut(text, merged[0], visibleColumns) : 0;
  const segments = splitTextForHighlights(
    text.slice(offset),
    merged.map(({ start, end }) => ({
      start: start - offset,
      end: end - offset,
    })),
  );
  return offset ? [{ text: ELLIPSIS, match: false }, ...segments] : segments;
};
