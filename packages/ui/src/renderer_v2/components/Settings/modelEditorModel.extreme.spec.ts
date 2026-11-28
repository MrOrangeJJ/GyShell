import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  MODEL_API_TYPES,
  MODEL_CAPABILITY_NAMES,
  MODEL_CAPABILITY_STATES,
  MODEL_DIALECT_IDS,
  REASONING_EFFORTS,
  clampReasoningEffort,
  modelCapabilityDefaults,
  normalizeModelCapabilityOverrides,
  normalizeModelEndpointSettings,
  normalizeModelReasoning,
  ownedReasoningRequestKeys,
  resolveModelEndpoint,
  validateModelReasoning,
  validateModelRequestParameters,
  type ModelApiType,
  type ModelCapabilityName,
  type ModelCapabilityState,
  type ModelDialectId,
  type ModelReasoning,
  type ReasoningEffort,
} from "@gyshell/shared";
import { en } from "../../translations/en";
import { zh } from "../../translations/zh";
import type { ModelDefinition } from "../../lib/ipcTypes";
import { ModelCard } from "./ModelCard";
import { focusAfterRemove, ModelReasoningEditor } from "./ModelReasoningEditor";
import { mobileTranslations } from "../../../../../mobile-web/src/i18n/translations";
import {
  DIALECT_CHOICES,
  EDITOR_API_TYPES,
  apiKeyCanBeSaved,
  cardName,
  capabilitySwitchContext,
  capabilitySwitchOn,
  defaultBaseUrl,
  editorApiType,
  editorCapabilityOverrides,
  editorDialectChoice,
  editorReasoningKeys,
  editorShowsCapability,
  editorShowsDialect,
  formatMaxOutputTokens,
  inferredDialect,
  newModelCapabilities,
  reasoningFromTable,
  reasoningHint,
  reasoningLevelsToAdd,
  STANDARD_LEVEL_NAMES,
  reasoningOffSendsValue,
  reasoningPlaceholder,
  reasoningTableDefault,
  reasoningTableFrom,
  requestParameterPresetIsFree,
  withCapabilitySwitch,
  withDialectChoice,
  withReasoningLevel,
  withReasoningRow,
  modelCardEndpoint,
  modelCardLevelSend,
  modelCardReasoning,
  modelListStatus,
  parseMaxOutputTokens,
  type CapabilitySwitchContext,
  type ReasoningTable,
} from "./modelEditorModel";

const runCase = (name: string, fn: () => void): void => {
  fn();
  console.log(`PASS ${name}`);
};

const prng = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const DIALECT_HOSTS: ReadonlyArray<readonly [string, ModelDialectId]> = [
  ["api.deepseek.com", "deepseek"],
  ["api.moonshot.ai", "kimi"],
  ["api.moonshot.cn", "kimi"],
  ["open.bigmodel.cn", "glm"],
  ["api.z.ai", "glm"],
  ["openrouter.ai", "openrouter"],
];

const isOn = (state: ModelCapabilityState) => state === "allowed" || state === "required";

/** Every API x dialect pair a model can resolve to (only Chat has dialects). */
const ENDPOINTS: ReadonlyArray<readonly [ModelApiType, ModelDialectId]> = MODEL_API_TYPES.flatMap(
  (apiType): Array<readonly [ModelApiType, ModelDialectId]> =>
    apiType === "openai-chat" ? MODEL_DIALECT_IDS.map((dialect) => [apiType, dialect] as const) : [[apiType, "none"]],
);

const context = (apiType: ModelApiType, dialect: ModelDialectId, reasoning: boolean, reasoningAdded = false): CapabilitySwitchContext => ({
  apiType,
  dialect,
  reasoning,
  reasoningAdded: reasoning && reasoningAdded,
});

/** The switches a model should show: images always; mid-chat system messages on Anthropic; replay with reasoning. */
const expectedShown = (name: ModelCapabilityName, apiType: ModelApiType, reasoning: boolean): boolean => {
  if (name === "midHistorySystem") return apiType === "anthropic-messages";
  if (name === "nativeReasoningReplay") return reasoning;
  return true;
};

runCase("the switches: one per capability the request path reads; no structured output, forced tool, thinking or Auto", () => {
  // every capability has a switch somewhere (and nothing else does)
  for (const name of MODEL_CAPABILITY_NAMES) {
    assert.ok(
      ENDPOINTS.some(([apiType, dialect]) => editorShowsCapability(name, context(apiType, dialect, true))),
      `${name} is shown for some model`,
    );
  }
  // no summary switch: the Responses adapter asks for summaries (a summary in the request parameters is sent instead)
  assert.deepEqual([...MODEL_CAPABILITY_NAMES].sort(), ["imageInput", "midHistorySystem", "nativeReasoningReplay"]);
  for (const translations of [en, zh]) {
    const settings = translations.settings as unknown as Record<string, unknown>;
    const tooltips = settings.tooltips as Record<string, unknown>;
    // the three-way Auto/On/Off switch is gone: every switch is on or off
    for (const gone of ["switchAuto", "switchOn", "switchOff", "modelCapabilityThinking", "modelCapabilityReasoningSummary"]) {
      assert.equal(gone in settings, false, gone);
    }
    assert.equal("modelCapabilityReasoningSummary" in tooltips, false, "summary tooltip");
    // every switch has a label and a tooltip
    for (const name of MODEL_CAPABILITY_NAMES) {
      const key = `modelCapability${name[0].toUpperCase()}${name.slice(1)}`;
      assert.equal(typeof settings[key], "string", key);
      assert.equal(typeof tooltips[key], "string", `tooltip ${key}`);
    }
  }
});

runCase("switch visibility over every API x dialect x base URL x reasoning state", () => {
  const baseUrls = [undefined, "", "https://proxy.example/v1", ...DIALECT_HOSTS.map(([host]) => `https://${host}/v1`)];
  let checked = 0;
  for (const apiType of [...MODEL_API_TYPES, undefined, "bogus"]) {
    for (const dialect of [undefined, "junk", ...MODEL_DIALECT_IDS]) {
      for (const baseUrl of baseUrls) {
        for (const reasoning of [false, true]) {
          for (const openedWithReasoning of [false, true]) {
            const model = { apiType, dialect, baseUrl } as never;
            const ctx = capabilitySwitchContext(model, reasoning, openedWithReasoning);
            const label = JSON.stringify({ apiType, dialect, baseUrl, reasoning, openedWithReasoning });
            // the context reads the endpoint calls use (junk API type: OpenAI Chat)
            const endpoint = resolveModelEndpoint(model);
            assert.equal(ctx.apiType, endpoint.apiType, label);
            assert.equal(ctx.dialect, endpoint.dialect, label);
            assert.equal(ctx.apiType, editorApiType(apiType), label);
            assert.equal(ctx.reasoning, reasoning, label);
            assert.equal(ctx.reasoningAdded, reasoning && !openedWithReasoning, label);
            for (const name of MODEL_CAPABILITY_NAMES) {
              assert.equal(editorShowsCapability(name, ctx), expectedShown(name, ctx.apiType, reasoning), `${label} ${name}`);
              checked += 1;
            }
          }
        }
      }
    }
  }
  assert.ok(checked > 3000, `checked ${checked}`);
});

runCase("a switch shows the stored state (allowed/required on, forbidden/unknown off), else the default of the API and dialect", () => {
  for (const [apiType, dialect] of ENDPOINTS) {
    for (const reasoning of [false, true]) {
      const ctx = context(apiType, dialect, reasoning);
      const defaults = modelCapabilityDefaults(apiType, dialect);
      for (const name of MODEL_CAPABILITY_NAMES) {
        const label = `${apiType}/${dialect} ${name}`;
        for (const state of MODEL_CAPABILITY_STATES) {
          assert.equal(capabilitySwitchOn({ [name]: state }, name, ctx), isOn(state), `${label}=${state}`);
        }
        // no state stored (or junk): images show on (settings normalization stores On for such a model), others the default
        for (const junk of [undefined, null, {}, "allowed", [], 42, { [name]: "yes" }, { [name]: true }, Object.create({ [name]: "allowed" })]) {
          assert.equal(capabilitySwitchOn(junk, name, ctx), name === "imageInput" ? true : isOn(defaults[name]), `${label} ${JSON.stringify(junk)}`);
        }
        // another capability's state does not show on this switch
        const other = MODEL_CAPABILITY_NAMES.find((candidate) => candidate !== name) as ModelCapabilityName;
        assert.equal(capabilitySwitchOn({ [other]: "forbidden" }, name, ctx), capabilitySwitchOn(undefined, name, ctx), label);
      }
    }
  }
  // the defaults behind the switches: mid-chat system messages off on Anthropic;
  // replay on for the vendor dialects and Anthropic
  const shown = (apiType: ModelApiType, dialect: ModelDialectId, name: ModelCapabilityName) =>
    capabilitySwitchOn(undefined, name, context(apiType, dialect, true));
  assert.equal(shown("anthropic-messages", "none", "midHistorySystem"), false);
  assert.equal(shown("openai-chat", "none", "nativeReasoningReplay"), false);
  for (const dialect of ["deepseek", "kimi", "glm", "openrouter"] as const) {
    assert.equal(shown("openai-chat", dialect, "nativeReasoningReplay"), true, dialect);
  }
  assert.equal(shown("anthropic-messages", "none", "nativeReasoningReplay"), true);
});

runCase("a new model: images off; a model given reasoning gets replay on", () => {
  assert.deepEqual(newModelCapabilities(), { imageInput: "forbidden" });
  assert.notEqual(newModelCapabilities(), newModelCapabilities(), "a fresh object each time");
  for (const [apiType, dialect] of ENDPOINTS) {
    const label = `${apiType}/${dialect}`;
    // no reasoning: only the images switch is stored
    const plain = context(apiType, dialect, false);
    assert.deepEqual(editorCapabilityOverrides(newModelCapabilities(), plain), { imageInput: "forbidden" }, label);
    assert.equal(capabilitySwitchOn(editorCapabilityOverrides(newModelCapabilities(), plain), "imageInput", plain), false, label);
    // reasoning turned on in this edit (new model, or a model that had none): replay on
    const added = context(apiType, dialect, true, true);
    assert.deepEqual(editorCapabilityOverrides(newModelCapabilities(), added), { imageInput: "forbidden", nativeReasoningReplay: "allowed" }, label);
    assert.equal(capabilitySwitchOn(editorCapabilityOverrides(newModelCapabilities(), added), "nativeReasoningReplay", added), true, label);
    // a stored state wins over the added default
    assert.deepEqual(editorCapabilityOverrides({ nativeReasoningReplay: "forbidden" }, added), { nativeReasoningReplay: "forbidden" }, label);
    // a model that already had reasoning gets nothing added: opening and saving it changes no switch
    const kept = context(apiType, dialect, true, false);
    assert.equal(editorCapabilityOverrides(undefined, kept), undefined, label);
    assert.deepEqual(editorCapabilityOverrides({ midHistorySystem: "unknown" }, kept), { midHistorySystem: "unknown" }, label);
  }
  // removed capability names are not kept (sampling: GyShell sends no temperature of its own; reasoningSummary: the
  // adapter asks for summaries without a switch), not even for a Responses model given reasoning in this edit
  assert.equal(editorCapabilityOverrides({ thinking: "required", structuredJsonSchema: "allowed", sampling: "forbidden", reasoningSummary: "allowed" }, context("openai-chat", "none", false)), undefined);
  assert.deepEqual(
    editorCapabilityOverrides({ reasoningSummary: "unknown" }, context("openai-responses", "none", true, true)),
    { nativeReasoningReplay: "allowed" },
  );
});

runCase("switching: a switch moved back gets the state stored when the editor opened; other positions store allowed or forbidden", () => {
  for (const [apiType, dialect] of ENDPOINTS) {
    for (const reasoning of [false, true]) {
      const ctx = context(apiType, dialect, reasoning);
      for (const name of MODEL_CAPABILITY_NAMES) {
        const label = `${apiType}/${dialect} r=${reasoning} ${name}`;
        const defaultOn = capabilitySwitchOn(undefined, name, ctx);
        // nothing stored when opened: the default position stores nothing, the other one a state
        assert.equal(withCapabilitySwitch(undefined, undefined, name, defaultOn, ctx), undefined, label);
        assert.deepEqual(withCapabilitySwitch(undefined, undefined, name, !defaultOn, ctx), { [name]: defaultOn ? "forbidden" : "allowed" }, label);
        for (const state of MODEL_CAPABILITY_STATES) {
          const opened = { [name]: state };
          // the opened position keeps (or gets back) the opened state, e.g. unknown or required
          assert.deepEqual(withCapabilitySwitch(opened, opened, name, isOn(state), ctx), opened, `${label}=${state}`);
          const moved = withCapabilitySwitch(opened, opened, name, !isOn(state), ctx);
          assert.deepEqual(moved, { [name]: isOn(state) ? "forbidden" : "allowed" }, `${label}=${state}`);
          assert.deepEqual(withCapabilitySwitch(moved, opened, name, isOn(state), ctx), opened, `${label}=${state} moved back`);
        }
      }
    }
  }
  // an untouched unknown is never rewritten, and moving it there and back restores it
  const ctx = context("openai-chat", "none", false);
  const opened = { imageInput: "unknown", midHistorySystem: "required" } as const;
  const on = withCapabilitySwitch(opened, opened, "imageInput", true, ctx);
  assert.deepEqual(on, { imageInput: "allowed", midHistorySystem: "required" });
  assert.deepEqual(withCapabilitySwitch(on, opened, "imageInput", false, ctx), opened);
  // other capabilities survive; removed names do not
  const withRemoved = { ...opened, structuredJsonSchema: "allowed", forcedToolChoice: "required", thinking: "required", sampling: "allowed" };
  assert.deepEqual(withCapabilitySwitch(withRemoved, opened, "midHistorySystem", false, ctx), { imageInput: "unknown", midHistorySystem: "forbidden" });
  // the inputs are never mutated
  const edited = { midHistorySystem: "allowed" as const };
  const openedCopy = { midHistorySystem: "unknown" as const };
  withCapabilitySwitch(edited, openedCopy, "midHistorySystem", false, ctx);
  withCapabilitySwitch(edited, openedCopy, "midHistorySystem", true, ctx);
  assert.deepEqual(edited, { midHistorySystem: "allowed" });
  assert.deepEqual(openedCopy, { midHistorySystem: "unknown" });
  // a model given reasoning in this edit: replay starts on, so turning it off stores forbidden and back on stores nothing
  const added = context("openai-chat", "none", true, true);
  const off = withCapabilitySwitch(undefined, undefined, "nativeReasoningReplay", false, added);
  assert.deepEqual(off, { nativeReasoningReplay: "forbidden" });
  assert.equal(withCapabilitySwitch(off, undefined, "nativeReasoningReplay", true, added), undefined);
  assert.equal(capabilitySwitchOn(editorCapabilityOverrides(undefined, added), "nativeReasoningReplay", added), true);
});

