/**
 * Reasoning effort vocabulary. A model definition with a `reasoning` section is a reasoning model: it lists the effort
 * levels it offers and the value sent for each. A profile stores the effort chosen per role. Settings normalization,
 * the model layer and every client read the rules from here.
 *
 * Level ids are a fixed set of seven, so one chat switch and one clamping rule work for every model. Values are free:
 * a non-empty string is sent as written, so a provider that names a level differently (`max: "ultra"`) still works,
 * and a level may carry the name the provider uses (`names.max: "Ultra"`), which every client shows instead of the
 * standard name.
 */

import { resolveModelEndpoint, type ModelApiType, type ModelDialectId, type ModelEndpointInput } from './modelEndpoints'
import { MODEL_ROLES, type ModelRole } from './modelRoles'

export const REASONING_EFFORTS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number]

/** string: sent as the effort; number: token budget (Anthropic legacy models); null: `off` only, sends no value */
export type ReasoningWireValue = string | number | null

/** Display names of a model's levels; a level without one shows its standard name. */
export type ReasoningLevelNames = Partial<Record<ReasoningEffort, string>>

/** Longest display name of a level, in UTF-16 code units (the model editor's input limit). */
export const REASONING_LEVEL_NAME_MAX_LENGTH = 24

export interface ModelReasoning {
  /** levels the model offers, with the value sent for each; a level that is not listed is not offered */
  efforts: Partial<Record<ReasoningEffort, ReasoningWireValue>>
  /** level used when a profile role has none stored; always one of the offered levels */
  defaultEffort: ReasoningEffort
  /**
   * display names of offered levels (isReasoningLevelName each); absent when the model names none. Display only: it
   * is never sent and is not part of the target fingerprint, so renaming a level keeps earlier reasoning replayable.
   */
  names?: ReasoningLevelNames
}

/** Level a stored default falls back to when it cannot be read, before clamping. */
export const FALLBACK_REASONING_EFFORT: ReasoningEffort = 'medium'

export const MODEL_PROFILE_KINDS = ['global', 'composable'] as const
/** `global`: one model and one effort for every call. `composable`: a model and an effort per role. */
export type ModelProfileKind = (typeof MODEL_PROFILE_KINDS)[number]

/** Effort chosen per role of a profile; a global profile stores only `main`. A role without one uses its model's default. */
export type ProfileEfforts = Partial<Record<ModelRole, ReasoningEffort>>

const hasOwn = (value: object, key: string): boolean => Object.prototype.hasOwnProperty.call(value, key)

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

export function isReasoningEffort(value: unknown): value is ReasoningEffort {
  return typeof value === 'string' && (REASONING_EFFORTS as readonly string[]).includes(value)
}

export function isModelProfileKind(value: unknown): value is ModelProfileKind {
  return typeof value === 'string' && (MODEL_PROFILE_KINDS as readonly string[]).includes(value)
}

/** Offered levels in canonical order. */
export function offeredReasoningEfforts(reasoning: ModelReasoning): ReasoningEffort[] {
  return REASONING_EFFORTS.filter((level) => hasOwn(reasoning.efforts, level))
}

// Control characters (C0, DEL, C1), half of a surrogate pair (broken text), and characters that show nothing or
// reorder text: format characters (zero-width spaces and joiners, direction marks and overrides, the BOM), the line
// and paragraph separators, the default-ignorable ones (variation selectors, the combining grapheme joiner, the
// Hangul fillers and the other letters drawn blank), the blank Braille pattern and the null notehead (a musical symbol
// drawn blank). A name with one could look blank, or like another level's name, in every select that shows it.
// Private-use and unassigned code points are allowed: they show as a glyph or a box, and whether a code point is
// unassigned depends on the Unicode version of the engine, so the desktop and an older phone browser could judge the
// same name differently.
const UNSHOWABLE_CHARACTER = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800\u{1D159}]/u

// A character a name shows by itself: anything but a combining mark (it draws only on another character) or a blank.
const SHOWN_CHARACTER = /[^\p{M}\s]/u

/**
 * Whether `value` can be a level's display name: text of 1 to REASONING_LEVEL_NAME_MAX_LENGTH code units without
 * blanks around it, with a character it shows by itself (not only combining marks) and no control or invisible
 * character (UNSHOWABLE_CHARACTER).
 */
