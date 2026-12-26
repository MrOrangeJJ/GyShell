import type { TerminalConnectionStatusFlags } from "@gyshell/shared";
import type {
  TerminalBackendStatusEvent,
  TerminalConnectionStatusLevel,
} from "../../types";

/**
 * What one session tells its subscribers: terminal output, connection status
 * and a single exit. Output and status that arrive before the first subscriber
 * are kept and delivered once.
 */
export class SshSessionEvents {
  private readonly dataCallbacks = new Set<(data: string) => void>();
  private readonly exitCallbacks = new Set<(code: number) => void>();
  /** Connection/setup status lines; runtime metadata, never terminal data. */
  private readonly statusCallbacks = new Set<
    (event: TerminalBackendStatusEvent) => void
  >();
  private pendingData = "";
  private pendingStatus: TerminalBackendStatusEvent[] = [];
  private exitEmitted = false;
  private exitCode: number | undefined;

  get hasExited(): boolean {
    return this.exitEmitted;
  }

  emitData(data: string): void {
    if (!data || this.exitEmitted) return;
    if (this.dataCallbacks.size === 0) {
      this.pendingData += data;
      return;
    }
    this.dataCallbacks.forEach((callback) => {
      try {
        callback(data);
      } catch (error) {
        console.error(
          "[SSH] Terminal data subscriber failed; output exception was isolated from the SSH parser.",
          error,
        );
      }
    });
  }

  emitStatus(
    level: TerminalConnectionStatusLevel,
    text: string,
    flags?: TerminalConnectionStatusFlags,
  ): void {
    if (this.exitEmitted) return;
    const event: TerminalBackendStatusEvent = {
      level,
      text,
      ...flags,
    };
    if (this.statusCallbacks.size === 0) {
      this.pendingStatus.push(event);
      return;
    }
    this.statusCallbacks.forEach((callback) => {
      try {
        callback(event);
      } catch (error) {
        console.error("[SSH] Terminal status subscriber failed.", error);
      }
    });
  }

  /** Ends output and status. Subscribers hear about it through notifyExit(). */
  recordExit(code: number): void {
    this.exitEmitted = true;
    this.exitCode = code;
  }

  notifyExit(): void {
    const code = this.exitCode ?? -1;
    this.exitCallbacks.forEach((callback) => {
      try {
        callback(code);
      } catch {
        // Keep notifying the rest of the subscribers.
      }
    });
  }

  onData(callback: (data: string) => void): void {
    this.dataCallbacks.add(callback);
    if (this.pendingData) {
      const pendingData = this.pendingData;
      this.pendingData = "";
      callback(pendingData);
    }
  }

  onStatus(callback: (event: TerminalBackendStatusEvent) => void): void {
    this.statusCallbacks.add(callback);
    const pending = this.pendingStatus;
    if (pending.length) {
      this.pendingStatus = [];
      for (const event of pending) callback(event);
    }
  }

  onExit(callback: (code: number) => void): void {
    if (this.exitEmitted) {
      callback(this.exitCode ?? -1);
    } else {
      this.exitCallbacks.add(callback);
    }
  }
}
