import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ChatHistoryService } from "../ChatHistoryService";
import {
  MAX_SIDECAR_PAYLOAD_BYTES,
  SIDECAR_SCHEMA_VERSION,
  type NativeSidecarDraft,
  type NativeSidecarRecord,
} from "../model/nativeSidecar";
import { HistorySqliteStore } from "./HistorySqliteStore";
import {
  StaleChatSessionWriteError,
  type ChatSessionNativeRecords,
} from "./historyTypes";
import type {
  StoredChatMessageRecord,
  StoredChatSessionRecord,
} from "./historyTypes";

// Native records in the history store: sidecars are written in the transaction that writes their
// messages, follow the messages through window rewrites, branches, the startup repair and deletes, and are
// re-validated when read.

const runCase = async (
  name: string,
  fn: () => Promise<void> | void,
): Promise<void> => {
  await fn();
  console.log(`PASS ${name}`);
};

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "gyshell-native-records-"));
process.on("exit", () => fs.rmSync(tempRoot, { recursive: true, force: true }));
let counter = 0;
const openStore = (): HistorySqliteStore =>
  new HistorySqliteStore({
    filePath: path.join(tempRoot, `store-${(counter += 1)}.sqlite3`),
  });
const dbOf = (store: HistorySqliteStore): any => (store as any).db;

const mulberry32 = (seed: number) => () => {
  seed |= 0;
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const ENCRYPTED = "ENC-SENTINEL-gAAAAABo";
const SIGNATURE = "SIG-SENTINEL-EqQBCkgIBhAB";

const message = (id: string): StoredChatMessageRecord => ({
  id,
  type: id.startsWith("a") ? "ai" : "human",
  data: {
    type: id.startsWith("a") ? "ai" : "human",
    data: { content: `text of ${id}`, additional_kwargs: { _gyshellMessageId: id } },
  },
});

const session = (id: string, messageIds: string[]): StoredChatSessionRecord => ({
  id,
  title: `Session ${id}`,
  messages: messageIds.map(message),
  lastCheckpointOffset: 0,
  createdAt: 1,
  updatedAt: 2,
});

const binding = {
  targetFingerprint: "tfp",
  replayKey: "replay-key",
  prefixDigest: "prefix",
  contentHash: "content-hash",
};

const responsesDraft = (): NativeSidecarDraft => ({
  kind: "openai-responses.items",
  redaction: "opaque",
  ...binding,
  payload: {
    responseId: "resp_1",
    items: [
      { type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "summary" }], encrypted_content: ENCRYPTED },
      { type: "function_call", id: "fc_1", call_id: "call_1", name: "f" },
    ],
  },
});

const anthropicDraft = (): NativeSidecarDraft => ({
  kind: "anthropic.thinking",
  redaction: "opaque",
  ...binding,
  payload: {
    blocks: [{ type: "thinking", thinking: "readable thought", signature: SIGNATURE }],
    positions: [0],
  },
});

const sidecar = (
  sessionId: string,
  messageId: string,
  sidecarId: string,
  draft: NativeSidecarDraft = responsesDraft(),
  createdAt = 10,
): NativeSidecarRecord =>
  ({
    ...draft,
    schema: SIDECAR_SCHEMA_VERSION,
    sidecarId,
    sessionId,
    turnId: messageId,
    messageId,
    createdAt,
  }) as NativeSidecarRecord;

const sidecarIdsOf = (store: HistorySqliteStore, sessionId: string): string[] =>
  store.loadNativeSidecars(sessionId).records.map((record) => `${record.messageId}:${record.sidecarId}`).sort();

const messageIdsOf = (store: HistorySqliteStore, sessionId: string): string[] =>
  (store.loadChatSession(sessionId)?.messages ?? []).map((entry) => entry.id);

