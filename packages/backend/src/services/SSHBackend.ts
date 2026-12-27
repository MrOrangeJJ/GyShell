import { randomBytes } from "node:crypto";
import {
  isSshConnectionConfig,
  type FileStatInfo,
  type FileSystemEntry,
  type PeerFileTransferOptions,
  type PeerFileTransferResult,
  type SSHConnectionConfig,
  type TerminalBackend,
  type TerminalBackendStatusEvent,
  type TerminalCommandProtocolMetadata,
  type TerminalCommandShellFamily,
  type TerminalCommandTrackingMode,
  type TerminalCommandTrackingToken,
  type TerminalCommandTrackingUpdate,
  type TerminalConfig,
  type TerminalExecOptions,
  type TerminalFileSystemBackend,
} from "../types";
import { normalizeDecodedRemotePath } from "./ssh/remotePath";
import { SftpChunkWrites } from "./ssh/SftpChunkWrites";
import {
  SftpLocalTransfers,
  type LocalTransferOptions,
} from "./ssh/SftpLocalTransfers";
import { sftpRealpath } from "./ssh/sftpOperations";
import { SshConnectionRoutes } from "./ssh/SshConnectionRoutes";
import { SshDirectFileTransfer } from "./ssh/SshDirectFileTransfer";
import { SshHostKeys } from "./ssh/SshHostKeys";
import { SshRemoteFileSystem } from "./ssh/SshRemoteFileSystem";
import { SshSession } from "./ssh/SshSession";
import { SshSessionRegistry } from "./ssh/SshSessionRegistry";
import { SshSessionShutdown } from "./ssh/SshSessionShutdown";
import { SshSessionStartup } from "./ssh/SshSessionStartup";
import { SshSftpAccess } from "./ssh/SshSftpChannel";
import { SshShellInitializer } from "./ssh/SshShellInitializer";
import { SshSystemInfo } from "./ssh/SshSystemInfo";
import {
  buildWindowsPowerShellInputRevisionPath,
  serializeWindowsPowerShellInputRevision,
  WINDOWS_POWERSHELL_INITIAL_PROMPT_SEQUENCE,
} from "./windowsPowerShellTracking";

/**
 * SSH terminals behind the backend interfaces: resolves a terminal id to its
 * session and delegates. What a session is made of lives in ssh/SshSession,
 * how it begins in ssh/SshSessionStartup and how it ends in
 * ssh/SshSessionShutdown.
 */
export class SSHBackend implements TerminalBackend, TerminalFileSystemBackend {
  private readonly sessions = new SshSessionRegistry();
  private readonly hostKeys: SshHostKeys;
  private readonly routes: SshConnectionRoutes;
  private readonly directFileTransfer = new SshDirectFileTransfer();
  private readonly systemInfo = new SshSystemInfo((ptyId) =>
    this.sessions.get(ptyId),
  );

  private readonly sftpAccess = new SshSftpAccess((ptyId) =>
    this.sessions.get(ptyId),
  );
  private readonly chunkWrites = new SftpChunkWrites(this.sftpAccess);
  private readonly fileSystem = new SshRemoteFileSystem(
    this.sftpAccess,
    this.chunkWrites,
  );
  private readonly localTransfers = new SftpLocalTransfers(
    this.sftpAccess,
    this.chunkWrites,
  );

  private readonly shutdown = new SshSessionShutdown(this.sessions, (ptyId) =>
    this.chunkWrites.closeForTerminal(ptyId),
  );
  private readonly shellInitializer = new SshShellInitializer(this.sessions);
  private readonly startup: SshSessionStartup;

  /** Without a file, host keys are remembered only until the process ends. */
  constructor(options: { knownHostsPath?: string } = {}) {
    this.hostKeys = new SshHostKeys(options.knownHostsPath);
    this.routes = new SshConnectionRoutes(this.hostKeys);
    this.startup = new SshSessionStartup(
      this.routes,
      this.hostKeys,
      this.shellInitializer,
      this.shutdown,
    );
  }

  // Session lifecycle