export function isReasoningLevelName(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= REASONING_LEVEL_NAME_MAX_LENGTH &&
    value.trim() === value &&
    SHOWN_CHARACTER.test(value) &&
    !UNSHOWABLE_CHARACTER.test(value)
  )
}

/** Valid names of offered levels in the order of `offered`, each invalid part reported to `issues`; undefined when none. */
function levelNamesOf(
  input: unknown,
  offered: readonly ReasoningEffort[],
  issues: ModelReasoningIssue[]
): ReasoningLevelNames | undefined {
  if (input === undefined) return undefined
  if (!isPlainRecord(input)) {
    issues.push({ code: 'names_not_object' })
    return undefined
  }
  for (const name of Object.keys(input)) {
    if (!(offered as readonly string[]).includes(name)) issues.push({ code: 'name_not_offered', level: name })
  }
  const names: ReasoningLevelNames = {}
  for (const level of offered) {
    if (!hasOwn(input, level)) continue
    const value = input[level]
    if (isReasoningLevelName(value)) names[level] = value
    else issues.push({ code: 'invalid_name', level })
  }
  return Object.keys(names).length > 0 ? names : undefined
}

/**
 * The display names a client may show for `offered` levels, read from untrusted input (a gateway field): only valid
 * names of offered levels, in the order of `offered`; undefined when none is left.
 */
export function normalizeReasoningLevelNames(
  input: unknown,
  offered: readonly ReasoningEffort[]
): ReasoningLevelNames | undefined {
  return levelNamesOf(input, offered, [])
}

/** What a client shows for `level`: the model's display name of it, else `standard` (the client's own name). */
export function reasoningLevelLabel(
  names: ReasoningLevelNames | undefined,
  level: ReasoningEffort,
  standard: Readonly<Record<ReasoningEffort, string>>
): string {
  const name = names && hasOwn(names, level) ? names[level] : undefined
  return name ?? standard[level]
}

function clampToOffered(offered: readonly ReasoningEffort[], requested: ReasoningEffort): ReasoningEffort | undefined {
  if (offered.includes(requested)) return requested
  const index = REASONING_EFFORTS.indexOf(requested)
  for (let i = index + 1; i < REASONING_EFFORTS.length; i += 1) {
    if (offered.includes(REASONING_EFFORTS[i])) return REASONING_EFFORTS[i]
  }
  for (let i = index - 1; i >= 0; i -= 1) {
    if (offered.includes(REASONING_EFFORTS[i])) return REASONING_EFFORTS[i]
  }
  return undefined
}

/**
 * The level a call runs at when `requested` is asked of this model: the level itself when offered, else the next
 * higher offered level, else the next lower one. The setting keeps what the user chose; only the call uses the
 * clamped level.
 */
export function clampReasoningEffort(reasoning: ModelReasoning, requested: ReasoningEffort): ReasoningEffort {
  return clampToOffered(offeredReasoningEfforts(reasoning), requested) ?? reasoning.defaultEffort
}

/**
 * The level a call of this model runs at when its role asks for `requested` (undefined = none stored): the model's
 * default when nothing is asked, clamped to the offered levels; undefined for a model without a reasoning section (it
 * is sent no reasoning field). The call policy and every client showing an effort use this.
 */
export function effectiveReasoningEffort(
  reasoning: ModelReasoning | undefined,
  requested: ReasoningEffort | undefined
): ReasoningEffort | undefined {
  if (!reasoning) return undefined
  return clampReasoningEffort(reasoning, requested ?? reasoning.defaultEffort)
}

export type ModelReasoningIssueCode =
  | 'not_object'
  | 'efforts_not_object'
  | 'unknown_level'
  | 'invalid_value'
  | 'null_not_off'
  | 'number_not_anthropic'
  | 'no_levels'
  | 'invalid_default'
  | 'default_not_offered'
  | 'names_not_object'
  | 'name_not_offered'
  | 'invalid_name'

export interface ModelReasoningIssue {
  code: ModelReasoningIssueCode
  /** the level (or unknown level id) the issue is about */
  level?: string
}

