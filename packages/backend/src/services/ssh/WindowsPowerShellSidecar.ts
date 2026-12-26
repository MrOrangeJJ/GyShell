import { dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type * as ssh2 from "ssh2";
import { buildPowerShellInitializationReadySequence } from "../terminal/CommandStreamProtocol";
import {
  buildWindowsPowerShellBootstrapLoaderEncodedCommand,
  buildWindowsPowerShellBootstrapScript,
  buildWindowsPowerShellEncodedCommand,
  buildWindowsPowerShellInitializationReadyVariableName,
  buildWindowsPowerShellInitializationRetryCommand,
  escapePowerShellSingleQuotedString,
  parseWindowsBuildNumber,
  shouldUseWindowsPowerShellSidecar,
  WINDOWS_POWERSHELL_COMMAND_OUTPUT_FILE_PREFIX,
  WINDOWS_POWERSHELL_COMMAND_REQUEST_FILE_PREFIX,
  WINDOWS_POWERSHELL_REMOTE_SIDECAR_DIR_NAME,
  WINDOWS_POWERSHELL_SIDECAR_BUILD_THRESHOLD,
  WINDOWS_POWERSHELL_SIDECAR_RETENTION_MS,
  type WindowsCommandTrackingMode,
  type WindowsPromptMarkerState,
} from "../windowsPowerShellTracking";
import { joinRemotePath, normalizeRemotePath } from "./remotePath";
import type { RemoteShell } from "./RemoteShell";
import {
  isSftpNotFoundError,
  sftpReaddir,
  sftpRmdir,
  sftpUnlink,
  sftpWriteFile,
} from "./sftpOperations";
import type { SshExec } from "./sshExec";
import type { SshSftpChannel } from "./SshSftpChannel";
import type { SshSystemInfoState } from "./SshSystemInfo";

const WINDOWS_POWERSHELL_BOOTSTRAP_FILE_PREFIX = "gyshell-bootstrap-";
const MAX_DELETE_ATTEMPTS = 8;
const DELETE_RETRY_DELAY_MS = 200;

interface WindowsBootstrapInfo {
  Version?: string;
  CSName?: string;
  Arch?: string;
  TempPath?: string;
  PSVersionMajor?: number;
}

function buildWindowsPromptMarkerPath(tempPath: string, ptyId: string): string {
  return `${buildWindowsPromptMarkerDirectory(tempPath)}/gyshell-prompt-${ptyId}.log`;
}

function buildWindowsCommandRequestPath(
  tempPath: string,
  ptyId: string,
): string {
  return `${buildWindowsPromptMarkerDirectory(tempPath)}/${WINDOWS_POWERSHELL_COMMAND_REQUEST_FILE_PREFIX}${ptyId}.b64`;
}

function buildWindowsCommandOutputPath(
  tempPath: string,
  ptyId: string,
): string {
  return `${buildWindowsPromptMarkerDirectory(tempPath)}/${WINDOWS_POWERSHELL_COMMAND_OUTPUT_FILE_PREFIX}${ptyId}.txt`;
}

function buildWindowsPowerShellBootstrapPath(
  tempPath: string,
  runtimeToken: string,
): string {
  return `${buildWindowsPromptMarkerDirectory(tempPath)}/${WINDOWS_POWERSHELL_BOOTSTRAP_FILE_PREFIX}${runtimeToken}.ps1`;
}

function buildWindowsPromptMarkerDirectory(tempPath: string): string {
  const normalizedTemp = normalizeRemotePath(tempPath).replace(/\/+$/, "");
  return `${normalizedTemp}/${WINDOWS_POWERSHELL_REMOTE_SIDECAR_DIR_NAME}`;
}

export function buildInlineBootstrapEncodedCommand(options?: {
  commandTrackingMode?: WindowsCommandTrackingMode;
  promptMarkerPath?: string;
  commandRequestPath?: string;
  commandOutputPath?: string;
  commandProtocolToken?: string;
  readySequence?: string;
}): string {
  return buildWindowsPowerShellEncodedCommand({
    readySequence:
      options?.readySequence ||
      buildPowerShellInitializationReadySequence(options?.commandProtocolToken),
    commandTrackingMode: options?.commandTrackingMode || "shell-integration",
    promptMarkerPath: options?.promptMarkerPath,
    commandRequestPath: options?.commandRequestPath,
    commandOutputPath: options?.commandOutputPath,
    commandProtocolToken: options?.commandProtocolToken,
  });
}

function buildSidecarBootstrapScript(options: {
  commandTrackingMode: WindowsCommandTrackingMode;
  promptMarkerPath?: string;
  commandRequestPath?: string;
  commandOutputPath?: string;
  commandProtocolToken: string;
}): string {
  return buildWindowsPowerShellBootstrapScript({
    readySequence: buildPowerShellInitializationReadySequence(
      options.commandProtocolToken,
    ),
    readySequenceFromRuntimeVariable: true,
    ...options,
  });
}

/**
 * How a PowerShell session reports its commands: through marker, request and
 * output files next to a staged bootstrap script (the sidecar), or in-band when
 * no private channel exists. Owns those remote files from bootstrap() to
 * release(). Used by Windows hosts and by PowerShell on Unix hosts.
 */
export class WindowsPowerShellSidecar {
  commandTrackingMode: WindowsCommandTrackingMode | undefined;
  promptMarkerPath: string | undefined;
  commandRequestPath: string | undefined;
  commandOutputPath: string | undefined;
  private promptMarkerState: WindowsPromptMarkerState | undefined;
  private bootstrapPath: string | undefined;
  private buildNumber: number | undefined;
  private staging: Promise<void> | undefined;
  private cleanup: Promise<void> | undefined;
  /** The session is over: nothing may be written on the host any more. */
  private released = false;

  constructor(
    private readonly commandProtocolToken: string,
    private readonly remote: RemoteShell,
    private readonly sftp: SshSftpChannel,
    private readonly exec: SshExec,
    private readonly systemInfo: SshSystemInfoState,
  ) {}

  async bootstrap(): Promise<void> {
    try {
      const info = await this.exec(
        this.buildWindowsBootstrapInfoCommand(),
        10000,
      );
      const parsed = JSON.parse(info.stdout || "{}") as WindowsBootstrapInfo;
      const release = String(parsed.Version || "").trim();
      const tempPath = String(parsed.TempPath || "").trim();
      if (this.remote.remoteOs !== "unix") {
        this.systemInfo.value = {
          os: "Windows",
          platform: "win32",
          release,
          arch: String(parsed.Arch || "").trim(),
          hostname: String(parsed.CSName || "").trim(),
          isRemote: true,
          shell: this.remote.getPowerShellExecutable(),
        };
        this.buildNumber = parseWindowsBuildNumber(release);
      }
      this.commandTrackingMode = this.shouldUseWindowsPowerShellSidecar()
        ? "windows-powershell-sidecar"
        : "shell-integration";
      if (this.commandTrackingMode === "windows-powershell-sidecar") {
        const fallbackTempPath =
          tempPath ||
          (this.remote.remoteOs === "unix" ? "/tmp" : "C:/Windows/Temp");
        await this.cleanupStaleWindowsPromptMarkers(fallbackTempPath);
        // The public SSH config id and pty id are intentionally stable across
        // reconnects. Sidecar paths must not be: a delayed SFTP write from an
        // abandoned runtime could otherwise overwrite a replacement command.
        // The command protocol token is random for every spawned SSH runtime.
        const runtimeSidecarId = this.commandProtocolToken;
        this.promptMarkerPath = buildWindowsPromptMarkerPath(
          fallbackTempPath,
          runtimeSidecarId,
        );
        this.commandRequestPath = buildWindowsCommandRequestPath(
          fallbackTempPath,
          runtimeSidecarId,
        );
        this.commandOutputPath = buildWindowsCommandOutputPath(
          fallbackTempPath,
          runtimeSidecarId,
        );
        this.bootstrapPath = buildWindowsPowerShellBootstrapPath(
          fallbackTempPath,
          runtimeSidecarId,
        );
        await this.createDirectory(dirname(this.bootstrapPath));
        const bootstrapScript = buildSidecarBootstrapScript({
          commandTrackingMode: "windows-powershell-sidecar",
          promptMarkerPath: this.promptMarkerPath,
          commandRequestPath: this.commandRequestPath,
          commandOutputPath: this.commandOutputPath,
          commandProtocolToken: this.commandProtocolToken,
        });
        const sftp = await this.sftp.open();
        if (this.released) {
          this.forgetFiles();
          return;
        }
        this.staging = this.writeBootstrap(
          sftp,
          this.bootstrapPath,
          Buffer.concat([
            Buffer.from([0xef, 0xbb, 0xbf]),
            Buffer.from(bootstrapScript, "utf8"),
          ]),
        );
        await this.staging;
      } else {
        this.forgetFiles();
      }
      this.promptMarkerState = undefined;
    } catch {
      this.commandTrackingMode = "shell-integration";
      this.forgetFiles();
    }
  }

  private async createDirectory(directory: string): Promise<void> {
    const directoryPath = this.remote.normalizePowerShellPath(directory);
    const script = `[IO.Directory]::CreateDirectory('${escapePowerShellSingleQuotedString(directoryPath)}')|Out-Null`;
    const encoded = Buffer.from(script, "utf16le").toString("base64");
    await this.exec(
      this.remote.buildPowerShellEncodedInvocation(encoded),
      6000,
    );
  }

  private async writeBootstrap(
    sftp: ssh2.SFTPWrapper,
    bootstrapPath: string,
    content: Buffer,
  ): Promise<void> {
    const remotePath = normalizeRemotePath(bootstrapPath);
    try {
      await sftpWriteFile(sftp, remotePath, content);
    } catch (error) {
      if (this.released || !isSftpNotFoundError(error)) throw error;
      // Another session on the host ended and removed the folder they share.
      await this.createDirectory(dirname(bootstrapPath));
      await sftpWriteFile(sftp, remotePath, content);
    }
  }

  /** Starts the managed PowerShell from the login shell. */
  buildLaunchCommand(readySequence: string): string {
    if (
      this.commandTrackingMode === "windows-powershell-sidecar" &&
      this.bootstrapPath
    ) {
      const loader = buildWindowsPowerShellBootstrapLoaderEncodedCommand(
        this.remote.normalizePowerShellPath(this.bootstrapPath),
        {
          readySequence,
          readyMarkerVariableName:
            buildWindowsPowerShellInitializationReadyVariableName(
              this.commandProtocolToken,
            ),
        },
      );
      return this.remote.buildPowerShellEncodedInvocation(loader, {
        noExit: true,
        bypassExecutionPolicy: true,
      });
    }
    const encoded = buildInlineBootstrapEncodedCommand({
      commandTrackingMode: this.commandTrackingMode,
      promptMarkerPath: this.promptMarkerPath,
      commandRequestPath: this.commandRequestPath,
      commandOutputPath: this.commandOutputPath,
      commandProtocolToken: this.commandProtocolToken,
      readySequence,
    });
    return this.remote.buildPowerShellEncodedInvocation(encoded, {
      noExit: true,
    });
  }

  /** Re-arms a managed PowerShell that is already running. */
  buildRetryCommand(readySequence: string): string | undefined {
    if (
      this.commandTrackingMode !== "windows-powershell-sidecar" ||
      !this.commandProtocolToken ||
      !this.bootstrapPath
    ) {
      return undefined;
    }
    return buildWindowsPowerShellInitializationRetryCommand(
      this.commandProtocolToken,
      readySequence,
      this.remote.normalizePowerShellPath(this.bootstrapPath),
    );
  }

  /** Whether command boundaries can be trusted once the shell is ready. */
  hasReliableCommandProtocol(): boolean {
    if (this.commandTrackingMode === "windows-powershell-sidecar") {
      return Boolean(
        this.sftp.current &&
        !this.sftp.unavailableReason &&
        this.promptMarkerPath &&
        this.commandRequestPath &&
        this.commandOutputPath &&
        this.bootstrapPath,
      );
    }
    const buildNumber = this.buildNumber;
    if (!buildNumber) {
      return false;
    }
    return (
      buildNumber >= WINDOWS_POWERSHELL_SIDECAR_BUILD_THRESHOLD &&
      this.commandTrackingMode === "shell-integration"
    );
  }

  /** Empties the prompt journal. False when that could not be confirmed. */
  async resetPromptMarker(): Promise<boolean> {
    if (!this.promptMarkerPath) {
      return false;
    }
    const markerPath = this.remote.normalizePowerShellPath(
      this.promptMarkerPath,
    );
    const script = [
      "$__gyshell_utf8=[Text.UTF8Encoding]::new($false)",
      "$OutputEncoding=$__gyshell_utf8",
      `$__gyshell_marker_path='${escapePowerShellSingleQuotedString(markerPath)}'`,
      "[IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($__gyshell_marker_path))|Out-Null",
      "[IO.File]::WriteAllText($__gyshell_marker_path,'',$__gyshell_utf8)",
    ].join(";");
    const encoded = Buffer.from(script, "utf16le").toString("base64");
    try {
      await this.exec(
        this.remote.buildPowerShellEncodedInvocation(encoded),
        6000,
      );
      this.promptMarkerState = undefined;
      return true;
    } catch {
      return false;
    }
  }

  /** True while the host may hold files of this session. */
  get needsCleanup(): boolean {
    return Boolean(this.promptMarkerPath || this.cleanup);
  }

  /** Deletes everything this session wrote on the host. Needs the SFTP channel. */
  release(): Promise<void> {
    this.released = true;
    this.cleanup ??= this.deleteFiles().finally(() => {
      this.cleanup = undefined;
      this.forgetFiles();
      this.promptMarkerState = undefined;
    });
    return this.cleanup;
  }

  private async deleteFiles(): Promise<void> {
    if (this.staging) await this.staging.catch(() => {});
    const sftp = this.sftp.current;
    if (!this.promptMarkerPath || !sftp) return;
    const directory = normalizeRemotePath(dirname(this.promptMarkerPath));

    // Until none is left: Windows refuses to delete the output file while the
    // ending shell has it open, and that shell may write a last marker.
    for (let attempt = 1; attempt <= MAX_DELETE_ATTEMPTS; attempt += 1) {
      const files = await this.listFiles(sftp, directory);
      if (files.length === 0) break;
      if (attempt > 1) await delay(DELETE_RETRY_DELAY_MS);
      await Promise.all(
        files.map((file) => sftpUnlink(sftp, file).catch(() => {})),
      );
    }
    try {
      await sftpRmdir(sftp, directory);
      await sftpRmdir(sftp, normalizeRemotePath(dirname(directory)));
    } catch {
      // Another session still uses the folder.
    }
  }

  /**
   * Every file of the session has its token in the name: marker, request, output
   * and bootstrap, the input revision, and one marker per command request.
   */
  private async listFiles(
    sftp: ssh2.SFTPWrapper,
    directory: string,
  ): Promise<string[]> {
    try {
      const entries = await sftpReaddir(sftp, directory);
      return entries
        .filter(({ filename }) => filename.includes(this.commandProtocolToken))
        .map(({ filename }) => joinRemotePath(directory, filename));
    } catch (error) {
      if (isSftpNotFoundError(error)) return [];
      return [
        this.promptMarkerPath,
        this.commandRequestPath,
        this.commandOutputPath,
        this.bootstrapPath,
      ].flatMap((file) => (file ? [normalizeRemotePath(file)] : []));
    }
  }

  /** Last prompt state read from the journal. Forgotten with the journal. */
  get lastPromptMarker(): WindowsPromptMarkerState | undefined {
    return this.promptMarkerState;
  }

  rememberPromptMarker(state: WindowsPromptMarkerState): void {
    this.promptMarkerState = state;
  }

  private forgetFiles(): void {
    this.promptMarkerPath = undefined;
    this.commandRequestPath = undefined;
    this.commandOutputPath = undefined;
    this.bootstrapPath = undefined;
  }

  private shouldUseWindowsPowerShellSidecar(): boolean {
    return shouldUseWindowsPowerShellSidecar({
      buildNumber: this.buildNumber,
      shell: String(
        this.systemInfo.value?.shell || this.remote.getPowerShellExecutable(),
      ),
      trackingChannelAvailable: !this.sftp.unavailableReason,
    });
  }

  private buildWindowsBootstrapInfoCommand(): string {
    const script = [
      "$utf8=[System.Text.UTF8Encoding]::new($false)",
      "[Console]::OutputEncoding=$utf8",
      "$OutputEncoding=$utf8",
      "$json=([pscustomobject]@{Version=[Environment]::OSVersion.Version.ToString();CSName=$env:COMPUTERNAME;Arch=$(if([Environment]::Is64BitOperatingSystem){'x64'}else{'x86'});TempPath=[IO.Path]::GetTempPath();PSVersionMajor=$PSVersionTable.PSVersion.Major}|ConvertTo-Json -Compress)",
      "$bytes=$utf8.GetBytes($json)",
      "[Console]::OpenStandardOutput().Write($bytes,0,$bytes.Length)",
    ].join(";");
    const encoded = Buffer.from(script, "utf16le").toString("base64");
    return this.remote.buildPowerShellEncodedInvocation(encoded);
  }

  private async cleanupStaleWindowsPromptMarkers(
    tempPath: string,
  ): Promise<void> {
    const markerDir = this.remote.normalizePowerShellPath(
      buildWindowsPromptMarkerDirectory(tempPath),
    );
    const cutoffDays = Math.floor(
      WINDOWS_POWERSHELL_SIDECAR_RETENTION_MS / (24 * 60 * 60 * 1000),
    );
    const script = [
      `$__gyshell_marker_dir='${escapePowerShellSingleQuotedString(markerDir)}'`,
      `if(Test-Path -LiteralPath $__gyshell_marker_dir){Get-ChildItem -LiteralPath $__gyshell_marker_dir -File -ErrorAction SilentlyContinue|Where-Object{($_.Name -like 'gyshell-prompt-*.log' -or $_.Name -like 'gyshell-prompt-*.log.*' -or $_.Name -like '${WINDOWS_POWERSHELL_COMMAND_REQUEST_FILE_PREFIX}*.b64' -or $_.Name -like '${WINDOWS_POWERSHELL_COMMAND_OUTPUT_FILE_PREFIX}*.txt' -or $_.Name -like '${WINDOWS_POWERSHELL_BOOTSTRAP_FILE_PREFIX}*.ps1') -and $_.LastWriteTimeUtc -lt (Get-Date).ToUniversalTime().AddDays(-${cutoffDays})}|Remove-Item -Force -ErrorAction SilentlyContinue}`,
    ].join(";");
    const encoded = Buffer.from(script, "utf16le").toString("base64");
    try {
      await this.exec(
        this.remote.buildPowerShellEncodedInvocation(encoded),
        6000,
      );
    } catch {
      // ignore best-effort stale temp cleanup failures
    }
  }
}
