import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AIMessage,
  HumanMessage,
  mapChatMessagesToStoredMessages,
} from "@langchain/core/messages";
import { HistorySqliteStore } from "./HistorySqliteStore";
import type {
  StoredChatMessageRecord,
  StoredChatSessionRecord,
} from "./historyTypes";

// Merge writes (runtime checkpoints) never drop an assistant message's turn metadata (additional_kwargs.gyshell_turn);
// authoritative window saves replace rows as given.

const runCase = (name: string, fn: () => void): void => {
  fn();
  console.log(`PASS ${name}`);
};

const mulberry32 = (seed: number) => () => {
  let t = (seed += 0x6d2b79f5);
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const KEY = "gyshell_turn";

const turnMeta = (tag: string) => ({
  v: 2,
  turnId: `turn-${tag}`,
  messageId: `turn-${tag}`,
  provenance: { api: "openai-chat", provider: "openrouter", model: "m", account: "acct" },
  requestFingerprint: `rfp-${tag}`,
});

const aiRecord = (
  id: string,
  content: string,
  meta?: object,
): StoredChatMessageRecord => {
  const [stored] = mapChatMessagesToStoredMessages([
    new AIMessage({
      content,
      additional_kwargs: { _gyshellMessageId: id, ...(meta ? { [KEY]: meta } : {}) },
    }),
  ]);
  return { id, type: "ai", data: JSON.parse(JSON.stringify(stored)) };
};

const humanRecord = (id: string, content: string): StoredChatMessageRecord => {
  const [stored] = mapChatMessagesToStoredMessages([
    new HumanMessage({ content, additional_kwargs: { _gyshellMessageId: id } }),
  ]);
  return { id, type: "human", data: JSON.parse(JSON.stringify(stored)) };
};

const session = (
  id: string,
  messages: StoredChatMessageRecord[],
): StoredChatSessionRecord => ({
  id,
  title: "t",
  messages,
  lastCheckpointOffset: 0,
  createdAt: 1,
  updatedAt: 2,
});

const withStore = (fn: (store: HistorySqliteStore) => void): void => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gyshell-turn-meta-merge-"));
  try {
    fn(new HistorySqliteStore({ filePath: path.join(dir, "history.sqlite3") }));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

const rowOf = (store: HistorySqliteStore, sessionId: string, id: string): any =>
  store.loadChatSession(sessionId)?.messages.find((message) => message.id === id)?.data;

runCase("merge without metadata keeps the stored metadata and takes the rest of the row", () => {
  withStore((store) => {
    store.saveChatSession(session("s1", [humanRecord("h1", "q"), aiRecord("a1", "old", turnMeta("1"))]));
    const incoming = aiRecord("a1", "new text");
    const before = JSON.stringify(incoming);
    store.mergeChatSessionTranscript(session("s1", [humanRecord("h1", "q"), incoming]));
    const row = rowOf(store, "s1", "a1");
    assert.equal(row.data.content, "new text");
    assert.deepEqual(row.data.additional_kwargs[KEY], turnMeta("1"));
    assert.equal(row.data.additional_kwargs._gyshellMessageId, "a1");
    assert.equal(Object.prototype.hasOwnProperty.call(row, KEY), false, "kept in the same place it was stored");
    assert.equal(JSON.stringify(incoming), before, "the caller's record is not mutated");
  });
});

runCase("merge with metadata replaces the stored metadata", () => {
  withStore((store) => {
    store.saveChatSession(session("s2", [aiRecord("a1", "x", turnMeta("1"))]));
    store.mergeChatSessionTranscript(session("s2", [aiRecord("a1", "x", turnMeta("2"))]));
    assert.deepEqual(rowOf(store, "s2", "a1").data.additional_kwargs[KEY], turnMeta("2"));
  });
});

runCase("rows without stored metadata stay without it (also when the text mentions the key)", () => {
  withStore((store) => {
    const mention = `config: {"${KEY}": 1}`;
    store.saveChatSession(session("s3", [humanRecord("h1", mention), aiRecord("a1", mention)]));
    store.mergeChatSessionTranscript(
      session("s3", [humanRecord("h1", mention), aiRecord("a1", mention), aiRecord("a2", "fresh")]),
    );
    for (const id of ["h1", "a1", "a2"]) {
      const row = rowOf(store, "s3", id);
      assert.equal(row.data.additional_kwargs?.[KEY], undefined, id);
      assert.equal(row[KEY], undefined, id);
    }
    assert.equal(rowOf(store, "s3", "a1").data.content, mention);
  });
});

runCase("top-level stored shape keeps metadata at the top level", () => {
  withStore((store) => {
    const flat = (meta?: object): StoredChatMessageRecord => ({
      id: "a1",
      type: "ai",
      data: { type: "ai", content: "flat", additional_kwargs: { _gyshellMessageId: "a1", ...(meta ? { [KEY]: meta } : {}) } },
    });
    store.saveChatSession(session("s4", [flat(turnMeta("1"))]));
    store.mergeChatSessionTranscript(session("s4", [flat()]));
    const row = rowOf(store, "s4", "a1");
    assert.deepEqual(row.additional_kwargs[KEY], turnMeta("1"));
    assert.equal(row.data, undefined);
  });
});

runCase("an incoming row without additional_kwargs gets the stored metadata", () => {
  withStore((store) => {
    store.saveChatSession(session("s5", [aiRecord("a1", "x", turnMeta("1"))]));
    const bare = aiRecord("a1", "y");
    delete bare.data.data.additional_kwargs;
    store.mergeChatSessionTranscript(session("s5", [bare]));
    const row = rowOf(store, "s5", "a1");
    assert.deepEqual(row.data.additional_kwargs, { [KEY]: turnMeta("1") });
    assert.equal(row.data.content, "y");
  });
});

runCase("authoritative window save replaces rows as given (no carry-over)", () => {
  withStore((store) => {
    store.saveChatSession(session("s6", [aiRecord("a1", "x", turnMeta("1"))]));
    store.saveChatSessionWindow(session("s6", [aiRecord("a1", "x")]));
    assert.equal(rowOf(store, "s6", "a1").data.additional_kwargs[KEY], undefined);
  });
});

runCase("random merge/save sequences match the model (seeded)", () => {
  const rand = mulberry32(20261021);
  withStore((store) => {
    for (let sessionIndex = 0; sessionIndex < 40; sessionIndex += 1) {
      const sessionId = `rand-${sessionIndex}`;
      const ids = ["a0", "a1", "a2"];
      const expected = new Map<string, { content: string; meta: object | null }>();
      for (let op = 0; op < 12; op += 1) {
        const authoritative = rand() < 0.2;
        const messages = ids.map((id) => {
          const tag = `${sessionIndex}-${op}-${id}`;
          const meta = rand() < 0.4 ? turnMeta(tag) : undefined;
          const content = `c-${tag}`;
          const previous = expected.get(id);
          expected.set(id, {
            content,
            meta: meta ?? (authoritative ? null : previous?.meta ?? null),
          });
          return aiRecord(id, content, meta);
        });
        if (authoritative) store.saveChatSessionWindow(session(sessionId, messages));
        else store.mergeChatSessionTranscript(session(sessionId, messages));
      }
      for (const id of ids) {
        const row = rowOf(store, sessionId, id);
        const want = expected.get(id)!;
        assert.equal(row.data.content, want.content, `${sessionId}/${id} content`);
        assert.deepEqual(row.data.additional_kwargs[KEY] ?? null, want.meta, `${sessionId}/${id} meta`);
      }
    }
  });
});
