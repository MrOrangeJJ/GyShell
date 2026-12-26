import type * as ssh2 from "ssh2";
import { normalizeRemotePath } from "./remotePath";
import {
  isSftpNotFoundError,
  sftpClose,
  sftpOpen,
  sftpWrite,
} from "./sftpOperations";
import type { SshSftpAccess } from "./SshSftpChannel";

const CHUNK_SESSION_IDLE_MS = 8000;

interface SftpChunkWriteSession {
  sftp: ssh2.SFTPWrapper;
  handle: Buffer;
  expectedOffset: number;
  cleanupTimer?: ReturnType<typeof setTimeout>;
}

const buildSessionKey = (ptyId: string, normalizedPath: string): string =>
  `write:${ptyId}:${normalizedPath}`;

/**
 * Remote files that are being written chunk by chunk. A file stays open between
 * consecutive chunks and is closed by the last chunk, by a pause, by any other
 * operation on its path, or with its terminal.
 */
export class SftpChunkWrites {
  private readonly sessions = new Map<string, SftpChunkWriteSession>();

  constructor(private readonly sftp: SshSftpAccess) {}

  async write(
    ptyId: string,
    filePath: string,
    offset: number,
    content: Buffer,
    options?: { truncate?: boolean; close?: boolean },
  ): Promise<{ writtenBytes: number; nextOffset: number }> {
    const sftp = await this.sftp.shared(ptyId);
    const normalizedPath = normalizeRemotePath(filePath);
    const safeOffset =
      Number.isFinite(offset) && offset > 0 ? Math.floor(offset) : 0;
    const payload = Buffer.isBuffer(content) ? content : Buffer.from(content);
    const sessionKey = buildSessionKey(ptyId, normalizedPath);
    const shouldTruncateAtStart =
      options?.truncate === true && safeOffset === 0;

    const existingSession = this.sessions.get(sessionKey);
    if (
      existingSession &&
      (existingSession.sftp !== sftp ||
        shouldTruncateAtStart ||
        existingSession.expectedOffset !== safeOffset)
    ) {
      await this.dispose(sessionKey);
    }

    let session = this.sessions.get(sessionKey);
    if (!session) {
      let handle: Buffer;
      try {
        const openFlags: ssh2.OpenMode = shouldTruncateAtStart ? "w" : "r+";
        handle = await sftpOpen(sftp, normalizedPath, openFlags);
      } catch (error) {
        if (!isSftpNotFoundError(error) || safeOffset !== 0) {
          throw error;
        }
        handle = await sftpOpen(sftp, normalizedPath, "w");
      }

      session = {
        sftp,
        handle,
        expectedOffset: safeOffset,
      };
      this.sessions.set(sessionKey, session);
    }
    this.refreshIdleTimer(sessionKey, session);

    try {
      if (payload.length > 0) {
        await sftpWrite(
          session.sftp,
          session.handle,
          payload,
          0,
          payload.length,
          safeOffset,
        );
      }
      session.expectedOffset = safeOffset + payload.length;
      if (options?.close === true) {
        await this.dispose(sessionKey);
      }
    } catch (error) {
      await this.dispose(sessionKey);
      throw error;
    }

    return {
      writtenBytes: payload.length,
      nextOffset: safeOffset + payload.length,
    };
  }

  /** Closes what a terminal still has open. Starts immediately, never throws. */
  closeForTerminal(ptyId: string): void {
    const writeKeys = Array.from(this.sessions.keys()).filter((key) =>
      key.startsWith(`write:${ptyId}:`),
    );
    writeKeys.forEach((key) => {
      void this.dispose(key);
    });
  }

  async closeForPath(ptyId: string, normalizedPath: string): Promise<void> {
    await this.dispose(buildSessionKey(ptyId, normalizedPath));
  }

  private refreshIdleTimer(key: string, session: SftpChunkWriteSession): void {
    if (session.cleanupTimer) {
      clearTimeout(session.cleanupTimer);
    }
    session.cleanupTimer = setTimeout(() => {
      void this.dispose(key);
    }, CHUNK_SESSION_IDLE_MS);
  }

  private async dispose(key: string): Promise<void> {
    const session = this.sessions.get(key);
    if (!session) return;
    this.sessions.delete(key);
    if (session.cleanupTimer) {
      clearTimeout(session.cleanupTimer);
    }
    await sftpClose(session.sftp, session.handle).catch(() => {});
  }
}
