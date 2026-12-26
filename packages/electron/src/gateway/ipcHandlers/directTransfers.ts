import { randomUUID } from "node:crypto";
import type { WebContents } from "electron";
import {
  FILESYSTEM_TRANSFER_CANCELLED_CODE,
  isFileSystemTransferCancelledError,
  type FileSystemService,
} from "../../../../backend/src/services/FileSystemService";
import type { FilesystemIpcRequests } from "../ipcContract/filesystemIpc";
import { sendIpcEvent } from "../ipcRegistration";

type TransferArgs = Parameters<
  FilesystemIpcRequests["filesystem:transferEntries"]
>;

/**
 * Legacy direct transfers used by older renderer/web clients: the window waits for the whole transfer, is sent its
 * progress, and can abort it by its id. New filesystem panel flows use filesystem:startTransfer +
 * filesystem:cancelTransferTask.
 */
export class DirectTransfers {
  private activeTransferAbortControllers = new Map<string, AbortController>();

  constructor(
    private readonly requireFileSystemService: () => Pick<
      FileSystemService,
      "transferEntries"
    >,
  ) {}

  async run(
    sender: WebContents,
    ...[
      sourceTerminalId,
      sourcePaths,
      targetTerminalId,
      targetDirPath,
      options,
    ]: TransferArgs
  ) {
    const transferId =
      typeof options?.transferId === "string" &&
      options.transferId.trim().length > 0
        ? options.transferId.trim()
        : `fs-transfer:${randomUUID()}`;
    const mode = options?.mode === "move" ? "move" : "copy";
    const controller = new AbortController();
    const existingController =
      this.activeTransferAbortControllers.get(transferId);
    if (existingController) {
      existingController.abort();
    }
    this.activeTransferAbortControllers.set(transferId, controller);
    let lastEmitAt = 0;
    let lastEmitBytes = -1;

    try {
      return await this.requireFileSystemService().transferEntries(
        sourceTerminalId,
        sourcePaths,
        targetTerminalId,
        targetDirPath,
        {
          mode,
          overwrite: options?.overwrite === true,
          conflictStrategy: options?.conflictStrategy,
          chunkSize: options?.chunkSize,
          transferId,
          signal: controller.signal,
          onProgress: (progress) => {
            const now = Date.now();
            const shouldEmit =
              progress.eof ||
              progress.bytesTransferred === 0 ||
              now - lastEmitAt >= 120 ||
              progress.bytesTransferred - lastEmitBytes >= 64 * 1024;
            if (!shouldEmit) {
              return;
            }
            lastEmitAt = now;
            lastEmitBytes = progress.bytesTransferred;
            sendIpcEvent(sender, "filesystem:transferProgress", {
              transferId,
              mode,
              sourceTerminalId,
              targetTerminalId,
              targetDirPath,
              sourcePaths,
              bytesTransferred: progress.bytesTransferred,
              totalBytes: progress.totalBytes,
              transferredFiles: progress.transferredFiles,
              totalFiles: progress.totalFiles,
              eof: progress.eof,
            });
          },
        },
      );
    } catch (error) {
      if (
        controller.signal.aborted ||
        isFileSystemTransferCancelledError(error)
      ) {
        const cancelledError = new Error(
          "Transfer cancelled by user.",
        ) as Error & { code: string };
        cancelledError.code = FILESYSTEM_TRANSFER_CANCELLED_CODE;
        throw cancelledError;
      }
      throw error;
    } finally {
      // A transfer started again under this id has its own controller by now.
      if (this.activeTransferAbortControllers.get(transferId) === controller) {
        this.activeTransferAbortControllers.delete(transferId);
      }
    }
  }

  /** False when no such transfer is running. */
  cancel(transferId: string): boolean {
    if (typeof transferId !== "string" || transferId.trim().length <= 0) {
      return false;
    }
    const controller = this.activeTransferAbortControllers.get(
      transferId.trim(),
    );
    if (!controller) {
      return false;
    }
    controller.abort();
    return true;
  }
}
