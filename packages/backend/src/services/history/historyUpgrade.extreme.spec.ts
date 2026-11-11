import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Worker, type WorkerOptions } from "node:worker_threads";
import { openBetterSqlite3Database } from "./betterSqlite3Runtime";
import { HistorySqliteStore } from "./HistorySqliteStore";
import { HISTORY_V2_PLAN, readHistorySchemaVersion } from "./historySchemaV2";
import { runHistoryUpgradeInThisThread } from "./HistoryStorageMigration";
import { upgradeHistoryDatabase } from "./historyUpgrade";
import {
  HISTORY_UPGRADE_STAGE_WEIGHTS,
  HistoryUpgradeProgressTracker,
  type HistoryUpgradeOutcome,
  type HistoryUpgradeProgress,
  type HistoryUpgradeRunner,
} from "./historyUpgradeProgress";
import { createWorkerHistoryUpgradeRunner } from "./historyUpgradeWorkerClient";
import {
  describeWorkerError,
  type HistoryUpgradeWorkerError,
  type HistoryUpgradeWorkerMessage,
} from "./historyUpgradeWorkerProtocol";

// The startup upgrade of an existing history database: one forward-only progress bar over its stages, the upgrade
// itself (progress, outcome), and the runner that does it in a worker thread (with its fallback to the calling
// thread). Every case works on temporary files only.

const runCase = async (name: string, fn: () => Promise<void> | void): Promise<void> => {
  await fn();
  console.log(`PASS ${name}`);
};

const tempDirs: string[] = [];
const tempDir = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gyshell-history-upgrade-"));
  tempDirs.push(dir);
  return dir;
};

const quietly = async <T>(fn: () => Promise<T> | T): Promise<T> => {
  const { log, warn } = console;
  console.log = () => {};
  console.warn = () => {};
  try {
    return await fn();
  } finally {
    console.log = log;
    console.warn = warn;
  }
};

const QUIT_HINT = "If you quit GyShell now, the upgrade continues the next time GyShell starts.";

const IMAGE_SUPPLEMENT = "This is the image of the file that was read. Please Continue.";

/**
 * A database as releases before history v2 wrote it (v1 tables, no recorded version, no repair mark): `sessions`
 * sessions of `rows` rows, each with a generated prompt without its id (the upgrade stamps it) and an assistant row
 * with reasoning (the upgrade marks it), plus one read_file image read stored three times (the repair keeps one).
 */
const createV1Database = (filePath: string, sessions: number, rows: number): void => {
  const db = openBetterSqlite3Database(filePath);
  try {
    HistorySqliteStore.initializeDatabase(db);
    const insertSession = db.prepare(
      `INSERT INTO chat_sessions (id, title, last_checkpoint_offset, last_profile_max_tokens, created_at, updated_at)
       VALUES (?, ?, 0, NULL, 1000, 2000)`,
    );
    const insertMessage = db.prepare(
      `INSERT INTO chat_session_messages
         (session_id, position, message_id, message_type, message_data_json, is_compaction_marker)
       VALUES (?, ?, ?, ?, ?, NULL)`,
    );
    const stored = (type: string, content: unknown, kwargs: Record<string, unknown>) =>
      JSON.stringify({ type, data: { content, additional_kwargs: kwargs, response_metadata: {} } });
    db.transaction(() => {
      for (let s = 0; s < sessions; s += 1) {
        const id = `s${s}`;
        insertSession.run(id, `Title ${id}`);
        const systemJson = stored("system", "Today.\n# Role: GyShell Assistant\nrules", {});
        insertMessage.run(id, 0, `${id}-sys`, "system", systemJson);
        for (let r = 1; r < rows; r += 1) {
          const messageId = `${id}-m${r}`;
          const json =
            r % 2 === 1
              ? stored("human", `USER_REQUEST_IS:\nquestion ${r} ${"x".repeat(200)}`, { _gyshellMessageId: messageId })
              : stored("ai", `answer ${r}`, { _gyshellMessageId: messageId, reasoning_content: `thinking ${r}` });
          insertMessage.run(id, r, messageId, r % 2 === 1 ? "human" : "ai", json);
        }
      }
      const tool = JSON.stringify({
        type: "tool",
        data: { content: "Image read successfully.", name: "read_file", tool_call_id: "t1", additional_kwargs: {} },
      });
      // the same supplement three times, without an id (the repair rewrites only those)
      const image = JSON.stringify({
        type: "human",
        data: {
          content: [
            { type: "text", text: IMAGE_SUPPLEMENT },
            { type: "image_url", image_url: { url: "data:image/png;base64,AA==" } },
          ],
          additional_kwargs: {},
          response_metadata: {},
        },
      });
      insertSession.run("reads", "reads");
      insertMessage.run("reads", 0, "t1", "tool", tool);
      for (const [position, messageId] of [[1, "i1"], [2, "i2"], [3, "i3"]] as const) {
        insertMessage.run("reads", position, messageId, "human", image);
      }
    })();
  } finally {
    db.close();
  }
};

