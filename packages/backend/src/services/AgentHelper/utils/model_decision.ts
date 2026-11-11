import type { ModelRole } from '@gyshell/shared'
import type { BaseMessage } from '@langchain/core/messages'
import type { z } from 'zod'
import type { CallRunContext, ModelCallGate, PlainToolDecisionOptions } from '../../model/callGate'
import type { CallSite } from '../../model/contracts'
import { unwrapModelCallError } from '../../model/errors'
import type { TerminalReferenceMigrationResolver } from './legacy_terminal_tool_calls'
import {
  invokeWithRetryAndSanitizedInput,
  type CommandOutputBackingSourceResolver,
  type RetryCapableHelpers
} from './model_messages'

export interface DecisionWithRetryInput<T extends z.ZodTypeAny> {
  readonly gate: ModelCallGate
  readonly role: ModelRole
  readonly callSite: CallSite
  readonly decisionName: string
  readonly schema: T
  readonly messages: BaseMessage[]
  /** run identity of every attempt; each attempt is sent with an empty physicalRunId and its number as attemptId */
  readonly run: Pick<CallRunContext, 'sessionId' | 'turnId'>
  readonly signal: AbortSignal | undefined
  readonly plainTool?: PlainToolDecisionOptions
  /** helpers.invokeWithRetry runs the attempts */
  readonly helpers: RetryCapableHelpers
  readonly maxRetries: number
  readonly delaysMs: number[]
  readonly onRetry?: (attempt: number) => void
  /** sees the error of each failed attempt before it is rethrown */
  readonly onAttemptError?: (error: unknown) => void
  readonly modelSupportsImage?: boolean
  readonly getCommandOutputBackingSource?: CommandOutputBackingSourceResolver
  readonly terminalReferenceMigrationResolver?: TerminalReferenceMigrationResolver
}

/**
 * One decision through the gate: one plain decision tool call on the role's model. Each attempt sends a freshly
 * sanitized request view. A failure is rethrown as the original provider/transport error.
 */
export async function invokeDecisionWithRetry<T extends z.ZodTypeAny>(
  input: DecisionWithRetryInput<T>
): Promise<z.infer<T>> {
  let attemptCount = 0
  return await invokeWithRetryAndSanitizedInput({
    helpers: input.helpers,
    messages: input.messages,
    modelSupportsImage: input.modelSupportsImage,
    signal: input.signal,
    operation: async (sanitizedMessages) => {
      attemptCount += 1
      try {
        return (await input.gate.invokeDecision({
          role: input.role,
          callSite: input.callSite,
          decisionName: input.decisionName,
          schema: input.schema,
          messages: sanitizedMessages,
          run: {
            sessionId: input.run.sessionId,
            turnId: input.run.turnId,
            physicalRunId: '',
            attemptId: String(attemptCount)
          },
          ...(input.signal ? { signal: input.signal } : {}),
          ...(input.plainTool ? { plainTool: input.plainTool } : {})
        })) as z.infer<T>
      } catch (error) {
        input.onAttemptError?.(error)
        throw unwrapModelCallError(error)
      }
    },
    onRetry: input.onRetry,
    maxRetries: input.maxRetries,
    delaysMs: input.delaysMs,
    getCommandOutputBackingSource: input.getCommandOutputBackingSource,
    terminalReferenceMigrationResolver: input.terminalReferenceMigrationResolver
  })
}
