import {
  DEFAULT_MODEL_API_TYPE,
  MODEL_API_DEFAULT_BASE_URLS,
  MODEL_API_TYPES,
  MODEL_DIALECT_IDS,
  REASONING_EFFORTS,
  chatDialectReasoning,
  clampReasoningEffort,
  isModelApiType,
  isModelDialectId,
  isReasoningLevelName,
  modelApiKeyState,
  modelCapabilityDefaults,
  modelImageInputSupport,
  normalizeModelBaseUrl,
  normalizeModelCapabilityOverrides,
  normalizeModelReasoning,
  ownedReasoningRequestKeys,
  resolveModelEndpoint,
  type ModelApiType,
  type ModelCapabilityName,
  type ModelCapabilityOverrides,
  type ModelCapabilityState,
  type ModelDialectId,
  type ModelEndpointInput,
  type ModelReasoning,
  type ReasoningEffort,
  type ReasoningLevelNames,
  type ReasoningWireValue,
} from "@gyshell/shared";
import { en } from "../../translations/en";
import { zh } from "../../translations/zh";

/**
 * Pure model of the Settings model editor and model list. The editor offers a
 * control only when this build acts on it: the API types (each has an adapter;
 * a backend spec keeps them equal), the OpenAI Chat dialect, the capability
 * switches the request path of the model's API reads, and the reasoning
 * section.
 */

/**
 * Where the editor reads a capability switch: the model's API and dialect
 * (its defaults), and the state of the editor's reasoning section.
 */
export interface CapabilitySwitchContext {
  readonly apiType: ModelApiType;
  readonly dialect: ModelDialectId;
  /** the reasoning section is on in the editor */
  readonly reasoning: boolean;
  /**
   * the section is on and the model had none when the editor opened (a new
   * model, or one this edit turns into a reasoning model)
   */
  readonly reasoningAdded: boolean;
}

export function capabilitySwitchContext(
  model: ModelEndpointInput,
  reasoning: boolean,
  openedWithReasoning: boolean,
): CapabilitySwitchContext {
  const { apiType, dialect } = resolveModelEndpoint(model);
  return {
    apiType,
    dialect,
    reasoning,
    reasoningAdded: reasoning && !openedWithReasoning,
  };
}

/**
 * Whether the editor shows a switch. Each shows where the request path of the
 * model reads it (backend readers in parentheses); a hidden switch keeps its
 * stored state.
 * - imageInput: every API (read_file images).
 * - midHistorySystem: Anthropic Messages only (native system message or a
 *   wrapped text block); Chat and Responses always send system messages in
 *   place.
 * - nativeReasoningReplay: with the reasoning section (signed thinking,
 *   encrypted reasoning, Chat reasoning fields).
 */
export function editorShowsCapability(
  name: ModelCapabilityName,
  context: CapabilitySwitchContext,
): boolean {
  switch (name) {
    case "imageInput":
      return true;
    case "midHistorySystem":
      return context.apiType === "anthropic-messages";
    case "nativeReasoningReplay":
      return context.reasoning;
  }
}

/** Switches that start on for a model that becomes a reasoning model. */
const REASONING_ADDED_SWITCHES: readonly ModelCapabilityName[] = [
  "nativeReasoningReplay",
];

/**
 * The overrides the edited model stores: the user's switches (`edited`), and
 * for a model this edit makes a reasoning model, replay on where no state is
 * stored and the switch is shown (the defaults of a new reasoning model). A model
 * that already had a reasoning section gets nothing added, so opening and
 * saving it changes no switch. No override left -> undefined.
 */
export function editorCapabilityOverrides(
  edited: unknown,
  context: CapabilitySwitchContext,
): ModelCapabilityOverrides | undefined {
  const next: ModelCapabilityOverrides = {
    ...normalizeModelCapabilityOverrides(edited),
  };
  if (context.reasoningAdded) {
    for (const name of REASONING_ADDED_SWITCHES) {
      if (next[name] === undefined && editorShowsCapability(name, context)) {
        next[name] = "allowed";
      }
    }
  }
  return Object.keys(next).length > 0 ? next : undefined;
}

function isOn(state: ModelCapabilityState): boolean {
  return state === "allowed" || state === "required";
}

