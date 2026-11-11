/**
 * Model settings v8 (model flow): the upgrade of model definitions written before v8, and the v8 rules that settings
 * normalization applies to models and profiles on every read and write.
 *
 * Before v8 a model carried structured-output flags and the result of a capability probe run on Save, and reasoning
 * was configured through raw request parameters. In v8 every ability is a switch set by hand, reasoning is a section
 * of its own (`reasoning`, see @gyshell/shared modelReasoning) and decisions always use a plain tool. Every name that
 * only the older shapes have is handled in this file and nowhere else.
 *
 * Nothing here throws on stored data of any shape: callers keep an entry they cannot convert (see migrations.ts).
 */

import {
  isReasoningEffort,
  normalizeModelCapabilityOverrides,
  normalizeModelReasoning,
  normalizeModelRequestParameters,
  normalizeProfileEfforts,
  PROFILE_BINDABLE_ROLES,
  PROFILE_ROLE_MODEL_ID_FIELDS,
  resolveModelEndpoint,
  type ModelCapabilityOverrides,
  type ModelProfileKind,
  type JsonValue,
  type ModelReasoning,
  type ModelRequestParameters,
  type ReasoningEffort,
  type ReasoningWireValue
} from '@gyshell/shared'
import { isObject } from './objectMerge'

type Entry = Record<string, unknown>

/** Top-level fields of a pre-v8 model definition that v8 does not have: structured output and the stored probe result. */
export const PRE_V8_MODEL_FIELDS = [
  'structuredOutputMode',
  'supportsStructuredOutput',
  'supportsObjectToolChoice',
  'profile'
] as const

/**
 * Capability names that development v7 files may carry and v8 does not store: thinking follows the reasoning section,
 * decisions no longer use JSON-schema output or a forced tool, GyShell sends no temperature of its own (`sampling`;
 * a temperature comes only from the request parameters) and reasoning summaries have no switch (`reasoningSummary`;
 * the Responses adapter asks for them, and a summary in the request parameters is sent instead). Settings
 * normalization drops them from v8 files too.
 */
export const PRE_V8_CAPABILITY_NAMES = [
  'thinking',
  'structuredJsonSchema',
  'forcedToolChoice',
  'sampling',
  'reasoningSummary'
] as const

/** The profile fields that name a bindable role's model. */
export const PROFILE_ROLE_MODEL_FIELDS = PROFILE_BINDABLE_ROLES.map((role) => PROFILE_ROLE_MODEL_ID_FIELDS[role])

const hasOwn = (value: object, key: string): boolean => Object.prototype.hasOwnProperty.call(value, key)

/** A copy of `item` without the pre-v8 fields; never throws. */
export function withoutPreV8ModelFields<T extends object>(item: T): T {
  const out = { ...item } as Entry
  for (const field of PRE_V8_MODEL_FIELDS) delete out[field]
  return out as T
}

// ---------------------------------------------------------------- the upgrade step (stored schema below 8)

interface RawEffort {
  readonly level: ReasoningEffort
  readonly value: string
}

/** The level a raw effort string stands for: one of the seven names, `none` = off, any other text = high. */
function rawEffortOf(value: unknown): RawEffort | undefined {
  if (typeof value !== 'string' || value.trim().length === 0) return undefined
  if (isReasoningEffort(value)) return { level: value, value }
  if (value === 'none') return { level: 'off', value }
  return { level: 'high', value }
}

const single = (level: ReasoningEffort, value: ReasoningWireValue): ModelReasoning => ({
  efforts: { [level]: value },
  defaultEffort: level
})

const hasOnlyMembers = (value: Entry, allowed: readonly string[]): boolean =>
  Object.keys(value).every((key) => allowed.includes(key))

/** A request parameter value as an object (not an array), or undefined. */
function recordOf(value: JsonValue | undefined): { [key: string]: JsonValue } | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : undefined
}

/** `type` of a raw `thinking` object that has no members other than `allowed`; undefined otherwise. */
function thinkingTypeOf(value: JsonValue | undefined, allowed: readonly string[]): string | undefined {
  const thinking = recordOf(value)
  if (!thinking || !hasOnlyMembers(thinking, allowed)) return undefined
  return typeof thinking.type === 'string' ? thinking.type : undefined
}

function withoutKeys(parameters: ModelRequestParameters, ...keys: string[]): ModelRequestParameters {
  const next = { ...parameters }
  for (const key of keys) delete next[key]
  return next
}

/** `parameters` without `key.member`; the field goes when nothing else is left in it. */
function withoutMember(parameters: ModelRequestParameters, key: string, member: string): ModelRequestParameters {
  const field = recordOf(parameters[key])
  if (!field) return parameters
  const rest = { ...field }
  delete rest[member]
  const next = { ...parameters }
  if (Object.keys(rest).length > 0) next[key] = rest
  else delete next[key]
  return next
}

