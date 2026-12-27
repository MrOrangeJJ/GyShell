/**
 * Extreme tests for the tab search as it is used: typing, arrows, Enter, Escape, input methods, menus, renames,
 * and where the keyboard is after each.
 *
 * Focus, portals and scrolling need a real page, so the cases run the real components on a real AppStore inside a
 * Chromium renderer (Electron), with only the preload API replaced.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../../../../../..");
const electronBin = path.join(repoRoot, "node_modules/.bin/electron");
const esbuildBin = path.join(repoRoot, "node_modules/.bin/esbuild");

if (!fs.existsSync(electronBin)) {
  console.log("SKIP tab list tests (electron binary unavailable)");
  process.exit(0);
}

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "gyshell-tab-list-"));
// Written next to the component so esbuild resolves the workspace node_modules.
const entryPath = path.join(here, `__tabListEntry.${process.pid}.tsx`);
fs.writeFileSync(
  entryPath,
  [
    `import * as React from "react";`,
    `import { createRoot } from "react-dom/client";`,
    `import { flushSync } from "react-dom";`,
    `import { AppStore } from "../../stores/AppStore";`,
    `import { ListPanel } from "./ListPanel";`,
    `import { CompactPanelTabSelect } from "../Layout/CompactPanelTabSelect";`,
    `(globalThis as any).TabListModule = { React, createRoot, flushSync, AppStore, ListPanel, CompactPanelTabSelect };`,
  ].join("\n"),
);
const bundle = spawnSync(
  esbuildBin,
  [
    entryPath,
    "--bundle",
    "--format=iife",
    `--outfile=${path.join(workDir, "tabList.js")}`,
    "--loader:.css=text",
    "--loader:.scss=text",
    "--loader:.svg=text",
    "--loader:.png=dataurl",
    '--define:process.env.NODE_ENV="production"',
    "--jsx=automatic",
  ],
  { cwd: repoRoot, encoding: "utf8" },
);
fs.rmSync(entryPath, { force: true });
if (bundle.status !== 0) {
  console.error("FAIL could not bundle the tab list");
  console.error(bundle.stderr || bundle.stdout);
  process.exit(1);
}

const harness = () => {
  const { React, createRoot, AppStore, ListPanel, CompactPanelTabSelect } = (window as any).TabListModule;
  const h = React.createElement;
  const wait = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));
  const asked: any[] = [];
  let chats: any[] = [];
  let deletedIds = new Set<string>();
  /** Tabs another window has. */
  const elsewhere = new Set<string>();

  const never = () => () => undefined;
  (window as any).gyshell = {
    system: { platform: "darwin" },
    agent: {
      registerSession: async () => undefined,
      unregisterSession: async () => undefined,
      listSessionSummaries: async () => chats.filter((chat) => !deletedIds.has(chat.id)),
      getSessionMetadata: async (id: string) => {
        const chat = chats.find((entry) => entry.id === id && !deletedIds.has(id));
        if (!chat) throw new Error(`Session not found: ${id}`);
        return { metadata: chat };
      },
      getSessionSnapshot: async () => null,
      getUiMessages: async () => [],
      loadChatSession: async () => null,
      renameSession: async (id: string, title: string) => {
        const chat = chats.find((entry) => entry.id === id);
        if (chat) chat.title = title;
      },
    },
    terminal: { kill: async () => undefined, reconnect: async () => undefined, list: async () => ({ terminals: [] }) },
    windowing: {
      collectChatDrafts: async () => [],
      leaveChatDrafts: async () => undefined,
      showTab: async (target: any) => {
        asked.push(target);
        return { ok: elsewhere.has(target.tabId) };
      },
    },
    monitor: { onSnapshot: never },
    settings: { set: async () => undefined },
    uiSettings: { set: async () => undefined },
  };

  let root: any = null;
  let store: any = null;
  /** The panels around the list: each gives the keyboard to its tab when asked, as TerminalPanel and ChatPanel do. */
  const Panels = (window as any).TabListModule.React.memo(() => {
    const [, update] = React.useState(0);
    React.useEffect(() => {
      const timer = setInterval(() => {
        const request = store.tabFocusRequest;
        if (request) {
          store.consumeTabFocusRequest(request.nonce);
          (document.getElementById(request.kind) as HTMLElement).focus();
          (window as any).focusedTab = request.tabId;
        }
        update((value: number) => value + 1);
      }, 5);
      return () => clearInterval(timer);
    }, []);
    const listPanelId = store.layout.getPrimaryPanelId("listPanel");
    const requests = {
      store,
      onRequestCloseTabsByKind: (kind: string, ids: string[]) =>
        kind === "chat" ? store.chat.closeSession(ids[0]) : void store.closeTab(ids[0]),
      onRequestOpenTabInDetachedWindow: (tab: any) => asked.push({ detach: tab }),
    };
    return h(
      "div",
      null,
      h("textarea", { id: "terminal" }),
      h("textarea", { id: "chat" }),
      listPanelId ? h(ListPanel, { ...requests, panelId: listPanelId }) : null,
      h("div", { id: "extra" }),
    );
  });

  /** A window with these terminals and stored chats, and the Tab List panel. */
  const setUp = async (options: { terminals?: any[]; chats?: any[]; viewport?: [number, number] }) => {
    root?.unmount();
    document.getElementById("root")!.replaceChildren();
    asked.length = 0;
    deletedIds = new Set();
    elsewhere.clear();
    chats = (options.chats ?? []).map((chat, index) => ({ updatedAt: 1000 - index, messagesCount: 2, ...chat }));
    store = new AppStore();
    store.isBootstrapped = true;
    store.chat.sessionInventoryHydrated = true;
    const set = (terminals: any[]) =>
      store.reconcileTerminalTabs({
        terminals: terminals.map((entry) => ({
          type: "local",
          cols: 80,
          rows: 24,
          runtimeState: "ready",
          ...(typeof entry === "string" ? { id: entry, title: entry } : entry),
        })),
      });
    set(options.terminals ?? []);
    store.layout.isReady = true;
    store.layout.setViewport(...(options.viewport ?? [1600, 900]));
    for (const kind of ["terminal", "chat", "listPanel"]) store.layout.ensurePrimaryPanelForKind(kind);
    root = createRoot(document.getElementById("root")!);
    root.render(h(Panels));
    await wait();
    document.getElementById("terminal")!.focus();
    (window as any).focusedTab = null;
    return { set };
  };

  const field = () => {
    const fields = [...document.querySelectorAll<HTMLInputElement>(".search-field-input")];
    return fields[fields.length - 1];
  };
  const write = (input: HTMLInputElement, text: string) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
    input.dispatchEvent(new InputEvent("input", { bubbles: true }));
  };
  const type = async (text: string) => {
    write(document.activeElement as HTMLInputElement, text);
    await wait();
  };
  const press = async (key: string, init: KeyboardEventInit & { keyCode?: number } = {}) => {
    const target = document.activeElement ?? document.body;
    const event = new KeyboardEvent("keydown", { key, code: key.length === 1 ? `Key${key.toUpperCase()}` : key, bubbles: true, cancelable: true, ...init });
    target.dispatchEvent(event);
    await wait();
    return event.defaultPrevented;
  };
  /** The user goes to the search field of the panel. */
  const search = async () => {
    document.querySelector<HTMLInputElement>(".tab-list .search-field-input")!.focus();
    await wait();
  };
  const list = () =>
    [...document.querySelectorAll<HTMLElement>(".tab-list [role='option']")].map(
      (row) =>
        `${row.getAttribute("aria-selected") === "true" ? ">" : ""}${row.querySelector(".list-panel-row-title")?.textContent ?? row.textContent}`,
    );
  const row = (text: string) =>
    [...document.querySelectorAll<HTMLElement>(".tab-list [role='option']")].find((entry) => entry.textContent!.includes(text))!;
  const click = async (element: Element, type = "click") => {
    element.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: type === "contextmenu" ? 2 : 0 }));
    element.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }));
    await wait();
  };
  /** Where the keyboard is. */
  const at = () => {
    const active = document.activeElement as HTMLElement | null;
    return active === field() && active ? "search" : active?.id || active?.className || "nowhere";
  };
  const opened = () => (window as any).focusedTab;
  const tabs = ["web-1", "web-2", "logs", "db"];
  const stored = [
    { id: "s1", title: "Deploy web to Frankfurt", lastMessagePreview: "All pods are healthy" },
    { id: "s2", title: "Kernel panic", lastMessagePreview: "web-9 needs new firmware" },
  ];

  (window as any).__cases = {
    async typeAndEnter() {
      await setUp({ terminals: tabs, chats: stored });
      await search();
      const start = { at: at(), list: list() };
      await type("web");
      const found = list();
      const active = field().getAttribute("aria-activedescendant");
      const activeText = active && document.getElementById(active)?.textContent;
      await press("ArrowDown");
      await press("Enter");
      return { start, found, activeText, at: at(), opened: opened(), query: field().value, list: list(), current: row("web-1").getAttribute("aria-current") };
    },
    async escape() {
      await setUp({ terminals: tabs });
      document.getElementById("chat")!.focus();
      await search();
      await type("logs");
      const first = await press("Escape").then(() => ({ query: field().value, at: at(), list: list().length }));
      await press("Escape");
      return { first, at: at() };
    },
    async openerGone() {
      await setUp({ terminals: tabs });
      const passing = document.createElement("textarea");
      document.body.append(passing);
      passing.focus();
      await search();
      passing.remove();
      await press("Escape");
      return at();
    },
    async emptyQueryArrows() {
      await setUp({ terminals: tabs });
      await search();
      const enter = await press("Enter").then(() => opened());
      await press("ArrowDown");
      await press("ArrowDown");
      const cursor = list();
      await press("Enter");
      return { enter, cursor, opened: opened() };
    },
    async composition() {
      await setUp({ terminals: ["生产-1", "测试"], chats: stored });
      await search();
      const input = field();
      input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      write(input, "sheng'chan");
      await wait();
      const composing = { shown: input.value, list: list() };
      const keys = [];
      for (const key of ["ArrowDown", "Enter", "Escape"]) keys.push(await press(key, { isComposing: true, keyCode: 229 }));
      const afterKeys = { shown: input.value, at: at(), opened: opened(), list: list() };
      write(input, "生产");
      input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "生产" }));
      await wait(5);
      await press("Enter"); // the Enter some input methods send after the word is chosen
      const chosen = { list: list(), opened: opened(), at: at() };
      await wait(80);
      await press("Enter");
      return { composing, keys, afterKeys, chosen, opened: opened() };
    },
    async clicks() {
      await setUp({ terminals: tabs, chats: stored });
      field().focus();
      await type("web");
      await click(row("web-2"));
      const first = { opened: opened(), at: at(), query: field().value };
      await click(row("Deploy web"));
      await wait();
      const groups = [...document.querySelectorAll(".list-panel-group")].map((group) => group.textContent);
      return { first, second: opened(), at: at(), groups, tab: store.chat.getSessionById("s1")?.title };
    },
    async deletedMeanwhile() {
      await setUp({ terminals: tabs, chats: stored });
      await search();
      await type("kernel");
      deletedIds.add("s2");
      await press("Enter");
      await wait();
      return {
        notice: document.querySelector(".list-panel-notice")?.textContent,
        list: list(),
        session: store.chat.getSessionById("s2"),
        at: at(),
        query: field().value,
      };
    },
    async listChangesUnderCursor() {
      const { set } = await setUp({ terminals: tabs });
      await search();
      await type("web");
      await press("ArrowDown");
      const before = list();
      set([...tabs, "web-3"]);
      await wait();
      const added = list();
      set(["web-2", "logs", "db", "web-3"]);
      await wait();
      return { before, added, gone: list(), at: at(), query: field().value };
    },
    async scrollStays() {
      const many = Array.from({ length: 60 }, (_, index) => `host-${index}`);
      const { set } = await setUp({ terminals: many });
      const body = document.querySelector<HTMLElement>(".list-panel-body")!;
      body.scrollTop = 400;
      await search();
      await type("host");
      const whileSearching = body.scrollTop;
      await press("Escape");
      const afterEscape = body.scrollTop;
      set([...many, "late"]);
      await wait();
      const anchored = body.scrollTop;
      for (let index = 0; index < 3; index += 1) await press("ArrowDown");
      const cursorVisible = (() => {
        const cursor = body.querySelector("[aria-selected='true']")!.getBoundingClientRect();
        const box = body.getBoundingClientRect();
        return cursor.top >= box.top - 1 && cursor.bottom <= box.bottom + 1;
      })();
      return { whileSearching, afterEscape, anchored: anchored >= 400, cursorVisible };
    },
    async rowMenuAndRename() {
      await setUp({ terminals: tabs, chats: stored });
      store.chat.ensureSession("s1", "Deploy web to Frankfurt");
      await wait();
      await search();
      await type("frankfurt");
      await press("F10", { shiftKey: true });
      const items = [...document.querySelectorAll(".gy-menu-item-label")].map((item) => item.textContent);
      await press("Escape");
      const afterMenu = { at: at(), list: list() };
      await press("F10", { shiftKey: true });
      (document.activeElement as HTMLElement).click();
      await wait();
      const renaming = at();
      await type("Frankfurt rollout");
      const composingEnter = await press("Enter", { isComposing: true }).then(() => at());
      await press("Enter");
      await wait();
      const renamed = { at: at(), list: list(), stored: chats[0].title };
      await click(row("Frankfurt rollout"), "contextmenu");
      const pointerMenu = [...document.querySelectorAll<HTMLElement>(".gy-menu-item")];
      pointerMenu[pointerMenu.length - 1].click();
      await wait();
      return { items, afterMenu, renaming, composingEnter, renamed, closed: store.chat.getSessionById("s1"), at: at(), list: list() };
    },
    async renameKeys() {
      const results: Record<string, unknown> = {};
      for (const name of ["Save", "Cancel"]) {
        await setUp({ terminals: tabs });
        store.chat.ensureSession("c", "Old title");
        await wait();
        await search();
        await type("old title");
        await press("F10", { shiftKey: true });
        (document.activeElement as HTMLElement).click();
        await wait();
        await type("New title");
        document.querySelector<HTMLElement>(`.list-panel-row-rename-action[aria-label="${name}"]`)!.focus();
        await press("ArrowDown");
        const kept = !!document.querySelector(".is-renaming");
        await press("Escape");
        results[name] = `${kept ? "open" : "gone"}, then ${document.querySelector(".is-renaming") ? "open" : "ended"} at ${at()}, ${list()[0]}`;
      }
      return results;
    },
    async historyRenameKeys() {
      await setUp({ terminals: tabs, chats: stored });
      document.querySelectorAll<HTMLElement>(".list-panel-mode-tab")[1].click();
      await wait();
      document.querySelector<HTMLElement>(".list-panel-add")!.click();
      await wait(60);
      document.querySelector<HTMLElement>(".chat-history-item-rename")!.click();
      await wait();
      const input = () => document.querySelector<HTMLInputElement>(".chat-history-item-edit-input");
      input()!.focus();
      await type("部署 web");
      const keys = [];
      for (const key of ["Escape", "Enter"]) {
        await press(key, { isComposing: true, keyCode: 229 });
        keys.push(input()?.value);
      }
      await press("Escape");
      const cancelled = { editing: !!input(), dialog: !!document.querySelector(".chat-history-panel"), title: chats[0].title };
      document.querySelector<HTMLElement>(".chat-history-item-rename")!.click();
      await wait();
      input()!.focus();
      await type("部署 web");
      await press("Enter");
      return { keys, cancelled, renamed: chats[0].title };
    },
    async closeByPointer() {
      await setUp({ terminals: tabs });
      await search();
      await type("web");
      await click(row("web-2").querySelector(".list-panel-row-close")!);
      return { list: list(), at: at(), opened: opened() };
    },
    async keysOutsideTheField() {
      const open = async () => {
        await setUp({ terminals: tabs, chats: stored });
        document.getElementById("chat")!.focus();
        await search();
      };
      const modeTab = (index: number) => document.querySelectorAll<HTMLElement>(".list-panel-mode-tab")[index];
      const add = () => document.querySelector<HTMLElement>(".tab-list .list-panel-add")!;
      const results: Record<string, unknown> = {};
      await open();
      await type("web");
      modeTab(1).focus();
      modeTab(1).click();
      await wait();
      results.changedKind = { at: at(), query: field().value };
      // Escape on a button: clears first, then gives the keyboard back
      add().focus();
      await press("Escape");
      const cleared = { query: field().value, at: at() };
      add().focus();
      await press("Escape");
      results.escape = { cleared, at: at() };
      // arrows on a button, and with the keyboard on the list itself (a press between its parts)
      await open();
      add().focus();
      await press("ArrowDown");
      const onButton = { at: at(), list: list() };
      document.querySelector<HTMLElement>(".tab-list")!.focus();
      await press("ArrowDown");
      results.arrows = { onButton, onList: { at: at(), list: list() } };
      // Enter and Space stay the button's
      add().focus();
      results.enterIsTheButtons = !(await press("Enter")) && !(await press(" ")) && document.activeElement === add();
      // a menu opened from here has its own keys, and gives the keyboard back to its button
      add().focus();
      add().click();
      await wait();
      await press("ArrowDown");
      await press("PageDown"); // nothing to a menu, and still not the list's
      const inMenu = !!document.activeElement?.closest(".gy-menu");
      await press("Escape");
      results.menu = { inMenu, gone: !document.querySelector(".gy-menu"), onButton: document.activeElement === add(), cursor: list().some((entry) => entry.startsWith(">")) };
      // and so has the history dialog
      modeTab(1).click();
      await wait();
      add().click();
      await wait();
      const dialog = !!document.querySelector(".chat-history-panel");
      await press("Escape");
      results.dialog = { shown: dialog, gone: !document.querySelector(".chat-history-panel"), listKeptIt: at() !== "chat" };
      // an input method's Escape cancels what is composed, nothing else
      field().focus();
      field().dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      await press("Escape", { isComposing: true, keyCode: 229 });
      results.composing = at();
      return results;
    },
    async createTabs() {
      await setUp({ terminals: tabs });
      store.settings = { connections: { ssh: [] } };
      const known = new Set(store.terminalTabs.map((tab: any) => tab.id));
      const add = () => {
        const buttons = document.querySelectorAll<HTMLElement>(".tab-list .list-panel-add");
        return buttons[buttons.length - 1];
      };
      const addLocal = async () => {
        add().click();
        await wait();
        document.querySelector<HTMLElement>(".gy-menu-item")!.click();
        await wait();
      };
      await search();
      await addLocal();
      const terminal = { at: at(), opened: store.terminalTabs.some((tab: any) => tab.id === opened() && !known.has(tab.id)) };
      document.querySelectorAll<HTMLElement>(".list-panel-mode-tab")[1].click();
      await wait();
      add().click();
      await wait();
      const chat = at();
      // no terminal panel in the window
      await setUp({ terminals: ["hidden"] });
      store.settings = { connections: { ssh: [] } };
      store.layout.removePanel(store.layout.getPrimaryPanelId("terminal"));
      await addLocal();
      return { terminal, chat, withoutPanel: { listed: list().length, panel: store.layout.getPrimaryPanelId("terminal"), opened: opened() } };
    },
    async otherWindowAndNoRoom() {
      await setUp({ terminals: tabs });
      store.suppressTabs("terminal", ["logs"]);
      elsewhere.add("logs");
      await wait();
      const marked = { icon: !!row("logs").querySelector(".list-panel-row-window"), name: row("logs").getAttribute("aria-label") };
      await search();
      await type("logs");
      await press("Enter");
      const moved = { asked: [...asked], at: at(), query: field().value };
      asked.length = 0;
      store.layout.removePanel(store.layout.getPrimaryPanelId("terminal"));
      store.layout.setViewport(560, 300);
      await wait();
      field().focus();
      await type("db");
      await press("Enter");
      return { marked, moved, noRoom: [...asked] };
    },
    async names() {
      const long = "a very long name that no list has room for and that ends with zebra";
      await setUp({ terminals: [{ id: "t", title: long, type: "ssh", runtimeState: "exited", monitorIdentity: "ssh://ops@10.0.0.9:22" }], chats: [{ id: "s", title: `chat about ${long}`, lastMessagePreview: "" }] });
      const panel = document.querySelector<HTMLElement>(".tab-list")!;
      panel.style.width = "260px";
      await wait(60);
      await search();
      await type("zebra");
      const options = [...document.querySelectorAll<HTMLElement>(".tab-list [role='option']")];
      return { shownCut: options.map((option) => option.querySelector(".list-panel-row-title")!.textContent!.startsWith("...")), names: options.map((option) => option.getAttribute("aria-label")!.split(" · 2")[0].replace(/, [^,]*ago$|, now$|, \d+\/.*$/, "")) };
    },
    async rowsOfOtherWindows() {
      await setUp({ terminals: tabs, chats: stored });
      store.chat.ensureSession("s1", "Deploy web to Frankfurt");
      store.suppressTabs("terminal", ["web-1"]);
      store.suppressTabs("chat", ["s1"]);
      await search();
      await type("web");
      const describe = async (text: string) => {
        const entry = row(text);
        await click(entry, "contextmenu");
        const menu = [...document.querySelectorAll(".gy-menu-item-label")].map((item) => item.textContent);
        await press("Escape");
        return { drag: entry.draggable, close: !!entry.querySelector(".list-panel-row-close"), menu };
      };
      return { here: await describe("web-2"), terminal: await describe("web-1"), chat: await describe("Deploy web") };
    },
    async compactMenu() {
      await setUp({ terminals: tabs });
      const chosen: string[] = [];
      const closed: string[] = [];
      const labels = { filterTabs: "Filter", clear: "Clear", noResults: (q: string) => `No ${q}`, stackedTabs: (n: number) => `All ${n}` };
      const Menu = ({ names }: { names: string[] }) => {
        const [open, setOpen] = React.useState(names);
        return h(CompactPanelTabSelect, {
          panelId: "panel", panelKind: "terminal", value: open[2], labels,
          options: open.map((name: string) => ({ value: name, label: name.slice(0, 6), fullLabel: name, detail: `ops@${name}.example`, closeTitle: "Close",
            onClose: () => { closed.push(name); setOpen((list: string[]) => list.filter((entry) => entry !== name)); } })),
          onChange: (value: string) => chosen.push(value),
        });
      };
      const menuRoot = createRoot(document.getElementById("extra")!);
      const options = () => [...document.querySelectorAll(".gyshell-compact-tab-option")].map((option) => `${option.classList.contains("is-cursor") ? ">" : ""}${option.querySelector(".gyshell-compact-tab-option-label")!.firstChild!.textContent}`);
      const toggle = () => document.querySelector<HTMLElement>(".gyshell-compact-tab-stack-toggle")!;
      const shell = () => document.querySelector(".gyshell-compact-tab-select-shell");
      menuRoot.render(h(Menu, { key: "few", names: ["one", "two", "three"] }));
      await wait();
      await click(toggle());
      const few = { filter: !!document.querySelector(".gyshell-compact-tab-filter"), options: options() };
      await press("ArrowUp");
      await press("Enter");
      const picked = { chosen: [...chosen], open: options().length, onTrigger: document.activeElement === shell() };
      menuRoot.render(h(Menu, { key: "many", names: Array.from({ length: 9 }, (_, index) => `server-${index}`) }));
      await wait();
      await click(toggle());
      const many = { at: at(), options: options() };
      await type("7.example");
      const byDetail = options();
      await press("Escape");
      const cleared = { count: options().length, at: at() };
      await type("server");
      await click(document.querySelector(".gyshell-compact-tab-option-close")!);
      const afterClose = { closed: [...closed], count: options().length, at: at() };
      await press("Escape");
      await press("Escape");
      const closedMenu = { open: options().length, onTrigger: document.activeElement === shell() };
      // tabs closed while the menu is open leave the filter, with the keyboard and the query in it
      menuRoot.render(h(Menu, { key: "eight", names: Array.from({ length: 8 }, (_, index) => `host-${index}`) }));
      await wait();
      await click(toggle());
      await type("host");
      await click(document.querySelector(".gyshell-compact-tab-option-close")!);
      const seven = { at: at(), query: field().value, count: options().length };
      await press("ArrowDown");
      await press("Enter");
      const seventh = chosen[chosen.length - 1];
      await click(toggle());
      const reopened = { filter: !!document.querySelector(".gyshell-compact-tab-filter"), count: options().length };
      await press("Escape");
      await click(toggle());
      const beforeLeaving = document.querySelectorAll(".gyshell-compact-tab-menu").length;
      await search();
      return { seven, seventh, reopened, few, picked, many, byDetail, cleared, afterClose, closedMenu, left: { beforeLeaving, open: document.querySelectorAll(".gyshell-compact-tab-menu").length, at: at() } };
    },
  };
};