/**
 * Whether a switch shows on for these stored overrides: allowed/required are
 * on, forbidden/unknown off; without a stored state, the default of the
 * model's API and dialect (what calls use), except images: settings
 * normalization stores On for a model without a state.
 */
export function capabilitySwitchOn(
  overrides: unknown,
  name: ModelCapabilityName,
  context: CapabilitySwitchContext,
): boolean {
  const stored = normalizeModelCapabilityOverrides(overrides)?.[name];
  if (stored !== undefined) return isOn(stored);
  if (name === "imageInput") return true;
  return isOn(modelCapabilityDefaults(context.apiType, context.dialect)[name]);
}

/**
 * The user's switches after setting `name` to `on`. A switch set back to the
 * position it had when the editor opened gets back the state stored then
 * (`opened`, e.g. unknown or required, or none), so a switch moved and moved
 * back changes nothing (capability states are part of the target fingerprint);
 * any other position stores allowed (on) or forbidden (off). Other switches are
 * kept. No override left -> undefined.
 */
export function withCapabilitySwitch(
  edited: unknown,
  opened: unknown,
  name: ModelCapabilityName,
  on: boolean,
  context: CapabilitySwitchContext,
): ModelCapabilityOverrides | undefined {
  const next: ModelCapabilityOverrides = {
    ...normalizeModelCapabilityOverrides(edited),
  };
  const openedOn = capabilitySwitchOn(
    editorCapabilityOverrides(opened, context),
    name,
    context,
  );
  if (on === openedOn) {
    const openedState = normalizeModelCapabilityOverrides(opened)?.[name];
    if (openedState === undefined) delete next[name];
    else next[name] = openedState;
  } else {
    next[name] = on ? "allowed" : "forbidden";
  }
  return Object.keys(next).length > 0 ? next : undefined;
}

/** Overrides of a new model: images off; every other switch starts at its default. */
export function newModelCapabilities(): ModelCapabilityOverrides {
  return { imageInput: "forbidden" };
}

/**
 * One level of the reasoning list: whether it is added (the model offers it),
 * what is sent for it and the name GyShell shows for it (blank: the standard
 * name), both as typed.
 */
export interface ReasoningRow {
  readonly offered: boolean;
  readonly text: string;
  readonly name: string;
}

/**
 * The editor's reasoning section: every level in canonical order (the list
 * shows the added ones), the default as picked (the list shows and saves it
 * clamped to the added levels). It is kept while the section is switched off,
 * so switching it on again brings the edits back.
 */
export interface ReasoningTable {
  readonly enabled: boolean;
  readonly rows: Readonly<Record<ReasoningEffort, ReasoningRow>>;
  readonly defaultEffort: ReasoningEffort;
}

/** Levels a new reasoning section offers. */
const INITIAL_OFFERED_EFFORTS: readonly ReasoningEffort[] = [
  "off",
  "low",
  "medium",
  "high",
];
const INITIAL_DEFAULT_EFFORT: ReasoningEffort = "medium";

/** What a row sends when its value is left blank: the level name; off sends `none`. */
export function reasoningPlaceholder(level: ReasoningEffort): string {
  return level === "off" ? "none" : level;
}

function rowsFrom(
  row: (level: ReasoningEffort) => ReasoningRow,
): Record<ReasoningEffort, ReasoningRow> {
  return Object.fromEntries(
    REASONING_EFFORTS.map((level) => [level, row(level)]),
  ) as Record<ReasoningEffort, ReasoningRow>;
}

function wireText(value: ReasoningWireValue): string {
  return value === null ? "" : String(value);
}

/** A row as a level starts when it is added: its placeholder value, no name of its own. */
function freshRow(level: ReasoningEffort, offered: boolean): ReasoningRow {
  return { offered, text: reasoningPlaceholder(level), name: "" };
}

/**
 * The table of a stored section (read as the backend stores it for this API):
 * offered = listed; text = the stored value (a budget as digits, null as
 * blank); name = the stored display name (blank without one); a level not
 * listed is a fresh row. Without a usable section the table is off with the
 * initial levels (off/low/medium/high, default medium).
 */
