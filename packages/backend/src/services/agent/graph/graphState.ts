import type { BaseMessage } from "@langchain/core/messages";
import { Annotation } from "@langchain/langgraph";
import type { PlannedToolCall } from "../../AgentHelper/tool_batch_planner";
import { NonPersistedLastValueChannel } from "../../AgentHelper/transientState";
import type { StartTaskInput, StartTaskMode } from "../../Gateway/types";

const Ann: any = Annotation;
type StartupInputState = StartTaskInput | undefined;
type StartupModeState = StartTaskMode;

export const StateAnnotation = Ann.Root({
  // Runtime/Persistence Context - single source of truth for the whole graph
  messages: Ann({
    reducer: (x: BaseMessage[], y?: BaseMessage | BaseMessage[]) => {
      if (!y) return x;

      if (Array.isArray(y)) {
        return y;
      }
      return [...x, y];
    },
    default: () => [],
  }),
  // Token State - tracked separately
  token_state: Ann({
    reducer: (
      current: { current_tokens: number; max_tokens: number },
      update?: Partial<{ current_tokens: number; max_tokens: number }>,
    ) => {
      if (!update) return current;
      return { ...current, ...update };
    },
    default: () => ({ current_tokens: 0, max_tokens: 0 }),
  }),
  // Add sessionId to the state to track which session this execution belongs to
  sessionId: Ann({
    reducer: (x: string, y?: string) => y ?? x,
    default: () => "",
  }),
  // A physical run ID exists only for one process-local graph invocation.
  // It must remain readable while that invocation is live but never resume
  // from a checkpoint into a later invocation.
  physicalRunId: new NonPersistedLastValueChannel<string>(() => ""),
  startup_input: Ann({
    reducer: (x: StartupInputState, y?: StartTaskInput) => y ?? x,
    default: (): StartupInputState => undefined,
  }),
  startup_mode: Ann({
    reducer: (x: StartupModeState, y?: StartupModeState) => y ?? x,
    default: () => "normal",
  }),
  // Tool queues carry process-local execution metadata and runtime leases.
  // The channel and saver intentionally keep them out of checkpoints.
  pendingToolCalls: new NonPersistedLastValueChannel<any[]>(() => []),
  pendingToolSupplementMessages: Ann({
    reducer: (x: BaseMessage[], y?: BaseMessage[]) =>
      Array.isArray(y) ? y : x,
    default: (): BaseMessage[] => [],
  }),
  completionGuardDecision: Ann({
    reducer: (x: "end" | "continue", y?: "end" | "continue") => y ?? x,
    default: () => "end",
  }),
  modelRequestPassCount: Ann({
    reducer: (x: number, y?: number) => (typeof y === "number" ? y : x),
    default: () => 0,
  }),
  runtimeThinkingCorrectionEnabled: Ann({
    reducer: (x: boolean, y?: boolean) => (typeof y === "boolean" ? y : x),
    default: () => true,
  }),
  loopGuardEnabled: Ann({
    reducer: (x: boolean, y?: boolean) => (typeof y === "boolean" ? y : x),
    default: () => true,
  }),
  taskFinishGuardEnabled: Ann({
    reducer: (x: boolean, y?: boolean) => (typeof y === "boolean" ? y : x),
    default: () => true,
  }),
  firstTurnThinkingModelEnabled: Ann({
    reducer: (x: boolean, y?: boolean) => (typeof y === "boolean" ? y : x),
    default: () => false,
  }),
  execCommandActionModelEnabled: Ann({
    reducer: (x: boolean, y?: boolean) => (typeof y === "boolean" ? y : x),
    default: () => true,
  }),
  writeStdinActionModelEnabled: Ann({
    reducer: (x: boolean, y?: boolean) => (typeof y === "boolean" ? y : x),
    default: () => true,
  }),
});

/** The graph's channels as a node reads them. */
export interface AgentGraphState {
  messages: BaseMessage[];
  token_state: { current_tokens: number; max_tokens: number };
  sessionId: string;
  physicalRunId: string;
  startup_input: StartupInputState;
  startup_mode: StartupModeState;
  pendingToolCalls: PlannedToolCall[];
  pendingToolSupplementMessages: BaseMessage[];
  completionGuardDecision: "end" | "continue";
  modelRequestPassCount: number;
  runtimeThinkingCorrectionEnabled: boolean;
  loopGuardEnabled: boolean;
  taskFinishGuardEnabled: boolean;
  firstTurnThinkingModelEnabled: boolean;
  execCommandActionModelEnabled: boolean;
  writeStdinActionModelEnabled: boolean;
  /** not a channel: parallel_tools sets it on the state of one isolated call */
  _gyshellParallelToolIsolation?: boolean;
}

/** What a node returns: the channels it changes. */
export type AgentGraphUpdate = Partial<AgentGraphState> & {
  /** not a channel: the terminal an isolated exec_command left busy (parallel_tools reads it) */
  _gyshellRuntimeTerminalBoundaryId?: string;
};

/** The part of the runnable config the nodes use. */
export interface AgentNodeConfig {
  signal?: AbortSignal;
}

export function requireStateSessionId(state: AgentGraphState): string {
  const sessionId = state.sessionId;
  if (!sessionId) throw new Error("No session ID in state");
  return sessionId;
}

export function pendingToolCallsOf(state: AgentGraphState): PlannedToolCall[] {
  return Array.isArray(state.pendingToolCalls) ? state.pendingToolCalls : [];
}

export function pendingSupplementsOf(state: AgentGraphState): BaseMessage[] {
  return Array.isArray(state.pendingToolSupplementMessages)
    ? state.pendingToolSupplementMessages
    : [];
}
