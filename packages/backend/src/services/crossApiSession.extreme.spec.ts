import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import {
  SystemMessage,
  mapChatMessagesToStoredMessages,
} from "@langchain/core/messages";
import { AgentService_v2 } from "./AgentService_v2";
import { GYSHELL_BASE_SYSTEM_MARKER } from "./AgentHelper/prompts";
import { ChatHistoryService } from "./ChatHistoryService";
import { PassChatTempExportService } from "./PassChatTempExportService";
import { UIHistoryService } from "./UIHistoryService";
import { HistorySqliteStore } from "./history/HistorySqliteStore";
import type { ModelCallSpan } from "./model/callGate";
import { createProfileModelGate } from "./model/profileGate";
import { GY_TURN_META_KEY, validateTurnMeta } from "./model/turnMeta";

// One conversation served by different API types in turn: the real agent (AgentService_v2 over a real SQLite store)
// with the real Anthropic Messages, OpenAI Responses and OpenAI Chat (DeepSeek dialect) adapters and their client
// libraries, against one local HTTP server that speaks all three. The session switches Anthropic -> Responses ->
// Chat -> another Anthropic model -> back to each first target, then a tool is turned off and Anthropic and Chat
// are served again. Every request must carry the whole conversation in its own API form (tool pairs, the memory
// messages and a mid-chat system message in place), native material must reach only the model that produced it
// (the gate reports why the rest is skipped), and a returning target gets its own material back while the request
// prefix it was produced for still holds.

const CASE_TIMEOUT_MS = 60000;

const runCase = async (
  name: string,
  fn: () => Promise<void> | void,
): Promise<void> => {
  let timer: NodeJS.Timeout | undefined;
  const hang = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () =>
        reject(
          new assert.AssertionError({
            message: `${name}: an operation never settled within ${CASE_TIMEOUT_MS} ms`,
          }),
        ),
      CASE_TIMEOUT_MS,
    );
  });
  try {
    await Promise.race([Promise.resolve().then(fn), hang]);
  } finally {
    clearTimeout(timer);
  }
  log(`PASS ${name}`);
};

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "gyshell-cross-api-"));
process.on("exit", () => fs.rmSync(tempRoot, { recursive: true, force: true }));

const warnings: string[] = [];
console.warn = (...args: unknown[]) => {
  warnings.push(
    args.map((arg) => (arg instanceof Error ? arg.message : String(arg))).join(" "),
  );
};
// the agent logs every run step; this spec reports only its own results
const log = console.log.bind(console);
console.log = () => {};
console.info = () => {};
console.debug = () => {};

// ---------------------------------------------------------------------------------------------------------------
// the models: label -> API and model name. Every native value a model streams names its label and call number, so a
// request that carries material of another model (or of another call) is visible in its body.

type Api = "anthropic" | "responses" | "chat";
type Label = "A" | "B" | "R" | "C";

const MODELS: Record<Label, { api: Api; model: string }> = {
  A: { api: "anthropic", model: "claude-haiku-4-5" },
  B: { api: "anthropic", model: "claude-haiku-5-5" },
  R: { api: "responses", model: "gpt-5-nano" },
  C: { api: "chat", model: "deepseek-v4.1-flash" },
};
const labelOfModel = (model: unknown): Label => {
  const found = (Object.keys(MODELS) as Label[]).find(
    (label) => MODELS[label].model === model,
  );
  assert.ok(found, `request for an unknown model ${String(model)}`);
  return found;
};

/** every native sentinel of every model: the ones a request may carry are checked one by one */
const NATIVE_SENTINEL = /\b(?:THINK|SIG|ENC|SUM|RC)-[ABRC]\d+\b/g;

const MEMORY_1 = "MEMORY-1: the user is testing endpoint switches.";
const MEMORY_2 = "MEMORY-2: the user prefers one-word answers.";
const MID_CHAT_NOTE = "MID-CHAT-NOTE: kept from an older session.";

// ---------------------------------------------------------------------------------------------------------------
// one local server for the three APIs. Each request takes the next planned reply ("call" = one wait call the tool
// rejects at once, "answer" = a final text); an unplanned request gets a 500 and is recorded as such.

type Reply = "call" | "answer";

interface Exchange {
  readonly index: number;
  readonly api: Api;
  readonly label: Label;
  /** call number of this model (1-based) */
  readonly k: number;
  readonly reply: Reply | "unplanned";
  readonly raw: string;
  readonly body: any;
  /** the credential the request carried (Anthropic x-api-key, otherwise the bearer token) */
  readonly credential: string;
}

const apiOfPath = (url: string): Api | null => {
  if (url.endsWith("/v1/messages")) return "anthropic";
  if (url.endsWith("/v1/responses")) return "responses";
  if (url.endsWith("/v1/chat/completions")) return "chat";
  return null;
};