runCase("property: a switch change shows the new position, changes only that capability and moves back to the opened state (6000 changes)", () => {
  const seed = 0x5_e772;
  const rand = prng(seed);
  const pick = <T>(values: readonly T[]): T => values[Math.floor(rand() * values.length)];
  const states = [undefined, ...MODEL_CAPABILITY_STATES, "junk"];
  const randomOverrides = () => {
    const out: Record<string, string> = {};
    for (const name of [...MODEL_CAPABILITY_NAMES, "thinking", "sampling"]) {
      const state = pick(states);
      if (state !== undefined) out[name] = state;
    }
    return out;
  };
  let restored = 0;
  for (let i = 0; i < 6000; i += 1) {
    const [apiType, dialect] = pick(ENDPOINTS);
    const ctx = context(apiType, dialect, rand() < 0.5, rand() < 0.5);
    const opened = randomOverrides();
    const edited = rand() < 0.3 ? opened : randomOverrides();
    const name = pick(MODEL_CAPABILITY_NAMES);
    const on = rand() < 0.5;
    const label = `seed=${seed} i=${i} ${apiType}/${dialect} ${JSON.stringify({ ctx, opened, edited, name, on })}`;
    const after = withCapabilitySwitch(edited, opened, name, on, ctx);
    // the switch shows what was picked (with the defaults the editor adds)
    assert.equal(capabilitySwitchOn(editorCapabilityOverrides(after, ctx), name, ctx), on, label);
    // only that capability changes; junk and removed names are dropped
    const before = normalizeModelCapabilityOverrides(edited) ?? {};
    for (const other of MODEL_CAPABILITY_NAMES) {
      if (other !== name) assert.equal(after?.[other], before[other], `${label} ${other}`);
    }
    assert.ok(after === undefined || Object.keys(after).length > 0, label);
    // the same change again changes nothing
    assert.deepEqual(withCapabilitySwitch(after, opened, name, on, ctx), after, label);
    // moving to the opened position gets the opened state back
    const openedOn = capabilitySwitchOn(editorCapabilityOverrides(opened, ctx), name, ctx);
    const back = withCapabilitySwitch(after, opened, name, openedOn, ctx);
    assert.equal(back?.[name], normalizeModelCapabilityOverrides(opened)?.[name], label);
    if (on === openedOn) restored += 1;
  }
  assert.ok(restored > 1500 && restored < 4500, `both positions were exercised (${restored})`);
});

const table = (
  offered: readonly ReasoningEffort[],
  defaultEffort: ReasoningEffort,
  texts: Partial<Record<ReasoningEffort, string>> = {},
  names: Partial<Record<ReasoningEffort, string>> = {},
): ReasoningTable => {
  let out = reasoningTableFrom(undefined, "openai-chat");
  for (const level of REASONING_EFFORTS) {
    out = withReasoningRow(out, level, {
      offered: offered.includes(level),
      text: texts[level] ?? reasoningPlaceholder(level),
      name: names[level] ?? "",
    });
  }
  return { ...out, enabled: true, defaultEffort };
};

/** Standard names a blank level shows, written out (not read from the module under test). */
const STANDARD_NAMES_ORACLE: Record<ReasoningEffort, string[]> = {
  off: ["Off", "关闭"],
  minimal: ["Min", "Minimal", "极低"],
  low: ["Low", "低"],
  medium: ["Medium", "中"],
  high: ["High", "高"],
  xhigh: ["XHigh", "Extra High", "超高"],
  max: ["Max", "最高"],
};

/** How a name reads on screen: one Unicode form, one space for a run of spaces, capitals (the chat footer's). */
const readsAs = (name: string): string => name.normalize("NFKC").replace(/\s+/gu, " ").toUpperCase();

/**
 * The editor's name rule as an oracle: trimmed, blank = none; a name two levels would show (ignoring case) is an
 * issue: given to two levels, or the standard name of a level left blank.
 */
const expectedNames = (
  names: Partial<Record<ReasoningEffort, string>>,
  offered: readonly ReasoningEffort[],
): { names: Partial<Record<ReasoningEffort, string>>; issues: Array<Record<string, unknown>> } => {
  const out: Partial<Record<ReasoningEffort, string>> = {};
  const issues: Array<Record<string, unknown>> = [];
  const groups = new Map<string, ReasoningEffort[]>();
  for (const level of REASONING_EFFORTS) {
    if (!offered.includes(level)) continue;
    const name = (names[level] ?? "").trim();
    if (!name) continue;
    if (
      name.length > 24 ||
      /[\u0000-\u001f\u007f-\u009f\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u2028-\u202e\u2060-\u2064\u2066-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0]/.test(name) ||
      name.includes("\u{1d159}") || // the null notehead, drawn blank
      /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(name) || // half of a surrogate pair
      /^[\u0300-\u036f\u20d0-\u20ff\s]+$/.test(name) // only combining marks
    ) {
      issues.push({ code: "invalid_name", level });
      continue;
    }
    out[level] = name;
    groups.set(readsAs(name), [...(groups.get(readsAs(name)) ?? []), level]);
  }
  for (const level of REASONING_EFFORTS) {
    if (!offered.includes(level) || (names[level] ?? "").trim()) continue;
    for (const key of new Set(STANDARD_NAMES_ORACLE[level].map(readsAs))) groups.get(key)?.push(level);
  }
  for (const levels of groups.values()) {
    if (levels.length > 1) {
      const ordered = REASONING_EFFORTS.filter((level) => levels.includes(level));
      issues.push({ code: "duplicate_name", name: out[levels[0]], levels: ordered });
    }
  }
  return { names: out, issues };
};

runCase("reasoning table: a model without a section starts off with off/low/medium/high offered and medium as default", () => {
  for (const stored of [undefined, null, {}, { efforts: {} }, { efforts: { bogus: "x" } }, "high", 42]) {
    for (const apiType of [...MODEL_API_TYPES, undefined, "bogus"]) {
      const initial = reasoningTableFrom(stored, apiType);
      const label = `${JSON.stringify(stored)} ${String(apiType)}`;
      assert.equal(initial.enabled, false, label);
      assert.equal(initial.defaultEffort, "medium", label);
      assert.deepEqual(
        REASONING_EFFORTS.filter((level) => initial.rows[level].offered),
        ["off", "low", "medium", "high"],
        label,
      );
      for (const level of REASONING_EFFORTS) {
        assert.equal(initial.rows[level].text, level === "off" ? "none" : level, `${label} ${level}`);
        assert.equal(initial.rows[level].name, "", `${label} ${level}: no name of its own`);
      }
      // a section switched off saves none, whatever the rows say
      assert.deepEqual(reasoningFromTable(initial, editorApiType(apiType), "none"), { reasoning: undefined, issues: [] }, label);
      assert.deepEqual(
        reasoningFromTable({ ...initial, rows: table([], "medium").rows }, editorApiType(apiType), "none"),
        { reasoning: undefined, issues: [] },
        `${label}: off, no level offered`,
      );
    }
  }
  // switched on as it starts: what a new reasoning model saves, per API and dialect
  const started = { ...reasoningTableFrom(undefined, "openai-chat"), enabled: true };
  const levels = { low: "low", medium: "medium", high: "high" };
  for (const [apiType, dialect] of ENDPOINTS) {
    const result = reasoningFromTable(started, apiType, dialect);
    const off = reasoningOffSendsValue(apiType, dialect) ? "none" : null;
    assert.deepEqual(result, { reasoning: { efforts: { off, ...levels }, defaultEffort: "medium" }, issues: [] }, `${apiType}/${dialect}`);
    assert.equal(validateModelReasoning(result.reasoning, apiType).valid, true, `${apiType}/${dialect}`);
  }
});

runCase("reasoning table: off rules, blank values, budgets and issues", () => {
  // the off row sends a value only where off is a value of the effort field
  const sends = (apiType: ModelApiType, dialect: ModelDialectId) => reasoningOffSendsValue(apiType, dialect);
  assert.equal(sends("openai-chat", "none"), true);
  assert.equal(sends("openai-chat", "openrouter"), true);
  assert.equal(sends("openai-chat", "deepseek"), false);
  assert.equal(sends("openai-chat", "kimi"), false);
  assert.equal(sends("openai-chat", "glm"), false);
  assert.equal(sends("openai-responses", "none"), true);
  assert.equal(sends("anthropic-messages", "none"), false);
  // a blank row sends the level name; a blank off row sends nothing (null); values are trimmed
  const blank = table(["off", "low", "high"], "low", { off: "  ", low: "", high: " max-ish " });
  assert.deepEqual(reasoningFromTable(blank, "openai-chat", "none").reasoning, { efforts: { off: null, low: "low", high: "max-ish" }, defaultEffort: "low" });
  assert.deepEqual(reasoningFromTable(table(["off"], "off", { off: " minimal " }), "openai-chat", "none").reasoning, { efforts: { off: "minimal" }, defaultEffort: "off" });
  // where off sends no value, a typed off value is not saved
  assert.deepEqual(reasoningFromTable(table(["off", "high"], "high", { off: "none" }), "openai-chat", "deepseek").reasoning, { efforts: { off: null, high: "high" }, defaultEffort: "high" });
  // Anthropic: a whole number is a token budget; elsewhere digits are sent as text
  const digits = table(["low", "high"], "high", { low: "1024", high: " 007 " });
  assert.deepEqual(reasoningFromTable(digits, "anthropic-messages", "none"), { reasoning: { efforts: { low: 1024, high: 7 }, defaultEffort: "high" }, issues: [] });
  assert.deepEqual(reasoningFromTable(digits, "openai-chat", "none").reasoning, { efforts: { low: "1024", high: "007" }, defaultEffort: "high" });
  assert.deepEqual(reasoningFromTable(digits, "openai-responses", "none").reasoning, { efforts: { low: "1024", high: "007" }, defaultEffort: "high" });
  for (const bad of ["0", "000", "9007199254740992", "99999999999999999999"]) {
    assert.deepEqual(
      reasoningFromTable(table(["low", "high"], "high", { low: bad, high: "high" }), "anthropic-messages", "none"),
      { reasoning: undefined, issues: [{ code: "invalid_budget", level: "low" }] },
      bad,
    );
  }
  // not whole numbers are text, also on Anthropic
  assert.deepEqual(reasoningFromTable(table(["low"], "low", { low: "1.5" }), "anthropic-messages", "none").reasoning, { efforts: { low: "1.5" }, defaultEffort: "low" });
  // a row not offered is not saved, whatever it says
  assert.deepEqual(reasoningFromTable(table(["high"], "high", { low: "0" }), "anthropic-messages", "none").reasoning, { efforts: { high: "high" }, defaultEffort: "high" });
  // no level offered blocks Save
  assert.deepEqual(reasoningFromTable(table([], "medium"), "openai-chat", "none"), { reasoning: undefined, issues: [{ code: "no_levels" }] });
  assert.equal(reasoningTableDefault(table([], "medium")), undefined);
  // the default is the pick clamped to the offered levels: the next higher one, else the next lower one
  assert.equal(reasoningTableDefault(table(["off", "low", "medium", "high"], "max")), "high");
  assert.equal(reasoningTableDefault(table(["off", "low", "medium", "high"], "minimal")), "low");
  assert.equal(reasoningTableDefault(table(["off", "xhigh"], "medium")), "xhigh");
  assert.equal(reasoningFromTable(table(["off", "xhigh"], "medium"), "openai-chat", "none").reasoning?.defaultEffort, "xhigh");
  // hints: what the values mean on Anthropic and on the thinking-only dialects
  for (const [apiType, dialect] of ENDPOINTS) {
    const expected = apiType === "anthropic-messages" ? "anthropicBudget" : dialect === "kimi" || dialect === "glm" ? "thinkingOnly" : undefined;
    assert.equal(reasoningHint(apiType, dialect), expected, `${apiType}/${dialect}`);
  }
  for (const translations of [en, zh]) {
    assert.deepEqual(Object.keys(translations.settings.reasoningHints).sort(), ["anthropicBudget", "thinkingOnly"]);
    assert.deepEqual(Object.keys(translations.settings.reasoningLevels), [...REASONING_EFFORTS]);
    assert.ok(translations.settings.reasoningInvalidBudget(translations.settings.reasoningLevels.low).includes(translations.settings.reasoningLevels.low));
    assert.ok(translations.settings.reasoningInvalidName(translations.settings.reasoningLevels.low, 24).includes(translations.settings.reasoningLevels.low));
    assert.ok(translations.settings.reasoningInvalidName("x", 24).includes("24"));
    // the message names every part of the rule: the length, a visible character, no control or invisible one
    assert.ok(translations.settings.reasoningInvalidName("x", 24).includes(translations === en ? "at least one visible letter or symbol" : "至少要有一个可见的文字或符号"));
    assert.ok(translations.settings.reasoningDuplicateName("Ultra").includes("Ultra"));
  }
});

