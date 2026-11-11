import type { ProviderRegistrationV1 } from '../contracts'
import { createProviderRegistrationRegistry, type ProviderRegistry } from '../registry'
import { ANTHROPIC_MESSAGES_REGISTRATION } from './anthropicMessages'
import { OPENAI_CHAT_REGISTRATION } from './openaiChat'
import { OPENAI_RESPONSES_REGISTRATION } from './openaiResponses'

/** Adapters this build serves. A definition whose apiType has none is refused (ModelTargetError unregistered_api). */
export const BUILTIN_PROVIDER_REGISTRATIONS: readonly ProviderRegistrationV1[] = Object.freeze([
  OPENAI_CHAT_REGISTRATION,
  OPENAI_RESPONSES_REGISTRATION,
  ANTHROPIC_MESSAGES_REGISTRATION
])

export function createBuiltinProviderRegistry(): ProviderRegistry<ProviderRegistrationV1> {
  return createProviderRegistrationRegistry(BUILTIN_PROVIDER_REGISTRATIONS)
}
