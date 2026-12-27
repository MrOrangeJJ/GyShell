import assert from "node:assert/strict";
import { ChatHistoryStore, highlightChatPreview, searchStoredChats } from "./ChatHistoryStore";
import { parseSearchWords } from "../lib/wordSearch";

const runCase = async (name: string, fn: () => Promise<void> | void): Promise<void> => {
  await fn();
  console.log(`PASS ${name}`);
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

const listeners = new Set<() => void>();
(globalThis as any).window = {
  addEventListener: (_type: string, listener: () => void) => listeners.add(listener),
  removeEventListener: (_type: string, listener: () => void) => listeners.delete(listener),
};

const createStore = (titles: Record<string, string>) => {
  const summaries = new Map(
    Object.entries(titles).map(([id, title], index) => [
      id,
      { id, title, updatedAt: 1000 - index, messagesCount: 2, lastMessagePreview: `Reply\n to ${title}` },
    ]),
  );
  const state = { reads: 0, failDelete: false, failRename: false, hold: null as Promise<void> | null };
  const store = new ChatHistoryStore({
    getAllChatHistory: async () => {
      state.reads += 1;
      const copy = [...summaries.values()];
      await state.hold;
      return copy;
    },
    deleteChatSessions: async (ids: string[]) => {
      if (state.failDelete) throw new Error("busy");
      ids.forEach((id) => summaries.delete(id));
    },
    renameChatSession: async (id: string, title: string) => {
      if (state.failRename) throw new Error("busy");
      summaries.get(id)!.title = title;
    },
  } as any);
  return { store, state, summaries };
};
const titlesOf = (store: ChatHistoryStore) => store.chats?.map((chat) => chat.displayTitle);

const run = async (): Promise<void> => {
  await runCase("the chats are read while something shows them, once for all, and dropped after", async () => {
    const { store, state } = createStore({ a: "One", b: "Two" });
    assert.equal(store.chats, null);
    const releaseFirst = store.retain();
    const releaseSecond = store.retain();
    await settle();
    assert.deepEqual(titlesOf(store), ["One", "Two"]);
    assert.equal(state.reads, 2, "the second read replaces a list that may be older than its user");
    releaseFirst();
    releaseFirst();
    assert.notEqual(store.chats, null, "still in use; a release counts once");
    releaseSecond();
    assert.equal(store.chats, null);
    assert.equal(listeners.size, 0, "nothing listens any more");
    listeners.forEach((listener) => listener());
    await settle();
    assert.equal(state.reads, 2, "an unused list is not read");
  });

  await runCase("a list released while it loads stays empty, and one asked for again meanwhile arrives", async () => {
    const { store, state } = createStore({ a: "One" });
    let open: () => void = () => undefined;
    state.hold = new Promise((resolve) => {
      open = resolve;
    });
    store.retain()();
    open();
    await settle();
    assert.equal(store.chats, null);
    state.hold = new Promise((resolve) => {
      open = resolve;
    });
    store.retain()();
    const release = store.retain();
    open();
    state.hold = null;
    await settle();
    assert.deepEqual(titlesOf(store), ["One"]);
    release();
  });

  await runCase("the shown list follows renames at once, and activity without a read per message", async () => {
    const { store, state, summaries } = createStore({ a: "One", b: "Two" });
    const release = store.retain();
    await settle();
    store.noteUiUpdate({ type: "SESSION_RENAMED", sessionId: "b", title: "Second" });
    assert.deepEqual(titlesOf(store), ["One", "Second"]);
    assert.equal(searchStoredChats(store.chats!, parseSearchWords("second")).length, 1, "found by its new title");
    const reads = state.reads;
    summaries.set("c", { id: "c", title: "Three", updatedAt: 2000, messagesCount: 1, lastMessagePreview: "" });
    for (let index = 0; index < 50; index += 1) {
      store.noteUiUpdate({ type: "APPEND_CONTENT", sessionId: "a" });
      store.noteUiUpdate({ type: "ADD_MESSAGE", sessionId: "c", message: { role: "user" } } as any);
      store.noteUiUpdate({ type: "DONE", sessionId: "c" });
    }
    await settle();
    assert.equal(state.reads, reads, "not while the updates come");
    await new Promise((resolve) => setTimeout(resolve, 600));
    assert.equal(state.reads, reads + 1, "once after them");
    assert.equal(store.chats?.length, 3);
    listeners.forEach((listener) => listener());
    await settle();
    assert.equal(state.reads, reads + 2, "read again when the window gets the focus back");
    release();
  });

  await runCase("deleted chats leave the list at once and are back when the delete fails", async () => {
    const { store, state } = createStore({ a: "One", b: "Two", c: "Three" });
    const release = store.retain();
    await settle();
    const deleting = store.deleteChats(["a", "c"]);
    assert.deepEqual(titlesOf(store), ["Two"]);
    await deleting;
    await settle();
    assert.deepEqual(titlesOf(store), ["Two"]);
    state.failDelete = true;
    await assert.rejects(store.deleteChats(["b"]), /busy/);
    await settle();
    assert.deepEqual(titlesOf(store), ["Two"]);
    state.failRename = true;
    await assert.rejects(store.renameChat("b", "Renamed"), /busy/);
    await settle();
    assert.deepEqual(titlesOf(store), ["Two"], "a failed rename shows the stored title");
    release();
  });

  await runCase("chats are found by title and last message, titles first, newest first within each", async () => {
    const { store, summaries } = createStore({});
    const add = (id: string, title: string, lastMessagePreview: string, updatedAt: number) =>
      summaries.set(id, { id, title, updatedAt, messagesCount: 2, lastMessagePreview });
    add("1", "Kernel panic", "The nginx worker is fine", 5);
    add("2", "nginx returns 502", "Keepalive was too long", 4);
    add("3", "Reload nginx", "Done", 3);
    add("4", "[MENTION_TAB:#web##id-1#] is slow", "It is the\n  DISK", 2);
    const release = store.retain();
    await settle();
    const find = (query: string) => searchStoredChats(store.chats!, parseSearchWords(query)).map((chat) => chat.id);
    assert.deepEqual(find("nginx"), ["2", "3", "1"]);
    assert.deepEqual(find("nginx keepalive"), ["2"], "one word in each");
    assert.deepEqual(find("@web disk"), ["4"], "a mention as it is shown");
    assert.deepEqual(find("id-1"), [], "never by what a mention hides");
    assert.equal(find("").length, 4);
    const chat = store.chats!.find((entry) => entry.id === "2")!;
    assert.equal(highlightChatPreview(chat, ["502"], 40), null, "the title says why");
    assert.deepEqual(highlightChatPreview(chat, ["502", "long"], 40), [
      { text: "Keepalive was too ", match: false },
      { text: "long", match: true },
    ]);
    release();
  });

  await runCase("five thousand chats are searched well within a key press", async () => {
    const { store } = createStore(
      Object.fromEntries(Array.from({ length: 5000 }, (_, index) => [`id-${index}`, `Chat ${index} about something`])),
    );
    const release = store.retain();
    await settle();
    const startedAt = performance.now();
    for (const query of ["c", "ch", "chat", "chat 4", "chat 49", "chat 499 some"]) {
      searchStoredChats(store.chats!, parseSearchWords(query));
    }
    const each = (performance.now() - startedAt) / 6;
    assert.ok(each < 16, `${each.toFixed(1)} ms per key`);
    release();
  });
  console.log("All chat history store extreme tests passed.");
};

run().catch((error) => {
  console.error(error);
  process.exit(1);
});
