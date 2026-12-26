import {
  DEFAULT_COMPLETED_RUNTIME_RETENTION_MS,
  deleteCompletedRuntime,
  scheduleCompletedRuntimeEviction,
} from "../terminal/completedRuntimeRetention";
import type { SshSession } from "./SshSession";

/** Which session a terminal id stands for right now. */
export class SshSessionRegistry {
  private readonly live = new Map<string, SshSession>();
  /**
   * Keep a completed session addressable until late subscribers receive the
   * output and exit event that occurred during asynchronous initialization.
   */
  private readonly completed = new Map<string, SshSession>();
  private completedRuntimeRetentionMs = DEFAULT_COMPLETED_RUNTIME_RETENTION_MS;

  get(ptyId: string): SshSession | undefined {
    return this.live.get(ptyId);
  }

  liveIds(): string[] {
    return [...this.live.keys()];
  }

  /** For subscribers, who may arrive after a short session has already ended. */
  getIncludingCompleted(ptyId: string): SshSession | undefined {
    return this.live.get(ptyId) || this.completed.get(ptyId);
  }

  /** False once the session ended or a reconnect took over its terminal id. */
  isCurrent(session: SshSession): boolean {
    return this.live.get(session.id) === session;
  }

  activate(session: SshSession): void {
    deleteCompletedRuntime(this.completed, session.id);
    this.live.set(session.id, session);
  }

  /** After an exit: never touches a session that replaced this one. */
  retire(session: SshSession): void {
    if (this.isCurrent(session)) {
      this.live.delete(session.id);
    } else if (this.live.has(session.id)) {
      return;
    }
    if (!session.discardOnExit) this.retainCompleted(session);
  }

  /** After a kill: nothing about the terminal stays addressable. */
  discard(ptyId: string): void {
    this.live.delete(ptyId);
    deleteCompletedRuntime(this.completed, ptyId);
  }

  private retainCompleted(session: SshSession): void {
    deleteCompletedRuntime(this.completed, session.id);
    this.completed.set(session.id, session);
    scheduleCompletedRuntimeEviction(
      this.completed,
      session.id,
      session,
      this.completedRuntimeRetentionMs,
    );
  }
}
