import { AIMessage, type BaseMessage } from "@langchain/core/messages";
import {
  createSelfCorrectionAuditDecisionUserPrompt,
  createSelfCorrectionInstructionUserPrompt,
  SELF_CORRECTION_AUDIT_DECISION_SCHEMA,
  SELF_CORRECTION_INSTRUCTION_SCHEMA,
} from "../../AgentHelper/prompts";
import {
  type SelfCorrectionPendingInstruction,
  SelfCorrectionRuntimeManager,
} from "../../AgentHelper/utils/self_correction_runtime";
import { isAbortError } from "../../llmCore/error_predicates";
import { normalizeLogReason } from "../logReason";
import type { ModelDecisions } from "../modelDecisions";

export interface SelfCorrectionAuditsPorts {
  decisions: Pick<ModelDecisions, "getThinkingModelDecision">;
}

/**
 * Background audits of a running session's course. An audit that finds a wrong course leaves one instruction, which the
 * next main request takes; clearSession stops the running audits and forgets the instruction.
 */
export class SelfCorrectionAudits {
  private readonly runtime = new SelfCorrectionRuntimeManager();

  constructor(private readonly ports: SelfCorrectionAuditsPorts) {}

  consumePendingInstruction(
    sessionId: string,
  ): SelfCorrectionPendingInstruction | null {
    return this.runtime.consumePendingInstruction(sessionId);
  }

  clearSession(sessionId: string): void {
    this.runtime.clearSession(sessionId);
  }

  spawnSelfCorrectionAudit(
    sessionId: string,
    messages: BaseMessage[],
    parentSignal: AbortSignal | undefined,
    passCount: number,
  ): void {
    const controller = new AbortController();
    this.runtime.addController(sessionId, controller);

    const forwardAbort = () => controller.abort();
    if (parentSignal) {
      if (parentSignal.aborted) {
        controller.abort();
      } else {
        parentSignal.addEventListener("abort", forwardAbort, { once: true });
      }
    }

    void (async () => {
      const auditDecision = await this.ports.decisions.getThinkingModelDecision(
        sessionId,
        [...messages, createSelfCorrectionAuditDecisionUserPrompt()],
        SELF_CORRECTION_AUDIT_DECISION_SCHEMA,
        controller.signal,
        "self_correction_audit",
        "self_correction_audit",
      );
      if (auditDecision.is_on_reasonable_path) return;
      console.log(
        `[AgentService_v2][self_correction_guard] Triggered correction. reason=${normalizeLogReason(auditDecision.reason)}`,
      );

      const correctionInstruction =
        await this.ports.decisions.getThinkingModelDecision(
          sessionId,
          [
            ...messages,
            createSelfCorrectionAuditDecisionUserPrompt(),
            new AIMessage({ content: JSON.stringify(auditDecision) }),
            createSelfCorrectionInstructionUserPrompt({
              auditReason: auditDecision.reason,
            }),
          ],
          SELF_CORRECTION_INSTRUCTION_SCHEMA,
          controller.signal,
          "self_correction_instruction",
          "self_correction_instruction",
        );

      const instructionText = String(
        correctionInstruction.correction_instruction || "",
      ).trim();
      if (!instructionText) return;

      this.runtime.setPendingInstruction(sessionId, {
        passCount,
        instruction: instructionText,
      });
      console.log(
        `[AgentService_v2][self_correction_guard] Correction instruction queued. pass=${passCount}`,
      );
    })()
      .catch((err) => {
        if (isAbortError(err) || controller.signal.aborted) {
          console.log(
            "[AgentService_v2][self_correction_guard] Abort trigger received.",
          );
          return;
        }
        console.log(
          "[AgentService_v2][self_correction_guard] Audit unavailable. skip this round.",
        );
      })
      .finally(() => {
        this.runtime.removeController(sessionId, controller);
        if (parentSignal) {
          parentSignal.removeEventListener("abort", forwardAbort);
        }
      });
  }
}
