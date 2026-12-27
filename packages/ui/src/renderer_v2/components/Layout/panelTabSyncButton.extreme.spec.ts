/**
 * The jump of a file or monitor panel to the server of a terminal panel, as it is used: when it is offered, where it
 * leads with several panels, and what it leaves alone. Real workspace, panels and AppStore in a Chromium renderer
 * (Electron), with only the preload API replaced.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { compile } from "sass";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../../../../../..");
const electronBin = path.join(repoRoot, "node_modules/.bin/electron");
const esbuildBin = path.join(repoRoot, "node_modules/.bin/esbuild");

if (!fs.existsSync(electronBin)) {
  console.log("SKIP panel tab sync tests (electron binary unavailable)");
  process.exit(0);
}

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "gyshell-tab-sync-"));
// Written next to the component so esbuild resolves the workspace node_modules.
const entryPath = path.join(here, `__panelTabSyncEntry.${process.pid}.tsx`);
fs.writeFileSync(
  entryPath,
  [
    `import * as React from "react";`,
    `import { createRoot } from "react-dom/client";`,
    `import { AppStore } from "../../stores/AppStore";`,
    `import { LayoutWorkspace } from "./LayoutWorkspace";`,
    `(globalThis as any).PanelTabSyncModule = { React, createRoot, AppStore, LayoutWorkspace };`,
  ].join("\n"),
);
const bundle = spawnSync(
  esbuildBin,
  [
    entryPath,
    "--bundle",
    "--format=iife",
    `--outfile=${path.join(workDir, "panelTabSync.js")}`,
    "--loader:.css=text",
    "--loader:.scss=text",
    "--loader:.svg=text",
    "--loader:.png=dataurl",
    "--loader:.mjs=js",
    '--define:process.env.NODE_ENV="production"',
    '--define:import.meta.url="https://gyshell.invalid/"',
    "--jsx=automatic",
  ],
  { cwd: repoRoot, encoding: "utf8" },
);
fs.rmSync(entryPath, { force: true });
if (bundle.status !== 0) {
  console.error("FAIL could not bundle the workspace");
  console.error(bundle.stderr || bundle.stdout);
  process.exit(1);
}

/** The tab bars and the button as they are laid out: whether the shown tab is in sight depends on it. */
const styles = [
  "../../styles/app.scss",
  "panelTabSyncButton.scss",
  "../FileSystem/filesystem.scss",
  "../Monitor/monitor.scss",
]
  .map((file) => compile(path.join(here, file), { silenceDeprecations: ["import"] }).css)
  .join("\n");

