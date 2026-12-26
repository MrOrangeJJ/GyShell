import type { TerminalTab } from "../../../types";
import {
  COMMAND_POLICY_DECISION_SCHEMA,
  createCommandPolicyUserPrompt,
} from "../../AgentHelper/prompts";
import { isAbortError } from "../../llmCore/error_predicates";
import type { AgentGraphState } from "../graph/graphState";
import { normalizeLogReason } from "../logReason";
import type { ModelDecisions } from "../modelDecisions";
import { buildActionModelHistoryBeforeActiveToolBatch } from "./actionModelHistory";

export interface NowaitAuditRequest {
  state: AgentGraphState;
  sessionId: string;
  command: string;
  terminal: TerminalTab;
  recentOutput: string;
  /** the run's signal; it stops the audit too */
  signal: AbortSignal | undefined;
}

/**
 * Asks the action model, while a waited-for command runs, whether the command should not block. A "nowait" that arrives
 * in time makes the wait end; an audit that fails, or arrives after stop(), changes nothing.
 */
export class NowaitAudit {
  private readonly controller = new AbortController();
  private readonly forwardAbort = () => this.controller.abort();
  private readonly task: Promise<void>;
  private waitActive = true;
  private switchReason: string | null = null;

  constructor(
    private readonly decisions: Pick<
      ModelDecisions,
      "getActionModelPolicyDecision"
    >,
    private readonly request: NowaitAuditRequest,
  ) {
    const { signal, state } = request;
    if (signal) {
      if (signal.aborted) {
        this.controller.abort();
      } else {
        signal.addEventListener("abort", this.forwardAbort, { once: true });
      }
    }
    this.task =
      state.execCommandActionModelEnabled !== false
        ? this.audit().catch((err: any) => {
            if (isAbortError(err) || this.controller.signal.aborted) {
              console.log(
                "[AgentService_v2][exec_command_guard] Abort trigger received. keep wait mode.",
              );
              return;
            }
            console.log(
              "[AgentService_v2][exec_command_guard] Decision skipped, keep wait mode.",
            );
          })
        : Promise.resolve();
  }

  shouldSkipWait(): boolean {
    return this.switchReason !== null;
  }

  getSkipWaitReason(): string | undefined {
    return this.switchReason === null
      ? undefined
      : this.switchReason ||
          "action model decided this command should not block";
  }

  /** The command returned: stops the audit; settles once it has ended. */
  stop(): Promise<void> {
    this.waitActive = false;
    this.controller.abort();
    this.request.signal?.removeEventListener("abort", this.forwardAbort);
    return this.task;
  }

  private async audit(): Promise<void> {
    const { state, sessionId, command, terminal, recentOutput } = this.request;
    // Keep action-model judgment independent: do not include global waitMode choice in prompt.
    const finalMessagesForActionModel = [
      ...buildActionModelHistoryBeforeActiveToolBatch(state),
      createCommandPolicyUserPrompt({
        tabTitle: terminal.title,
        tabId: terminal.id,
        tabType: terminal.type,
        command,
        recentOutput,
      }),
    ];

    const decision = await this.decisions.getActionModelPolicyDecision(
      sessionId,
      finalMessagesForActionModel,
      COMMAND_POLICY_DECISION_SCHEMA,
      this.controller.signal,
      "exec_command_parallel_audit",
      "action_exec_parallel_audit",
    );

    const decisionReason = normalizeLogReason(decision.reason);
    if (decision.decision === "nowait") {
      console.log(
        `[AgentService_v2][exec_command_guard] Triggered nowait switch. reason=${decisionReason}`,
      );
    } else {
      console.log(
        `[AgentService_v2][exec_command_guard] Decision kept wait mode. reason=${decisionReason}`,
      );
    }

    if (this.waitActive && decision.decision === "nowait") {
      this.switchReason = String(decision.reason || "").trim();
    }
  }
}
