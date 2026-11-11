import {
  MODEL_ROLE_CHAINS,
  effectiveReasoningEffort,
  isModelRole,
  isReasoningEffort,
  type ModelCapabilityState,
  type ModelRole,
  type ReasoningEffort
} from '@gyshell/shared'
import { deepFreeze } from './canonical'
import { CALL_SITES, type CallReasoning, type CallSite, type ResolvedCallPolicy, type TargetIdentity } from './contracts'

/**
 * Per-call-site request policy. A call site declares its roles and kind; the calling role's effort decides the
 * reasoning level on a target with a reasoning section. No call sends a temperature of its own: one is sent only when
 * the model's request parameters set it, so the provider's default applies unless the user asks for another.
 */

/** free_form = the caller's tools, answered by text and/or tool calls; decision = one plain decision tool call */
type CallKind = 'free_form' | 'decision'

export interface CallSiteSpec {
  readonly roles: readonly ModelRole[]
  readonly kind: CallKind
}

export const CALL_SITE_SPECS: Readonly<Record<CallSite, CallSiteSpec>> = deepFreeze({
  // The main agent turn (its non-streamed fallback is the same call). Thinking pass = role thinking.
  main_turn: { roles: ['main', 'thinking'], kind: 'free_form' },
  // Action decisions.
  action_write_stdin: { roles: ['action'], kind: 'decision' },
  action_exec_parallel_audit: { roles: ['action'], kind: 'decision' },
  // Thinking-role decisions (guards, self-correction).
  guard_task_completion: { roles: ['thinking'], kind: 'decision' },
  guard_task_continue: { roles: ['thinking'], kind: 'decision' },
  self_correction_audit: { roles: ['thinking'], kind: 'decision' },
  self_correction_instruction: { roles: ['thinking'], kind: 'decision' },
  // Compaction summaries.
  compaction: { roles: ['compaction'], kind: 'decision' },
  compaction_turn_prefix: { roles: ['compaction'], kind: 'decision' },
  // TerminalCommandDraftService (profile main model).
  terminal_command_draft: { roles: ['main'], kind: 'decision' }
})

export class CallPolicyError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CallPolicyError'
  }
}

export function isCapabilityUsable(state: ModelCapabilityState): boolean {
  return state === 'allowed' || state === 'required'
}

/**
 * Reasoning of a call on `target`: none without a reasoning section; otherwise the requested level (the model's
 * default when the role has none) clamped to the levels the model offers, with the value sent for it.
 */
function reasoningFor(target: TargetIdentity, requested: ReasoningEffort | undefined): CallReasoning | null {
  const reasoning = target.reasoning
  const effort = effectiveReasoningEffort(reasoning, requested)
  if (!reasoning || effort === undefined) return null
  const value = reasoning.efforts[effort]
  if (value === undefined || (value === null && effort !== 'off')) {
    // the registry stores the section in its validated form: an offered level always has a value, null only on off
    throw new CallPolicyError(`Reasoning section of the target has no value for level ${effort}`)
  }
  return { effort, value }
}

/** Whether the call thinks: its target has a reasoning section and the call runs at a level other than `off`. */
export function callThinks(policy: Pick<ResolvedCallPolicy, 'reasoning'>): boolean {
  return policy.reasoning !== null && policy.reasoning.effort !== 'off'
}

/** Whether the call turns thinking off (the `off` level of a reasoning section): no reasoning is sent back or kept. */
export function callTurnsThinkingOff(policy: Pick<ResolvedCallPolicy, 'reasoning'>): boolean {
  return policy.reasoning?.effort === 'off'
}

export interface CallPolicyInput {
  readonly callSite: CallSite
  readonly role: ModelRole
  readonly backingRole: ModelRole
  readonly target: TargetIdentity
  /** effort the calling role asks for (its profile's stored effort); undefined = the model's default */
  readonly effort?: ReasoningEffort
}

export function resolveCallPolicy(input: CallPolicyInput): ResolvedCallPolicy {
  const { callSite, role, backingRole, target, effort } = input
  if (!(CALL_SITES as readonly string[]).includes(callSite)) {
    throw new CallPolicyError(`Unknown call site ${JSON.stringify(callSite)}`)
  }
  if (!isModelRole(role)) {
    throw new CallPolicyError(`Unknown model role ${JSON.stringify(role)}`)
  }
  const spec = CALL_SITE_SPECS[callSite]
  if (!spec.roles.includes(role)) {
    throw new CallPolicyError(`Call site ${callSite} is not served by role ${role}`)
  }
  // a role is served by its own model or by the model of a role later in its chain
  if (!MODEL_ROLE_CHAINS[role].includes(backingRole)) {
    throw new CallPolicyError(`Role ${role} cannot be backed by role ${JSON.stringify(backingRole)}`)
  }
  if (!target || typeof target.targetFingerprint !== 'string' || target.targetFingerprint.length === 0) {
    throw new CallPolicyError('Call policy needs a resolved target')
  }
  if (effort !== undefined && !isReasoningEffort(effort)) {
    throw new CallPolicyError(`Unknown reasoning effort ${JSON.stringify(effort)}`)
  }

  const reasoning = reasoningFor(target, effort)

  // every decision is one plain tool call; a free-form call carries the caller's tools
  const tools: ResolvedCallPolicy['tools'] = spec.kind === 'free_form' ? 'session' : 'decision'

  return deepFreeze({
    v: 1,
    callSite,
    targetFingerprint: target.targetFingerprint,
    role,
    backingRole,
    reasoning,
    tools
  })
}