runCase("reasoning list: levels are added and removed one by one, and a level added again starts afresh", () => {
  const start = { ...reasoningTableFrom(undefined, "openai-chat"), enabled: true };
  assert.deepEqual(reasoningLevelsToAdd(start), ["minimal", "xhigh", "max"], "the levels not added yet, in canonical order");
  // adding: a fresh row (placeholder value, no name)
  const withMax = withReasoningLevel(start, "max", true);
  assert.deepEqual(withMax.rows.max, { offered: true, text: "max", name: "" });
  assert.deepEqual(reasoningLevelsToAdd(withMax), ["minimal", "xhigh"]);
  assert.equal(start.rows.max.offered, false, "the table is not mutated");
  // edited, removed and added again: nothing typed before comes back
  const edited = withReasoningRow(withMax, "max", { text: "ultra", name: "Ultra" });
  const removed = withReasoningLevel(edited, "max", false);
  assert.deepEqual(removed.rows.max, { offered: false, text: "max", name: "" });
  assert.deepEqual(withReasoningLevel(removed, "max", true).rows.max, { offered: true, text: "max", name: "" });
  assert.deepEqual(withReasoningLevel(start, "off", true).rows.off, { offered: true, text: "none", name: "" }, "off starts with its own placeholder");
  // every other row, the default and the switch are kept
  for (const level of REASONING_EFFORTS) if (level !== "max") assert.equal(removed.rows[level], edited.rows[level], level);
  assert.equal(removed.defaultEffort, edited.defaultEffort);
  assert.equal(removed.enabled, true);
  // removing the default level: the shown default clamps to the next level up, else down
  const picked = table(["low", "medium", "high"], "medium");
  assert.equal(reasoningTableDefault(withReasoningLevel(picked, "medium", false)), "high");
  assert.equal(reasoningTableDefault(withReasoningLevel(withReasoningLevel(picked, "medium", false), "high", false)), "low");
  // the default shown is the one kept: a removed default added back is not the default again
  assert.equal(withReasoningLevel(picked, "medium", false).defaultEffort, "high");
  assert.equal(reasoningTableDefault(withReasoningLevel(withReasoningLevel(picked, "medium", false), "medium", true)), "high");
  // removing another level keeps the pick, also one not offered that shows as a level near it
  assert.equal(withReasoningLevel(picked, "low", false).defaultEffort, "medium");
  const pickNotOffered = { ...picked, defaultEffort: "max" as const };
  assert.equal(reasoningTableDefault(pickNotOffered), "high");
  assert.equal(withReasoningLevel(pickNotOffered, "low", false).defaultEffort, "max");
  assert.equal(withReasoningLevel(pickNotOffered, "high", false).defaultEffort, "medium");
  // removing the last level keeps the pick (there is nothing to show)
  assert.equal(withReasoningLevel(table(["high"], "high"), "high", false).defaultEffort, "high");
  // adding never changes the default shown; the first level added to an emptied list is the default, so the pick of
  // a removed level does not move the default as levels come back (low, then max: not the costliest one)
  const emptied = withReasoningLevel(withReasoningLevel(table(["low", "high"], "high"), "low", false), "high", false);
  assert.equal(reasoningTableDefault(emptied), undefined);
  const lowAgain = withReasoningLevel(emptied, "low", true);
  assert.equal(lowAgain.defaultEffort, "low");
  assert.equal(reasoningTableDefault(withReasoningLevel(lowAgain, "max", true)), "low");
  assert.equal(reasoningTableDefault(withReasoningLevel(withReasoningLevel(lowAgain, "medium", true), "high", true)), "low");
  assert.equal(withReasoningLevel(emptied, "max", true).defaultEffort, "max");
  assert.equal(reasoningTableDefault(withReasoningLevel(pickNotOffered, "xhigh", true)), "high", "a pick not offered: the default shown is kept");
  // any sequence of adds and removes: an added level never moves the default shown, a removed one is never shown
  // as default, and a list with levels always shows one of them as default
  const rand = prng(0x1e7e15);
  let list = table(["low", "medium", "high"], "medium");
  let fromEmpty = 0;
  for (let step = 0; step < 8000; step += 1) {
    const level = REASONING_EFFORTS[Math.floor(rand() * REASONING_EFFORTS.length)];
    const adding = !list.rows[level].offered;
    const before = reasoningTableDefault(list);
    const after = withReasoningLevel(list, level, adding);
    const shown = reasoningTableDefault(after);
    const label = `step ${step}: ${adding ? "add" : "remove"} ${level} (default ${String(before)})`;
    if (adding && before === undefined) {
      assert.equal(shown, level, label);
      fromEmpty += 1;
    } else if (adding || before !== level) {
      assert.equal(shown, before, label);
    } else {
      assert.notEqual(shown, level, label);
    }
    if (shown !== undefined) assert.equal(after.rows[shown].offered, true, label);
    else assert.deepEqual(reasoningLevelsToAdd(after), [...REASONING_EFFORTS], label);
    list = after;
  }
  assert.ok(fromEmpty > 20, `levels added to an empty list: ${fromEmpty}`);
  // all removed: nothing to save, every level can be added
  const none = REASONING_EFFORTS.reduce((out, level) => withReasoningLevel(out, level, false), start);
  assert.deepEqual(reasoningLevelsToAdd(none), [...REASONING_EFFORTS]);
  assert.deepEqual(reasoningFromTable(none, "openai-chat", "none"), { reasoning: undefined, issues: [{ code: "no_levels" }] });
  const all = REASONING_EFFORTS.reduce((out, level) => withReasoningLevel(out, level, true), start);
  assert.deepEqual(reasoningLevelsToAdd(all), []);
});

runCase("reasoning list: display names are trimmed, saved only for added levels, and may not be shared or unstorable", () => {
  const named = table(["off", "low", "high", "max"], "high", { max: "ultra" }, { max: "  Ultra ", high: "", low: "   ", off: "Instant", medium: "Mid" });
  assert.deepEqual(reasoningFromTable(named, "openai-chat", "none"), {
    reasoning: { efforts: { off: "none", low: "low", high: "high", max: "ultra" }, defaultEffort: "high", names: { off: "Instant", max: "Ultra" } },
    issues: [],
  });
  // no name at all: no names member
  const plain = reasoningFromTable(table(["low", "high"], "high", {}, { low: " ", medium: "Mid" }), "openai-chat", "none").reasoning;
  assert.deepEqual(plain, { efforts: { low: "low", high: "high" }, defaultEffort: "high" });
  assert.equal(Object.prototype.hasOwnProperty.call(plain, "names"), false);
  // a name shared by two levels, ignoring case, blocks Save; the issue names it as the first level spells it
  assert.deepEqual(reasoningFromTable(table(["low", "high", "max"], "high", {}, { high: "Ultra", max: "ultra ", low: "ULTRA" }), "openai-chat", "none"), {
    reasoning: undefined,
    issues: [{ code: "duplicate_name", name: "ULTRA", levels: ["low", "high", "max"] }],
  });
  assert.deepEqual(
    reasoningFromTable(table(["low", "high", "xhigh", "max"], "high", {}, { low: "A", high: "a", xhigh: "B", max: "b" }), "openai-chat", "none").issues,
    [
      { code: "duplicate_name", name: "A", levels: ["low", "high"] },
      { code: "duplicate_name", name: "B", levels: ["xhigh", "max"] },
    ],
  );
  // a level not added never counts, also for sharing
  assert.deepEqual(reasoningFromTable(table(["high"], "high", {}, { high: "Ultra", max: "Ultra" }), "openai-chat", "none").reasoning?.names, { high: "Ultra" });
  // a level left blank shows its standard name (in either language, the chat's short one or the editor's long one):
  // a name another level is given may not read as it
  const clash = (names: Partial<Record<ReasoningEffort, string>>, offered: ReasoningEffort[] = ["low", "high", "xhigh", "max"]) =>
    reasoningFromTable(table(offered, offered[0], {}, names), "openai-chat", "none");
  for (const [names, name, levels] of [
    [{ low: "High" }, "High", ["low", "high"]],
    [{ low: "hIGH " }, "hIGH", ["low", "high"]],
    [{ low: "高" }, "高", ["low", "high"]],
    [{ low: "XHigh" }, "XHigh", ["low", "xhigh"]],
    [{ low: "extra high" }, "extra high", ["low", "xhigh"]],
    [{ low: "超高" }, "超高", ["low", "xhigh"]],
    [{ low: "最高" }, "最高", ["low", "max"]],
    [{ max: "Low" }, "Low", ["low", "max"]],
    // two given and one standard: one issue for all three
    [{ low: "Max", high: "max" }, "Max", ["low", "high", "max"]],
    // names that read alike: a run of spaces, a no-break space, another Unicode form, a letter capitals change
    [{ low: "Deep  Think", high: "Deep Think" }, "Deep  Think", ["low", "high"]],
    [{ low: "Deep\u00a0Think", high: "Deep Think" }, "Deep\u00a0Think", ["low", "high"]],
    [{ low: "Café", high: "Cafe\u0301" }, "Café", ["low", "high"]],
    [{ low: "Maß", high: "Mass" }, "Maß", ["low", "high"]],
    [{ low: "Ｈｉｇｈ" }, "Ｈｉｇｈ", ["low", "high"]],
    [{ low: "Extra\u00a0High" }, "Extra\u00a0High", ["low", "xhigh"]],
  ] as const) {
    assert.deepEqual(clash(names), { reasoning: undefined, issues: [{ code: "duplicate_name", name, levels }] }, JSON.stringify(names));
  }
  for (const names of [
    { low: "High", high: "Deep" }, // high shows Deep
    { high: "High" }, // its own standard name
    { high: "高", low: "Low" }, // the own ones, in another language too
    { low: "Min" }, // minimal is not added
    { low: "Maximum" }, // a longer word is another name
  ]) {
    const result = clash(names);
    assert.deepEqual(result.issues, [], JSON.stringify(names));
    assert.deepEqual(result.reasoning?.names, Object.fromEntries(REASONING_EFFORTS.filter((level) => level in names).map((level) => [level, (names as Record<string, string>)[level]])), JSON.stringify(names));
  }
  // the module's tables are the ones the app shows (the window in both languages, the phone's are the chat ones),
  // and no two levels share a standard name, so a table without given names never has the issue
  assert.deepEqual(STANDARD_LEVEL_NAMES, [en.chat.effortLevels, en.settings.reasoningLevels, zh.chat.effortLevels, zh.settings.reasoningLevels]);
  for (const level of REASONING_EFFORTS) {
    assert.deepEqual([...new Set(STANDARD_LEVEL_NAMES.map((labels) => labels[level]))].sort(), [...STANDARD_NAMES_ORACLE[level]].sort(), level);
  }
  for (const locale of ["en", "zh-CN"] as const) {
    assert.deepEqual(mobileTranslations[locale].composer.effortLevels, (locale === "en" ? en : zh).chat.effortLevels, `phone ${locale}`);
  }
  const keys = REASONING_EFFORTS.flatMap((level) => [...new Set(STANDARD_NAMES_ORACLE[level].map(readsAs))]);
  assert.equal(new Set(keys).size, keys.length, "standard names are distinct across levels");
  // and each is written as it reads (one Unicode form, single spaces), so only a given name needs the read form
  for (const labels of STANDARD_LEVEL_NAMES) {
    for (const name of Object.values(labels)) assert.equal(readsAs(name), name.toUpperCase(), name);
  }
  assert.deepEqual(reasoningFromTable(table([...REASONING_EFFORTS], "medium"), "openai-chat", "none").issues, []);
  // a name that cannot be stored (the input caps its length; a pasted control or invisible character) blocks Save
  // a variation selector or a lone mark shows nothing ("Ultra\ufe0f" would pass for "Ultra"); half a surrogate pair is broken text
  for (const bad of ["x".repeat(25), "a\tb", "a\u0000b", "a\u0085b", "\u200b", "Ultra\u200b", "\u202eartlU", "Ul\u2060tra", "\u3164", "a\u2800b", "Ultra\ufe0f", "\u034f", "\u0301", "Ultra\ud83d", "\udc00", "\u{1d159}"]) {
    assert.deepEqual(
      reasoningFromTable(table(["low", "high"], "high", {}, { low: bad }), "openai-chat", "none"),
      { reasoning: undefined, issues: [{ code: "invalid_name", level: "low" }] },
      JSON.stringify(bad),
    );
  }
  assert.equal(reasoningFromTable(table(["low"], "low", {}, { low: ` ${"x".repeat(24)} ` }), "openai-chat", "none").reasoning?.names?.low, "x".repeat(24), "trimmed first");
  // names never change what is sent: the same levels and values with or without them, on every endpoint
  for (const [apiType, dialect] of ENDPOINTS) {
    const values = { off: "none", low: "1024", high: "high" };
    const withNames = reasoningFromTable(table(["off", "low", "high"], "low", values, { low: "Lite", high: "Deep" }), apiType, dialect).reasoning;
    const withoutNames = reasoningFromTable(table(["off", "low", "high"], "low", values), apiType, dialect).reasoning;
    assert.deepEqual(withNames?.names, { low: "Lite", high: "Deep" }, `${apiType}/${dialect}`);
    const { names: _names, ...rest } = withNames as ModelReasoning;
    assert.deepEqual(rest, withoutNames, `${apiType}/${dialect}`);
    assert.deepEqual(validateModelReasoning(withNames, apiType).issues, [], `${apiType}/${dialect}: valid as stored`);
  }
  // budget and name issues together, budgets first
  assert.deepEqual(
    reasoningFromTable(table(["low", "high"], "high", { low: "0" }, { low: "Same", high: "same" }), "anthropic-messages", "none").issues,
    [{ code: "invalid_budget", level: "low" }, { code: "duplicate_name", name: "Same", levels: ["low", "high"] }],
  );
  // a stored section with names opens with them and saves unchanged when untouched; a rename is saved
  const stored = { efforts: { off: null, high: "high", max: "ultra" }, defaultEffort: "high", names: { max: "Ultra" } };
  const opened = reasoningTableFrom(stored, "openai-chat");
  assert.deepEqual(
    REASONING_EFFORTS.map((level) => opened.rows[level].name),
    ["", "", "", "", "", "", "Ultra"],
  );
  const asOpened = { reasoning: stored, apiType: "openai-chat", dialect: "deepseek" } as const;
  assert.deepEqual(reasoningFromTable(opened, "openai-chat", "deepseek", asOpened), { reasoning: stored, issues: [] });
  const renamed = withReasoningRow(opened, "max", { name: "Deep" });
  assert.deepEqual(reasoningFromTable(renamed, "openai-chat", "deepseek", asOpened).reasoning, { ...stored, names: { max: "Deep" } });
  const cleared = withReasoningRow(opened, "max", { name: "" });
  assert.deepEqual(reasoningFromTable(cleared, "openai-chat", "deepseek", asOpened).reasoning, { efforts: stored.efforts, defaultEffort: "high" });
  // a rename never changes what is sent, also for a stored section the rules would rewrite (a padded value the
  // migration keeps, a digit string on Anthropic, an off value where off has no value box): only the names change
  for (const [section, apiType, dialect] of [
    [{ efforts: { off: "none", high: " high " }, defaultEffort: "high" }, "openai-chat", "none"],
    [{ efforts: { off: null, high: "4096" }, defaultEffort: "high" }, "anthropic-messages", "none"],
    [{ efforts: { off: "disabled", high: "high" }, defaultEffort: "high", names: { off: "Instant" } }, "openai-chat", "deepseek"],
  ] as const) {
    const label = `${apiType}/${dialect} ${JSON.stringify(section)}`;
    const from = { reasoning: section, apiType, dialect };
    const shown = reasoningTableFrom(section, apiType);
    assert.notDeepEqual(reasoningFromTable(shown, apiType, dialect).reasoning?.efforts, section.efforts, `${label}: the rules would rewrite it`);
    const deep = reasoningFromTable(withReasoningRow(shown, "high", { name: " Deep " }), apiType, dialect, from);
    const { names: _names, ...sent } = section as ModelReasoning;
    assert.deepEqual(deep, { reasoning: { ...sent, names: { ...(section as ModelReasoning).names, high: "Deep" } }, issues: [] }, label);
    assert.equal(JSON.stringify(Object.keys(deep.reasoning!)), JSON.stringify(["efforts", "defaultEffort", "names"]), `${label}: key order`);
    const unnamed = reasoningFromTable(withReasoningRow(shown, "off", { name: "" }), apiType, dialect, from);
    assert.deepEqual(unnamed, { reasoning: sent, issues: [] }, `${label}: no name left`);
    // a rename with an issue blocks Save; any other edit with it: the rules
    const offShown = (section as ModelReasoning).names?.off ?? en.chat.effortLevels.off;
    assert.deepEqual(reasoningFromTable(withReasoningRow(shown, "high", { name: offShown }), apiType, dialect, from), { reasoning: undefined, issues: [{ code: "duplicate_name", name: offShown, levels: ["off", "high"] }] }, label);
    const alsoEdited = withReasoningRow(withReasoningRow(shown, "high", { name: "Deep" }), "off", { offered: false });
    assert.deepEqual(reasoningFromTable(alsoEdited, apiType, dialect, from), reasoningFromTable(alsoEdited, apiType, dialect), `${label}: rename and remove`);
    // on another endpoint a rename does not keep the stored values either
    const otherApi: ModelApiType = apiType === "anthropic-messages" ? "openai-chat" : "anthropic-messages";
    const renamedOther = withReasoningRow(shown, "high", { name: "Deep" });
    assert.deepEqual(reasoningFromTable(renamedOther, otherApi, "none", from), reasoningFromTable(renamedOther, otherApi, "none"), `${label} -> ${otherApi}`);
  }
});