  async spawn(config: TerminalConfig): Promise<string> {
    if (!isSshConnectionConfig(config)) {
      throw new Error("SSHBackend only supports ssh connections");
    }
    const sshConfig: SSHConnectionConfig = config;
    const session = new SshSession({
      id: config.id,
      client: this.routes.createSshClient(),
      sshConfig,
      commandProtocolToken: randomBytes(16).toString("hex"),
      cols: config.cols,
      rows: config.rows,
    });
    this.sessions.activate(session);

    // Start connection process in background so we can return the ID immediately
    // and allow TerminalService to register data listeners.
    void this.startup.connect(session, sshConfig);

    return config.id;
  }

  kill(ptyId: string): void {
    this.shutdown.kill(ptyId);
  }

  /** Ends every session and waits until the hosts are left clean. */
  async close(): Promise<void> {
    for (const ptyId of this.sessions.liveIds()) this.shutdown.kill(ptyId);
    await this.shutdown.whenClosed();
  }

  onData(ptyId: string, callback: (data: string) => void): void {
    this.sessions.getIncludingCompleted(ptyId)?.events.onData(callback);
  }

  onStatus(
    ptyId: string,
    callback: (event: TerminalBackendStatusEvent) => void,
  ): void {
    this.sessions.getIncludingCompleted(ptyId)?.events.onStatus(callback);
  }

  onExit(ptyId: string, callback: (code: number) => void): void {
    this.sessions.getIncludingCompleted(ptyId)?.events.onExit(callback);
  }

  // Interactive shell

  write(ptyId: string, data: string): void {
    this.sessions.get(ptyId)?.shell.write(data);
  }

  resize(ptyId: string, cols: number, rows: number): void {
    this.sessions.get(ptyId)?.shell.resize(cols, rows);
  }

  pauseOutput(ptyId: string): void {
    this.sessions.get(ptyId)?.shell.pause();
  }

  resumeOutput(ptyId: string): void {
    this.sessions.get(ptyId)?.shell.resume();
  }

  async commitPowerShellInputRevision(
    ptyId: string,
    revision: number,
    minimumPromptSequence: number,
  ): Promise<void> {
    const revisionState = serializeWindowsPowerShellInputRevision(
      revision,
      minimumPromptSequence,
    );
    const session = this.findSidecarSession(ptyId);
    const markerPath = session?.sidecar.promptMarkerPath;
    if (!session || !markerPath) {
      throw new Error("PowerShell input revision sidecar is unavailable.");
    }
    const isSameRuntime = (): boolean =>
      this.sessions.get(ptyId) === session &&
      session.sidecar.promptMarkerPath === markerPath;
    const interactiveWriteBarrier = session.shell.interactiveWriteBarrier;
    if (interactiveWriteBarrier) {
      await interactiveWriteBarrier;
    }
    if (!isSameRuntime()) {
      throw new Error(
        "PowerShell input revision runtime changed before commit.",
      );
    }
    await this.writeFile(
      ptyId,
      buildWindowsPowerShellInputRevisionPath(markerPath),
      revisionState,
    );
    if (!isSameRuntime()) {
      throw new Error(
        "PowerShell input revision runtime changed during commit.",
      );
    }
  }

  // Session facts

  getInitializationState(
    ptyId: string,
  ): "initializing" | "ready" | "failed" | undefined {
    return this.sessions.get(ptyId)?.initializationState;
  }

  getRemoteOs(ptyId: string): "unix" | "windows" | undefined {
    return this.sessions.get(ptyId)?.remote.remoteOs;
  }

  getCommandShellFamily(ptyId: string): TerminalCommandShellFamily | undefined {
    return this.sessions.get(ptyId)?.remote.commandShellFamily;
  }

  getCwd(ptyId: string): string | undefined {
    return this.sessions.get(ptyId)?.remote.cwd;
  }

  async getHomeDir(ptyId: string): Promise<string | undefined> {
    const session = this.sessions.get(ptyId);
    if (!session) return undefined;
    const { remote } = session;
    if (remote.homeDir) return remote.homeDir;
    try {
      const sftp = await this.sftpAccess.shared(ptyId);
      const resolvedPath = await sftpRealpath(sftp, ".");
      remote.updateLocation({
        cwd: remote.cwd || resolvedPath,
        homeDir: resolvedPath,
      });
      return resolvedPath;
    } catch {
      return remote.homeDir;
    }
  }