export function reasoningTableFrom(
  stored: unknown,
  apiType: unknown,
): ReasoningTable {
  const section = normalizeModelReasoning(stored, editorApiType(apiType));
  if (!section) {
    return {
      enabled: false,
      rows: rowsFrom((level) =>
        freshRow(level, INITIAL_OFFERED_EFFORTS.includes(level)),
      ),
      defaultEffort: INITIAL_DEFAULT_EFFORT,
    };
  }
  const { efforts, names } = section;
  return {
    enabled: true,
    rows: rowsFrom((level) =>
      Object.prototype.hasOwnProperty.call(efforts, level)
        ? {
            offered: true,
            text: wireText(efforts[level] as ReasoningWireValue),
            name: names?.[level] ?? "",
          }
        : freshRow(level, false),
    ),
    defaultEffort: section.defaultEffort,
  };
}

export function withReasoningRow(
  table: ReasoningTable,
  level: ReasoningEffort,
  patch: Partial<ReasoningRow>,
): ReasoningTable {
  return {
    ...table,
    rows: { ...table.rows, [level]: { ...table.rows[level], ...patch } },
  };
}

/**
 * The table with `level` added (offered) or removed. Either way the row starts
 * afresh, so a level removed and added again does not bring back what was
 * typed for it before; nor does it become the default again: removing the
 * level shown as default makes the one shown next the pick. Adding a level
 * never changes the default shown; added to an empty list, it is the default
 * (the pick of a level removed before does not decide it).
 */
export function withReasoningLevel(
  table: ReasoningTable,
  level: ReasoningEffort,
  offered: boolean,
): ReasoningTable {
  const next: ReasoningTable = {
    ...table,
    rows: { ...table.rows, [level]: freshRow(level, offered) },
  };
  if (offered && !table.rows[table.defaultEffort].offered) {
    return { ...next, defaultEffort: reasoningTableDefault(table) ?? level };
  }
  if (!offered && reasoningTableDefault(table) === level) {
    const shown = reasoningTableDefault(next);
    if (shown) return { ...next, defaultEffort: shown };
  }
  return next;
}

/** Levels the list offers to add, in canonical order. */
export function reasoningLevelsToAdd(table: ReasoningTable): ReasoningEffort[] {
  return REASONING_EFFORTS.filter((level) => !table.rows[level].offered);
}

/**
 * Whether the off row sends a value. Anthropic Messages and the Chat dialects
 * with a thinking switch (chatDialectReasoning: DeepSeek, Kimi, GLM) turn
 * thinking off with their own field, so their off row has no value box (it
 * stores null).
 */
export function reasoningOffSendsValue(
  apiType: ModelApiType,
  dialect: ModelDialectId,
): boolean {
  if (apiType === "anthropic-messages") return false;
  if (apiType !== "openai-chat") return true;
  return !chatDialectReasoning(dialect).thinking;
}

/** Hint under the table: what the values mean for this API and dialect. */
export type ReasoningHint = "anthropicBudget" | "thinkingOnly";

export function reasoningHint(
  apiType: ModelApiType,
  dialect: ModelDialectId,
): ReasoningHint | undefined {
  if (apiType === "anthropic-messages") return "anthropicBudget";
  // a dialect that sends no effort value (Kimi, GLM) only switches thinking on and off
  if (
    apiType === "openai-chat" &&
    chatDialectReasoning(dialect).effort === undefined
  ) {
    return "thinkingOnly";
  }
  return undefined;
}

/** The default the table shows and saves: the pick clamped to the offered levels; undefined when none is offered. */
export function reasoningTableDefault(
  table: ReasoningTable,
): ReasoningEffort | undefined {
  const offered = REASONING_EFFORTS.filter(
    (level) => table.rows[level].offered,
  );
  if (offered.length === 0) return undefined;
  const efforts = Object.fromEntries(offered.map((level) => [level, level]));
  return clampReasoningEffort(
    { efforts, defaultEffort: offered[0] },
    table.defaultEffort,
  );
}

export type ReasoningTableIssue =
  | { readonly code: "no_levels" }
  | {
      readonly code: "invalid_budget" | "invalid_name";
      readonly level: ReasoningEffort;
    }
  | {
      readonly code: "duplicate_name";
      /** the name as the first level given it spells it */
      readonly name: string;
      /**
       * the levels shown with that name (ignoring case), in canonical order:
       * those given it, and one left blank whose standard name it is
       */
      readonly levels: readonly ReasoningEffort[];
    };

