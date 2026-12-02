import {
  MODEL_MESSAGES_PROTECTED_KEYS,
  MODEL_MESSAGES_PROTECTED_MEMBERS,
  MODEL_REQUEST_PROTECTED_KEYS,
  MODEL_RESPONSES_PROTECTED_KEYS,
  modelReasoningRequestKeys,
  normalizeModelRequestParameters,
  type ModelRequestParameters,
} from '@gyshell/shared'
import type { ModelDefinition } from '../../types'
import { withGyShellUserAgent } from '../userAgent'
import { isRecord } from './guards'

type OpenAIRequestModel = Pick<ModelDefinition, 'baseUrl' | 'requestParameters'> &
  Partial<Pick<ModelDefinition, 'apiType' | 'provider' | 'dialect' | 'reasoning'>>

/** Model request endpoints whose JSON body gets the configured parameters. */
export type ModelRequestEndpoint = 'chat' | 'responses' | 'messages'

/** Top-level keys whose runtime value (or absence) each endpoint keeps whatever is configured. */
const PROTECTED_KEYS_BY_ENDPOINT: Readonly<Record<ModelRequestEndpoint, readonly string[]>> = {
  chat: MODEL_REQUEST_PROTECTED_KEYS,
  responses: [...MODEL_REQUEST_PROTECTED_KEYS, ...MODEL_RESPONSES_PROTECTED_KEYS],
  messages: [...MODEL_REQUEST_PROTECTED_KEYS, ...MODEL_MESSAGES_PROTECTED_KEYS],
}

/** Members of configurable object fields whose runtime value (or absence) each endpoint keeps. */
const PROTECTED_MEMBERS_BY_ENDPOINT: Readonly<Record<ModelRequestEndpoint, Readonly<Record<string, readonly string[]>>>> = {
  chat: {},
  responses: {},
  messages: MODEL_MESSAGES_PROTECTED_MEMBERS,
}

/** Protected top-level keys and object members of one endpoint, with the owned keys (`key` / `key.member`) added. */
function protectionOf(
  endpoint: ModelRequestEndpoint,
  ownedKeys: readonly string[],
): { readonly keys: readonly string[]; readonly members: Readonly<Record<string, readonly string[]>> } {
  const keys = [...PROTECTED_KEYS_BY_ENDPOINT[endpoint]]
  const members: Record<string, string[]> = {}
  for (const [key, list] of Object.entries(PROTECTED_MEMBERS_BY_ENDPOINT[endpoint])) members[key] = [...list]
  for (const owned of ownedKeys) {
    const dot = owned.indexOf('.')
    if (dot === -1) {
      if (!keys.includes(owned)) keys.push(owned)
      continue
    }
    const key = owned.slice(0, dot)
    const member = owned.slice(dot + 1)
    const list = members[key] ?? (members[key] = [])
    if (!list.includes(member)) list.push(member)
  }
  return { keys, members }
}

function modelRequestEndpointOf(input: string | URL | Request): ModelRequestEndpoint | null {
  const rawUrl =
    typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.href
        : input.url
  try {
    const pathname = new URL(rawUrl, 'http://gyshell.local').pathname.replace(/\/+$/, '')
    if (pathname.endsWith('/chat/completions')) return 'chat'
    if (pathname.endsWith('/responses')) return 'responses'
    if (pathname.endsWith('/messages')) return 'messages'
    return null
  } catch {
    return null
  }
}

function stripContentLength(headers: RequestInit['headers'] | undefined): Headers {
  const next = new Headers(headers)
  next.delete('content-length')
  return next
}

/**
 * Request body with the configured parameters applied. A configured key replaces the runtime value, except that two
 * plain objects are merged one level (configured members win): `reasoning: { effort: 'high' }` on a Responses request
 * keeps the runtime's `reasoning.summary`. Protected keys always keep the runtime value (or stay absent); a Responses
 * request also protects its server-state keys (MODEL_RESPONSES_PROTECTED_KEYS), a Messages request its `system` and
 * the protected members of an object field (MODEL_MESSAGES_PROTECTED_MEMBERS: `output_config.format`).
 * `ownedKeys` (modelReasoningRequestKeys of a model with a reasoning section) are protected the same way: GyShell's
 * reasoning fields win over the request parameters.
 */
