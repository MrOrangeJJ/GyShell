import type { TerminalSystemInfo } from "../../types";
import type { RemoteShell } from "./RemoteShell";
import type { SshExec } from "./sshExec";

const SYSTEM_INFO_RETRY_BASE_MS = 1500;
const SYSTEM_INFO_RETRY_MAX_MS = 8000;
const SYSTEM_INFO_RETRY_MAX_ATTEMPTS = 6;

/** The system information of one session and the retry it is waiting for. */
export class SshSystemInfoState {
  value: TerminalSystemInfo | undefined;
  pending: Promise<TerminalSystemInfo | undefined> | undefined;
  retryTimer: ReturnType<typeof setTimeout> | undefined;
  retryCount = 0;

  cancelRetry(): void {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
    this.retryCount = 0;
  }

  /** Nothing may probe the host after the session; the known value stays. */
  release(): void {
    this.cancelRetry();
  }
}

/** The part of a session that collecting system information needs. */
interface SystemInfoSession {
  readonly systemInfo: SshSystemInfoState;
  readonly remote: RemoteShell;
  readonly initializationState: "initializing" | "ready" | "failed";
  readonly exec: SshExec;
}

function buildWindowsSystemInfoCommand(): string {
  const script = [
    "$utf8=[System.Text.UTF8Encoding]::new($false)",
    "[Console]::OutputEncoding=$utf8",
    "$OutputEncoding=$utf8",
    "$os=Get-CimInstance Win32_OperatingSystem",
    "$json=([pscustomobject]@{Version=$os.Version;CSName=$os.CSName;Arch=$(if([Environment]::Is64BitOperatingSystem){'x64'}else{'x86'})}|ConvertTo-Json -Compress)",
    "$bytes=$utf8.GetBytes($json)",
    "[Console]::OpenStandardOutput().Write($bytes,0,$bytes.Length)",
  ].join(";");
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  return `powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand ${encoded}`;
}

/**
 * Collects system information once per session, on demand. A miss is retried in
 * the background, always for the session that owns the terminal id by then.
 */
export class SshSystemInfo {
  constructor(
    private readonly findSession: (
      ptyId: string,
    ) => SystemInfoSession | undefined,
  ) {}

  async get(ptyId: string): Promise<TerminalSystemInfo | undefined> {
    const session = this.findSession(ptyId);
    if (!session) return undefined;
    const state = session.systemInfo;
    if (state.value) {
      return state.value;
    }
    if (state.pending) {
      return await state.pending;
    }

    state.pending = this.collect(session);

    let result: TerminalSystemInfo | undefined;
    try {
      result = await state.pending;
    } finally {
      state.pending = undefined;
    }
    if (!result) {
      this.scheduleRetry(ptyId);
    }
    return result;
  }

  private async collect(
    session: SystemInfoSession,
  ): Promise<TerminalSystemInfo | undefined> {
    const remoteOs = await this.waitForRemoteOs(session);
    if (!remoteOs) {
      return undefined;
    }
    const isWindows = remoteOs === "windows";

    if (isWindows) {
      try {
        const info = await session.exec(buildWindowsSystemInfoCommand(), 10000);
        const parsed = JSON.parse(info.stdout || "{}");
        const next = {
          os: "Windows",
          platform: "win32",
          release: parsed.Version || "",
          arch: parsed.Arch || "",
          hostname: parsed.CSName || "",
          isRemote: true,
          shell: "powershell.exe",
        };
        session.systemInfo.cancelRetry();
        session.systemInfo.value = next;
        return next;
      } catch {
        return undefined;
      }
    }

    try {
      const [uname, osRelease, hostname] = await Promise.all([
        session.exec("uname -a", 8000),
        session.exec(
          "cat /etc/os-release 2>/dev/null || cat /usr/lib/os-release 2>/dev/null",
          8000,
        ),
        session.exec("hostname", 8000),
      ]);

      let os = "unix";
      const releaseMatch = osRelease.stdout.match(/^ID=(.*)$/m);
      if (releaseMatch) {
        os = releaseMatch[1].replace(/"/g, "");
      } else {
        const unameS = uname.stdout.split(" ")[0].toLowerCase();
        os = unameS || "unix";
      }
      const unameS = uname.stdout.split(" ")[0].toLowerCase();
      const platform = unameS.includes("darwin")
        ? "darwin"
        : unameS.includes("linux")
          ? "linux"
          : "unix";

      const parts = uname.stdout.split(" ");
      const next = {
        os,
        platform,
        release: parts[2] || "",
        arch: parts[parts.length - 2] || "",
        hostname: hostname.stdout.trim() || parts[1] || "",
        isRemote: true,
        shell: "/bin/sh",
      };
      session.systemInfo.cancelRetry();
      session.systemInfo.value = next;
      return next;
    } catch {
      return undefined;
    }
  }

  private scheduleRetry(ptyId: string): void {
    const session = this.findSession(ptyId);
    if (!session) return;
    const state = session.systemInfo;
    if (state.value || state.pending || state.retryTimer) {
      return;
    }
    if (session.initializationState === "failed") {
      return;
    }
    const nextAttempt = state.retryCount + 1;
    if (nextAttempt > SYSTEM_INFO_RETRY_MAX_ATTEMPTS) {
      return;
    }
    state.retryCount = nextAttempt;
    const delayMs = Math.min(
      SYSTEM_INFO_RETRY_BASE_MS * Math.max(1, 2 ** (nextAttempt - 1)),
      SYSTEM_INFO_RETRY_MAX_MS,
    );
    state.retryTimer = setTimeout(() => {
      const current = this.findSession(ptyId);
      if (!current) {
        return;
      }
      current.systemInfo.retryTimer = undefined;
      void this.get(ptyId);
    }, delayMs);
  }

  private async waitForRemoteOs(
    session: SystemInfoSession,
    timeoutMs = 4000,
  ): Promise<"unix" | "windows" | undefined> {
    if (session.remote.remoteOs) {
      return session.remote.remoteOs;
    }
    const deadline = Date.now() + timeoutMs;
    while (
      !session.remote.remoteOs &&
      session.initializationState === "initializing" &&
      Date.now() < deadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return session.remote.remoteOs;
  }
}