const versionOf = (filePath: string): number => {
  const db = openBetterSqlite3Database(filePath);
  try {
    return readHistorySchemaVersion(db);
  } finally {
    db.close();
  }
};

const stageOf = (progress: HistoryUpgradeProgress): string =>
  progress.stage === "step" ? `step:${progress.stepId}` : progress.stage;

/** The stages in the order they first report, each once. */
const stageOrder = (events: HistoryUpgradeProgress[]): string[] => {
  const order: string[] = [];
  for (const event of events) {
    const stage = stageOf(event);
    if (order[order.length - 1] !== stage) order.push(stage);
  }
  return order;
};

const FULL_ORDER = [
  "backup",
  "backup-check",
  ...HISTORY_V2_PLAN.steps.map((step) => `step:${step.id}`),
  "verify",
  "repair",
];

// --- fake workers ---------------------------------------------------------------------------------------------------

type Script = (worker: EventEmitter) => void;

/** A factory whose workers play `script` (on the next turn, as a real worker would) and that records its calls. */
const fakeFactory = (script: Script) => {
  const created: WorkerOptions[] = [];
  const factory = (options: WorkerOptions): Worker => {
    created.push(options);
    const worker = new EventEmitter();
    setImmediate(() => script(worker));
    return worker as unknown as Worker;
  };
  return { factory, created };
};

const message = (worker: EventEmitter, body: HistoryUpgradeWorkerMessage) => worker.emit("message", body);

const OUTCOME: HistoryUpgradeOutcome = {
  repair: { sessionsScanned: 4, sessionsRepaired: 2, removedMessages: 3, assignedMessageIds: 1 },
};
const FALLBACK_OUTCOME: HistoryUpgradeOutcome = {
  repair: { sessionsScanned: 7, sessionsRepaired: 7, removedMessages: 7, assignedMessageIds: 7 },
};

const spyFallback = () => {
  const calls: string[] = [];
  const fallback: HistoryUpgradeRunner = async (filePath, onProgress) => {
    calls.push(filePath);
    onProgress({ stage: "repair", done: 1, total: 1 });
    return FALLBACK_OUTCOME;
  };
  return { fallback, calls };
};

/**
 * Real worker threads running historyUpgradeWorker, after `prelude`. The app runs the worker from its built JavaScript
 * (electron-vite); here it is the TypeScript source, so the worker first registers this spec's TypeScript loader (tsx
 * registers it in the main thread only). Records the type of every message the workers send, and their exits.
 */
const realWorkers = (prelude = "") => {
  const loaderUrl = import.meta.resolve("tsx/esm/api");
  const entryUrl = new URL("./historyUpgradeWorker.ts", import.meta.url).href;
  const bootstrap =
    `${prelude}\nimport(${JSON.stringify(loaderUrl)})` +
    `.then(({ register }) => { register(); return import(${JSON.stringify(entryUrl)}); })` +
    `.catch((error) => { setImmediate(() => { throw error; }); });`;
  const messages: string[] = [];
  const exits: Array<Promise<unknown>> = [];
  const factory = (options: WorkerOptions): Worker => {
    const worker = new Worker(bootstrap, { ...options, eval: true });
    worker.on("message", (body: HistoryUpgradeWorkerMessage) => messages.push(body.type));
    exits.push(new Promise((resolve) => worker.once("exit", resolve)));
    return worker;
  };
  return { factory, messages, exits };
};

/** Makes the worker's require of the SQLite package fail, as a native module built for another runtime does. */
const SQLITE_FAILS_TO_LOAD = [
  'const Module = process.getBuiltinModule("node:module");',
  "const load = Module._load;",
  "Module._load = function (request, ...rest) {",
  '  if (/better-sqlite3/.test(String(request))) throw new Error("dlopen failed (simulated)");',
  "  return load.call(this, request, ...rest);",
  "};",
].join("\n");