/** What saving the table of `stored` after an edit elsewhere stores (the editor's documented rules), as an oracle. */
const expectedResave = (stored: ModelReasoning, apiType: ModelApiType, dialect: ModelDialectId) => {
  const efforts: Record<string, unknown> = {};
  const issues: Array<Record<string, unknown>> = [];
  for (const level of REASONING_EFFORTS) {
    if (!Object.prototype.hasOwnProperty.call(stored.efforts, level)) continue;
    const value = stored.efforts[level];
    const text = value === null || value === undefined ? "" : String(value).trim();
    if (level === "off") {
      efforts.off = reasoningOffSendsValue(apiType, dialect) && text ? text : null;
    } else if (!text) {
      efforts[level] = level;
    } else if (apiType === "anthropic-messages" && /^[0-9]+$/.test(text)) {
      const budget = Number(text);
      if (Number.isSafeInteger(budget) && budget > 0) efforts[level] = budget;
      else issues.push({ code: "invalid_budget", level });
    } else {
      efforts[level] = text;
    }
  }
  // stored names are valid already; only two levels sharing one is an issue for the editor
  const named = expectedNames(stored.names ?? {}, Object.keys(stored.efforts) as ReasoningEffort[]);
  issues.push(...named.issues);
  return issues.length > 0
    ? { reasoning: undefined, issues }
    : {
        reasoning: {
          efforts,
          defaultEffort: stored.defaultEffort,
          ...(Object.keys(named.names).length > 0 ? { names: named.names } : {}),
        },
        issues: [],
      };
};

runCase("property: a stored section opens as its table, saves unchanged when untouched and re-saves by the rules when edited (5000 sections)", () => {
  const seed = 0x2ea5_0a1;
  const rand = prng(seed);
  const pick = <T>(values: readonly T[]): T => values[Math.floor(rand() * values.length)];
  const strings = ["low", "high", "x-high", "enabled", "none", "minimal", " padded ", "007", "123", "0", "1.5"];
  let untouchedDiffers = 0;
  let resaved = 0;
  let named = 0;
  let renamedKept = 0;
  let renamedRulesDiffer = 0;
  for (let i = 0; i < 5000; i += 1) {
    const [apiType, dialect] = pick(ENDPOINTS);
    const efforts: Record<string, unknown> = {};
    for (const level of REASONING_EFFORTS) {
      if (rand() < 0.45) continue;
      const roll = rand();
      efforts[level] =
        level === "off" && roll < 0.4
          ? null
          : roll < 0.7
            ? pick(strings)
            : apiType === "anthropic-messages"
              ? 1 + Math.floor(rand() * 64000)
              : pick(strings);
    }
    const names: Record<string, unknown> = {};
    for (const level of REASONING_EFFORTS) {
      if (rand() < 0.3) names[level] = pick(["Ultra", "ultra", "Deep", " Pad ", "", "x".repeat(25), "Max", 7]);
    }
    const raw = { efforts, defaultEffort: pick([...REASONING_EFFORTS, "bogus"]), ...(rand() < 0.6 ? { names } : {}) };
    const stored = normalizeModelReasoning(raw, apiType);
    const label = `seed=${seed} i=${i} ${apiType}/${dialect} ${JSON.stringify(raw)}`;
    const opened = reasoningTableFrom(raw, apiType);
    if (!stored) {
      assert.equal(opened.enabled, false, label);
      continue;
    }
    // the table shows the stored section
    assert.equal(opened.enabled, true, label);
    assert.equal(opened.defaultEffort, stored.defaultEffort, label);
    for (const level of REASONING_EFFORTS) {
      const has: boolean = Object.prototype.hasOwnProperty.call(stored.efforts, level);
      assert.equal(opened.rows[level].offered, has, `${label} ${level}`);
      const value: unknown = stored.efforts[level];
      assert.equal(opened.rows[level].text, has ? (value === null ? "" : String(value)) : reasoningPlaceholder(level), `${label} ${level}`);
      assert.equal(opened.rows[level].name, stored.names?.[level] ?? "", `${label} ${level}: name`);
    }
    if (stored.names) named += 1;
    // untouched (or edited and edited back): the stored section, as stored
    const asOpened = { reasoning: raw, apiType, dialect };
    assert.deepEqual(reasoningFromTable(opened, apiType, dialect, asOpened), { reasoning: stored, issues: [] }, label);
    const someLevel = pick(REASONING_EFFORTS);
    const editedBack = withReasoningRow(withReasoningRow(opened, someLevel, { text: "edited" }), someLevel, { text: opened.rows[someLevel].text });
    assert.deepEqual(reasoningFromTable(editedBack, apiType, dialect, asOpened).reasoning, stored, label);
    // without the opened section (an edit elsewhere): the rules
    const resave = reasoningFromTable(opened, apiType, dialect);
    assert.deepEqual(resave, expectedResave(stored, apiType, dialect), label);
    // the same table after an API or dialect change: the rules of the new endpoint, never the stored section
    const [otherApi, otherDialect] = pick(ENDPOINTS.filter(([a, d]) => a !== apiType || d !== dialect));
    assert.deepEqual(reasoningFromTable(opened, otherApi, otherDialect, asOpened), reasoningFromTable(opened, otherApi, otherDialect), `${label} -> ${otherApi}/${otherDialect}`);
    if (resave.reasoning) {
      resaved += 1;
      // a section without issues is valid as stored, and offers the levels the table offers
      assert.deepEqual(validateModelReasoning(resave.reasoning, apiType).issues, [], label);
      assert.deepEqual(normalizeModelReasoning(resave.reasoning, apiType), resave.reasoning, label);
      assert.deepEqual(Object.keys(resave.reasoning.efforts), Object.keys(stored.efforts), label);
      if (JSON.stringify(resave.reasoning) !== JSON.stringify(stored)) untouchedDiffers += 1;
    }
    // a real edit is saved as edited
    const edited = withReasoningRow(opened, "max", { offered: true, text: "edited-max" });
    const editedResult = reasoningFromTable(edited, apiType, dialect, asOpened);
    if (editedResult.reasoning) assert.equal(editedResult.reasoning.efforts.max, "edited-max", label);
    // a rename only: the stored values and default as stored, the names as typed (or the name issues)
    const renamedLevel = pick(Object.keys(stored.efforts) as ReasoningEffort[]);
    const renamedResult = reasoningFromTable(withReasoningRow(opened, renamedLevel, { name: `Zq ${renamedLevel}` }), apiType, dialect, asOpened);
    const expectedRenamed = expectedNames({ ...stored.names, [renamedLevel]: `Zq ${renamedLevel}` }, Object.keys(stored.efforts) as ReasoningEffort[]);
    if (expectedRenamed.issues.length > 0) {
      assert.deepEqual(renamedResult, { reasoning: undefined, issues: expectedRenamed.issues }, `${label} rename ${renamedLevel}`);
    } else {
      const { names: _storedNames, ...sentStored } = stored;
      assert.deepEqual(renamedResult, { reasoning: { ...sentStored, names: expectedRenamed.names }, issues: [] }, `${label} rename ${renamedLevel}`);
      renamedKept += 1;
      if (JSON.stringify(resave.reasoning?.efforts) !== JSON.stringify(stored.efforts)) renamedRulesDiffer += 1;
    }
  }
  assert.ok(renamedKept > 1500, `renames saved: ${renamedKept}`);
  assert.ok(renamedRulesDiffer > 300, `renames of sections the rules would rewrite: ${renamedRulesDiffer}`);
  // the untouched rule matters: re-saving by the rules would have rewritten many of these sections
  assert.ok(untouchedDiffers > 300, `sections the rules would rewrite: ${untouchedDiffers}`);
  assert.ok(resaved > 1500, `sections re-saved: ${resaved}`);
  assert.ok(named > 1000, `sections with names: ${named}`);
});

runCase("reasoning table: an untouched section is kept only on the API and dialect the model was opened with", () => {
  // a Chat model with a digit value and a typed off value, switched to Anthropic Messages without touching the table
  const chat = { efforts: { off: "none", low: "1024", high: "high" }, defaultEffort: "high" };
  const chatTable = reasoningTableFrom(chat, "openai-chat");
  const fromChat = { reasoning: chat, apiType: "openai-chat", dialect: "none" } as const;
  assert.deepEqual(reasoningFromTable(chatTable, "openai-chat", "none", fromChat).reasoning, normalizeModelReasoning(chat, "openai-chat"));
  assert.deepEqual(reasoningFromTable(chatTable, "anthropic-messages", "none", fromChat), {
    reasoning: { efforts: { off: null, low: 1024, high: "high" }, defaultEffort: "high" },
    issues: [],
  });
  // only the dialect changes: OpenRouter sends the off value, DeepSeek turns thinking off with its own field
  const openRouter = { efforts: { off: "none", high: "high" }, defaultEffort: "high" };
  const fromOpenRouter = { reasoning: openRouter, apiType: "openai-chat", dialect: "openrouter" } as const;
  const openRouterTable = reasoningTableFrom(openRouter, "openai-chat");
  assert.deepEqual(reasoningFromTable(openRouterTable, "openai-chat", "openrouter", fromOpenRouter).reasoning, normalizeModelReasoning(openRouter, "openai-chat"));
  assert.deepEqual(reasoningFromTable(openRouterTable, "openai-chat", "deepseek", fromOpenRouter).reasoning, { efforts: { off: null, high: "high" }, defaultEffort: "high" });
  // the editor passes the stored section with the endpoint the model resolved to when it opened
  const editor = readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "ModelEditor.tsx"), "utf8").replace(/\s+/g, " ");
  for (const expected of [
    "const endpoint = existing ? resolveModelEndpoint(existing) : undefined;",
    "openedReasoning: endpoint ? { reasoning: existing?.reasoning, apiType: endpoint.apiType, dialect: endpoint.dialect, } : undefined,",
    "reasoningFromTable( reasoningTable, endpoint.apiType, endpoint.dialect, opened.openedReasoning, );",
  ]) {
    assert.equal(editor.split(expected).length - 1, 1, `ModelEditor: ${expected}`);
  }
});

runCase("property: any table without issues saves a valid section with the offered levels and the clamped default (5000 tables)", () => {
  const seed = 0x7ab1e;
  const rand = prng(seed);
  const pick = <T>(values: readonly T[]): T => values[Math.floor(rand() * values.length)];
  const texts = ["", "  ", "low", " high ", "x", "0", "4096", "1e3", "-1", "none", "9007199254740992"];
  const nameTexts = ["", "", "", " ", "Ultra", "ultra ", "Deep", "Adaptive", "x".repeat(25), "a\tb", "High", " low", "MAX", "高", "Extra High", "xhigh", "Min", "Ul\u200btra", "Ultra\ufe0f", "\u0301", "Ul\ud800tra", "e\u0301"];
  const counts = { ok: 0, noLevels: 0, budget: 0, names: 0, named: 0, standardClash: 0 };
  for (let i = 0; i < 5000; i += 1) {
    const [apiType, dialect] = pick(ENDPOINTS);
    const offered = REASONING_EFFORTS.filter(() => rand() < 0.4);
    const texted: Partial<Record<ReasoningEffort, string>> = {};
    const nameTyped: Partial<Record<ReasoningEffort, string>> = {};
    for (const level of REASONING_EFFORTS) texted[level] = pick(texts);
    for (const level of REASONING_EFFORTS) nameTyped[level] = pick(nameTexts);
    const t = table(offered, pick(REASONING_EFFORTS), texted, nameTyped);
    const label = `seed=${seed} i=${i} ${apiType}/${dialect} ${JSON.stringify(t)}`;
    const result = reasoningFromTable(t, apiType, dialect);
    if (offered.length === 0) {
      assert.deepEqual(result, { reasoning: undefined, issues: [{ code: "no_levels" }] }, label);
      counts.noLevels += 1;
      continue;
    }
    const expected = expectedNames(nameTyped, offered);
    const budgetIssues = result.issues.filter((issue) => issue.code === "invalid_budget");
    assert.deepEqual(result.issues.slice(budgetIssues.length), expected.issues, `${label}: name issues, after the budget ones`);
    if (result.issues.length > 0) {
      assert.equal(result.reasoning, undefined, label);
      if (budgetIssues.length > 0) assert.equal(apiType, "anthropic-messages", label);
      for (const issue of budgetIssues) {
        if (issue.code === "invalid_budget") assert.ok(offered.includes(issue.level) && issue.level !== "off", label);
      }
      if (budgetIssues.length > 0) counts.budget += 1;
      if (expected.issues.length > 0) counts.names += 1;
      if (expected.issues.some((issue) => issue.code === "duplicate_name" && (issue.levels as ReasoningEffort[]).some((level) => !(nameTyped[level] ?? "").trim()))) counts.standardClash += 1;
      continue;
    }
    counts.ok += 1;
    const reasoning = result.reasoning as ModelReasoning;
    assert.deepEqual(validateModelReasoning(reasoning, apiType).issues, [], label);
    assert.deepEqual(Object.keys(reasoning.efforts), offered, label);
    assert.deepEqual(reasoning.names ?? {}, expected.names, label);
    if (reasoning.names) counts.named += 1;
    assert.equal(reasoning.defaultEffort, reasoningTableDefault(t), label);
    assert.equal(reasoning.defaultEffort, clampReasoningEffort(reasoning, t.defaultEffort), label);
    if (offered.includes("off") && !reasoningOffSendsValue(apiType, dialect)) assert.equal(reasoning.efforts.off, null, label);
  }
  assert.ok(counts.ok > 1000 && counts.noLevels > 0 && counts.budget > 100 && counts.names > 500 && counts.named > 300 && counts.standardClash > 200, JSON.stringify(counts));
});

