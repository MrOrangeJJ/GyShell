import type { SSHConnectionConfig } from "../../types";
import {
  applyAuthentication,
  buildBaseConnectConfig,
  type SshConnectionRoutes,
} from "./SshConnectionRoutes";
import type { SshHostKeys } from "./SshHostKeys";
import type { SshSession } from "./SshSession";
import type { SshSessionShutdown } from "./SshSessionShutdown";
import type { SshShellInitializer } from "./SshShellInitializer";

/**
 * Brings one session from nothing to an initialized shell: connect, tunnels,
 * host detection, SFTP, shell bootstrap, interactive shell. The session can end
 * during any step, so every step is followed by stopIfInactive().
 */
export class SshSessionStartup {
  constructor(
    private readonly routes: SshConnectionRoutes,
    private readonly hostKeys: SshHostKeys,
    private readonly initializer: SshShellInitializer,
    private readonly shutdown: SshSessionShutdown,
  ) {}

  async connect(
    session: SshSession,
    sshConfig: SSHConnectionConfig,
  ): Promise<void> {
    session.client.on("ready", () => {
      void this.prepareSession(session, sshConfig);
    });
    this.watchConnectionEnd(session);

    const connectConfig = buildBaseConnectConfig(sshConfig);
    this.hostKeys.guard(
      connectConfig,
      sshConfig,
      (level, text, flags) => session.events.emitStatus(level, text, flags),
      (key) => {
        session.observedHostKey = key;
      },
    );

    const keyFileError = applyAuthentication(connectConfig, sshConfig);
    if (keyFileError) {
      session.events.emitStatus(
        "error",
        `Failed to read private key: ${keyFileError.message}`,
      );
    }

    try {
      // Give TerminalService a tiny bit of time to register the listener
      await new Promise((r) => setTimeout(r, 50));
      if (this.shutdown.stopIfInactive(session)) return;

      session.events.emitStatus(
        "info",
        `Connecting to ${sshConfig.host}:${sshConfig.port}...`,
      );
      if (this.shutdown.stopIfInactive(session)) return;
      console.log(
        `[SSH] Attempting to connect to ${sshConfig.host}:${sshConfig.port}...`,
      );
      const sock = await this.routes.buildConnectSocketIfNeeded(
        sshConfig,
        (level, text, flags) => session.events.emitStatus(level, text, flags),
        {
          signal: session.initializationAbortController.signal,
          onJumpHostKey: (name, key) => session.jumpHostKeys.set(name, key),
        },
      );
      if (this.shutdown.stopIfInactive(session)) {
        try {
          sock?.destroy();
        } catch {}
        return;
      }
      if (sock) {
        console.log(
          `[SSH] SUCCESS: Connection to ${sshConfig.host} will be tunneled through sock (Jump Host/Proxy).`,
        );
        session.events.emitStatus(
          "info",
          "[Final] Using tunnel socket for target connection...",
        );
        connectConfig.sock = sock;
      } else {
        console.log(
          `[SSH] DIRECT: No jump host or proxy, connecting directly to ${sshConfig.host}.`,
        );
      }
      if (this.shutdown.stopIfInactive(session)) return;
      session.client.connect(connectConfig);
    } catch (e: any) {
      if (this.shutdown.stopIfInactive(session)) return;
      const errMsg = e instanceof Error ? e.message : String(e);
      session.events.emitStatus("error", `Connection failed: ${errMsg}`);
      this.shutdown.exitOnce(session, -1);
    }
  }

  private watchConnectionEnd(session: SshSession): void {
    session.client.on("error", (err) => {
      try {
        if (session.fatalCloseStarted || session.events.hasExited) return;
        console.error(`[SSH] Client error:`, err);
        this.shutdown.failTransport(session, err);
      } catch (handlerError) {
        // ssh2 emits this event before its own socket shutdown. Never let an
        // application listener throw back through the protocol parser.
        console.error("[SSH] Fatal error handler failed:", handlerError);
        try {
          session.client.destroy();
        } catch {}
        this.shutdown.exitOnce(session, -1);
      }
    });

    const onConnectionLost = (): void => {
      session.connectionLost = true;
      this.shutdown.exitOnce(session, -1);
    };
    session.client.on("end", onConnectionLost);
    session.client.on("close", onConnectionLost);
  }

