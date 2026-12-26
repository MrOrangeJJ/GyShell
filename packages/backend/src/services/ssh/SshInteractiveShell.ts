import type * as ssh2 from "ssh2";
import { StringDecoder } from "node:string_decoder";

interface TerminalWindowSize {
  cols: number;
  rows: number;
}

function normalizeWindowSize(
  cols: number | undefined,
  rows: number | undefined,
): TerminalWindowSize | null {
  if (
    typeof cols !== "number" ||
    typeof rows !== "number" ||
    !Number.isFinite(cols) ||
    !Number.isFinite(rows) ||
    cols <= 0 ||
    rows <= 0
  ) {
    return null;
  }
  return {
    cols: Math.max(1, Math.floor(cols)),
    rows: Math.max(1, Math.floor(rows)),
  };
}

/**
 * The interactive channel of one session: its PTY stream, the window size it
 * should have, and the bytes typed into it. The size may be requested before
 * the stream exists.
 */
export class SshInteractiveShell {
  private stream: ssh2.ClientChannel | undefined;
  private readonly decoder = new StringDecoder("utf8");
  private dataHandler: ((data: Buffer) => void) | undefined;
  private lastWrite: Promise<void> | undefined;

  constructor(
    private requestedCols?: number,
    private requestedRows?: number,
  ) {}

  /** Settles when the latest interactive write was accepted by the channel. */
  get interactiveWriteBarrier(): Promise<void> | undefined {
    return this.lastWrite;
  }

  isAttachedTo(stream: ssh2.ClientChannel): boolean {
    return this.stream === stream;
  }

  attach(stream: ssh2.ClientChannel): void {
    this.stream = stream;
    this.applyRequestedWindowSize();
  }

  /** Delivers decoded output for as long as `accepts` allows it. */
  readText(onText: (chunk: string) => void, accepts: () => boolean): void {
    this.dataHandler = (data: Buffer): void => {
      if (!accepts()) return;
      onText(this.decoder.write(data));
    };
    this.stream?.on("data", this.dataHandler);
  }

  /** Text held back because its last character was incomplete. */
  takeIncompleteText(): string {
    return this.decoder.end();
  }

  write(data: string): void {
    const stream = this.stream;
    if (!stream) return;
    let resolveWrite: () => void = () => {};
    let rejectWrite: (error: Error) => void = () => {};
    const writeBarrier = new Promise<void>((resolve, reject) => {
      resolveWrite = resolve;
      rejectWrite = reject;
    });
    try {
      stream.write(data, (error?: Error | null) => {
        if (error) {
          rejectWrite(error);
        } else {
          resolveWrite();
        }
      });
    } catch (error) {
      rejectWrite(error instanceof Error ? error : new Error(String(error)));
      throw error;
    }
    this.lastWrite = writeBarrier;
    // A normal keystroke may never request a sidecar commit. Attach a sink
    // now while preserving rejection for any later revision barrier await.
    void writeBarrier.catch(() => {});
  }

  resize(cols: number, rows: number): void {
    const size = normalizeWindowSize(cols, rows);
    if (!size) return;
    this.requestedCols = size.cols;
    this.requestedRows = size.rows;
    if (!this.stream) return;
    try {
      this.stream.setWindow(size.rows, size.cols, 0, 0);
    } catch {
      // Keep the requested size cached for any later retry path.
    }
  }

  resolveRequestedWindowSize(fallback: TerminalWindowSize): TerminalWindowSize {
    return (
      normalizeWindowSize(this.requestedCols, this.requestedRows) ||
      normalizeWindowSize(fallback.cols, fallback.rows) || {
        cols: 80,
        rows: 24,
      }
    );
  }

  private applyRequestedWindowSize(): void {
    if (!this.stream) return;
    const size = this.resolveRequestedWindowSize({
      cols: 80,
      rows: 24,
    });
    try {
      this.stream.setWindow(size.rows, size.cols, 0, 0);
    } catch {
      // SSH window-size updates are best-effort; the latest size remains cached
      // and will be re-applied when a later resize arrives.
    }
  }

  pause(): void {
    this.stream?.pause();
  }

  resume(): void {
    this.stream?.resume();
  }

  /** Drops all further output without closing the channel yet. */
  stopReading(): void {
    if (this.stream && this.dataHandler) {
      this.stream.removeListener("data", this.dataHandler);
    }
    try {
      this.stream?.pause();
    } catch {}
  }

  /**
   * Ends the remote shell. The end of input alone does not: OpenSSH keeps an
   * interactive shell running until its channel is closed.
   */
  end(): void {
    try {
      this.stream?.end();
      this.stream?.close();
    } catch {}
  }

  destroy(): void {
    try {
      this.stream?.destroy();
    } catch {}
  }
}