runCase("request parameters: the reasoning section's fields are taken while it is on; presets naming them are hidden", () => {
  const expected: Record<string, string[]> = {
    "openai-chat/none": ["reasoning_effort"],
    "openai-chat/deepseek": ["thinking", "reasoning_effort"],
    "openai-chat/kimi": ["thinking"],
    "openai-chat/glm": ["thinking"],
    "openai-chat/openrouter": ["reasoning.effort"],
    "openai-responses/none": ["reasoning.effort"],
    "anthropic-messages/none": ["thinking", "output_config.effort"],
  };
  assert.deepEqual(Object.keys(expected).sort(), ENDPOINTS.map(([a, d]) => `${a}/${d}`).sort());
  for (const [apiType, dialect] of ENDPOINTS) {
    const model = { apiType, dialect };
    assert.deepEqual([...editorReasoningKeys(model, true)], expected[`${apiType}/${dialect}`], `${apiType}/${dialect}`);
    assert.equal(editorReasoningKeys(model, true), ownedReasoningRequestKeys(apiType, dialect), "the shared list itself");
    assert.deepEqual([...editorReasoningKeys(model, false)], [], `${apiType}/${dialect} off`);
  }
  // the same frozen lists every render (the parameters editor memoizes on them)
  assert.equal(editorReasoningKeys({ apiType: "openai-chat" }, false), editorReasoningKeys({ apiType: "anthropic-messages" }, false));
  assert.ok(Object.isFrozen(editorReasoningKeys({ apiType: "openai-chat" }, false)));
  assert.ok(Object.isFrozen(editorReasoningKeys({ apiType: "openai-chat" }, true)));
  // the dialect the base URL infers counts
  assert.deepEqual([...editorReasoningKeys({ apiType: "openai-chat", baseUrl: "https://api.deepseek.com/v1" }, true)], ["thinking", "reasoning_effort"]);
  assert.deepEqual([...editorReasoningKeys({ apiType: "openai-chat", dialect: "none", baseUrl: "https://api.deepseek.com/v1" }, true)], ["reasoning_effort"]);
  // a preset is hidden when a reasoning key is it or one of its members
  const keys = ["reasoning.effort", "reasoning_effort", "thinking", "output_config.effort"];
  for (const [preset, free] of [
    ["reasoning", false],
    ["reasoning_effort", false],
    ["thinking", false],
    ["output_config", false],
    ["output", true],
    ["thinking_budget", true],
    ["reasoning.effort", false],
    ["max_tokens", true],
    ["effort", true],
  ] as const) {
    assert.equal(requestParameterPresetIsFree(preset, keys), free, preset);
  }
  for (const preset of ["reasoning", "thinking", "output_config", "reasoning_effort"]) {
    assert.equal(requestParameterPresetIsFree(preset, []), true, `${preset}: free without a section`);
  }
  for (const translations of [en, zh]) {
    assert.ok(translations.settings.requestParameterReasoning("thinking").includes("thinking"));
  }
  // a Responses model at a level: the effort is taken; `reasoning.summary` (null too) is free, the manual way to
  // replace the summary GyShell asks for, and so is the deprecated `generate_summary` (sent as configured)
  const responses = { model: "gpt-5", apiType: "openai-responses", reasoning: { efforts: { high: "high" }, defaultEffort: "high" } } as unknown as ModelDefinition;
  const scope = { apiType: "openai-responses", reasoningKeys: editorReasoningKeys(responses, true) };
  const effort = validateModelRequestParameters({ reasoning: { effort: "low", summary: "concise" } }, scope);
  assert.equal(effort.valid, false);
  if (!effort.valid) assert.deepEqual(effort.issues.map((issue) => [issue.code, issue.key]), [["reasoning_key", "reasoning.effort"]]);
  for (const field of [{ reasoning: { summary: "concise" } }, { reasoning: { summary: null } }, { reasoning: { generate_summary: "auto" } }]) {
    assert.deepEqual(validateModelRequestParameters(field, scope), { valid: true, value: field, issues: [] }, JSON.stringify(field));
  }
});


runCase("dialect choice: OpenAI Chat only; Auto shows the dialect the base URL infers, junk shows Auto", () => {
  assert.deepEqual([...DIALECT_CHOICES], ["auto", ...MODEL_DIALECT_IDS]);
  assert.equal(editorShowsDialect("openai-chat"), true);
  assert.equal(editorShowsDialect("openai-responses"), false);
  assert.equal(editorShowsDialect("anthropic-messages"), false);
  // a junk API type is shown as OpenAI Chat, so it shows the choice too
  for (const junk of [undefined, null, "", "bogus"]) assert.equal(editorShowsDialect(junk), true, String(junk));

  for (const dialect of MODEL_DIALECT_IDS) assert.equal(editorDialectChoice(dialect), dialect);
  for (const junk of [undefined, null, "", "auto", "DeepSeek", "openai", 42, {}]) {
    assert.equal(editorDialectChoice(junk), "auto", JSON.stringify(junk));
  }

  for (const [host, dialect] of DIALECT_HOSTS) {
    assert.equal(inferredDialect(`https://${host}`), dialect, host);
    assert.equal(inferredDialect(`  https://${host.toUpperCase()}/v1///  `), dialect, `${host} spelled loosely`);
  }
  // the default endpoint, proxies, look-alike hosts and unparsable URLs use no dialect
  for (const baseUrl of [
    undefined,
    "",
    "   ",
    "https://api.openai.com/v1",
    "https://proxy.example/deepseek",
    "https://api.deepseek.com.evil.example",
    "https://eu.openrouter.ai/api/v1",
    "not a url",
  ]) {
    assert.equal(inferredDialect(baseUrl), "none", String(baseUrl));
  }
});

runCase("picking a dialect: Auto removes the stored key, others store it; the backend resolves what the editor shows", () => {
  // shaped like a model definition: the dialect key is optional
  const base: { id: string; apiType: "openai-chat"; baseUrl: string; capabilities: { imageInput: "forbidden" }; dialect?: ModelDialectId } = {
    id: "m",
    apiType: "openai-chat",
    baseUrl: "https://api.moonshot.cn/v1",
    capabilities: { imageInput: "forbidden" },
  };
  const stored = withDialectChoice(base, "glm");
  assert.deepEqual(stored, { ...base, dialect: "glm" });
  const cleared = withDialectChoice(stored, "auto");
  assert.ok(!("dialect" in cleared), "Auto leaves no dialect key behind");
  assert.deepEqual(cleared, base);
  assert.deepEqual(withDialectChoice(base, "auto"), base);
  // the input is never mutated
  assert.equal(stored.dialect, "glm");
  assert.ok(!("dialect" in base));

  for (const choice of DIALECT_CHOICES) {
    const picked = withDialectChoice({ ...base, dialect: "openrouter" as const }, choice);
    assert.equal(editorDialectChoice(picked.dialect), choice, choice);
    // what the backend stores on save (normalizeBackendSettings: the item with its endpoint fields normalized)
    const saved = { ...picked, ...normalizeModelEndpointSettings(picked) };
    assert.equal(saved.dialect, choice === "auto" ? undefined : choice, `${choice}: stored as picked`);
    // the dialect requests use is the one the editor shows (Auto: the inferred one)
    assert.equal(resolveModelEndpoint(saved).dialect, choice === "auto" ? inferredDialect(base.baseUrl) : choice, choice);
    // other APIs drop a stored dialect when saved
    assert.equal(normalizeModelEndpointSettings({ ...picked, apiType: "anthropic-messages" }).dialect, undefined, choice);
  }
});


runCase("property: picking a dialect changes only the dialect; which switches show follows the API, not the dialect (4000 picks)", () => {
  const seed = 0xd1a_1ec7;
  const rand = prng(seed);
  const pick = <T>(values: readonly T[]): T => values[Math.floor(rand() * values.length)];
  const apiTypes = [...MODEL_API_TYPES, undefined, "bogus"];
  const dialects = [undefined, "junk", ...MODEL_DIALECT_IDS];
  const baseUrls = [undefined, "", "https://proxy.example/v1", ...DIALECT_HOSTS.map(([host]) => `https://${host}`)];
  let anthropicSwitches = 0;
  for (let i = 0; i < 4000; i += 1) {
    const before = {
      id: `m${i}`,
      apiType: pick(apiTypes),
      baseUrl: pick(baseUrls),
      dialect: pick(dialects) as ModelDialectId | undefined,
      maxOutputTokens: pick([undefined, 512]),
    };
    const choice = pick(DIALECT_CHOICES);
    const label = `seed=${seed} i=${i} ${JSON.stringify(before)} -> ${choice}`;
    const after = withDialectChoice(before, choice);
    assert.equal(editorDialectChoice(after.dialect), choice, label);
    const { dialect: _beforeDialect, ...beforeRest } = before;
    const { dialect: _afterDialect, ...afterRest } = after;
    assert.deepEqual(afterRest, beforeRest, label);
    const effective = resolveModelEndpoint(after as never).dialect;
    const apiType = editorApiType(after.apiType);
    if (apiType === "openai-chat") {
      assert.equal(effective, choice === "auto" ? inferredDialect(after.baseUrl) : choice, label);
    } else {
      assert.equal(effective, "none", label);
    }
    const reasoning = rand() < 0.5;
    const shown = (model: typeof before) =>
      MODEL_CAPABILITY_NAMES.filter((name) => editorShowsCapability(name, capabilitySwitchContext(model as never, reasoning, false)));
    const switches = shown(after);
    assert.deepEqual(switches, MODEL_CAPABILITY_NAMES.filter((name) => expectedShown(name, apiType, reasoning)), label);
    assert.deepEqual(switches, shown(before), `${label}: the dialect changes no switch`);
    if (switches.includes("midHistorySystem")) anthropicSwitches += 1;
    // idempotent: picking the same choice again changes nothing
    assert.deepEqual(withDialectChoice(after, choice), after, label);
  }
  assert.ok(anthropicSwitches > 400 && anthropicSwitches < 3600, `both visibilities were exercised (${anthropicSwitches})`);
});

runCase("labels and tooltips: every switch, the reasoning section and every dialect have en and zh text; Auto names the inferred dialect", () => {
  const upper = (name: string) => name.charAt(0).toUpperCase() + name.slice(1);
  for (const translations of [en, zh]) {
    const settings = translations.settings as unknown as Record<string, unknown>;
    const tooltips = translations.settings.tooltips as unknown as Record<string, unknown>;
    for (const key of [...MODEL_CAPABILITY_NAMES.map((name) => `modelCapability${upper(name)}`), "modelReasoning"]) {
      assert.equal(typeof settings[key], "string", key);
      assert.equal(typeof tooltips[key], "string", `tooltip ${key}`);
      assert.ok((settings[key] as string).trim().length > 0 && (tooltips[key] as string).trim().length > 0, key);
      // no switch text speaks of an Auto position any more
      assert.equal(/\bAuto\b|自动/.test(tooltips[key] as string), false, `tooltip ${key}`);
    }
    for (const key of ["reasoningColumnLevel", "reasoningColumnName", "reasoningColumnSentAs", "reasoningColumnDefault", "reasoningAddLevel", "reasoningRemoveLevel", "reasoningOffFixed", "reasoningOnFixed", "reasoningOffNoValue", "reasoningNoLevels", "modelSaveNoTest", "maxOutputTokensInvalid"]) {
      assert.equal(typeof settings[key], "string", key);
      assert.ok((settings[key] as string).trim().length > 0, key);
    }
    // the Offered column is gone: a level the list does not show is not offered
    assert.equal("reasoningColumnOffered" in settings, false);
    assert.deepEqual(Object.keys(translations.settings.reasoningColumnTooltips), ["level", "name", "sentAs", "default"]);
    for (const text of Object.values(translations.settings.reasoningColumnTooltips)) assert.ok(text.trim().length > 0, text);
    assert.ok(translations.settings.tooltips.modelDialect.trim().length > 0);
    const names = MODEL_DIALECT_IDS.map((dialect) => translations.settings.modelDialects[dialect]);
    assert.equal(new Set(names).size, names.length, "dialect names are distinct");
    // the dialect select (labelled Dialect) lists Auto with the inferred dialect, then the dialects by name
    const options = DIALECT_CHOICES.map((choice) =>
      choice === "auto"
        ? translations.settings.modelDialectAuto(translations.settings.modelDialects.deepseek)
        : translations.settings.modelDialects[choice],
    );
    assert.equal(new Set(options).size, options.length, "every option reads differently");
    for (const dialect of MODEL_DIALECT_IDS) {
      const name = translations.settings.modelDialects[dialect];
      assert.ok(name.trim().length > 0, dialect);
      assert.ok(translations.settings.modelDialectAuto(name).includes(name), dialect);
    }
    // every editor field has a short label
    assert.deepEqual(Object.keys(translations.settings.modelFields), ["name", "model", "apiType", "apiKey", "baseUrl", "dialect", "contextWindow", "maxOutputTokens"]);
    for (const label of Object.values(translations.settings.modelFields)) {
      assert.ok(label.trim().length > 0 && label.length <= 12, label);
    }
    // the hosts the dialect tooltip names infer a dialect
    for (const [host] of DIALECT_HOSTS) {
      if (host === "api.moonshot.cn") continue; // written as "api.moonshot.ai or .cn"
      assert.ok(translations.settings.tooltips.modelDialect.includes(host), host);
    }
  }
  assert.deepEqual(Object.keys(en.settings.modelDialects).sort(), [...MODEL_DIALECT_IDS].sort());
  assert.deepEqual(Object.keys(zh.settings.modelDialects).sort(), [...MODEL_DIALECT_IDS].sort());
  assert.deepEqual(Object.keys(zh.settings).sort(), Object.keys(en.settings).sort());
  assert.deepEqual(Object.keys(zh.settings.tooltips).sort(), Object.keys(en.settings.tooltips).sort());
  assert.deepEqual(Object.keys(zh.chat).sort(), Object.keys(en.chat).sort());
  assert.deepEqual(Object.keys(zh.chat.effortLevels), [...REASONING_EFFORTS]);
  assert.deepEqual(Object.keys(en.chat.effortLevels), [...REASONING_EFFORTS]);
});


