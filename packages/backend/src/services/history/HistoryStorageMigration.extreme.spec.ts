import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { openBetterSqlite3Database, type DatabaseHandle } from "./betterSqlite3Runtime";
import { HistoryStorageMigration, type HistoryMigrationState } from "./HistoryStorageMigration";
import { HistorySqliteStore } from "./HistorySqliteStore";
import type { HistoryUpgradeRunner } from "./historyUpgradeProgress";

const assertCondition = (condition: unknown, message: string): void => {
  if (!condition) {
    throw new Error(message);
  }
};

const assertEqual = <T>(actual: T, expected: T, message: string): void => {
  if (actual !== expected) {
    throw new Error(
      `${message}. expected=${String(expected)} actual=${String(actual)}`,
    );
  }
};

const runCase = async (
  name: string,
  fn: () => Promise<void> | void,
): Promise<void> => {
  await fn();
  console.log(`PASS ${name}`);
};

const withTempDir = async (
  fn: (dir: string) => Promise<void>,
): Promise<void> => {
  const dir = fs.mkdtempSync(
    path.join(os.tmpdir(), "gyshell-history-extreme-"),
  );
  try {
    await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

const here = path.dirname(fileURLToPath(import.meta.url));

interface OtherProcess {
  exited: Promise<number | null>;
  /** Ends the process if it still runs and waits for it (the case's folder is deleted after this). */
  stop: () => Promise<void>;
}

/** How long the other process keeps what it holds. */
const OTHER_PROCESS_HOLD_MS = 2000;

/**
 * Runs `source` as another process with `args` and returns once that process has created `readyFile`. The source is
 * TypeScript that imports the real modules (`here`) under this spec's loader, which tsx puts in execArgv.
 */
const startOtherProcess = async (
  dir: string,
  source: string,
  args: string[],
  readyFile: string,
): Promise<OtherProcess> => {
  const scriptPath = path.join(dir, "other-process.mts");
  fs.writeFileSync(scriptPath, source);
  const child = spawn(process.execPath, [...process.execArgv, scriptPath, ...args], {
    stdio: ["ignore", "inherit", "inherit"],
  });
  let exitCode: number | null | undefined;
  const exited = new Promise<number | null>((resolve) => {
    child.on("exit", (code) => {
      exitCode = code;
      resolve(code);
    });
    // a process that could not start (no pid) emits no exit
    child.on("error", (error) => {
      console.error("the other process failed:", error);
      if (child.pid !== undefined) return;
      exitCode = null;
      resolve(null);
    });
  });
  const stop = async (): Promise<void> => {
    if (exitCode === undefined) child.kill("SIGKILL");
    await exited;
  };
  const deadline = Date.now() + 20000;
  while (!fs.existsSync(readyFile)) {
    if (exitCode !== undefined) throw new Error(`the other process exited (${exitCode}) before it was ready`);
    if (Date.now() > deadline) {
      await stop();
      throw new Error("the other process did not get ready");
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return { exited, stop };
};

const REPAIR_KEY = "read_file_image_supplement_repair_version";
const REPAIR_MARK_SQL = `SELECT value FROM history_meta WHERE key = '${REPAIR_KEY}'`;
const SCHEMA_VERSION_SQL = "SELECT value FROM history_meta WHERE key = 'history_schema_version'";
const MESSAGE_ROWS_SQL =
  "SELECT session_id, position, message_id, message_data_json FROM chat_session_messages ORDER BY session_id, position";

/**
 * Under the repair's version 1 mark: each session in `copied` (by default "dupes"), one read_file image read stored
 * with three copies (t1, i1, i2, i3); session "stamped", a read whose supplement already has its id (a candidate of the
 * repair that needs nothing). `padding` gives a session's read a text of that many characters in its tool row's response
 * metadata, which the repair keeps as it is.
 */
const seedReadFileRepairCandidate = (
  sqlitePath: string,
  copied: string[] = ["dupes"],
  padding: Record<string, number> = {},
): void => {
  const message = (id: string, type: string, data: Record<string, unknown>) => ({
    id,
    type,
    data: { type, data: { additional_kwargs: {}, response_metadata: {}, ...data } },
  });
  const imageRow = (id: string, additional_kwargs: Record<string, unknown> = {}) =>
    message(id, "human", {
      additional_kwargs,
      content: [
        { type: "text", text: "This is the image of the file that was read. Please Continue." },
        { type: "image_url", image_url: { url: "data:image/png;base64,AA==" } },
      ],
    });
  const readTool = (id: string, pad = 0) =>
    message(id, "tool", {
      content: "Image read successfully.",
      name: "read_file",
      tool_call_id: id,
      ...(pad > 0 ? { response_metadata: { padding: "x".repeat(pad) } } : {}),
    });
  const seed = new HistorySqliteStore({ filePath: sqlitePath });
  try {
    for (const id of copied) {
      seed.saveChatSession({
        id,
        title: id,
        messages: [readTool("t1", padding[id]), imageRow("i1"), imageRow("i2"), imageRow("i3")],
        lastCheckpointOffset: 0,
        createdAt: 1,
        updatedAt: 1,
      });
    }
    seed.saveChatSession({
      id: "stamped",
      title: "stamped",
      messages: [readTool("s1"), imageRow("s2", { _gyshellMessageId: "s1:read-file-image" })],
      lastCheckpointOffset: 0,
      createdAt: 1,
      updatedAt: 1,
    });
  } finally {
    seed.close();
  }
  const db = openBetterSqlite3Database(sqlitePath);
  try {
    db.prepare(
      "INSERT INTO history_meta (key, value) VALUES ('read_file_image_supplement_repair_version', '1') ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    ).run();
  } finally {
    db.close();
  }
};

const readDatabase = <T>(sqlitePath: string, read: (db: DatabaseHandle) => T): T => {
  const db = openBetterSqlite3Database(sqlitePath);
  try {
    return read(db);
  } finally {
    db.close();
  }
};

const quietly = async <T>(fn: () => Promise<T>): Promise<T> => {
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

/**
 * A database as releases before history v2 wrote it (v1 tables, no recorded version, no repair mark): `sessions`
 * sessions with a generated prompt without its id and assistant rows with reasoning, and one read_file image read
 * stored three times (the repair removes two copies).
 */
const createV1Database = (sqlitePath: string, sessions: number): void => {
  const db = openBetterSqlite3Database(sqlitePath);
  try {
    HistorySqliteStore.initializeDatabase(db);
    const insertSession = db.prepare(
      `INSERT INTO chat_sessions (id, title, last_checkpoint_offset, last_profile_max_tokens, created_at, updated_at)
       VALUES (?, ?, 0, NULL, 1, 2)`,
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
        insertSession.run(`s${s}`, `S${s}`);
        insertMessage.run(`s${s}`, 0, `s${s}-p`, "system", stored("system", "x\n# Role: GyShell Assistant\nrules", {}));
        for (let r = 1; r < 12; r += 1) {
          const id = `s${s}-${r}`;
          insertMessage.run(
            `s${s}`,
            r,
            id,
            r % 2 ? "human" : "ai",
            r % 2
              ? stored("human", `USER_REQUEST_IS:\nq${r}`, { _gyshellMessageId: id })
              : stored("ai", `a${r}`, { _gyshellMessageId: id, reasoning_content: `t${r}` }),
          );
        }
      }
      insertSession.run("reads", "reads");
      insertMessage.run(
        "reads",
        0,
        "t1",
        "tool",
        JSON.stringify({ type: "tool", data: { content: "Image read successfully.", name: "read_file", tool_call_id: "t1" } }),
      );
      const image = [
        { type: "text", text: "This is the image of the file that was read. Please Continue." },
        { type: "image_url", image_url: { url: "data:image/png;base64,AA==" } },
      ];
      for (const position of [1, 2, 3]) {
        insertMessage.run("reads", position, `i${position}`, "human", stored("human", image, {}));
      }
    })();
  } finally {
    db.close();
  }
};

const run = async (): Promise<void> => {
  await runCase(
    "migration imports legacy backend and ui histories into sqlite and backs up json files",
    async () => {
      await withTempDir(async (dir) => {
        fs.writeFileSync(
          path.join(dir, "gyshell-chat-history.json"),
          JSON.stringify({
            sessions: [
              {
                id: "session-1",
                title: "Backend Title",
                messages: [
                  {
                    id: "message-1",
                    type: "human",
                    data: { content: "hello" },
                  },
                  {
                    id: "message-2",
                    type: "ai",
                    data: { content: "world" },
                  },
                ],
                lastCheckpointOffset: 7,
                lastProfileMaxTokens: 64000,
                createdAt: 111,
                updatedAt: 222,
              },
            ],
          }),
          "utf8",
        );
        fs.writeFileSync(
          path.join(dir, "gyshell-ui-history.json"),
          JSON.stringify({
            sessions: {
              "session-1": {
                id: "session-1",
                title: "This is a historical...",
                updatedAt: 333,
                messages: [
                  {
                    id: "ui-1",
                    backendMessageId: "message-1",
                    role: "user",
                    type: "text",
                    content: "This is a historical first prompt with details",
                    timestamp: 1001,
                  },
                  {
                    id: "ui-2",
                    backendMessageId: "message-2",
                    role: "assistant",
                    type: "text",
                    content: "world",
                    timestamp: 1002,
                  },
                ],
              },
            },
          }),
          "utf8",
        );

        const migration = new HistoryStorageMigration({
          baseDir: dir,
          chunkSize: 1,
        });
        const result = await migration.run();
        assertCondition(
          result.migrated,
          "migration should report migrated=true",
        );
        assertEqual(
          result.migratedChatSessions,
          1,
          "backend session count should match",
        );
        assertEqual(
          result.migratedUiSessions,
          1,
          "ui session count should match",
        );

        const store = new HistorySqliteStore({
          filePath: path.join(dir, "gyshell-history.sqlite"),
        });
        try {
          const chatSummary = store.listChatSessionSummaries()[0];
          const uiSummary = store.listUiSessionSummaries()[0];
          const chatSession = store.loadChatSession("session-1");
          const uiSession = store.loadUiSession("session-1");

          assertCondition(!!chatSummary, "chat summary should exist");
          assertCondition(!!uiSummary, "ui summary should exist");
          assertEqual(
            chatSummary.title,
            "Backend Title",
            "chat summary title should persist",
          );
          assertEqual(
            chatSummary.messagesCount,
            2,
            "chat summary message count should persist",
          );
          assertEqual(
            uiSummary.title,
            "This is a historical first prompt with details",
            "legacy truncated auto-title should expand during migration",
          );
          assertEqual(
            uiSummary.messagesCount,
            2,
            "ui summary message count should persist",
          );
          assertEqual(
            uiSummary.lastMessagePreview,
            "world",
            "ui summary preview should use the last visible message",
          );
          assertEqual(
            chatSession?.messages.length ?? 0,
            2,
            "chat messages should round-trip",
          );
          assertEqual(
            uiSession?.messages.length ?? 0,
            2,
            "ui messages should round-trip",
          );
        } finally {
          store.close();
        }

        const remainingJsonFiles = fs
          .readdirSync(dir)
          .filter((name) => name.endsWith(".json"));
        assertCondition(
          remainingJsonFiles.some((name) =>
            name.startsWith("gyshell-chat-history.backup-"),
          ),
          "legacy backend json should be backed up after migration",
        );
        assertCondition(
          remainingJsonFiles.some((name) =>
            name.startsWith("gyshell-ui-history.backup-"),
          ),
          "legacy ui json should be backed up after migration",
        );
      });
    },
  );

  await runCase(
    "existing sqlite history repair removes duplicate read_file image supplements and is idempotent",
    async () => {
      await withTempDir(async (dir) => {
        const sqlitePath = path.join(dir, "gyshell-history.sqlite");
        const createImageContent = (url: string) => [
          {
            type: "text",
            text: "This is the image of the file that was read. Please Continue.",
          },
          {
            type: "image_url",
            image_url: { url },
          },
        ];
        const imageA = createImageContent("data:image/png;base64,AA==");
        const imageB = createImageContent("data:image/png;base64,BB==");
        const store = new HistorySqliteStore({ filePath: sqlitePath });
        store.saveChatSession({
          id: "duplicate-session",
          title: "Duplicate image session",
          messages: [
            { id: "system", type: "system", data: { content: "system" } },
            {
              id: "tool-a",
              type: "tool",
              data: {
                content: "Image read successfully.",
                name: "read_file",
              },
            },
            {
              id: "tool-b",
              type: "tool",
              data: {
                content: "Image read successfully.",
                name: "read_file",
              },
            },
            { id: "bridge-1", type: "ai", data: { content: "let me see" } },
            { id: "image-1", type: "human", data: { content: imageA } },
            { id: "bridge-2", type: "ai", data: { content: "let me see" } },
            { id: "image-2", type: "human", data: { content: imageA } },
            { id: "bridge-3", type: "ai", data: { content: "let me see" } },
            { id: "image-3", type: "human", data: { content: imageA } },
            { id: "bridge-4", type: "ai", data: { content: "let me see" } },
            { id: "image-4", type: "human", data: { content: imageB } },
            { id: "bridge-5", type: "ai", data: { content: "let me see" } },
            { id: "image-5", type: "human", data: { content: imageB } },
            { id: "bridge-6", type: "ai", data: { content: "let me see" } },
            { id: "image-6", type: "human", data: { content: imageB } },
            { id: "assistant", type: "ai", data: { content: "done" } },
          ],
          lastCheckpointOffset: 0,
          createdAt: 1,
          updatedAt: 1,
        });
        store.saveChatSession({
          id: "legitimate-same-image-wave",
          title: "Legitimate repeated reads",
          messages: [
            { id: "tool-a", type: "tool", data: { content: "Image read successfully.", name: "read_file" } },
            { id: "tool-b", type: "tool", data: { content: "Image read successfully.", name: "read_file" } },
            { id: "bridge-a", type: "ai", data: { content: "let me see" } },
            { id: "image-a", type: "human", data: { content: imageA } },
            { id: "bridge-b", type: "ai", data: { content: "let me see" } },
            { id: "image-b", type: "human", data: { content: imageA } },
          ],
          lastCheckpointOffset: 0,
          createdAt: 1,
          updatedAt: 1,
        });
        store.close();
        // a database from before the repair (a new one is marked repaired: nothing this release writes needs it)
        readDatabase(sqlitePath, (db) => db.prepare(`DELETE FROM history_meta WHERE key = '${REPAIR_KEY}'`).run());

        const migration = new HistoryStorageMigration({ baseDir: dir });
        await migration.run();

        const repairedStore = new HistorySqliteStore({ filePath: sqlitePath });
        try {
          const repaired = repairedStore.loadChatSession("duplicate-session");
          assertEqual(
            repaired?.messages.length ?? 0,
            8,
            "repair should keep tools, one image wave, and final assistant message",
          );
          const repairedMessages = repaired?.messages || [];
          assertEqual(
            repairedMessages.map((message) => message.id).join(","),
            "system,tool-a,tool-b,bridge-1,image-1,bridge-4,image-4,assistant",
            "repair should keep one supplement per image (A and B), not the first two copies",
          );
          assertEqual(
            repairedMessages[3]?.data.additional_kwargs?._gyshellMessageId,
            "bridge-1",
            "retained bridge should receive its existing durable row id",
          );
          assertEqual(
            repairedMessages[4]?.data.additional_kwargs?._gyshellMessageId,
            "image-1",
            "retained image should receive its existing durable row id",
          );
        } finally {
          repairedStore.close();
        }

        await migration.run();
        const secondStore = new HistorySqliteStore({ filePath: sqlitePath });
        try {
            assertEqual(
            secondStore.loadChatSession("duplicate-session")?.messages.length ??
              0,
            8,
            "a second migration run must not alter repaired history",
          );
          assertEqual(
            secondStore.loadChatSession("legitimate-same-image-wave")?.messages.length ??
              0,
            6,
            "a non-block repeated wave must not be deduplicated",
          );
        } finally {
          secondStore.close();
        }
        const negativeControlStore = new HistorySqliteStore({ filePath: sqlitePath });
        try {
          assertEqual(
            negativeControlStore.loadChatSession("legitimate-same-image-wave")?.messages.length ?? 0,
            6,
            "two distinct read_file calls with the same image must not be deduplicated",
          );
        } finally {
          negativeControlStore.close();
        }
      });
    },
  );

  await runCase(
    "the read_file image repair judges rows by their stored type, also when message_type says unknown",
    async () => {
      // releases before 2.0.0 that kept history in SQLite wrote "unknown" in message_type for every row they saved;
      // the rows themselves are stored messages ({type, data}) as every release writes them
      for (const column of ["unknown", "typed"] as const) {
        await withTempDir(async (dir) => {
          const sqlitePath = path.join(dir, "gyshell-history.sqlite");
          const image = (url: string) => [
            { type: "text", text: "This is the image of the file that was read. Please Continue." },
            { type: "image_url", image_url: { url } },
          ];
          const message = (id: string, type: string, data: Record<string, unknown>) => ({
            id,
            type,
            data: { type, data: { additional_kwargs: {}, response_metadata: {}, ...data } },
          });
          const tool = (id: string) => message(id, "tool", { content: "Image read successfully.", name: "read_file", tool_call_id: id });
          const wave = (n: number, url: string) => [
            message(`bridge-${n}`, "ai", { content: "let me see" }),
            message(`image-${n}`, "human", { content: image(url) }),
          ];
          const store = new HistorySqliteStore({ filePath: sqlitePath });
          store.saveChatSession({
            id: "duplicate-session",
            title: "Duplicate image session",
            messages: [
              message("system", "system", { content: "system" }),
              tool("tool-a"),
              tool("tool-b"),
              ...wave(1, "data:image/png;base64,AA=="),
              ...wave(2, "data:image/png;base64,AA=="),
              ...wave(3, "data:image/png;base64,AA=="),
              ...wave(4, "data:image/png;base64,BB=="),
              ...wave(5, "data:image/png;base64,BB=="),
              ...wave(6, "data:image/png;base64,BB=="),
              message("assistant", "ai", { content: "done" }),
            ],
            lastCheckpointOffset: 0,
            createdAt: 1,
            updatedAt: 1,
          });
          store.saveChatSession({
            id: "legitimate-same-image-wave",
            title: "Legitimate repeated reads",
            messages: [tool("tool-a"), tool("tool-b"), ...wave(1, "data:image/png;base64,AA=="), ...wave(2, "data:image/png;base64,AA==")],
            lastCheckpointOffset: 0,
            createdAt: 1,
            updatedAt: 1,
          });
          store.close();
          const db = openBetterSqlite3Database(sqlitePath);
          try {
            // 2.0.0 ran version 1 of the repair on this database and marked it done
            db.prepare(
              "INSERT INTO history_meta (key, value) VALUES ('read_file_image_supplement_repair_version', '1') ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            ).run();
            if (column === "unknown") db.prepare("UPDATE chat_session_messages SET message_type = 'unknown'").run();
            const types = db.prepare("SELECT DISTINCT message_type FROM chat_session_messages ORDER BY 1").pluck().all();
            assertEqual(JSON.stringify(types), column === "unknown" ? '["unknown"]' : '["ai","human","system","tool"]', `${column}: fixture columns`);
          } finally {
            db.close();
          }

          await new HistoryStorageMigration({ baseDir: dir }).run();

          const repairedStore = new HistorySqliteStore({ filePath: sqlitePath });
          try {
            const repaired = repairedStore.loadChatSession("duplicate-session")?.messages || [];
            assertEqual(
              JSON.stringify(repaired.map((entry) => entry.id)),
              JSON.stringify(["system", "tool-a", "tool-b", "bridge-1", "image-1", "bridge-4", "image-4", "assistant"]),
              `${column}: one wave per image is kept`,
            );
            assertEqual(
              (repaired[4]?.data as any)?.data?.additional_kwargs?._gyshellMessageId,
              "image-1",
              `${column}: the kept image row is stamped with its id`,
            );
            // a loaded row's type is its stored type, whatever the column says
            assertEqual(
              JSON.stringify(repaired.map((entry) => entry.type)),
              JSON.stringify(["system", "tool", "tool", "ai", "human", "ai", "human", "ai"]),
              `${column}: loaded types`,
            );
            assertEqual(
              repairedStore.loadChatSession("legitimate-same-image-wave")?.messages.length ?? 0,
              6,
              `${column}: two distinct reads of the same image are kept`,
            );
          } finally {
            repairedStore.close();
          }
        });
      }
    },
  );

  await runCase(
    "the read_file image repair runs once on a database version 1 marked done, leaves version 1's rows alone, and stops at its own mark",
    async () => {
      await withTempDir(async (dir) => {
        const sqlitePath = path.join(dir, "gyshell-history.sqlite");
        const image = (url: string) => [
          { type: "text", text: "This is the image of the file that was read. Please Continue." },
          { type: "image_url", image_url: { url } },
        ];
        // stored messages as every release writes them; `stamped` is what version 1 left on the rows it kept
        const message = (id: string, type: string, data: Record<string, unknown>, stamped = false) => ({
          id,
          type,
          data: {
            type,
            data: { response_metadata: {}, ...data, additional_kwargs: stamped ? { _gyshellMessageId: id } : {} },
          },
        });
        const tool = (id: string) => message(id, "tool", { content: "Image read successfully.", name: "read_file", tool_call_id: id });
        const bridge = (id: string, stamped = false) => message(id, "ai", { content: "let me see" }, stamped);
        const imageRow = (id: string, url: string, stamped = false) => message(id, "human", { content: image(url) }, stamped);
        const A = "data:image/png;base64,AA==";
        const B = "data:image/png;base64,BB==";
        const sessions: Record<string, ReturnType<typeof message>[]> = {
          // repaired by version 1 (typed rows): one stamped wave per image, left as it is
          "v1-repaired": [tool("t1"), tool("t2"), bridge("b1", true), imageRow("i1", A, true), bridge("b4", true), imageRow("i4", B, true), message("end", "ai", { content: "done" })],
          // kept by version 1 (stamped): repeats the count rule alone would remove (one read, three copies); their ids
          // keep them
          "v1-kept-pairs": [tool("t1"), bridge("b1", true), imageRow("i1", A, true), bridge("b2", true), imageRow("i2", A, true), bridge("b3", true), imageRow("i3", A, true)],
          "v1-kept-images": [tool("t1"), imageRow("i1", A, true), imageRow("i2", A, true), imageRow("i3", A, true)],
          // saved with "unknown" columns, never seen by version 1: images without bridges, three copies each
          "images-only": [tool("t1"), tool("t2"), imageRow("i1", A), imageRow("i2", A), imageRow("i3", A), imageRow("i4", B), imageRow("i5", B), imageRow("i6", B)],
          // the bridge text without a following supplement, in the middle and as the last row: ordinary answers
          "lone-bridges": [tool("t1"), bridge("b1"), imageRow("i1", A), bridge("lone-mid"), message("u2", "human", { content: "next" }), bridge("lone-last")],
          // the kept copy's row has a blank id (set below): the copies are removed, the kept one stays without an id
          "blank-id": [tool("t1"), imageRow("k1", A), imageRow("k2", A), imageRow("k3", A)],
        };
        const store = new HistorySqliteStore({ filePath: sqlitePath });
        for (const [id, messages] of Object.entries(sessions)) {
          store.saveChatSession({ id, title: id, messages, lastCheckpointOffset: 0, createdAt: 1, updatedAt: 1 });
        }
        store.close();
        const setMark = (value: string) => {
          const db = openBetterSqlite3Database(sqlitePath);
          try {
            db.prepare(
              "INSERT INTO history_meta (key, value) VALUES ('read_file_image_supplement_repair_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            ).run(value);
          } finally {
            db.close();
          }
        };
        const db0 = openBetterSqlite3Database(sqlitePath);
        try {
          db0.prepare("UPDATE chat_session_messages SET message_type = 'unknown' WHERE session_id NOT LIKE 'v1-%'").run();
          db0.prepare("UPDATE chat_session_messages SET message_id = '' WHERE session_id = 'blank-id' AND message_id = 'k1'").run();
        } finally {
          db0.close();
        }
        const readState = () => {
          const db = openBetterSqlite3Database(sqlitePath);
          try {
            return {
              marker: db.prepare("SELECT value FROM history_meta WHERE key = 'read_file_image_supplement_repair_version'").pluck().get(),
              revisions: JSON.stringify(db.prepare("SELECT id, revision, updated_at FROM chat_sessions ORDER BY id").all()),
              rows: JSON.stringify(db.prepare("SELECT session_id, position, message_id, message_data_json FROM chat_session_messages ORDER BY session_id, position").all()),
            };
          } finally {
            db.close();
          }
        };
        const ids = (sessionId: string, check: HistorySqliteStore) =>
          JSON.stringify((check.loadChatSession(sessionId)?.messages || []).map((entry) => entry.id));
        const rowsOf = (state: { rows: string }, sessionId: string) =>
          JSON.stringify((JSON.parse(state.rows) as Array<{ session_id: string }>).filter((row) => row.session_id === sessionId));
        const sessionRow = (state: { revisions: string }, sessionId: string) =>
          (JSON.parse(state.revisions) as Array<{ id: string; revision: number; updated_at: number }>).find((row) => row.id === sessionId);
        const revisionOf = (state: { revisions: string }, sessionId: string) => JSON.stringify(sessionRow(state, sessionId));

        setMark("1");
        const before = readState();
        await new HistoryStorageMigration({ baseDir: dir }).run();
        const after = readState();
        assertEqual(after.marker, "2", "the repair records its own version");
        const check = new HistorySqliteStore({ filePath: sqlitePath });
        try {
          assertEqual(ids("images-only", check), JSON.stringify(["t1", "t2", "i1", "i4"]), "images without bridges: the first of each image is kept");
          assertEqual(
            ids("lone-bridges", check),
            JSON.stringify(["t1", "b1", "i1", "lone-mid", "u2", "lone-last"]),
            "a bridge text without a supplement is kept as an ordinary answer",
          );
          const loneMessages = check.loadChatSession("lone-bridges")?.messages || [];
          const loneLast = loneMessages[loneMessages.length - 1]?.data as any;
          assertEqual(loneLast?.data?.additional_kwargs?._gyshellMessageId, undefined, "the lone bridge is not treated as a supplement");
        } finally {
          check.close();
        }
        for (const sessionId of ["v1-repaired", "v1-kept-pairs", "v1-kept-images"]) {
          assertEqual(rowsOf(after, sessionId), rowsOf(before, sessionId), `${sessionId}: rows version 1 kept are not rewritten`);
          assertEqual(revisionOf(after, sessionId), revisionOf(before, sessionId), `${sessionId}: keeps its revision and date`);
        }
        // a new epoch for every rewritten session; the date moves only where duplicates were removed
        for (const sessionId of ["images-only", "lone-bridges"]) {
          assertCondition(
            sessionRow(after, sessionId)!.revision > sessionRow(before, sessionId)!.revision,
            `${sessionId}: the rewritten session gets a new revision`,
          );
        }
        assertCondition(sessionRow(after, "images-only")!.updated_at > 1, "images-only: duplicates removed, the date moves");
        assertEqual(sessionRow(after, "lone-bridges")!.updated_at, 1, "lone-bridges: ids only, the chat keeps its date");
        const blankRows = JSON.parse(rowsOf(after, "blank-id")) as Array<{ message_id: string; message_data_json: string }>;
        assertEqual(blankRows.map((row) => row.message_id).join(","), "t1,", "blank-id: the copies are removed");
        assertEqual(
          JSON.parse(blankRows[1].message_data_json)?.data?.additional_kwargs?._gyshellMessageId,
          undefined,
          "blank-id: the kept copy is not given a blank id",
        );

        // a repair stopped between two sessions leaves the mark at 1: the next run finds every rewritten session done
        setMark("1");
        await new HistoryStorageMigration({ baseDir: dir }).run();
        const again = readState();
        assertEqual(again.rows, after.rows, "a repaired session plans to no change: no row is rewritten again");
        assertEqual(again.revisions, after.revisions, "no session gets a new revision or date");
        assertEqual(again.marker, "2", "the mark is written again");

        // negative control: once version 2 has run, a database is not repaired again, duplicates or not
        const db = openBetterSqlite3Database(sqlitePath);
        try {
          const insert = db.prepare(
            "INSERT INTO chat_session_messages (session_id, position, message_id, message_type, message_data_json) VALUES (?, ?, ?, 'unknown', ?)",
          );
          [imageRow("j1", B), imageRow("j2", B), imageRow("j3", B)].forEach((row, index) =>
            insert.run("images-only", 4 + index, row.id, JSON.stringify(row.data)),
          );
        } finally {
          db.close();
        }
        const added = readState();
        await new HistoryStorageMigration({ baseDir: dir }).run();
        assertEqual(readState().rows, added.rows, "with the version 2 mark the repair does not run");

        // a later release's mark counts as done and is kept (the mark is only ever raised)
        setMark("3");
        await new HistoryStorageMigration({ baseDir: dir }).run();
        const later = readState();
        assertEqual(later.rows, added.rows, "with a higher mark the repair does not run");
        assertEqual(later.marker, "3", "a higher mark is kept");
      });
    },
  );

  await runCase(
    "a process that starts the read_file repair while another holds the open lock waits, then finds the repair done",
    async () => {
      await withTempDir(async (dir) => {
        const sqlitePath = path.join(dir, "gyshell-history.sqlite");
        seedReadFileRepairCandidate(sqlitePath);
        const before = readDatabase(sqlitePath, (db) => JSON.stringify(db.prepare(MESSAGE_ROWS_SQL).all()));
        const readyFile = path.join(dir, "locked");
        const releasedFile = path.join(dir, "released");
        const store = new HistorySqliteStore({ filePath: sqlitePath });
        let other: OtherProcess | undefined;
        try {
          // the other process takes the open lock, keeps it, notes the time, records the repair as done, then lets go
          other = await startOtherProcess(
            dir,
            [
              'import fs from "node:fs";',
              `import { withHistoryOpenLock } from ${JSON.stringify(path.join(here, "historyOpenLock.ts"))};`,
              `import { openBetterSqlite3Database } from ${JSON.stringify(path.join(here, "betterSqlite3Runtime.ts"))};`,
              "const [file, readyFile, releasedFile, holdMs] = process.argv.slice(2);",
              "withHistoryOpenLock(file, () => {",
              '  fs.writeFileSync(readyFile, "1");',
              "  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(holdMs));",
              "  fs.writeFileSync(releasedFile, String(Date.now()));",
              "  const db = openBetterSqlite3Database(file);",
              `  db.prepare("INSERT INTO history_meta (key, value) VALUES ('read_file_image_supplement_repair_version', '2') ON CONFLICT(key) DO UPDATE SET value = excluded.value").run();`,
              "  db.close();",
              "});",
            ].join("\n"),
            [sqlitePath, readyFile, releasedFile, String(OTHER_PROCESS_HOLD_MS)],
            readyFile,
          );
          const started = Date.now();
          const result = store.repairReadFileImageSupplementDuplicates();
          const finished = Date.now();
          assertEqual(await other.exited, 0, "the lock holder finished");
          const released = Number(fs.readFileSync(releasedFile, "utf8"));
          assertCondition(started < released, `the repair started while the lock was held (started=${started} released=${released})`);
          assertCondition(finished >= released, `the repair waited for the open lock (finished=${finished} released=${released})`);
          assertEqual(result.sessionsScanned, 0, "inside the lock the repair reads the mark again and finds it done");
        } finally {
          await other?.stop();
          store.close();
        }
        readDatabase(sqlitePath, (db) => {
          assertEqual(db.prepare(REPAIR_MARK_SQL).pluck().get(), "2", "the other process's mark");
          assertEqual(JSON.stringify(db.prepare(MESSAGE_ROWS_SQL).all()), before, "no row is changed");
        });
      });
    },
  );

  // a writer that does not take the open lock (another running instance saving the chat): in a write transaction it
  // keeps open it changes the session with copies, notes the time, then commits. A repair that rewrote the session from
  // rows read before that commit would fail on its write or undo the other process's save
  const answer = { type: "ai", data: { content: "after", additional_kwargs: {}, response_metadata: {} } };
  const otherWrites = [
    {
      // a fourth copy and an answer after it: planned again, the repair removes the new copy too and keeps the answer
      change: "adds a copy and an answer",
      statements: [
        `db.prepare("INSERT INTO chat_session_messages (session_id, position, message_id, message_type, message_data_json, is_compaction_marker) SELECT session_id, 4, 'i4', message_type, message_data_json, is_compaction_marker FROM chat_session_messages WHERE session_id = 'dupes' AND message_id = 'i3'").run();`,
        `db.prepare("INSERT INTO chat_session_messages (session_id, position, message_id, message_type, message_data_json) VALUES ('dupes', 5, 'after', 'ai', ?)").run(${JSON.stringify(JSON.stringify(answer))});`,
      ],
      ids: "t1,i1,after",
      repaired: { sessionsRepaired: 1, removedMessages: 3, assignedMessageIds: 1 },
    },
    {
      // every copy removed: nothing is left to repair, so the session is not rewritten and keeps its revision
      change: "removes the copies",
      statements: [
        `db.prepare("DELETE FROM chat_session_messages WHERE session_id = 'dupes' AND message_id IN ('i1', 'i2', 'i3')").run();`,
      ],
      ids: "t1",
      repaired: { sessionsRepaired: 0, removedMessages: 0, assignedMessageIds: 0 },
    },
  ];
  for (const write of otherWrites) {
    await runCase(
      `the read_file repair plans before its write transaction, waits for a write another process has open, then repairs the rows that write left (it ${write.change})`,
      async () => {
        await withTempDir(async (dir) => {
          const sqlitePath = path.join(dir, "gyshell-history.sqlite");
          seedReadFileRepairCandidate(sqlitePath);
          const stampedRows = (db: DatabaseHandle) =>
            JSON.stringify(db.prepare("SELECT * FROM chat_session_messages WHERE session_id = 'stamped' ORDER BY position").all());
          const dupesRevision = (db: DatabaseHandle) =>
            JSON.stringify(db.prepare("SELECT revision, updated_at FROM chat_sessions WHERE id = 'dupes'").get());
          const stampedBefore = readDatabase(sqlitePath, stampedRows);
          const dupesBefore = readDatabase(sqlitePath, dupesRevision);
          const readyFile = path.join(dir, "writing");
          const releasedFile = path.join(dir, "released");
          const store = new HistorySqliteStore({ filePath: sqlitePath });
          let other: OtherProcess | undefined;
          try {
            other = await startOtherProcess(
              dir,
              [
                'import fs from "node:fs";',
                `import { openBetterSqlite3Database } from ${JSON.stringify(path.join(here, "betterSqlite3Runtime.ts"))};`,
                "const [file, readyFile, releasedFile, holdMs] = process.argv.slice(2);",
                "const db = openBetterSqlite3Database(file);",
                'db.exec("BEGIN IMMEDIATE");',
                ...write.statements,
                'fs.writeFileSync(readyFile, "1");',
                "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(holdMs));",
                "fs.writeFileSync(releasedFile, String(Date.now()));",
                'db.exec("COMMIT");',
                "db.close();",
              ].join("\n"),
              [sqlitePath, readyFile, releasedFile, String(OTHER_PROCESS_HOLD_MS)],
              readyFile,
            );
            // the scan and the plans read every candidate's rows: they must not hold the write lock others' saves wait
            // for. Inside a write transaction only the session that changes is read again (whole or row by row)
            const db = (store as unknown as { db: DatabaseHandle }).db;
            const prepare = db.prepare.bind(db);
            const reads = new Set<string>();
            db.prepare = ((sql: string) => {
              const statement = prepare(sql);
              const flat = sql.replace(/\s+/g, " ");
              const label = flat.includes("SELECT DISTINCT session_id")
                ? "scan"
                : flat.includes("FROM chat_session_messages WHERE session_id = ? ORDER BY position ASC")
                  ? "rows"
                  : undefined;
              if (!label) return statement;
              const note = (params: unknown[]) =>
                reads.add(`${label === "scan" ? "scan" : String(params[0])}:${db.inTransaction ? "inside" : "before"}`);
              const all = statement.all.bind(statement);
              statement.all = ((...params: unknown[]) => {
                note(params);
                return all(...params);
              }) as typeof statement.all;
              const iterate = statement.iterate.bind(statement);
              statement.iterate = ((...params: unknown[]) => {
                note(params);
                return iterate(...params);
              }) as typeof statement.iterate;
              return statement;
            }) as typeof db.prepare;
            // the sessions a write transaction of the repair runs for (its first argument)
            const transaction = db.transaction.bind(db);
            const transactionsFor: string[] = [];
            db.transaction = ((fn: (...args: any[]) => unknown) =>
              transaction((...args: any[]) => {
                if (typeof args[0] === "string") transactionsFor.push(args[0]);
                return fn(...args);
              })) as typeof db.transaction;
            const started = Date.now();
            const result = store.repairReadFileImageSupplementDuplicates();
            const finished = Date.now();
            assertEqual(
              transactionsFor.join(","),
              "dupes",
              "only the session whose plan changes something gets a write transaction (waiting for the other write)",
            );
            assertEqual(await other.exited, 0, "the writer finished");
            const released = Number(fs.readFileSync(releasedFile, "utf8"));
            assertCondition(started < released, `the repair started while the write was open (started=${started} released=${released})`);
            assertCondition(finished >= released, `the repair waited for the other write (finished=${finished} released=${released})`);
            assertEqual(
              [...reads].sort().join(","),
              "dupes:before,dupes:inside,scan:before,stamped:before",
              "the scan and the plans run before the write transaction; only the session that changes is read again in it",
            );
            assertEqual(result.sessionsScanned, 2, "both sessions are candidates");
            assertEqual(
              JSON.stringify({
                sessionsRepaired: result.sessionsRepaired,
                removedMessages: result.removedMessages,
                assignedMessageIds: result.assignedMessageIds,
              }),
              JSON.stringify(write.repaired),
              "what the repair reports matches the rows the other write left",
            );
          } finally {
            await other?.stop();
            store.close();
          }
          readDatabase(sqlitePath, (db) => {
            assertEqual(db.prepare(REPAIR_MARK_SQL).pluck().get(), "2", "the repair's mark");
            assertEqual(
              (db.prepare("SELECT message_id FROM chat_session_messages WHERE session_id = 'dupes' ORDER BY position").pluck().all() as string[]).join(","),
              write.ids,
              "one copy at most is kept, and the other process's save is kept",
            );
            assertEqual(
              dupesRevision(db) !== dupesBefore,
              write.repaired.sessionsRepaired > 0,
              "the session gets a new revision only if the repair rewrote it",
            );
            assertEqual(stampedRows(db), stampedBefore, "the session that needed nothing is not rewritten");
          });
        });
      },
    );
  }

  await runCase(
    "the read_file repair writes a session's rows as they are when its write transaction starts, not as it planned them, and reads them again only after another connection committed",
    async () => {
      // another connection changes the session with copies right after the repair read it, before its write
      // transaction, in each column the rewrite writes back, by a row added or the last one deleted; and a run where
      // nothing changes. The change commits before the read returns its rows, so it is found only if the repair notes
      // the database's version before it reads the rows (a version noted after the read would already include the
      // change, and the stale plan would be written)
      const keptId = "SELECT json_extract(message_data_json, '$.data.additional_kwargs._gyshellMessageId') FROM chat_session_messages WHERE session_id = 'dupes' AND position = 1";
      const changes = [
        {
          column: "message_data_json",
          // one read, two images: no longer repeats, so every copy is kept with its id
          sql: "UPDATE chat_session_messages SET message_data_json = replace(message_data_json, 'AA==', 'BB==') WHERE session_id = 'dupes' AND message_id = 'i2'",
          ids: "t1,i1,i2,i3",
          repaired: { removedMessages: 0, assignedMessageIds: 3 },
          check: { sql: keptId, value: "i1" },
        },
        {
          column: "message_id",
          sql: "UPDATE chat_session_messages SET message_id = 'i0' WHERE session_id = 'dupes' AND message_id = 'i1'",
          ids: "t1,i0",
          repaired: { removedMessages: 2, assignedMessageIds: 1 },
          check: { sql: keptId, value: "i0" },
        },
        {
          column: "message_type",
          sql: "UPDATE chat_session_messages SET message_type = 'unknown' WHERE session_id = 'dupes' AND message_id = 't1'",
          ids: "t1,i1",
          repaired: { removedMessages: 2, assignedMessageIds: 1 },
          check: { sql: "SELECT message_type FROM chat_session_messages WHERE session_id = 'dupes' AND message_id = 't1'", value: "unknown" },
        },
        {
          column: "is_compaction_marker",
          sql: "UPDATE chat_session_messages SET is_compaction_marker = 1 WHERE session_id = 'dupes' AND message_id = 't1'",
          ids: "t1,i1",
          repaired: { removedMessages: 2, assignedMessageIds: 1 },
          check: { sql: "SELECT is_compaction_marker FROM chat_session_messages WHERE session_id = 'dupes' AND message_id = 't1'", value: 1 },
        },
        {
          // a message another process adds after the last one is kept (planned without it, it would be lost)
          column: "a row added after the last",
          sql: `INSERT INTO chat_session_messages (session_id, position, message_id, message_type, message_data_json, is_compaction_marker) VALUES ('dupes', 4, 'a1', 'ai', '{"type":"ai","data":{"content":"added later","additional_kwargs":{},"response_metadata":{}}}', 0)`,
          ids: "t1,i1,a1",
          repaired: { removedMessages: 2, assignedMessageIds: 1 },
          check: { sql: "SELECT json_extract(message_data_json, '$.data.content') FROM chat_session_messages WHERE session_id = 'dupes' AND message_id = 'a1'", value: "added later" },
        },
        {
          // the last row deleted: the two images left of one read are both kept (copies of one image are removed from
          // three on), each with its id
          column: "the last row deleted",
          sql: "DELETE FROM chat_session_messages WHERE session_id = 'dupes' AND message_id = 'i3'",
          ids: "t1,i1,i2",
          repaired: { removedMessages: 0, assignedMessageIds: 2 },
          check: { sql: keptId, value: "i1" },
        },
        {
          column: "none (nothing changed)",
          sql: undefined,
          ids: "t1,i1",
          repaired: { removedMessages: 2, assignedMessageIds: 1 },
          check: { sql: keptId, value: "i1" },
        },
      ];
      for (const change of changes) {
        await withTempDir(async (dir) => {
          const sqlitePath = path.join(dir, "gyshell-history.sqlite");
          seedReadFileRepairCandidate(sqlitePath);
          const store = new HistorySqliteStore({ filePath: sqlitePath });
          let changedAfterRead = false;
          let readsInside = 0;
          try {
            const db = (store as unknown as { db: DatabaseHandle }).db;
            const prepare = db.prepare.bind(db);
            db.prepare = ((sql: string) => {
              const statement = prepare(sql);
              if (!sql.replace(/\s+/g, " ").includes("FROM chat_session_messages WHERE session_id = ? ORDER BY position ASC")) {
                return statement;
              }
              const all = statement.all.bind(statement);
              statement.all = ((...params: unknown[]) => {
                if (db.inTransaction) readsInside += 1;
                const rows = all(...params);
                if (change.sql && params[0] === "dupes" && !db.inTransaction && !changedAfterRead) {
                  changedAfterRead = true;
                  readDatabase(sqlitePath, (other) => other.prepare(change.sql).run());
                }
                return rows;
              }) as typeof statement.all;
              const iterate = statement.iterate.bind(statement);
              statement.iterate = ((...params: unknown[]) => {
                if (db.inTransaction) readsInside += 1;
                return iterate(...params);
              }) as typeof statement.iterate;
              return statement;
            }) as typeof db.prepare;
            const result = store.repairReadFileImageSupplementDuplicates();
            assertEqual(changedAfterRead, change.sql !== undefined, `${change.column}: the session was changed after the repair read it`);
            assertEqual(
              readsInside > 0,
              change.sql !== undefined,
              `${change.column}: the rows are read again in the write transaction only after another connection committed (${readsInside} reads)`,
            );
            assertEqual(
              JSON.stringify({ removedMessages: result.removedMessages, assignedMessageIds: result.assignedMessageIds }),
              JSON.stringify(change.repaired),
              `${change.column}: the repair reports what it did to the changed rows`,
            );
          } finally {
            store.close();
          }
          readDatabase(sqlitePath, (db) => {
            assertEqual(
              (db.prepare("SELECT message_id FROM chat_session_messages WHERE session_id = 'dupes' ORDER BY position").pluck().all() as string[]).join(","),
              change.ids,
              `${change.column}: the rows written are the changed ones`,
            );
            assertEqual(db.prepare(change.check.sql).pluck().get(), change.check.value, `${change.column}: the change is kept`);
          });
        });
      }
    },
  );

  await runCase(
    "a read_file repair stopped between two sessions keeps the first rewrite, leaves the mark, and the next run repairs the rest",
    async () => {
      await withTempDir(async (dir) => {
        const sqlitePath = path.join(dir, "gyshell-history.sqlite");
        seedReadFileRepairCandidate(sqlitePath, ["dupes", "dupes2"]);
        const idsOf = (db: DatabaseHandle, sessionId: string) =>
          (db.prepare("SELECT message_id FROM chat_session_messages WHERE session_id = ? ORDER BY position").pluck().all(sessionId) as string[]).join(",");
        const sessionRows = (db: DatabaseHandle) => JSON.stringify(db.prepare("SELECT id, revision, updated_at FROM chat_sessions ORDER BY id").all());
        const store = new HistorySqliteStore({ filePath: sqlitePath });
        // the second session's transaction fails part-way (as if the process stopped there)
        const target = store as unknown as { pruneNativeRecords: (sessionId: string) => void };
        const prune = target.pruneNativeRecords.bind(store);
        let rewrites = 0;
        target.pruneNativeRecords = (sessionId) => {
          rewrites += 1;
          if (rewrites === 2) throw new Error("stopped part-way");
          prune(sessionId);
        };
        let stopped = false;
        try {
          store.repairReadFileImageSupplementDuplicates();
        } catch (error) {
          stopped = (error as Error).message === "stopped part-way";
        } finally {
          store.close();
        }
        assertCondition(stopped, "the repair stopped in its second session");
        const afterStop = readDatabase(sqlitePath, (db) => {
          assertEqual(db.prepare(REPAIR_MARK_SQL).pluck().get(), "1", "the mark stays until every session is done");
          const ids = [idsOf(db, "dupes"), idsOf(db, "dupes2")].sort().join(" | ");
          assertEqual(ids, "t1,i1 | t1,i1,i2,i3", "the first session's rewrite is kept, the second one's is rolled back");
          return {
            repairedFirst: idsOf(db, "dupes") === "t1,i1" ? "dupes" : "dupes2",
            rows: JSON.stringify(db.prepare(MESSAGE_ROWS_SQL).all()),
            sessions: sessionRows(db),
          };
        });
        const { repairedFirst } = afterStop;

        const next = new HistorySqliteStore({ filePath: sqlitePath });
        try {
          const result = next.repairReadFileImageSupplementDuplicates();
          assertEqual(result.sessionsScanned, 3, "the next run scans every candidate again");
          assertEqual(result.sessionsRepaired, 1, "only the session left over is rewritten");
          assertEqual(result.removedMessages, 2, "its two copies are removed");
          assertEqual(result.assignedMessageIds, 1, "its kept copy gets its id");
        } finally {
          next.close();
        }
        readDatabase(sqlitePath, (db) => {
          assertEqual(db.prepare(REPAIR_MARK_SQL).pluck().get(), "2", "the mark is written once every session is done");
          assertEqual(idsOf(db, "dupes"), "t1,i1", "dupes repaired");
          assertEqual(idsOf(db, "dupes2"), "t1,i1", "dupes2 repaired");
          const sessionOf = (rows: string, sessionId: string) =>
            JSON.stringify((JSON.parse(rows) as Array<{ id?: string; session_id?: string }>).filter((row) => (row.session_id ?? row.id) === sessionId));
          assertEqual(
            sessionOf(JSON.stringify(db.prepare(MESSAGE_ROWS_SQL).all()), repairedFirst),
            sessionOf(afterStop.rows, repairedFirst),
            "the session repaired before the stop is not rewritten again",
          );
          assertEqual(
            sessionOf(sessionRows(db), repairedFirst),
            sessionOf(afterStop.sessions, repairedFirst),
            "and keeps its revision and date",
          );
        });
      });
    },
  );

  await runCase(
    "a save another process starts while the read_file repair rewrites one session after another gets the write lock between two rewrites, and the lock is left free for longer than one busy retry before each rewrite that would hold it for a second or more without a break",
    async () => {
      await withTempDir(async (dir) => {
        const sqlitePath = path.join(dir, "gyshell-history.sqlite");
        const copied = ["d1", "d2", "d3", "d4", "d5", "d6", "d7"];
        seedReadFileRepairCandidate(sqlitePath, copied);
        // each rewrite holds the write lock for REWRITE_MS, so the rewrites hold it for far longer than the other
        // process's busy timeout in all. The sessions are the same size, so once the first has been timed the repair
        // expects each next rewrite to take as long; one right after another would then hold the lock for more than a
        // second, so it leaves the lock free before each one after the first
        const REWRITE_MS = 600;
        const OTHER_BUSY_TIMEOUT_MS = 2500;
        const readyFile = path.join(dir, "ready");
        const rewritingFile = path.join(dir, "rewriting");
        const savedFile = path.join(dir, "saved");
        const store = new HistorySqliteStore({ filePath: sqlitePath });
        const target = store as unknown as { pruneNativeRecords: (sessionId: string) => void };
        const prune = target.pruneNativeRecords.bind(store);
        const rewritesAt: number[] = [];
        target.pruneNativeRecords = (sessionId) => {
          rewritesAt.push(Date.now());
          if (rewritesAt.length === 1) fs.writeFileSync(rewritingFile, "1");
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, REWRITE_MS);
          prune(sessionId);
        };
        let other: OtherProcess | undefined;
        try {
          // the other process starts its save once the first rewrite holds the lock, with a busy timeout shorter than
          // the rewrites take in all, and notes whether and when it got the lock
          other = await startOtherProcess(
            dir,
            [
              'import fs from "node:fs";',
              `import { openBetterSqlite3Database } from ${JSON.stringify(path.join(here, "betterSqlite3Runtime.ts"))};`,
              "const [file, readyFile, rewritingFile, savedFile, busyMs] = process.argv.slice(2);",
              "const db = openBetterSqlite3Database(file, { timeout: Number(busyMs) });",
              'fs.writeFileSync(readyFile, "1");',
              "const deadline = Date.now() + 20000;",
              "while (!fs.existsSync(rewritingFile)) {",
              '  if (Date.now() > deadline) throw new Error("the repair did not start");',
              "  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);",
              "}",
              "const askedAt = Date.now();",
              "try {",
              '  db.exec("BEGIN IMMEDIATE");',
              "} catch (error) {",
              "  fs.writeFileSync(savedFile, JSON.stringify({ askedAt, failedAt: Date.now(), code: (error as { code?: string }).code }));",
              "  process.exit(2);",
              "}",
              "const savedAt = Date.now();",
              `db.prepare("INSERT INTO history_meta (key, value) VALUES ('other-save', '1')").run();`,
              'db.exec("COMMIT");',
              "db.close();",
              "fs.writeFileSync(savedFile, JSON.stringify({ askedAt, savedAt }));",
            ].join("\n"),
            [sqlitePath, readyFile, rewritingFile, savedFile, String(OTHER_BUSY_TIMEOUT_MS)],
            readyFile,
          );
          const result = store.repairReadFileImageSupplementDuplicates();
          const exitCode = await other.exited;
          const saved = (fs.existsSync(savedFile) ? JSON.parse(fs.readFileSync(savedFile, "utf8")) : {}) as { savedAt?: number };
          const timeline = `saved=${JSON.stringify(saved)} rewrites=${JSON.stringify(rewritesAt)}`;
          assertEqual(exitCode, 0, `the other process's save got the write lock (${timeline})`);
          assertCondition(
            rewritesAt.some((at) => at > saved.savedAt!),
            `the save got in between two rewrites, not after the repair (${timeline})`,
          );
          // each time is noted while its rewrite holds the lock, REWRITE_MS before that rewrite lets it go: a rewrite
          // after a break of the free gap (150 ms; 10 ms less for the clock) is noted at least REWRITE_MS + 140 ms
          // after the one before it, and one with no break only a few milliseconds more than REWRITE_MS after it
          const gaps = rewritesAt.slice(1).map((at, index) => at - rewritesAt[index]);
          assertCondition(
            gaps.every((gap) => gap >= REWRITE_MS + 140),
            `the lock is left free for longer than one busy retry before each rewrite after the first (gaps ${JSON.stringify(gaps)})`,
          );
          assertEqual(result.sessionsRepaired, copied.length, "every session with copies is repaired");
          assertEqual(result.removedMessages, copied.length * 2, "two copies removed from each");
        } finally {
          await other?.stop();
          store.close();
        }
        readDatabase(sqlitePath, (db) => {
          assertEqual(db.prepare(REPAIR_MARK_SQL).pluck().get(), "2", "the repair's mark");
          assertEqual(db.prepare("SELECT value FROM history_meta WHERE key = 'other-save'").pluck().get(), "1", "the other save is kept");
          for (const sessionId of copied) {
            assertEqual(
              (db.prepare("SELECT message_id FROM chat_session_messages WHERE session_id = ? ORDER BY position").pluck().all(sessionId) as string[]).join(","),
              "t1,i1",
              `${sessionId}: one copy kept`,
            );
          }
        });
      });
    },
  );

  await runCase(
    "the read_file repair rewrites one session right after another, with no break for the write lock, while the rewrites hold it for less than a second in all",
    async () => {
      await withTempDir(async (dir) => {
        const sqlitePath = path.join(dir, "gyshell-history.sqlite");
        const copied = ["d1", "d2", "d3", "d4", "d5", "d6", "d7"];
        seedReadFileRepairCandidate(sqlitePath, copied);
        // seven rewrites of REWRITE_MS each hold the lock for far less than a second in all
        const REWRITE_MS = 20;
        const store = new HistorySqliteStore({ filePath: sqlitePath });
        const target = store as unknown as { pruneNativeRecords: (sessionId: string) => void };
        const prune = target.pruneNativeRecords.bind(store);
        let rewrites = 0;
        let simulating = false;
        const rewritesAt: number[] = [];
        target.pruneNativeRecords = (sessionId) => {
          rewrites += 1;
          rewritesAt.push(performance.now());
          simulating = true;
          try {
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, REWRITE_MS);
          } finally {
            simulating = false;
          }
          prune(sessionId);
        };
        // the repair leaves the lock free with Atomics.wait: each call other than a rewrite's own time is a break
        const breaks: Array<number | undefined> = [];
        const wait = Atomics.wait;
        const waitInt32 = wait as (
          this: typeof Atomics,
          typedArray: Int32Array,
          index: number,
          value: number,
          timeout?: number,
        ) => ReturnType<typeof Atomics.wait>;
        Atomics.wait = ((typedArray: Int32Array, index: number, value: number, timeout?: number) => {
          if (!simulating) breaks.push(timeout);
          return waitInt32.call(Atomics, typedArray, index, value, timeout);
        }) as typeof Atomics.wait;
        try {
          const result = store.repairReadFileImageSupplementDuplicates();
          assertEqual(result.sessionsRepaired, copied.length, "every session with copies is repaired");
        } finally {
          Atomics.wait = wait;
          store.close();
        }
        assertEqual(rewrites, copied.length, "each session is rewritten once");
        assertEqual(JSON.stringify(breaks), "[]", "no break for the lock between the rewrites");
        // nor a pause of any other kind: each rewrite follows the one before it by its time and a few milliseconds,
        // where a break would add up to the free gap (150 ms)
        const gaps = rewritesAt.slice(1).map((at, index) => Math.round(at - rewritesAt[index]));
        assertCondition(
          gaps.every((gap) => gap < REWRITE_MS + 120),
          `each rewrite right after the one before it (gaps ${JSON.stringify(gaps)})`,
        );
      });
    },
  );

  await runCase(
    "the read_file repair expects each rewrite to take as long for its size as the slowest one so far, and counts a new run once the lock was free for longer than one busy retry, after a break or a pause: a break, of at most the free gap, before each rewrite that would make the run last a second",
    async () => {
      // the sessions are the same size; the 2nd rewrite takes SLOW_MS, each other one OTHER_MS. Expected at the
      // slowest rate so far, the 2nd and 3rd keep the run under a second (170 + 170 = 340 and
      // 170 + 340 + 340 = 850 ms), the 4th would not (170 + 340 + 170 + 340 = 1020 ms): a break before it. The run
      // starts again there, the 5th to 7th keep it under a second (at most 3 * 170 + 340 = 850 ms), and the 8th would
      // not (4 * 170 + 340 = 1020 ms): a second break, before it. Expected at the slowest rate of the current run
      // only, the 8th would get none (4 * 170 + 170 = 850 ms). Expected at the first rate, or the last one (170 ms
      // for the 4th), the only break would come before the 5th (170 + 340 + 170 + 170 + 170 = 1020 ms). Expected at
      // the slowest rate but with no new run after a break, there would also be a break before each of the 5th to 8th.
      // Paused instead: reading the 4th session's rows takes PAUSE_MS longer (outside a write transaction), so the lock
      // is free for longer than the gap before the 4th rewrite with no break, and a new run starts there all the same:
      // the 8th is the only rewrite with a break (the 7th makes the run 850 ms, the 8th would make it 1020 ms). With
      // the rate forgotten when that run starts, the 8th would get none (4 * 170 + 170 = 850 ms); with no new run
      // there, the 5th would get a break (170 + 340 + 170 + PAUSE_MS + 170 + 340 ms are more than a second)
      const SLOW_MS = 340;
      const OTHER_MS = 170;
      const PAUSE_MS = 200;
      for (const variant of [
        { name: "a break", paused: false, breaks: "[4,8]" },
        { name: "a pause", paused: true, breaks: "[8]" },
      ]) {
        await withTempDir(async (dir) => {
          const sqlitePath = path.join(dir, "gyshell-history.sqlite");
          const copied = ["d1", "d2", "d3", "d4", "d5", "d6", "d7", "d8"];
          seedReadFileRepairCandidate(sqlitePath, copied);
          const store = new HistorySqliteStore({ filePath: sqlitePath });
          const target = store as unknown as { pruneNativeRecords: (sessionId: string) => void };
          const prune = target.pruneNativeRecords.bind(store);
          let rewrites = 0;
          let simulating = false;
          let paused = false;
          const rewritesAt: number[] = [];
          if (variant.paused) {
            // the plan's read of the 4th session's rows (outside a write transaction) takes PAUSE_MS longer
            const db = (store as unknown as { db: DatabaseHandle }).db;
            const prepare = db.prepare.bind(db);
            db.prepare = ((sql: string) => {
              const statement = prepare(sql);
              if (!sql.replace(/\s+/g, " ").includes("FROM chat_session_messages WHERE session_id = ? ORDER BY position ASC")) {
                return statement;
              }
              const all = statement.all.bind(statement);
              statement.all = ((...params: unknown[]) => {
                const rows = all(...params);
                if (!paused && rewrites === 3 && !db.inTransaction && String(params[0]).startsWith("d")) {
                  paused = true;
                  simulating = true;
                  try {
                    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, PAUSE_MS);
                  } finally {
                    simulating = false;
                  }
                }
                return rows;
              }) as typeof statement.all;
              return statement;
            }) as typeof db.prepare;
          }
          target.pruneNativeRecords = (sessionId) => {
            rewrites += 1;
            rewritesAt.push(performance.now());
            simulating = true;
            try {
              Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, rewrites === 2 ? SLOW_MS : OTHER_MS);
            } finally {
              simulating = false;
            }
            prune(sessionId);
          };
          // each break: the rewrite it comes before, and how long it asks to wait
          const breaks: Array<{ before: number; timeout: number | undefined }> = [];
          const wait = Atomics.wait;
          const waitInt32 = wait as (
            this: typeof Atomics,
            typedArray: Int32Array,
            index: number,
            value: number,
            timeout?: number,
          ) => ReturnType<typeof Atomics.wait>;
          Atomics.wait = ((typedArray: Int32Array, index: number, value: number, timeout?: number) => {
            if (!simulating) breaks.push({ before: rewrites + 1, timeout });
            return waitInt32.call(Atomics, typedArray, index, value, timeout);
          }) as typeof Atomics.wait;
          try {
            const result = store.repairReadFileImageSupplementDuplicates();
            assertEqual(result.sessionsRepaired, copied.length, `${variant.name}: every session with copies is repaired`);
          } finally {
            Atomics.wait = wait;
            store.close();
          }
          assertEqual(rewrites, copied.length, `${variant.name}: each session is rewritten once`);
          assertEqual(paused, variant.paused, `${variant.name}: the 4th session's rows are read slowly only when paused`);
          if (variant.paused) {
            const gap = Math.round(rewritesAt[3] - rewritesAt[2]);
            assertCondition(
              gap >= OTHER_MS + PAUSE_MS,
              `${variant.name}: precondition: the 4th rewrite starts at least OTHER_MS + PAUSE_MS after the 3rd, the pause between them (${gap} ms)`,
            );
          }
          assertEqual(
            JSON.stringify(breaks.map((entry) => entry.before)),
            variant.breaks,
            `${variant.name}: the rewrites with a break before them (${JSON.stringify(breaks)})`,
          );
          assertCondition(
            breaks.every(({ timeout }) => typeof timeout === "number" && timeout > 0 && timeout <= 150),
            `${variant.name}: each break asks to wait no longer than the free gap (${JSON.stringify(breaks)})`,
          );
          // nor waits much longer: the rewrite after a break follows the one before (an OTHER_MS one) by its time, the
          // break and some milliseconds
          for (const { before } of breaks) {
            const gap = Math.round(rewritesAt[before - 1] - rewritesAt[before - 2]);
            assertCondition(
              gap < OTHER_MS + 150 + 120,
              `${variant.name}: the break before rewrite ${before} is not much longer than the free gap (${gap} ms after the one before)`,
            );
          }
        });
      }
    },
  );

  await runCase(
    "the read_file repair expects a rewrite to take as long as its size at the slowest rate so far: a session ten times the size of the one before it gets a break before its rewrite, although the first rewrite was short",
    async () => {
      await withTempDir(async (dir) => {
        const sqlitePath = path.join(dir, "gyshell-history.sqlite");
        seedReadFileRepairCandidate(sqlitePath, ["d1", "d2"], { d2: 20000 });
        // d2's stored text is at least ten times d1's, so at d1's rate it is expected to take at least ten times
        // REWRITE_MS: the run would last a second or more (100 + 1000 ms), and a break comes before it. Expected to
        // take as long as the slowest rewrite whatever its size, it would get none (100 + 100 ms)
        const sizes = readDatabase(sqlitePath, (db) =>
          db
            .prepare(
              "SELECT session_id, SUM(LENGTH(message_data_json)) AS size FROM chat_session_messages WHERE session_id IN ('d1', 'd2') GROUP BY session_id ORDER BY session_id",
            )
            .all() as Array<{ session_id: string; size: number }>,
        );
        assertEqual(sizes.map((entry) => entry.session_id).join(","), "d1,d2", "precondition: both sessions stored");
        assertCondition(
          sizes[1].size >= 10 * sizes[0].size,
          `precondition: d2 holds at least ten times d1's text (${JSON.stringify(sizes)})`,
        );
        const REWRITE_MS = 100;
        const store = new HistorySqliteStore({ filePath: sqlitePath });
        const target = store as unknown as { pruneNativeRecords: (sessionId: string) => void };
        const prune = target.pruneNativeRecords.bind(store);
        const rewritten: string[] = [];
        let simulating = false;
        target.pruneNativeRecords = (sessionId) => {
          rewritten.push(sessionId);
          simulating = true;
          try {
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, REWRITE_MS);
          } finally {
            simulating = false;
          }
          prune(sessionId);
        };
        const breaks: Array<{ before: string; timeout: number | undefined }> = [];
        const wait = Atomics.wait;
        const waitInt32 = wait as (
          this: typeof Atomics,
          typedArray: Int32Array,
          index: number,
          value: number,
          timeout?: number,
        ) => ReturnType<typeof Atomics.wait>;
        Atomics.wait = ((typedArray: Int32Array, index: number, value: number, timeout?: number) => {
          if (!simulating) breaks.push({ before: rewritten.length === 0 ? "d1" : "d2", timeout });
          return waitInt32.call(Atomics, typedArray, index, value, timeout);
        }) as typeof Atomics.wait;
        try {
          const result = store.repairReadFileImageSupplementDuplicates();
          assertEqual(result.sessionsRepaired, 2, "both sessions are repaired");
        } finally {
          Atomics.wait = wait;
          store.close();
        }
        assertEqual(rewritten.join(","), "d1,d2", "each session is rewritten once, d1 first");
        assertEqual(
          JSON.stringify(breaks.map((entry) => entry.before)),
          '["d2"]',
          `one break, before d2's rewrite (${JSON.stringify(breaks)})`,
        );
        assertCondition(
          breaks.every(({ timeout }) => typeof timeout === "number" && timeout > 0 && timeout <= 150),
          `the break waits no longer than the free gap (${JSON.stringify(breaks)})`,
        );
      });
    },
  );

  await runCase(
    "the read_file repair times a rewrite from when it has the write lock: a first rewrite that waited for another process's write is not expected to make the next one as long, which follows it with no break",
    async () => {
      await withTempDir(async (dir) => {
        const sqlitePath = path.join(dir, "gyshell-history.sqlite");
        const copied = ["d1", "d2"];
        seedReadFileRepairCandidate(sqlitePath, copied);
        // another process takes the write lock and holds it HOLD_MS; the repair starts once it notices and sees the rest
        // of the hold. The first rewrite waits for the lock (it gets it at the busy handler's first retry after the
        // release, at most 100 ms later), then takes REWRITE_MS. Timed from the lock, the second is expected to take REWRITE_MS, and the run (which counts the
        // wait: the lock was busy all along) stays well under a second (under HOLD_MS + 100 + 3 * REWRITE_MS). Timed
        // with the wait, the second would be expected to take the wait as well and get a break
        const HOLD_MS = 650;
        const REWRITE_MS = 20;
        const readyFile = path.join(dir, "writing");
        const store = new HistorySqliteStore({ filePath: sqlitePath });
        const target = store as unknown as { pruneNativeRecords: (sessionId: string) => void };
        const prune = target.pruneNativeRecords.bind(store);
        let rewrites = 0;
        let simulating = false;
        target.pruneNativeRecords = (sessionId) => {
          rewrites += 1;
          simulating = true;
          try {
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, REWRITE_MS);
          } finally {
            simulating = false;
          }
          prune(sessionId);
        };
        // how long each write transaction of the repair for a session waited for the lock: from when it is asked
        // for (BEGIN IMMEDIATE) until its body runs
        const db = (store as unknown as { db: DatabaseHandle }).db;
        const transaction = db.transaction.bind(db);
        const lockWaits: Array<{ session: string; ms: number }> = [];
        db.transaction = ((fn: (...args: any[]) => unknown) => {
          let askedAt = 0;
          const inner = transaction((...args: any[]) => {
            if (typeof args[0] === "string") {
              lockWaits.push({ session: args[0], ms: Math.round(performance.now() - askedAt) });
            }
            return fn(...args);
          });
          const asking = (run: (...args: any[]) => unknown) => (...args: any[]) => {
            askedAt = performance.now();
            return run(...args);
          };
          return Object.assign(asking(inner), {
            deferred: asking(inner.deferred),
            immediate: asking(inner.immediate),
            exclusive: asking(inner.exclusive),
          });
        }) as unknown as typeof db.transaction;
        const breaks: Array<number | undefined> = [];
        const wait = Atomics.wait;
        const waitInt32 = wait as (
          this: typeof Atomics,
          typedArray: Int32Array,
          index: number,
          value: number,
          timeout?: number,
        ) => ReturnType<typeof Atomics.wait>;
        let other: OtherProcess | undefined;
        try {
          other = await startOtherProcess(
            dir,
            [
              'import fs from "node:fs";',
              `import { openBetterSqlite3Database } from ${JSON.stringify(path.join(here, "betterSqlite3Runtime.ts"))};`,
              "const [file, readyFile, holdMs] = process.argv.slice(2);",
              "const db = openBetterSqlite3Database(file);",
              'db.exec("BEGIN IMMEDIATE");',
              `db.prepare("INSERT INTO history_meta (key, value) VALUES ('other-save', '1')").run();`,
              'fs.writeFileSync(readyFile, "1");',
              "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(holdMs));",
              'db.exec("COMMIT");',
              "db.close();",
            ].join("\n"),
            [sqlitePath, readyFile, String(HOLD_MS)],
            readyFile,
          );
          Atomics.wait = ((typedArray: Int32Array, index: number, value: number, timeout?: number) => {
            if (!simulating) breaks.push(timeout);
            return waitInt32.call(Atomics, typedArray, index, value, timeout);
          }) as typeof Atomics.wait;
          const result = (() => {
            try {
              return store.repairReadFileImageSupplementDuplicates();
            } finally {
              Atomics.wait = wait;
            }
          })();
          assertEqual(await other.exited, 0, "the other process's write is committed");
          assertEqual(result.sessionsRepaired, copied.length, "every session with copies is repaired");
        } finally {
          await other?.stop();
          store.close();
        }
        assertEqual(rewrites, copied.length, "each session is rewritten once");
        assertEqual(lockWaits.map((entry) => entry.session).join(","), "d1,d2", "one write transaction per session");
        // a wait of at least 480 ms makes a rewrite timed with it expected at 500 ms or more: a break before the second
        assertCondition(
          lockWaits[0].ms >= 480,
          `precondition: the first rewrite waited for the other process's write (${JSON.stringify(lockWaits)})`,
        );
        assertEqual(JSON.stringify(breaks), "[]", `no break before the second rewrite (${JSON.stringify(lockWaits)})`);
        readDatabase(sqlitePath, (db) => {
          assertEqual(db.prepare(REPAIR_MARK_SQL).pluck().get(), "2", "the repair's mark");
          assertEqual(db.prepare("SELECT value FROM history_meta WHERE key = 'other-save'").pluck().get(), "1", "the other save is kept");
        });
      });
    },
  );

  await runCase(
    "upgrading an existing database shows on the overlay: forward-only bar, no unit counter, full when done",
    async () => {
      await withTempDir(async (dir) => {
        const sqlitePath = path.join(dir, "gyshell-history.sqlite");
        createV1Database(sqlitePath, 30);
        const states: HistoryMigrationState[] = [];
        const migration = new HistoryStorageMigration({ baseDir: dir, onStateChange: (state) => states.push(state) });
        await quietly(() => migration.run());
        const upgrading = states.filter((state) => state.phase === "upgrading");
        assertCondition(upgrading.length >= 5, `the upgrade is shown while it runs (${upgrading.length} states)`);
        const firstUpgrading = states.indexOf(upgrading[0]);
        assertCondition(
          states.slice(0, firstUpgrading).every((state) => !state.upgrading && !state.detectedLegacy),
          "before the first report nothing asks for the overlay (an up-to-date database never does)",
        );
        let last = -1;
        for (const state of upgrading) {
          assertEqual(state.upgrading, true, "upgrading flag");
          assertEqual(state.detectedLegacy, false, "not a legacy import");
          assertEqual(state.title, "Upgrading conversation history", "title");
          assertEqual(`${state.completedUnits}/${state.totalUnits}`, "0/0", "the upgrade counts no units");
          assertCondition(state.active && state.blocking && !state.ready, "a running, blocking state");
          assertCondition(
            state.percent >= last && state.percent <= 99,
            `forward only, below 100 (${last} -> ${state.percent})`,
          );
          last = state.percent;
        }
        // only changes are published
        upgrading.slice(1).forEach((state, index) => {
          const previous = upgrading[index];
          assertCondition(
            state.percent !== previous.percent || state.message !== previous.message,
            "no repeated state",
          );
        });
        assertCondition(upgrading.length <= 120, `bounded number of states (${upgrading.length})`);
        // every stage is named, also one that starts where the bar already is (the first step, after the backup check)
        const stageMessages = [
          /^Backing up/,
          /^Checking the backup/,
          /step 1 of 3/,
          /step 2 of 3/,
          /step 3 of 3/,
          /^Checking the upgraded/,
          /duplicated images/,
        ];
        for (const stage of stageMessages) {
          assertCondition(upgrading.some((state) => stage.test(state.message)), `a state names the stage ${stage}`);
        }
        const done = states[states.length - 1];
        assertEqual(done.status, "done", "done");
        assertEqual(done.upgrading, true, "the done state still says an upgrade ran");
        assertEqual(done.percent, 100, "full bar when done");
        assertCondition(
          /Repaired 2 duplicated read_file image message\(s\) across 1 conversation/.test(done.message),
          done.message,
        );
        readDatabase(sqlitePath, (db) => {
          assertEqual(db.prepare(SCHEMA_VERSION_SQL).pluck().get(), "2", "v2");
        });

        // the next start finds nothing to do: no upgrade state, nothing for the overlay
        const next: HistoryMigrationState[] = [];
        const nextStart = new HistoryStorageMigration({ baseDir: dir, onStateChange: (state) => next.push(state) });
        await quietly(() => nextStart.run());
        assertEqual(next.map((state) => state.phase).join(","), "detecting,reading,done", "a plain start");
        assertCondition(next.every((state) => !state.upgrading), "no upgrade flag");
      });
    },
  );

  await runCase(
    "a read_file repair progress listener that throws is ignored: the repair finishes",
    async () => {
      await withTempDir(async (dir) => {
        const sqlitePath = path.join(dir, "gyshell-history.sqlite");
        seedReadFileRepairCandidate(sqlitePath);
        let calls = 0;
        const store = new HistorySqliteStore({ filePath: sqlitePath });
        try {
          const result = store.repairReadFileImageSupplementDuplicates({
            onProgress: () => {
              calls += 1;
              throw new Error("listener broke");
            },
          });
          assertEqual(result.sessionsRepaired, 1, "the repair finished");
        } finally {
          store.close();
        }
        assertCondition(calls > 1, `the listener is called again after it threw (${calls} calls)`);
        assertEqual(readDatabase(sqlitePath, (db) => db.prepare(REPAIR_MARK_SQL).pluck().get()), "2", "marked done");
      });
    },
  );

  await runCase(
    "a new install never shows an upgrade: its database is created with the repair marked done",
    async () => {
      await withTempDir(async (dir) => {
        const sqlitePath = path.join(dir, "gyshell-history.sqlite");
        const start = async (): Promise<HistoryMigrationState[]> => {
          const states: HistoryMigrationState[] = [];
          await quietly(() =>
            new HistoryStorageMigration({ baseDir: dir, onStateChange: (state) => states.push(state) }).run(),
          );
          return states;
        };
        // the first start finds no database; the app then creates it and saves a read_file image read
        const first = await start();
        assertCondition(first.every((state) => !state.upgrading), "the first start shows no upgrade");
        const store = new HistorySqliteStore({ filePath: sqlitePath });
        try {
          const image = [
            { type: "text", text: "This is the image of the file that was read. Please Continue." },
            { type: "image_url", image_url: { url: "data:image/png;base64,AA==" } },
          ];
          store.saveChatSession({
            id: "new",
            title: "New",
            messages: [
              { id: "t1", type: "tool", data: { content: "Image read successfully.", name: "read_file" } },
              { id: "i1", type: "human", data: { content: image } },
            ],
            lastCheckpointOffset: 0,
            createdAt: 1,
            updatedAt: 1,
          });
        } finally {
          store.close();
        }
        assertEqual(readDatabase(sqlitePath, (db) => db.prepare(REPAIR_MARK_SQL).pluck().get()), "2", "marked");
        for (const label of ["the second start", "the third start"]) {
          const states = await start();
          assertEqual(states.map((state) => state.phase).join(","), "detecting,reading,done", `${label}: plain`);
          assertCondition(states.every((state) => !state.upgrading), `${label}: no upgrade flag`);
        }
        // control: without the mark the same database is scanned by the repair, which shows as an upgrade
        readDatabase(sqlitePath, (db) => db.prepare(`DELETE FROM history_meta WHERE key = '${REPAIR_KEY}'`).run());
        const unmarked = await start();
        assertCondition(unmarked.some((state) => state.upgrading), "the control shows the repair's scan");
        assertEqual(readDatabase(sqlitePath, (db) => db.prepare(REPAIR_MARK_SQL).pluck().get()), "2", "marked again");
      });
    },
  );

  await runCase(
    "a legacy import fills the first half of the bar and the upgrade of the imported database the second",
    async () => {
      await withTempDir(async (dir) => {
        const messages = Array.from({ length: 40 }, (_, index) => ({
          id: `m${index}`,
          type: index % 2 === 0 ? "human" : "ai",
          data: { type: index % 2 === 0 ? "human" : "ai", data: { content: `text ${index}`, additional_kwargs: {} } },
        }));
        fs.writeFileSync(
          path.join(dir, "gyshell-chat-history.json"),
          JSON.stringify({
            sessions: [1, 2, 3].map((n) => ({
              id: `legacy-${n}`,
              title: `Legacy ${n}`,
              messages,
              lastCheckpointOffset: 0,
              createdAt: 1,
              updatedAt: 2,
            })),
          }),
        );
        const states: HistoryMigrationState[] = [];
        const migration = new HistoryStorageMigration({
          baseDir: dir,
          chunkSize: 4,
          onStateChange: (state) => states.push(state),
        });
        const result = await quietly(() => migration.run());
        assertCondition(result.migrated, "imported");
        const importing = states.filter(
          (state) => state.detectedLegacy && !state.upgrading && state.status === "running",
        );
        const upgrading = states.filter((state) => state.phase === "upgrading");
        assertCondition(
          importing.length > 3 && upgrading.length > 3,
          `${importing.length} import / ${upgrading.length} upgrade states`,
        );
        assertCondition(importing.every((state) => state.percent <= 50), "the import stays within the first half");
        importing.forEach((state) => {
          const units = `${state.completedUnits}/${state.totalUnits}`;
          const share = Math.round((state.completedUnits / state.totalUnits) * 50);
          assertEqual(state.percent, share, `the import fills its half by its units (${units})`);
        });
        assertCondition(importing[importing.length - 1].percent >= 45, "the import fills (nearly all of) its half");
        assertEqual(upgrading[0].percent, 50, "the upgrade starts at half");
        assertCondition(
          upgrading.every((state) => state.percent >= 50 && state.percent <= 99),
          "the upgrade fills the rest",
        );
        assertCondition(upgrading[upgrading.length - 1].percent >= 95, "and nearly all of it before done");
        const totalUnits = importing[importing.length - 1].totalUnits;
        for (const state of upgrading) {
          assertEqual(state.detectedLegacy, true, "still the legacy migration");
          assertEqual(state.title, "Migrating conversation history", "title");
          assertEqual(
            `${state.completedUnits}/${state.totalUnits}`,
            `${totalUnits}/${totalUnits}`,
            "the import's count stays full",
          );
        }
        const running = states.filter((state) => state.status === "running");
        running.slice(1).forEach((state, index) => {
          const before = running[index].percent;
          assertCondition(state.percent >= before, `forward only (${before} -> ${state.percent})`);
        });
        const done = states[states.length - 1];
        assertEqual(
          `${done.status} ${done.percent} ${done.detectedLegacy}`,
          "done 100 true",
          "done, full, a migration",
        );
        readDatabase(path.join(dir, "gyshell-history.sqlite"), (db) => {
          assertEqual(db.prepare(SCHEMA_VERSION_SQL).pluck().get(), "2", "v2");
        });
      });
    },
  );

  await runCase(
    "the given upgrade runner does the work; its failure blocks startup, named by whether the upgrade had begun",
    async () => {
      await withTempDir(async (dir) => {
        const sqlitePath = path.join(dir, "gyshell-history.sqlite");
        createV1Database(sqlitePath, 1);
        const calls: string[] = [];
        const reportThenFail: HistoryUpgradeRunner = async (filePath, onProgress) => {
          calls.push(filePath);
          onProgress({ stage: "backup", done: 0, total: 0 });
          onProgress({ stage: "backup", done: 1, total: 1 });
          throw new Error("upgrade broke");
        };
        const begun = new HistoryStorageMigration({ baseDir: dir, upgradeDatabase: reportThenFail });
        let failure: unknown = null;
        await begun.run().catch((error) => {
          failure = error;
        });
        assertCondition(/upgrade broke/.test(String(failure)), String(failure));
        assertEqual(calls.join(","), sqlitePath, "the runner is given the database");
        const failed = begun.getState();
        assertEqual(
          `${failed.status} ${failed.blocking} ${failed.upgrading}`,
          "error true true",
          "blocking upgrade error",
        );
        assertEqual(failed.title, "Conversation history upgrade failed", "named as an upgrade failure");
        assertEqual(failed.percent, 7, "the bar stays where the upgrade stopped");
        assertEqual(failed.error ?? "", "upgrade broke", "the cause is shown");

        const failAtOnce: HistoryUpgradeRunner = async () => {
          throw new Error("cannot open");
        };
        const notBegun = new HistoryStorageMigration({ baseDir: dir, upgradeDatabase: failAtOnce });
        await notBegun.run().catch(() => {});
        assertEqual(
          notBegun.getState().title,
          "Conversation history check failed",
          "nothing had begun: a check failure",
        );
        assertEqual(notBegun.getState().upgrading, false, "no upgrade flag");

        // a failure in the repair, once the upgrade itself finished: named as the cleanup's, retried on the next start
        const failInRepair: HistoryUpgradeRunner = async (_filePath, onProgress) => {
          onProgress({ stage: "verify", done: 1, total: 1 });
          onProgress({ stage: "repair", done: 0, total: 0 });
          throw new Error("repair broke");
        };
        const inRepair = new HistoryStorageMigration({ baseDir: dir, upgradeDatabase: failInRepair });
        await inRepair.run().catch(() => {});
        const repairFailed = inRepair.getState();
        assertEqual(
          `${repairFailed.status} ${repairFailed.blocking} ${repairFailed.title}`,
          "error true Conversation history cleanup failed",
          "named as the cleanup's failure",
        );
        const cleanupExplained = /is upgraded, but cleaning up duplicated images in it failed\. GyShell tries again/;
        assertCondition(
          cleanupExplained.test(repairFailed.message),
          `the upgrade is done, the cleanup is retried: ${repairFailed.message}`,
        );
        assertEqual(repairFailed.error ?? "", "repair broke", "its cause is shown");

        // a legacy import whose upgrade fails keeps the JSON files (the next start upgrades the imported database)
        const legacyDir = path.join(dir, "legacy");
        fs.mkdirSync(legacyDir);
        fs.writeFileSync(path.join(legacyDir, "gyshell-chat-history.json"), JSON.stringify({ sessions: [] }));
        const importCalls: string[] = [];
        const legacy = new HistoryStorageMigration({
          baseDir: legacyDir,
          upgradeDatabase: async (filePath, onProgress) => {
            importCalls.push(`${filePath} ${fs.existsSync(filePath)}`);
            return reportThenFail(filePath, onProgress);
          },
        });
        await legacy.run().catch(() => {});
        const imported = path.join(legacyDir, "gyshell-history.sqlite");
        assertEqual(importCalls.join(","), `${imported} true`, "the imported database");
        assertEqual(legacy.getState().title, "Conversation history migration failed", "named as the migration");
        assertCondition(fs.existsSync(path.join(legacyDir, "gyshell-chat-history.json")), "the legacy file is kept");

        // an import whose repair fails, after the import and its upgrade: named as the cleanup's too
        const repairDir = path.join(dir, "legacy-repair");
        fs.mkdirSync(repairDir);
        fs.writeFileSync(path.join(repairDir, "gyshell-chat-history.json"), JSON.stringify({ sessions: [] }));
        const legacyRepair = new HistoryStorageMigration({ baseDir: repairDir, upgradeDatabase: failInRepair });
        await legacyRepair.run().catch(() => {});
        assertEqual(legacyRepair.getState().title, "Conversation history cleanup failed", "the import's cleanup");
        assertEqual(legacyRepair.getState().message, repairFailed.message, "the same explanation");

        // an import whose upgrade and repair finish, then its legacy file cannot be renamed (another program has it
        // open): the migration's failure, not the cleanup's, though the repair was the last stage reported
        const renameDir = path.join(dir, "legacy-rename");
        fs.mkdirSync(renameDir);
        const legacyChatPath = path.join(renameDir, "gyshell-chat-history.json");
        fs.writeFileSync(legacyChatPath, JSON.stringify({ sessions: [] }));
        const repairThenDone: HistoryUpgradeRunner = async (_filePath, onProgress) => {
          onProgress({ stage: "verify", done: 1, total: 1 });
          onProgress({ stage: "repair", done: 0, total: 0 });
          onProgress({ stage: "repair", done: 1, total: 1 });
          return { repair: { sessionsScanned: 0, sessionsRepaired: 0, removedMessages: 0, assignedMessageIds: 0 } };
        };
        const renameSync = fs.renameSync;
        fs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
          if (String(from) === legacyChatPath) {
            const busy = new Error(`EPERM: operation not permitted, rename '${legacyChatPath}'`);
            throw Object.assign(busy, { code: "EPERM" });
          }
          return renameSync(from, to);
        }) as typeof fs.renameSync;
        let renameFailed: HistoryMigrationState;
        try {
          const legacyRename = new HistoryStorageMigration({ baseDir: renameDir, upgradeDatabase: repairThenDone });
          await legacyRename.run().catch(() => {});
          renameFailed = legacyRename.getState();
        } finally {
          fs.renameSync = renameSync;
        }
        assertEqual(renameFailed.title, "Conversation history migration failed", "failed after the upgrade finished");
        assertCondition(/^EPERM: .*gyshell-chat-history\.json/.test(renameFailed.error ?? ""), `${renameFailed.error}`);
        assertCondition(fs.existsSync(legacyChatPath), "the legacy file is where it was");
      });
    },
  );

  await runCase(
    "existing sqlite repair failures publish an error state",
    async () => {
      await withTempDir(async (dir) => {
        fs.writeFileSync(path.join(dir, "gyshell-history.sqlite"), "not sqlite");
        const migration = new HistoryStorageMigration({ baseDir: dir });
        let failed = false;
        try {
          await migration.run();
        } catch {
          failed = true;
        }
        assertCondition(failed, "corrupt sqlite should reject migration");
        assertEqual(
          migration.getState().status,
          "error",
          "corrupt sqlite should publish an error state",
        );
        assertEqual(
          migration.getState().phase,
          "error",
          "corrupt sqlite should finish in the error phase",
        );
      });
    },
  );
};

void run().catch((error) => {
  console.error(error);
  process.exit(1);
});
