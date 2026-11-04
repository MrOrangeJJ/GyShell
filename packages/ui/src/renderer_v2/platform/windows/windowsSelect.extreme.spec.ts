/**
 * Browser-backed test for picking an option of the shared Select.
 *
 * The chat profile and effort selectors (and the command draft) wrap the Select in an element whose click
 * toggles it. The list is a portal, and React carries an option's click through the portal to that wrapper,
 * so the pick must stop there or the list opens again. A press on the wrapper itself while the list is open
 * must close it: the wrapper is the select's `toggleArea`, so its mousedown is not an outside click. This
 * needs real React event handling, so it runs in Electron Chromium instead of a DOM shim, with the
 * production Select.
 */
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
  console.log("SKIP select pick tests (electron binary unavailable)");
  process.exit(0);
}

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "gyshell-select-pick-"));
const fail = (lines: string[]): never => {
  lines.forEach((line) => console.error(line));
  fs.rmSync(workDir, { recursive: true, force: true });
  process.exit(1);
};

const bundlePath = path.join(workDir, "select.js");
// the entry goes to esbuild on stdin, which resolves its imports from the working directory (this folder), so
// no file is written into the source tree
const bundle = spawnSync(
  esbuildBin,
  [
    "--bundle",
    "--loader=tsx",
    "--sourcefile=selectPickEntry.tsx",
    "--format=iife",
    `--outfile=${bundlePath}`,
    '--define:process.env.NODE_ENV="production"',
    "--jsx=automatic",
  ],
  {
    cwd: here,
    encoding: "utf8",
    input: [
      `import * as React from "react";`,
      `import { createRoot } from "react-dom/client";`,
      `import { Select } from "../Select";`,
      `(globalThis as any).SelectHarness = { React, createRoot, Select };`,
    ].join("\n"),
  },
);
if (bundle.status !== 0) {
  fail(["FAIL could not bundle Select", bundle.stderr || bundle.stdout]);
}

const harnessHtml = String.raw`<!doctype html>
<html>
<head><meta charset="utf-8" /></head>
<body>
  <div id="root"></div>
  <script src="./select.js"></script>
  <script>
    const { React, createRoot, Select } = SelectHarness;
    const h = React.createElement;
    const options = [
      { value: "a", label: "Alpha" },
      { value: "b", label: "Beta" },
      { value: "c", label: "Gamma" },
    ];
    const log = { picks: [], wrapperClicks: 0 };

    // Same shape as the chat profile selector: the wrapper's click toggles the select.
    function Wrapped() {
      const ref = React.useRef(null);
      const [value, setValue] = React.useState("a");
      return h("div", { id: "wrapped", onClick: () => { log.wrapperClicks += 1; ref.current && ref.current.toggle(); } },
        h("span", { id: "wrapped-icon" }, ">_"),
        h(Select, { ref, value, options, hideArrow: true,
          onChange: (next) => { setValue(next); log.picks.push(["wrapped", next]); } }));
    }
    function Plain() {
      const [value, setValue] = React.useState("a");
      return h("div", { id: "plain" },
        h(Select, { value, options, onChange: (next) => { setValue(next); log.picks.push(["plain", next]); } }));
    }
    // The chat footer's pills: the wrapper is also the select's toggleArea.
    function Pill() {
      const ref = React.useRef(null);
      const area = React.useRef(null);
      const [value, setValue] = React.useState("a");
      return h("div", { id: "pill", ref: area, onClick: () => { ref.current && ref.current.toggle(); } },
        h("span", { id: "pill-icon" }, ">_"),
        h(Select, { ref, toggleArea: area, value, options, hideArrow: true,
          onChange: (next) => { setValue(next); log.picks.push(["pill", next]); } }));
    }
    createRoot(document.getElementById("root")).render(h(React.Fragment, null, h(Wrapped), h(Plain), h(Pill)));

    const frames = async (count = 3) => {
      for (let i = 0; i < count; i += 1) await new Promise((resolve) => requestAnimationFrame(resolve));
      await new Promise((resolve) => setTimeout(resolve, 20));
    };
    const openLists = () => document.querySelectorAll(".win-select-menu").length;
    const trigger = (id) => document.querySelector("#" + id + " .win-select-trigger");
    // a missing option is recorded, not thrown, so a regression fails on the check that names it
    const pick = (label) => {
      const e = [...document.querySelectorAll(".win-select-option")].find((x) => x.textContent.trim() === label);
      if (e) e.click();
      return !!e;
    };

    window.__run = async () => {
      await frames(4);
      const r = {};
      trigger("wrapped").click(); await frames();
      r.wrappedOpenByTrigger = openLists();
      r.wrapperClicksAfterTrigger = log.wrapperClicks;
      r.betaListed = pick("Beta"); await frames();
      r.wrappedOpenAfterPick = openLists();
      r.wrappedShows = trigger("wrapped").textContent.trim();
      r.wrapperClicksAfterPick = log.wrapperClicks;
      document.getElementById("wrapped-icon").click(); await frames();
      r.wrappedOpenByWrapper = openLists();
      r.gammaListed = pick("Gamma"); await frames();
      r.wrappedOpenAfterSecondPick = openLists();
      trigger("plain").click(); await frames();
      r.plainOpen = openLists();
      r.plainGammaListed = pick("Gamma"); await frames();
      r.plainOpenAfterPick = openLists();
      r.plainShows = trigger("plain").textContent.trim();
      // a press is a mousedown and then a click, as from a pointer
      const press = (el) => { el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })); el.click(); };
      const outside = () => document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      const pillIcon = document.getElementById("pill-icon");
      press(pillIcon); await frames();
      r.pillOpenByPress = openLists();
      press(pillIcon); await frames();
      r.pillOpenAfterSecondPress = openLists();
      press(pillIcon); await frames();
      outside(); await frames();
      r.pillOpenAfterOutside = openLists();
      // control: the same press on a wrapper without toggleArea closes the list on mousedown and reopens it
      press(document.getElementById("wrapped-icon")); await frames();
      r.wrappedOpenByPress = openLists();
      press(document.getElementById("wrapped-icon")); await frames();
      r.wrappedOpenAfterSecondPress = openLists();
      outside(); await frames();
      r.wrappedOpenAfterOutside = openLists();
      r.picks = log.picks;
      return r;
    };
  </script>
</body>
</html>`;
fs.writeFileSync(path.join(workDir, "harness.html"), harnessHtml);