const harness = () => {
  const { React, createRoot, AppStore, LayoutWorkspace } = (window as any).PanelTabSyncModule;
  const wait = (ms = 80) => new Promise((resolve) => setTimeout(resolve, ms));
  const answers: Record<string, any> = {
    "agent.getAllChatHistory": async () => [],
    "agent.listSessionSummaries": async () => [],
    "agent.getUiMessages": async () => [],
    "terminal.list": async () => ({ terminals: [] }),
    "terminal.getActivities": async () => ({ activities: [] }),
    "terminal.getSessionBoundaries": async () => ({ boundaries: [] }),
    "terminal.attachOutputConsumer": async () => ({ data: "", offset: 0 }),
    "terminal.getBufferDelta": async () => ({ data: "", offset: 0 }),
    "filesystem.list": async (_id: string, target: string) => ({ path: target || "/", entries: [] }),
    "windowing.updateTabOwnership": async () => ({ ok: true, registered: true }),
    "windowing.collectChatDrafts": async () => [],
  };
  (window as any).gyshell = new Proxy({}, {
    get: (_target, group: string) => group === "system"
      ? { platform: "darwin" }
      : new Proxy({}, { get: (_own, name: string) => answers[`${group}.${name}`] ?? (/^on[A-Z]/.test(name) ? () => () => undefined : async () => undefined) }),
  });

  let root: any = null;
  let store: any = null;
  /** Tab "web-2" is on the server "web"; the tabs of one server have the same first part. */
  const list = (ids: string[], exited: string[] = []) => ({
    terminals: ids.map((id) => ({ id, title: `T ${id}`, type: "ssh", cols: 80, rows: 24, runtimeState: exited.includes(id) ? "exited" : "ready", monitorIdentity: `ssh://a@${id.split("-")[0]}:22` })),
  });
  const setUp = async (ids: string[], kinds = ["terminal", "filesystem", "monitor"]) => {
    root?.unmount();
    store = new AppStore();
    store.chat.sessionInventoryHydrated = true;
    store.reconcileTerminalTabs(list(ids));
    store.isBootstrapped = true;
    store.layout.isReady = true;
    store.layout.setViewport(1600, 900);
    store.layout.ensurePrimaryPanelForKind(kinds[0]);
    for (const node of [...store.layout.panelNodes]) if (node.panel.kind !== kinds[0]) store.layout.removePanel(node.panel.id);
    for (const kind of kinds.slice(1)) {
      store.layout.setFocusedPanel(panelOf(kinds[0]));
      if (!store.layout.ensurePrimaryPanelForKind(kind)) throw new Error(`no room for ${kind}`);
    }
    root = createRoot(document.getElementById("root")!);
    root.render(React.createElement(LayoutWorkspace, { store }));
    await wait(200);
    for (const kind of kinds) store.layout.setPanelActiveTab(panelOf(kind), ids[0]);
    await wait();
  };
  const panelOf = (kind: string, index = 0): string => store.layout.getPanelIdsByKind(kind)[index];
  /** The element of a panel, found by its header. */
  const element = (kind: string, index = 0) =>
    document.querySelector(`[data-layout-panel-draggable][data-layout-panel-id="${panelOf(kind, index)}"]`)!.closest<HTMLElement>(".panel")!;
  const buttons = (kind: string, index = 0) => [...element(kind, index).querySelectorAll<HTMLButtonElement>(".panel-tab-sync-button")];
  const offered = (kind: string, index = 0) => buttons(kind, index)[0]?.getAttribute("aria-label") ?? null;
  const shown = (kind: string, index = 0) => store.layout.getPanelActiveTabId(panelOf(kind, index));
  const tab = (kind: string, id: string, index = 0) => element(kind, index).querySelector<HTMLElement>(`[data-layout-tab-id="${id}"]`)!;
  /** A press and click by mouse; whether the press may move the keyboard. */
  const click = async (target: HTMLElement) => {
    const movesKeyboard = target.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, detail: 1 }));
    target.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, detail: 1 }));
    target.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));
    await wait();
    return movesKeyboard;
  };
  const splitOff = async (kind: string, id: string, direction = "bottom") => {
    const from = store.layout.getPanelIdsByKind(kind).find((panel: string) => store.layout.getPanelTabIds(panel).includes(id));
    store.layout.splitTabToDirection({ kind, tabId: id, sourcePanelId: from }, from, direction);
    await wait(200);
    if (!store.layout.getPanelIdsByKind(kind).some((panel: string) => store.layout.getPanelTabIds(panel).join() === id)) throw new Error(`${id} was not split off`);
  };

  (window as any).__cases = {
    async oneClick() {
      await setUp(["web", "db", "api"]);
      const inStep = [offered("filesystem"), offered("monitor")];
      await click(tab("terminal", "db"));
      const outOfStep = [offered("filesystem"), offered("monitor")];
      const movesKeyboard = await click(buttons("filesystem")[0]);
      return { inStep, outOfStep, movesKeyboard, after: [shown("filesystem"), offered("filesystem")], monitor: [shown("monitor"), offered("monitor")], terminal: shown("terminal") };
    },
    async sameServerIsInStep() {
      await setUp(["web", "web-2", "db"]);
      await click(tab("terminal", "web-2"));
      return [offered("filesystem"), offered("monitor")];
    },
    async staysAsArranged() {
      await setUp(["web", "db", "api"]);
      await click(tab("filesystem", "db"));
      await click(tab("monitor", "api"));
      const arranged = ["terminal", "filesystem", "monitor"].map((kind) => shown(kind));
      store.reconcileTerminalTabs(list(["web", "db", "api", "new"], ["api"]));
      await wait();
      const afterUpdate = ["terminal", "filesystem", "monitor"].map((kind) => shown(kind));
      store.reconcileTerminalTabs(list(["web", "api", "new"], ["api"]));
      await wait();
      return { arranged, afterUpdate, afterClose: shown("filesystem") };
    },
    async severalTerminalPanels() {
      await setUp(["web", "db", "api", "log"], ["terminal", "filesystem"]);
      await splitOff("terminal", "db");
      await splitOff("terminal", "api", "left");
      await click(tab("filesystem", "log"));
      const titles = () => buttons("filesystem").map((button) => button.getAttribute("aria-label"));
      const use = async (index: number) => {
        element("terminal", index).dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
        await wait();
      };
      const order = store.layout.getPanelIdsByKind("terminal").map((id: string) => store.layout.getPanelActiveTabId(id));
      await use(order.indexOf("db"));
      const inDb = titles();
      await use(order.indexOf("api"));
      const inApi = titles();
      await click(buttons("filesystem")[1]);
      const menu = [...document.querySelectorAll<HTMLElement>("[role=menuitem]")];
      const rows = menu.map((row) => row.textContent);
      await click(menu.find((row) => row.innerText.includes("T web"))!);
      return { inDb, inApi, rows, picked: shown("filesystem"), menuGone: !document.querySelector("[role=menuitem]"), next: titles()[0] };
    },
    async severalFilePanels() {
      await setUp(["web", "db", "api"], ["terminal", "filesystem"]);
      await splitOff("filesystem", "db");
      const first = store.layout.getPanelIdsByKind("filesystem").findIndex((id: string) => store.layout.getPanelTabIds(id).includes("web"));
      const second = 1 - first;
      await click(tab("filesystem", "web", first));
      await click(tab("terminal", "db"));
      const paired = [offered("filesystem", first), offered("filesystem", second)];
      await click(tab("terminal", "api"));
      const fetching = offered("filesystem", second);
      await click(buttons("filesystem", second)[0]);
      return { paired, fetching, shown: [shown("filesystem", first), shown("filesystem", second)] };
    },
    async shownTabIsInSight() {
      await setUp(["web", ...Array.from({ length: 40 }, (_, index) => `srv${index}`)]);
      const inSight = (kind: string, id: string) => {
        const bar = tab(kind, id).parentElement!.getBoundingClientRect();
        const own = tab(kind, id).getBoundingClientRect();
        return own.left >= bar.left - 1 && own.right <= bar.right + 1;
      };
      const before = [inSight("filesystem", "srv39"), inSight("monitor", "srv39")];
      await click(tab("terminal", "srv39"));
      await click(buttons("filesystem")[0]);
      await click(buttons("monitor")[0]);
      return { before, after: [inSight("filesystem", "srv39"), inSight("monitor", "srv39")] };
    },
    async byKeyboard() {
      await setUp(["web", "db"]);
      await click(tab("terminal", "db"));
      const button = buttons("filesystem")[0];
      button.focus();
      button.click(); // as Enter and Space do: a click without a press
      await wait();
      return { shown: shown("filesystem"), keyboardOn: document.activeElement === tab("filesystem", "db") };
    },
    async everyWayToUseATerminal() {
      await setUp(["web", "db", "log"], ["terminal", "filesystem"]);
      await splitOff("terminal", "db");
      await click(tab("filesystem", "log"));
      const at = (id: string) => store.layout.getPanelIdsByKind("terminal").findIndex((panel: string) => store.layout.getPanelTabIds(panel).includes(id));
      const label = () => buttons("filesystem")[0].textContent;
      tab("terminal", "web", at("web")).focus();
      await wait();
      const byFocus = label();
      // shown from elsewhere: the Tab List, a command in a chat
      store.layout.setPanelActiveTab(panelOf("terminal", at("db")), "db");
      await wait();
      return { byFocus, byShowing: label() };
    },
    async menuByKeyboard() {
      await setUp(["web", "db", "log"], ["terminal", "filesystem"]);
      await splitOff("terminal", "db");
      await click(tab("filesystem", "log"));
      const chevron = () => buttons("filesystem")[1];
      const rows = () => [...document.querySelectorAll<HTMLElement>("[role=menuitem]")];
      chevron().focus();
      chevron().click();
      await wait();
      rows()[0].click();
      await wait(150);
      const picked = shown("filesystem");
      const keyboardOnTab = document.activeElement === tab("filesystem", picked);
      // its choices go while it is open, and come back
      await click(tab("filesystem", "log"));
      await click(chevron());
      const opened = rows().length;
      const { tree } = store.layout;
      store.reconcileTerminalTabs(list(["web", "log"]));
      await wait();
      store.reconcileTerminalTabs(list(["web", "db", "log"]));
      store.layout.tree = tree;
      await wait(150);
      return { keyboardOnTab, opened, offeredAgain: buttons("filesystem").length, openAgain: rows().length };
    },
    async scrolledByTheUser() {
      await setUp(["web", ...Array.from({ length: 40 }, (_, index) => `srv${index}`)], ["terminal", "filesystem"]);
      const bar = tab("filesystem", "web").parentElement!;
      const resize = async (width: string) => { element("filesystem").style.width = width; await wait(120); };
      await click(tab("filesystem", "srv39"));
      // As a splitter is dragged: a mouse moves more often than the page is drawn, so the bar is narrower again by the
      // time the scroll event of the last step comes.
      let width = 520;
      await new Promise<void>((resolve) => {
        const channel = new MessageChannel();
        channel.port1.onmessage = () => {
          width -= 1;
          element("filesystem").style.width = `${width}px`;
          const next = performance.now() + 2;
          while (performance.now() < next);
          if (width > 300) channel.port2.postMessage(null);
          else resolve();
        };
        channel.port2.postMessage(null);
      });
      await wait(120);
      const own = tab("filesystem", "srv39").getBoundingClientRect();
      const followsNarrowing = own.right <= bar.getBoundingClientRect().right + 1;
      bar.scrollLeft = 700;
      await wait();
      await resize("");
      return { followsNarrowing, left: bar.scrollLeft };
    },
    async withoutTerminalPanel() {
      await setUp(["web", "db"], ["filesystem", "monitor"]);
      await click(tab("filesystem", "db"));
      return [offered("filesystem"), offered("monitor")];
    },
  };
};

