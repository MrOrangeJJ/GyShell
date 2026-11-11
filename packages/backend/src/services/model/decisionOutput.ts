import { ModelGateError } from './errors'

/**
 * What every adapter does with a decision's answer: the decision is one plain tool call (no tool_choice), so the
 * answer is that call's arguments, validated by the decision schema. The diagnostics of a missing call have one shape
 * on every API (missingDecisionToolCall), so a caller reads them the same way whatever the API.
 */

/** Strategy label a decision logs: one plain tool call, no tool_choice, streamed. */
export const DECISION_STRATEGY = 'plain_tool_call_without_tool_choice_stream'

/** Bound of the response text kept in the diagnostics of a missing decision call. */
export const DECISION_DIAGNOSTIC_TEXT_LIMIT = 2000

/** The decision value: the schema's parse of the call's arguments (a ZodError is classified invalid_output). */
export function parseDecision(schema: unknown, value: unknown, decisionName: string): unknown {
  const parser = schema as { parse?: (input: unknown) => unknown } | null
  if (!parser || typeof parser.parse !== 'function') {
    throw new ModelGateError('invalid_output', `Decision schema for ${decisionName} cannot parse values`)
  }
  return parser.parse(value)
}

/** What the model returned instead of the decision call, in the adapter's own terms. */
export interface MissingDecisionObservation {
  /** visible text of the response */
  readonly responseText: string
  /** tool calls parsed from the response (none of them usable as the decision) */
  readonly parsedToolCalls?: readonly unknown[]
  /** provider tool-call payloads as received */
  readonly rawToolCalls?: readonly unknown[]
  /** tool calls the response carried but that could not be parsed */
  readonly invalidToolCalls?: readonly unknown[]
}

/** The `invalid_output` error of a response without a decision call (retryable: the model may call it next time). */
export function missingDecisionToolCall(
  decisionName: string,
  toolName: string,
  observed: MissingDecisionObservation
): ModelGateError {
  return new ModelGateError('invalid_output', `No tool call was returned for ${decisionName}`, {
    decisionName,
    modelToolName: toolName,
    strategy: DECISION_STRATEGY,
    responseText: String(observed.responseText ?? '').slice(0, DECISION_DIAGNOSTIC_TEXT_LIMIT),
    parsedToolCalls: [...(observed.parsedToolCalls ?? [])],
    rawToolCalls: [...(observed.rawToolCalls ?? [])],
    invalidToolCalls: [...(observed.invalidToolCalls ?? [])]
  })
}
