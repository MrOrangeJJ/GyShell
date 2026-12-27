import * as fs from "fs";
import { dirname } from "node:path";
import type { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type * as ssh2 from "ssh2";
import { normalizeRemotePath } from "./remotePath";
import type { SftpChunkWrites } from "./SftpChunkWrites";
import {
  DEFAULT_SFTP_TRANSFER_PROFILES,
  SftpAdaptiveTransferTuner,
  type SftpTransferDirection,
} from "./SftpAdaptiveTransferTuner";
import { sftpStat } from "./sftpOperations";
import type { SshSftpAccess } from "./SshSftpChannel";

const FAST_TRANSFER_TIMEOUT_MIN_MS = 45_000;
const FAST_TRANSFER_TIMEOUT_MAX_MS = 10 * 60 * 1000;
const FAST_TRANSFER_TIMEOUT_PER_MB_MS = 12_000;

export interface LocalTransferOptions {
  onProgress?: (progress: {
    bytesTransferred: number;
    totalBytes: number;
    eof: boolean;
  }) => void;
  signal?: AbortSignal;
}

/** What differs between a download and an upload. */
interface TransferPlan {
  direction: SftpTransferDirection;
  fastOperation: "fastGet" | "fastPut";
  totalBytes: number;
  startFast(
    sftp: ssh2.SFTPWrapper,
    options: ssh2.TransferOptions,
    callback: (error?: Error | null) => void,
  ): void;
  openStreams(sftp: ssh2.SFTPWrapper): Promise<{
    readStream: Readable;
    writeStream: Writable;
  }>;
  /** Removes what a cancelled fast transfer left behind. */
  discardPartial?(): Promise<void>;
}

const createAbortError = (): Error => {
  const error = new Error("Transfer cancelled by user.");
  error.name = "AbortError";
  return error;
};

function getFastTransferTimeoutMs(totalBytes: number): number {
  const sizeInMb = Math.max(
    1,
    Math.ceil(Math.max(0, Number(totalBytes) || 0) / (1024 * 1024)),
  );
  const timeoutBySize = sizeInMb * FAST_TRANSFER_TIMEOUT_PER_MB_MS;
  return Math.max(
    FAST_TRANSFER_TIMEOUT_MIN_MS,
    Math.min(FAST_TRANSFER_TIMEOUT_MAX_MS, timeoutBySize),
  );
}

/**
 * Bulk copies between a local file and a remote one: ssh2's pipelined transfer
 * with a tuned profile first, plain streams when the server fails it. Each
 * transfer runs on its own SFTP channel, which it always ends.
 */
export class SftpLocalTransfers {
  private readonly transferTuner = new SftpAdaptiveTransferTuner({
    profiles: DEFAULT_SFTP_TRANSFER_PROFILES,
    preferredProfileId: "balanced-32x128k",
    explorationInterval: 8,
  });

  constructor(
    private readonly sftp: SshSftpAccess,
    private readonly chunkWrites: SftpChunkWrites,
  ) {}

  async download(
    ptyId: string,
    sourcePath: string,
    targetLocalPath: string,
    options?: LocalTransferOptions,
  ): Promise<{ totalBytes: number }> {
    const normalizedPath = normalizeRemotePath(sourcePath);
    const statSftp = await this.sftp.shared(ptyId);
    const totalBytes = Math.max(
      0,
      Number((await sftpStat(statSftp, normalizedPath)).size) || 0,
    );
    await fs.promises.mkdir(dirname(targetLocalPath), { recursive: true });

    return await this.transfer(
      ptyId,
      {
        direction: "download",
        fastOperation: "fastGet",
        totalBytes,
        startFast: (sftp, fastOptions, callback) =>
          sftp.fastGet(normalizedPath, targetLocalPath, fastOptions, callback),
        openStreams: async (sftp) => ({
          readStream: sftp.createReadStream(normalizedPath, {
            autoClose: true,
            highWaterMark: 512 * 1024,
          }),
          writeStream: fs.createWriteStream(targetLocalPath, { flags: "w" }),
        }),
        discardPartial: () =>
          fs.promises.unlink(targetLocalPath).catch(() => {}),
      },
      options,
    );
  }

  async upload(
    ptyId: string,
    sourceLocalPath: string,
    targetPath: string,
    options?: LocalTransferOptions,
  ): Promise<{ totalBytes: number }> {
    const normalizedTargetPath = normalizeRemotePath(targetPath);
    const totalBytes = Math.max(
      0,
      Number((await fs.promises.stat(sourceLocalPath)).size) || 0,
    );
    await this.chunkWrites.closeForPath(ptyId, normalizedTargetPath);

    return await this.transfer(
      ptyId,
      {
        direction: "upload",
        fastOperation: "fastPut",
        totalBytes,
        startFast: (sftp, fastOptions, callback) =>
          sftp.fastPut(
            sourceLocalPath,
            normalizedTargetPath,
            fastOptions,
            callback,
          ),
        openStreams: async (sftp) => {
          // This stream sets a mode of its own on the file it opens, 0666 when it is told none.
          const mode = await sftpStat(sftp, normalizedTargetPath).then(
            (stat) => stat.mode & 0o7777,
            () => 0o644,
          );
          return {
            readStream: fs.createReadStream(sourceLocalPath, {
              highWaterMark: 512 * 1024,
            }),
            writeStream: sftp.createWriteStream(normalizedTargetPath, {
              flags: "w",
              mode,
              autoClose: true,
            }),
          };
        },
      },
      options,
    );
  }

  private async transfer(
    ptyId: string,
    plan: TransferPlan,
    options?: LocalTransferOptions,
  ): Promise<{ totalBytes: number }> {
    const { direction, totalBytes } = plan;
    if (options?.signal?.aborted) {
      throw createAbortError();
    }

    const endpointKey = this.sftp.endpointKey(ptyId);
    const profile = this.transferTuner.selectProfile(endpointKey, direction);
    const fastStartedAt = Date.now();
    const fastTimeoutMs = getFastTransferTimeoutMs(totalBytes);
    const transferSftp = await this.sftp.dedicated(ptyId);
    let aborted = false;
    let failed = false;
    let abortListener: (() => void) | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const finish = (error?: unknown): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timeoutTimer);
          if (error) {
            reject(error);
            return;
          }
          resolve();
        };
        const timeoutTimer = setTimeout(() => {
          finish(
            new Error(
              `SFTP ${plan.fastOperation} timed out after ${fastTimeoutMs}ms`,
            ),
          );
        }, fastTimeoutMs);

        if (options?.signal) {
          abortListener = () => {
            aborted = true;
            try {
              transferSftp.end?.();
            } catch {}
            finish(createAbortError());
          };
          options.signal.addEventListener("abort", abortListener, {
            once: true,
          });
        }

        plan.startFast(
          transferSftp,
          {
            concurrency: profile.concurrency,
            chunkSize: profile.chunkSize,
            step: (totalTransferred: number, _chunk: number, total: number) => {
              const transferred = Math.max(0, Number(totalTransferred) || 0);
              options?.onProgress?.({
                bytesTransferred: transferred,
                totalBytes: Math.max(
                  totalBytes,
                  Math.max(0, Number(total) || 0),
                ),
                eof: transferred >= totalBytes,
              });
            },
          },
          finish,
        );
      });
      this.transferTuner.reportSuccess(
        endpointKey,
        direction,
        profile.id,
        totalBytes,
        Date.now() - fastStartedAt,
      );
    } catch {
      failed = true;
    }

    if (abortListener && options?.signal) {
      options.signal.removeEventListener("abort", abortListener);
    }
    try {
      transferSftp.end?.();
    } catch {}
    if (failed) {
      if (aborted || options?.signal?.aborted) {
        if (plan.discardPartial) await plan.discardPartial();
        throw createAbortError();
      }
      this.transferTuner.reportFailure(endpointKey, direction, profile.id);
      await this.copyThroughStreams(ptyId, plan, options);
    }
    options?.onProgress?.({
      bytesTransferred: totalBytes,
      totalBytes,
      eof: true,
    });
    return { totalBytes };
  }

  private async copyThroughStreams(
    ptyId: string,
    plan: TransferPlan,
    options?: LocalTransferOptions,
  ): Promise<void> {
    const { totalBytes } = plan;
    const fallbackSftp = await this.sftp.dedicated(ptyId);
    const { readStream, writeStream } = await plan.openStreams(fallbackSftp);
    let bytesTransferred = 0;
    readStream.on("data", (chunk: Buffer | string) => {
      const byteLength = Buffer.isBuffer(chunk)
        ? chunk.length
        : Buffer.byteLength(chunk);
      bytesTransferred += byteLength;
      options?.onProgress?.({
        bytesTransferred,
        totalBytes,
        eof: bytesTransferred >= totalBytes,
      });
    });

    let abortListener: (() => void) | undefined;
    if (options?.signal) {
      const abortError = createAbortError();
      abortListener = () => {
        readStream.destroy(abortError);
        writeStream.destroy();
        try {
          fallbackSftp.end?.();
        } catch {}
      };
      if (options.signal.aborted) {
        abortListener();
      } else {
        options.signal.addEventListener("abort", abortListener, {
          once: true,
        });
      }
    }

    try {
      await pipeline(readStream, writeStream);
    } finally {
      if (abortListener && options?.signal) {
        options.signal.removeEventListener("abort", abortListener);
      }
      try {
        fallbackSftp.end?.();
      } catch {}
    }
  }
}
