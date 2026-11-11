import assert from "node:assert/strict";
import { AIMessage } from "@langchain/core/messages";
import { RAW_RESPONSE_KEY } from "../llmCore/raw_response";
import { redactHistoryValue } from "./historyRedaction";

// Redaction projection of history copies that leave the process: provider-opaque native material
// is removed by shape (at any depth below a reasoning carrier) or by a name that says it cannot be read, readable
// reasoning and same-named readable fields stay, the input is never changed.

const runCase = async (
  name: string,
  fn: () => Promise<void> | void,
): Promise<void> => {
  await fn();
  console.log(`PASS ${name}`);
};

const mulberry32 = (seed: number) => () => {
  seed |= 0;
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const ENCRYPTED = "ENC-SENTINEL";
const SIGNATURE = "SIG-SENTINEL";
const REDACTED_DATA = "REDACTED-DATA-SENTINEL";
const DETAIL_DATA = "DETAIL-DATA-SENTINEL";
const RAW = "RAW-SENTINEL";
const OPAQUE = [ENCRYPTED, SIGNATURE, REDACTED_DATA, DETAIL_DATA];

const STRIP = { keepRawResponse: false };
const KEEP = { keepRawResponse: true };

const deepFreeze = <T>(value: T): T => {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value as object)) deepFreeze((value as any)[key]);
  }
  return value;
};

const occurrences = (text: string, needle: string): number => text.split(needle).length - 1;

