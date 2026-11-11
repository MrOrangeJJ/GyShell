import type { ModelApiType } from '@gyshell/shared'
import type { BaseMessage } from '@langchain/core/messages'
import type { ModelDefinition } from '../../../types'
import type {
  CapabilityViolation,
  DecisionInvocation,
  NormalizedUsage,
  ResolvedCallPolicy,
  TargetIdentity
} from '../contracts'
import { missingDecisionToolCall, parseDecision } from '../decisionOutput'
import { ModelGateError } from '../errors'
import { asArray, isRecord, nonEmptyString } from '../guards'
import { TargetProjectionError } from '../prepareForTarget'
import type { ToolIdentityMap } from '../toolIdentityMap'

/**
 * What the adapters share: the block ids of decoded deltas, the output cap and the capability check, and for the
 * adapters that build their own request body (openai-responses, anthropic-messages) message projection, usage
 * metadata, decision parsing and the placeholder for opaque material in debug copies of raw provider events.
 */

/** Block ids of decoded deltas: one text, one reasoning and one tool-call block per response. */
export const TEXT_BLOCK_ID = 'text-0'
export const REASONING_BLOCK_ID = 'reasoning-0'
export const TOOL_CALL_BLOCK_ID = 'tool-calls-0'
/** What debug copies of raw provider events hold instead of opaque material. */
export const OMITTED = '[omitted]'

/** The definition's output token cap when it is usable (a positive safe integer), else undefined (nothing sent). */
export function outputTokenCap(definition: Readonly<Pick<ModelDefinition, 'maxOutputTokens'>>): number | undefined {
  const value = definition.maxOutputTokens
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

/**
 * An adapter's validateCapabilities: the target uses the adapter's API type, and the call policy was resolved for that
 * target.
 */
export function validateCapabilitiesFor(
  apiType: ModelApiType
): (target: TargetIdentity, policy: ResolvedCallPolicy) => readonly CapabilityViolation[] {
  return (target, policy) => {
    const violations: CapabilityViolation[] = []
    if (target.apiType !== apiType) {
      violations.push({ capability: 'policy', reason: `target apiType ${target.apiType} is not served by ${apiType}` })
    }
    if (policy.targetFingerprint !== target.targetFingerprint) {
      violations.push({ capability: 'policy', reason: 'call policy was resolved for a different target' })
    }
    return violations
  }
}

/** LangChain usage_metadata of a normalized usage (the shape AgentService's token accounting reads). */
export function usageMetadataOf(usage: NormalizedUsage | undefined): Record<string, unknown> | undefined {
  if (!usage || usage.inputTokens === undefined || usage.outputTokens === undefined) return undefined
  return {
    input_tokens: usage.inputTokens,
    output_tokens: usage.outputTokens,
    total_tokens: usage.totalTokens ?? usage.inputTokens + usage.outputTokens,
    ...(usage.cachedInputTokens !== undefined ? { input_token_details: { cache_read: usage.cachedInputTokens } } : {}),
    ...(usage.reasoningTokens !== undefined ? { output_token_details: { reasoning: usage.reasoningTokens } } : {})
  }
}

/** A tool call of a projected assistant message, in wire identities. */
export interface ProjectedCall {
  readonly id: string
  readonly name: string
  readonly args: unknown
}

/** How an adapter that builds its own request body reads transcript messages. */
export interface MessageProjection {
  /** The error for content the adapter cannot send (unsupported_content, named for the adapter). */
  unsupported(message: string): TargetProjectionError
  /** Plain text of a system/tool message: a string, or text blocks only. */
  plainText(content: unknown, role: string): string
  /** Assistant text: a string, or text / output_text blocks only (native reasoning blocks were removed upstream). */
  assistantText(content: unknown): string
  /** Parsed tool calls of a projected assistant message (wire identities; prepareForTarget repaired ids and names). */
  toolCallsOf(message: BaseMessage): ProjectedCall[]
  /** The projected assistant message in application identities (what a sidecar's contentHash was computed over). */
  appIdentityView(message: BaseMessage, map: ToolIdentityMap): { content: unknown; tool_calls: unknown[] }
}

/** The message projection of the adapter for `apiType`. */
export function messageProjection(apiType: ModelApiType): MessageProjection {
  function unsupported(message: string): TargetProjectionError {
    return new TargetProjectionError('unsupported_content', `${apiType}: ${message}`)
  }

  function plainText(content: unknown, role: string): string {
    if (typeof content === 'string') return content
    if (!Array.isArray(content)) throw unsupported(`${role} message content is not text`)
    return content
      .map((part) => {
        if (typeof part === 'string') return part
        if (isRecord(part) && part.type === 'text' && typeof part.text === 'string') return part.text
        throw unsupported(`${role} message has a ${String(isRecord(part) ? part.type : typeof part)} block`)
      })
      .join('')
  }

  function assistantText(content: unknown): string {
    if (typeof content === 'string') return content
    if (!Array.isArray(content)) throw unsupported('assistant message content is not text')
    return content
      .map((part) => {
        if (typeof part === 'string') return part
        if (isRecord(part) && (part.type === 'text' || part.type === 'output_text') && typeof part.text === 'string') {
          return part.text
        }
        throw unsupported(`assistant message has a ${String(isRecord(part) ? part.type : typeof part)} block`)
      })
      .join('')
  }

  function toolCallsOf(message: BaseMessage): ProjectedCall[] {
    return asArray((message as { tool_calls?: unknown }).tool_calls).map((call) => {
      if (!isRecord(call) || !nonEmptyString(call.id) || !nonEmptyString(call.name)) {
        throw unsupported('assistant tool call without id or name')
      }
      return { id: call.id, name: call.name, args: call.args }
    })
  }

  function appIdentityView(message: BaseMessage, map: ToolIdentityMap): { content: unknown; tool_calls: unknown[] } {
    return {
      content: message.content,
      tool_calls: toolCallsOf(message).map((call) => ({
        id: map.appCallId(call.id),
        name: map.appToolName(call.name),
        args: call.args
      }))
    }
  }

  return { unsupported, plainText, assistantText, toolCallsOf, appIdentityView }
}

/** A decoded response as a decision reads it. */
export interface DecodedDecisionResponse {
  /** tool calls in response order, each with its parsed arguments or why they cannot be used */
  calls(): ReadonlyArray<{ readonly slot: { readonly name?: string }; readonly args?: Record<string, unknown>; readonly error?: string }>
  /** visible text of the response */
  text(): string
}

/**
 * The answer of one decision: the call of the decision tool (else the first call), parsed against the decision
 * schema. A response without any call fails as empty (no text either) or as a missing decision call; a call whose
 * arguments are unusable fails as invalid output.
 */
export function decisionOf(response: DecodedDecisionResponse, invocation: DecisionInvocation): unknown {
  const { decisionName, toolName } = invocation
  const calls = response.calls()
  const call = calls.find((item) => item.slot.name === toolName) ?? calls[0]
  if (!call) {
    const text = response.text()
    if (text.trim().length === 0) throw new ModelGateError('empty_response', `No response was returned for ${decisionName}`)
    // no tool call arrived at all (an unparsable one would be a call with an error)
    throw missingDecisionToolCall(decisionName, toolName, { responseText: text })
  }
  if (call.args === undefined) {
    throw new ModelGateError('invalid_output', `Tool call arguments for ${decisionName} are unusable: ${call.error}`, { decisionName })
  }
  return parseDecision(invocation.schema, call.args, decisionName)
}