export interface ReasoningTableResult {
  /** the section to store; undefined when the section is off or has an issue */
  readonly reasoning: ModelReasoning | undefined;
  /** issues that block Save */
  readonly issues: readonly ReasoningTableIssue[];
}

/** Whether two tables read the same; with `names` false, apart from the names column. */
function sameTable(
  a: ReasoningTable,
  b: ReasoningTable,
  names = true,
): boolean {
  return (
    a.enabled === b.enabled &&
    a.defaultEffort === b.defaultEffort &&
    REASONING_EFFORTS.every(
      (level) =>
        a.rows[level].offered === b.rows[level].offered &&
        a.rows[level].text === b.rows[level].text &&
        (!names || a.rows[level].name === b.rows[level].name),
    )
  );
}

/**
 * The display names of the added levels: each trimmed, blank = none. A name
 * that cannot be stored (isReasoningLevelName: too long, control or invisible
 * characters) is an issue, and so is a name two levels would show alike
 * (levelNameKey): one given to two levels, or the standard name of a level left blank
 * in any language (STANDARD_LEVEL_NAMES): the effort select could not tell
 * them apart.
 */
function levelNamesFrom(
  table: ReasoningTable,
  issues: ReasoningTableIssue[],
): ReasoningLevelNames {
  const names: ReasoningLevelNames = {};
  const byKey = new Map<string, ReasoningEffort[]>();
  const blank: ReasoningEffort[] = [];
  for (const level of REASONING_EFFORTS) {
    const row = table.rows[level];
    if (!row.offered) continue;
    const name = row.name.trim();
    if (name.length === 0) {
      blank.push(level);
      continue;
    }
    if (!isReasoningLevelName(name)) {
      issues.push({ code: "invalid_name", level });
      continue;
    }
    names[level] = name;
    const key = levelNameKey(name);
    byKey.set(key, [...(byKey.get(key) ?? []), level]);
  }
  // a level left blank shows its standard name: a given name may not read as it
  for (const level of blank) {
    const keys = new Set(
      STANDARD_LEVEL_NAMES.map((labels) => levelNameKey(labels[level])),
    );
    for (const key of keys) byKey.get(key)?.push(level);
  }
  for (const levels of byKey.values()) {
    if (levels.length > 1) {
      issues.push({
        code: "duplicate_name",
        name: names[levels[0]] as string,
        levels: REASONING_EFFORTS.filter((level) => levels.includes(level)),
      });
    }
  }
  return names;
}

/**
 * How a name reads on screen, for telling two names apart: the same text in
 * any Unicode form (NFKC: a composed and a decomposed é, a no-break space),
 * any run of spaces as one (HTML shows one), any case (the chat footer shows
 * names in capitals, where ß reads as SS).
 */
function levelNameKey(name: string): string {
  return name.normalize("NFKC").replace(/\s+/gu, " ").toUpperCase();
}

/**
 * Every standard name a level left blank can show: the chat effort switch, the
 * profile and model cards and the phone (whose tables are the chat ones) use
 * chat.effortLevels; the model card's tooltip, settings.reasoningLevels. Both
 * languages: the window and the phone each show their own.
 */
export const STANDARD_LEVEL_NAMES: readonly Readonly<
  Record<ReasoningEffort, string>
>[] = [
  en.chat.effortLevels,
  en.settings.reasoningLevels,
  zh.chat.effortLevels,
  zh.settings.reasoningLevels,
];

/** The stored reasoning section and the endpoint of the model as the editor opened it. */
export interface OpenedReasoning {
  readonly reasoning: unknown;
  readonly apiType: ModelApiType;
  readonly dialect: ModelDialectId;
}

