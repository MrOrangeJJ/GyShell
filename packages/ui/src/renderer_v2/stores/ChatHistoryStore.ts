import { action, makeObservable, observable, runInAction } from "mobx";
import {
  isChatSessionActivityUpdate,
  renderMentionText,
} from "@gyshell/shared";
import { normalizeSessionTitleText } from "../lib/sessionTitleDisplay";
import {
  foldSearchText,
  highlightWords,
  matchesEveryWord,
} from "../lib/wordSearch";
import type { HighlightSegment } from "../lib/textSearch";
import type { ChatStore } from "./ChatStore";

/** A stored chat as the lists of chats show and search it. */
export interface StoredChat {
  id: string;
  /** As stored; what is shown is `displayTitle`. */
  title: string;
  displayTitle: string;
  updatedAt: number;
  messagesCount: number;
  /** The beginning of its last message. */
  preview: string;
  searchTitle: string;
  searchText: string;
}

type StoredChatSummary = Awaited<
  ReturnType<ChatStore["getAllChatHistory"]>
>[number];

/** Chats keep changing while an agent works; the list follows at most this often. */
const RELOAD_INTERVAL_MS = 500;

const toStoredChat = (
  chat: Pick<
    StoredChat,
    "id" | "title" | "updatedAt" | "messagesCount" | "preview"
  >,
): StoredChat => {
  const displayTitle = normalizeSessionTitleText(chat.title);
  return {
    ...chat,
    displayTitle,
    searchTitle: foldSearchText(displayTitle),
    searchText: foldSearchText(displayTitle, chat.preview),
  };
};

const fromSummary = (summary: StoredChatSummary): StoredChat =>
  toStoredChat({
    id: String(summary.id),
    title: String(summary.title || ""),
    updatedAt: Number(summary.updatedAt) || 0,
    messagesCount: Number(summary.messagesCount) || 0,
    preview: renderMentionText(String(summary.lastMessagePreview || ""))
      .replace(/\s+/g, " ")
      .trim(),
  });

/** The chats that have every word in their title or last message; those that have them in the title come first. */
export const searchStoredChats = (
  chats: readonly StoredChat[],
  words: readonly string[],
): readonly StoredChat[] => {
  if (words.length === 0) return chats;
  const byTitle: StoredChat[] = [];
  const byPreview: StoredChat[] = [];
  for (const chat of chats) {
    if (!matchesEveryWord(chat.searchText, words)) continue;
    (matchesEveryWord(chat.searchTitle, words) ? byTitle : byPreview).push(
      chat,
    );
  }
  return [...byTitle, ...byPreview];
};

/** The last message with the found words marked, when the title alone does not say why the chat was found. */
export const highlightChatPreview = (
  chat: Pick<StoredChat, "preview" | "searchTitle">,
  words: readonly string[],
  visibleColumns: number,
): HighlightSegment[] | null =>
  matchesEveryWord(chat.searchTitle, words)
    ? null
    : highlightWords(chat.preview, words, visibleColumns);

/**
 * Every stored chat, open in a tab or not, newest first: what the tab search and the history dialog look in. Loaded
 * while something shows it (`retain`) and dropped after, so an idle window does not hold thousands of titles. While
 * shown it follows the chats' updates; a chat deleted by another window or a remote client announces nothing, so the
 * list is also read again when this window gets the focus back.
 */
export class ChatHistoryStore {
  /** Null until loaded. */
  chats: readonly StoredChat[] | null = null;
  private users = 0;
  private loading = false;
  private loadAgain = false;
  private reloadTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly chat: ChatStore) {
    makeObservable(this, {
      chats: observable.ref,
      retain: action,
      noteUiUpdate: action,
    });
  }

  retain(): () => void {
    this.users += 1;
    if (this.users === 1) window.addEventListener("focus", this.reload);
    this.reload();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.users -= 1;
      if (this.users > 0) return;
      window.removeEventListener("focus", this.reload);
      if (this.reloadTimer !== null) clearTimeout(this.reloadTimer);
      this.reloadTimer = null;
      runInAction(() => {
        this.chats = null;
      });
    };
  }

  /** Reads the list again; the one shown stays until the new one is there. */
  readonly reload = (): void => {
    if (this.loading) {
      this.loadAgain = true;
      return;
    }
    void this.load();
  };

  private async load(): Promise<void> {
    this.loading = true;
    do {
      this.loadAgain = false;
      const summaries = await this.chat.getAllChatHistory();
      if (this.users === 0) break;
      runInAction(() => {
        this.chats = summaries.map(fromSummary);
      });
    } while (this.loadAgain);
    this.loading = false;
  }

  /** An update of any chat, open in this window or not. */
  noteUiUpdate(update: {
    type?: unknown;
    sessionId?: unknown;
    title?: unknown;
  }): void {
    if (this.chats === null) return;
    if (update.type === "SESSION_RENAMED") {
      const title = String(update.title ?? "");
      this.chats = this.chats.map((chat) =>
        chat.id === update.sessionId ? toStoredChat({ ...chat, title }) : chat,
      );
      return;
    }
    // a user message moves its chat up, a finished run leaves a new last message
    if (update.type !== "DONE" && !isChatSessionActivityUpdate(update as any)) {
      return;
    }
    this.reloadTimer ??= setTimeout(() => {
      this.reloadTimer = null;
      this.reload();
    }, RELOAD_INTERVAL_MS);
  }

  /** Deletes chats for good. They leave the list at once and come back when the delete fails, which it reports. */
  async deleteChats(ids: readonly string[]): Promise<void> {
    const deleted = new Set(ids);
    runInAction(() => {
      this.chats = this.chats?.filter((chat) => !deleted.has(chat.id)) ?? null;
    });
    try {
      await this.chat.deleteChatSessions([...ids]);
    } finally {
      this.reload();
    }
  }

  /** Renames a chat. The list shows the new title at once, and the old one again when that fails. */
  async renameChat(id: string, title: string): Promise<void> {
    this.noteUiUpdate({ type: "SESSION_RENAMED", sessionId: id, title });
    try {
      await this.chat.renameChatSession(id, title);
    } catch (error) {
      this.reload();
      throw error;
    }
  }
}