export interface ModelReasoningValidationResult {
  valid: boolean
  /** the section with every invalid part repaired; undefined when nothing usable is left (no reasoning section) */
  value: ModelReasoning | undefined
  issues: ModelReasoningIssue[]
}

function wireValueIssue(
  level: ReasoningEffort,
  value: unknown,
  apiType: ModelApiType | undefined
): ModelReasoningIssueCode | undefined {
  if (value === null) return level === 'off' ? undefined : 'null_not_off'
  if (typeof value === 'string') return value.trim().length > 0 ? undefined : 'invalid_value'
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value <= 0) return 'invalid_value'
    return apiType === 'anthropic-messages' ? undefined : 'number_not_anthropic'
  }
  return 'invalid_value'
}

/**
 * Checks a reasoning section for a model of `apiType`: only the seven level ids; a value is a string
 * with visible content (sent as written), `null` on `off` only, or a positive whole number on Anthropic only; at
 * least one level; the default must be offered; display names (optional) only for offered levels, each a valid name
 * (isReasoningLevelName). The repaired section drops what is invalid and clamps a default that is not offered (one
 * that is not a level id clamps from FALLBACK_REASONING_EFFORT). Absent input is valid: the model is not a reasoning
 * model.
 */
export function validateModelReasoning(
  input: unknown,
  apiType: ModelApiType | undefined
): ModelReasoningValidationResult {
  if (input === undefined || input === null) return { valid: true, value: undefined, issues: [] }
  if (!isPlainRecord(input)) return { valid: false, value: undefined, issues: [{ code: 'not_object' }] }
  const issues: ModelReasoningIssue[] = []
  const rawEfforts = input.efforts
  if (!isPlainRecord(rawEfforts)) {
    return { valid: false, value: undefined, issues: [{ code: 'efforts_not_object' }] }
  }
  for (const name of Object.keys(rawEfforts)) {
    if (!isReasoningEffort(name)) issues.push({ code: 'unknown_level', level: name })
  }
  const efforts: Partial<Record<ReasoningEffort, ReasoningWireValue>> = {}
  for (const level of REASONING_EFFORTS) {
    if (!hasOwn(rawEfforts, level)) continue
    const value = rawEfforts[level]
    const issue = wireValueIssue(level, value, apiType)
    if (issue) {
      issues.push({ code: issue, level })
      continue
    }
    efforts[level] = value as ReasoningWireValue
  }
  const offered = REASONING_EFFORTS.filter((level) => hasOwn(efforts, level))
  if (offered.length === 0) {
    issues.push({ code: 'no_levels' })
    return { valid: false, value: undefined, issues }
  }
  const storedDefault = input.defaultEffort
  let defaultEffort: ReasoningEffort
  if (!isReasoningEffort(storedDefault)) {
    issues.push({ code: 'invalid_default' })
    defaultEffort = clampToOffered(offered, FALLBACK_REASONING_EFFORT) as ReasoningEffort
  } else if (!offered.includes(storedDefault)) {
    issues.push({ code: 'default_not_offered', level: storedDefault })
    defaultEffort = clampToOffered(offered, storedDefault) as ReasoningEffort
  } else {
    defaultEffort = storedDefault
  }
  const names = levelNamesOf(input.names, offered, issues)
  return { valid: issues.length === 0, value: { efforts, defaultEffort, ...(names ? { names } : {}) }, issues }
}

/** The stored form of a reasoning section (validateModelReasoning's repair); undefined = not a reasoning model. */
export function normalizeModelReasoning(input: unknown, apiType: ModelApiType | undefined): ModelReasoning | undefined {
  return validateModelReasoning(input, apiType).value
}

/**
 * Stored form of a profile's efforts: known roles in canonical order with one of the seven levels each, only `main`
 * for a global profile; undefined when none is left.
 */