/**
 * The section the table stands for. On the API and dialect the model had when
 * the editor opened, a table that still reads exactly as the section stored
 * then (`opened`) gives that section unchanged: the section is part of the
 * target fingerprint, so opening and saving a model never rewrites it. A table
 * that differs from it only in names gives that section with the new names
 * (levelNamesFrom, with its issues): names are only shown, so renaming a level
 * never changes what is sent. After
 * an API or dialect change the rules apply even to an untouched table: the
 * stored values were written for the other endpoint (an Anthropic budget must
 * become a number; an off row without a value box, null). The rules: off row
 * null where it sends no value (reasoningOffSendsValue), else the text
 * trimmed, blank ->
 * null; other rows the text trimmed, blank -> the level name; on Anthropic
 * Messages a whole number is a token budget (stored as a number; zero or one
 * too large to store is an issue), elsewhere digits are sent as text; display
 * names trimmed, blank -> none (levelNamesFrom). Issues: no level offered, an
 * invalid budget, an invalid or shared name. A section without issues is
 * always valid for `apiType` (validateModelReasoning).
 */
export function reasoningFromTable(
  table: ReasoningTable,
  apiType: ModelApiType,
  dialect: ModelDialectId,
  opened?: OpenedReasoning,
): ReasoningTableResult {
  if (!table.enabled) return { reasoning: undefined, issues: [] };
  const openedSection =
    opened && opened.apiType === apiType && opened.dialect === dialect
      ? normalizeModelReasoning(opened.reasoning, apiType)
      : undefined;
  const openedTable = openedSection
    ? reasoningTableFrom(openedSection, apiType)
    : undefined;
  if (openedSection && openedTable && sameTable(table, openedTable)) {
    return { reasoning: openedSection, issues: [] };
  }
  if (openedSection && openedTable && sameTable(table, openedTable, false)) {
    const issues: ReasoningTableIssue[] = [];
    const names = levelNamesFrom(table, issues);
    if (issues.length > 0) return { reasoning: undefined, issues };
    const { names: _openedNames, ...sent } = openedSection;
    return {
      reasoning: {
        ...sent,
        ...(Object.keys(names).length > 0 ? { names } : {}),
      },
      issues,
    };
  }
  const defaultEffort = reasoningTableDefault(table);
  if (defaultEffort === undefined) {
    return { reasoning: undefined, issues: [{ code: "no_levels" }] };
  }
  const efforts: Partial<Record<ReasoningEffort, ReasoningWireValue>> = {};
  const issues: ReasoningTableIssue[] = [];
  for (const level of REASONING_EFFORTS) {
    const row = table.rows[level];
    if (!row.offered) continue;
    const text = row.text.trim();
    if (level === "off") {
      efforts.off =
        reasoningOffSendsValue(apiType, dialect) && text.length > 0
          ? text
          : null;
      continue;
    }
    if (text.length === 0) {
      efforts[level] = level;
      continue;
    }
    if (apiType === "anthropic-messages" && /^[0-9]+$/.test(text)) {
      const budget = Number(text);
      if (Number.isSafeInteger(budget) && budget > 0) efforts[level] = budget;
      else issues.push({ code: "invalid_budget", level });
      continue;
    }
    efforts[level] = text;
  }
  const names = levelNamesFrom(table, issues);
  if (issues.length > 0) return { reasoning: undefined, issues };
  return {
    reasoning: {
      efforts,
      defaultEffort,
      ...(Object.keys(names).length > 0 ? { names } : {}),
    },
    issues,
  };
}

const NO_REASONING_KEYS: readonly string[] = Object.freeze([]);

/**
 * Request keys the editor's reasoning section sets for this model
 * (ownedReasoningRequestKeys): the request-parameters editor rejects them
 * while the section is on. The same frozen list for the same API and dialect.
 */
export function editorReasoningKeys(
  model: ModelEndpointInput,
  reasoning: boolean,
): readonly string[] {
  if (!reasoning) return NO_REASONING_KEYS;
  const { apiType, dialect } = resolveModelEndpoint(model);
  return ownedReasoningRequestKeys(apiType, dialect);
}

/** Whether a suggested request field is free: no reasoning key is it or one of its members. */
export function requestParameterPresetIsFree(
  key: string,
  reasoningKeys: readonly string[],
): boolean {
  return !reasoningKeys.some(
    (owned) => owned === key || owned.startsWith(`${key}.`),
  );
}

/** The API type the editor shows: the stored one, else the default. */
export function editorApiType(stored: unknown): ModelApiType {
  return isModelApiType(stored) ? stored : DEFAULT_MODEL_API_TYPE;
}

