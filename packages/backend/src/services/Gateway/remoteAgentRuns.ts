import type {
  AgentRunActivity,
  AgentRunReport,
  PendingApprovalDescription,
} from "@gyshell/shared";
import type { ChatMessage } from "../../types/ui-chat";
import { createTerminalAbortError } from "../terminal/runtime/terminalAbort";
import type { UIHistoryService } from "../UIHistoryService";
import { messagesOfLastRun } from "./runMessages";
import type { IGatewayRuntime, StartTaskInput } from "./types";
import { WebSocketRpcError } from "./webSocket/rpcErrors";

/**
 * Runs of GyShell's agent for a client that acts on its own (the `gyll` CLI): it hands over a task, waits for a while,
 * and reads the final reply instead of the transcript. A wait ends with the client's connection; the run goes on.
 */

type AgentRunGateway = Pick<
  IGatewayRuntime,
  | "createSession"
  | "dispatchTask"
  | "subscribe"
  | "isSessionBusy"
  | "getSessionMetadata"
  | "listPendingApprovals"
  | "getLastRunOutcome"
>;
type SessionMessages = Pick<UIHistoryService, "getMessages">;

/** Events wake a wait; this only covers a state change that sends none. */
const SETTLED_CHECK_MS = 1_000;

const isText = (message: ChatMessage): boolean =>
  message.type === "text" && message.content.trim().length > 0;

const count = <T>(items: readonly T[], test: (item: T) => boolean): number =>
  items.filter(test).length;

/** Counted from the transcript, because an agent's reply can claim what it did not do. */
export function summarizeActivity(
  run: readonly ChatMessage[],
): AgentRunActivity {
  const commands = run.filter((message) => message.type === "command");
  // A command that was started has a record from its end on; one that was refused only has the reason as output.
  const isRefused = ({ metadata, streaming }: ChatMessage): boolean =>
    !streaming &&
    metadata?.exitCode !== undefined &&
    metadata.commandOutput === undefined;
  const started = commands.filter((message) => !isRefused(message));
  const exitCode = (message: ChatMessage): number =>
    message.metadata?.exitCode ?? -1;
  return {
    commands: started.length,
    failedCommands: count(started, (message) => exitCode(message) > 0),
    openCommands: count(started, (message) => exitCode(message) < 0),
    refusedCommands: commands.length - started.length,
    changedFiles: new Set(
      run
        .filter(
          ({ type, metadata }) =>
            type === "file_edit" && metadata?.action !== "error",
        )
        .map(({ metadata, content }) => metadata?.filePath ?? content),
    ).size,
  };
}

export function reportAgentRun(
  gateway: AgentRunGateway,
  history: SessionMessages,
  sessionId: string,
): AgentRunReport {
  const metadata = gateway.getSessionMetadata(sessionId);
  if (!metadata) {
    throw new WebSocketRpcError(
      "NOT_FOUND",
      `No session has the id ${sessionId}.`,
    );
  }
  const run = messagesOfLastRun(history.getMessages(sessionId));
  const reply = run
    .filter((message) => message.role === "assistant" && isText(message))
    .at(-1);
  const approvals = gateway
    .listPendingApprovals()
    .filter((approval) => approval.sessionId === sessionId);
  const outcome = gateway.getLastRunOutcome(sessionId);
  const state = gateway.isSessionBusy(sessionId)
    ? approvals.length > 0
      ? "approval"
      : "running"
    : (outcome?.state ?? "unknown");
  const error =
    state === "failed" && outcome?.state === "failed"
      ? outcome.error
      : undefined;
  return {
    sessionId,
    title: metadata.title,
    state,
    ...(reply ? { reply: reply.content } : {}),
    ...(error !== undefined ? { error } : {}),
    approvals,
    activity: summarizeActivity(run),
  };
}

/** Resolves when the run ended, needs an approval, or `waitMs` passed; rejects when the client left. */
export function waitForAgentRun(
  gateway: AgentRunGateway,
  history: SessionMessages,
  sessionId: string,
  waitMs: number,
  signal: AbortSignal,
): Promise<AgentRunReport> {
  return new Promise((resolve, reject) => {
    const stopWaiting = (): void => {
      unsubscribe();
      clearInterval(poll);
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    };
    const answer = (): void => {
      stopWaiting();
      try {
        resolve(reportAgentRun(gateway, history, sessionId));
      } catch (error) {
        reject(error);
      }
    };
    const check = (): void => {
      const needsApproval = gateway
        .listPendingApprovals()
        .some((approval) => approval.sessionId === sessionId);
      if (needsApproval || !gateway.isSessionBusy(sessionId)) answer();
    };
    const onAbort = (): void => {
      stopWaiting();
      reject(createTerminalAbortError());
    };
    const unsubscribe = gateway.subscribe("agent:event", (event) => {
      // The event is still being handled: a run is settled, and an approval waited for, only after it.
      if (event.sessionId === sessionId)
        queueMicrotask(() => !signal.aborted && check());
    });
    const poll = setInterval(check, SETTLED_CHECK_MS);
    const timer = setTimeout(answer, waitMs);
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
    else check();
  });
}

/** Hands a task to a session (a new one without `sessionId`), into its run when it is busy. */
export async function runAgentTask(
  gateway: AgentRunGateway,
  history: SessionMessages,
  request: { sessionId?: string; input: StartTaskInput; waitMs: number },
  signal: AbortSignal,
  logFailure: (sessionId: string, error: unknown) => void,
): Promise<AgentRunReport> {
  const { input, waitMs } = request;
  if (
    request.sessionId !== undefined &&
    !gateway.getSessionMetadata(request.sessionId)
  ) {
    throw new WebSocketRpcError(
      "NOT_FOUND",
      `No session has the id ${request.sessionId}.`,
    );
  }
  const sessionId = request.sessionId ?? (await gateway.createSession());
  const startMode = gateway.isSessionBusy(sessionId) ? "inserted" : "normal";
  gateway.dispatchTask(sessionId, input, { startMode }).catch((error) => {
    logFailure(sessionId, error);
  });
  return await waitForAgentRun(gateway, history, sessionId, waitMs, signal);
}

export function answerApproval(
  gateway: Pick<IGatewayRuntime, "listPendingApprovals" | "submitFeedback">,
  approvalId: string,
  decision: "allow" | "deny",
): PendingApprovalDescription {
  const approval = gateway
    .listPendingApprovals()
    .find((candidate) => candidate.approvalId === approvalId);
  if (!approval) {
    throw new WebSocketRpcError(
      "NOT_FOUND",
      `Nothing waits for the approval ${approvalId}: it was answered, it expired, or its run was stopped.`,
    );
  }
  gateway.submitFeedback(approvalId, { decision });
  return approval;
}