interface ReasoningExtraction {
  readonly reasoning: ModelReasoning
  readonly requestParameters: ModelRequestParameters
}

const extracted = (reasoning: ModelReasoning, requestParameters: ModelRequestParameters): ReasoningExtraction => ({
  reasoning,
  requestParameters
})

/**
 * The reasoning section that replaces the raw reasoning parameters of a pre-v8 model, or undefined when they stay
 * raw. A form is converted only when the converted model sends the same reasoning fields and values as before, except
 * that a Responses model at a level whose request parameters set no summary also asks for one on chat turns and the
 * thinking pass; any other form stays in the request parameters, where a model without a reasoning section sends it
 * unchanged.
 */
function extractReasoning(item: Entry): ReasoningExtraction | undefined {
  const parameters = normalizeModelRequestParameters(item.requestParameters)
  const endpoint = resolveModelEndpoint(item)

  if (endpoint.apiType === 'openai-chat') {
    switch (endpoint.dialect) {
      case 'none': {
        const raw = rawEffortOf(parameters.reasoning_effort)
        return raw && extracted(single(raw.level, raw.value), withoutKeys(parameters, 'reasoning_effort'))
      }
      case 'openrouter': {
        const raw = rawEffortOf(recordOf(parameters.reasoning)?.effort)
        return raw && extracted(single(raw.level, raw.value), withoutMember(parameters, 'reasoning', 'effort'))
      }
      case 'deepseek': {
        // the converted model sends `thinking` and, at a level, `reasoning_effort`: only a raw pair converts
        const type = thinkingTypeOf(parameters.thinking, ['type'])
        if (type === 'disabled' && !hasOwn(parameters, 'reasoning_effort')) {
          return extracted(single('off', null), withoutKeys(parameters, 'thinking'))
        }
        if (type !== 'enabled') return undefined
        const raw = rawEffortOf(parameters.reasoning_effort)
        if (!raw || raw.level === 'off') return undefined
        return extracted(single(raw.level, raw.value), withoutKeys(parameters, 'thinking', 'reasoning_effort'))
      }
      case 'kimi':
      case 'glm': {
        // on/off only: the value of a level is not sent
        const type = thinkingTypeOf(parameters.thinking, ['type'])
        if (type === 'enabled') return extracted(single('high', 'high'), withoutKeys(parameters, 'thinking'))
        if (type === 'disabled') return extracted(single('off', null), withoutKeys(parameters, 'thinking'))
        return undefined
      }
      default:
        return undefined
    }
  }

  if (endpoint.apiType === 'openai-responses') {
    // the converted model sends `reasoning.effort`, and on chat turns and the thinking pass `reasoning.summary: 'auto'`
    // unless the request parameters set a summary: the effort converts and the other members stay raw, so a raw
    // summary is still sent as it was. The deprecated `generate_summary` stays raw with its effort: converted, the
    // model would send GyShell's `summary` beside it.
    const field = recordOf(parameters.reasoning)
    if (!field || hasOwn(field, 'generate_summary')) return undefined
    const raw = rawEffortOf(field.effort)
    return raw && extracted(single(raw.level, raw.value), withoutMember(parameters, 'reasoning', 'effort'))
  }

  if (endpoint.apiType === 'anthropic-messages') {
    // the converted model sends an effort as `thinking: {type: 'adaptive', display: 'summarized'}` with
    // `output_config.effort`, a budget as `thinking: {type: 'enabled', budget_tokens, display: 'summarized'}`, and off
    // as `thinking: {type: 'disabled'}`: only those raw forms convert
    const output = recordOf(parameters.output_config)
    const thinking = recordOf(parameters.thinking)
    const summarized = thinking?.display === 'summarized'
    if (output && hasOwn(output, 'effort')) {
      const raw = rawEffortOf(output.effort)
      if (!raw || raw.level === 'off' || !summarized) return undefined
      if (thinkingTypeOf(thinking, ['type', 'display']) !== 'adaptive') return undefined
      return extracted(
        single(raw.level, raw.value),
        withoutKeys(withoutMember(parameters, 'output_config', 'effort'), 'thinking')
      )
    }
    if (summarized && thinkingTypeOf(thinking, ['type', 'budget_tokens', 'display']) === 'enabled') {
      const budget = thinking?.budget_tokens
      if (typeof budget !== 'number' || !Number.isSafeInteger(budget) || budget <= 0) return undefined
      return extracted(single('high', budget), withoutKeys(parameters, 'thinking'))
    }
    if (thinkingTypeOf(thinking, ['type']) === 'disabled') {
      return extracted(single('off', null), withoutKeys(parameters, 'thinking'))
    }
  }
  return undefined
}