fs.writeFileSync(
  path.join(workDir, "harness.html"),
  `<!doctype html><html><head><style>
    .list-panel-body { height: 200px; overflow: auto; }
    .list-panel-row { height: 48px; overflow: hidden; }
  </style></head><body><div id="root"></div><script>var __name = (value) => value;</script><script src="./tabList.js"></script><script>(${harness.toString()})()</script></body></html>`,
);
fs.writeFileSync(
  path.join(workDir, "main.js"),
  `
const { app, BrowserWindow } = require("electron");
const path = require("path");
app.disableHardwareAcceleration();
app.commandLine.appendSwitch("no-sandbox");
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 1200, height: 900,
    webPreferences: { contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  const errors = [];
  win.webContents.on("console-message", (_e, level, message) => { if (level >= 3) errors.push(message); });
  // a case that never ends (the keyboard passed back and forth) is a failure, not a hanging run
  setTimeout(() => { console.error("the cases did not end"); app.exit(1); }, 60000).unref();
  await win.loadFile(path.join(__dirname, "harness.html"));
  // the window is hidden: without this the page never has the focus, and no focus event fires
  win.webContents.debugger.attach();
  await win.webContents.debugger.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: true });
  const out = await win.webContents.executeJavaScript(\`(async () => {
    const results = {};
    for (const [name, fn] of Object.entries(window.__cases)) {
      try { results[name] = { ok: true, value: await fn() }; }
      catch (error) { results[name] = { ok: false, error: String(error && error.stack || error) }; }
    }
    return JSON.stringify(results);
  })()\`);
  console.log("__RESULT__" + JSON.stringify({ results: JSON.parse(out), errors }));
  app.exit(0);
});
`,
);
fs.writeFileSync(
  path.join(workDir, "package.json"),
  JSON.stringify({ name: "tab-list-harness", main: "main.js" }),
);

