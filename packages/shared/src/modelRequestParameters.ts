export type JsonPrimitive = string | number | boolean | null

export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue }

export type ModelRequestParameters = Record<string, JsonValue>

export const MODEL_REQUEST_PARAMETERS_MAX_FIELDS = 64
export const MODEL_REQUEST_PARAMETER_MAX_KEY_LENGTH = 128
export const MODEL_REQUEST_PARAMETER_MAX_DEPTH = 8
export const MODEL_REQUEST_PARAMETERS_MAX_SERIALIZED_LENGTH = 64 * 1024

/**
 * Keys every request owns. `tool_choice`, `response_format` and `text` stay protected although decisions no longer
 * use them: a user value would make a decision answer with text (or another tool) instead of its one decision tool.
 */
export const MODEL_REQUEST_PROTECTED_KEYS = [
  'model',
  'messages',
  'input',
  'stream',
  'stream_options',
  'tools',
  'tool_choice',
  'functions',
  'function_call',
  'response_format',
  'text',
  'n',
] as const

/**
 * Keys an OpenAI Responses request owns on top of MODEL_REQUEST_PROTECTED_KEYS: server-side state and the material the
 * response returns. GyShell sends every Responses request stateless (`store: false`, encrypted reasoning returned
 * inline), so a configured value here would make replayed turns reference state the server does not have. They stay
 * configurable for OpenAI Chat, where `store` means something else.
 */
export const MODEL_RESPONSES_PROTECTED_KEYS = [
  'store',
  'include',
  'previous_response_id',
  'conversation',
  'background',
] as const

/**
 * Keys an Anthropic Messages request owns on top of MODEL_REQUEST_PROTECTED_KEYS: `system` carries GyShell's system
 * prompt (the adapter projects the system messages into it), so a configured value would replace it.
 */
export const MODEL_MESSAGES_PROTECTED_KEYS = ['system'] as const

/**
 * Members of a configurable object field that an Anthropic Messages request owns: `output_config.format` would make a
 * decision answer with JSON text instead of its decision tool, so it is never sent; the rest of `output_config` stays
 * configurable, except `effort` on a model with a reasoning section (modelReasoningRequestKeys: GyShell sets it).
 */
export const MODEL_MESSAGES_PROTECTED_MEMBERS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  output_config: Object.freeze(['format']),
})

const protectedKeys = new Set<string>(MODEL_REQUEST_PROTECTED_KEYS)
const responsesProtectedKeys = new Set<string>(MODEL_RESPONSES_PROTECTED_KEYS)
const messagesProtectedKeys = new Set<string>(MODEL_MESSAGES_PROTECTED_KEYS)
const unsafeObjectKeys = new Set(['__proto__', 'constructor', 'prototype'])

export type ModelRequestParameterIssueCode =
  | 'not_object'
  | 'too_many_fields'
  | 'empty_key'
  | 'key_too_long'
  | 'protected_key'
  | 'reasoning_key'
  | 'unsafe_key'
  | 'invalid_value'
  | 'too_deep'
  | 'too_large'
  | 'duplicate_key'

export interface ModelRequestParameterIssue {
  code: ModelRequestParameterIssueCode
  path: string
  key?: string
}

export interface ModelRequestParameterValidationResult {
  valid: boolean
  value: ModelRequestParameters
  issues: ModelRequestParameterIssue[]
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function cloneJsonValue(
  value: unknown,
  depth: number,
  path: string,
  issues: ModelRequestParameterIssue[],
): JsonValue | undefined {
  if (depth > MODEL_REQUEST_PARAMETER_MAX_DEPTH) {
    issues.push({ code: 'too_deep', path })
    return undefined
  }

  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return value
  }
  if (typeof value === 'number') {
    if (Number.isFinite(value)) return value
    issues.push({ code: 'invalid_value', path })
    return undefined
  }
  if (Array.isArray(value)) {
    const cloned: JsonValue[] = []
    for (let index = 0; index < value.length; index += 1) {
      const next = cloneJsonValue(value[index], depth + 1, `${path}[${index}]`, issues)
      if (next === undefined) return undefined
      cloned.push(next)
    }
    return cloned
  }
  if (!isPlainObject(value)) {
    issues.push({ code: 'invalid_value', path })
    return undefined
  }

  const cloned: Record<string, JsonValue> = {}
  for (const [key, child] of Object.entries(value)) {
    if (unsafeObjectKeys.has(key)) {
      issues.push({ code: 'unsafe_key', path: `${path}.${key}`, key })
      return undefined
    }
    const next = cloneJsonValue(child, depth + 1, `${path}.${key}`, issues)
    if (next === undefined) return undefined
    cloned[key] = next
  }
  return cloned
}

/** Endpoint whose request a parameter set is checked for; without one only the keys every endpoint owns count. */
export interface ModelRequestParameterScope {
  apiType?: string
  /**
   * Reasoning keys GyShell writes for this model, as `key` (a top-level field) or `key.member` (one member of an
   * object field): modelReasoningRequestKeys of a model with a reasoning section. The settings editor passes them so
   * such a field is rejected with `reasoning_key` (it is set in the reasoning section); stored settings are not checked
   * against them (the request merge keeps GyShell's values whatever is stored).
   */
  reasoningKeys?: readonly string[]
}

