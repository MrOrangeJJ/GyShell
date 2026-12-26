import type * as ssh2 from "ssh2";
import type { SSHConnectionConfig } from "../../types";

/**
 * The SFTP channel a session keeps open for its own files and the file panel.
 * Opened once during startup; later callers share it or get the reason why
 * there is none.
 */
export class SshSftpChannel {
  private channel: ssh2.SFTPWrapper | undefined;
  private opening: Promise<ssh2.SFTPWrapper> | undefined;
  private openError: string | undefined;

  constructor(
    private readonly client: ssh2.Client,
    private readonly sessionId: string,
  ) {}

  get current(): ssh2.SFTPWrapper | undefined {
    return this.channel;
  }

  get unavailableReason(): string | undefined {
    return this.openError;
  }

  markUnavailable(reason: string): void {
    this.openError = reason;
  }

  async open(): Promise<ssh2.SFTPWrapper> {
    if (this.channel) return this.channel;
    if (!this.opening) {
      this.opening = this.requestChannel("Failed to initialize SFTP");
    }
    const sftp = await this.opening;
    this.channel = sftp;
    this.openError = undefined;
    return sftp;
  }

  /** The channel for a file operation. Never opens one: startup owns that. */
  async require(): Promise<ssh2.SFTPWrapper> {
    if (this.channel) return this.channel;
    if (this.openError) {
      throw new Error(
        `SFTP unavailable for session ${this.sessionId}: ${this.openError}`,
      );
    }
    if (!this.opening) {
      throw new Error(
        `SFTP channel has not been initialized for session ${this.sessionId}`,
      );
    }
    try {
      const sftp = await this.opening;
      this.channel = sftp;
      return sftp;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.openError = message;
      throw new Error(
        `SFTP unavailable for session ${this.sessionId}: ${message}`,
      );
    }
  }

  /** A separate channel for one bulk transfer. The caller ends it. */
  async openDedicated(): Promise<ssh2.SFTPWrapper> {
    return await this.requestChannel("Failed to open dedicated SFTP channel.");
  }

  release(): void {
    try {
      this.channel?.end?.();
    } catch {}
  }

  private requestChannel(fallbackMessage: string): Promise<ssh2.SFTPWrapper> {
    return new Promise<ssh2.SFTPWrapper>((resolve, reject) => {
      this.client.sftp((err, sftpClient) => {
        if (err || !sftpClient) {
          reject(err || new Error(fallbackMessage));
          return;
        }
        resolve(sftpClient);
      });
    });
  }
}

/** The part of a session that file operations need. */
interface SftpSession {
  readonly sftp: SshSftpChannel;
  readonly sshConfig?: SSHConnectionConfig;
}

/**
 * SFTP by terminal id. The live session is looked up on every call, so nothing
 * here keeps an ended session in use.
 */
export class SshSftpAccess {
  constructor(
    private readonly findSession: (ptyId: string) => SftpSession | undefined,
  ) {}

  /** The session's own channel. */
  shared(ptyId: string): Promise<ssh2.SFTPWrapper> {
    const session = this.findSession(ptyId);
    return session
      ? session.sftp.require()
      : Promise.reject(new Error(`SSH session ${ptyId} not found`));
  }

  /** A channel of its own for one bulk transfer. The caller ends it. */
  dedicated(ptyId: string): Promise<ssh2.SFTPWrapper> {
    const session = this.findSession(ptyId);
    return session
      ? session.sftp.openDedicated()
      : Promise.reject(new Error(`No SSH session found for ${ptyId}`));
  }

  /** Names the remote endpoint for transfer tuning. */
  endpointKey(ptyId: string): string {
    const cfg = this.findSession(ptyId)?.sshConfig;
    if (!cfg) {
      return `pty:${ptyId}`;
    }
    const username =
      typeof cfg.username === "string" && cfg.username.length > 0
        ? cfg.username
        : "unknown-user";
    const host =
      typeof cfg.host === "string" && cfg.host.length > 0
        ? cfg.host
        : "unknown-host";
    const port = Number.isFinite(cfg.port) ? Number(cfg.port) : 22;
    return `${username}@${host}:${port}`;
  }
}