export function mergeModelRequestBody(
  runtimeBody: unknown,
  configuredParameters: unknown,
  endpoint: ModelRequestEndpoint = 'chat',
  ownedKeys: readonly string[] = [],
): Record<string, unknown> {
  if (!isRecord(runtimeBody)) {
    throw new TypeError('Model request body must be a JSON object')
  }

  const configured = normalizeModelRequestParameters(configuredParameters)
  const merged: Record<string, unknown> = { ...runtimeBody }
  for (const [key, value] of Object.entries(configured)) {
    const runtimeValue = runtimeBody[key]
    merged[key] = isRecord(runtimeValue) && isRecord(value) ? { ...runtimeValue, ...value } : value
  }

  const protection = protectionOf(endpoint, ownedKeys)
  for (const key of protection.keys) {
    if (hasOwn(runtimeBody, key)) {
      merged[key] = runtimeBody[key]
    } else {
      delete merged[key]
    }
  }
  for (const [key, members] of Object.entries(protection.members)) {
    if (!hasOwn(configured, key)) continue
    const runtimeValue = runtimeBody[key]
    const mergedValue = merged[key]
    if (!isRecord(mergedValue)) {
      // a configured non-object would drop an owned member: the runtime object stays
      if (isRecord(runtimeValue) && members.some((member) => hasOwn(runtimeValue, member))) {
        merged[key] = runtimeValue
      }
      continue
    }
    const next: Record<string, unknown> = { ...mergedValue }
    for (const member of members) {
      if (isRecord(runtimeValue) && hasOwn(runtimeValue, member)) {
        next[member] = runtimeValue[member]
      } else {
        delete next[member]
      }
    }
    // a configured object that held only owned members adds nothing
    if (Object.keys(next).length === 0 && !hasOwn(runtimeBody, key)) {
      delete merged[key]
    } else {
      merged[key] = next
    }
  }
  return merged
}

function hasOwn(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key)
}

/**
 * Adapter-owned rewrite of one runtime request body (dialect fields of the call being made). It returns the body
 * itself when it changes nothing, and a new object otherwise; it never mutates its input.
 */
export type ModelRuntimeBodyPatch = (
  endpoint: ModelRequestEndpoint,
  body: Record<string, unknown>,
) => Record<string, unknown>

/**
 * The rewrite of the request being sent, looked up when the request is made (the adapter's per-call scope); undefined
 * when that request has none, so its body is not even parsed.
 */
export type ModelRuntimePatchSource = () => ModelRuntimeBodyPatch | undefined

export interface ModelRequestFetchOptions {
  /** the fetch that sends the request; globalThis.fetch by default */
  readonly delegate?: typeof globalThis.fetch
  /** the adapter's per-call body rewrite, applied before the configured parameters */
  readonly runtimePatch?: ModelRuntimePatchSource
  /** request keys GyShell sets itself (modelReasoningRequestKeys): like protected keys, they keep the runtime value */
  readonly ownedKeys?: readonly string[]
}

/**
 * fetch for a model client. On a POST JSON body of a model endpoint: the runtime patch of the request first (the
 * adapter's own wire fields), then the configured parameters (configured values win, protected and owned keys keep
 * the runtime value). A request that neither changes is passed on untouched.
 */
export function createModelRequestFetch(
  configuredParameters: ModelRequestParameters | undefined,
  { delegate = globalThis.fetch, runtimePatch: runtimePatchOf, ownedKeys = [] }: ModelRequestFetchOptions = {},
): typeof globalThis.fetch {
  const normalized = normalizeModelRequestParameters(configuredParameters)
  const configured = Object.keys(normalized).length > 0
  if (!configured && !runtimePatchOf) return delegate

  return async (input, init) => {
    const inputMethod =
      typeof Request !== 'undefined' && input instanceof Request ? input.method : 'GET'
    const method = String(init?.method ?? inputMethod).toUpperCase()
    const endpoint = modelRequestEndpointOf(input)
    if (method !== 'POST' || endpoint === null || typeof init?.body !== 'string') {
      return delegate(input, init)
    }
    const runtimePatch = runtimePatchOf?.()
    if (!configured && !runtimePatch) return delegate(input, init)

    let runtimeBody: unknown
    try {
      runtimeBody = JSON.parse(init.body)
    } catch {
      return delegate(input, init)
    }

    const patched = runtimePatch && isRecord(runtimeBody) ? runtimePatch(endpoint, runtimeBody) : runtimeBody
    if (!configured && patched === runtimeBody) return delegate(input, init)
    const body = JSON.stringify(configured ? mergeModelRequestBody(patched, normalized, endpoint, ownedKeys) : patched)
    return delegate(input, {
      ...init,
      body,
      headers: stripContentLength(init.headers),
    })
  }
}

export interface OpenAIClientConfigurationOptions {
  /** the adapter's per-call body rewrite of each request */
  readonly runtimePatch?: ModelRuntimePatchSource
}

/**
 * OpenAI client configuration of a model: its base URL and the fetch every request goes through (GyShell's
 * User-Agent, then the adapter's runtime patch and the configured parameters on model endpoint bodies).
 */
export function createOpenAIClientConfiguration(
  model: OpenAIRequestModel,
  options: OpenAIClientConfigurationOptions = {},
) {
  return {
    baseURL: model.baseUrl,
    fetch: createModelRequestFetch(model.requestParameters, {
      delegate: withGyShellUserAgent(),
      runtimePatch: options.runtimePatch,
      ownedKeys: modelReasoningRequestKeys(model),
    }),
  }
}
