import assert from "node:assert/strict";
import { describeTerminalAddress } from "../../lib/terminalConnectionModel";
import { parseSearchWords } from "../../lib/wordSearch";
import type { StoredChat } from "../../stores/ChatHistoryStore";
import {
  buildListPanelChatSources,
  buildListPanelRows,
  buildListPanelTerminalSources,
  type ListPanelTabKind,
  type ListPanelTabSource,
} from "./listPanelModel";
import {
  buildListPanelSearchGroups,
  highlightRowDetail,
  type ListPanelEntry,
  type ListPanelGroupId,
} from "./listPanelSearch";

const runCase = (name: string, fn: () => void): void => {
  fn();
  console.log(`PASS ${name}`);
};

const rowsOf = (sources: ListPanelTabSource[]) =>
  buildListPanelRows({
    sources,
    ownedTabIds: sources.map((source) => source.id),
    panelIds: [],
    getPanelTabIds: () => [],
    getPanelActiveTabId: () => null,
    globalActiveTabId: null,
  });

const terminal = (title: string, address: string | null = null, hostname?: string) => ({
  id: title,
  title,
  connectionLabel: address ? "SSH" : "本地终端",
  connectionType: address ? "ssh" : "local",
  address,
  hostname,
  runtimeState: "ready",
});
// the last one opened is listed first
const terminalRows = rowsOf(
  buildListPanelTerminalSources([
    terminal("web-prod-1", "deploy@10.0.0.1"),
    terminal("web-prod-2", "deploy@10.0.0.2:2222", "frankfurt-7"),
    terminal("logs web-prod"),
    terminal("scratch"),
    terminal("root@10.0.0.9", "root@10.0.0.9"),
  ]),
);
const chatRows = rowsOf(
  buildListPanelChatSources(
    [
      { id: "c1", title: "Deploy web-prod", loadedMessageCount: 2, isSessionBusy: false, updatedAt: 2, preview: "All pods are healthy" },
      { id: "c2", title: "New Chat", loadedMessageCount: 0, isSessionBusy: false, updatedAt: 1 },
    ],
    { messages: (count) => `${count} messages`, running: "Running", ready: "Ready" },
  ),
);
const stored = (id: string, title: string, preview = ""): StoredChat => ({
  id,
  title,
  displayTitle: title,
  updatedAt: 1,
  messagesCount: 1,
  preview,
  searchTitle: title.toLowerCase(),
  searchText: `${title}\n${preview}`.toLowerCase(),
});

const search = (
  query: string,
  options: {
    kind?: ListPanelTabKind;
    storedChats?: StoredChat[] | null;
    extra?: Partial<Record<ListPanelGroupId, number>>;
    rows?: typeof terminalRows;
  } = {},
) =>
  buildListPanelSearchGroups({
    words: parseSearchWords(query),
    kind: options.kind ?? "terminal",
    terminalRows: options.rows ?? terminalRows,
    chatRows,
    storedChats: options.storedChats === undefined ? [] : options.storedChats,
    extra: options.extra ?? {},
  });
const nameOf = (entry: ListPanelEntry): string =>
  entry.type === "tab" ? entry.row.id : entry.type === "history" ? entry.chat.id : `+${entry.count}`;
const show = (groups: ReturnType<typeof search>): string =>
  groups.map((group) => `${group.id}(${group.total}): ${group.entries.map(nameOf).join(", ")}`).join(" | ");

runCase("a remote tab is described by where it connects to, also after a restart", () => {
  const ssh = (host?: string, port?: number, username?: string, monitorIdentity?: string) =>
    describeTerminalAddress({ config: { type: "ssh", host, port, username } as any, monitorIdentity });
  assert.equal(ssh("Web.example", 22, "deploy"), "deploy@Web.example", "the usual port is not worth a mention");
  assert.equal(ssh("web.example", 2222, "deploy"), "deploy@web.example:2222");
  assert.equal(ssh(undefined, undefined, undefined, "ssh://ops@10.0.0.9:60022"), "ops@10.0.0.9:60022", "a restored tab");
  assert.equal(ssh(undefined, undefined, undefined, "ssh://root@fe80::1:22"), "root@fe80::1", "an IPv6 host");
  assert.equal(ssh(undefined, undefined, undefined, "ssh://@host:22"), "host", "no user known");
  assert.equal(ssh(), null);
  assert.equal(describeTerminalAddress({ config: { type: "local" } as any, monitorIdentity: "local://default" }), null);
});