const run = async (): Promise<void> => {
  await runCase("each opaque shape is removed and its readable neighbours stay", () => {
    const cases: Array<[string, unknown, unknown]> = [
      [
        "Responses reasoning item",
        { type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "why" }], encrypted_content: ENCRYPTED },
        { type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "why" }] },
      ],
      [
        "Anthropic thinking block",
        { type: "thinking", thinking: "readable thought", signature: SIGNATURE },
        { type: "thinking", thinking: "readable thought" },
      ],
      ["Anthropic signature delta", { type: "signature_delta", signature: SIGNATURE, index: 0 }, { type: "signature_delta", index: 0 }],
      ["Anthropic redacted thinking", { type: "redacted_thinking", data: REDACTED_DATA, extra: { x: 1 } }, { type: "redacted_thinking" }],
      [
        "OpenRouter reasoning_details",
        {
          reasoning_details: [
            { type: "reasoning.text", text: "step one", signature: SIGNATURE, format: "anthropic-claude-v1", index: 0 },
            { type: "reasoning.summary", summary: "short", data: DETAIL_DATA, index: 1 },
            { type: "reasoning.encrypted", data: DETAIL_DATA, index: 2 },
            { type: "reasoning.unknown", text: "?" },
            "loose string",
            null,
            7,
          ],
        },
        {
          reasoning_details: [
            { type: "reasoning.text", text: "step one", format: "anthropic-claude-v1", index: 0 },
            { type: "reasoning.summary", summary: "short", index: 1 },
          ],
        },
      ],
      [
        "readable dialect reasoning",
        { reasoning_content: "visible chain", reasoning: { text: "visible too" } },
        { reasoning_content: "visible chain", reasoning: { text: "visible too" } },
      ],
      [
        "signature and data in other shapes are readable and stay; an encrypted_* field goes in any shape",
        {
          tool: { type: "function", signature: "(a: string) => void", encrypted_content: "user data", data: "kept" },
          details: { reasoning_details: "not an array" },
          note: { type: "text", text: "redacted_thinking", signature: "kept" },
          call: { name: "edit", args: { signature: "def f(x)", data: [1, 2] } },
        },
        {
          tool: { type: "function", signature: "(a: string) => void", data: "kept" },
          details: { reasoning_details: "not an array" },
          note: { type: "text", text: "redacted_thinking", signature: "kept" },
          call: { name: "edit", args: { signature: "def f(x)", data: [1, 2] } },
        },
      ],
      [
        "opaque fields below a reasoning carrier go at any depth",
        {
          a: { type: "reasoning", encrypted_content: ENCRYPTED, nested: { signature: SIGNATURE, data: DETAIL_DATA, text: "a" } },
          b: { type: "thinking", signature: SIGNATURE, nested: { encrypted_content: ENCRYPTED, deeper: [{ signature: SIGNATURE }] } },
          c: { type: "redacted_thinking", data: REDACTED_DATA, nested: { signature: SIGNATURE } },
          d: [{ type: "reasoning", encrypted_content: ENCRYPTED }, { type: "thing", signature: "a readable signature" }],
          e: { type: "signature_delta", delta: { signature: SIGNATURE, index: 1 } },
        },
        {
          a: { type: "reasoning", nested: { text: "a" } },
          b: { type: "thinking", nested: { deeper: [{}] } },
          c: { type: "redacted_thinking" },
          d: [{ type: "reasoning" }, { type: "thing", signature: "a readable signature" }],
          e: { type: "signature_delta", delta: { index: 1 } },
        },
      ],
      [
        "LangChain standard reasoning blocks and Bedrock reasoning content",
        {
          content: [
            { type: "reasoning", reasoning: "standard block", signature: SIGNATURE },
            { type: "non_standard", value: { type: "redacted_thinking", data: REDACTED_DATA } },
            { type: "reasoning_content", reasoningText: { text: "bedrock text", signature: SIGNATURE } },
            { type: "reasoning_content", redactedContent: REDACTED_DATA },
            { type: "tool_call", id: "c1", name: "write", args: { signature: "kept", data: "kept" } },
          ],
        },
        {
          content: [
            { type: "reasoning", reasoning: "standard block" },
            { type: "non_standard", value: { type: "redacted_thinking" } },
            { type: "reasoning_content", reasoningText: { text: "bedrock text" } },
            { type: "reasoning_content" },
            { type: "tool_call", id: "c1", name: "write", args: { signature: "kept", data: "kept" } },
          ],
        },
      ],
      [
        "a Map below a carrier is projected with it",
        { type: "thinking", thinking: "x", extra: new Map([["k", { signature: SIGNATURE, note: "n" }]]) },
        { type: "thinking", thinking: "x", extra: new Map([["k", { note: "n" }]]) },
      ],
      [
        "a readable reasoning_details entry loses opaque fields below it too",
        { reasoning_details: [{ type: "reasoning.text", text: "t", extra: { signature: SIGNATURE, data: DETAIL_DATA, note: "n" } }] },
        { reasoning_details: [{ type: "reasoning.text", text: "t", extra: { note: "n" } }] },
      ],
      [
        "fields whose name says they cannot be read go in every shape",
        {
          search: { type: "web_search_result", url: "https://example.test", title: "t", encrypted_content: ENCRYPTED },
          citation: { type: "web_search_result_location", cited_text: "c", encrypted_index: ENCRYPTED },
          part: { functionCall: { name: "f", args: { x: 1 } }, thoughtSignature: SIGNATURE },
          other: { type: "thing", thought_signature: SIGNATURE, text: "t" },
        },
        {
          search: { type: "web_search_result", url: "https://example.test", title: "t" },
          citation: { type: "web_search_result_location", cited_text: "c" },
          part: { functionCall: { name: "f", args: { x: 1 } } },
          other: { type: "thing", text: "t" },
        },
      ],
      [
        "a carrier's rule stops at its own subtree",
        {
          list: [{ type: "reasoning", summary: [] }, { signature: "sibling", data: "sibling" }],
          wrapper: { inner: { type: "thinking", thinking: "x" }, signature: "parent", data: "parent" },
        },
        {
          list: [{ type: "reasoning", summary: [] }, { signature: "sibling", data: "sibling" }],
          wrapper: { inner: { type: "thinking", thinking: "x" }, signature: "parent", data: "parent" },
        },
      ],
      [
        "turn metadata that references sidecars is marked non-replayable",
        { gyshell_turn: { v: 2, nativeRefs: [{ sidecarId: "sc-1", kind: "anthropic.thinking" }], stop: { reason: "end_turn" } } },
        { gyshell_turn: { v: 2, nativeRefs: [{ sidecarId: "sc-1", kind: "anthropic.thinking" }], stop: { reason: "end_turn" }, replayable: false } },
      ],
      [
        "turn metadata without sidecars is left as it is",
        { a: { gyshell_turn: { v: 2, nativeRefs: [] } }, b: { gyshell_turn: { v: 2, replayable: true } } },
        { a: { gyshell_turn: { v: 2, nativeRefs: [] } }, b: { gyshell_turn: { v: 2, replayable: true } } },
      ],
      [
        "replayable: true with sidecars becomes false",
        { gyshell_turn: { v: 2, replayable: true, nativeRefs: [{ sidecarId: "sc-1" }] } },
        { gyshell_turn: { v: 2, replayable: false, nativeRefs: [{ sidecarId: "sc-1" }] } },
      ],
    ];
    for (const [label, input, expected] of cases) {
      for (const options of [STRIP, KEEP]) {
        assert.deepEqual(redactHistoryValue(deepFreeze(input), options), expected, label);
      }
    }
  });

  await runCase("the debug payload is dropped unless kept, and redacted when kept", () => {
    const raw = {
      id: "chatcmpl-1",
      choices: [{ message: { content: RAW, reasoning_details: [{ type: "reasoning.encrypted", data: DETAIL_DATA }] } }],
      output: [{ type: "reasoning", id: "rs", summary: [], encrypted_content: ENCRYPTED }],
    };
    const input = deepFreeze({
      additional_kwargs: { [RAW_RESPONSE_KEY]: raw, kept: 1 },
      nested: [{ deeper: { [RAW_RESPONSE_KEY]: { content: RAW } } }],
    });
    const stripped = redactHistoryValue(input, STRIP) as any;
    assert.deepEqual(stripped, { additional_kwargs: { kept: 1 }, nested: [{ deeper: {} }] });
    assert.ok(!(RAW_RESPONSE_KEY in stripped.additional_kwargs), "the key is gone, not set to undefined");

    const kept = redactHistoryValue(input, KEEP) as any;
    assert.deepEqual(kept.additional_kwargs[RAW_RESPONSE_KEY], {
      id: "chatcmpl-1",
      choices: [{ message: { content: RAW, reasoning_details: [] } }],
      output: [{ type: "reasoning", id: "rs", summary: [] }],
    });
    assert.equal(kept.nested[0].deeper[RAW_RESPONSE_KEY].content, RAW);
    const text = JSON.stringify(kept);
    for (const sentinel of OPAQUE) assert.equal(text.includes(sentinel), false, sentinel);
  });

  await runCase("the input is never changed and the copy shares no object with it", () => {
    const meta = { v: 2, nativeRefs: [{ sidecarId: "sc-1" }] };
    const input = {
      messages: new Map<string, any>([
        ["m1", { additional_kwargs: { gyshell_turn: meta, [RAW_RESPONSE_KEY]: { x: RAW } }, content: [{ type: "thinking", thinking: "t", signature: SIGNATURE }] }],
      ]),
      list: [{ type: "reasoning", id: "r", summary: [], encrypted_content: ENCRYPTED }],
    };
    const before = JSON.stringify({ map: Array.from(input.messages), list: input.list });
    const output = redactHistoryValue(input, STRIP) as typeof input;
    assert.equal(JSON.stringify({ map: Array.from(input.messages), list: input.list }), before);
    assert.equal((meta as any).replayable, undefined);
    assert.notEqual(output, input);
    assert.ok(output.messages instanceof Map, "a Map stays a Map");
    assert.notEqual(output.messages, input.messages);
    assert.notEqual(output.messages.get("m1"), input.messages.get("m1"));
    assert.notEqual(output.list, input.list);
    assert.notEqual(output.list[0], input.list[0]);
    assert.notEqual(output.messages.get("m1").additional_kwargs.gyshell_turn, meta);
    assert.notEqual(output.messages.get("m1").additional_kwargs.gyshell_turn.nativeRefs, meta.nativeRefs);
    output.list[0].id = "changed";
    assert.equal(input.list[0].id, "r");
  });

  await runCase("Maps stay Maps with their keys; class instances become plain objects of their fields", () => {
    const message = new AIMessage({
      content: [
        { type: "thinking", thinking: "plan the command", signature: SIGNATURE },
        { type: "redacted_thinking", data: REDACTED_DATA },
        { type: "text", text: "Running ls." },
      ],
      additional_kwargs: {
        reasoning: { type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "plan" }], encrypted_content: ENCRYPTED },
        [RAW_RESPONSE_KEY]: { body: RAW },
        gyshell_turn: { v: 2, nativeRefs: [{ sidecarId: "sc-1" }] },
      } as any,
      response_metadata: { model_name: "m" },
    });
    const session = { id: "s", messages: new Map<string, unknown>([["m1", message], ["m2", "plain string"]]) };
    const output = redactHistoryValue(session, STRIP) as any;
    assert.ok(output.messages instanceof Map);
    assert.deepEqual(Array.from(output.messages.keys()), ["m1", "m2"]);
    const projected = output.messages.get("m1");
    assert.ok(!(projected instanceof AIMessage));
    assert.equal(Object.getPrototypeOf(projected), Object.prototype);
    assert.deepEqual(projected.content, [
      { type: "thinking", thinking: "plan the command" },
      { type: "redacted_thinking" },
      { type: "text", text: "Running ls." },
    ]);
    assert.deepEqual(projected.additional_kwargs.reasoning, {
      type: "reasoning",
      id: "rs_1",
      summary: [{ type: "summary_text", text: "plan" }],
    });
    assert.equal(projected.additional_kwargs.gyshell_turn.replayable, false);
    assert.equal(projected.response_metadata.model_name, "m");
    const text = JSON.stringify(projected);
    for (const sentinel of [...OPAQUE, RAW]) assert.equal(text.includes(sentinel), false, sentinel);
    assert.equal(message.additional_kwargs.reasoning && (message.additional_kwargs.reasoning as any).encrypted_content, ENCRYPTED);
    assert.equal(output.messages.get("m2"), "plain string");
  });

  await runCase("primitives, dates and binary values pass through unchanged", () => {
    const date = new Date(5);
    const bytes = new Uint8Array([1, 2, 3]);
    for (const value of ["s", 1, 0, true, false, null, undefined]) {
      assert.equal(redactHistoryValue(value, STRIP), value);
    }
    const output = redactHistoryValue({ date, bytes, buffer: bytes.buffer }, STRIP) as any;
    assert.equal(output.date, date);
    assert.equal(output.bytes, bytes);
    assert.equal(output.buffer, bytes.buffer);
  });

  await runCase("a reference cycle is cut; an object referenced twice without a cycle is kept twice", () => {
    const shared = { type: "thinking", thinking: "shared", signature: SIGNATURE };
    const node: any = { name: "root", left: shared, right: [shared, shared] };
    node.self = node;
    node.right.push(node);
    const map = new Map<string, any>();
    map.set("loop", map);
    node.map = map;
    let output: any;
    assert.doesNotThrow(() => {
      output = redactHistoryValue(node, STRIP);
    });
    assert.equal(output.self, undefined);
    assert.equal(output.right[2], undefined);
    assert.deepEqual(output.left, { type: "thinking", thinking: "shared" });
    assert.deepEqual(output.right[0], { type: "thinking", thinking: "shared" });
    assert.deepEqual(output.right[1], { type: "thinking", thinking: "shared" });
    assert.ok(output.map instanceof Map);
    assert.equal(output.map.get("loop"), undefined);
    assert.doesNotThrow(() => JSON.stringify(output));
    // a cycle through a reasoning_details entry also terminates
    const entry: any = { type: "reasoning.text", text: "t" };
    entry.back = { entry };
    const details = redactHistoryValue({ reasoning_details: [entry] }, STRIP) as any;
    assert.equal(details.reasoning_details[0].text, "t");
    assert.doesNotThrow(() => JSON.stringify(details));
  });

  await runCase("very deep nesting is projected at every depth", () => {
    let value: any = { type: "thinking", thinking: "bottom", signature: SIGNATURE };
    for (let depth = 0; depth < 400; depth += 1) {
      value = depth % 3 === 0 ? [value] : depth % 3 === 1 ? { inner: value } : new Map([["k", value]]);
    }
    const output = redactHistoryValue(value, STRIP);
    let cursor: any = output;
    for (let depth = 399; depth >= 0; depth -= 1) {
      cursor = depth % 3 === 0 ? cursor[0] : depth % 3 === 1 ? cursor.inner : cursor.get("k");
    }
    assert.deepEqual(cursor, { type: "thinking", thinking: "bottom" });
  });

  await runCase("random trees: no opaque value survives, every readable value survives, redacting twice changes nothing (seeded)", () => {
    let totalReadable = 0;
    let totalRawReadable = 0;
    for (const seed of [3, 17, 101, 9001]) {
      const random = mulberry32(seed);
      let readableCount = 0;
      let rawReadableCount = 0;
      const readable = (insideRaw: boolean): string => {
        if (insideRaw) rawReadableCount += 1;
        else readableCount += 1;
        return `READABLE-${insideRaw ? "RAW" : "TOP"}`;
      };
      const leaf = (insideRaw: boolean): unknown => {
        switch (Math.floor(random() * 11)) {
          case 0:
            return { type: "reasoning", id: "rs", summary: [{ type: "summary_text", text: readable(insideRaw) }], encrypted_content: ENCRYPTED };
          case 1:
            return { type: "thinking", thinking: readable(insideRaw), signature: SIGNATURE };
          case 2:
            return { type: "signature_delta", signature: SIGNATURE };
          case 3:
            return { type: "redacted_thinking", data: REDACTED_DATA };
          case 4:
            return {
              reasoning_details: [
                { type: "reasoning.text", text: readable(insideRaw), signature: SIGNATURE },
                { type: "reasoning.encrypted", data: DETAIL_DATA },
                { type: "reasoning.summary", summary: readable(insideRaw), data: DETAIL_DATA },
              ],
            };
          case 5:
            return { reasoning_content: readable(insideRaw) };
          case 6:
            return readable(insideRaw);
          case 7:
            return {
              type: "reasoning",
              reasoning: readable(insideRaw),
              signature: SIGNATURE,
              extras: { data: DETAIL_DATA, nested: [{ signature: SIGNATURE }] },
            };
          case 8:
            return { type: "web_search_result", title: readable(insideRaw), encrypted_content: ENCRYPTED };
          case 9:
            return { text: readable(insideRaw), thoughtSignature: SIGNATURE };
          default:
            return random() < 0.5 ? 42 : null;
        }
      };
      const tree = (depth: number, insideRaw: boolean): unknown => {
        if (depth === 0 || random() < 0.2) return leaf(insideRaw);
        const width = 1 + Math.floor(random() * 3);
        const children = Array.from({ length: width }, () => tree(depth - 1, insideRaw));
        switch (Math.floor(random() * 4)) {
          case 0:
            return children;
          case 1:
            return new Map(children.map((child, index) => [`k${index}`, child]));
          case 2: {
            const object: Record<string, unknown> = {};
            children.forEach((child, index) => (object[`f${index}`] = child));
            if (!insideRaw && random() < 0.3) object[RAW_RESPONSE_KEY] = tree(depth - 1, true);
            return object;
          }
          default:
            return { additional_kwargs: { payload: children } };
        }
      };
      const input = tree(7, false);
      assert.ok(readableCount > 0, `seed ${seed}: the tree holds readable material`);
      totalReadable += readableCount;
      totalRawReadable += rawReadableCount;
      const serialize = (value: unknown): string =>
        JSON.stringify(value, (_key, entry) => (entry instanceof Map ? { __map: Array.from(entry) } : entry));
      const before = serialize(input);
      for (const options of [STRIP, KEEP]) {
        const output = redactHistoryValue(input, options);
        const text = serialize(output);
        for (const sentinel of OPAQUE) assert.equal(text.includes(sentinel), false, `seed ${seed} ${sentinel}`);
        assert.equal(occurrences(text, "READABLE-TOP"), readableCount, `seed ${seed} readable`);
        assert.equal(occurrences(text, "READABLE-RAW"), options.keepRawResponse ? rawReadableCount : 0, `seed ${seed} raw`);
        assert.equal(serialize(redactHistoryValue(output, options)), text, `seed ${seed} idempotent`);
      }
      assert.equal(serialize(input), before, `seed ${seed} input unchanged`);
    }
    // the generated trees must actually exercise both kinds of material
    assert.ok(totalReadable > 20 && totalRawReadable > 5, `${totalReadable}/${totalRawReadable}`);
  });
};

run()
  .then(() => process.exit(0))
  .catch((error) => {
    process.stderr.write(`${error?.stack || error}\n`);
    process.exit(1);
  });