function anthropicEvents(label: Label, k: number, reply: Reply, model: string) {
  const tag = `${label}${k}`;
  const events: Array<Record<string, unknown>> = [
    {
      type: "message_start",
      message: {
        id: `msg_${tag}`,
        type: "message",
        role: "assistant",
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 50, output_tokens: 1 },
      },
    },
    {
      type: "content_block_start",
      index: 0,
      content_block: { type: "thinking", thinking: "", signature: "" },
    },
    {
      type: "content_block_delta",
      index: 0,
      delta: { type: "thinking_delta", thinking: `THINK-${tag}` },
    },
    {
      type: "content_block_delta",
      index: 0,
      delta: { type: "signature_delta", signature: `SIG-${tag}` },
    },
    { type: "content_block_stop", index: 0 },
    {
      type: "content_block_start",
      index: 1,
      content_block: { type: "text", text: "" },
    },
    {
      type: "content_block_delta",
      index: 1,
      delta: {
        type: "text_delta",
        text: reply === "call" ? `CALLING-${tag}.` : `ANSWER-${tag}`,
      },
    },
    { type: "content_block_stop", index: 1 },
  ];
  if (reply === "call") {
    events.push(
      {
        type: "content_block_start",
        index: 2,
        content_block: { type: "tool_use", id: `toolu_${tag}`, name: "wait", input: {} },
      },
      {
        type: "content_block_delta",
        index: 2,
        delta: { type: "input_json_delta", partial_json: '{"seconds":1}' },
      },
      { type: "content_block_stop", index: 2 },
    );
  }
  events.push(
    {
      type: "message_delta",
      delta: { stop_reason: reply === "call" ? "tool_use" : "end_turn", stop_sequence: null },
      usage: { output_tokens: 20 },
    },
    { type: "message_stop" },
  );
  return events;
}

function responsesEvents(label: Label, k: number, reply: Reply, model: string) {
  const tag = `${label}${k}`;
  const events: Array<Record<string, any>> = [];
  const output: Array<Record<string, any>> = [];
  const response = (status: string, out: unknown[]) => ({
    id: `resp_${tag}`,
    object: "response",
    model,
    status,
    output: out,
    error: null,
    incomplete_details: null,
    usage: null,
  });
  events.push({ type: "response.created", response: response("in_progress", []) });
  events.push({ type: "response.in_progress", response: response("in_progress", []) });
  const summary = `SUM-${tag}`;
  const reasoning = {
    id: `rs_${tag}`,
    type: "reasoning",
    summary: [{ type: "summary_text", text: summary }],
    encrypted_content: `ENC-${tag}`,
    status: "completed",
  };
  const ri = { item_id: reasoning.id, output_index: 0, summary_index: 0 };
  events.push({
    type: "response.output_item.added",
    output_index: 0,
    item: { id: reasoning.id, type: "reasoning", summary: [], status: "in_progress" },
  });
  events.push({ type: "response.reasoning_summary_part.added", ...ri, part: { type: "summary_text", text: "" } });
  events.push({ type: "response.reasoning_summary_text.delta", ...ri, delta: summary });
  events.push({ type: "response.reasoning_summary_text.done", ...ri, text: summary });
  events.push({ type: "response.reasoning_summary_part.done", ...ri, part: { type: "summary_text", text: summary } });
  events.push({ type: "response.output_item.done", output_index: 0, item: reasoning });
  output.push(reasoning);
  const text = reply === "call" ? `CALLING-${tag}.` : `ANSWER-${tag}`;
  const message = {
    id: `msg_${tag}`,
    type: "message",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  };
  const mi = { item_id: message.id, output_index: 1, content_index: 0 };
  events.push({
    type: "response.output_item.added",
    output_index: 1,
    item: { ...message, status: "in_progress", content: [] },
  });
  events.push({ type: "response.content_part.added", ...mi, part: { type: "output_text", text: "", annotations: [] } });
  events.push({ type: "response.output_text.delta", ...mi, delta: text });
  events.push({ type: "response.output_text.done", ...mi, text });
  events.push({ type: "response.content_part.done", ...mi, part: { type: "output_text", text, annotations: [] } });
  events.push({ type: "response.output_item.done", output_index: 1, item: message });
  output.push(message);
  if (reply === "call") {
    const call = {
      id: `fc_${tag}`,
      type: "function_call",
      call_id: `call_${tag}`,
      name: "wait",
      arguments: '{"seconds":1}',
      status: "completed",
    };
    events.push({ type: "response.output_item.added", output_index: 2, item: { ...call, arguments: "", status: "in_progress" } });
    events.push({ type: "response.function_call_arguments.delta", item_id: call.id, output_index: 2, delta: call.arguments });
    events.push({ type: "response.function_call_arguments.done", item_id: call.id, output_index: 2, arguments: call.arguments });
    events.push({ type: "response.output_item.done", output_index: 2, item: call });
    output.push(call);
  }
  events.push({
    type: "response.completed",
    response: {
      ...response("completed", output),
      usage: {
        input_tokens: 60,
        input_tokens_details: { cached_tokens: 0 },
        output_tokens: 40,
        output_tokens_details: { reasoning_tokens: 16 },
        total_tokens: 100,
      },
    },
  });
  return events.map((event, sequence): Record<string, any> => ({ ...event, sequence_number: sequence }));
}