fs.writeFileSync(
  path.join(workDir, "harness.html"),
  `<!doctype html><html><head><meta charset="utf-8"><style>
    body { margin: 0; --panel-tab-header-height: 28px; --panel-tab-font-size: 11px; }
    #root { width: 1600px; height: 900px; } #root > * { width: 100%; height: 100%; }
    ${styles}
  </style></head><body><div id="root"></div><script>var __name = (value) => value;</script><script src="./panelTabSync.js"></script><script>(${harness.toString()})()</script></body></html>`,
);
fs.writeFileSync(
  path.join(workDir, "main.js"),
  `
const { app, BrowserWindow } = require("electron");
const path = require("path");
app.disableHardwareAcceleration();
app.commandLine.appendSwitch("no-sandbox");
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 1600, height: 900,
    webPreferences: { contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  const errors = [];
  win.webContents.on("console-message", (_e, level, message) => { if (level >= 3) errors.push(message); });
  // a case that never ends is a failure, not a hanging run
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
  JSON.stringify({ name: "panel-tab-sync-harness", main: "main.js" }),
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

const to = (tab: string): string => `Switch to T ${tab}, as in the terminal`;
check("oneClick", "one click brings the terminal's server into this panel only, and the button goes", {
  inStep: [null, null],
  outOfStep: [to("db"), to("db")],
  movesKeyboard: false,
  after: ["db", null],
  monitor: ["web", to("db")],
  terminal: "db",
});
check("sameServerIsInStep", "another tab of the same server is no reason to offer it", [null, null]);
check("staysAsArranged", "panels keep the servers they show when the list of terminals changes", {
  arranged: ["web", "db", "api"],
  afterUpdate: ["web", "db", "api"],
  afterClose: "api", // the tab used last: its own is gone
});
check("severalTerminalPanels", "the terminal panel used last is one click away, the others are in the menu", {
  inDb: [to("db"), "Servers of the other terminal panels"],
  inApi: [to("api"), "Servers of the other terminal panels"],
  rows: ["T apia@api", "T weba@web", "T dba@db"],
  picked: "web",
  menuGone: true,
  next: to("api"),
});
check("severalFilePanels", "panels paired side by side are left alone; a tab another panel holds in the back is fetched", {
  paired: [null, null],
  fetching: to("api"),
  shown: ["web", "api"],
});
check("shownTabIsInSight", "the tab that was jumped to is scrolled into sight", {
  before: [false, false],
  after: [true, true],
});
check("byKeyboard", "by keyboard the focus goes on to the tab that is shown now", { shown: "db", keyboardOn: true });
check("everyWayToUseATerminal", "a terminal panel counts as used when it gets the keyboard, and when a tab is brought up in it", {
  byFocus: "T web",
  byShowing: "T db",
});
check("menuByKeyboard", "after a choice by keyboard the shown tab has the focus, and a menu whose choices went stays closed", {
  keyboardOnTab: true,
  opened: 2,
  offeredAgain: 2,
  openAgain: 0,
});
check("scrolledByTheUser", "a narrower bar keeps the shown tab in sight, but not when the user has scrolled on", {
  followsNarrowing: true,
  left: 700,
});
check("withoutTerminalPanel", "a window without a terminal panel offers nothing", [null, null]);

if (errors.length > 0) {
  console.error(`Renderer reported ${errors.length} error(s):`);
  errors.forEach((message: string) => console.error(`  ${message}`));
  failures += 1;
}
if (failures > 0) {
  console.error(`${failures} panel tab sync test(s) failed.`);
  process.exit(1);
}
console.log("All panel tab sync tests passed.");
