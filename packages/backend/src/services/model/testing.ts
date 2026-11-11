import { DEFAULT_MODEL_MAX_TOKENS, MODEL_ROLE_CHAINS, MODEL_ROLES, type ModelRole } from '@gyshell/shared'
import type { ModelDefinition } from '../../types'
import { createBuiltinProviderRegistry } from './adapters'
import { createModelCallGate, type ModelCallGate, type ModelCallSpan, type ModelRoleBinding } from './callGate'
import { deepFreeze } from './canonical'
import { resolveTargetIdentity } from './registry'

/**
 * Spec support: turns a session binding literal of raw fake clients per role (LegacySessionBindingShape) into a
 * gate-backed session binding. Each role runs on its fake client, which becomes the role's transport of an
 * openai-chat target, so every decision is the plain decision tool (bindTools + stream). Not used by production code.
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
  const globalMaxTokens = legacy.globalMaxTokens ?? DEFAULT_MODEL_MAX_TOKENS
  const thinkingMaxTokens = legacy.thinkingMaxTokens ?? globalMaxTokens
  const compactionMaxTokens = legacy.compactionMaxTokens ?? thinkingMaxTokens
  // a role the literal gives no client runs on the client of the next role in its chain, as a profile role without a
  // model of its own runs on the next role's model
  const ownClients: Record<ModelRole, unknown> = {
    main: legacy.model,
    action: legacy.actionModel,
    thinking: legacy.thinkingModel,
    compaction: legacy.compactionModel
  }
  const clientOf = (role: ModelRole): unknown =>
    MODEL_ROLE_CHAINS[role].map((source) => ownClients[source]).find((client) => client !== undefined && client !== null)
  const maxTokens: Record<ModelRole, number> = {
    main: globalMaxTokens,
    action: globalMaxTokens,
    thinking: thinkingMaxTokens,
    compaction: compactionMaxTokens
  }

  const registry = createBuiltinProviderRegistry()
  const roles: Partial<Record<ModelRole, ModelRoleBinding>> = {}
  for (const role of MODEL_ROLES) {
    const client = clientOf(role)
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
