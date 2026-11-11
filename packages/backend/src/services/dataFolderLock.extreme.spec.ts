import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DATA_FOLDER_LOCK_FILE_NAME,
  DataFolderInUseError,
  acquireDataFolderLock,
  isSameFolder,
} from "./dataFolderLock";

// One GyShell process per data folder. Real child processes hold and contend for the lock.

// A case that never settles must fail: otherwise the event loop drains and the process exits 0 mid-spec.
const CASE_TIMEOUT_MS = 60000;

const runCase = async (name: string, fn: () => Promise<void> | void): Promise<void> => {
  let timer: NodeJS.Timeout | undefined;
  const hang = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new assert.AssertionError({ message: `${name}: did not settle within ${CASE_TIMEOUT_MS} ms` })),
      CASE_TIMEOUT_MS,
    );
  });
  try {
    await Promise.race([Promise.resolve().then(fn), hang]);
  } finally {
    clearTimeout(timer);
  }
  console.log(`PASS ${name}`);
};

const here = path.dirname(fileURLToPath(import.meta.url));
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "gyshell-folder-lock-"));
const scriptDir = fs.mkdtempSync(path.join(os.tmpdir(), "gyshell-folder-lock-scripts-"));
const children = new Set<ChildProcess>();
process.on("exit", () => {
  for (const child of children) child.kill("SIGKILL");
  fs.rmSync(tempRoot, { recursive: true, force: true });
  fs.rmSync(scriptDir, { recursive: true, force: true });
});
let counter = 0;
const caseDir = (name: string): string => path.join(tempRoot, `${name}-${(counter += 1)}`);

// a junction on Windows: a directory symbolic link there needs administrator rights or developer mode
const linkFolder = (target: string, link: string): void =>
  fs.symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const waitForFile = async (filePath: string, label: string, timeoutMs = 20000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!fs.existsSync(filePath)) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await sleep(10);
  }
};

// Children run the real module under the same TypeScript loader as this spec (tsx puts it in execArgv). The holder
// keeps no reference to its lock and collects garbage before it reports the hold, as the runtimes keep none either;
// it never calls release(): its exit, however it happens, is what frees the folder.
const HOLDER = `
import fs from "node:fs";
import { acquireDataFolderLock } from ${JSON.stringify(path.join(here, "dataFolderLock.ts"))};
const [folder, holdMs, marker] = process.argv.slice(2);
const pause = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const collect = (globalThis as { gc?: () => void }).gc;
if (!collect) throw new Error("the holder needs --expose-gc");
acquireDataFolderLock(folder);
for (let round = 0; round < 3; round += 1) {
  collect();
  await new Promise((resolve) => setTimeout(resolve, 20));
}
fs.writeFileSync(marker, String(Date.now()));
if (holdMs === "forever") for (;;) pause(1000);
pause(Number(holdMs));
fs.writeFileSync(marker + ".released", String(Date.now()));
`;

const CONTENDER = `
import { DataFolderInUseError, acquireDataFolderLock } from ${JSON.stringify(path.join(here, "dataFolderLock.ts"))};
const [folder, waitMs] = process.argv.slice(2);
try {
  acquireDataFolderLock(folder, Number(waitMs));
  console.log("TAKEN");
} catch (error) {
  if (!(error instanceof DataFolderInUseError)) throw error;
  console.log("IN_USE " + error.folder);
}
`;

const writeScript = (name: string, source: string): string => {
  const filePath = path.join(scriptDir, `${name}.mts`);
  if (!fs.existsSync(filePath)) fs.writeFileSync(filePath, source);
  return filePath;
};

interface Finished {
  code: number | null;
  signal: NodeJS.Signals | null;
  out: string;
  err: string;
}

