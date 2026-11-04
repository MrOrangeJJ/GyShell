import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { openBetterSqlite3Database } from "./betterSqlite3Runtime";
import { HistorySqliteStore } from "./HistorySqliteStore";
import {
  HISTORY_OPEN_LOCK_SUFFIX,
  HistoryOpenLockTimeoutError,
  withHistoryOpenLock,
} from "./historyOpenLock";
import {
  HISTORY_MIGRATION_JOURNAL_KEY,
  HistorySchemaTooNewError,
  readHistorySchemaVersion,
  verifyHistorySchemaV2,
} from "./historySchemaV2";

// The cross-process open lock: two GyShell processes never create or migrate the
// history database at the same time. Real child processes hold and contend for the lock.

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
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "gyshell-open-lock-"));
const children = new Set<ChildProcess>();
process.on("exit", () => {
  for (const child of children) child.kill("SIGKILL");
  fs.rmSync(tempRoot, { recursive: true, force: true });
});
let counter = 0;
const caseDir = (name: string): string => {
  const dir = path.join(tempRoot, `${name}-${(counter += 1)}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const waitForFile = async (filePath: string, label: string, timeoutMs = 20000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!fs.existsSync(filePath)) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await sleep(10);
  }
};

// Children run the real modules under the same TypeScript loader as this spec (tsx puts it in execArgv).
const HOLDER = `
import fs from "node:fs";
import { withHistoryOpenLock } from ${JSON.stringify(path.join(here, "historyOpenLock.ts"))};
const [dbPath, holdMs, marker] = process.argv.slice(2);
const pause = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
withHistoryOpenLock(dbPath, () => {
  fs.writeFileSync(marker, String(Date.now()));
  if (holdMs === "forever") for (;;) pause(1000);
  pause(Number(holdMs));
  fs.writeFileSync(marker + ".released", String(Date.now()));
});
`;

const OPENER = `
import fs from "node:fs";
import { HistorySqliteStore } from ${JSON.stringify(path.join(here, "HistorySqliteStore.ts"))};
const [dbPath, goFile] = process.argv.slice(2);
const pause = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
while (!fs.existsSync(goFile)) pause(1);
const store = new HistorySqliteStore({ filePath: dbPath });
console.log("OPENED " + store.listChatSessionSummaries().length);
store.close();
`;

const writeScript = (name: string, source: string): string => {
  const filePath = path.join(tempRoot, `${name}.mts`);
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
  const child = spawn(process.execPath, [...process.execArgv, script, ...args], {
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

const holdLock = (dbPath: string, holdMs: number | "forever", marker: string) =>
  start(writeScript("holder", HOLDER), [dbPath, String(holdMs), marker]);

/** A database as releases before v2 wrote it: v1 tables, no recorded version (the open migrates it). */
const createV1Database = (filePath: string, sessions: number): void => {
  const db = openBetterSqlite3Database(filePath);
  try {
    HistorySqliteStore.initializeDatabase(db);
    const insertSession = db.prepare(
      `INSERT INTO chat_sessions (id, title, last_checkpoint_offset, last_profile_max_tokens, created_at, updated_at)
       VALUES (?, ?, 0, NULL, 1000, 2000)`,
    );
    const insertMessage = db.prepare(
      `INSERT INTO chat_session_messages (session_id, position, message_id, message_type, message_data_json, is_compaction_marker)
       VALUES (?, ?, ?, ?, ?, 0)`,
    );
    db.transaction(() => {
      for (let session = 0; session < sessions; session += 1) {
        const id = `s${session}`;
        insertSession.run(id, `Title ${id}`);
        for (let position = 0; position < 40; position += 1) {
          const messageId = `${id}-m${position}`;
          const type = position % 2 === 0 ? "human" : "ai";
          insertMessage.run(
            id,
            position,
            messageId,
            type,
            JSON.stringify({ type, data: { content: `${messageId} text`, additional_kwargs: { _gyshellMessageId: messageId } } }),
          );
        }
      }
    })();
  } finally {
    db.close();
  }
};

const backupsOf = (filePath: string): string[] =>
  fs.readdirSync(path.dirname(filePath)).filter((name) => name.startsWith(`${path.basename(filePath)}.backup-v1-`));

const run = async (): Promise<void> => {
  await runCase("an open waits while another process holds the open lock, and runs only once it is released", async () => {
    const dbPath = path.join(caseDir("wait"), "history.sqlite");
    const marker = `${dbPath}.held`;
    const holder = holdLock(dbPath, 1500, marker);
    await waitForFile(marker, "the holder to take the lock");
    let ranAt = 0;
    const result = withHistoryOpenLock(dbPath, () => {
      ranAt = Date.now();
      return "ran";
    }, 20000);
    assert.equal(result, "ran");
    assert.ok(fs.existsSync(`${marker}.released`), "the holder had released the lock when the waiter ran");
    const released = Number(fs.readFileSync(`${marker}.released`, "utf8"));
    assert.ok(ranAt >= released, `the waiter ran after the holder released it (${ranAt} >= ${released})`);
    const finished = await holder.done;
    assert.equal(finished.code, 0, finished.err);
    assert.ok(fs.existsSync(`${dbPath}${HISTORY_OPEN_LOCK_SUFFIX}`), "the lock file stays in place");
    assert.equal(fs.existsSync(dbPath), false, "the lock never touches the database itself");
  });

  await runCase("an open that cannot take the lock in time fails with a clear error and runs nothing", async () => {
    const dbPath = path.join(caseDir("timeout"), "history.sqlite");
    const marker = `${dbPath}.held`;
    const holder = holdLock(dbPath, 4000, marker);
    await waitForFile(marker, "the holder to take the lock");
    let ran = false;
    const startedAt = Date.now();
    assert.throws(
      () => withHistoryOpenLock(dbPath, () => {
        ran = true;
      }, 300),
      (error: unknown) => {
        assert.ok(error instanceof HistoryOpenLockTimeoutError, String(error));
        assert.equal(error.timeoutMs, 300);
        assert.match(error.message, /Another GyShell process kept the conversation history busy/);
        return true;
      },
    );
    const waited = Date.now() - startedAt;
    assert.equal(ran, false);
    assert.ok(waited >= 250 && waited < 3500, `it waited about its timeout (${waited} ms)`);
    assert.equal(fs.existsSync(`${marker}.released`), false, "the holder still held it");
    assert.equal((await holder.done).code, 0);
    // once the holder is gone the same open succeeds
    assert.equal(withHistoryOpenLock(dbPath, () => 1, 2000), 1);
  });

  await runCase("a process that dies holding the lock releases it", async () => {
    const dbPath = path.join(caseDir("killed"), "history.sqlite");
    const marker = `${dbPath}.held`;
    const holder = holdLock(dbPath, "forever", marker);
    await waitForFile(marker, "the holder to take the lock");
    assert.throws(() => withHistoryOpenLock(dbPath, () => 0, 200), HistoryOpenLockTimeoutError, "it is held");
    holder.child.kill("SIGKILL");
    const finished = await holder.done;
    assert.equal(finished.signal, "SIGKILL");
    assert.equal(withHistoryOpenLock(dbPath, () => "after", 5000), "after");
  });

  await runCase("two processes that open the same older database together migrate it once", async () => {
    const dbPath = path.join(caseDir("migrate-race"), "history.sqlite");
    createV1Database(dbPath, 60);
    const goFile = `${dbPath}.go`;
    const opener = writeScript("opener", OPENER);
    const racers = [start(opener, [dbPath, goFile]), start(opener, [dbPath, goFile])];
    // both are loaded and spinning before either may open
    await sleep(2500);
    fs.writeFileSync(goFile, "");
    const results = await Promise.all(racers.map((racer) => racer.done));
    for (const result of results) {
      assert.equal(result.code, 0, result.err);
      assert.match(result.out, /OPENED 60/);
    }
    const upgrades = results.filter((result) => /upgraded to schema v2/.test(result.out));
    assert.equal(upgrades.length, 1, `exactly one process migrated:\n${results.map((result) => result.out).join("\n")}`);
    const backups = backupsOf(dbPath);
    assert.equal(backups.length, 1, `one backup is kept: ${backups.join(", ")}`);
    const db = openBetterSqlite3Database(dbPath);
    try {
      assert.equal(readHistorySchemaVersion(db), 2);
      const journal = JSON.parse(
        (db.prepare("SELECT value FROM history_meta WHERE key = ?").get(HISTORY_MIGRATION_JOURNAL_KEY) as { value: string }).value,
      );
      assert.equal(journal.status, "verified");
      assert.equal(journal.backup.ref, backups[0], "the journal names the backup that exists");
      assert.doesNotThrow(() => verifyHistorySchemaV2(db));
      assert.equal(Number((db.prepare("SELECT COUNT(*) AS n FROM chat_session_messages").get() as { n: number }).n), 60 * 40);
    } finally {
      db.close();
    }
  });

  await runCase("a database written by a newer release is refused before the lock: no lock file is created", () => {
    const dbPath = path.join(caseDir("newer"), "history.sqlite");
    const db = openBetterSqlite3Database(dbPath);
    try {
      db.exec("CREATE TABLE history_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
      db.prepare("INSERT INTO history_meta (key, value) VALUES ('history_schema_version', '9')").run();
    } finally {
      db.close();
    }
    assert.throws(() => new HistorySqliteStore({ filePath: dbPath }), HistorySchemaTooNewError);
    assert.equal(fs.existsSync(`${dbPath}${HISTORY_OPEN_LOCK_SUFFIX}`), false);
  });
};

run()
  .then(() => process.exit(0))
  .catch((error) => {
    process.stderr.write(`${error?.stack || error}\n`);
    process.exit(1);
  });