  getSystemInfo(ptyId: string): Promise<any> {
    return this.systemInfo.get(ptyId);
  }

  // Command tracking

  getCommandProtocolAvailability(ptyId: string): boolean | undefined {
    return this.sessions.get(ptyId)?.commandProtocolAvailable;
  }

  getCommandProtocolToken(ptyId: string): string | undefined {
    const session = this.sessions.get(ptyId);
    return session?.remote.remoteOs ? session.commandProtocolToken : undefined;
  }

  applyCommandProtocolMetadata(
    ptyId: string,
    metadata: TerminalCommandProtocolMetadata,
  ): void {
    this.sessions.get(ptyId)?.remote.updateLocation({
      cwd: metadata.cwd && normalizeDecodedRemotePath(metadata.cwd),
      homeDir: metadata.homeDir && normalizeDecodedRemotePath(metadata.homeDir),
    });
  }

  getCommandTrackingMode(
    ptyId: string,
  ): TerminalCommandTrackingMode | undefined {
    return this.findSidecarSession(ptyId)
      ? "windows-powershell-sidecar"
      : undefined;
  }

  getInitialCommandTrackingToken(
    ptyId: string,
  ): TerminalCommandTrackingToken | undefined {
    const session = this.findSidecarSession(ptyId);
    if (!session || session.initializationState !== "ready") {
      return undefined;
    }
    return {
      mode: "windows-powershell-sidecar",
      trackingScopeId: session.commandProtocolToken,
      baselineSequence: WINDOWS_POWERSHELL_INITIAL_PROMPT_SEQUENCE,
    };
  }

  prepareCommandTracking(
    ptyId: string,
  ): Promise<TerminalCommandTrackingToken | undefined> {
    const session = this.findSidecarSession(ptyId);
    return session ? session.tracking.prepare() : Promise.resolve(undefined);
  }

  pollCommandTracking(
    ptyId: string,
    token: TerminalCommandTrackingToken,
  ): Promise<TerminalCommandTrackingUpdate | undefined> {
    const session =
      token.mode === "windows-powershell-sidecar"
        ? this.findSidecarSession(ptyId)
        : undefined;
    return session
      ? session.tracking.poll(token, () => this.sessions.get(ptyId) === session)
      : Promise.resolve(undefined);
  }

  async refreshSessionState(ptyId: string): Promise<void> {
    await this.findSidecarSession(ptyId)?.tracking.refreshPromptMarkerState();
  }

  /** The live session, if its commands are tracked through the sidecar. */
  private findSidecarSession(ptyId: string): SshSession | undefined {
    const session = this.sessions.get(ptyId);
    return session?.sidecar.commandTrackingMode === "windows-powershell-sidecar"
      ? session
      : undefined;
  }

  // Side-band commands and transfers

  /**
   * Public exec wrapper for ResourceMonitorService.
   * Executes a command on an existing SSH session and collects output.
   */
  async execOnSession(
    ptyId: string,
    command: string,
    timeoutMs = 6000,
    options?: TerminalExecOptions,
  ): Promise<{ stdout: string; stderr: string } | null> {
    const session = this.sessions.get(ptyId);
    if (!session) return null;
    try {
      return await session.exec(command, timeoutMs, options);
    } catch {
      return null;
    }
  }

