import { MODEL_ROLES, type ModelRole } from "@gyshell/shared";
import type { ModelDefinition } from "../../types";
import { buildToolsForModel } from "../AgentHelper/tools";
import { computeReadFileSupportForModels } from "../AgentHelper/utils/model_config";
import type { ModelCallGate } from "../model/callGate";
import {
  createProfileModelGate,
  resolveProfileGate,
} from "../model/profileGate";
import type { AgentSettingsState } from "./agentSettingsState";

/**
 * Models of one session's profile. Every model call goes through `gate` (call sites receive a gate, never a raw
 * client); the gate's targets decide the decision method, reasoning and endpoint of each call.
 */
export interface SessionModelBinding {
  profileId: string;
  gate: ModelCallGate;
  readFileSupport: { image: boolean };
  toolsForModel: any[];
  globalMaxTokens: number;
  thinkingMaxTokens: number;
  compactionMaxTokens: number;
}

export interface SessionModelBindingsPorts {
  settings: Pick<AgentSettingsState, "current">;
}

/** The model binding each session runs on: made from its locked profile, kept until the session releases it. */
export class SessionModelBindings {
  private readonly bindings = new Map<string, SessionModelBinding>();

  constructor(private readonly ports: SessionModelBindingsPorts) {}

  /**
   * Session binding of a settings profile, or the reason it cannot be bound: a user-facing sentence naming the
   * profile, the model and what to fix (shown as the run's chat error).
   */
  buildModelBindingFromProfileId(
    profileId: string,
  ):
    | { binding: SessionModelBinding }
    | { binding: null; reason: string; cause?: unknown } {
    const settings = this.ports.settings.current;
    if (!settings) {
      return { binding: null, reason: "Model settings are not loaded yet." };
    }

    const resolved = resolveProfileGate(settings.models, profileId, (profile) =>
      createProfileModelGate(profile, settings.models.items),
    );
    if (resolved.kind === "profile_not_found") {
      console.warn(
        "[AgentService_v2] Profile not found for session binding:",
        profileId,
      );
      return {
        binding: null,
        reason: `Model profile "${profileId}" no longer exists. Choose another profile.`,
      };
    }
    const { profile } = resolved;
    const profileLabel = profile.name || profile.id;
    const modelLabel = (item: ModelDefinition) => item.name || item.model;

    if (resolved.kind === "global_model_unusable") {
      const { globalItem } = resolved;
      console.warn(
        "[AgentService_v2] Global model is invalid for session binding:",
        {
          profileId,
          globalModelId: profile.globalModelId,
        },
      );
      return {
        binding: null,
        reason: globalItem
          ? `The global model "${modelLabel(globalItem)}" of profile "${profileLabel}" has no API key. ` +
            "Add it in Settings > Model."
          : `Profile "${profileLabel}" has no global model. Choose one in Settings > Model.`,
      };
    }

    if (resolved.kind === "target_refused") {
      const { error } = resolved;
      console.warn(
        "[AgentService_v2] Model target is invalid for session binding:",
        {
          profileId,
          code: error.code,
          role: error.details.role,
          modelItemId: error.details.modelItemId,
          apiType: error.details.apiType,
        },
      );
      const failedItem = settings.models.items.find(
        (m) => m.id === error.details.modelItemId,
      );
      const subject = failedItem
        ? `Model "${modelLabel(failedItem)}"`
        : "A model";
      const role = error.details.role ? ` (${error.details.role} role)` : "";
      return {
        binding: null,
        reason: `${subject} of profile "${profileLabel}" cannot be used${role}: ${error.message}.`,
        cause: error,
      };
    }
    const { targets, gate } = resolved.gate;
    // the models the profile binds with a key of their own; none of them may refuse images
    const boundModels = MODEL_ROLES.filter(
      (role) => targets[role].backingRole === role,
    ).map((role) => targets[role].definition);
    const readFileSupport = computeReadFileSupportForModels(boundModels);
    const toolsForModel = buildToolsForModel(readFileSupport);

    return {
      binding: {
        profileId,
        gate,
        readFileSupport,
        toolsForModel,
        // context window of the model that serves the role: a role without a model of its own runs on, and is
        // budgeted by, the model it inherits
        globalMaxTokens: targets.main.target.contextWindow,
        thinkingMaxTokens: targets.thinking.target.contextWindow,
        compactionMaxTokens: targets.compaction.target.contextWindow,
      },
    };
  }

  ensureSessionModelBinding(
    sessionId: string,
    profileId: string,
  ): SessionModelBinding {
    const existing = this.bindings.get(sessionId);
    if (existing && existing.profileId === profileId) {
      return existing;
    }

    const next = this.buildModelBindingFromProfileId(profileId);
    if (next.binding === null) {
      const failure: Error & { cause?: unknown } = new Error(next.reason);
      if (next.cause !== undefined) failure.cause = next.cause;
      throw failure;
    }

    this.bindings.set(sessionId, next.binding);
    return next.binding;
  }

  getSessionModelBinding(sessionId: string): SessionModelBinding {
    const binding = this.bindings.get(sessionId);
    if (!binding) {
      throw new Error(
        `Session model binding not found for session: ${sessionId}`,
      );
    }
    return binding;
  }

  findSessionModelBinding(sessionId: string): SessionModelBinding | undefined {
    return this.bindings.get(sessionId);
  }

  getPrimaryModelMaxTokensForSession(sessionId: string): number | undefined {
    const binding = this.bindings.get(sessionId);
    if (!binding) return undefined;
    return binding.globalMaxTokens;
  }

  releaseSessionModelBinding(sessionId: string): void {
    this.bindings.delete(sessionId);
  }
}

/** Role of the next main request: the thinking model serves only the first request of a turn that enables it. */
export function getNextMainRequestRole(state: {
  firstTurnThinkingModelEnabled?: boolean;
  modelRequestPassCount?: number;
}): ModelRole {
  const completedMainRequests =
    typeof state.modelRequestPassCount === "number"
      ? state.modelRequestPassCount
      : 0;
  return state.firstTurnThinkingModelEnabled === true &&
    completedMainRequests === 0
    ? "thinking"
    : "main";
}

export function getNextMainRequestMaxTokens(
  binding: Pick<SessionModelBinding, "globalMaxTokens" | "thinkingMaxTokens">,
  state: {
    firstTurnThinkingModelEnabled?: boolean;
    modelRequestPassCount?: number;
  },
): number {
  return getNextMainRequestRole(state) === "thinking"
    ? binding.thinkingMaxTokens
    : binding.globalMaxTokens;
}