runCase("a terminal is found by title, host, user, port, type and the name its machine gives itself", () => {
  assert.equal(show(search("PROD web")), "terminal(3): web-prod-2, web-prod-1, logs web-prod | chat(1): c1");
  assert.equal(show(search("10.0.0.1")), "terminal(1): web-prod-1");
  assert.equal(show(search("2222 deploy")), "terminal(1): web-prod-2");
  assert.equal(show(search("local scratch")), "terminal(1): scratch", "the type by its English name in any language");
  assert.equal(show(search("本地 scratch")), "terminal(1): scratch");
  assert.equal(show(search("frankfurt")), "terminal(1): web-prod-2");
  assert.equal(show(search("nothing like it")), "", "no group without a match");
});

runCase("a title that starts with the query comes before one that has it, and that before the other texts", () => {
  const rows = rowsOf(
    buildListPanelTerminalSources([
      terminal("db", "x@db"),
      terminal("rds db logs"),
      terminal("cache", "y@db-cache"),
    ]),
  );
  assert.equal(show(search("db", { rows })), "terminal(3): db, rds db logs, cache");
});

runCase("the kind the list is at comes first; stored chats follow the open ones, without those open in a tab", () => {
  const storedChats = [stored("c1", "Deploy web-prod"), stored("old", "Rollback web-prod"), stored("other", "Else")];
  assert.equal(
    show(search("web-prod", { storedChats })),
    "terminal(3): web-prod-2, web-prod-1, logs web-prod | chat(1): c1 | history(1): old",
  );
  assert.equal(
    show(search("web-prod", { storedChats, kind: "chat" })),
    "chat(1): c1 | history(1): old | terminal(3): web-prod-2, web-prod-1, logs web-prod",
  );
  assert.equal(show(search("pods", { storedChats: null })), "chat(1): c1", "by its last message, while the rest loads");
  assert.equal(show(search("messages")), "", "a chat is not found by its message count");
});

runCase("a group is bounded, says how many are left, and shows them when asked", () => {
  const many = Array.from({ length: 200 }, (_, index) => stored(`h${index}`, `Report ${index}`));
  const [history] = search("report", { storedChats: many });
  assert.equal(history.total, 200);
  assert.equal(history.entries.length, 7);
  assert.equal(nameOf(history.entries[6]), "+50", "thousands are not rendered at once");
  const [more] = search("report", { storedChats: many, extra: { history: 50 } });
  assert.equal(more.entries.length, 57);
  assert.equal(nameOf(more.entries[56]), "+50");
  assert.notEqual(more.entries[56].key, history.entries[6].key, "the way to the next ones is another entry");
  const [all] = search("report", { storedChats: many.slice(0, 56), extra: { history: 50 } });
  assert.equal(all.entries.length, 56);
  assert.equal(all.entries.some((entry) => entry.type === "more"), false);
  const [oneLeft] = search("report", { storedChats: many.slice(0, 7) });
  assert.equal(oneLeft.entries.length, 7, "a single entry left over is shown instead of a way to it");
  assert.equal(oneLeft.entries.some((entry) => entry.type === "more"), false);

  const rows = rowsOf(buildListPanelTerminalSources(Array.from({ length: 80 }, (_, index) => terminal(`host ${index}`))));
  assert.equal(nameOf(search("host", { rows })[0].entries[30]), "+50", "open tabs: all that are left");
  assert.equal(nameOf(search("host", { rows, kind: "chat" })[0].entries[6]), "+74");
});

runCase("the second line of a row shows why it was found", () => {
  const row = (id: string) => [...terminalRows, ...chatRows].find((entry) => entry.id === id)!;
  const detail = (id: string, query: string) =>
    highlightRowDetail(row(id), parseSearchWords(query), 60)
      .map((segment) => (segment.match ? `[${segment.text}]` : segment.text))
      .join("");
  assert.equal(detail("web-prod-2", "2222"), "SSH · deploy@10.0.0.2:[2222]");
  assert.equal(detail("web-prod-2", "frankfurt web"), "[frankfurt]-7", "the machine's name, only when it was what matched");
  assert.equal(detail("web-prod-2", "web"), "SSH · deploy@10.0.0.2:2222");
  assert.equal(detail("root@10.0.0.9", "root"), "SSH", "a title that is the address is not said twice");
  assert.equal(detail("c1", "deploy"), "2 messages");
  assert.equal(detail("c1", "deploy healthy"), "All pods are [healthy]");
  assert.equal(detail("c1", ""), "2 messages");
});

console.log("All ListPanel search extreme tests passed.");