  async tryPeerFileTransfer(
    sourcePtyId: string,
    sourcePath: string,
    targetPtyId: string,
    targetPath: string,
    options: PeerFileTransferOptions,
  ): Promise<PeerFileTransferResult> {
    const source = this.sessions.get(sourcePtyId);
    const target = this.sessions.get(targetPtyId);
    if (!source || !target) {
      return { status: "fallback", reason: "unavailable" };
    }
    if (
      source.remote.remoteOs !== "unix" ||
      target.remote.remoteOs !== "unix"
    ) {
      return { status: "fallback", reason: "unsupported-os" };
    }
    if (
      !source.sshConfig ||
      !target.sshConfig ||
      !source.observedHostKey ||
      !target.observedHostKey
    ) {
      return { status: "fallback", reason: "missing-host-key" };
    }

    return await this.directFileTransfer.tryTransfer({
      sourceClient: source.client,
      sourceConfig: source.sshConfig,
      sourceObservedHostKey: source.observedHostKey,
      sourcePath,
      targetClient: target.client,
      targetConfig: target.sshConfig,
      targetObservedHostKey: target.observedHostKey,
      targetPath,
      openAgentExecutorClient: async (side, socketPath, signal) =>
        await this.routes.openAgentExecutorClient(
          side === "source" ? source : target,
          socketPath,
          signal,
        ),
      options,
    });
  }

  downloadFileToLocalPath(
    ptyId: string,
    sourcePath: string,
    targetLocalPath: string,
    options?: LocalTransferOptions,
  ): Promise<{ totalBytes: number }> {
    return this.localTransfers.download(
      ptyId,
      sourcePath,
      targetLocalPath,
      options,
    );
  }

  uploadFileFromLocalPath(
    ptyId: string,
    sourceLocalPath: string,
    targetPath: string,
    options?: LocalTransferOptions,
  ): Promise<{ totalBytes: number }> {
    return this.localTransfers.upload(
      ptyId,
      sourceLocalPath,
      targetPath,
      options,
    );
  }

  // Remote files

  statFile(ptyId: string, filePath: string): Promise<FileStatInfo> {
    return this.fileSystem.statFile(ptyId, filePath);
  }

  listDirectory(ptyId: string, dirPath: string): Promise<FileSystemEntry[]> {
    return this.fileSystem.listDirectory(ptyId, dirPath);
  }

  createDirectory(
    ptyId: string,
    dirPath: string,
    mode?: number,
  ): Promise<void> {
    return this.fileSystem.createDirectory(ptyId, dirPath, mode);
  }

  createFile(ptyId: string, filePath: string, mode?: number): Promise<void> {
    return this.fileSystem.createFile(ptyId, filePath, mode);
  }

  deletePath(
    ptyId: string,
    targetPath: string,
    options?: { recursive?: boolean },
  ): Promise<void> {
    return this.fileSystem.deletePath(ptyId, targetPath, options);
  }

  renamePath(
    ptyId: string,
    sourcePath: string,
    targetPath: string,
  ): Promise<void> {
    return this.fileSystem.renamePath(ptyId, sourcePath, targetPath);
  }

  restrictMode(ptyId: string, filePath: string, mode: number): Promise<void> {
    return this.fileSystem.restrictMode(ptyId, filePath, mode);
  }

  takeOverFileAttributes(
    ptyId: string,
    fromPath: string,
    toPath: string,
  ): Promise<void> {
    return this.fileSystem.takeOverFileAttributes(ptyId, fromPath, toPath);
  }

  readFile(ptyId: string, filePath: string): Promise<Buffer> {
    return this.fileSystem.readFile(ptyId, filePath);
  }

  readFileChunk(
    ptyId: string,
    filePath: string,
    offset: number,
    chunkSize: number,
    options?: { totalSizeHint?: number },
  ): Promise<{
    chunk: Buffer;
    bytesRead: number;
    totalSize: number;
    nextOffset: number;
    eof: boolean;
  }> {
    return this.fileSystem.readFileChunk(
      ptyId,
      filePath,
      offset,
      chunkSize,
      options,
    );
  }

  writeFile(ptyId: string, filePath: string, content: string): Promise<void> {
    return this.fileSystem.writeFile(ptyId, filePath, content);
  }

  writeFileBytes(
    ptyId: string,
    filePath: string,
    content: Buffer,
  ): Promise<void> {
    return this.fileSystem.writeFileBytes(ptyId, filePath, content);
  }

  writeFileChunk(
    ptyId: string,
    filePath: string,
    offset: number,
    content: Buffer,
    options?: { truncate?: boolean; close?: boolean },
  ): Promise<{ writtenBytes: number; nextOffset: number }> {
    return this.chunkWrites.write(ptyId, filePath, offset, content, options);
  }
}
