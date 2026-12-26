import type { SshSession } from "./SshSession";
import type { SshSessionRegistry } from "./SshSessionRegistry";

/** How long a connection may stay open to delete the files staged on the host. */
const REMOTE_CLEANUP_GRACE_MS = 3_000;

/**
 * Every way a session can end: killed, exited, broken transport, or found dead
 * by a setup step that was still running. The first three release the same list;
 * the setup step closes what it just opened itself (`stopIfInactive`).
 */
export class SshSessionShutdown {
  /** Ended sessions whose connection is still deleting their files on the host. */
  private readonly cleaningUp = new Map<SshSession, Promise<void>>();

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
   * the forwards, shell and SFTP channel it may have opened are closed again,
   * the channel only once the session's files on the host are deleted.
   */
  stopIfInactive(session: SshSession): boolean {
    if (this.isActive(session)) return false;
    session.portForwards.releaseLate();
    if (session.fatalCloseStarted || session.events.hasExited) {
      session.shell.destroy();
      if (!this.cleaningUp.has(session)) session.sftp.release();
    }
    return true;
  }

  /** Settles once no ended session has work left on its host. */
  async whenClosed(): Promise<void> {
    await Promise.all(this.cleaningUp.values());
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
   * Shell, SFTP channel and client. The files staged on the host need the
   * connection to be deleted, so it stays open for that, within a limit. When
   * the connection itself is gone they stay; a later PowerShell bootstrap on the
   * host removes stale ones.
   */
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

    // First, so that the remote shell stops writing the files being deleted.
    session.shell.end();

    const closeConnection = (): void => {
      session.sftp.release();
      try {
        session.client.end();
      } catch {}
    };
    const { unixBootstrap, sidecar } = session;
    if (
      session.connectionLost ||
      !(unixBootstrap.needsCleanup || sidecar.needsCleanup)
    ) {
      closeConnection();
      return;
    }

    let reportClosed!: () => void;
    this.cleaningUp.set(
      session,
      new Promise<void>((resolve) => (reportClosed = resolve)),
    );
    const finish = (): void => {
      if (!this.cleaningUp.delete(session)) return;
      clearTimeout(timer);
      closeConnection();
      reportClosed();
    };
    const timer = setTimeout(finish, REMOTE_CLEANUP_GRACE_MS);
    void Promise.allSettled([unixBootstrap.release(), sidecar.release()]).then(
      finish,
    );
  }
}