/** API types the editor offers, in display order. */
export const EDITOR_API_TYPES: readonly ModelApiType[] = MODEL_API_TYPES;

/** Dialect choices of an OpenAI Chat model, in display order: Auto (from the base URL), then every dialect. */
export type DialectChoice = "auto" | ModelDialectId;
export const DIALECT_CHOICES: readonly DialectChoice[] = [
  "auto",
  ...MODEL_DIALECT_IDS,
];

/** Only OpenAI Chat has dialects; the editor offers the choice for that API only. */
export function editorShowsDialect(apiType: unknown): boolean {
  return editorApiType(apiType) === "openai-chat";
}

/** The dialect choice the editor shows: the stored dialect, else Auto. */
export function editorDialectChoice(stored: unknown): DialectChoice {
  return isModelDialectId(stored) ? stored : "auto";
}

/** The dialect Auto uses for this base URL: the backend's inference from the host (else none). */
export function inferredDialect(baseUrl: unknown): ModelDialectId {
  return resolveModelEndpoint({ apiType: "openai-chat", baseUrl }).dialect;
}

/**
 * The model after the user picks a dialect choice: Auto removes the stored
 * dialect (it resolves from the base URL again), any other choice stores it.
 * Other fields are kept; the input is not mutated.
 */
export function withDialectChoice<T extends { dialect?: ModelDialectId }>(
  model: T,
  choice: DialectChoice,
): T {
  const next = { ...model };
  if (choice === "auto") {
    delete next.dialect;
  } else {
    next.dialect = choice;
  }
  return next;
}

/** Where requests of `apiType` go when the base URL is left blank (the editor's placeholder). */
export function defaultBaseUrl(apiType: ModelApiType): string {
  return MODEL_API_DEFAULT_BASE_URLS[apiType];
}

export interface MaxOutputTokensInput {
  valid: boolean;
  /** the cap to store; undefined = unset (the provider's default) */
  value?: number;
}

/**
 * Max output tokens as typed in the editor: blank -> unset, a positive whole
 * number -> that cap (each API sends it in its own field), anything else ->
 * invalid (the model cannot be saved).
 */
export function parseMaxOutputTokens(raw: string): MaxOutputTokensInput {
  const text = raw.trim();
  if (text.length === 0) return { valid: true };
  if (!/^[0-9]+$/.test(text)) return { valid: false };
  const value = Number(text);
  return Number.isSafeInteger(value) && value > 0
    ? { valid: true, value }
    : { valid: false };
}

/**
 * Whether the API key as typed can be saved: blank or only whitespace (no key)
 * and any key that can be sent can; a key with a line break, a control
 * character or a non-ASCII character cannot (modelApiKeyState). Whitespace
 * around the key is removed on save.
 */
export function apiKeyCanBeSaved(raw: unknown): boolean {
  return modelApiKeyState(raw) !== "invalid";
}

/** The editor text of a stored max output tokens value (blank when unset or not a positive whole number). */
export function formatMaxOutputTokens(stored: unknown): string {
  return typeof stored === "number" &&
    Number.isSafeInteger(stored) &&
    stored > 0
    ? String(stored)
    : "";
}

export interface ModelListSource {
  capabilities?: unknown;
}

export interface ModelListStatus {
  /**
   * read_file images are allowed for this model: its images switch is on, or
   * it has none (the backend does not restrict such a model; settings
   * normalization stores On for it)
   */
  image: boolean;
}

export function modelListStatus(item: ModelListSource): ModelListStatus {
  return {
    image:
      modelImageInputSupport({ capabilities: item.capabilities }) !== false,
  };
}

/**
 * The name of a model or profile as its card's buttons say it: trimmed, or ""
 * when there is none. Settings normalization keeps a stored name as it is, so
 * a raw settings write can leave it out or make it another type; the cards
 * must still render, as the only place to fix or delete the entry.
 */
export function cardName(name: unknown): string {
  return typeof name === "string" ? name.trim() : "";
}