  private async prepareSession(
    session: SshSession,
    sshConfig: SSHConnectionConfig,
  ): Promise<void> {
    if (this.shutdown.stopIfInactive(session)) return;
    session.emitInitializationClearOnce((data) =>
      session.events.emitData(data),
    );
    session.events.emitStatus("success", "Connection established.");
    if (this.shutdown.stopIfInactive(session)) return;
    console.log(
      `[SSH] Connection ready for ${sshConfig.host}:${sshConfig.port}`,
    );
    try {
      session.events.emitStatus("info", "Setting up port forwards...");
      if (this.shutdown.stopIfInactive(session)) return;
      console.log(`[SSH] Setting up port forwards...`);
      await session.portForwards.open(
        sshConfig.tunnels,
        session.initializationAbortController.signal,
      );
    } catch (e: any) {
      if (this.shutdown.stopIfInactive(session)) return;
      console.error(`[SSH] Port forward setup failed:`, e);
      // Not an error: the shell opens all the same. It must not go unnoticed.
      session.events.emitStatus(
        "warning",
        `Port forward failed: ${e.message}`,
        { keep: true },
      );
      // We continue anyway to allow shell access
    }
    if (this.shutdown.stopIfInactive(session)) return;

    try {
      session.events.emitStatus("info", "Detecting remote OS...");
      if (this.shutdown.stopIfInactive(session)) return;
      console.log(`[SSH] Detecting remote OS...`);
      const ver = await session.exec("cmd.exe /c ver");
      if (this.shutdown.stopIfInactive(session)) return;
      const v = (ver.stdout || ver.stderr || "").toLowerCase();
      if (v.includes("windows")) session.remote.remoteOs = "windows";
    } catch {
      // ignore
    }
    if (this.shutdown.stopIfInactive(session)) return;
    if (!session.remote.remoteOs) {
      try {
        const uname = await session.exec("uname -s");
        if (this.shutdown.stopIfInactive(session)) return;
        const u = (uname.stdout || uname.stderr || "").toLowerCase();
        if (u.includes("linux") || u.includes("darwin")) {
          session.remote.remoteOs = "unix";
        }
      } catch {
        // ignore
      }
    }
    if (this.shutdown.stopIfInactive(session)) return;
    if (!session.remote.remoteOs) session.remote.remoteOs = "unix";
    console.log(`[SSH] Remote OS detected: ${session.remote.remoteOs}`);

    session.remote.commandShellFamily =
      await session.remote.detectCommandShellFamily();
    if (this.shutdown.stopIfInactive(session)) return;
    console.log(
      `[SSH] Command shell family detected: ${session.remote.commandShellFamily}`,
    );

    try {
      session.events.emitStatus("info", "Initializing SFTP channel...");
      if (this.shutdown.stopIfInactive(session)) return;
      await session.sftp.open();
      if (this.shutdown.stopIfInactive(session)) return;
      session.events.emitStatus("success", "SFTP channel ready.");
    } catch (error: any) {
      if (this.shutdown.stopIfInactive(session)) return;
      const message = error instanceof Error ? error.message : String(error);
      session.sftp.markUnavailable(message);
      // Keep interactive shell usable even when SFTP is unavailable.
      session.events.emitStatus(
        "warning",
        `SFTP unavailable: ${message}. File panel features may be limited.`,
      );
    }
    if (this.shutdown.stopIfInactive(session)) return;

    if (session.remote.commandShellFamily === "unix") {
      try {
        await session.unixBootstrap.stage();
        if (this.shutdown.stopIfInactive(session)) return;
      } catch (error) {
        if (this.shutdown.stopIfInactive(session)) return;
        console.warn(
          "[SSH] Could not stage the Unix shell bootstrap; using the inline compatibility path:",
          error,
        );
      }
    }

    if (session.remote.commandShellFamily === "powershell") {
      await session.sidecar.bootstrap();
    }

    this.openShell(session, sshConfig);
  }

  private openShell(session: SshSession, sshConfig: SSHConnectionConfig): void {
    const emitExit = (code: number): void =>
      this.shutdown.exitOnce(session, code);
    if (this.shutdown.stopIfInactive(session)) return;
    session.events.emitStatus("info", "Opening interactive shell...");
    if (this.shutdown.stopIfInactive(session)) return;
    console.log(`[SSH] Opening interactive shell...`);
    const initialWindowSize = session.shell.resolveRequestedWindowSize({
      cols: sshConfig.cols,
      rows: sshConfig.rows,
    });
    session.client.shell(
      {
        term: "xterm-256color",
        cols: initialWindowSize.cols,
        rows: initialWindowSize.rows,
      },
      {
        // Fix for Chinese characters rendering issues in packaged apps
        // Setting LC_ALL and LANG to UTF-8 ensures the remote shell uses UTF-8 encoding
        env: {
          LC_ALL: "en_US.UTF-8",
          LANG: "en_US.UTF-8",
        },
      },
      (err, stream) => {
        if (this.shutdown.stopIfInactive(session)) {
          try {
            stream?.destroy();
          } catch {}
          return;
        }
        if (err) {
          console.error(`[SSH] Failed to open shell:`, err);
          session.cancelInitialization();
          session.events.emitStatus(
            "error",
            `Failed to open shell: ${err.message}`,
          );
          emitExit(-1);
          return;
        }
        session.shell.attach(stream);
        session.events.emitStatus("info", "Initializing shell integration...");
        console.log(
          `[SSH] Shell stream opened. Starting robust initialization...`,
        );

        const handleShellData = (chunk: string): void => {
          this.initializer.acceptOutput(session, chunk, (data) =>
            session.events.emitData(data),
          );
        };

        session.shell.readText(
          handleShellData,
          () => !session.fatalCloseStarted && !session.events.hasExited,
        );

        stream.on("error", (error: Error) => {
          this.shutdown.failTransport(session, error);
        });

        stream.on("close", (code: number) => {
          const remaining = session.fatalCloseStarted
            ? ""
            : session.shell.takeIncompleteText();
          if (remaining) handleShellData(remaining);
          // A shell that GyShell closed itself has no exit code.
          const closed = session.transportShutdownStarted ? -1 : 0;
          emitExit(typeof code === "number" ? code : closed);
        });

        void this.initializer.run(session, stream, emitExit).catch((error) => {
          if (this.shutdown.stopIfInactive(session)) return;
          this.initializer.fail(
            session,
            emitExit,
            error instanceof Error ? error.message : String(error),
          );
        });
      },
    );
  }
}