function chatChunks(label: Label, k: number, reply: Reply, model: string) {
  const tag = `${label}${k}`;
  const chunk = (delta: Record<string, unknown>, finish: string | null = null) => ({
    id: `chatcmpl-${tag}`,
    object: "chat.completion.chunk",
    created: 1,
    model,
    choices: [{ index: 0, delta, finish_reason: finish }],
  });
  const chunks: Array<Record<string, unknown>> = [
    chunk({ role: "assistant", content: "", reasoning_content: `RC-${tag}` }),
    chunk({ content: reply === "call" ? `CALLING-${tag}.` : `ANSWER-${tag}` }),
  ];
  if (reply === "call") {
    chunks.push(
      chunk({
        tool_calls: [
          {
            index: 0,
            id: `call_${tag}`,
            type: "function",
            function: { name: "wait", arguments: '{"seconds":1}' },
          },
        ],
      }),
    );
  }
  chunks.push(chunk({}, reply === "call" ? "tool_calls" : "stop"));
  return chunks;
}

interface Server {
  readonly baseUrl: string;
  readonly exchanges: Exchange[];
  plan: (...replies: Reply[]) => void;
  pending: () => number;
  close: () => Promise<void>;
}

async function startServer(): Promise<Server> {
  const exchanges: Exchange[] = [];
  const queue: Reply[] = [];
  const calls: Record<Label, number> = { A: 0, B: 0, R: 0, C: 0 };
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (part) => (raw += part));
    req.on("end", () => {
      const api = apiOfPath(req.url ?? "");
      let body: any = null;
      try {
        body = raw ? JSON.parse(raw) : null;
      } catch {
        body = null;
      }
      const label = api && body ? labelOfModel(body.model) : null;
      const header = api === "anthropic" ? req.headers["x-api-key"] : req.headers.authorization;
      const credential = String(header ?? "").replace(/^Bearer /, "");
      const reply = queue.shift();
      if (!api || !label || !reply || MODELS[label].api !== api || body.stream !== true) {
        exchanges.push({
          index: exchanges.length,
          api: api ?? "chat",
          label: label ?? "C",
          k: 0,
          reply: "unplanned",
          raw,
          body,
          credential,
        });
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: `unplanned request ${req.url}` } }));
        return;
      }
      calls[label] += 1;
      const k = calls[label];
      exchanges.push({ index: exchanges.length, api, label, k, reply, raw, body, credential });
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (api === "anthropic") {
        for (const event of anthropicEvents(label, k, reply, body.model)) {
          res.write(`event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`);
        }
        res.end();
      } else if (api === "responses") {
        for (const event of responsesEvents(label, k, reply, body.model)) {
          res.write(`event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`);
        }
        res.end();
      } else {
        for (const event of chatChunks(label, k, reply, body.model)) res.write(`data: ${JSON.stringify(event)}\n\n`);
        res.end("data: [DONE]\n\n");
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  return {
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    exchanges,
    plan: (...replies) => queue.push(...replies),
    pending: () => queue.length,
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// API-neutral views. A request and the stored conversation are both read as one ordered list of items (system prompt,
// memory, inputs, answer texts, tool calls and results, the mid-chat system message); a request must be exactly the
// stored conversation up to the answer it produced. Native material is read separately, per assistant turn.

const classifyText = (text: unknown): string | null => {
  if (typeof text !== "string" || text.trim().length === 0) return null;
  if (text.includes(GYSHELL_BASE_SYSTEM_MARKER)) return "system-prompt";
  if (text.startsWith("GLOBAL_MEMORY_MD")) {
    if (text.includes("MEMORY-2")) return "memory:2";
    if (text.includes("MEMORY-1")) return "memory:1";
    return "memory:?";
  }
  if (text.includes("MID-CHAT-NOTE")) return "mid-system";
  const input = /INPUT-(\d+)/.exec(text);
  if (input) return `input:${input[1]}`;
  const answer = /(?:CALLING|ANSWER)-([ABRC]\d+)/.exec(text);
  if (answer) return `text:${answer[1]}`;
  return `other:${text.slice(0, 60)}`;
};

const textsOf = (content: unknown): unknown[] => {
  if (typeof content === "string") return [content];
  if (!Array.isArray(content)) return [];
  return content.map((part: any) => (typeof part === "string" ? part : part?.text));
};

class Skeleton {
  readonly items: string[] = [];
  text(value: unknown): void {
    const item = classifyText(value);
    if (item && this.items[this.items.length - 1] !== item) this.items.push(item);
  }
  add(item: string): void {
    this.items.push(item);
  }
}

/** the answer token (A1, R2, ...) named by an assistant turn's text */
const tokenOf = (texts: unknown[]): string | null => {
  for (const text of texts) {
    const match = typeof text === "string" ? /(?:CALLING|ANSWER)-([ABRC]\d+)/.exec(text) : null;
    if (match) return match[1];
  }
  return null;
};

interface AssistantTurn {
  /** answer token of the turn, null for a turn without text */
  readonly token: string | null;
  /** native material carried by the turn, as the request sends it */
  readonly native: string[];
  /** the native material is placed before the turn's text and calls */
  readonly nativeFirst: boolean;
}

interface RequestView {
  readonly items: string[];
  readonly assistants: AssistantTurn[];
  readonly tools: string[];
  /** wire role of the element that carries the mid-chat system message, the memory messages */
  readonly midSystemRole: string[];
  readonly memoryRole: string[];
  /** every tool call is answered by its result right after it, in the API's own form */
  readonly pairsOk: boolean;
}

function anthropicView(body: any): RequestView {
  const skeleton = new Skeleton();
  const assistants: AssistantTurn[] = [];
  const midSystemRole: string[] = [];
  const memoryRole: string[] = [];
  const system = body.system;
  for (const text of typeof system === "string" ? [system] : Array.isArray(system) ? system.map((b: any) => b?.text) : []) {
    skeleton.text(text);
  }
  let pairsOk = true;
  const messages: any[] = body.messages ?? [];
  messages.forEach((message, index) => {
    const blocks: any[] = typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content;
    const native: string[] = [];
    let nativeFirst = true;
    let seenOther = false;
    for (const block of blocks) {
      if (block.type === "thinking" || block.type === "redacted_thinking") {
        native.push(block.type === "thinking" ? `${block.signature}|${block.thinking}` : "redacted");
        if (seenOther) nativeFirst = false;
        continue;
      }
      seenOther = true;
      if (block.type === "text") {
        const item = classifyText(block.text);
        if (item === "mid-system") midSystemRole.push(`${message.role}:${block.text.startsWith("<system-message>") ? "wrapped" : "plain"}`);
        if (item?.startsWith("memory:")) memoryRole.push(message.role);
        skeleton.text(block.text);
      } else if (block.type === "tool_use") {
        skeleton.add(`call:${block.id}`);
      } else if (block.type === "tool_result") {
        skeleton.add(`result:${block.tool_use_id}`);
      } else {
        skeleton.add(`block:${block.type}`);
      }
    }
    if (message.role === "system") midSystemRole.push("system:native");
    if (message.role === "assistant") {
      assistants.push({ token: tokenOf(blocks.map((b) => b?.text)), native, nativeFirst });
      const calls = blocks.filter((b) => b.type === "tool_use").map((b) => b.id);
      if (calls.length > 0) {
        const next = messages[index + 1];
        const results = next?.role === "user" && Array.isArray(next.content)
          ? next.content.slice(0, calls.length).map((b: any) => (b?.type === "tool_result" ? b.tool_use_id : null))
          : [];
        if (JSON.stringify(results) !== JSON.stringify(calls)) pairsOk = false;
      }
    }
  });
  return {
    items: skeleton.items,
    assistants,
    tools: (body.tools ?? []).map((tool: any) => tool.name),
    midSystemRole,
    memoryRole,
    pairsOk,
  };
}

function responsesView(body: any): RequestView {
  const skeleton = new Skeleton();
  const assistants: AssistantTurn[] = [];
  const midSystemRole: string[] = [];
  const memoryRole: string[] = [];
  if (typeof body.instructions === "string") skeleton.text(body.instructions);
  const input: any[] = body.input ?? [];
  const isAssistantItem = (item: any) =>
    item?.type === "reasoning" || item?.type === "function_call" || (item?.role === "assistant" && (item.type === "message" || item.type === undefined));
  let pairsOk = true;
  let index = 0;
  while (index < input.length) {
    const item = input[index];
    if (!isAssistantItem(item)) {
      if (item.type === "function_call_output") {
        skeleton.add(`result:${item.call_id}`);
      } else if (item.type === "message" || (item.type === undefined && item.role)) {
        for (const text of textsOf(item.content)) {
          const kind = classifyText(text);
          if (kind === "mid-system") midSystemRole.push(item.role);
          if (kind?.startsWith("memory:")) memoryRole.push(item.role);
          skeleton.text(text);
        }
      } else {
        skeleton.add(`item:${item.type}`);
      }
      index += 1;
      continue;
    }
    // one assistant turn: the maximal run of reasoning, assistant message and function_call items
    const group: any[] = [];
    while (index < input.length && isAssistantItem(input[index])) group.push(input[(index += 1) - 1]);
    const native: string[] = [];
    let nativeFirst = true;
    let seenOther = false;
    const texts: unknown[] = [];
    const calls: string[] = [];
    for (const member of group) {
      if (member.type === "reasoning") {
        native.push(`${member.encrypted_content}|${(member.summary ?? []).map((part: any) => part.text).join("")}`);
        if (seenOther) nativeFirst = false;
        continue;
      }
      seenOther = true;
      if (member.type === "function_call") {
        calls.push(member.call_id);
        skeleton.add(`call:${member.call_id}`);
      } else {
        for (const text of textsOf(member.content)) {
          texts.push(text);
          skeleton.text(text);
        }
      }
    }
    assistants.push({ token: tokenOf(texts), native, nativeFirst });
    const outputs = input.slice(index, index + calls.length).map((next: any) => (next?.type === "function_call_output" ? next.call_id : null));
    if (JSON.stringify(outputs) !== JSON.stringify(calls)) pairsOk = false;
  }
  return {
    items: skeleton.items,
    assistants,
    tools: (body.tools ?? []).map((tool: any) => tool.name),
    midSystemRole,
    memoryRole,
    pairsOk,
  };
}

function chatView(body: any): RequestView {
  const skeleton = new Skeleton();
  const assistants: AssistantTurn[] = [];
  const midSystemRole: string[] = [];
  const memoryRole: string[] = [];
  let pairsOk = true;
  const messages: any[] = body.messages ?? [];
  messages.forEach((message, index) => {
    if (message.role === "tool") {
      skeleton.add(`result:${message.tool_call_id}`);
      return;
    }
    const texts = textsOf(message.content);
    for (const text of texts) {
      const kind = classifyText(text);
      if (kind === "mid-system") midSystemRole.push(message.role);
      if (kind?.startsWith("memory:")) memoryRole.push(message.role);
      skeleton.text(text);
    }
    if (message.role !== "assistant") return;
    const calls: string[] = (message.tool_calls ?? []).map((call: any) => call.id);
    for (const id of calls) skeleton.add(`call:${id}`);
    const native = "reasoning_content" in message ? [String(message.reasoning_content)] : [];
    assistants.push({ token: tokenOf(texts), native, nativeFirst: true });
    if (calls.length > 0) {
      const results = messages.slice(index + 1, index + 1 + calls.length).map((next: any) => (next?.role === "tool" ? next.tool_call_id : null));
      if (JSON.stringify(results) !== JSON.stringify(calls)) pairsOk = false;
    }
  });
  return {
    items: skeleton.items,
    assistants,
    tools: (body.tools ?? []).map((tool: any) => tool.function?.name),
    midSystemRole,
    memoryRole,
    pairsOk,
  };
}

const viewOf = (exchange: Exchange): RequestView =>
  exchange.api === "anthropic" ? anthropicView(exchange.body) : exchange.api === "responses" ? responsesView(exchange.body) : chatView(exchange.body);

/** The stored conversation as items, and where each assistant answer starts. */
function storedView(records: Array<{ id: string; type: string; data: any }>) {
  const skeleton = new Skeleton();
  const answers: Array<{ id: string; start: number; data: any }> = [];
  for (const record of records) {
    const data = record.data?.data ?? {};
    if (record.type === "tool") {
      skeleton.add(`result:${data.tool_call_id}`);
      continue;
    }
    if (record.type === "ai") answers.push({ id: record.id, start: skeleton.items.length, data });
    for (const text of textsOf(data.content)) skeleton.text(text);
    if (record.type === "ai") for (const call of data.tool_calls ?? []) skeleton.add(`call:${call.id}`);
  }
  return { items: skeleton.items, answers };
}

/** The native material a target's own replay sends for an answer token, in the view's form. */
const nativeOf = (api: Api, token: string): string =>
  api === "anthropic" ? `SIG-${token}|THINK-${token}` : api === "responses" ? `ENC-${token}|SUM-${token}` : `RC-${token}`;
const sentinelsOf = (api: Api, token: string): string[] =>
  api === "anthropic" ? [`SIG-${token}`, `THINK-${token}`] : api === "responses" ? [`ENC-${token}`, `SUM-${token}`] : [`RC-${token}`];

// ---------------------------------------------------------------------------------------------------------------
// the agent stack

const LABELS = Object.keys(MODELS) as Label[];
const PROFILE: Record<Label, string> = { A: "p-a", B: "p-b", R: "p-r", C: "p-c" };
const SESSION = "cross-api-session";
const API_TYPE: Record<Api, string> = {
  anthropic: "anthropic-messages",
  responses: "openai-responses",
  chat: "openai-chat",
};
const SIDECAR_KIND: Record<Api, string> = {
  anthropic: "anthropic.thinking",
  responses: "openai-responses.items",
  chat: "chat.dialect-reasoning",
};

/** the key of every configured model: it must reach the server's auth header and nothing else */
const API_KEY = "sk-local-CREDENTIAL-SENTINEL";

const definitionOf = (label: Label, baseUrl: string) => {
  const base = {
    id: `m-${label}`,
    name: `model ${label}`,
    model: MODELS[label].model,
    apiKey: API_KEY,
    baseUrl,
    maxTokens: 128000,
    maxOutputTokens: 4000,
  };
  switch (label) {
    case "A":
      // thinking turned on by a request parameter, as a user configures it for Claude 4.x
      return { ...base, apiType: "anthropic-messages", requestParameters: { thinking: { type: "enabled", budget_tokens: 1024 } } };
    case "B":
      return { ...base, apiType: "anthropic-messages" };
    case "R":
      // a reasoning model that cannot turn thinking off (no off level): encrypted reasoning is requested and replayed
      return {
        ...base,
        apiType: "openai-responses",
        reasoning: { efforts: { low: "low", medium: "medium", high: "high" }, defaultEffort: "medium" },
        capabilities: { nativeReasoningReplay: "allowed" },
      };
    case "C":
      // the DeepSeek dialect on a custom URL; the model offers an off level
      return {
        ...base,
        apiType: "openai-chat",
        dialect: "deepseek",
        reasoning: { efforts: { off: null, high: "high" }, defaultEffort: "high" },
      };
  }
};

const FLAGS_OFF = {
  runtimeThinkingCorrectionEnabled: false,
  loopGuardEnabled: false,
  taskFinishGuardEnabled: false,
  firstTurnThinkingModelEnabled: false,
  execCommandActionModelEnabled: false,
  writeStdinActionModelEnabled: false,
};

void runCase("one session served by Anthropic, Responses and Chat in turn keeps its whole context", async () => {
  const server = await startServer();
  const dir = fs.mkdtempSync(path.join(tempRoot, "stack-"));
  const store = new HistorySqliteStore({ filePath: path.join(dir, "history.sqlite3") });
  try {
    const chatHistory = new ChatHistoryService({ store });
    const uiHistory = new UIHistoryService({ store });
    const memory = { content: MEMORY_1 };
    const agent = new AgentService_v2(
      { setRawEventPublisher: () => {}, getAllTerminals: () => [], getRecentOutput: () => "" } as any,
      {} as any,
      { getActiveTools: () => [], isMcpToolName: () => false } as any,
      {
        reload: async () => {},
        getEnabledSkills: async () => [],
        readSkillContentByName: async () => {
          throw new Error("skill lookup should not run");
        },
      } as any,
      {
        getMemorySnapshot: async () => ({ enabled: true, filePath: path.join(dir, "MEMORY.md"), content: memory.content }),
      } as any,
      uiHistory,
      chatHistory,
    );
    (agent as any).core.fallbackExports.exportService = new PassChatTempExportService({
      baseDir: path.join(dir, "fallback-compaction-history"),
      maxFiles: null,
      groupBySession: true,
    });
    const definitions = LABELS.map((label) => definitionOf(label, server.baseUrl));
    const settingsWith = (builtIn: Record<string, boolean>) => ({
      memory: { enabled: true },
      agentSettings: { activeProfileId: PROFILE.A },
      debugMode: false,
      tools: { builtIn },
      models: {
        items: definitions,
        profiles: LABELS.map((label) => ({ id: PROFILE[label], name: `profile ${label}`, globalModelId: `m-${label}` })),
      },
    });
    agent.updateSettings(settingsWith({}) as any);

    // The gate the agent builds for a profile, built by the same function with the span hook the agent leaves unset:
    // each call's span reports which offered sidecars were sent and why the others were skipped.
    const spans: ModelCallSpan[] = [];
    const { modelBindings } = (agent as any).core;
    const buildBinding = modelBindings.buildModelBindingFromProfileId.bind(modelBindings);
    modelBindings.buildModelBindingFromProfileId = (profileId: string) => {
      const built = buildBinding(profileId);
      if (!built.binding) return built;
      const settings = (agent as any).core.settings.current;
      const profile = settings.models.profiles.find((item: any) => item.id === profileId);
      const { gate } = createProfileModelGate(profile, settings.models.items, { onSpan: (span) => spans.push(span) });
      return { binding: { ...built.binding, gate } };
    };

    const errors: string[] = [];
    agent.setEventPublisher((sessionId: string, event: any) => {
      if (event?.type === "error" || event?.type === "run_error") {
        errors.push(String(event?.message ?? event?.error ?? JSON.stringify(event)).slice(0, 300));
      }
      uiHistory.recordEvent(sessionId, event);
    });

    const run = async (label: Label, input: string, replies: Reply[]) => {
      server.plan(...replies);
      const mark = { exchanges: server.exchanges.length, errors: errors.length };
      try {
        await agent.run(
          { sessionId: SESSION, lockedProfileId: PROFILE[label], lockedExperimentalFlags: FLAGS_OFF, metadata: {} } as any,
          input,
          new AbortController().signal,
        );
      } catch (error) {
        assert.fail(`${input}: the run threw ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`);
      }
      assert.deepEqual(errors.slice(mark.errors), [], `${input}: the run reported no error`);
      assert.equal(server.pending(), 0, `${input}: every planned reply was requested`);
      assert.deepEqual(
        server.exchanges.slice(mark.exchanges).map((exchange) => `${exchange.label}:${exchange.reply}`),
        replies.map((reply) => `${label}:${reply}`),
        `${input}: the run called model ${label} only, once per planned reply`,
      );
    };
    const sidecarCount = () => store.loadNativeSidecars(SESSION).records.length;

    const CALL = "CALL_WAIT: call the wait tool once with seconds 1, then answer.";
    await run("A", `INPUT-1 ${CALL}`, ["call", "answer"]);
    // a mid-chat system message, as an upgraded older session keeps it (history v2 preserves such rows)
    const session = chatHistory.loadSession(SESSION);
    assert.ok(session, "the first run stored the session");
    const [midStored] = mapChatMessagesToStoredMessages([
      new SystemMessage({ content: MID_CHAT_NOTE, additional_kwargs: { _gyshellMessageId: "legacy-mid-system" } }),
    ]);
    session.messages.set("legacy-mid-system", midStored as any);
    const beforeRewrite = sidecarCount();
    chatHistory.saveSession(session);
    assert.equal(sidecarCount(), beforeRewrite, "rewriting the session with one more row keeps every sidecar");

    await run("R", `INPUT-2 ${CALL}`, ["call", "answer"]);
    await run("C", `INPUT-3 ${CALL}`, ["call", "answer"]);
    memory.content = MEMORY_2;
    await run("B", "INPUT-4: answer in one word.", ["answer"]);
    await run("A", "INPUT-5: answer in one word.", ["answer"]);
    await run("R", "INPUT-6: answer in one word.", ["answer"]);
    await run("C", "INPUT-7: answer in one word.", ["answer"]);
    // the user turns built-in tools off: every later request has another tool list, so another request prefix
    agent.updateSettings(settingsWith({ create_or_edit: false }) as any);
    await run("A", "INPUT-8: answer in one word.", ["answer"]);
    await run("C", "INPUT-9: answer in one word.", ["answer"]);

    const exchanges = server.exchanges;
    assert.deepEqual(
      exchanges.map((exchange) => `${exchange.label}${exchange.k}`),
      ["A1", "A2", "R1", "R2", "C1", "C2", "B1", "A3", "R3", "C3", "A4", "C4"],
      "the planned requests, in order",
    );

    // ---- the stored conversation: every answer committed with the identity of the model that served it ----
    const stored = store.loadChatSession(SESSION);
    assert.ok(stored);
    const conversation = storedView(stored.messages as any);
    assert.equal(conversation.answers.length, exchanges.length, "one stored answer per request");
    const records = store.loadNativeSidecars(SESSION).records;
    conversation.answers.forEach((answer, index) => {
      const exchange = exchanges[index];
      const checked = validateTurnMeta(answer.data.additional_kwargs?.[GY_TURN_META_KEY]);
      assert.ok(checked.ok, `answer ${index}: turn metadata is valid`);
      const meta = checked.meta;
      assert.equal(meta.provenance.api, API_TYPE[exchange.api], `answer ${index}: served by ${exchange.api}`);
      assert.equal(meta.provenance.model, MODELS[exchange.label].model, `answer ${index}: served by model ${exchange.label}`);
      const own = records.filter((record) => record.messageId === answer.id);
      assert.deepEqual(own.map((record) => record.kind), [SIDECAR_KIND[exchange.api]], `answer ${index}: one sidecar of its API`);
      assert.deepEqual((meta.nativeRefs ?? []).map((ref) => ref.sidecarId), own.map((record) => record.sidecarId), `answer ${index}: referenced`);
      assert.equal(tokenOf(textsOf(answer.data.content)), `${exchange.label}${exchange.k}`, `answer ${index}: the text of its reply`);
    });
    assert.equal(records.length, exchanges.length, "no sidecar without its answer");
    const items = conversation.items;
    assert.equal(items.filter((item) => item === "mid-system").length, 1, "one mid-chat system message");
    assert.ok(items.indexOf("mid-system") > items.indexOf("text:A2") && items.indexOf("mid-system") < items.indexOf("input:2"), "the mid-chat system message sits between the first two runs");
    assert.ok(items.indexOf("memory:1") < items.indexOf("input:1"), "the first memory precedes the first input");
    assert.ok(items.indexOf("memory:2") > items.indexOf("text:C2") && items.indexOf("memory:2") < items.indexOf("input:4"), "the changed memory is a new message before input 4");
    assert.equal(items.filter((item) => item.startsWith("memory:")).length, 2, "memory is sent once per change");

    // the precondition of the prefix case: only the tool list changed between the two Anthropic returns
    const toolsBefore = viewOf(exchanges[7]).tools;
    const toolsAfter = viewOf(exchanges[10]).tools;
    // the create_or_edit switch covers write_file and edit_file
    const switched = ["write_file", "edit_file"];
    assert.ok(switched.every((name) => toolsBefore.includes(name)), `the tools were offered before: ${toolsBefore.join(",")}`);
    assert.deepEqual(toolsAfter, toolsBefore.filter((name) => !switched.includes(name)), "only those tools left the list");

    // ---- every request is the whole stored conversation up to its answer, in its own API form ----
    // the answer tokens whose native material the request must carry: the target's own, while its prefix holds
    const REPLAYED: string[][] = [[], ["A1"], [], ["R1"], [], ["C1"], [], ["A1", "A2"], ["R1", "R2"], ["C1", "C2"], [], ["C1", "C2", "C3"]];
    exchanges.forEach((exchange, index) => {
      const name = `request ${index} (${exchange.label}${exchange.k} on ${exchange.api})`;
      const view = viewOf(exchange);
      assert.deepEqual(view.items, items.slice(0, conversation.answers[index].start), `${name}: the whole conversation up to its answer`);
      assert.ok(view.pairsOk, `${name}: every tool call is followed by its result`);
      assert.ok(view.memoryRole.length > 0 && view.memoryRole.every((role) => role === "user"), `${name}: memory goes as user content`);
      if (index >= 2) {
        const expectedMid = exchange.api === "anthropic" ? "user:wrapped" : "system";
        assert.deepEqual(view.midSystemRole, [expectedMid], `${name}: the mid-chat system message keeps its place and role`);
      }
      // native material: only the target's own, on the turn that produced it, before that turn's text and calls
      const sentinels = [...new Set(exchange.raw.match(NATIVE_SENTINEL) ?? [])].sort();
      const expected = REPLAYED[index].flatMap((token) => sentinelsOf(exchange.api, token)).sort();
      assert.deepEqual(sentinels, expected, `${name}: native material in the body`);
      for (const turn of view.assistants) {
        assert.ok(turn.token, `${name}: every assistant turn carries its answer text`);
        const own = REPLAYED[index].includes(turn.token);
        const wanted = own ? [nativeOf(exchange.api, turn.token)] : exchange.api === "chat" ? [""] : [];
        assert.deepEqual(turn.native, wanted, `${name}: native material of turn ${turn.token}`);
        assert.ok(turn.nativeFirst, `${name}: native material leads turn ${turn.token}`);
      }
      assert.equal(view.assistants.length, index, `${name}: one assistant turn per earlier answer`);
    });

    // ---- the gate's account of each request: sidecars sent, and why the others were skipped ----
    const SKIPPED: Array<Record<string, number>> = [
      {},
      {},
      { kind: 2 },
      { kind: 2 },
      { kind: 4 },
      { kind: 4 },
      { replay_key: 2, kind: 4 },
      { replay_key: 1, kind: 4 },
      { kind: 6 },
      { kind: 7 },
      { prefix: 3, replay_key: 1, kind: 6 },
      { kind: 8 },
    ];
    const mainSpans = spans.filter((span) => span.operation === "stream" && span.callSite === "main_turn");
    assert.equal(mainSpans.length, exchanges.length, "one gate call per request");
    mainSpans.forEach((span, index) => {
      const exchange = exchanges[index];
      const name = `call ${index} (${exchange.label}${exchange.k})`;
      assert.equal(span.outcome, "completed", `${name}: completed`);
      assert.equal(span.apiType, API_TYPE[exchange.api], `${name}: API`);
      assert.equal(span.model, MODELS[exchange.label].model, `${name}: model`);
      const replay = span.replay ?? { injected: 0, skipped: {} };
      assert.deepEqual(
        { injected: replay.injected, skipped: replay.skipped },
        { injected: REPLAYED[index].length, skipped: SKIPPED[index] },
        `${name}: replay`,
      );
    });

    // ---- the credential: sent in the auth header of every request, and nowhere else ----
    assert.deepEqual(
      exchanges.map((exchange) => exchange.credential),
      exchanges.map(() => API_KEY),
      "control: every request authenticated with the configured key",
    );
    const leaks: string[] = [];
    const scan = (label: string, text: string) => {
      if (text.includes(API_KEY)) leaks.push(label);
    };
    exchanges.forEach((exchange, index) => scan(`request body ${index}`, exchange.raw));
    scan("stored conversation", JSON.stringify(store.loadChatSession(SESSION)));
    scan("stored sidecars", JSON.stringify(store.loadNativeSidecars(SESSION)));
    scan("detailed export", JSON.stringify(agent.exportChatSession(SESSION)));
    scan("spans", JSON.stringify(spans));
    scan("warnings", warnings.join("\n"));
    // the database files as written (main file and journal): UI history, rows and sidecars at the byte level
    const files = fs.readdirSync(dir).filter((name) => name.startsWith("history.sqlite3"));
    const bytes = files.map((name) => fs.readFileSync(path.join(dir, name)).toString("latin1"));
    assert.ok(files.includes("history.sqlite3"), "control: the database file is scanned");
    assert.ok(bytes.some((text) => text.includes("INPUT-9")), "control: the scanned files hold the conversation");
    files.forEach((name, index) => scan(`database file ${name}`, bytes[index]));
    assert.deepEqual(leaks, [], "the key appears in no request body, stored row, sidecar, export, span or log");

    const unexpected = warnings.filter((line) =>
      /native sidecar|dialect message fields skipped|no longer validate|without turn metadata|Failed to reconcile/i.test(line),
    );
    assert.deepEqual(unexpected, [], "no sidecar was dropped and no dialect field was skipped");
  } finally {
    store.close();
    await server.close();
  }
}).catch((error) => {
  log(error);
  process.exitCode = 1;
});