const start = (script: string, args: string[]): { child: ChildProcess; done: Promise<Finished> } => {
  const child = spawn(process.execPath, [...process.execArgv, "--expose-gc", script, ...args], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.add(child);
  let out = "";
  let err = "";
  child.stdout!.on("data", (chunk) => (out += chunk));
  child.stderr!.on("data", (chunk) => (err += chunk));
  const done = new Promise<Finished>((resolve) => {
    child.on("exit", (code, signal) => {
      children.delete(child);
      resolve({ code, signal, out, err });
    });
  });
  return { child, done };
};

const holdFolder = (folder: string, holdMs: number | "forever", marker: string) =>
  start(writeScript("holder", HOLDER), [folder, String(holdMs), marker]);

const contend = async (folder: string, waitMs: number): Promise<string> => {
  const finished = await start(writeScript("contender", CONTENDER), [folder, String(waitMs)]).done;
  assert.equal(finished.code, 0, finished.err);
  return finished.out.trim();
};

const listing = (folder: string): string[] => fs.readdirSync(folder).sort();

const run = async (): Promise<void> => {
  await runCase("a second process on a held folder is refused, and is let in once the holder releases it", async () => {
    const folder = path.join(caseDir("held"), "nested", "data");
    const lock = acquireDataFolderLock(folder);
    assert.equal(lock.folder, folder);
    const held = [DATA_FOLDER_LOCK_FILE_NAME, `${DATA_FOLDER_LOCK_FILE_NAME}-journal`];
    assert.deepEqual(
      listing(folder),
      held,
      "the folder is created; the lock adds its file and, while held, its journal",
    );
    assert.equal(await contend(folder, 200), `IN_USE ${folder}`);
    assert.deepEqual(listing(folder), held, "the refused process changed nothing");
    lock.release();
    lock.release();
    assert.deepEqual(listing(folder), [DATA_FOLDER_LOCK_FILE_NAME], "released: the lock file stays in place");
    assert.equal(await contend(folder, 200), "TAKEN");
  });

  await runCase("a starting process waits for a holder that is exiting, then takes the folder", async () => {
    const folder = caseDir("exiting");
    const marker = path.join(tempRoot, `exiting-${counter}.held`);
    const holder = holdFolder(folder, 1000, marker);
    await waitForFile(marker, "the holder to take the folder");
    const lock = acquireDataFolderLock(folder, 20000);
    const takenAt = Date.now();
    try {
      const released = Number(fs.readFileSync(`${marker}.released`, "utf8"));
      assert.ok(takenAt >= released, `taken after the holder finished (${takenAt} >= ${released})`);
      const finished = await holder.done;
      assert.equal(finished.code, 0, finished.err);
    } finally {
      lock.release();
    }
  });

  await runCase("the wait is bounded: a folder still held after it fails with a clear error", async () => {
    const folder = caseDir("bounded");
    const marker = path.join(tempRoot, `bounded-${counter}.held`);
    const holder = holdFolder(folder, "forever", marker);
    await waitForFile(marker, "the holder to take the folder");
    const startedAt = Date.now();
    assert.throws(
      () => acquireDataFolderLock(folder, 300),
      (error: unknown) => {
        assert.ok(error instanceof DataFolderInUseError, String(error));
        assert.equal(error.folder, folder);
        assert.equal(
          error.message,
          `Another GyShell process is using the data folder ${folder}. Close it, then start GyShell again.`,
        );
        return true;
      },
    );
    const waited = Date.now() - startedAt;
    assert.ok(waited >= 250 && waited < 3500, `it waited about its limit (${waited} ms)`);
    holder.child.kill("SIGKILL");
    await holder.done;
  });

  await runCase("a process killed while holding the folder releases it", async () => {
    const folder = caseDir("killed");
    const marker = path.join(tempRoot, `killed-${counter}.held`);
    const holder = holdFolder(folder, "forever", marker);
    await waitForFile(marker, "the holder to take the folder");
    assert.equal(await contend(folder, 200), `IN_USE ${folder}`);
    holder.child.kill("SIGKILL");
    assert.equal((await holder.done).signal, "SIGKILL");
    const lock = acquireDataFolderLock(folder, 5000);
    lock.release();
  });

  await runCase("another spelling of the same folder (a symbolic link) is the same lock", async () => {
    const folder = caseDir("alias");
    const lock = acquireDataFolderLock(folder);
    try {
      const alias = `${folder}-link`;
      linkFolder(folder, alias);
      assert.equal(await contend(alias, 200), `IN_USE ${alias}`);
    } finally {
      lock.release();
    }
  });

  await runCase("a folder this process holds is in use for it too (so the desktop app locks it once)", async () => {
    const folder = caseDir("same-process");
    const lock = acquireDataFolderLock(folder);
    try {
      const alias = `${folder}-link`;
      linkFolder(folder, alias);
      for (const spelling of [folder, alias]) {
        assert.throws(() => acquireDataFolderLock(spelling, 100), DataFolderInUseError, spelling);
      }
      // the refused attempts closed their connections without releasing this process's hold
      assert.equal(await contend(folder, 200), `IN_USE ${folder}`);
    } finally {
      lock.release();
    }
    acquireDataFolderLock(folder, 100).release();
  });

  const failsNamingFolder = (folder: string) => (error: Error & { cause?: unknown }) =>
    !(error instanceof DataFolderInUseError) &&
    error.message.startsWith(`GyShell cannot lock its data folder ${folder}: `) &&
    error.cause instanceof Error;

  await runCase("a lock that fails for another reason names its folder and keeps the cause", () => {
    // folder modes do not stop writes on Windows, nor for root
    if (process.platform === "win32" || process.getuid?.() === 0) return;
    const folder = caseDir("read-only");
    fs.mkdirSync(folder);
    fs.chmodSync(folder, 0o555);
    try {
      assert.throws(() => acquireDataFolderLock(folder, 100), failsNamingFolder(folder));
    } finally {
      fs.chmodSync(folder, 0o755);
    }
  });

  await runCase("a folder that cannot be created fails the same way", () => {
    const file = caseDir("a-file");
    fs.writeFileSync(file, "");
    const folder = path.join(file, "data");
    assert.throws(() => acquireDataFolderLock(folder, 100), failsNamingFolder(folder));
  });

  await runCase("one folder spelled two ways is one folder; two folders are two", () => {
    const folder = caseDir("SameFolder");
    const other = caseDir("other-folder");
    fs.mkdirSync(folder);
    fs.mkdirSync(other);
    const link = `${folder}-link`;
    linkFolder(folder, link);
    const spellings = [folder, link, path.join(folder, "..", path.basename(folder)), `${folder}${path.sep}`];
    // a different letter case names the same folder only where the disk ignores case (the macOS and Windows default)
    const otherCase = path.join(path.dirname(folder), path.basename(folder).toLowerCase());
    if (fs.existsSync(otherCase)) spellings.push(otherCase);
    for (const spelling of spellings) assert.equal(isSameFolder(folder, spelling), true, spelling);
    assert.equal(isSameFolder(folder, other), false);
    // a userData that Electron has not created yet: locking it creates it
    const missing = caseDir("not-created");
    assert.equal(isSameFolder(folder, missing), false);
    assert.equal(isSameFolder(missing, missing), false);
    assert.equal(fs.existsSync(missing), false, "asking creates nothing");
  });

  await runCase("both runtimes take the lock before anything reads or writes the folder, and hold it to exit", () => {
    const source = (relative: string): string => fs.readFileSync(path.join(here, relative), "utf8");
    const inOrder = (text: string, label: string, marks: string[]): void => {
      let previous = -1;
      for (const mark of marks) {
        const at = text.indexOf(mark);
        assert.ok(at > previous, `${label}: "${mark}" comes after "${marks[marks.indexOf(mark) - 1] ?? "start"}"`);
        previous = at;
      }
    };
    const backend = source("../runtimes/gybackend/startGyBackend.ts");
    inOrder(backend, "headless backend", [
      "const dataDir = resolveDataDir();",
      "acquireDataFolderLock(dataDir)",
      "process.env.GYSHELL_STORE_DIR = dataDir;",
      "new HistoryStorageMigration(",
      "new NodeSettingsService(",
    ]);
    const desktop = source("../../../electron/src/main/startElectronMain.ts");
    inOrder(desktop, "desktop app", [
      "app.requestSingleInstanceLock()",
      'app.on("second-instance", showMainWindow)',
      "await app.whenReady();",
      "process.env.GYSHELL_STORE_DIR = userDataDir;",
      "acquireDataFolderLock(storeDir)",
      "if (!isSameFolder(storeDir, userDataDir)) {",
      "acquireDataFolderLock(userDataDir)",
      "new ElectronAppSettingsMigration()",
      "new HistoryStorageMigration(",
    ]);
    for (const [text, label] of [[backend, "headless backend"], [desktop, "desktop app"]]) {
      // quit handlers still write the folder: only the exit releases it
      assert.equal(/\.release\(\)/.test(text), false, `${label} holds the folder until it exits`);
    }
  });
};

run()
  .then(() => process.exit(0))
  .catch((error) => {
    process.stderr.write(`${error?.stack || error}\n`);
    process.exit(1);
  });