export function normalizeProfileEfforts(input: unknown, kind: ModelProfileKind): ProfileEfforts | undefined {
  if (!isPlainRecord(input)) return undefined
  const roles: readonly ModelRole[] = kind === 'global' ? ['main'] : MODEL_ROLES
  const out: ProfileEfforts = {}
  for (const role of roles) {
    const effort = hasOwn(input, role) ? input[role] : undefined
    if (isReasoningEffort(effort)) out[role] = effort
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/**
 * What a reasoning level sends on an OpenAI Chat dialect. `thinking`: a thinking switch (`thinking: {type: 'enabled'}`
 * at a level, `{type: 'disabled'}` at off, whatever the level's value). `effort`: the key the level's value is sent in;
 * absent, the dialect only switches thinking on and off. The settings editor and the request merge read it; the
 * backend's dialect rules send these fields (a backend spec keeps them equal).
 */
export interface ChatDialectReasoning {
  readonly thinking: boolean
  readonly effort?: 'reasoning_effort' | 'reasoning.effort'
}

export const CHAT_DIALECT_REASONING: Readonly<Record<ModelDialectId, ChatDialectReasoning>> = Object.freeze({
  none: Object.freeze({ thinking: false, effort: 'reasoning_effort' }),
  deepseek: Object.freeze({ thinking: true, effort: 'reasoning_effort' }),
  kimi: Object.freeze({ thinking: true }),
  glm: Object.freeze({ thinking: true }),
  openrouter: Object.freeze({ thinking: false, effort: 'reasoning.effort' })
})

/** The reasoning fields of a Chat dialect; an unknown dialect sends what `none` sends. */
export function chatDialectReasoning(dialect: ModelDialectId): ChatDialectReasoning {
  return CHAT_DIALECT_REASONING[dialect] ?? CHAT_DIALECT_REASONING.none
}

function chatReasoningKeys({ thinking, effort }: ChatDialectReasoning): readonly string[] {
  return Object.freeze([...(thinking ? ['thinking'] : []), ...(effort ? [effort] : [])])
}

const OWNED_CHAT_REASONING_KEYS: Readonly<Record<ModelDialectId, readonly string[]>> = Object.freeze({
  none: chatReasoningKeys(CHAT_DIALECT_REASONING.none),
  deepseek: chatReasoningKeys(CHAT_DIALECT_REASONING.deepseek),
  kimi: chatReasoningKeys(CHAT_DIALECT_REASONING.kimi),
  glm: chatReasoningKeys(CHAT_DIALECT_REASONING.glm),
  openrouter: chatReasoningKeys(CHAT_DIALECT_REASONING.openrouter)
})

// the summary stays free: GyShell asks for `summary: 'auto'` on free-form calls at a level, and a configured
// `reasoning.summary` is sent instead (the manual way out for a provider that refuses summaries)
const OWNED_RESPONSES_REASONING_KEYS: readonly string[] = Object.freeze(['reasoning.effort'])
const OWNED_MESSAGES_REASONING_KEYS: readonly string[] = Object.freeze(['thinking', 'output_config.effort'])

/**
 * Request keys GyShell writes for a model with a reasoning section, as `key` (a top-level field) or `key.member` (one
 * member of an object field). For such a model the request merge keeps GyShell's value of each (or its absence)
 * whatever the request parameters say, and the model editor rejects them; a model without a section owns none, so
 * every raw field stays free. Only Chat models have a dialect other than `none`.
 */
export function ownedReasoningRequestKeys(apiType: ModelApiType, dialect: ModelDialectId): readonly string[] {
  if (apiType === 'openai-responses') return OWNED_RESPONSES_REASONING_KEYS
  if (apiType === 'anthropic-messages') return OWNED_MESSAGES_REASONING_KEYS
  return OWNED_CHAT_REASONING_KEYS[dialect] ?? OWNED_CHAT_REASONING_KEYS.none
}

/**
 * Request keys GyShell owns for one model (ownedReasoningRequestKeys of its API type and dialect) when it has a usable
 * reasoning section (the rule the model target uses); none otherwise, so every raw field stays free. The request merge
 * keeps GyShell's values for them and the settings editor rejects them.
 */
export function modelReasoningRequestKeys(model: ModelEndpointInput & { readonly reasoning?: unknown }): readonly string[] {
  const endpoint = resolveModelEndpoint(model)
  if (normalizeModelReasoning(model.reasoning, endpoint.apiType) === undefined) return []
  return ownedReasoningRequestKeys(endpoint.apiType, endpoint.dialect)
}
