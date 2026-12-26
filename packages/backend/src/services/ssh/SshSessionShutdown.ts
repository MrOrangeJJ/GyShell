import type { SshSession } from "./SshSession";
import type { SshSessionRegistry } from "./SshSessionRegistry";

const SSH_TRANSPORT_CLEANUP_GRACE_MS = 1_000;

/**
 * Every way a session can end: killed, exited, broken transport, or found dead
 * by a setup step that was still running. The first three release the same list;
 * the setup step closes what it just opened itself (`stopIfInactive`).
 */
export class SshSessionShutdown {
  constructor(
    private readonly sessions: SshSessionRegistry,
    private readonly closeChunkWrites: (ptyId: string) => void,
  ) {}

  /** Ends the terminal's session without keeping it for late subscribers. */
  kill(ptyId: string): void {
    const session = this.sessions.get(ptyId);
    if (session) {
      session.discardOnExit = true;
      session.cancelInitialization();
      // Before the SFTP channel ends, so at least the first request gets out.
      this.releaseSidecarFiles(session);
      this.releaseResources(session);
    }
    this.sessions.discard(ptyId);
  }

  /** The one exit of a session. Every later report of an end is ignored. */
  exitOnce(session: SshSession, code: number): void {
    if (session.events.hasExited) {
      return;
    }
    session.events.recordExit(code);
    session.cancelInitialization();
    this.releaseResources(session);
    this.sessions.retire(session);
    // The SFTP channel has ended by now, so this mostly forgets the files; the
    // next bootstrap on the host sweeps stale ones.
    this.releaseSidecarFiles(session);
    session.events.notifyExit();
  }

  /** The connection itself broke: nothing more can be read or cleaned up. */
  failTransport(session: SshSession, error: unknown): void {
    if (session.fatalCloseStarted || session.events.hasExited) return;
    session.fatalCloseStarted = true;
    const message = error instanceof Error ? error.message : String(error);
    session.cancelInitialization();
    session.shell.stopReading();
    session.events.emitStatus(
      "error",
      `SSH connection closed after a fatal transport error: ${message}`,
    );
    this.exitOnce(session, -1);
  }

  /**
   * Checked by setup after every step. True means the session is over and
   * the forwards, shell and SFTP channel it may have opened are closed again. A
   * bootstrap script still being written then stays on the host.
   */
  stopIfInactive(session: SshSession): boolean {
    if (this.isActive(session)) return false;
    session.portForwards.releaseLate();
    if (session.fatalCloseStarted || session.events.hasExited) {
      session.shell.destroy();
      session.sftp.release();
    }
    return true;
  }

  private isActive(session: SshSession): boolean {
    return (
      this.sessions.isCurrent(session) &&
      !session.fatalCloseStarted &&
      !session.events.hasExited &&
      !session.initializationAbortController.signal.aborted
    );
  }

  /**
   * The list of what a session holds open, shared by every way it can end.
   * Anything added to SshSession with a release() belongs here. Safe to repeat
   * for the session: a killed one still reports its exit later. Chunk writes are
   * the exception: they are kept by terminal id, so a late exit also closes
   * those of a replacement, whose next chunk opens the file again.
   */
  private releaseResources(session: SshSession): void {
    session.systemInfo.release();
    this.closeChunkWrites(session.id);
    session.portForwards.release();
    this.closeTransport(session);
  }

  /**
   * Separate from the list only because kill and exit run it at different points.
   * Best effort: nothing waits for it, and requests still queued when the SFTP
   * channel ends are dropped. What stays on the host is removed by a later
   * bootstrap there, once it is stale.
   */
  private releaseSidecarFiles(session: SshSession): void {
    void session.sidecar.release().catch(() => {});
  }

  /** Shell, SFTP channel and client; first the file that needs them to go away. */
  private closeTransport(session: SshSession): void {
    if (session.transportShutdownStarted) return;
    session.transportShutdownStarted = true;

    if (session.fatalCloseStarted) {
      session.shell.stopReading();
      session.shell.destroy();
      session.sftp.release();
      try {
        session.client.destroy();
      } catch {}
      return;
    }

    session.shell.end();

    const closeConnection = (): void => {
      session.sftp.release();
      try {
        session.client.end();
      } catch {}
    };
    if (!session.unixBootstrap.needsCleanup) {
      closeConnection();
      return;
    }

    let finished = false;
    const finish = (): void => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      closeConnection();
    };
    const timer = setTimeout(finish, SSH_TRANSPORT_CLEANUP_GRACE_MS);
    void session.unixBootstrap.release().then(finish, finish);
  }
}