runCase("API type: every API type is offered, a stored one is shown as stored, junk shows the default", () => {
  assert.deepEqual([...EDITOR_API_TYPES], ["openai-chat", "openai-responses", "anthropic-messages"]);
  assert.deepEqual([...EDITOR_API_TYPES].sort(), [...MODEL_API_TYPES].sort());
  for (const apiType of MODEL_API_TYPES) {
    assert.equal(editorApiType(apiType), apiType);
    for (const translations of [en, zh]) {
      assert.equal(typeof translations.settings.modelApiTypes[apiType], "string", apiType);
    }
  }
  for (const junk of [undefined, null, "", "bogus", "OPENAI-CHAT", 42, {}]) {
    assert.equal(editorApiType(junk), "openai-chat", JSON.stringify(junk));
  }
});

runCase("base URL placeholder: the URL a blank base URL reaches for the selected API", () => {
  assert.equal(defaultBaseUrl("openai-chat"), "https://api.openai.com/v1");
  assert.equal(defaultBaseUrl("openai-responses"), "https://api.openai.com/v1");
  assert.equal(defaultBaseUrl("anthropic-messages"), "https://api.anthropic.com");
  for (const apiType of MODEL_API_TYPES) {
    // the placeholder names the endpoint the backend resolves for a blank base URL
    assert.deepEqual(
      resolveModelEndpoint({ apiType, baseUrl: defaultBaseUrl(apiType) }),
      resolveModelEndpoint({ apiType }),
      apiType,
    );
    assert.ok(en.settings.baseUrlPlaceholder(defaultBaseUrl(apiType)).includes(defaultBaseUrl(apiType)), apiType);
    assert.ok(zh.settings.baseUrlPlaceholder(defaultBaseUrl(apiType)).includes(defaultBaseUrl(apiType)), apiType);
  }
});

runCase("max output tokens: blank is unset, a positive whole number is the cap, anything else cannot be saved", () => {
  for (const blank of ["", "   ", "\t\n"]) {
    const parsed = parseMaxOutputTokens(blank);
    assert.deepEqual(parsed, { valid: true }, JSON.stringify(blank));
    assert.equal("value" in parsed, false, "unset stores nothing");
  }
  const accepted: Array<[string, number]> = [
    ["1", 1],
    ["16", 16],
    [" 4096 ", 4096],
    ["007", 7],
    ["9007199254740991", 9007199254740991],
  ];
  for (const [text, value] of accepted) assert.deepEqual(parseMaxOutputTokens(text), { valid: true, value }, text);
  const refused = ["0", "000", "-5", "+5", "1.5", "1.0", "1e3", "0x10", "abc", "4 096", "4,096", "Infinity", "NaN", "\u0661\u0662", "9007199254740992", "99999999999999999999"];
  for (const text of refused) assert.deepEqual(parseMaxOutputTokens(text), { valid: false }, text);

  assert.equal(formatMaxOutputTokens(4096), "4096");
  assert.equal(formatMaxOutputTokens(1), "1");
  for (const junk of [undefined, null, 0, -1, 1.5, "4096", Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53, {}, [4096]]) {
    assert.equal(formatMaxOutputTokens(junk), "", String(junk));
  }

  // property: what the editor shows parses back to what is stored, and a valid entry shows as typed (without padding)
  const seed = 0x16_0007;
  const rand = prng(seed);
  for (let i = 0; i < 3000; i += 1) {
    const stored = 1 + Math.floor(rand() * (rand() < 0.5 ? 200000 : Number.MAX_SAFE_INTEGER - 1));
    assert.deepEqual(parseMaxOutputTokens(formatMaxOutputTokens(stored)), { valid: true, value: stored }, `seed=${seed} i=${i} ${stored}`);
    const typed = `${" ".repeat(Math.floor(rand() * 3))}${"0".repeat(Math.floor(rand() * 3))}${stored}${" ".repeat(Math.floor(rand() * 3))}`;
    const parsed = parseMaxOutputTokens(typed);
    assert.deepEqual(parsed, { valid: true, value: stored }, `seed=${seed} i=${i} ${JSON.stringify(typed)}`);
    assert.equal(formatMaxOutputTokens(parsed.value), String(stored));
  }
});

runCase("the list's Image tag follows the images switch; a model without one is not restricted; nothing else is listed", () => {
  for (const state of MODEL_CAPABILITY_STATES) {
    assert.deepEqual(
      modelListStatus({ capabilities: { imageInput: state } }),
      { image: state === "allowed" || state === "required" },
      state,
    );
  }
  // no switch (or junk): the backend does not restrict the model, settings normalization stores On for it
  for (const capabilities of [undefined, null, {}, { imageInput: "yes" }, { sampling: "forbidden" }, "imageInput", 42]) {
    assert.deepEqual(modelListStatus({ capabilities }), { image: true }, JSON.stringify(capabilities));
  }
  // a 2.0.0 probe result and the structured flags are not read: only the switch counts
  const legacy = {
    profile: { imageInputs: false, textOutputs: false, ok: false, error: "text: 401", supportsStructuredOutput: true },
    supportsStructuredOutput: true,
  };
  assert.deepEqual(modelListStatus(legacy as never), { image: true });
  assert.deepEqual(modelListStatus({ ...legacy, capabilities: { imageInput: "forbidden" } } as never), { image: false });
  assert.deepEqual(
    modelListStatus({ ...legacy, profile: { ...legacy.profile, imageInputs: true }, capabilities: { imageInput: "forbidden" } } as never),
    { image: false },
  );
});

runCase("property: only the images switch moves the Image tag (6000 items)", () => {
  const seed = 0x7a6_5;
  const rand = prng(seed);
  const pick = <T>(values: readonly T[]): T => values[Math.floor(rand() * values.length)];
  const states = [undefined, ...MODEL_CAPABILITY_STATES, "junk"];
  let shown = 0;
  for (let i = 0; i < 6000; i += 1) {
    const capabilities: Record<string, unknown> = {};
    for (const name of [...MODEL_CAPABILITY_NAMES, "thinking", "structuredJsonSchema", "forcedToolChoice", "sampling"]) {
      const state = pick(states);
      if (state !== undefined) capabilities[name] = state;
    }
    const item = {
      capabilities,
      profile: rand() < 0.5 ? { imageInputs: pick([true, false]), ok: pick([true, false]) } : undefined,
      supportsStructuredOutput: pick([undefined, true, false]),
    };
    const label = `seed=${seed} i=${i} ${JSON.stringify(item)}`;
    const image = capabilities.imageInput;
    const expected = image === "allowed" || image === "required" || !MODEL_CAPABILITY_STATES.includes(image as never);
    assert.deepEqual(modelListStatus(item as never), { image: expected }, label);
    if (expected) shown += 1;
  }
  assert.ok(shown > 1500 && shown < 4500, `both tags were exercised (${shown})`);
});

runCase("model card endpoint: the URL requests go to, its host and path, the resolved API and dialect", () => {
  // a blank base URL: the API's default URL, marked as the default
  for (const apiType of MODEL_API_TYPES) {
    for (const baseUrl of [undefined, null, "", "   ", 42]) {
      const card = modelCardEndpoint({ apiType, baseUrl });
      assert.equal(card.url, defaultBaseUrl(apiType), `${apiType} ${JSON.stringify(baseUrl)}`);
      assert.equal(card.isDefault, true);
      assert.equal(card.apiType, apiType);
    }
  }
  assert.equal(modelCardEndpoint({ apiType: "openai-chat" }).address, "api.openai.com/v1");
  assert.equal(modelCardEndpoint({ apiType: "anthropic-messages" }).address, "api.anthropic.com");
  // a stored URL: trimmed, trailing slashes gone; the port and the path are kept, the scheme is not
  assert.deepEqual(modelCardEndpoint({ apiType: "openai-chat", baseUrl: " https://openrouter.ai/api/v1/ " }), {
    apiType: "openai-chat",
    dialect: "openrouter",
    address: "openrouter.ai/api/v1",
    url: "https://openrouter.ai/api/v1",
    isDefault: false,
  });
  assert.equal(modelCardEndpoint({ baseUrl: "http://127.0.0.1:27893/api/v1" }).address, "127.0.0.1:27893/api/v1");
  assert.equal(modelCardEndpoint({ baseUrl: "HTTPS://API.DeepSeek.com" }).address, "api.deepseek.com");
  // a URL that cannot be parsed is shown as stored
  assert.equal(modelCardEndpoint({ baseUrl: "not a url" }).address, "not a url");
  // the API and dialect are the ones calls use (resolveModelEndpoint): junk API -> the default; dialects only on Chat
  for (const [host, dialect] of DIALECT_HOSTS) {
    for (const apiType of [...MODEL_API_TYPES, undefined, "bogus"]) {
      const model = { apiType, baseUrl: `https://${host}/v1` };
      const card = modelCardEndpoint(model);
      const resolved = resolveModelEndpoint(model);
      assert.equal(card.apiType, resolved.apiType, `${host} ${apiType}`);
      assert.equal(card.dialect, resolved.dialect, `${host} ${apiType}`);
      assert.equal(card.dialect, resolved.apiType === "openai-chat" ? dialect : "none", `${host} ${apiType}`);
    }
  }
  assert.equal(modelCardEndpoint({ apiType: "openai-chat", baseUrl: "https://openrouter.ai/api/v1", dialect: "kimi" }).dialect, "kimi");
  assert.equal(modelCardEndpoint({ apiType: "openai-responses", dialect: "kimi" }).dialect, "none");
});

runCase("model card reasoning: kind, offered levels in order with their values, the default; none without a usable section", () => {
  for (const reasoning of [undefined, null, {}, { efforts: {} }, { efforts: "low" }, "medium", 42]) {
    assert.equal(modelCardReasoning({ apiType: "openai-chat", reasoning }), undefined, JSON.stringify(reasoning));
  }
  assert.deepEqual(
    modelCardReasoning({ apiType: "openai-chat", reasoning: { efforts: { high: "high", off: "none", low: "low" }, defaultEffort: "low" } }),
    { kind: "effort", levels: [{ level: "off", value: "none" }, { level: "low", value: "low" }, { level: "high", value: "high" }], defaultEffort: "low" },
  );
  // Anthropic: numbers are budgets; off sends nothing and does not count
  const anthropic = (efforts: Record<string, unknown>) =>
    modelCardReasoning({ apiType: "anthropic-messages", reasoning: { efforts, defaultEffort: "low" } })?.kind;
  assert.equal(anthropic({ off: null, low: 1024, high: 16000 }), "budget");
  assert.equal(anthropic({ off: null, low: "low", high: "high" }), "effort");
  assert.equal(anthropic({ off: null, low: 1024, high: "high" }), "mixed");
  assert.equal(anthropic({ off: null }), "effort");
  // a number off Anthropic is not a valid value: the section keeps only what is valid
  assert.deepEqual(
    modelCardReasoning({ apiType: "openai-chat", reasoning: { efforts: { low: 1024, high: "high" }, defaultEffort: "high" } })?.levels,
    [{ level: "high", value: "high" }],
  );
  // Kimi and GLM switch thinking on or off only, whatever the values
  for (const baseUrl of ["https://api.moonshot.ai/v1", "https://open.bigmodel.cn/api/paas/v4"]) {
    assert.equal(
      modelCardReasoning({ apiType: "openai-chat", baseUrl, reasoning: { efforts: { off: null, high: "high" }, defaultEffort: "high" } })?.kind,
      "toggle",
      baseUrl,
    );
  }
  // what each level sends (the tooltip): on / off dialects no value at all, whatever is stored; elsewhere the
  // value, and a null off nothing (no off field) or thinking off (the API or dialect's own field)
  const sends = (model: { apiType: string; baseUrl?: string; reasoning: unknown }) => {
    const card = modelCardReasoning(model);
    assert.ok(card, JSON.stringify(model));
    return card.levels.map((row) => modelCardLevelSend(modelCardEndpoint(model), card, row));
  };
  for (const baseUrl of ["https://api.moonshot.ai/v1", "https://open.bigmodel.cn/api/paas/v4"]) {
    assert.deepEqual(
      sends({ apiType: "openai-chat", baseUrl, reasoning: { efforts: { off: null, low: "low", high: "high" }, defaultEffort: "high" } }),
      [{ kind: "thinkingOff" }, { kind: "thinkingOn" }, { kind: "thinkingOn" }],
      baseUrl,
    );
  }
  const offHigh = (off: unknown) => ({ efforts: { off, high: "high" }, defaultEffort: "high" });
  assert.deepEqual(sends({ apiType: "openai-chat", reasoning: offHigh("none") }), [{ kind: "value", value: "none" }, { kind: "value", value: "high" }]);
  assert.deepEqual(sends({ apiType: "openai-chat", reasoning: offHigh(null) }), [{ kind: "noValue" }, { kind: "value", value: "high" }]);
  assert.deepEqual(sends({ apiType: "openai-responses", reasoning: offHigh(null) }), [{ kind: "noValue" }, { kind: "value", value: "high" }]);
  assert.deepEqual(
    sends({ apiType: "openai-chat", baseUrl: "https://api.deepseek.com", reasoning: offHigh(null) }),
    [{ kind: "thinkingOff" }, { kind: "value", value: "high" }],
  );
  assert.deepEqual(
    sends({ apiType: "anthropic-messages", reasoning: { efforts: { off: null, low: 1024 }, defaultEffort: "low" } }),
    [{ kind: "thinkingOff" }, { kind: "value", value: 1024 }],
  );
  // property: the card lists exactly the stored section's levels, in canonical order, and its default
  const seed = 0xca_4d;
  const rand = prng(seed);
  for (let i = 0; i < 3000; i += 1) {
    const apiType = MODEL_API_TYPES[Math.floor(rand() * MODEL_API_TYPES.length)];
    const efforts: Record<string, unknown> = {};
    for (const level of REASONING_EFFORTS) {
      if (rand() < 0.5) continue;
      const roll = rand();
      efforts[level] = roll < 0.4 ? level : roll < 0.7 ? 1 + Math.floor(rand() * 32000) : roll < 0.85 ? null : "";
    }
    const reasoning = {
      efforts,
      defaultEffort: REASONING_EFFORTS[Math.floor(rand() * REASONING_EFFORTS.length)],
      ...(rand() < 0.5 ? { names: { max: "Ultra", low: " bad", high: "Deep", off: "Instant" } } : {}),
    };
    const label = `seed=${seed} i=${i} ${apiType} ${JSON.stringify(reasoning)}`;
    const section = normalizeModelReasoning(reasoning, apiType);
    const card = modelCardReasoning({ apiType, reasoning });
    if (!section) {
      assert.equal(card, undefined, label);
      continue;
    }
    assert.ok(card, label);
    assert.deepEqual(card.names, section.names, label);
    assert.deepEqual(card.levels.map(({ level }) => level), REASONING_EFFORTS.filter((level) => level in section.efforts), label);
    for (const { level, value } of card.levels) assert.equal(value, section.efforts[level], label);
    assert.equal(card.defaultEffort, section.defaultEffort, label);
    const sent = card.levels.filter(({ value }) => value !== null);
    const budgets = sent.filter(({ value }) => typeof value === "number").length;
    assert.equal(card.kind, budgets === 0 ? "effort" : budgets === sent.length ? "budget" : "mixed", label);
    if (apiType !== "anthropic-messages") assert.equal(budgets, 0, label);
    for (const row of card.levels) {
      assert.deepEqual(
        modelCardLevelSend(modelCardEndpoint({ apiType }), card, row),
        row.value === null
          ? { kind: reasoningOffSendsValue(apiType, "none") ? "noValue" : "thinkingOff" }
          : { kind: "value", value: row.value },
        label,
      );
    }
  }
});