const settle = async (promise: Promise<unknown>): Promise<{ value?: unknown; error?: unknown }> => {
  try {
    return { value: await promise };
  } catch (error) {
    return { error };
  }
};

const run = async (): Promise<void> => {
  // --- the bar ------------------------------------------------------------------------------------------------------

  await runCase("the bar's stages are the upgrade's own, in order, with weights that make up the whole", () => {
    assert.deepEqual(HISTORY_UPGRADE_STAGE_WEIGHTS.map(([key]) => key), FULL_ORDER);
    assert.equal(HISTORY_UPGRADE_STAGE_WEIGHTS.reduce((sum, [, weight]) => sum + weight, 0), 100);
    assert.ok(HISTORY_UPGRADE_STAGE_WEIGHTS.every(([, weight]) => weight > 0));
  });

  await runCase("a full run fills the bar stage by stage, by each stage's weight, and stops at 99", () => {
    const tracker = new HistoryUpgradeProgressTracker();
    const at = (progress: HistoryUpgradeProgress) => tracker.update(progress).percent;
    assert.equal(at({ stage: "backup", done: 0, total: 0 }), 0);
    assert.equal(at({ stage: "backup", done: 50, total: 100 }), 3, "half the backup (weight 7)");
    assert.equal(at({ stage: "backup", done: 150, total: 100 }), 7, "a report past its total fills its own stage only");
    assert.equal(at({ stage: "backup", done: 100, total: 100 }), 7);
    assert.equal(at({ stage: "backup-check", done: 0, total: 0 }), 7);
    assert.equal(at({ stage: "backup-check", done: 1, total: 1 }), 10);
    const [first, second, third] = HISTORY_V2_PLAN.steps.map((step) => step.id);
    assert.equal(at({ stage: "step", stepId: first, done: 0, total: 0 }), 10);
    assert.equal(at({ stage: "step", stepId: second, done: 20, total: 40 }), 31, "the first step counts as done");
    assert.equal(at({ stage: "step", stepId: third, done: 18, total: 18 }), 69);
    assert.equal(at({ stage: "verify", done: 7, total: 14 }), 76);
    assert.equal(at({ stage: "repair", done: 0, total: 0 }), 83);
    assert.equal(at({ stage: "repair", done: 15, total: 17 }), 98);
    assert.equal(at({ stage: "repair", done: 17, total: 17 }), 99, "finishing is what reaches 100");
  });

  await runCase("stages with nothing to do are left out of the whole; reports that would go back are ignored", () => {
    // a resumed upgrade: no backup, the first step already done
    const resumed = new HistoryUpgradeProgressTracker();
    assert.equal(resumed.update({ stage: "backup-check", done: 0, total: 0 }).percent, 0);
    assert.equal(resumed.update({ stage: "backup-check", done: 1, total: 1 }).percent, Math.floor((3 / 93) * 100));
    const [, second] = HISTORY_V2_PLAN.steps.map((step) => step.id);
    assert.equal(
      resumed.update({ stage: "step", stepId: second, done: 0, total: 0 }).percent,
      Math.floor((3 / 92) * 100),
      "the skipped first step is out of the whole too",
    );
    // a share that is exactly whole is not floored to one less: without the backup, 37.2 of 93 is 40 (the division
    // gives 39.99999999999999)
    const exact = new HistoryUpgradeProgressTracker();
    const [first] = HISTORY_V2_PLAN.steps.map((step) => step.id);
    exact.update({ stage: "backup-check", done: 1, total: 1 });
    exact.update({ stage: "step", stepId: first, done: 0, total: 0 });
    assert.equal(exact.update({ stage: "step", stepId: second, done: 83, total: 100 }).percent, 40);
    // only the repair (a database upgraded by an earlier release): the bar is the repair's
    const repairOnly = new HistoryUpgradeProgressTracker();
    assert.equal(repairOnly.update({ stage: "repair", done: 0, total: 0 }).percent, 0);
    assert.equal(repairOnly.update({ stage: "repair", done: 1, total: 2 }).percent, 50);
    // a lower fraction, an earlier stage, a rollback and an unknown step move nothing back
    const tracker = new HistoryUpgradeProgressTracker();
    tracker.update({ stage: "verify", done: 0, total: 0 });
    const high = tracker.update({ stage: "verify", done: 8, total: 10 }).percent;
    assert.equal(tracker.update({ stage: "verify", done: 2, total: 10 }).percent, high);
    assert.equal(tracker.update({ stage: "backup", done: 1, total: 1 }).percent, high);
    assert.equal(tracker.update({ stage: "rollback", done: 1, total: 1 }).percent, high);
    assert.equal(tracker.update({ stage: "step", stepId: "a-later-release-step", done: 1, total: 1 }).percent, high);
    assert.equal(tracker.update({ stage: "verify", done: 5, total: 0 }).percent, high, "an unknown total counts 0");
  });

  await runCase("seeded random report sequences never move the bar back and keep it a whole number within 0-99", () => {
    let seed = 7;
    const random = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    const stages: HistoryUpgradeProgress[] = [
      ...FULL_ORDER.map((key) =>
        key.startsWith("step:")
          ? { stage: "step" as const, stepId: key.slice(5), done: 0, total: 0 }
          : { stage: key as HistoryUpgradeProgress["stage"], done: 0, total: 0 },
      ),
      { stage: "rollback", done: 0, total: 0 },
      { stage: "step", stepId: "unknown", done: 0, total: 0 },
    ];
    for (let sequence = 0; sequence < 300; sequence += 1) {
      const tracker = new HistoryUpgradeProgressTracker();
      let last = 0;
      for (let report = 0; report < 40; report += 1) {
        const base = stages[Math.floor(random() * stages.length)];
        const total = random() < 0.2 ? 0 : 1 + Math.floor(random() * 1000);
        const done = Math.floor(random() * (total + 50)) - 10;
        const { percent } = tracker.update({ ...base, done, total });
        assert.ok(Number.isInteger(percent) && percent >= 0 && percent <= 99, `sequence ${sequence}: ${percent}`);
        assert.ok(percent >= last, `sequence ${sequence}: ${last} -> ${percent}`);
        last = percent;
      }
    }
  });

  await runCase("the message names the stage; from the steps on, off this thread, it says a quit resumes later", () => {
    const tracker = new HistoryUpgradeProgressTracker();
    assert.equal(tracker.view().message, "Checking stored conversations.");
    // the message a stage opens with (0 of 0), from a new tracker; reported by a worker unless `offThread` is false
    const messageOf = (stage: HistoryUpgradeProgress["stage"], stepId?: string, offThread = true) =>
      new HistoryUpgradeProgressTracker().update({ stage, stepId, done: 0, total: 0, offThread }).message;
    assert.equal(messageOf("backup"), "Backing up your conversation history before upgrading it.");
    assert.equal(messageOf("backup-check"), "Checking the backup.");
    HISTORY_V2_PLAN.steps.forEach((step, index) => {
      assert.equal(
        messageOf("step", step.id),
        `Upgrading conversation history (step ${index + 1} of 3). ${QUIT_HINT}`,
      );
    });
    assert.equal(messageOf("step", "other"), `Upgrading conversation history. ${QUIT_HINT}`);
    assert.equal(messageOf("verify"), `Checking the upgraded conversation history. ${QUIT_HINT}`);
    assert.equal(messageOf("repair"), `Cleaning up duplicated images in stored conversations. ${QUIT_HINT}`);
    const rollback = messageOf("rollback");
    assert.match(rollback, /Restoring your conversation history from the backup/);
    // before the backup is recorded a quit starts over, and during a rollback it is not the upgrade that continues
    for (const stage of ["backup", "backup-check", "rollback"] as const) {
      assert.ok(!messageOf(stage).includes(QUIT_HINT), stage);
    }
    // the upgrade in this thread (the fallback; gybackend): a quit is not handled until it ends, so no hint
    const step2 = HISTORY_V2_PLAN.steps[1].id;
    assert.equal(messageOf("step", step2, false), "Upgrading conversation history (step 2 of 3).");
    assert.equal(messageOf("verify", undefined, false), "Checking the upgraded conversation history.");
    assert.equal(messageOf("repair", undefined, false), "Cleaning up duplicated images in stored conversations.");
    assert.equal(
      new HistoryUpgradeProgressTracker().update({ stage: "verify", done: 0, total: 0 }).message,
      "Checking the upgraded conversation history.",
      "unmarked progress is this thread's",
    );
  });

  // --- the upgrade --------------------------------------------------------------------------------------------------

  await runCase(
    "upgrading a v1 database reports every stage in order, then repairs; an up-to-date one reports nothing",
    async () => {
      const filePath = path.join(tempDir(), "gyshell-history.sqlite");
      createV1Database(filePath, 6, 9);
      const events: HistoryUpgradeProgress[] = [];
      const outcome = await quietly(() => upgradeHistoryDatabase(filePath, (progress) => events.push(progress)));
      assert.equal(versionOf(filePath), 2);
      assert.equal(outcome.repair.sessionsRepaired, 1);
      assert.equal(outcome.repair.removedMessages, 2);
      assert.deepEqual(stageOrder(events), FULL_ORDER);
      // each stage opens at 0 of 0, its reports never exceed their total, and it ends complete; the first step (a few
      // schema statements) only says that it starts: it counts as done when the next stage reports
      const [schemaStep] = HISTORY_V2_PLAN.steps.map((step) => `step:${step.id}`);
      for (const stage of FULL_ORDER) {
        const own = events.filter((event) => stageOf(event) === stage);
        assert.deepEqual([own[0].done, own[0].total], [0, 0], `${stage} opens at 0/0`);
        assert.ok(own.every((event) => event.done >= 0 && event.done <= event.total), stage);
        if (stage === schemaStep) {
          assert.equal(own.length, 1, stage);
          continue;
        }
        const last = own[own.length - 1];
        assert.ok(last.total > 0 && last.done === last.total, `${stage} ends complete (${last.done}/${last.total})`);
      }
      // the backup is a byte copy: its bytes are reported, and they are the database file's size at that moment
      const backup = events.filter((event) => event.stage === "backup");
      assert.ok(backup[backup.length - 1].total >= 4096, "backup bytes");
      // the second step counts message rows, a session at a time (sessions differ in size by orders of magnitude)
      const rowsStep = `step:${HISTORY_V2_PLAN.steps[1].id}`;
      const rowReports = events.filter((event) => stageOf(event) === rowsStep).slice(1);
      assert.ok(
        rowReports.every((event) => event.total === 6 * 9 + 4),
        "of all message rows: six sessions of 9, one of 4",
      );
      const passed = [...new Set(rowReports.map((event) => event.done))];
      assert.deepEqual(
        passed.slice(1).map((done, index) => done - passed[index]).sort((left, right) => left - right),
        [4, 9, 9, 9, 9, 9, 9],
        `a session at a time (${passed})`,
      );
      // the repair's scan counts two units per candidate session (one here), then each candidate session one
      assert.deepEqual(
        events.filter((event) => event.stage === "repair").map((event) => `${event.done}/${event.total}`),
        ["0/0", "2/3", "2/3", "3/3"],
      );
      // and the bar over these reports moves forward only, to 99
      const tracker = new HistoryUpgradeProgressTracker();
      const percents = events.map((event) => tracker.update(event).percent);
      assert.ok(percents.every((percent, index) => index === 0 || percent >= percents[index - 1]), percents.join(","));
      assert.equal(percents[percents.length - 1], 99);

      const again: HistoryUpgradeProgress[] = [];
      const second = await quietly(() => upgradeHistoryDatabase(filePath, (progress) => again.push(progress)));
      assert.deepEqual(again, [], "nothing to do, nothing reported (no overlay on a normal start)");
      assert.equal(second.repair.sessionsRepaired, 0);

      // a database the repair has not run on, with no supplement left: the scan is the whole repair, and it fills it
      const db = openBetterSqlite3Database(filePath);
      db.prepare("DELETE FROM history_meta WHERE key = 'read_file_image_supplement_repair_version'").run();
      db.prepare("DELETE FROM chat_session_messages WHERE session_id = 'reads'").run();
      db.close();
      const repairOnly: HistoryUpgradeProgress[] = [];
      await quietly(() => upgradeHistoryDatabase(filePath, (progress) => repairOnly.push(progress)));
      assert.deepEqual(
        repairOnly.map((event) => `${event.stage} ${event.done}/${event.total}`),
        ["repair 0/0", "repair 1/1", "repair 1/1"],
      );
    },
  );

  await runCase("a progress listener that throws changes nothing: the upgrade and the repair complete", async () => {
    const filePath = path.join(tempDir(), "gyshell-history.sqlite");
    createV1Database(filePath, 3, 5);
    let calls = 0;
    const outcome = await quietly(() =>
      runHistoryUpgradeInThisThread(filePath, () => {
        calls += 1;
        throw new Error("listener broke");
      }),
    );
    assert.ok(calls > 10, `${calls}`);
    assert.equal(versionOf(filePath), 2);
    assert.equal(outcome.repair.sessionsRepaired, 1);
  });

  // --- the worker runner --------------------------------------------------------------------------------------------

  await runCase("worker runner: progress is passed on in order and the worker's outcome is the result", async () => {
    const { factory, created } = fakeFactory((worker) => {
      message(worker, { type: "started" });
      message(worker, { type: "progress", progress: { stage: "backup", done: 0, total: 0 } });
      message(worker, { type: "progress", progress: { stage: "backup", done: 5, total: 10 } });
      message(worker, { type: "done", outcome: OUTCOME });
      worker.emit("exit", 0);
    });
    const { fallback, calls } = spyFallback();
    const seen: string[] = [];
    let throwOnce = true;
    const result = await createWorkerHistoryUpgradeRunner(factory, fallback)("/db/path", (progress) => {
      seen.push(`${progress.stage} ${progress.done}/${progress.total} ${progress.offThread}`);
      if (throwOnce) {
        throwOnce = false;
        throw new Error("a listener that throws is ignored");
      }
    });
    assert.deepEqual(result, OUTCOME);
    // marked as the worker's: this thread stays free meanwhile
    assert.deepEqual(seen, ["backup 0/0 true", "backup 5/10 true"]);
    assert.deepEqual(created, [{ workerData: { filePath: "/db/path" } }]);
    assert.deepEqual(calls, [], "no fallback");
  });

  await runCase("worker runner: a worker that cannot start is replaced by the upgrade in this thread", async () => {
    const scripts: Array<[string, Script | null]> = [
      ["the worker cannot be created", null],
      ["its code fails to load", (worker) => worker.emit("error", new Error("Cannot find module"))],
      ["it exits before it starts", (worker) => worker.emit("exit", 1)],
      [
        "SQLite fails to load in it",
        (worker) => {
          worker.emit("error", new Error("dlopen failed"));
          worker.emit("exit", 1);
        },
      ],
      [
        "it reports more than one error",
        (worker) => {
          worker.emit("error", new Error("first"));
          worker.emit("error", new Error("second"));
          worker.emit("exit", 1);
        },
      ],
    ];
    for (const [label, script] of scripts) {
      const { fallback, calls } = spyFallback();
      const factory = script
        ? fakeFactory(script).factory
        : () => {
            throw new Error("no worker threads here");
          };
      const seen: string[] = [];
      const result = await quietly(() =>
        createWorkerHistoryUpgradeRunner(factory, fallback)("/db/path", (progress) =>
          seen.push(`${progress.stage} ${progress.offThread}`),
        ),
      );
      assert.deepEqual(result, FALLBACK_OUTCOME, label);
      assert.deepEqual(calls, ["/db/path"], `${label}: the fallback ran once`);
      // passed on as it is: the fallback works in this thread, so it is not marked as off it
      assert.deepEqual(seen, ["repair undefined"], `${label}: the fallback's progress is passed on`);
    }
    // the fallback's own failure is the result
    const failing: HistoryUpgradeRunner = async () => {
      throw new Error("inline upgrade failed");
    };
    const exitsAtOnce = fakeFactory((worker) => worker.emit("exit", 1)).factory;
    const outcome = await settle(
      quietly(() => createWorkerHistoryUpgradeRunner(exitsAtOnce, failing)("/db", () => {})),
    );
    assert.match(String(outcome.error), /inline upgrade failed/);
    // so is a fallback that throws instead of rejecting, also one a worker event starts (a throw there would be
    // uncaught: it would end the process)
    const throwing = ((): never => {
      throw new Error("inline upgrade threw");
    }) as unknown as HistoryUpgradeRunner;
    const pending: Array<[string, (options: WorkerOptions) => Worker]> = [
      [
        "the worker cannot be created",
        () => {
          throw new Error("no worker threads here");
        },
      ],
      [
        "its code fails to load",
        fakeFactory((worker) => worker.emit("error", new Error("Cannot find module"))).factory,
      ],
      ["it exits before it starts", fakeFactory((worker) => worker.emit("exit", 1)).factory],
    ];
    for (const [label, factory] of pending) {
      const thrown = await settle(quietly(() => createWorkerHistoryUpgradeRunner(factory, throwing)("/db", () => {})));
      assert.match(String(thrown.error), /inline upgrade threw/, label);
    }
  });

  await runCase(
    "worker runner: once the worker has started, its failure rejects and nothing runs again here",
    async () => {
      const cases: Array<[string, Script, RegExp]> = [
        [
          "the upgrade fails",
          (worker) => {
            message(worker, { type: "started" });
            message(worker, {
              type: "failed",
              error: {
                name: "MigrationRolledBackError",
                message: "Migration history-v2 failed and was rolled back: x",
              },
            });
            worker.emit("exit", 0);
          },
          /^MigrationRolledBackError: Migration history-v2 failed and was rolled back: x$/,
        ],
        [
          "the worker throws",
          (worker) => {
            message(worker, { type: "started" });
            worker.emit("error", new Error("out of memory"));
            worker.emit("exit", 1);
          },
          /out of memory/,
        ],
        [
          "the worker exits",
          (worker) => {
            message(worker, { type: "started" });
            message(worker, { type: "progress", progress: { stage: "verify", done: 0, total: 0 } });
            worker.emit("exit", 9);
          },
          /stopped unexpectedly \(worker exit code 9\)/,
        ],
      ];
      for (const [label, script, pattern] of cases) {
        const { fallback, calls } = spyFallback();
        const runner = createWorkerHistoryUpgradeRunner(fakeFactory(script).factory, fallback);
        const outcome = await settle(runner("/db", () => {}));
        assert.ok(outcome.error instanceof Error, label);
        assert.match(`${(outcome.error as Error).name}: ${(outcome.error as Error).message}`, pattern, label);
        assert.deepEqual(calls, [], `${label}: no second upgrade in this thread`);
      }
      // messages after the result are ignored (a late progress or failure changes nothing)
      const seen: string[] = [];
      const result = await createWorkerHistoryUpgradeRunner(
        fakeFactory((worker) => {
          message(worker, { type: "started" });
          message(worker, { type: "done", outcome: OUTCOME });
          message(worker, { type: "progress", progress: { stage: "repair", done: 1, total: 1 } });
          message(worker, { type: "failed", error: { name: "Error", message: "late" } });
          worker.emit("error", new Error("late"));
          worker.emit("exit", 1);
        }).factory,
        spyFallback().fallback,
      )("/db", (progress) => seen.push(progress.stage));
      assert.deepEqual(result, OUTCOME);
      assert.deepEqual(seen, []);
    },
  );

  await runCase("a real worker thread upgrades the database while this thread keeps running", async () => {
    const filePath = path.join(tempDir(), "gyshell-history.sqlite");
    createV1Database(filePath, 400, 40);
    const { fallback, calls } = spyFallback();
    const { factory: createWorker } = realWorkers();
    const events: HistoryUpgradeProgress[] = [];
    // this thread's timers keep firing while the worker works (an upgrade in this thread would hold them all back)
    let ticks = 0;
    const ticksAtEvent: number[] = [];
    const timer = setInterval(() => {
      ticks += 1;
    }, 1);
    let outcome: HistoryUpgradeOutcome;
    try {
      outcome = await createWorkerHistoryUpgradeRunner(createWorker, fallback)(filePath, (progress) => {
        events.push(progress);
        ticksAtEvent.push(ticks);
      });
    } finally {
      clearInterval(timer);
    }
    assert.deepEqual(calls, [], "the worker ran the upgrade (no fallback)");
    assert.equal(versionOf(filePath), 2);
    assert.equal(outcome.repair.sessionsRepaired, 1);
    assert.deepEqual(stageOrder(events), FULL_ORDER);
    assert.ok(events.every((event) => event.offThread === true), "every report is marked as the worker's");
    const [firstTicks, lastTicks] = [ticksAtEvent[0], ticksAtEvent[ticksAtEvent.length - 1]];
    assert.ok(
      lastTicks > firstTicks,
      `timers fired between the first and the last progress report (${firstTicks} -> ${lastTicks})`,
    );
    // a failure in the worker comes back with its name and message: a database written by a newer release
    const newer = path.join(tempDir(), "gyshell-history.sqlite");
    createV1Database(newer, 1, 2);
    const db = openBetterSqlite3Database(newer);
    db.prepare("INSERT INTO history_meta (key, value) VALUES ('history_schema_version', '9')").run();
    db.close();
    const failed = await settle(createWorkerHistoryUpgradeRunner(createWorker, fallback)(newer, () => {}));
    assert.equal((failed.error as Error).name, "HistorySchemaTooNewError");
    assert.match((failed.error as Error).message, /version 9/);
    // a rolled-back upgrade comes back as it fails in this thread: its name and message, and the step's own error as
    // its cause (a trigger refuses the steps' writes to the messages)
    const refusingSteps = (): string => {
      const file = path.join(tempDir(), "gyshell-history.sqlite");
      createV1Database(file, 1, 2);
      const refusing = openBetterSqlite3Database(file);
      for (const event of ["INSERT", "UPDATE", "DELETE"]) {
        refusing.exec(
          `CREATE TRIGGER refuse_${event.toLowerCase()} BEFORE ${event} ON chat_session_messages
           BEGIN SELECT RAISE(ABORT, 'refused by a trigger (simulated)'); END`,
        );
      }
      refusing.close();
      return file;
    };
    const chain = (error: unknown): string[] => {
      const links: string[] = [];
      for (let link = error; link instanceof Error && links.length < 5; link = (link as { cause?: unknown }).cause) {
        links.push(`${link.name}: ${link.message}`);
      }
      return links;
    };
    const inline = await settle(quietly(() => runHistoryUpgradeInThisThread(refusingSteps(), () => {})));
    const inWorker = await settle(
      quietly(() => createWorkerHistoryUpgradeRunner(createWorker, fallback)(refusingSteps(), () => {})),
    );
    const expected = chain(inline.error);
    assert.equal(expected.length, 2, `precondition: rolled back, with the step's error as cause: ${expected}`);
    assert.match(expected[0], /^MigrationRolledBackError: /);
    assert.match(expected[1], /refused by a trigger \(simulated\)/);
    assert.deepEqual(chain(inWorker.error), expected, "the same from the worker");
    const cause = (inWorker.error as { cause?: Error }).cause;
    assert.match(String(cause?.stack), /refused by a trigger \(simulated\)/, "with the cause's stack");
    assert.deepEqual(calls, []);
  });

  await runCase("a worker's error is described with its causes, at most four deep (a chain may loop back)", () => {
    const looped: Error & { cause?: unknown } = new Error("loop");
    looped.cause = looped;
    let depth = 0;
    for (let link: HistoryUpgradeWorkerError | undefined = describeWorkerError(looped).cause; link; link = link.cause) {
      assert.equal(link.message, "loop");
      depth += 1;
    }
    assert.equal(depth, 4);
    assert.deepEqual(describeWorkerError("plain text"), { name: "Error", message: "plain text" });
    const outer: Error & { cause?: unknown } = new Error("outer");
    outer.cause = "inner text";
    assert.deepEqual(describeWorkerError(outer).cause, { name: "Error", message: "inner text" });
    assert.equal("cause" in describeWorkerError(new Error("alone")), false, "no cause, none described");
  });

  await runCase(
    "a real worker thread in which SQLite cannot load never starts: the upgrade runs in this thread",
    async () => {
      const filePath = path.join(tempDir(), "gyshell-history.sqlite");
      createV1Database(filePath, 1, 2);
      const { fallback, calls } = spyFallback();
      const { factory, messages, exits } = realWorkers(SQLITE_FAILS_TO_LOAD);
      const seen: string[] = [];
      const result = await quietly(() =>
        createWorkerHistoryUpgradeRunner(factory, fallback)(filePath, (progress) => seen.push(progress.stage)),
      );
      await Promise.all(exits);
      assert.equal(exits.length, 1, "one worker");
      assert.deepEqual(messages, [], "the worker never said it started (its failure is not the upgrade's)");
      assert.deepEqual(result, FALLBACK_OUTCOME);
      assert.deepEqual(calls, [filePath], "the upgrade ran in this thread instead");
      assert.deepEqual(seen, ["repair"], "with its progress");
      assert.equal(versionOf(filePath), 1, "the worker wrote nothing");
    },
  );
};

run()
  .then(() => {
    for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
  })
  .catch((error) => {
    for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
    console.error(error);
    process.exit(1);
  });
