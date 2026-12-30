/**
 * The question about the gyll skill opens by itself, seconds after the start: keys that are meant for something else must
 * neither answer nor confirm it. The real dialog in a hidden Chromium renderer (Electron), with Chromium's own keyboard.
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
if (!fs.existsSync(electronBin)) {
  console.log("SKIP gyll skill offer tests (electron binary unavailable)");
  process.exit(0);
}

const cases = () => {
  const { React, createRoot, ConfirmDialog, GyllSkillOffer, GyllSkillStore, I18nStore } = (window as any).OfferModule;
  const wait = () => new Promise((resolve) => setTimeout(resolve, 60));
  const press = async (key: string, code: number) => {
    for (const type of ["keyDown", "keyUp"]) {
      await (window as any).input.send({ type, key, code: key, windowsVirtualKeyCode: code, ...(key === "Enter" && type === "keyDown" ? { text: "\r" } : {}) });
    }
    await wait();
  };
  const calls: string[] = [];
  const state = { status: "missing", version: "3.2.0", path: "/home/me/.agents/skills/gyll", isCommandMissing: true, shouldOffer: true };
  (window as any).gyshell = {
    gyllSkill: {
      getState: async () => state,
      install: async () => (calls.push("install"), { state: { ...state, status: "current", shouldOffer: false } }),
      declineOffer: async () => void calls.push("decline"),
    },
  };
  let root: any;
  let render: (hasOther: boolean, hasEditor?: boolean) => void;
  /** A window with a field the user is typing in, and maybe another dialog; then the offer comes. */
  const open = async ({ withOther = false, withEditor = false } = {}) => {
    root?.unmount();
    calls.length = 0;
    const store = { gyllSkill: new GyllSkillStore(() => undefined), i18n: new I18nStore() };
    root = createRoot(document.getElementById("root")!);
    render = (hasOther: boolean, hasEditor = false) => root.render(
      React.createElement(React.Fragment, null,
        React.createElement("input", { id: "field" }),
        // as the model editor: in the tree of the app, not beside it
        React.createElement("main", null, hasEditor ? React.createElement("div", { "aria-modal": "true" }) : null),
        React.createElement(ConfirmDialog, { open: hasOther, title: "Close?", message: "", confirmText: "Close", cancelText: "Keep", danger: true, onCancel: () => (calls.push("other: keep"), render(false)), onConfirm: () => calls.push("other: close") }),
        React.createElement(GyllSkillOffer, { store, isHeldBack: false }),
      ),
    );
    render(withOther, withEditor);
    await wait();
    if (!withOther) document.getElementById("field")!.focus();
    await store.gyllSkill.offer();
    await wait();
    return store.gyllSkill;
  };
  const button = (text: string) => [...document.querySelectorAll<HTMLButtonElement>(".gy-confirm-footer button")].find((own) => own.textContent === text)!;
  const isOpen = () => button("Install") !== undefined;
  return {
    async whileTyping() {
      await open();
      const before = { isOpen: isOpen(), typing: document.activeElement?.id };
      await press("Enter", 13);
      const afterEnter = { isOpen: isOpen(), calls: [...calls] };
      await press("Escape", 27);
      return { before, afterEnter, afterEscape: { isOpen: isOpen(), calls: [...calls], typing: document.activeElement?.id } };
    },
    async completingACommand() {
      await open();
      await press("Tab", 9);
      await press("Enter", 13);
      return { isOpen: isOpen(), calls: [...calls] };
    },
    async overAnotherDialog() {
      await open({ withOther: true });
      const during = { isOpen: isOpen(), focused: document.activeElement?.textContent };
      await press("Enter", 13);
      return { during, calls: [...calls], after: { isOpen: isOpen(), message: document.querySelector(".gy-confirm-message")?.textContent?.includes("gyll command, which is not installed yet. You can install it in Settings") } };
    },
    async behindAnEditor() {
      await open({ withEditor: true });
      const during = isOpen();
      render(false);
      await wait();
      return { during, after: isOpen() };
    },
    async byTheButtons() {
      const seen: unknown[] = [];
      for (const text of ["Not Now", "Install"]) {
        await open();
        button(text).click();
        await wait();
        seen.push([isOpen(), ...calls]);
      }
      return seen;
    },
  };
};

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "gyshell-skill-offer-"));
const entry = path.join(here, `__gyllSkillOfferEntry.${process.pid}.tsx`);
let output;
try {
  fs.writeFileSync(entry, [
    `import * as React from "react";`,
    `import { createRoot } from "react-dom/client";`,
    `import { ConfirmDialog } from "./ConfirmDialog";`,
    `import { GyllSkillOffer } from "./GyllSkillOffer";`,
    `import { GyllSkillStore } from "../../stores/GyllSkillStore";`,
    `import { I18nStore } from "../../stores/I18nStore";`,
    `(globalThis as any).OfferModule = { React, createRoot, ConfirmDialog, GyllSkillOffer, GyllSkillStore, I18nStore };`,
  ].join("\n"));
  const bundle = spawnSync(path.join(repoRoot, "node_modules/.bin/esbuild"), [entry, "--bundle", "--format=iife", `--outfile=${path.join(workDir, "offer.js")}`, "--loader:.scss=empty", '--define:process.env.NODE_ENV="production"', "--jsx=automatic"], { cwd: repoRoot, encoding: "utf8" });
  assert.equal(bundle.status, 0, bundle.stderr);
  const write = (name: string, text: string) => fs.writeFileSync(path.join(workDir, name), text);
  write("index.html", `<!doctype html><meta charset="utf-8"><div id="root"></div><script>var __name = (value) => value;</script><script src="./offer.js"></script><script>window.cases = (${cases.toString()})()</script>`);
  write("preload.js", `const { contextBridge, ipcRenderer } = require("electron"); contextBridge.exposeInMainWorld("input", { send: (event) => ipcRenderer.invoke("key", event) });`);
  write("package.json", JSON.stringify({ name: "gyll-skill-offer", main: "main.js" }));
  write("main.js", `
const { app, BrowserWindow, ipcMain } = require("electron");
app.disableHardwareAcceleration();
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, webPreferences: { backgroundThrottling: false, preload: require("path").join(__dirname, "preload.js") } });
  setTimeout(() => { console.error("the cases did not end"); app.exit(1); }, 60000).unref();
  const { debugger: input } = win.webContents;
  ipcMain.handle("key", (_event, params) => input.sendCommand("Input.dispatchKeyEvent", params));
  await win.loadFile("index.html");
  input.attach();
  await input.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: true });
  console.log("__RESULT__" + await win.webContents.executeJavaScript("(async () => { const out = {}; for (const [name, run] of Object.entries(cases)) out[name] = await run().catch((error) => String(error.stack)); return JSON.stringify(out) })()"));
  app.exit(0);
});`);
  const { ELECTRON_RUN_AS_NODE: _asNode, ...env } = process.env;
  output = spawnSync(electronBin, [workDir], { encoding: "utf8", env: { ...env, ELECTRON_DISABLE_SECURITY_WARNINGS: "1" } });
} finally {
  fs.rmSync(entry, { force: true });
  fs.rmSync(workDir, { recursive: true, force: true });
}
const marker = output.stdout.split("__RESULT__")[1];
assert.ok(marker, `no result\n${output.stdout}\n${output.stderr}`);
const results = JSON.parse(marker);

assert.deepEqual(results.whileTyping, {
  before: { isOpen: true, typing: "field" },
  afterEnter: { isOpen: true, calls: [] },
  // closed, and not remembered as an answer: it comes again with the next start
  afterEscape: { isOpen: false, calls: [], typing: "field" },
});
assert.deepEqual(results.completingACommand, { isOpen: true, calls: [] });
console.log("PASS keys typed elsewhere do not answer the question");
assert.deepEqual(results.overAnotherDialog, {
  during: { isOpen: false, focused: "Keep" },
  calls: ["other: keep"],
  after: { isOpen: true, message: true },
});
console.log("PASS it waits for another dialog, and says when the command is missing");
assert.deepEqual(results.behindAnEditor, { during: false, after: true });
console.log("PASS it comes as soon as an editor inside the app is closed");
assert.deepEqual(results.byTheButtons, [[false, "decline"], [false, "install"]]);
console.log("PASS the buttons answer it");
console.log("All gyll skill offer tests passed.");
