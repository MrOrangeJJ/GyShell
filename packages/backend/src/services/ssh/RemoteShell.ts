import type { TerminalCommandShellFamily } from "../../types";
import { normalizeRemotePath } from "./remotePath";
import type { SshExec } from "./sshExec";

/**
 * What is known about the remote side of a session: host OS, login shell, and
 * where that shell currently is. The OS decides path and filesystem rules, the
 * shell family decides how commands run; they are independent.
 */
export class RemoteShell {
  remoteOs: "unix" | "windows" | undefined;
  commandShellFamily: TerminalCommandShellFamily | undefined;
  private powerShellExecutable: "powershell.exe" | "pwsh" | undefined;
  private currentDirectory: string | undefined;
  private homeDirectory: string | undefined;

  constructor(
    private readonly exec: SshExec,
    private readonly commandProtocolToken: string,
  ) {}

  get cwd(): string | undefined {
    return this.currentDirectory;
  }

  get homeDir(): string | undefined {
    return this.homeDirectory;
  }

  /** Takes over what is known; a missing or empty value changes nothing. */
  updateLocation(location: {
    cwd?: string | null;
    homeDir?: string | null;
  }): void {
    if (location.cwd) this.currentDirectory = location.cwd;
    if (location.homeDir) this.homeDirectory = location.homeDir;
  }

  async detectCommandShellFamily(): Promise<TerminalCommandShellFamily> {
    const markerSuffix = this.commandProtocolToken;
    const powerShellMarker = `__GYSHELL_SHELL_POWERSHELL__${markerSuffix}`;
    const unixMarker = `__GYSHELL_SHELL_UNIX__${markerSuffix}`;

    try {
      const result = await this.exec(
        `if ($null -ne $PSVersionTable) { [Console]::Out.Write('${powerShellMarker}') }`,
        6000,
      );
      if (String(result.stdout || "").includes(powerShellMarker)) {
        this.powerShellExecutable =
          this.remoteOs === "windows" ? "powershell.exe" : "pwsh";
        return "powershell";
      }
    } catch {
      // A POSIX login shell rejects the PowerShell-only probe.
    }

    try {
      const result = await this.exec(
        `if [ -n "\${BASH_VERSION-}\${ZSH_VERSION-}" ]; then printf '%s' '${unixMarker}'; fi`,
        6000,
      );
      if (String(result.stdout || "").includes(unixMarker)) {
        return "unix";
      }
    } catch {
      // cmd.exe and PowerShell reject the POSIX-only probe.
    }

    const fallback = this.remoteOs === "windows" ? "powershell" : "unix";
    if (fallback === "powershell") {
      this.powerShellExecutable = "powershell.exe";
    }
    return fallback;
  }

  getPowerShellExecutable(): "powershell.exe" | "pwsh" {
    return (
      this.powerShellExecutable ||
      (this.remoteOs === "unix" ? "pwsh" : "powershell.exe")
    );
  }

  normalizePowerShellPath(filePath: string): string {
    const normalized = normalizeRemotePath(filePath);
    return this.remoteOs === "unix"
      ? normalized
      : normalized.replace(/\//g, "\\");
  }

  buildPowerShellEncodedInvocation(
    encoded: string,
    options?: { noExit?: boolean; bypassExecutionPolicy?: boolean },
  ): string {
    const executable = this.getPowerShellExecutable();
    const lifecycleArg = options?.noExit ? "-NoExit" : "-NonInteractive";
    const executionPolicy =
      options?.bypassExecutionPolicy && this.remoteOs !== "unix"
        ? " -ExecutionPolicy Bypass"
        : "";
    return `${executable} -NoLogo -NoProfile ${lifecycleArg}${executionPolicy} -EncodedCommand ${encoded}`;
  }
}