runCase("model card texts: every reasoning kind and every card label exist in en and zh", () => {
  for (const translations of [en, zh]) {
    assert.deepEqual(Object.keys(translations.settings.modelReasoningKinds).sort(), ["budget", "effort", "mixed", "toggle"]);
    for (const text of [
      ...Object.values(translations.settings.modelReasoningKinds),
      translations.settings.modelCardEndpoint,
      translations.settings.modelCardDefaultUrl,
      translations.settings.modelCardApi,
      translations.settings.modelCardReasoning,
      translations.settings.modelCardNoReasoning,
      translations.settings.modelCardImage,
    ]) {
      assert.equal(typeof text, "string");
      assert.ok(text.trim().length > 0, text);
    }
  }
});

runCase("model cards: each delete button names its model; the None and reasoning lines are styled; switch rows show keyboard focus (source check)", () => {
  for (const translations of [en, zh]) {
    const named = translations.settings.deleteModelFor("GPT-5 nano");
    assert.ok(named.startsWith(translations.common.delete) && named.endsWith("GPT-5 nano"), named);
  }
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const flat = (file: string) => readFileSync(path.resolve(dir, file), "utf8").replace(/\s+/g, " ");
  const card = flat("ModelCard.tsx");
  for (const expected of [
    "const name = cardName(item.name); const deleteLabel = name ? t.settings.deleteModelFor(name) : t.common.delete;",
    "title={deleteLabel} aria-label={deleteLabel}",
  ]) {
    assert.equal(card.split(expected).length - 1, 1, `ModelCard: ${expected}`);
  }
  assert.equal(card.includes("t.common.delete}"), false, "ModelCard: no delete button named only Delete");
  // "None" and the reasoning line are the <dd>s themselves, so their rules must outweigh `.model-card-facts dd`
  const scss = flat("settings.scss");
  for (const expected of [
    ".model-card-muted, .model-card-facts dd.model-card-none { flex-shrink: 0; color: color-mix(in srgb, var(--fg) 50%, transparent); }",
    // the reasoning line never wraps; its kind ("Effort") and ladder stay whole
    ".model-card-facts dd.model-card-reasoning { flex-wrap: nowrap; overflow: hidden; }",
    ".model-card-kind { flex-shrink: 0; white-space: nowrap; }",
    // the default level's name (a model's own name may be long) is cut short instead of running past the row
    ".model-card-default { min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;",
    // a switch's checkbox is hidden, so its row shows keyboard focus (.editor-row:focus-within keeps rows quiet)
    ".editor-row-toggle:has(.switch input:focus-visible) { border-color: var(--accent); }",
  ]) {
    assert.equal(scss.split(expected).length - 1, 1, `settings.scss: ${expected}`);
  }
  // and no selector starts with them bare (after a rule, a comma or a comment)
  assert.equal(/(^|[},/]) ?\.model-card-(none|reasoning)\b/.test(scss), false, "settings.scss: no bare .model-card-none or .model-card-reasoning selector");
});

runCase("model rows: Duplicate is named by its model; a copy's name says it is a copy", () => {
  const duplicateOf = (name: unknown, t = en): string | undefined => {
    const item = { id: "m", name, model: "gpt-x", apiType: "openai-chat" } as unknown as ModelDefinition;
    let duplicated = 0;
    const html = renderToStaticMarkup(
      React.createElement(ModelCard, { t, item, onOpen() {}, onDuplicate() { duplicated += 1; }, onDelete() {} }),
    );
    assert.equal(duplicated, 0, "rendering duplicates nothing");
    const tag = /<button[^>]*class="icon-btn-sm model-duplicate-btn"[^>]*>/.exec(html)?.[0];
    assert.ok(tag, html);
    const title = /\stitle="([^"]*)"/.exec(tag)?.[1];
    const label = /\saria-label="([^"]*)"/.exec(tag)?.[1];
    assert.equal(title, label, "title and name agree");
    return label;
  };
  assert.equal(duplicateOf("GPT-5 nano"), "Duplicate model: GPT-5 nano");
  assert.equal(duplicateOf("GPT-5 nano", zh), "创建模型副本：GPT-5 nano");
  assert.equal(duplicateOf("   "), en.common.duplicate, "no name: plain Duplicate");
  assert.equal(duplicateOf(undefined, zh), zh.common.duplicate);
  // the name a copy starts with
  assert.equal(en.common.copyName("Codex High"), "Codex High copy");
  assert.equal(zh.common.copyName("Codex High"), "Codex High 副本");
  assert.equal(en.common.copyName(""), "Copy");
  assert.equal(zh.common.copyName(""), "副本");
});

runCase("a model or profile stored without a string name: the cards still render, and their buttons use the plain names", () => {
  // settings normalization keeps a stored name as it is (a raw settings write can leave it out or give another type)
  for (const [stored, shown] of [
    ["GPT-5 nano", "GPT-5 nano"],
    ["  padded\t", "padded"],
    ["   ", ""],
    ["", ""],
    [undefined, ""],
    [null, ""],
    [7, ""],
    [true, ""],
    [{ en: "x" }, ""],
    [["x"], ""],
  ] as const) {
    assert.equal(cardName(stored), shown, JSON.stringify(stored));
  }
  // the real model card renders each, named with its name or plain "Delete"
  const deleteLabelOf = (name: unknown, t = en): string => {
    const item = { id: "m", name, model: "gpt-x", apiType: "openai-chat" } as unknown as ModelDefinition;
    const html = renderToStaticMarkup(React.createElement(ModelCard, { t, item, onOpen() {}, onDuplicate() {}, onDelete() {} }));
    const label = /class="icon-btn-sm danger model-delete-btn" title="([^"]*)" aria-label="([^"]*)"/.exec(html);
    assert.ok(label, `delete button rendered for ${JSON.stringify(name)}`);
    assert.equal(label[1], label[2], "title and name agree");
    return label[2];
  };
  for (const missing of [undefined, null, 7, "  "]) assert.equal(deleteLabelOf(missing), en.common.delete, JSON.stringify(missing));
  assert.equal(deleteLabelOf(" GPT-5 nano "), en.settings.deleteModelFor("GPT-5 nano"));
  assert.equal(deleteLabelOf(undefined, zh), zh.common.delete);
  // the name button opens the editor: a named model's button reads its name; without one it is named by the
  // model ID, or plain "Edit Model" when that is blank too
  const openButtonOf = (name: unknown, model: unknown, t = en): { text: string; title?: string; label?: string } => {
    const item = { id: "m", name, model, apiType: "openai-chat" } as unknown as ModelDefinition;
    const html = renderToStaticMarkup(React.createElement(ModelCard, { t, item, onOpen() {}, onDuplicate() {}, onDelete() {} }));
    const button = /<button type="button" class="model-name"([^>]*)>([^<]*)<\/button>/.exec(html);
    assert.ok(button, `name button rendered for ${JSON.stringify(name)}`);
    const attr = (key: string) => new RegExp(`\\b${key}="([^"]*)"`).exec(button[1])?.[1];
    return { text: button[2], title: attr("title"), label: attr("aria-label") };
  };
  assert.deepEqual(openButtonOf("GPT-5 nano", "gpt-5-nano"), { text: "GPT-5 nano", title: "GPT-5 nano", label: undefined });
  for (const missing of [undefined, null, 7, "", "   "]) {
    const button = openButtonOf(missing, " gpt-5-nano ");
    assert.equal(button.label, "gpt-5-nano", JSON.stringify(missing));
    assert.equal(button.title, "gpt-5-nano", JSON.stringify(missing));
  }
  for (const model of [undefined, "", "  ", 7]) {
    assert.equal(openButtonOf(undefined, model).label, en.settings.editModel, JSON.stringify(model));
    assert.equal(openButtonOf(undefined, model, zh).label, zh.settings.editModel, JSON.stringify(model));
  }
  // both cards read the name through cardName, never with a string method on the stored value (spaces collapsed,
  // so a call split over lines, an optional call and a cast are seen too); the profile spec renders the profile card
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const stringCall = /\b(?:item|profile|p|m) ?\?? ?\. ?name ?(?:as [\w<>]+ ?\) ?)?\?? ?\. ?\w+ ?\(/;
  for (const call of ["profile.name.trim()", "profile.name?.trim()", "profile.name\n  .trim()", "(profile.name as string).trim()", "item.name?.toLowerCase()"]) {
    assert.equal(stringCall.test(call.replace(/\s+/g, " ")), true, call);
  }
  for (const safe of ["cardName(profile.name)", "label: m.name }", "String(profile.name).trim()", "value={profile.name}"]) {
    assert.equal(stringCall.test(safe), false, safe);
  }
  for (const [file, expected] of [
    ["ModelCard.tsx", "const name = cardName(item.name);"],
    ["ModelProfileCards.tsx", "const name = cardName(profile.name);"],
  ] as const) {
    const source = readFileSync(path.resolve(dir, file), "utf8").replace(/\s+/g, " ");
    assert.equal(source.split(expected).length - 1, 1, `${file}: ${expected}`);
    assert.equal(stringCall.test(source), false, `${file}: no string method on a stored name`);
  }
});

runCase("the Settings window has no model test, structured output, forced tool, thinking or temperature control left", () => {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const read = (file: string) => [file, readFileSync(path.resolve(dir, file), "utf8")] as const;
  // the Settings view and its model editor
  const view = ["SettingsView.tsx", "ModelEditor.tsx"].map(read);
  // with the model and profile cards, the reasoning table and the request parameters: every file the model settings
  // render from
  const views = [
    ...view,
    ...["ModelCard.tsx", "ModelProfileCards.tsx", "ModelReasoningEditor.tsx", "ModelRequestParametersEditor.tsx"].map(read),
  ];
  for (const gone of [
    "structuredOutputMode",
    "supportsStructuredOutput",
    "supportsObjectToolChoice",
    "supportStructuredOutput",
    "forcedToolChoice",
    "modelCapabilityThinking",
    "lastTestNote",
    "modelLastTest",
    "model-test-note",
    "model-error",
    "readiness",
    "Structured",
    "NoActive",
    "Stateless",
    "existing?.profile",
    "item.profile",
    // the Send Temperature switch: GyShell sends no temperature of its own
    "sampling",
    "modelCapabilitySampling",
    "Thermometer",
  ]) {
    for (const [file, source] of views) assert.equal(source.includes(gone), false, `${file}: ${gone}`);
  }
  for (const gone of ["TriSwitch", "tri-switch", "switchAuto", "SWITCH_MODES", "computeTagColumnWidth", "modelMetaColumnVars", "models-list"]) {
    for (const [file, source] of view) assert.equal(source.includes(gone), false, `${file}: ${gone}`);
  }
  const scss = readFileSync(path.resolve(dir, "settings.scss"), "utf8");
  for (const gone of [".model-test-note", ".model-error", ".tag.structured", "--model-meta-col", ".tri-switch", ".models-list", ".model-item", ".tag.ghost"]) {
    assert.equal(scss.includes(gone), false, `settings.scss: ${gone}`);
  }
  for (const [language, translations] of [["en", en], ["zh", zh]] as const) {
    const settings = translations.settings as unknown as Record<string, unknown>;
    const tooltips = translations.settings.tooltips as unknown as Record<string, unknown>;
    for (const key of ["supportStructuredOutput", "modelCapabilityForcedToolChoice", "modelCapabilityThinking", "modelCapabilitySampling", "modelLastTestFailed", "modelLastTestNotes"]) {
      assert.equal(key in settings, false, `${language} settings.${key}`);
      assert.equal(key in tooltips, false, `${language} tooltips.${key}`);
    }
    // no model text promises a test or a structured output switch
    const modelTexts = Object.entries({ ...settings, ...Object.fromEntries(Object.entries(tooltips).map(([k, v]) => [`tooltip.${k}`, v])) })
      .filter(([key, value]) => /model/i.test(key) && typeof value === "string") as Array<[string, string]>;
    assert.ok(modelTexts.length > 10, `${language}: model texts found (${modelTexts.length})`);
    for (const [key, text] of modelTexts) {
      for (const stale of [/model test/i, /the test\b/i, /structured output/i, /forced tool/i, /Thinking is On/, /模型测试/, /自动测试/, /强制/, /“思考”为开/]) {
        assert.equal(stale.test(text), false, `${language} ${key}: ${stale}`);
      }
    }
  }
});

