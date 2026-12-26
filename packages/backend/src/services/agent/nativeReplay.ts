import type { ModelRole } from "@gyshell/shared";
import type { BaseMessage } from "@langchain/core/messages";
import { convertToOpenAITool } from "@langchain/core/utils/function_calling";
import { TokenManager } from "../AgentHelper/TokenManager";
import { hasAnyUserInputTag } from "../AgentHelper/prompts";
import {
  buildDynamicRequestHistory,
  prepareModelInputMessagesForInvocation,
} from "../AgentHelper/utils/model_messages";
import type { NativeReplayEntry } from "../model/contracts";
import {
  type NativeSidecarRecord,
  requiresPrefixBinding,
} from "../model/nativeSidecar";
import { collectReplaySidecars } from "../model/replaySidecars";
import type { IChatHistoryRuntime } from "../runtimeContracts";
import type { MainRequestTools } from "./mainRequestTools";
import type { SessionModelBindings } from "./modelBindings";
import type { ModelInputSources } from "./modelInputSources";
import type { AgentRunRegistry } from "./run/runScope";

/**
 * Native reasoning the next main request sends back (estimateReplayTokens), in estimated tokens by owning message id.
 * `sent`: all of it. `prefixFree`: the part a compacted tail still sends, the records not bound to the request prefix
 * (readable dialect reasoning); a summary changes the prefix of every later message. `read`: the part every provider
 * reads, the readable records (DeepSeek reads every turn's when the request has tools) and the bound records of the
 * answers after the latest user input. Earlier answers' bound records are ignored by Claude Sonnet 4.5, Haiku 4.5 and
 * older and by OpenAI models before GPT-5.6; the models that read them counted them in the usage they reported for
 * the previous request, which the token check compares as well. `toolTokens`: the request's tool definitions (JSON),
 * counted only when a rejection is explained (the token check itself estimates the content alone).
 */
export interface ReplayTokenEstimate {
  readonly sent: ReadonlyMap<string, number>;
  readonly prefixFree: ReadonlyMap<string, number>;
  readonly read: ReadonlyMap<string, number>;
  readonly toolTokens: number;
}

const NO_REPLAY_TOKENS: ReplayTokenEstimate = Object.freeze({
  sent: new Map<string, number>(),
  prefixFree: new Map<string, number>(),
  read: new Map<string, number>(),
  toolTokens: 0,
});

export function totalReplayTokens(
  replayTokens: ReadonlyMap<string, number>,
): number {
  let total = 0;
  for (const tokens of replayTokens.values()) total += tokens;
  return total;
}

/** Per message, the larger of two replay estimates. */
export function maxReplayTokens(
  first: ReadonlyMap<string, number>,
  second: ReadonlyMap<string, number>,
): ReadonlyMap<string, number> {
  const merged = new Map(first);
  for (const [messageId, tokens] of second) {
    merged.set(messageId, Math.max(merged.get(messageId) ?? 0, tokens));
  }
  return merged;
}

/** Persisted ids of the messages after the latest user input of `messages` (the current turn); null without one. */
function currentTurnMessageIds(
  messages: readonly BaseMessage[],
): ReadonlySet<string> | null {
  const ids = new Set<string>();
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.getType() === "human" && hasAnyUserInputTag(message.content)) {
      return ids;
    }
    const messageId = (message as any)?.additional_kwargs?._gyshellMessageId;
    if (typeof messageId === "string") ids.add(messageId);
  }
  return null;
}

export interface NativeReplayPorts {
  chatHistoryService: Pick<IChatHistoryRuntime, "loadNativeSidecars">;
  runs: Pick<AgentRunRegistry, "find">;
  modelBindings: Pick<SessionModelBindings, "findSessionModelBinding">;
  mainRequestTools: Pick<MainRequestTools, "buildMainRequestTools">;
  modelInput: ModelInputSources;
}

/** The native reasoning a main request may send back, and its size. */
export class NativeReplay {
  constructor(private readonly ports: NativeReplayPorts) {}

