import type { HighlightSegment } from "../../lib/textSearch";
import {
  foldSearchText,
  highlightWords,
  matchesEveryWord,
} from "../../lib/wordSearch";
import {
  searchStoredChats,
  type StoredChat,
} from "../../stores/ChatHistoryStore";
import type { ListPanelRow, ListPanelTabKind } from "./listPanelModel";

export type ListPanelGroupId = "terminal" | "chat" | "history";

/** An entry of the list: a tab, a stored chat that is in no tab, or the way to the rest of a group. */
export type ListPanelEntry =
  | { type: "tab"; key: string; row: ListPanelRow }
  | { type: "history"; key: string; chat: StoredChat }
  | { type: "more"; key: string; group: ListPanelGroupId; count: number };

export interface ListPanelGroup {
  id: ListPanelGroupId;
  /** Everything found, shown or not. */
  total: number;
  entries: ListPanelEntry[];
}

/** How many entries a group shows before it is asked for more. */
const FIRST_OF_CURRENT_KIND = 30;
const FIRST_OF_OTHERS = 6;
const MORE_STORED_CHATS = 50;

/** How many of the rest a group shows next: open tabs are few, stored chats can be thousands. */
const moreEntries = (id: ListPanelGroupId, rest: number): number =>
  id === "history" ? Math.min(MORE_STORED_CHATS, rest) : rest;

export const listPanelTabKey = (row: Pick<ListPanelRow, "kind" | "id">) =>
  `${row.kind}:${row.id}`;

const searchTextOf = (row: ListPanelRow): string =>
  foldSearchText(
    row.title,
    // a chat's subtitle counts its messages: nothing to know it by
    row.kind === "terminal" ? row.subtitle : undefined,
    row.preview,
    row.keywords,
  );

/**
 * The tabs that have every word. Enter takes the first one, so the likeliest come first: a title that starts with
 * a word typed, then one that has them, then tabs that have it elsewhere; the list's order within each.
 */
const searchRows = (
  rows: readonly ListPanelRow[],
  words: readonly string[],
): ListPanelRow[] => {
  const ranked: [ListPanelRow[], ListPanelRow[], ListPanelRow[]] = [[], [], []];
  for (const row of rows) {
    if (!matchesEveryWord(searchTextOf(row), words)) continue;
    const title = foldSearchText(row.title);
    const rank = !matchesEveryWord(title, words)
      ? 2
      : words.some((word) => title.startsWith(word))
        ? 0
        : 1;
    ranked[rank].push(row);
  }
  return ranked.flat();
};

/**
 * What the search shows: the tabs of the kind the list is at, then the rest, so that a tab is found whichever kind the
 * user looked in. Stored chats follow the chats that are open. Groups without a match are left out.
 */
export const buildListPanelSearchGroups = (input: {
  words: readonly string[];
  kind: ListPanelTabKind;
  terminalRows: readonly ListPanelRow[];
  chatRows: readonly ListPanelRow[];
  /** Null while they load. */
  storedChats: readonly StoredChat[] | null;
  /** Entries asked for beyond the first ones, by group. */
  extra: Partial<Record<ListPanelGroupId, number>>;
}): ListPanelGroup[] => {
  const openChatIds = new Set(input.chatRows.map((row) => row.id));
  const toTab = (row: ListPanelRow): ListPanelEntry => ({
    type: "tab",
    key: listPanelTabKey(row),
    row,
  });
  const group = <T>(
    id: ListPanelGroupId,
    found: readonly T[],
    toEntry: (item: T) => ListPanelEntry,
  ): ListPanelGroup => {
    const first =
      id === input.kind ? FIRST_OF_CURRENT_KIND : FIRST_OF_OTHERS;
    const limit = first + (input.extra[id] ?? 0);
    // a single entry left over takes the same place as the way to it
    const shown = found.length === limit + 1 ? found : found.slice(0, limit);
    const entries = shown.map(toEntry);
    if (shown.length < found.length) {
      entries.push({
        type: "more",
        // another key once more is shown: the cursor then stays in its place, on the first of the new entries
        key: `more:${id}:${shown.length}`,
        group: id,
        count: moreEntries(id, found.length - shown.length),
      });
    }
    return { id, total: found.length, entries };
  };

  const terminals = group(
    "terminal",
    searchRows(input.terminalRows, input.words),
    toTab,
  );
  const chats = [
    group("chat", searchRows(input.chatRows, input.words), toTab),
    group(
      "history",
      searchStoredChats(input.storedChats ?? [], input.words).filter(
        (chat) => !openChatIds.has(chat.id),
      ),
      (chat): ListPanelEntry => ({
        type: "history",
        key: `history:${chat.id}`,
        chat,
      }),
    ),
  ];
  return (
    input.kind === "terminal" ? [terminals, ...chats] : [...chats, terminals]
  ).filter((candidate) => candidate.total > 0);
};

/**
 * The second line of a found tab: its subtitle, or the text that is not shown otherwise when a word is found only
 * there.
 */
export const highlightRowDetail = (
  row: ListPanelRow,
  words: readonly string[],
  visibleColumns: number,
): HighlightSegment[] => {
  const shown = foldSearchText(
    row.title,
    row.kind === "terminal" ? row.subtitle : undefined,
    row.keywords,
  );
  return row.preview && !matchesEveryWord(shown, words)
    ? highlightWords(row.preview, words, visibleColumns)
    : highlightWords(
        row.subtitle,
        row.kind === "terminal" ? words : [],
        visibleColumns,
      );
};
