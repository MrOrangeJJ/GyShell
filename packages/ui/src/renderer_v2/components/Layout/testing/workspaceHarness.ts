/**
 * Runs cases against the real workspace, panels and AppStore in a hidden Chromium renderer (Electron), with only the
 * preload API replaced. The mouse is Chromium's own: its events hit what is on top, scroll, and drag.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { compile } from "sass";

const here = path.dirname(fileURLToPath(import.meta.url));
const renderer = path.resolve(here, "../../..");
const repoRoot = path.resolve(renderer, "../../../..");
const electronBin = path.join(repoRoot, "node_modules/.bin/electron");
const esbuildBin = path.join(repoRoot, "node_modules/.bin/esbuild");

/** What has to be laid out as in the app: whether a tab is in sight, or in reach of the mouse, depends on it. */
const STYLES = [
  "styles/app.scss",
  "components/Common/confirmDialog.scss",
  "components/Common/overlayScrollbar.scss",
  "components/Common/searchField.scss",
  "components/Layout/compactPanelTabSelect.scss",
  "components/Layout/panelTabMenu.scss",
  "components/Layout/panelTabStackToggle.scss",
  "components/Layout/panelTabStrip.scss",
  "components/Layout/panelTabSyncButton.scss",
  "components/Chat/chat.scss",
  "components/FileSystem/filesystem.scss",
  "components/ListPanel/listPanel.scss",
  "components/Monitor/monitor.scss",
  "components/Terminal/terminal.scss",
];

type Point = [x: number, y: number];

/** What the cases get. It is made in the page, from the text of the function: it cannot use anything around it. */
const createWorkspace = () => {
  const { React, createRoot, AppStore, LayoutWorkspace } = (window as any).WorkspaceModule;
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
  /** The ids are those of the terminals, and of the chats if there is a panel for them. */
  const setUp = async (ids: string[], kinds = ["terminal", "filesystem", "monitor"], displayMode = "auto") => {
    root?.unmount();
    store = new AppStore();
    store.settings = { panelTabs: { displayMode }, models: { profiles: [], items: [] } };
    if (kinds.includes("chat")) {
      for (const id of ids) store.chat.ensureSession(id, `Chat ${id}`);
      for (const session of [...store.chat.sessions]) if (!ids.includes(session.id)) store.chat.closeSession(session.id);
    }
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
  const shown = (kind: string, index = 0): string => store.layout.getPanelActiveTabId(panelOf(kind, index));
  const tab = (kind: string, id: string, index = 0) => element(kind, index).querySelector<HTMLElement>(`[data-layout-tab-id="${id}"]`)!;
  /** A press and click by mouse; whether the press may move the keyboard. */
  const click = async (target: HTMLElement) => {
    const movesKeyboard = target.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, detail: 1 }));
    target.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, detail: 1 }));
    target.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));
    await wait();
    return movesKeyboard;
  };

  const send = (type: string, [x, y]: Point, more: Record<string, unknown> = {}) =>
    (window as any).input.send("Input.dispatchMouseEvent", { type, x, y, button: "none", ...more });
  const centerOf = (target: Element): Point => {
    const { left, top, width, height } = target.getBoundingClientRect();
    return [left + width / 2, top + height / 2];
  };
  const pointOf = (to: Element | Point): Point => (to instanceof Element ? centerOf(to) : to);
  const mouse = {
    centerOf,
    async move(to: Element | Point) {
      await send("mouseMoved", pointOf(to));
      await wait();
    },
    click: (target: Element) => mouse.clickAt(centerOf(target)),
    async clickAt(at: Point) {
      await send("mouseMoved", at);
      await send("mousePressed", at, { button: "left", clickCount: 1 });
      await send("mouseReleased", at, { button: "left", clickCount: 1 });
      await wait();
    },
    drag: (target: Element, by: Point) => mouse.dragFrom(centerOf(target), by),
    async dragFrom(from: Point, by: Point) {
      const to: Point = [from[0] + by[0], from[1] + by[1]];
      await send("mouseMoved", from);
      await send("mousePressed", from, { button: "left", clickCount: 1 });
      await send("mouseMoved", to, { button: "left", buttons: 1 });
      await wait();
      await send("mouseReleased", to, { button: "left", clickCount: 1 });
      await wait();
    },
    async wheel(over: Element | Point, deltaX: number, deltaY: number) {
      await send("mouseWheel", pointOf(over), { deltaX, deltaY });
      await wait(150);
    },
  };
  const keyboard = {
    async type(text: string) {
      await (window as any).input.send("Input.insertText", { text });
      await wait();
    },
    async press(key: "ArrowDown" | "ArrowUp" | "Enter" | "Escape") {
      const code = { ArrowDown: 40, ArrowUp: 38, Enter: 13, Escape: 27 }[key];
      for (const type of ["keyDown", "keyUp"]) {
        await (window as any).input.send("Input.dispatchKeyEvent", { type, key, code: key, windowsVirtualKeyCode: code });
      }
      await wait();
    },
  };
  return {
    get store() {
      return store;
    },
    wait, list, setUp, panelOf, element, shown, tab, click, mouse, keyboard,
  };
};