/** Where a model card says requests go: the resolved API and dialect, and the base URL. */
export interface ModelCardEndpoint {
  readonly apiType: ModelApiType;
  /** the dialect calls use (stored, else inferred from the host); always `none` off OpenAI Chat */
  readonly dialect: ModelDialectId;
  /**
   * the URL as the card shows it: host (with any port) and path, without the
   * scheme; the URL as stored when it cannot be parsed
   */
  readonly address: string;
  /** the URL requests go to (the API's default URL when the base URL is blank) */
  readonly url: string;
  /** the base URL is blank: requests go to the API's default URL */
  readonly isDefault: boolean;
}

function urlAddress(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.host.length === 0) return url;
    return `${parsed.host}${parsed.pathname}`.replace(/\/+$/, "");
  } catch {
    return url;
  }
}

export function modelCardEndpoint(item: ModelEndpointInput): ModelCardEndpoint {
  const { apiType, dialect } = resolveModelEndpoint(item);
  const stored = normalizeModelBaseUrl(item.baseUrl);
  const url = stored ?? defaultBaseUrl(apiType);
  return {
    apiType,
    dialect,
    address: urlAddress(url),
    url,
    isDefault: stored === undefined,
  };
}

/**
 * How a model's reasoning levels reach the provider, as its card names it:
 * - effort: each level sends an effort name (a string);
 * - budget: each level sends a thinking token budget (Anthropic numbers);
 * - mixed: both (Anthropic only);
 * - toggle: the dialect sends thinking on or off only (Kimi, GLM), whatever
 *   the value.
 * Levels that send nothing (off) do not count.
 */
export type ModelReasoningKind = "effort" | "budget" | "mixed" | "toggle";

export interface ModelCardReasoning {
  readonly kind: ModelReasoningKind;
  /** offered levels in canonical order, with the value sent for each */
  readonly levels: readonly {
    readonly level: ReasoningEffort;
    readonly value: ReasoningWireValue;
  }[];
  readonly defaultEffort: ReasoningEffort;
  /** the model's display names of offered levels (reasoningLevelLabel); absent when it names none */
  readonly names?: ReasoningLevelNames;
}

/** The reasoning a model card shows; undefined for a model without a usable reasoning section. */
export function modelCardReasoning(
  item: ModelEndpointInput & { readonly reasoning?: unknown },
): ModelCardReasoning | undefined {
  const { apiType, dialect } = resolveModelEndpoint(item);
  const section = normalizeModelReasoning(item.reasoning, apiType);
  if (!section) return undefined;
  const levels = REASONING_EFFORTS.filter((level) =>
    Object.prototype.hasOwnProperty.call(section.efforts, level),
  ).map((level) => ({
    level,
    value: section.efforts[level] as ReasoningWireValue,
  }));
  const sent = levels.filter(({ value }) => value !== null);
  const budgets = sent.filter(({ value }) => typeof value === "number").length;
  const kind: ModelReasoningKind =
    reasoningHint(apiType, dialect) === "thinkingOnly"
      ? "toggle"
      : budgets === 0
        ? "effort"
        : budgets === sent.length
          ? "budget"
          : "mixed";
  return {
    kind,
    levels,
    defaultEffort: section.defaultEffort,
    ...(section.names ? { names: section.names } : {}),
  };
}

/**
 * What one level of a model card sends, for the reasoning line's tooltip: its
 * value, or (no value) thinking on or off, or nothing at all. An on / off
 * dialect (kind toggle) sends no value: off turns thinking off, every other
 * level on.
 */
export type ModelCardLevelSend =
  | { readonly kind: "value"; readonly value: string | number }
  | { readonly kind: "thinkingOn" | "thinkingOff" | "noValue" };

export function modelCardLevelSend(
  endpoint: Pick<ModelCardEndpoint, "apiType" | "dialect">,
  reasoning: Pick<ModelCardReasoning, "kind">,
  row: ModelCardReasoning["levels"][number],
): ModelCardLevelSend {
  if (reasoning.kind === "toggle") {
    return { kind: row.level === "off" ? "thinkingOff" : "thinkingOn" };
  }
  if (row.value !== null) return { kind: "value", value: row.value };
  return {
    kind: reasoningOffSendsValue(endpoint.apiType, endpoint.dialect)
      ? "noValue"
      : "thinkingOff",
  };
}