const rowCount = (store: HistorySqliteStore, table: string, sessionId: string): number =>
  Number(dbOf(store).prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE session_id = ?`).get(sessionId).n);

/** Everything a refused write must leave unchanged */
const fullState = (store: HistorySqliteStore, sessionId: string): string =>
  JSON.stringify({
    session: store.loadChatSession(sessionId),
    revision: store.loadChatSessionRevision(sessionId),
    sidecars: dbOf(store).prepare("SELECT * FROM native_sidecars WHERE session_id = ? ORDER BY sidecar_id").all(sessionId),
  });

const run = async (): Promise<void> => {
  await runCase(
    "a merge writes sidecars with their messages; they read back exactly",
    () => {
      const store = openStore();
      try {
        const written = [
          sidecar("s", "a1", "sc-1", responsesDraft(), 10),
          // a turn id other than the message id (one turn may own several messages)
          { ...sidecar("s", "a1", "sc-2", anthropicDraft(), 11), turnId: "turn-a1" },
        ];
        store.mergeChatSessionTranscript(session("s", ["h1", "a1"]), {
          nativeRecords: { sidecars: written },
        });
        assert.deepEqual(messageIdsOf(store, "s"), ["h1", "a1"]);
        const loaded = store.loadNativeSidecars("s");
        assert.equal(loaded.invalid, 0);
        assert.deepEqual(loaded.records, written);
        assert.equal(typeof loaded.records[0].schema, "number");
        assert.deepEqual(store.loadNativeSidecars("s", ["h1"]).records, [], "filtered by message");
        assert.deepEqual(store.loadNativeSidecars("s", ["a1"]).records.length, 2);
        assert.deepEqual(store.loadNativeSidecars("other"), { records: [], invalid: 0 });
        const revision = store.loadChatSessionRevision("s");
        assert.equal(typeof revision, "number");
        store.mergeChatSessionTranscript(session("s", ["h1", "a1", "a2"]), {
          nativeRecords: { sidecars: [sidecar("s", "a2", "sc-3", responsesDraft(), 12)] },
        });
        assert.equal(store.loadChatSessionRevision("s"), revision, "a merge with records does not move the revision");
        // a merge without records leaves them in place
        store.mergeChatSessionTranscript(session("s", ["h1", "a1", "a2", "h2"]));
        assert.deepEqual(sidecarIdsOf(store, "s"), ["a1:sc-1", "a1:sc-2", "a2:sc-3"]);
      } finally {
        store.close();
      }
    },
  );

  await runCase(
    "a merge refused by its fence writes neither its messages nor its records",
    () => {
      const store = openStore();
      try {
        store.saveChatSession(session("s", ["h1"]));
        const claim = store.claimChatSessionRevision("s");
        store.claimChatSessionRevision("s");
        const before = fullState(store, "s");
        assert.throws(
          () =>
            store.mergeChatSessionTranscript(session("s", ["h1", "a1"]), {
              expectedRevision: claim,
              nativeRecords: { sidecars: [sidecar("s", "a1", "sc-1")] },
            }),
          StaleChatSessionWriteError,
        );
        assert.equal(fullState(store, "s"), before);
      } finally {
        store.close();
      }
    },
  );

  await runCase(
    "records of a message the session does not hold after the write refuse the whole write",
    () => {
      const store = openStore();
      try {
        store.saveChatSession(session("s", ["h1"]));
        const before = fullState(store, "s");
        for (const nativeRecords of [
          { sidecars: [sidecar("s", "a1", "sc-1"), sidecar("s", "ghost", "sc-2")] },
          { sidecars: [sidecar("s", "ghost", "sc-2")] },
        ] as ChatSessionNativeRecords[]) {
          assert.throws(
            () => store.mergeChatSessionTranscript(session("s", ["h1", "a1"]), { nativeRecords }),
            /Invalid native records for chat session "s": message "ghost" is not in the session; nothing was written\./,
          );
          assert.equal(fullState(store, "s"), before, "the messages of the refused write are not written either");
        }
      } finally {
        store.close();
      }
    },
  );

  await runCase(
    "an invalid record refuses the write before anything is written",
    () => {
      const store = openStore();
      try {
        store.saveChatSession(session("s", ["h1"]));
        const before = fullState(store, "s");
        const anthropicWithoutSignature = (): NativeSidecarDraft => {
          const draft = anthropicDraft() as any;
          draft.payload.blocks[0].signature = "undefined";
          return draft;
        };
        const oversize = (): NativeSidecarDraft =>
          ({
            ...binding,
            kind: "chat.dialect-reasoning",
            redaction: "readable",
            payload: { dialect: "openrouter", field: "reasoning_content", value: "x".repeat(MAX_SIDECAR_PAYLOAD_BYTES) },
          }) as NativeSidecarDraft;
        const cases: Array<[string, ChatSessionNativeRecords, RegExp]> = [
          ["another session", { sidecars: [sidecar("other", "a1", "sc-1")] }, /belongs to session "other"/],
          ["schema 2", { sidecars: [{ ...sidecar("s", "a1", "sc-1"), schema: 2 as any }] }, /schema version/],
          ["no sidecar id", { sidecars: [{ ...sidecar("s", "a1", "sc-1"), sidecarId: "" }] }, /sidecarId missing/],
          ["no binding", { sidecars: [{ ...sidecar("s", "a1", "sc-1"), replayKey: "" }] }, /binding replayKey missing/],
          ["signature \"undefined\"", { sidecars: [sidecar("s", "a1", "sc-1", anthropicWithoutSignature())] }, /invalid signature/],
          ["oversize", { sidecars: [sidecar("s", "a1", "sc-1", oversize())] }, /oversize/],
          ["sidecar listed twice", { sidecars: [sidecar("s", "a1", "sc-1"), sidecar("s", "a1", "sc-1")] }, /listed twice/],
        ];
        for (const [label, nativeRecords, reason] of cases) {
          assert.throws(
            () => store.mergeChatSessionTranscript(session("s", ["h1", "a1"]), { nativeRecords }),
            (error: unknown) => {
              assert.ok(!(error instanceof StaleChatSessionWriteError), label);
              assert.match(String((error as Error).message), /^Invalid native records for chat session "s": /, label);
              assert.match(String((error as Error).message), reason, label);
              assert.match(String((error as Error).message), /nothing was written\.$/, label);
              return true;
            },
          );
          assert.equal(fullState(store, "s"), before, label);
        }
        // an empty list is no records at all
        store.mergeChatSessionTranscript(session("s", ["h1", "a1"]), { nativeRecords: { sidecars: [] } });
        assert.deepEqual(messageIdsOf(store, "s"), ["h1", "a1"]);
      } finally {
        store.close();
      }
    },
  );

  await runCase(
    "writing the same sidecar again changes nothing; a different record under a stored sidecar id refuses the whole write",
    () => {
      const store = openStore();
      try {
        const records = { sidecars: [sidecar("s", "a1", "sc-1")] };
        store.mergeChatSessionTranscript(session("s", ["h1", "a1"]), { nativeRecords: records });
        store.mergeChatSessionTranscript(session("s", ["h1", "a1"]), { nativeRecords: records });
        assert.equal(rowCount(store, "native_sidecars", "s"), 1, "a retried save writes its record once");
        const before = fullState(store, "s");
        const changes: Array<[string, Record<string, unknown>]> = [
          ["prefix digest", { prefixDigest: "changed" }],
          ["payload", { payload: { ...(responsesDraft().payload as any), responseId: "resp_2" } }],
          ["created at", { createdAt: 99 }],
          ["another message", { messageId: "h1", turnId: "h1" }],
        ];
        for (const [label, change] of changes) {
          assert.throws(
            () =>
              store.mergeChatSessionTranscript(session("s", ["h1", "a1", "h2"]), {
                nativeRecords: { sidecars: [{ ...sidecar("s", "a1", "sc-1"), ...change } as any] },
              }),
            /sidecar "sc-1" is already stored with different content; nothing was written/,
            label,
          );
          assert.equal(fullState(store, "s"), before, `${label}: the refused write changes nothing (messages, revision, records)`);
        }
      } finally {
        store.close();
      }
    },
  );

  await runCase(
    "a window rewrite removes the records of the messages it removes and keeps the others",
    () => {
      const store = openStore();
      try {
        const write = () => {
          store.saveChatSession(session("s", ["h1", "a1", "h2", "a2"]));
          store.mergeChatSessionTranscript(session("s", ["h1", "a1", "h2", "a2"]), {
            nativeRecords: { sidecars: [sidecar("s", "a1", "sc-1"), sidecar("s", "a2", "sc-2")] },
          });
        };
        write();
        // rollback-style rewrite of the whole transcript
        store.saveChatSessionWindow(session("s", ["h1", "a1"]));
        assert.deepEqual(sidecarIdsOf(store, "s"), ["a1:sc-1"]);

        // a window from position 2: the kept prefix keeps its records, the rewritten tail loses the removed ones
        assert.doesNotThrow(() => store.deleteChatSessions(["s"]), "a session with records can be deleted");
        write();
        store.saveChatSessionWindow(session("s", ["h3"]), { startPosition: 2 });
        assert.deepEqual(messageIdsOf(store, "s"), ["h1", "a1", "h3"]);
        assert.deepEqual(sidecarIdsOf(store, "s"), ["a1:sc-1"]);

        // a rewrite that keeps a message (same id) keeps its records
        store.saveChatSessionWindow(session("s", ["h1", "a1", "h4"]));
        assert.deepEqual(sidecarIdsOf(store, "s"), ["a1:sc-1"]);

        // the authoritative save of ChatHistoryService (rollback) is the same write
        const history = new ChatHistoryService({ store });
        history.saveSession({
          id: "s",
          title: "S",
          messages: new Map([["h1", message("h1").data]]),
          lastCheckpointOffset: 0,
        } as any);
        assert.deepEqual(sidecarIdsOf(store, "s"), []);
      } finally {
        store.close();
      }
    },
  );

  await runCase(
    "a branch save copies the records of the messages it copies, under the same sidecar ids",
    () => {
      const store = openStore();
      try {
        store.mergeChatSessionTranscript(session("src", ["h1", "a1", "h2", "a2"]), {
          nativeRecords: {
            sidecars: [sidecar("src", "a1", "sc-1"), sidecar("src", "a1", "sc-1b", anthropicDraft()), sidecar("src", "a2", "sc-2")],
          },
        });
        const sourceBefore = fullState(store, "src");
        store.saveChatSession(session("branch", ["h1", "a1"]), { copyNativeRecordsFrom: "src" });
        const copied = store.loadNativeSidecars("branch").records;
        assert.deepEqual(
          copied,
          store.loadNativeSidecars("src", ["a1"]).records.map((record) => ({ ...record, sessionId: "branch" })),
        );
        assert.equal(fullState(store, "src"), sourceBefore, "the source is untouched");

        // without the option, from itself, or from a missing session: nothing is copied
        store.saveChatSession(session("plain", ["h1", "a1"]));
        store.saveChatSession(session("missing-source", ["h1", "a1"]), { copyNativeRecordsFrom: "nope" });
        store.saveChatSession(session("src", ["h1", "a1", "h2", "a2"]), { copyNativeRecordsFrom: "src" });
        assert.deepEqual(sidecarIdsOf(store, "plain"), []);
        assert.deepEqual(sidecarIdsOf(store, "missing-source"), []);
        assert.deepEqual(sidecarIdsOf(store, "src"), ["a1:sc-1", "a1:sc-1b", "a2:sc-2"]);

        // deleting the source leaves the branch's copies
        store.deleteChatSessions(["src"]);
        assert.deepEqual(sidecarIdsOf(store, "branch"), ["a1:sc-1", "a1:sc-1b"]);
      } finally {
        store.close();
      }
    },
  );

  await runCase(
    "a copy onto a session that holds a different record under the same sidecar id refuses the whole write; the same record is copied again without change",
    () => {
      const store = openStore();
      try {
        store.mergeChatSessionTranscript(session("src", ["h1", "a1"]), { nativeRecords: { sidecars: [sidecar("src", "a1", "COLLIDE")] } });
        store.mergeChatSessionTranscript(session("dst", ["h1", "a1"]), {
          nativeRecords: { sidecars: [sidecar("dst", "a1", "COLLIDE", anthropicDraft())] },
        });
        const sourceBefore = fullState(store, "src");
        const targetBefore = fullState(store, "dst");
        const writes: Array<[string, () => void]> = [
          ["window save", () => store.saveChatSessionWindow(session("dst", ["h1", "a1", "h2"]), { copyNativeRecordsFrom: "src" })],
          ["session save", () => store.saveChatSession(session("dst", ["h1", "a1", "h2"]), { copyNativeRecordsFrom: "src" })],
        ];
        for (const [label, write] of writes) {
          assert.throws(write, /Cannot copy native records from chat session "src" to "dst": sidecar "COLLIDE" is already stored there with different content; nothing was written/, label);
          assert.equal(fullState(store, "dst"), targetBefore, `${label}: the target is unchanged (messages, revision, records)`);
          assert.equal(fullState(store, "src"), sourceBefore, `${label}: the source is unchanged`);
        }

        // the same record already in the target (a repeated branch save) is not a conflict
        store.saveChatSession(session("twin", ["h1", "a1"]), { copyNativeRecordsFrom: "src" });
        const twinRecords = store.loadNativeSidecars("twin").records;
        assert.doesNotThrow(() => store.saveChatSession(session("twin", ["h1", "a1", "h2"]), { copyNativeRecordsFrom: "src" }));
        assert.deepEqual(store.loadNativeSidecars("twin").records, twinRecords);
        assert.deepEqual(messageIdsOf(store, "twin"), ["h1", "a1", "h2"]);
      } finally {
        store.close();
      }
    },
  );

  await runCase(
    "deleting a session deletes its records and only its records",
    () => {
      const store = openStore();
      try {
        for (const id of ["s", "t", "u"]) {
          store.mergeChatSessionTranscript(session(id, ["h1", "a1"]), {
            nativeRecords: { sidecars: [sidecar(id, "a1", "sc-1")] },
          });
        }
        assert.doesNotThrow(() => store.deleteChatSessions(["s"]), "a session with records can be deleted");
        assert.equal(rowCount(store, "native_sidecars", "s"), 0);
        assert.deepEqual(sidecarIdsOf(store, "t"), ["a1:sc-1"]);
        assert.doesNotThrow(() => store.clearChatSessions(), "sessions with records can be cleared");
        assert.equal(Number(dbOf(store).prepare("SELECT COUNT(*) AS n FROM native_sidecars").get().n), 0);
      } finally {
        store.close();
      }
    },
  );

  await runCase(
    "the startup repair rewrite removes the records of the messages it removes",
    () => {
      const store = openStore();
      try {
        const image = [
          { type: "text", text: "This is the image of the file that was read. Please Continue." },
          { type: "image_url", image_url: { url: "data:image/png;base64,AA==" } },
        ];
        const tool = (id: string) => ({ id, type: "tool", data: { content: "Image read successfully.", name: "read_file" } });
        const bridge = (id: string) => ({ id, type: "ai", data: { content: "let me see" } });
        const picture = (id: string) => ({ id, type: "human", data: { content: image } });
        const messages = [tool("t1"), bridge("b1"), picture("i1"), bridge("b2"), picture("i2"), bridge("b3"), picture("i3")];
        const ids = messages.map((entry) => entry.id);
        store.mergeChatSessionTranscript(
          { ...session("dup", []), messages: messages as any },
          {
            nativeRecords: { sidecars: ids.map((id) => sidecar("dup", id, `sc-${id}`)) },
          },
        );
        // a database from before the repair (a new one is marked repaired: nothing this release writes needs it)
        dbOf(store).prepare("DELETE FROM history_meta WHERE key = 'read_file_image_supplement_repair_version'").run();
        assert.equal(store.repairReadFileImageSupplementDuplicates().sessionsRepaired, 1);
        const kept = messageIdsOf(store, "dup");
        assert.ok(kept.length < ids.length, "the repair removed messages");
        assert.deepEqual(sidecarIdsOf(store, "dup"), kept.map((id) => `${id}:sc-${id}`).sort());
      } finally {
        store.close();
      }
    },
  );

  await runCase(
    "a stored record that no longer validates is skipped on read and counted",
    () => {
      const store = openStore();
      try {
        const ids = ["sc-ok", "sc-schema", "sc-json", "sc-kind", "sc-signature", "sc-binding"];
        store.mergeChatSessionTranscript(session("s", ["h1", "a1", "a2"]), {
          nativeRecords: { sidecars: ids.map((id, index) => sidecar("s", "a1", id, anthropicDraft(), index)) },
        });
        const db = dbOf(store);
        const tamper = (sql: string, id: string) => db.prepare(sql).run(id);
        tamper("UPDATE native_sidecars SET schema = 2 WHERE sidecar_id = ?", "sc-schema");
        tamper("UPDATE native_sidecars SET payload_json = '{' WHERE sidecar_id = ?", "sc-json");
        tamper("UPDATE native_sidecars SET kind = 'bogus' WHERE sidecar_id = ?", "sc-kind");
        tamper(
          `UPDATE native_sidecars SET payload_json = replace(payload_json, '${SIGNATURE}', 'undefined') WHERE sidecar_id = ?`,
          "sc-signature",
        );
        tamper("UPDATE native_sidecars SET replay_key = '' WHERE sidecar_id = ?", "sc-binding");
        const loaded = store.loadNativeSidecars("s");
        assert.deepEqual(loaded.records.map((record) => record.sidecarId), ["sc-ok"]);
        assert.equal(loaded.invalid, 5);
        // the message filter skips and counts the same way
        const filtered = store.loadNativeSidecars("s", ["a1", "a1", "h1"]);
        assert.deepEqual(filtered.records.map((record) => record.sidecarId), ["sc-ok"]);
        assert.equal(filtered.invalid, 5);
        assert.deepEqual(store.loadNativeSidecars("s", []), { records: [], invalid: 0 }, "no message asked, nothing read");
      } finally {
        store.close();
      }
    },
  );

  await runCase(
    "a sidecar id is unique per session, not globally; the schema version is stored as an integer",
    () => {
      const store = openStore();
      try {
        for (const id of ["s", "t"]) {
          assert.doesNotThrow(
            () => store.mergeChatSessionTranscript(session(id, ["h1", "a1"]), { nativeRecords: { sidecars: [sidecar(id, "a1", "same-id")] } }),
            `the same sidecar id in session ${id}`,
          );
        }
        assert.deepEqual(sidecarIdsOf(store, "s"), ["a1:same-id"]);
        assert.deepEqual(sidecarIdsOf(store, "t"), ["a1:same-id"]);
        const columns = dbOf(store).pragma("table_info(native_sidecars)") as Array<{ name: string; pk: number; type: string }>;
        assert.deepEqual(
          columns.filter((column) => column.pk > 0).sort((a, b) => a.pk - b.pk).map((column) => column.name),
          ["session_id", "sidecar_id"],
        );
        assert.equal(columns.find((column) => column.name === "schema")?.type, "INTEGER");
        assert.equal(dbOf(store).prepare("SELECT typeof(schema) AS t FROM native_sidecars LIMIT 1").get().t, "integer");
      } finally {
        store.close();
      }
    },
  );

  await runCase(
    "ChatHistoryService passes native records with the run save and the branch source with the authoritative save",
    () => {
      const store = openStore();
      try {
        const history = new ChatHistoryService({ store });
        const runtime = (id: string, ids: string[]) =>
          ({
            id,
            title: id,
            messages: new Map(ids.map((messageId) => [messageId, message(messageId).data])),
            lastCheckpointOffset: 0,
          }) as any;
        history.saveRuntimeSession(runtime("s", ["h1", "a1"]), undefined, {
          nativeRecords: { sidecars: [sidecar("s", "a1", "sc-1")] },
        });
        assert.deepEqual(sidecarIdsOf(store, "s"), ["a1:sc-1"]);
        // the raw transcript is the one written: records follow it
        history.saveRuntimeSession(runtime("s", ["h1"]), runtime("s", ["h1", "a1", "a2"]), {
          nativeRecords: { sidecars: [sidecar("s", "a2", "sc-2")] },
        });
        assert.deepEqual(sidecarIdsOf(store, "s"), ["a1:sc-1", "a2:sc-2"]);
        history.saveSession(runtime("b", ["h1", "a1"]), { copyNativeRecordsFrom: "s" });
        assert.deepEqual(sidecarIdsOf(store, "b"), ["a1:sc-1"]);
      } finally {
        store.close();
      }
    },
  );

  await runCase(
    "random merges, rewrites, branches and deletes: a record exists exactly while its message does (seeded model)",
    () => {
      for (const seed of [11, 23, 47]) {
        const random = mulberry32(seed);
        const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)];
        const store = openStore();
        try {
          // oracle: per session, message ids in order and the records written for each message
          const transcripts = new Map<string, string[]>();
          const sidecarsOf = new Map<string, Map<string, Set<string>>>();
          let nextId = 0;
          const fresh = (prefix: string) => `${prefix}${(nextId += 1)}`;
          const recordsFor = (sessionId: string) => {
            if (!sidecarsOf.has(sessionId)) sidecarsOf.set(sessionId, new Map());
            return sidecarsOf.get(sessionId)!;
          };
          const prune = (sessionId: string) => {
            const held = new Set(transcripts.get(sessionId) ?? []);
            const records = recordsFor(sessionId);
            for (const messageId of Array.from(records.keys())) {
              if (!held.has(messageId)) records.delete(messageId);
            }
          };
          for (let step = 0; step < 120; step += 1) {
            const sessions = Array.from(transcripts.keys());
            const op = sessions.length === 0 ? 0 : Math.floor(random() * 5);
            if (op === 0 || op === 1) {
              // merge: append messages, records for some of the new ai messages
              const sessionId = op === 0 || sessions.length === 0 ? fresh("s") : pick(sessions);
              const added = [fresh("h"), fresh("a"), fresh("a")];
              const ids = [...(transcripts.get(sessionId) ?? []), ...added];
              const sidecars: NativeSidecarRecord[] = [];
              for (const messageId of added.filter((id) => id.startsWith("a"))) {
                if (random() < 0.7) sidecars.push(sidecar(sessionId, messageId, fresh("sc")));
              }
              store.mergeChatSessionTranscript(session(sessionId, ids), { nativeRecords: { sidecars } });
              transcripts.set(sessionId, ids);
              const records = recordsFor(sessionId);
              for (const entry of sidecars) {
                if (!records.has(entry.messageId)) records.set(entry.messageId, new Set());
                records.get(entry.messageId)!.add(entry.sidecarId);
              }
            } else if (op === 2) {
              // rollback-style rewrite to a random prefix (maybe with a new tail message)
              const sessionId = pick(sessions);
              const ids = transcripts.get(sessionId)!;
              const cut = ids.slice(0, Math.floor(random() * (ids.length + 1)));
              const next = random() < 0.5 ? [...cut, fresh("h")] : cut;
              store.saveChatSessionWindow(session(sessionId, next));
              transcripts.set(sessionId, next);
              prune(sessionId);
            } else if (op === 3) {
              // branch from a prefix
              const sourceId = pick(sessions);
              const ids = transcripts.get(sourceId)!;
              const cut = ids.slice(0, Math.floor(random() * (ids.length + 1)));
              const branchId = fresh("b");
              store.saveChatSession(session(branchId, cut), { copyNativeRecordsFrom: sourceId });
              transcripts.set(branchId, cut);
              const source = recordsFor(sourceId);
              const target = recordsFor(branchId);
              for (const messageId of cut) {
                const copied = source.get(messageId);
                if (copied) target.set(messageId, new Set(copied));
              }
            } else {
              const sessionId = pick(sessions);
              store.deleteChatSessions([sessionId]);
              transcripts.delete(sessionId);
              sidecarsOf.delete(sessionId);
            }
            for (const sessionId of new Set([...transcripts.keys(), ...sessions])) {
              const expected = transcripts.has(sessionId) ? recordsFor(sessionId) : new Map<string, Set<string>>();
              const expectedSidecars = Array.from(expected.entries())
                .flatMap(([messageId, ids]) => Array.from(ids, (id) => `${messageId}:${id}`))
                .sort();
              assert.deepEqual(sidecarIdsOf(store, sessionId), expectedSidecars, `seed ${seed} step ${step} ${sessionId}`);
              const held = new Set(messageIdsOf(store, sessionId));
              for (const record of store.loadNativeSidecars(sessionId).records) {
                assert.ok(held.has(record.messageId), "every record belongs to a message the session holds");
              }
            }
          }
        } finally {
          store.close();
        }
      }
    },
  );
};

run()
  .then(() => process.exit(0))
  .catch((error) => {
    process.stderr.write(`${error?.stack || error}\n`);
    process.exit(1);
  });
