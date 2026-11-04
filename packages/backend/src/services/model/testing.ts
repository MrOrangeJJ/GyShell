import type { ModelDefinition } from '../../types'
import { createBuiltinProviderRegistry } from './adapters'
import { createModelCallGate, type ModelCallGate, type ModelCallSpan, type ModelRoleBinding } from './callGate'
import { deepFreeze } from './canonical'
import { MODEL_ROLES, type ModelRole } from './contracts'
import { resolveTargetIdentity } from './registry'

/**
 * Spec support: turns the pre-gate session binding literal specs wrote (raw fake clients per role) into a gate-backed
 * session binding. Each role runs on the fake client it ran on before the gate: the fake becomes the role's transport
 * of an openai-chat target, so every decision is the plain decision tool (bindTools + stream). Not used by production
 * code.
 */

export interface LegacySessionBindingShape {
  readonly profileId?: string
  readonly model?: unknown
  readonly actionModel?: unknown
  readonly thinkingModel?: unknown
  readonly compactionModel?: unknown
  readonly readFileSupport?: { image: boolean }
  readonly toolsForModel?: any[]
  readonly globalMaxTokens?: number
  readonly thinkingMaxTokens?: number
  readonly compactionMaxTokens?: number
}

export interface FakeSessionModelBinding {
  profileId: string
  gate: ModelCallGate
  readFileSupport: { image: boolean }
  toolsForModel: any[]
  globalMaxTokens: number
  thinkingMaxTokens: number
  compactionMaxTokens: number
}

export interface FakeSessionModelBindingOptions {
  readonly onSpan?: (span: ModelCallSpan) => void
}

const FAKE_API_KEY = 'fake-spec-key'
const DEFAULT_MAX_TOKENS = 200000

function modelNameOf(fake: unknown, role: ModelRole): string {
  const record = fake as { model?: unknown; modelName?: unknown } | null
  if (typeof record?.model === 'string' && record.model.trim()) return record.model
  if (typeof record?.modelName === 'string' && record.modelName.trim()) return record.modelName
  return `fake-${role}-model`
}

export function createFakeSessionModelBinding(
  legacy: LegacySessionBindingShape,
  options: FakeSessionModelBindingOptions = {}
): FakeSessionModelBinding {
  const globalMaxTokens = legacy.globalMaxTokens ?? DEFAULT_MAX_TOKENS
  const thinkingMaxTokens = legacy.thinkingMaxTokens ?? globalMaxTokens
  const compactionMaxTokens = legacy.compactionMaxTokens ?? thinkingMaxTokens
  // the pre-gate production binding always set every client (action and thinking fell back to main, compaction to
  // thinking, then main); a spec literal that leaves a client out gets the same fallback
  const clients: Record<ModelRole, unknown> = {
    main: legacy.model,
    action: legacy.actionModel ?? legacy.model,
    thinking: legacy.thinkingModel ?? legacy.model,
    compaction: legacy.compactionModel ?? legacy.thinkingModel ?? legacy.model
  }
  const maxTokens: Record<ModelRole, number> = {
    main: globalMaxTokens,
    action: globalMaxTokens,
    thinking: thinkingMaxTokens,
    compaction: compactionMaxTokens
  }

  const registry = createBuiltinProviderRegistry()
  const roles: Partial<Record<ModelRole, ModelRoleBinding>> = {}
  for (const role of MODEL_ROLES) {
    const client = clients[role]
    if (client === undefined || client === null) continue
    const definition: ModelDefinition = deepFreeze({
      id: `fake-${role}`,
      name: `fake-${role}`,
      model: modelNameOf(client, role),
      apiKey: FAKE_API_KEY,
      maxTokens: maxTokens[role],
      apiType: 'openai-chat'
    })
    const target = resolveTargetIdentity(definition, registry, role)
    roles[role] = { target, transportFactory: () => client }
  }

  return {
    profileId: legacy.profileId ?? 'fake-profile',
    gate: createModelCallGate({ roles, registry, ...(options.onSpan ? { onSpan: options.onSpan } : {}) }),
    readFileSupport: legacy.readFileSupport ?? { image: false },
    toolsForModel: legacy.toolsForModel ?? [],
    globalMaxTokens,
    thinkingMaxTokens,
    compactionMaxTokens
  }
}