export type Workspace = ReturnType<typeof createWorkspace>;
type Cases = Record<string, () => Promise<unknown>>;

const MAIN = `
const { app, BrowserWindow, ipcMain } = require("electron");
const path = require("path");
app.disableHardwareAcceleration();
app.commandLine.appendSwitch("no-sandbox");
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 1600, height: 900, useContentSize: true,
    webPreferences: { contextIsolation: true, nodeIntegration: false, backgroundThrottling: false, preload: path.join(__dirname, "preload.js") } });
  const errors = [];
  win.webContents.on("console-message", (_e, level, message) => { if (level >= 3) errors.push(message); });
  // a case that never ends is a failure, not a hanging run
  setTimeout(() => { console.error("the cases did not end"); app.exit(1); }, 120000).unref();
  const { debugger: input } = win.webContents;
  ipcMain.handle("input", (_e, method, params) => input.sendCommand(method, params));
  await win.loadFile(path.join(__dirname, "harness.html"));
  // the window is hidden: without this the page never has the focus, and no focus event fires
  input.attach();
  await input.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: true });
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
`;
const PRELOAD = `
const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("input", { send: (method, params) => ipcRenderer.invoke("input", method, params) });
`;

const bundleWorkspace = (outfile: string): void => {
  // written into the renderer so esbuild resolves the workspace node_modules
  const entryPath = path.join(here, `__workspaceEntry.${process.pid}.tsx`);
  fs.writeFileSync(
    entryPath,
    [
      `import * as React from "react";`,
      `import { createRoot } from "react-dom/client";`,
      `import { AppStore } from "../../../stores/AppStore";`,
      `import { LayoutWorkspace } from "../LayoutWorkspace";`,
      `(globalThis as any).WorkspaceModule = { React, createRoot, AppStore, LayoutWorkspace };`,
    ].join("\n"),
  );
  const bundle = spawnSync(
    esbuildBin,
    [
      entryPath,
      "--bundle",
      "--format=iife",
      `--outfile=${outfile}`,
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
    throw new Error(`could not bundle the workspace\n${bundle.stderr || bundle.stdout}`);
  }
};

/**
 * Runs all cases, and hands each result to its check: `check(case, what it shows, what is expected)`. `cases` runs in
 * the page: it can use only what it is given. Ends the process: with an error when something failed.
 */
export const runWorkspaceCases = (
  title: string,
  cases: (workspace: Workspace) => Cases,
  verify: (check: (caseName: string, name: string, expected: unknown) => void) => void,
): never => {
  if (!fs.existsSync(electronBin)) {
    console.log(`SKIP ${title} tests (electron binary unavailable)`);
    process.exit(0);
  }
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "gyshell-workspace-"));
  const write = (name: string, content: string): void =>
    fs.writeFileSync(path.join(workDir, name), content);
  let output;
  try {
    bundleWorkspace(path.join(workDir, "workspace.js"));
    const styles = STYLES.map(
      (file) => compile(path.join(renderer, file), { silenceDeprecations: ["import"] }).css,
    ).join("\n");
    write(
      "harness.html",
      `<!doctype html><html><head><meta charset="utf-8"><style>
    body { margin: 0; --panel-tab-header-height: 28px; --panel-tab-font-size: 11px; --panel-tab-close-size: 18px; --scrollbar-size: 6px; }
    #root { width: 1600px; height: 900px; } #root > * { width: 100%; height: 100%; }
    ${styles}
  </style></head><body><div id="root"></div><script>var __name = (value) => value;</script><script src="./workspace.js"></script><script>window.__cases = (${cases.toString()})((${createWorkspace.toString()})())</script></body></html>`,
    );
    write("main.js", MAIN);
    write("preload.js", PRELOAD);
    write("package.json", JSON.stringify({ name: "workspace-harness", main: "main.js" }));
    const { ELECTRON_RUN_AS_NODE: _asNode, ...env } = process.env;
    output = spawnSync(electronBin, [workDir], {
      cwd: repoRoot,
      encoding: "utf8",
      env: { ...env, ELECTRON_DISABLE_SECURITY_WARNINGS: "1" },
    });
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
  const marker = (output.stdout || "").split("__RESULT__")[1];
  if (!marker) {
    console.error(`FAIL harness produced no result\n${output.stdout}\n${output.stderr}`);
    process.exit(1);
  }
  const { results, errors } = JSON.parse(marker.trim());

  let failures = 0;
  verify((caseName, name, expected) => {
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
  });
  if (errors.length > 0) {
    console.error(`Renderer reported ${errors.length} error(s):`);
    errors.forEach((message: string) => console.error(`  ${message}`));
    failures += 1;
  }
  if (failures > 0) {
    console.error(`${failures} ${title} test(s) failed.`);
    process.exit(1);
  }
  console.log(`All ${title} tests passed.`);
  process.exit(0);
};