/** Top-level fields and object members of `scope.reasoningKeys`. */
function reasoningKeysOf(scope: ModelRequestParameterScope | undefined): {
  readonly fields: ReadonlySet<string>
  readonly members: ReadonlyMap<string, readonly string[]>
} {
  const fields = new Set<string>()
  const members = new Map<string, string[]>()
  for (const owned of scope?.reasoningKeys ?? []) {
    const dot = owned.indexOf('.')
    if (dot === -1) {
      fields.add(owned)
      continue
    }
    const key = owned.slice(0, dot)
    const list = members.get(key) ?? []
    list.push(owned.slice(dot + 1))
    members.set(key, list)
  }
  return { fields, members }
}

export function isProtectedModelRequestParameter(
  key: string,
  scope?: ModelRequestParameterScope,
): boolean {
  const trimmed = key.trim()
  if (protectedKeys.has(trimmed)) return true
  if (scope?.apiType === 'openai-responses') return responsesProtectedKeys.has(trimmed)
  if (scope?.apiType === 'anthropic-messages') return messagesProtectedKeys.has(trimmed)
  return false
}

/** Members of the object field `key` that the request of `scope` owns (none without a scope). */
export function protectedModelRequestMembers(
  key: string,
  scope?: ModelRequestParameterScope,
): readonly string[] {
  if (scope?.apiType !== 'anthropic-messages') return []
  const trimmed = key.trim()
  return Object.prototype.hasOwnProperty.call(MODEL_MESSAGES_PROTECTED_MEMBERS, trimmed)
    ? MODEL_MESSAGES_PROTECTED_MEMBERS[trimmed]
    : []
}

export function validateModelRequestParameters(
  input: unknown,
  scope?: ModelRequestParameterScope,
): ModelRequestParameterValidationResult {
  const issues: ModelRequestParameterIssue[] = []
  const value: ModelRequestParameters = {}

  if (input === undefined || input === null) {
    return { valid: true, value, issues }
  }
  if (!isPlainObject(input)) {
    return {
      valid: false,
      value,
      issues: [{ code: 'not_object', path: '$' }],
    }
  }

  const reasoning = reasoningKeysOf(scope)
  const entries = Object.entries(input)
  if (entries.length > MODEL_REQUEST_PARAMETERS_MAX_FIELDS) {
    issues.push({ code: 'too_many_fields', path: '$' })
  }

  for (const [rawKey, rawValue] of entries.slice(0, MODEL_REQUEST_PARAMETERS_MAX_FIELDS)) {
    const key = rawKey.trim()
    if (!key) {
      issues.push({ code: 'empty_key', path: '$', key: rawKey })
      continue
    }
    if (key.length > MODEL_REQUEST_PARAMETER_MAX_KEY_LENGTH) {
      issues.push({ code: 'key_too_long', path: `$.${key}`, key })
      continue
    }
    if (unsafeObjectKeys.has(key)) {
      issues.push({ code: 'unsafe_key', path: `$.${key}`, key })
      continue
    }
    if (isProtectedModelRequestParameter(key, scope)) {
      issues.push({ code: 'protected_key', path: `$.${key}`, key })
      continue
    }
    if (reasoning.fields.has(key)) {
      issues.push({ code: 'reasoning_key', path: `$.${key}`, key })
      continue
    }
    if (Object.prototype.hasOwnProperty.call(value, key)) {
      issues.push({ code: 'duplicate_key', path: `$.${key}`, key })
      continue
    }

    const next = cloneJsonValue(rawValue, 1, `$.${key}`, issues)
    if (next === undefined) continue
    const owned = isPlainObject(next)
      ? protectedModelRequestMembers(key, scope).filter((member) =>
          Object.prototype.hasOwnProperty.call(next, member),
        )
      : []
    for (const member of owned) {
      issues.push({ code: 'protected_key', path: `$.${key}.${member}`, key: `${key}.${member}` })
      delete (next as Record<string, JsonValue>)[member]
    }
    const reasoningMembers = isPlainObject(next)
      ? (reasoning.members.get(key) ?? []).filter((member) =>
          Object.prototype.hasOwnProperty.call(next, member),
        )
      : []
    for (const member of reasoningMembers) {
      issues.push({ code: 'reasoning_key', path: `$.${key}.${member}`, key: `${key}.${member}` })
      delete (next as Record<string, JsonValue>)[member]
    }
    // a field that held only owned members configures nothing
    if (
      owned.length + reasoningMembers.length > 0 &&
      Object.keys(next as Record<string, JsonValue>).length === 0
    ) {
      continue
    }
    value[key] = next
  }

  const serializedLengthOf = (candidate: ModelRequestParameters): number =>
    new TextEncoder().encode(JSON.stringify(candidate)).byteLength
  let serializedLength = serializedLengthOf(value)
  if (serializedLength > MODEL_REQUEST_PARAMETERS_MAX_SERIALIZED_LENGTH) {
    issues.push({ code: 'too_large', path: '$' })
    const keys = Object.keys(value)
    while (
      keys.length > 0 &&
      serializedLength > MODEL_REQUEST_PARAMETERS_MAX_SERIALIZED_LENGTH
    ) {
      const key = keys.pop()
      if (key !== undefined) delete value[key]
      serializedLength = serializedLengthOf(value)
    }
  }

  return { valid: issues.length === 0, value, issues }
}

export function normalizeModelRequestParameters(input: unknown): ModelRequestParameters {
  return validateModelRequestParameters(input).value
}
