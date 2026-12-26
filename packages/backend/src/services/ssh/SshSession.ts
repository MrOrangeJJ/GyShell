import type * as ssh2 from "ssh2";
import type { SSHConnectionConfig, TerminalExecOptions } from "../../types";
import type { CompletedRuntimeWithEviction } from "../terminal/completedRuntimeRetention";
import { PrivateShellInitializationGate } from "../terminal/PrivateShellInitializationGate";
import { SSH_INITIALIZATION_CLEAR_SEQUENCE } from "../terminal/TerminalInitializationProtocol";
import { RemoteShell } from "./RemoteShell";
import { execCollect, type SshExecResult } from "./sshExec";
import { SshInteractiveShell } from "./SshInteractiveShell";
import { SshPortForwards } from "./SshPortForwards";
import { SshSessionEvents } from "./SshSessionEvents";
import { SshSftpChannel } from "./SshSftpChannel";
import { SshSystemInfoState } from "./SshSystemInfo";
import { UnixShellBootstrap } from "./UnixShellBootstrap";
import { WindowsCommandTracking } from "./WindowsCommandTracking";
import { WindowsPowerShellSidecar } from "./WindowsPowerShellSidecar";
import { WindowsSidecarReader } from "./WindowsSidecarReader";

export interface SshSessionOptions {
  /** Terminal id. Stable across reconnects, so never proof of identity. */
  id: string;
  client: ssh2.Client;
  sshConfig?: SSHConnectionConfig;
  /** Random per runtime. Namespaces remote files, markers and shell state. */
  commandProtocolToken: string;
  cols?: number;
  rows?: number;
}

/** One SSH runtime of a terminal and everything it has opened. */
export class SshSession implements CompletedRuntimeWithEviction {
  readonly id: string;
  readonly client: ssh2.Client;
  readonly sshConfig: SSHConnectionConfig | undefined;
  readonly commandProtocolToken: string;
  observedHostKey: Buffer | undefined;
  /** The keys of the jump hosts it goes through, by hostKeyName(). */
  readonly jumpHostKeys = new Map<string, Buffer>();

  readonly events = new SshSessionEvents();
  readonly shell: SshInteractiveShell;
  readonly sftp: SshSftpChannel;
  readonly portForwards: SshPortForwards;
  readonly remote: RemoteShell;
  readonly systemInfo = new SshSystemInfoState();
  readonly unixBootstrap: UnixShellBootstrap;
  readonly sidecar: WindowsPowerShellSidecar;
  readonly tracking: WindowsCommandTracking;

  initializationState: "initializing" | "ready" | "failed" = "initializing";
  readonly initializationGate = new PrivateShellInitializationGate();
  readonly initializationAbortController = new AbortController();
  private initializationClearEmitted = false;
  commandProtocolAvailable: boolean | undefined;

  transportShutdownStarted = false;
  fatalCloseStarted = false;
  /** The host closed the connection: nothing on it can be cleaned up any more. */
  connectionLost = false;
  discardOnExit = false;
  completedRuntimeEvictionTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(options: SshSessionOptions) {
    const { id, client, commandProtocolToken } = options;
    this.id = id;
    this.client = client;
    this.sshConfig = options.sshConfig;
    this.commandProtocolToken = commandProtocolToken;
    const exec: SshSession["exec"] = (...args) => this.exec(...args);
    this.shell = new SshInteractiveShell(options.cols, options.rows);
    this.sftp = new SshSftpChannel(client, id);
    this.portForwards = new SshPortForwards(client);
    this.remote = new RemoteShell(exec, commandProtocolToken);
    this.unixBootstrap = new UnixShellBootstrap(
      commandProtocolToken,
      this.sftp,
      exec,
    );
    this.sidecar = new WindowsPowerShellSidecar(
      commandProtocolToken,
      this.remote,
      this.sftp,
      exec,
      this.systemInfo,
    );
    this.tracking = new WindowsCommandTracking(
      commandProtocolToken,
      this.remote,
      this.sftp,
      this.sidecar,
      new WindowsSidecarReader(this.sidecar, this.remote, this.sftp, exec),
    );
  }

  exec(
    command: string,
    timeoutMs?: number,
    options?: TerminalExecOptions,
  ): Promise<SshExecResult> {
    return execCollect(this.client, command, timeoutMs, options);
  }

  /**
   * Ends the setup for good: buffered bootstrap output stays private and every
   * pending step is cancelled. The signal also ends connections that arrive
   * later through a tunnel.
   */
  cancelInitialization(): void {
    this.initializationGate.fail();
    this.initializationAbortController.abort();
    if (this.initializationState === "initializing") {
      this.initializationState = "failed";
    }
  }

  emitInitializationClearOnce(emit: (data: string) => void): void {
    if (this.initializationClearEmitted) return;
    this.initializationClearEmitted = true;
    emit(SSH_INITIALIZATION_CLEAR_SEQUENCE);
  }
}