/**
 * One model definition stored before v8, upgraded: raw reasoning parameters become the reasoning section (when the
 * same fields are sent, apart from the Responses summary; see extractReasoning) and the capability names of
 * development v7 files are dropped. A model that already has a usable reasoning section (a v8 file stored again by an
 * older build) keeps it and its parameters.
 * Settings normalization does the rest (switches from the probe result, old fields deleted).
 */
export function migrateModelItemToV8<T extends object>(stored: T): T {
  const item = stored as Entry
  const out: Entry = { ...item }
  const capabilities: Entry = isObject(item.capabilities) ? { ...item.capabilities } : {}
  for (const name of PRE_V8_CAPABILITY_NAMES) delete capabilities[name]

  const apiType = resolveModelEndpoint(item).apiType
  if (normalizeModelReasoning(item.reasoning, apiType) === undefined) {
    const extraction = extractReasoning(item)
    if (extraction) {
      out.reasoning = extraction.reasoning
      if (Object.keys(extraction.requestParameters).length > 0) out.requestParameters = extraction.requestParameters
      else delete out.requestParameters
    }
  }

  if (isObject(item.capabilities) || Object.keys(capabilities).length > 0) out.capabilities = capabilities
  return out as T
}

// ---------------------------------------------------------------- v8 normalization (every read and write)

const switchOf = (value: unknown): 'allowed' | 'forbidden' => (value ? 'allowed' : 'forbidden')

/**
 * The capability switches of one model in v8 form, from its normalized overrides and its pre-v8 probe result:
 * - images (a switch with two states): an explicit `allowed` or `required` is allowed, `forbidden` or `unknown` is
 *   forbidden (what the image rule read them as); else a stored probe result allows images only when it saw them
 *   (a failed probe stored `imageInputs: false`); else allowed (a model that was never probed was not restricted);
 * - reasoning replay: from the probe evidence of development v7 files when no switch is set.
 */
export function capabilitySwitchesV8(
  item: object,
  normalized: ModelCapabilityOverrides | undefined
): ModelCapabilityOverrides {
  const switches: Entry = { ...(normalized ?? {}) }
  const probe = (item as Entry).profile
  const image = switches.imageInput
  if (image === 'allowed' || image === 'required') switches.imageInput = 'allowed'
  else if (image !== undefined) switches.imageInput = 'forbidden'
  else if (probe !== undefined) switches.imageInput = switchOf(isObject(probe) && probe.imageInputs === true)
  else switches.imageInput = 'allowed'
  if (isObject(probe) && switches.nativeReasoningReplay === undefined && typeof probe.encryptedReasoning === 'boolean') {
    switches.nativeReasoningReplay = switchOf(probe.encryptedReasoning)
  }
  // canonical order, so that the next read writes the same object
  return normalizeModelCapabilityOverrides(switches) ?? { imageInput: 'allowed' }
}

/**
 * Whether a role of `profile` names a model other than the global one: a non-empty id that differs from
 * `globalModelId` and is the exact id of a stored model (compared as target resolution finds models). A role that
 * names a model without an API key counts: it serves the role once a key is added.
 */
function rolesNameAnotherModel(profile: Entry, modelIds: ReadonlySet<string>): boolean {
  return PROFILE_ROLE_MODEL_FIELDS.some((field) => {
    const id = profile[field]
    return typeof id === 'string' && id.length > 0 && id !== profile.globalModelId && modelIds.has(id)
  })
}

/**
 * Kind of a stored profile. A stored composable kind is kept. Otherwise (no kind, as every pre-v8 profile, or global)
 * the profile is composable when a role names another model, else global: dropping that role would lose a choice an
 * older build or a raw settings write just made.
 */
export function profileKindV8(profile: Entry, modelIds: ReadonlySet<string>): ModelProfileKind {
  if (profile.kind === 'composable') return 'composable'
  return rolesNameAnotherModel(profile, modelIds) ? 'composable' : 'global'
}

/** One stored profile in v8 form: its kind set; a global profile without role models or role efforts. */
export function normalizeModelProfileV8<T extends object>(stored: T, modelIds: ReadonlySet<string>): T {
  const profile = stored as Entry
  const kind = profileKindV8(profile, modelIds)
  const out: Entry = { ...profile, kind }
  if (kind === 'global') {
    for (const field of PROFILE_ROLE_MODEL_FIELDS) delete out[field]
  }
  const efforts = normalizeProfileEfforts(profile.efforts, kind)
  if (efforts) out.efforts = efforts
  else delete out.efforts
  return out as T
}