const mainJs = String.raw`
const { app, BrowserWindow } = require("electron");
const path = require("path");
app.disableHardwareAcceleration();
app.commandLine.appendSwitch("no-sandbox");
app.whenReady().then(async () => {
  const win = new BrowserWindow({
    show: false,
    width: 800,
    height: 600,
    webPreferences: { contextIsolation: true, nodeIntegration: false },
  });
  const errors = [];
  // the event carries the message (the positional level and message are deprecated)
  win.webContents.on("console-message", (details) => {
    if (details.level === "warning" || details.level === "error") errors.push(details.message);
  });
  await win.loadFile(path.join(__dirname, "harness.html"));
  let result = null;
  try {
    result = await win.webContents.executeJavaScript("window.__run()");
  } catch (error) {
    errors.push("harness: " + String(error));
  }
  console.log("__RESULT__" + JSON.stringify({ result, errors }));
  app.exit(0);
});
`;
fs.writeFileSync(path.join(workDir, "main.js"), mainJs);
fs.writeFileSync(
  path.join(workDir, "package.json"),
  JSON.stringify({ name: "select-pick-harness", main: "main.js" }),
);

const run = spawnSync(electronBin, [workDir], {
  cwd: repoRoot,
  encoding: "utf8",
  timeout: 120_000,
  env: { ...process.env, ELECTRON_DISABLE_SECURITY_WARNINGS: "1" },
});
const marker = (run.stdout || "").split("__RESULT__")[1];
if (!marker) {
  fail(["FAIL select pick harness produced no result", run.stdout, run.stderr]);
}
const { result, errors } = JSON.parse(marker!.trim());
fs.rmSync(workDir, { recursive: true, force: true });
if (!result) fail(["FAIL select pick harness did not finish", ...errors]);

const failures: string[] = [];
const check = (name: string, condition: boolean, detail: unknown): void => {
  if (condition) console.log(`PASS ${name}`);
  else failures.push(`FAIL ${name}: ${JSON.stringify(detail)}`);
};

check(
  "the trigger of a wrapped select opens its list once (the wrapper does not toggle it again)",
  result.wrappedOpenByTrigger === 1 && result.wrapperClicksAfterTrigger === 0,
  result,
);
check(
  "picking an option of a wrapped select applies it and closes the list (the click does not reach the wrapper)",
  result.betaListed && result.wrappedOpenAfterPick === 0 && result.wrappedShows === "Beta" && result.wrapperClicksAfterPick === 0,
  result,
);
check(
  "the wrapper still opens the list, and the next pick closes it",
  result.wrappedOpenByWrapper === 1 && result.gammaListed && result.wrappedOpenAfterSecondPick === 0,
  result,
);
check(
  "a select without a wrapper opens and closes on a pick",
  result.plainOpen === 1 && result.plainGammaListed && result.plainOpenAfterPick === 0 && result.plainShows === "Gamma",
  result,
);
check(
  "a press on a pill (the select's toggleArea) opens its list, the next press closes it, a press outside closes it",
  result.pillOpenByPress === 1 && result.pillOpenAfterSecondPress === 0 && result.pillOpenAfterOutside === 0,
  result,
);
check(
  "control: without toggleArea the second press closes the list on mousedown and its click opens it again",
  result.wrappedOpenByPress === 1 && result.wrappedOpenAfterSecondPress === 1 && result.wrappedOpenAfterOutside === 0,
  result,
);
check(
  "every pick reaches onChange once",
  JSON.stringify(result.picks) === JSON.stringify([["wrapped", "b"], ["wrapped", "c"], ["plain", "c"]]),
  result.picks,
);
check("the renderer reported no errors", errors.length === 0, errors);

if (failures.length > 0) {
  failures.forEach((failure) => console.error(failure));
  process.exit(1);
}
console.log("All select pick extreme tests passed.");
