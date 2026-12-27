import { readOpaqueNonBlankWellFormedString } from "@gyshell/shared";
import type { BaseMessage } from "@langchain/core/messages";
import type { ChatSession } from "../../../types";
import type { ChatSessionNativeRecords } from "../../history/historyTypes";
import type { NativeSidecarRecord } from "../../model/nativeSidecar";

/** The transcript revision a run claimed, and the session it claimed it for. */
export interface RunRevisionClaim {
  sessionId: string;
  revision: number;
}

/** Runtime history of the latest compaction a run committed inside a graph node. */
export interface CommittedCompactionSnapshot {
  sessionId: string;
  summaryMessageBackendId: string;
  messages: BaseMessage[];
}

export interface AgentRunIdentity {
  /** One graph invocation. A logical agent run can span several (inserted restarts). */
  physicalRunId: string;
  sessionId: string;
  /** The logical agent run queued insertions and background work belong to. */
  agentRunId?: string;
}

/**
 * Everything the agent remembers for one physical run, and nothing else does: AgentRunRegistry opens a scope when the
 * run starts and drops it whole when the run ends or fails to start. New per-run state belongs here, so that it cannot
 * outlive its run or reach another one.
 */
export class AgentRunScope {
  readonly physicalRunId: string;
  readonly sessionId: string;
  readonly agentRunId: string | undefined;
  /** the session's agent run is this one's (AgentRunRegistry.bindAgentRun) */
  agentRunBound = false;

  /**
   * Write fencing: the transcript revision the run claimed before loading its history. Run saves of a claimed run are
   * applied only while that revision is current.
   */
  revisionClaim: RunRevisionClaim | null = null;
  /**
   * Settles once the graph holds the message the run was started with, or the run is over; null from then on. A run
   * stopped before that leaves the message in no transcript.
   */
  pendingInput: Promise<void> | null;
  private settlePendingInput: () => void = () => {};
  /** Messages that persist output the run was interrupted in; the abort save appends them. */
  abortedMessages: BaseMessage[] | null = null;
  committedCompaction: CommittedCompactionSnapshot | null = null;
  /**
   * Native records (sidecars) of committed assistant messages, per message id, until the run save that writes the
   * message writes them too.
   */
  private readonly nativeRecordsByMessage = new Map<
    string,
    { sidecars: NativeSidecarRecord[] }
  >();

  constructor(identity: AgentRunIdentity) {
    this.physicalRunId = identity.physicalRunId;
    this.sessionId = identity.sessionId;
    this.agentRunId = identity.agentRunId;
    this.pendingInput = new Promise((resolve) => {
      this.settlePendingInput = resolve;
    });
  }

  markInputRecorded(): void {
    this.pendingInput = null;
    this.settlePendingInput();
  }

  get pendingNativeRecords(): ReadonlyMap<
    string,
    { readonly sidecars: readonly NativeSidecarRecord[] }
  > {
    return this.nativeRecordsByMessage;
  }

  addPendingNativeRecords(
    messageId: string,
    sidecars: NativeSidecarRecord[],
  ): void {
    this.nativeRecordsByMessage.set(messageId, { sidecars });
  }

  dropPendingNativeRecords(): void {
    this.nativeRecordsByMessage.clear();
  }

  /**
   * The run's pending native records whose message is in the transcript being saved; commit() forgets them once the
   * save that writes them succeeded (a failed save keeps them for the next one).
   */
  takeSavedNativeRecords(
    sessionId: string,
    saved: ChatSession,
  ): { records: ChatSessionNativeRecords; commit: () => void } | null {
    if (this.nativeRecordsByMessage.size === 0) return null;
    const sidecars: NativeSidecarRecord[] = [];
    const written: string[] = [];
    for (const [messageId, pending] of this.nativeRecordsByMessage) {
      if (!saved.messages.has(messageId)) continue;
      const own = pending.sidecars.filter(
        (record) => record.sessionId === sessionId,
      );
      if (own.length !== pending.sidecars.length) continue;
      sidecars.push(...own);
      written.push(messageId);
    }
    if (written.length === 0) return null;
    return {
      records: { sidecars },
      commit: () =>
        written.forEach((messageId) =>
          this.nativeRecordsByMessage.delete(messageId),
        ),
    };
  }
}

/**
 * The open physical runs. Collaborators look a run up by its id at the time of use, so work that outlives its run (a
 * provider that settles late) finds nothing to write to.
 */
export class AgentRunRegistry {
  private readonly scopes = new Map<string, AgentRunScope>();
  /** the agent run whose queued insertions and background work each session takes */
  private readonly agentRunIdBySession = new Map<string, string>();

  open(identity: AgentRunIdentity): AgentRunScope {
    const scope = new AgentRunScope(identity);
    this.scopes.set(scope.physicalRunId, scope);
    return scope;
  }

  /**
   * Registers the scope's agent run as its session's. Done only once the graph starts: a run that fails earlier leaves
   * the registration of another run of the session alone.
   */
  bindAgentRun(scope: AgentRunScope): void {
    if (!scope.agentRunId) return;
    this.agentRunIdBySession.set(scope.sessionId, scope.agentRunId);
    scope.agentRunBound = true;
  }

  /** Drops every state of the run. */
  close(scope: AgentRunScope): void {
    this.scopes.delete(scope.physicalRunId);
    scope.markInputRecorded();
    if (
      scope.agentRunBound &&
      this.agentRunIdBySession.get(scope.sessionId) === scope.agentRunId
    ) {
      this.agentRunIdBySession.delete(scope.sessionId);
    }
  }

  /** The open run with this id; anything that is not the exact id of an open run finds none. */
  find(physicalRunId: unknown): AgentRunScope | undefined {
    const exactId = readOpaqueNonBlankWellFormedString(physicalRunId);
    return exactId === undefined ? undefined : this.scopes.get(exactId);
  }

  /** AgentRunScope.pendingInput of the session's open run; null without one. */
  pendingInputOf(sessionId: string): Promise<void> | null {
    for (const scope of this.scopes.values()) {
      if (scope.sessionId === sessionId && scope.pendingInput) {
        return scope.pendingInput;
      }
    }
    return null;
  }

  /**
   * Keeps output a run was interrupted in for its abort save. False: the run is over (or there is none), and nothing
   * is kept.
   */
  captureAbortedMessages(
    physicalRunId: unknown,
    messages: BaseMessage | BaseMessage[],
  ): boolean {
    const scope = this.find(physicalRunId);
    if (!scope) return false;
    scope.abortedMessages = Array.isArray(messages) ? messages : [messages];
    return true;
  }

  /** A later reply supersedes the interrupted one: a stop must not append it any more. */
  dropAbortedMessages(physicalRunId: unknown): void {
    const scope = this.find(physicalRunId);
    if (scope) scope.abortedMessages = null;
  }

  agentRunIdOf(sessionId: string): string | undefined {
    return this.agentRunIdBySession.get(sessionId);
  }
}