const { ELECTRON_RUN_AS_NODE: _asNode, ...env } = process.env;
const run = spawnSync(electronBin, [workDir], {
  cwd: repoRoot,
  encoding: "utf8",
  env: { ...env, ELECTRON_DISABLE_SECURITY_WARNINGS: "1" },
});
fs.rmSync(workDir, { recursive: true, force: true });
const marker = (run.stdout || "").split("__RESULT__")[1];
if (!marker) {
  console.error("FAIL harness produced no result");
  console.error(run.stdout);
  console.error(run.stderr);
  process.exit(1);
}
const { results, errors } = JSON.parse(marker.trim());

let failures = 0;
const check = (caseName: string, name: string, expected: unknown): void => {
  const entry = results[caseName];
  try {
    if (!entry?.ok) throw new Error(entry?.error ?? "the case did not run");
    assert.deepEqual(entry.value, expected);
    console.log(`PASS ${name}`);
  } catch (error) {
    failures += 1;
    console.error(`FAIL ${name}`);
    console.error(error instanceof Error ? error.message : error);
  }
};

check("typeAndEnter", "the best match is a type and an Enter away, and has the keyboard", {
  start: { at: "search", list: ["db", "logs", "web-2", "web-1"] },
  found: [">web-2", "web-1", "Deploy web to Frankfurt", "Kernel panic"],
  activeText: "web-2Local",
  at: "terminal",
  opened: "web-1",
  query: "",
  list: ["db", "logs", "web-2", "web-1"],
  current: "true",
});
check("escape", "Escape clears the search, then gives the keyboard back to what had it", {
  first: { query: "", at: "search", list: 4 },
  at: "chat",
});
check("openerGone", "the shown tab takes the keyboard when what had it is gone", "terminal");
check("emptyQueryArrows", "without a query the arrows go through the list, and Enter alone opens nothing", {
  enter: null,
  cursor: ["db", ">logs", "web-2", "web-1"],
  opened: "logs",
});
check("composition", "keys of an input method are its own, and the list waits for the chosen word", {
  composing: { shown: "sheng'chan", list: ["测试", "生产-1"] },
  keys: [false, false, false],
  afterKeys: { shown: "sheng'chan", at: "search", opened: null, list: ["测试", "生产-1"] },
  chosen: { list: [">生产-1"], opened: null, at: "search" },
  opened: "生产-1",
});
check("clicks", "a click opens a result and keeps the others at hand; an opened stored chat moves to the chats", {
  first: { opened: "web-2", at: "terminal", query: "web" },
  second: "s1",
  at: "chat",
  groups: ["Terminals2", "Chats1", "History1"],
  tab: "Deploy web to Frankfurt",
});
check("deletedMeanwhile", "a chat deleted since it was listed says so, leaves the list and opens nothing", {
  notice: "That chat no longer exists.",
  list: [],
  session: null,
  at: "search",
  query: "kernel",
});
check("listChangesUnderCursor", "tabs that come and go leave the cursor on its tab, or in its place", {
  before: ["web-2", ">web-1"],
  added: ["web-3", "web-2", ">web-1"],
  gone: ["web-3", ">web-2"],
  at: "search",
  query: "web",
});
check("scrollStays", "results start at the top, the list is back where it was after, and the cursor is kept in view", {
  whileSearching: 0,
  afterEscape: 400,
  anchored: true,
  cursorVisible: true,
});
check("rowMenuAndRename", "the row menu and a rename work on a found chat, by keyboard and pointer, and give the keyboard back", {
  items: ["Rename session", "Close"],
  afterMenu: { at: "search", list: [">Deploy web to Frankfurt"] },
  renaming: "list-panel-row-rename-input",
  composingEnter: "list-panel-row-rename-input",
  renamed: { at: "search", list: [">Frankfurt rollout"], stored: "Frankfurt rollout" },
  closed: null,
  at: "search",
  list: [">Frankfurt rollout"],
});
check("renameKeys", "Escape on the buttons of a rename ends the rename and nothing else", {
  Save: "open, then ended at search, >Old title",
  Cancel: "open, then ended at search, >Old title",
});
check("historyRenameKeys", "keys of an input method neither end nor save a rename in the history", {
  keys: ["部署 web", "部署 web"],
  cancelled: { editing: false, dialog: true, title: "Deploy web to Frankfurt" },
  renamed: "部署 web",
});
check("closeByPointer", "closing a found tab opens nothing and leaves the keyboard in the search", {
  list: [">web-1"],
  at: "search",
  opened: null,
});
check("keysOutsideTheField", "Escape and the arrows work from every part of the list; menus, dialogs and input methods keep theirs", {
  changedKind: { at: "search", query: "web" },
  escape: { cleared: { query: "", at: "search" }, at: "chat" },
  arrows: {
    onButton: { at: "search", list: [">db", "logs", "web-2", "web-1"] },
    onList: { at: "search", list: ["db", ">logs", "web-2", "web-1"] },
  },
  enterIsTheButtons: true,
  menu: { inMenu: true, gone: true, onButton: true, cursor: false },
  dialog: { shown: true, gone: true, listKeptIt: true },
  composing: "search",
});
check("createTabs", "a terminal or chat made from the list has the keyboard; without a terminal panel the terminal is only listed", {
  terminal: { at: "terminal", opened: true },
  chat: "chat",
  withoutPanel: { listed: 2, panel: null, opened: null },
});
check("otherWindowAndNoRoom", "a tab of another window brings that window up; one without room gets its own", {
  marked: { icon: true, name: "logs, Local, In another window" },
  moved: {
    asked: [{ kind: "terminal", tabId: "logs", focus: true }],
    at: "terminal",
    query: "",
  },
  noRoom: [{ detach: { kind: "terminal", tabId: "db" } }],
});
check("names", "an entry is named by its whole title and its state, also where only the end of it is shown", {
  shownCut: [true, true],
  names: [
    "a very long name that no list has room for and that ends with zebra, Disconnected, SSH · ops@10.0.0.9",
    "chat about a very long name that no list has room for and that ends with zebra",
  ],
});
check("rowsOfOtherWindows", "a tab of another window is not dragged from here, and its chat is not closed from here", {
  here: { drag: true, close: true, menu: ["Close"] },
  terminal: { drag: false, close: true, menu: ["Close"] },
  chat: { drag: false, close: false, menu: ["Rename session"] },
});
check("compactMenu", "the compact tab menu is operated by keyboard, and has a filter when it is long", {
  seven: { at: "search", query: "host", count: 7 },
  seventh: "host-2",
  reopened: { filter: false, count: 7 },
  few: { filter: false, options: ["one", "two", ">three"] },
  picked: { chosen: ["two"], open: 0, onTrigger: true },
  many: {
    at: "search",
    options: ["server-0", "server-1", ">server-2", "server-3", "server-4", "server-5", "server-6", "server-7", "server-8"],
  },
  byDetail: [">server-7"],
  cleared: { count: 9, at: "search" },
  afterClose: { closed: ["server-0"], count: 8, at: "search" },
  closedMenu: { open: 0, onTrigger: true },
  left: { beforeLeaving: 1, open: 0, at: "search" },
});

if (errors.length > 0) {
  console.error(`Renderer reported ${errors.length} error(s):`);
  errors.forEach((message: string) => console.error(`  ${message}`));
  failures += 1;
}
if (failures > 0) {
  console.error(`${failures} tab list test(s) failed.`);
  process.exit(1);
}
console.log("All tab list extreme tests passed.");