runCase("the API key: Save is refused only for a key that cannot be sent; no key and keys with whitespace around them can be saved", () => {
  for (const raw of [undefined, null, "", "  ", "\t\r\n", "sk-x", "  sk-x \n", "my local key", "\u00a0sk\ufeff", "~!@#$%^&*()_+{}|:<>?"]) {
    assert.equal(apiKeyCanBeSaved(raw), true, JSON.stringify(raw));
  }
  for (const raw of ["sk-a\nX-Injected: yes", " sk-a\r\nb ", "sk-\u0000", "sk-\u007f", "sk-\u00e9", "sk-\u0436", "sk-\u2028x", "sk-\u{1f511}"]) {
    assert.equal(apiKeyCanBeSaved(raw), false, JSON.stringify(raw));
  }
  // the row says why, in both languages
  assert.ok(en.settings.apiKeyInvalid.length > 0);
  assert.ok(zh.settings.apiKeyInvalid.length > 0);
  assert.notEqual(zh.settings.apiKeyInvalid, en.settings.apiKeyInvalid);

  // the editor (rendered only in the app) uses this rule for its Save button, its save handler and the key row; the
  // reasoning table's issues block Save too. An invalid key or max output shows why on a line under the field, and
  // the input points at that line (aria-describedby). A Select's row is not a <label> (its click would reopen the
  // list) and the Select is named instead.
  const editor = readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "ModelEditor.tsx"), "utf8").replace(/\s+/g, " ");
  for (const expected of [
    "const apiKeyValid = apiKeyCanBeSaved(draft.apiKey);",
    "const canSave = requestParametersValid && maxOutputTokensValid && apiKeyValid && reasoningResult.issues.length === 0;",
    "if (!canSave) return;",
    "disabled={!draft.name || !draft.model || !canSave || isSaving}",
    "const apiKeyError = apiKeyValid ? undefined : { id: `${errorIdPrefix}api-key`, text: t.settings.apiKeyInvalid };",
    "const maxOutputTokensError = maxOutputTokensValid ? undefined : { id: `${errorIdPrefix}max-output`, text: t.settings.maxOutputTokensInvalid, };",
    "label={t.settings.modelFields.apiKey} error={apiKeyError} >",
    "aria-invalid={!apiKeyValid} aria-describedby={apiKeyError?.id}",
    "title={t.settings.tooltips.modelMaxOutputTokens} error={maxOutputTokensError} >",
    "aria-invalid={!maxOutputTokensValid} aria-describedby={maxOutputTokensError?.id}",
    '<div id={props.error.id} className="editor-field-error">',
    'const Row = props.select ? "div" : "label";',
    'select > <Select className="editor-select" ariaLabel={t.settings.modelFields.apiType}',
    'select > <Select className="editor-select" ariaLabel={t.settings.modelFields.dialect}',
  ]) {
    assert.equal(editor.split(expected).length - 1, 1, `ModelEditor: ${expected}`);
  }
  // every Select row of the editor's fields is marked, so no <label> wraps a Select
  const fields = editor.slice(editor.indexOf('<div className="editor-fields">'), editor.indexOf('<div className="editor-switches">'));
  assert.ok(fields.includes("<EditorField"), "the editor's fields");
  assert.equal(fields.split("<Select ").length - 1, 2, "the API and dialect selects");
  assert.equal(fields.split(" select > <Select ").length - 1, 2, "ModelEditor: a Select row without `select`");
});

runCase("the reasoning list renders the added levels only (place, name, value, default, remove) and one add button per other level", () => {
  const render = (
    shown: ReasoningTable,
    apiType: ModelApiType = "openai-chat",
    dialect: ModelDialectId = "none",
    translations: typeof en = en,
    disabled = false,
  ): string =>
    renderToStaticMarkup(
      React.createElement(ModelReasoningEditor, {
        t: translations,
        table: shown,
        apiType,
        dialect,
        issues: reasoningFromTable(shown, apiType, dialect).issues,
        disabled,
        onChange() {},
      }),
    );
  /** the opening tag of the control named `label` */
  const tagOf = (html: string, label: string): string => {
    const tag = new RegExp(`<(input|button)[^>]*aria-label="${label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"[^>]*>`).exec(html);
    assert.ok(tag, `control ${label}`);
    return tag[0];
  };
  const named = table(["off", "high", "max"], "high", { max: "ultra" }, { max: "Ultra" });
  const html = render(named);
  assert.deepEqual([...html.matchAll(/<td class="reasoning-level">([^<]*)<\/td>/g)].map((m) => m[1]), ["Off", "High", "Max"], "one row per added level, by its place");
  assert.deepEqual([...html.matchAll(/<th title="[^"]*">([^<]*)<\/th>/g)].map((m) => m[1]), ["Level", "Name", "Sent as", "Default"], "every column has its tooltip");
  assert.ok(html.includes(`<th aria-label="${en.settings.reasoningRemoveLevel}"></th>`), "the remove column is named");
  assert.equal(html.split('type="checkbox"').length - 1, 1, "no Offered checkbox: only the Reasoning Model switch");
  // the name: the stored one, the standard name as placeholder, the length limit
  const maxName = tagOf(html, "Max: Name");
  for (const part of ['value="Ultra"', 'placeholder="Max"', 'maxLength="24"']) assert.ok(maxName.includes(part), `${maxName}: ${part}`);
  assert.ok(tagOf(html, "High: Name").includes('value=""'), "no name of its own: blank");
  // the placeholder is what a blank name shows: the chat's standard name, not the editor's long one
  const long = render(table(["minimal", "xhigh"], "xhigh"));
  assert.ok(tagOf(long, "Minimal: Name").includes(`placeholder="${en.chat.effortLevels.minimal}"`), "Min");
  assert.ok(tagOf(long, "Extra High: Name").includes(`placeholder="${en.chat.effortLevels.xhigh}"`), "XHigh");
  assert.ok(tagOf(render(table(["xhigh"], "xhigh"), "openai-chat", "none", zh), `${zh.settings.reasoningLevels.xhigh}: ${zh.settings.reasoningColumnName}`).includes(`placeholder="${zh.chat.effortLevels.xhigh}"`));
  // each control carries its level, which the focus moves use
  for (const label of ["Max: Name", "Max: Remove level"]) assert.ok(tagOf(html, label).includes('data-level="max"'), label);
  assert.ok(tagOf(html, "Add level: Low").includes('data-level="low"'));
  assert.ok(tagOf(html, "Max: Sent as").includes('value="ultra"'));
  assert.ok(tagOf(html, "Off: Sent as").includes(`placeholder="${en.settings.reasoningOffNoValue}"`));
  assert.ok(tagOf(html, "High: Default").includes('checked=""'), "the default is marked");
  assert.equal(tagOf(html, "Max: Default").includes("checked"), false);
  assert.deepEqual([...html.matchAll(/aria-label="([^"]*): Remove level"/g)].map((m) => m[1]), ["Off", "High", "Max"]);
  assert.deepEqual([...html.matchAll(/aria-label="Add level: ([^"]*)"/g)].map((m) => m[1]), ["Minimal", "Low", "Medium", "Extra High"]);
  assert.equal(html.includes('class="reasoning-error"'), false, "nothing blocks Save");
  // where off turns thinking off with its own field, the off row has no value box
  const deepseek = render(named, "openai-chat", "deepseek");
  assert.ok(deepseek.includes(en.settings.reasoningOffFixed));
  assert.equal(deepseek.includes('aria-label="Off: Sent as"'), false);
  /** the issue lines: their ids and texts */
  const errorLines = (shownHtml: string) =>
    [...shownHtml.matchAll(/<div class="reasoning-error" id="([^"]*)">([^<]*)<\/div>/g)].map((m) => ({ id: m[1], text: m[2] }));
  /** the ids of the issue lines the control named `label` points at */
  const describedBy = (shownHtml: string, label: string): string[] => {
    const ids = / aria-describedby="([^"]*)"/.exec(tagOf(shownHtml, label))?.[1].split(" ") ?? [];
    for (const id of ids) assert.ok(errorLines(shownHtml).some((line) => line.id === id), `${label}: ${id} is an issue line`);
    return ids;
  };
  assert.deepEqual(describedBy(html, "Max: Name"), [], "no issue: no description");
  // a shared name marks both names and says why; both point at the line that says it
  const shared = render(table(["low", "high"], "high", {}, { low: "Deep", high: "deep" }));
  assert.ok(tagOf(shared, "Low: Name").includes('aria-invalid="true"'));
  assert.ok(tagOf(shared, "High: Name").includes('aria-invalid="true"'));
  const sharedLines = errorLines(shared);
  assert.deepEqual(sharedLines.map((line) => line.text), [en.settings.reasoningDuplicateName("Deep")], "the issue line, spelled as the first level spells it");
  assert.deepEqual(describedBy(shared, "Low: Name"), [sharedLines[0].id]);
  assert.deepEqual(describedBy(shared, "High: Name"), [sharedLines[0].id]);
  // a name that reads as the standard name of a level left blank marks both
  const standard = render(table(["low", "high"], "high", {}, { low: "High" }));
  assert.ok(tagOf(standard, "Low: Name").includes('aria-invalid="true"'));
  assert.ok(tagOf(standard, "High: Name").includes('aria-invalid="true"'), "the blank one: naming it resolves the clash");
  assert.deepEqual(errorLines(standard).map((line) => line.text), [en.settings.reasoningDuplicateName("High")]);
  assert.deepEqual(describedBy(standard, "High: Name"), [errorLines(standard)[0].id]);
  assert.equal(tagOf(shared, "Low: Sent as").includes('aria-invalid="true"'), false, "only the names are marked");
  assert.deepEqual(describedBy(shared, "Low: Sent as"), [], "and only they point at the line");
  // a blank level whose two standard names are both taken is in two issues and points at both lines; a bad budget
  // and a bad name point at their own lines
  const twice = render(table(["low", "xhigh", "high"], "high", {}, { low: "XHigh", high: "Extra High" }));
  const twiceLines = errorLines(twice);
  assert.equal(twiceLines.length, 2, JSON.stringify(twiceLines));
  assert.equal(new Set(twiceLines.map((line) => line.id)).size, 2, "the issue lines' ids are distinct");
  assert.deepEqual(describedBy(twice, "Extra High: Name"), twiceLines.map((line) => line.id));
  const both = render(table(["low", "high"], "high", { low: "0" }, { low: "a\u200bb" }), "anthropic-messages");
  const bothLines = errorLines(both);
  assert.deepEqual(bothLines.map((line) => line.text), [en.settings.reasoningInvalidBudget("Low"), en.settings.reasoningInvalidName("Low", 24)]);
  assert.deepEqual(describedBy(both, "Low: Sent as"), [bothLines[0].id]);
  assert.deepEqual(describedBy(both, "Low: Name"), [bothLines[1].id]);
  assert.deepEqual(describedBy(both, "High: Name"), []);
  // nothing added: no table, every level can be added, Save is blocked
  const empty = render(table([], "medium"));
  assert.equal(empty.includes("<table"), false);
  assert.deepEqual([...empty.matchAll(/aria-label="Add level: ([^"]*)"/g)].map((m) => m[1]), REASONING_EFFORTS.map((level) => en.settings.reasoningLevels[level]));
  assert.ok(empty.includes(en.settings.reasoningNoLevels));
  // everything added: no add buttons
  const full = render(table([...REASONING_EFFORTS], "medium"));
  assert.equal(full.includes('class="reasoning-add"'), false);
  assert.equal([...full.matchAll(/<td class="reasoning-level">/g)].length, 7);
  // after a removal the focus goes to the row that takes its place, else the one before, else to add it back
  assert.equal(focusAfterRemove(["off", "high", "max"], "off"), '.reasoning-remove[data-level="high"]');
  assert.equal(focusAfterRemove(["off", "high", "max"], "high"), '.reasoning-remove[data-level="max"]');
  assert.equal(focusAfterRemove(["off", "high", "max"], "max"), '.reasoning-remove[data-level="high"]');
  assert.equal(focusAfterRemove(["high"], "high"), '.reasoning-add-level[data-level="high"]');
  // and after an add, to the new row's name (source check: effects do not run in a static render)
  const editorSource = readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "ModelReasoningEditor.tsx"), "utf8").replace(/\s+/g, " ");
  for (const expected of [
    "change( withReasoningLevel(table, level, true), `.reasoning-name-input[data-level=\"${level}\"]`, )",
    "change( withReasoningLevel(table, level, false), focusAfterRemove(added, level), )",
    "useEffect(() => { const selector = pendingFocus.current; if (!selector) return; pendingFocus.current = null; rootRef.current?.querySelector<HTMLElement>(selector)?.focus(); });",
    '<section className="reasoning-editor" ref={rootRef}>',
  ]) {
    assert.equal(editorSource.split(expected).length - 1, 1, `ModelReasoningEditor: ${expected}`);
  }
  // while saving, every control is disabled
  const busy = render(named, "openai-chat", "none", en, true);
  for (const label of ["Max: Name", "Max: Sent as", "Max: Default", "Max: Remove level", "Add level: Low"]) {
    assert.ok(tagOf(busy, label).includes('disabled=""'), label);
  }
  // zh
  const zhHtml = render(named, "openai-chat", "none", zh);
  assert.deepEqual([...zhHtml.matchAll(/<th title="[^"]*">([^<]*)<\/th>/g)].map((m) => m[1]), ["强度", "名称", "发送值", "默认"]);
  assert.ok(zhHtml.includes(`aria-label="${zh.settings.reasoningAddLevel}: ${zh.settings.reasoningLevels.minimal}"`));
});

runCase("a model card shows the model's display names of its levels, in the levels line and in its tooltip", () => {
  const item = {
    id: "m",
    name: "Named",
    model: "named",
    apiType: "openai-chat",
    reasoning: { efforts: { off: "none", high: "high", max: "ultra" }, defaultEffort: "max", names: { max: "Ultra", high: " bad" } },
  } as unknown as ModelDefinition;
  const html = renderToStaticMarkup(React.createElement(ModelCard, { t: en, item, onOpen() {}, onDuplicate() {}, onDelete() {} }));
  // the ladder: all seven standard levels, low to high; the offered ones filled, the default marked
  const ladder = /<span class="model-card-ladder" role="img" aria-label="([^"]*)">(.*?)<\/span>/.exec(html);
  assert.ok(ladder, html);
  assert.equal(ladder[1], "Levels: Off, High, Ultra", "the ladder is named by the shown names of the offered levels (an invalid name shows the standard one)");
  assert.deepEqual(
    [...ladder[2].matchAll(/<i style="--step:(\d)"(?: class="([^"]*)")?><\/i>/g)].map((m) => [Number(m[1]), m[2] ?? ""]),
    [[0, "is-offered"], [1, ""], [2, ""], [3, ""], [4, "is-offered"], [5, ""], [6, "is-default"]],
  );
  // then the default level, by its shown name
  assert.ok(html.includes('<span class="model-card-default">Ultra</span>'), "the default, by the model's name of it");
  const title = /<dd class="model-card-reasoning" title="([^"]*)"/.exec(html);
  assert.ok(title, html);
  assert.deepEqual(title[1].split("\n"), ["Off → none", "High → high", "Max (Ultra) → ultra"], "a named level says which standard level it is");
  // a name that is its level's standard name is not repeated
  const same = { ...item, reasoning: { ...(item.reasoning as ModelReasoning), names: { max: "Max" } } } as ModelDefinition;
  const sameHtml = renderToStaticMarkup(React.createElement(ModelCard, { t: en, item: same, onOpen() {}, onDuplicate() {}, onDelete() {} }));
  assert.deepEqual(/<dd class="model-card-reasoning" title="([^"]*)"/.exec(sameHtml)?.[1].split("\n"), ["Off → none", "High → high", "Max → ultra"]);
  const zhHtml = renderToStaticMarkup(React.createElement(ModelCard, { t: zh, item, onOpen() {}, onDuplicate() {}, onDelete() {} }));
  assert.deepEqual(/<dd class="model-card-reasoning" title="([^"]*)"/.exec(zhHtml)?.[1].split("\n").at(-1), "最高 (Ultra) → ultra");
});