  /**
   * Native sidecars a main request may replay: the records its assistant messages reference (collectReplaySidecars),
   * this run's unsaved records first, then stored ones. The target's registration decides which are sent. A lookup
   * failure only turns replay off for the request. `report` false (a size estimate): no warnings, the request
   * that sends them reports.
   */
  replaySidecarsFor(
    sessionId: string,
    physicalRunId: string | undefined,
    messages: readonly BaseMessage[],
    report = true,
  ): NativeSidecarRecord[] {
    try {
      return collectReplaySidecars(messages, {
        pending: this.ports.runs.find(physicalRunId)?.pendingNativeRecords,
        loadStored: (messageIds) => {
          const loaded = this.ports.chatHistoryService.loadNativeSidecars(
            sessionId,
            messageIds,
          );
          if (report && loaded.invalid > 0) {
            console.warn(
              `[AgentService_v2] Skipped ${loaded.invalid} stored native sidecar(s) that no longer validate (sessionId=${sessionId}).`,
            );
          }
          return loaded.records;
        },
      });
    } catch (error) {
      if (report) {
        console.warn(
          `[AgentService_v2] Native replay is off for this request; its sidecars could not be loaded (sessionId=${sessionId}): ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      return [];
    }
  }

  /**
   * Estimated tokens (TokenManager's estimate of the JSON) of the native reasoning the next main request (`role`,
   * built from `historyMessages`) sends back. The gate's replay preview decides from the request view and tools that
   * request is built from, so a record is counted only when the request sends it (same target, request prefix,
   * content, thinking level). The content estimate does not cover it. Without a binding, or when the preview fails,
   * nothing is added (the content estimate alone).
   */
  async estimateReplayTokens(
    sessionId: string,
    physicalRunId: string | undefined,
    historyMessages: BaseMessage[],
    role: ModelRole,
  ): Promise<ReplayTokenEstimate> {
    const binding = sessionId
      ? this.ports.modelBindings.findSessionModelBinding(sessionId)
      : undefined;
    if (!binding) return NO_REPLAY_TOKENS;
    // the view requestMainModelTurn sends (buildDynamicRequestHistory, then invokeWithRetryAndSanitizedInput)
    const modelSupportsImage = binding.readFileSupport.image;
    const requestView = prepareModelInputMessagesForInvocation(
      buildDynamicRequestHistory(historyMessages, { modelSupportsImage }),
      {
        modelSupportsImage,
        getCommandOutputBackingSource:
          this.ports.modelInput.getCommandOutputBackingSource,
        terminalReferenceMigrationResolver:
          this.ports.modelInput.terminalReferenceMigrationResolver,
      },
    );
    const sidecars = this.replaySidecarsFor(
      sessionId,
      physicalRunId,
      requestView,
      false,
    );
    if (sidecars.length === 0) return NO_REPLAY_TOKENS;
    let entries: readonly NativeReplayEntry[];
    let toolTokens: number;
    try {
      const tools = await this.ports.mainRequestTools.buildMainRequestTools(
        binding,
        false,
      );
      entries = binding.gate.replayPreview({
        role,
        callSite: "main_turn",
        messages: requestView,
        tools,
        nativeSidecars: sidecars,
      });
      // the wire form the gate sends (prepareForTarget converts every tool the same way)
      toolTokens = TokenManager.estimate(
        JSON.stringify(tools.map((tool) => convertToOpenAITool(tool))),
      );
    } catch {
      return NO_REPLAY_TOKENS;
    }
    const records = new Map(
      sidecars.map((record) => [record.sidecarId, record]),
    );
    const currentTurn = currentTurnMessageIds(requestView);
    const sent = new Map<string, number>();
    const prefixFree = new Map<string, number>();
    const read = new Map<string, number>();
    const add = (
      into: Map<string, number>,
      messageId: string,
      tokens: number,
    ) => into.set(messageId, (into.get(messageId) ?? 0) + tokens);
    for (const entry of entries) {
      const record = records.get(entry.sidecarId);
      if (!record) continue;
      const tokens = TokenManager.estimate(JSON.stringify(record.payload));
      add(sent, record.messageId, tokens);
      const prefixBound = requiresPrefixBinding(record);
      if (!prefixBound) add(prefixFree, record.messageId, tokens);
      if (!prefixBound || !currentTurn || currentTurn.has(record.messageId)) {
        add(read, record.messageId, tokens);
      }
    }
    return { sent, prefixFree, read, toolTokens };
  }
}
