import { join } from "node:path";
import { app, shell } from "electron";
import type { FileSystemService } from "../../../../backend/src/services/FileSystemService";
import type { FileTransferService } from "../../../../backend/src/services/FileTransferService";
import { DesktopFileOpenService } from "../../services/DesktopFileOpenService";
import type { FilesystemIpcRequests } from "../ipcContract/filesystemIpc";
import type { IpcRequestHandlers } from "../ipcRegistration";
import { DirectTransfers } from "./directTransfers";
import type { ElectronGatewayIpcServices } from "./services";

export function createFilesystemIpcHandlers({
  terminalService,
  fileSystemService,
  fileTransferService,
}: Pick<
  ElectronGatewayIpcServices,
  "terminalService" | "fileSystemService" | "fileTransferService"
>): IpcRequestHandlers<FilesystemIpcRequests> {
  const requireFileSystemService = (): FileSystemService => {
    if (!fileSystemService) {
      throw new Error("Filesystem APIs are not configured.");
    }
    return fileSystemService;
  };
  const requireFileTransferService = (): FileTransferService => {
    if (!fileTransferService) {
      throw new Error("File transfer APIs are not configured.");
    }
    return fileTransferService;
  };
  const directTransfers = new DirectTransfers(requireFileSystemService);
  let desktopFileOpenService: DesktopFileOpenService | null = null;
  const requireDesktopFileOpenService = (): DesktopFileOpenService => {
    if (!desktopFileOpenService) {
      desktopFileOpenService = new DesktopFileOpenService({
        terminalService,
        fileSystemService: requireFileSystemService(),
        shell,
        remoteCopyRoot: join(app.getPath("userData"), "remote-open"),
      });
    }
    return desktopFileOpenService;
  };

  return {
    "filesystem:list": async (_event, terminalId, dirPath) => {
      return await requireFileSystemService().listDirectory(
        terminalId,
        dirPath,
      );
    },
    "filesystem:readTextFile": async (
      _event,
      terminalId,
      filePath,
      options,
    ) => {
      return await requireFileSystemService().readTextFile(
        terminalId,
        filePath,
        options,
      );
    },
    "filesystem:readFileBase64": async (
      _event,
      terminalId,
      filePath,
      options,
    ) => {
      return await requireFileSystemService().readFileBase64(
        terminalId,
        filePath,
        options,
      );
    },
    "filesystem:stat": async (_event, terminalId, filePath) => {
      return await requireFileSystemService().statPath(terminalId, filePath);
    },
    "filesystem:openWithSystem": async (_event, terminalId, filePath) => {
      return await requireDesktopFileOpenService().openWithSystem(
        terminalId,
        filePath,
      );
    },
    "filesystem:revealInOS": async (_event, terminalId, filePath) => {
      return await requireDesktopFileOpenService().revealInOS(
        terminalId,
        filePath,
      );
    },
    "filesystem:writeTextFile": async (
      _event,
      terminalId,
      filePath,
      content,
    ) => {
      await requireFileSystemService().writeTextFile(
        terminalId,
        filePath,
        content,
      );
      return { ok: true };
    },
    "filesystem:writeFileBase64": async (
      _event,
      terminalId,
      filePath,
      contentBase64,
      options,
    ) => {
      await requireFileSystemService().writeFileBase64(
        terminalId,
        filePath,
        contentBase64,
        options,
      );
      return { ok: true };
    },
    "filesystem:createDirectory": async (_event, terminalId, dirPath) => {
      await requireFileSystemService().createDirectory(terminalId, dirPath);
      return { ok: true };
    },
    "filesystem:createFile": async (_event, terminalId, filePath) => {
      await requireFileSystemService().createFile(terminalId, filePath);
      return { ok: true };
    },
    "filesystem:deletePath": async (
      _event,
      terminalId,
      targetPath,
      options,
    ) => {
      await requireFileSystemService().deletePath(
        terminalId,
        targetPath,
        options,
      );
      return { ok: true };
    },
    "filesystem:renamePath": async (
      _event,
      terminalId,
      sourcePath,
      targetPath,
    ) => {
      await requireFileSystemService().renamePath(
        terminalId,
        sourcePath,
        targetPath,
      );
      return { ok: true };
    },

    "filesystem:transferEntries": (event, ...args) =>
      directTransfers.run(event.sender, ...args),
    "filesystem:cancelTransfer": async (_event, transferId) => ({
      ok: directTransfers.cancel(transferId),
    }),

    "filesystem:startTransfer": async (_event, input) => {
      // This IPC route is owned by the renderer's explicit file-transfer UI.
      // Remote gateways and agent tools call FileTransferService without this
      // internal capability and therefore remain on the local relay route.
      return requireFileTransferService().startTransfer(input, {
        allowPeerDirect: true,
      });
    },
    "filesystem:getTransfer": async (_event, transferId) => {
      return requireFileTransferService().getTransfer(transferId);
    },
    "filesystem:listTransfers": async (_event, options) => {
      return requireFileTransferService().listTransfers(options);
    },
    "filesystem:cancelTransferTask": async (_event, transferId) => {
      return requireFileTransferService().cancelTransfer(transferId);
    },
  };
}
