import { RAW_RESPONSE_KEY } from "../llmCore/raw_response";
import { GY_TURN_META_KEY } from "../model/turnMeta";

/**
 * Redaction projection for every copy of chat history that leaves the process or is handed to a model as a file:
 * detailed exports (history/historyExport.ts), the session load endpoints, debug_history and the zero-retention
 * snapshot.
 *
 * Provider-opaque native material is removed wherever it appears, recognised by its shape or by its name:
 * - a reasoning carrier (an object whose `type` is one of REASONING_CARRIER_TYPES: Responses reasoning items,
 *   Anthropic thinking blocks and signature deltas, LangChain standard reasoning blocks, Bedrock reasoning content)
 *   loses its opaque fields (`signature`, `data`, `redactedContent`) at any depth below it, so a signature one level
 *   down is removed like one on the block itself;
 * - `reasoning_details` arrays keep only readable `reasoning.text` / `reasoning.summary` entries, and those are
 *   carriers too;
 * - Anthropic redacted thinking blocks keep only their type;
 * - a field whose name says its value cannot be read (`encrypted_*`, Gemini thought signatures) is removed in every
 *   shape. A field called `signature` or `data` elsewhere (a function signature, a tool's data) is readable and stays.
 * Readable reasoning (reasoning_content, summaries, thinking text) stays. Turn metadata that references native
 * sidecars is marked `replayable: false`: the copy does not carry the sidecars. `__raw_response` (debug payload) is
 * dropped unless it is explicitly kept, and is redacted like everything else when kept.
 *
 * The input is never mutated; class instances are projected to plain objects of their own enumerable fields (what
 * IPC structured cloning sends anyway), Maps stay Maps.
 */
export interface HistoryRedactionOptions {
  /** Keep additional_kwargs.__raw_response (debug mode); its opaque fields are still removed. */
  keepRawResponse: boolean;
}

const READABLE_REASONING_DETAIL_TYPES = new Set(["reasoning.text", "reasoning.summary"]);
const REASONING_CARRIER_TYPES = new Set([
  "reasoning",
  "thinking",
  "redacted_thinking",
  "signature_delta",
  "reasoning_content",
]);
const CARRIER_OPAQUE_FIELDS = new Set(["signature", "data", "redactedContent"]);
const OPAQUE_FIELD_NAMES = new Set(["thoughtSignature", "thought_signature"]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const hasNativeRefs = (value: unknown): boolean =>
  isRecord(value) && Array.isArray(value.nativeRefs) && value.nativeRefs.length > 0;

const isOpaqueFieldName = (key: string): boolean =>
  key.startsWith("encrypted_") || OPAQUE_FIELD_NAMES.has(key);

export function redactHistoryValue<T>(value: T, options: HistoryRedactionOptions): T {
  return walk(value, options, new WeakSet<object>(), false) as T;
}

/** `inCarrier`: the value lies inside a reasoning carrier, where every opaque field goes. */
function walk(
  value: unknown,
  options: HistoryRedactionOptions,
  ancestors: WeakSet<object>,
  inCarrier: boolean,
): unknown {
  if (!isRecord(value)) return value;
  if (value instanceof Date || ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return value;
  // a reference cycle cannot be serialized by any consumer; cut it rather than loop
  if (ancestors.has(value)) return undefined;
  ancestors.add(value);
  try {
    if (Array.isArray(value)) return value.map((entry) => walk(entry, options, ancestors, inCarrier));
    if (value instanceof Map) {
      return new Map(Array.from(value, ([key, entry]) => [key, walk(entry, options, ancestors, inCarrier)]));
    }
    return walkObject(value, options, ancestors, inCarrier);
  } finally {
    ancestors.delete(value);
  }
}

function walkObject(
  source: Record<string, unknown>,
  options: HistoryRedactionOptions,
  ancestors: WeakSet<object>,
  inCarrier: boolean,
): Record<string, unknown> {
  const type = source.type;
  if (type === "redacted_thinking") return { type: "redacted_thinking" };
  const carrier = inCarrier || (typeof type === "string" && REASONING_CARRIER_TYPES.has(type));
  const projected: Record<string, unknown> = {};
  for (const key of Object.keys(source)) {
    const child = source[key];
    if (key === RAW_RESPONSE_KEY && !options.keepRawResponse) continue;
    if (isOpaqueFieldName(key)) continue;
    if (carrier && CARRIER_OPAQUE_FIELDS.has(key)) continue;
    if (key === "reasoning_details" && Array.isArray(child)) {
      projected[key] = redactReasoningDetails(child, options, ancestors);
      continue;
    }
    if (key === GY_TURN_META_KEY && hasNativeRefs(child)) {
      projected[key] = { ...(walk(child, options, ancestors, carrier) as Record<string, unknown>), replayable: false };
      continue;
    }
    projected[key] = walk(child, options, ancestors, carrier);
  }
  return projected;
}

function redactReasoningDetails(
  details: unknown[],
  options: HistoryRedactionOptions,
  ancestors: WeakSet<object>,
): unknown[] {
  const kept: unknown[] = [];
  for (const entry of details) {
    if (!isRecord(entry) || !READABLE_REASONING_DETAIL_TYPES.has(String(entry.type))) continue;
    kept.push(walk(entry, options, ancestors, true));
  }
  return kept;
}
