import type * as ssh2 from "ssh2";
import type { TerminalCommandShellFamily } from "../../types";
import {
  buildInitializationReadyMarker,
  buildPowerShellInitializationReadySequence,
} from "../terminal/CommandStreamProtocol";
import type { SshSession } from "./SshSession";
import type { SshSessionRegistry } from "./SshSessionRegistry";

const SHELL_INIT_RETRY_INTERVAL_MS = 8000;
const WINDOWS_SHELL_INIT_RETRY_INTERVAL_MS = 20000;
const SHELL_INIT_MAX_ATTEMPTS = 3;
const SHELL_INIT_START_DELAY_MS = 1000;
const SHELL_INIT_INTERRUPT_SETTLE_MS = 500;

function waitForShellInitializationAttempt(
  opened: Promise<boolean>,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (ready: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      resolve(ready);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    const onAbort = (): void => finish(false);
    signal.addEventListener("abort", onAbort, { once: true });
    opened.then(
      (ready) => finish(ready),
      () => finish(false),
    );
  });
}

function writeShellInitializationInput(
  stream: ssh2.ClientChannel,
  input: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (written: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stream.removeListener("close", onClose);
      signal.removeEventListener("abort", onAbort);
      resolve(written);
    };
    const onClose = (): void => finish(false);
    const onAbort = (): void => finish(false);
    const timer = setTimeout(() => finish(false), timeoutMs);
    stream.once("close", onClose);
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      stream.write(input, (error?: Error | null) => finish(!error));
    } catch {
      finish(false);
    }
  });
}

/**
 * Turns a freshly opened shell into a managed one: types the launch command,
 * waits for the ready record of that attempt, retries, and gives up closed.
 * Until then nothing the shell prints becomes visible.
 */
export class SshShellInitializer {
  constructor(
    private readonly sessions: Pick<SshSessionRegistry, "isCurrent">,
  ) {}

  async run(
    session: SshSession,
    stream: ssh2.ClientChannel,
    emitExit: (code: number) => void,
  ): Promise<void> {
    const signal = session.initializationAbortController.signal;
    const isCurrent = (): boolean =>
      !signal.aborted &&
      session.initializationState === "initializing" &&
      session.shell.isAttachedTo(stream) &&
      this.sessions.isCurrent(session);

    if (
      !(await this.waitForShellInitializationDelay(
        SHELL_INIT_START_DELAY_MS,
        signal,
      )) ||
      !isCurrent()
    ) {
      return;
    }

    for (let attempt = 1; attempt <= SHELL_INIT_MAX_ATTEMPTS; attempt += 1) {
      if (!isCurrent()) return;
      const readyRecord =
        session.remote.commandShellFamily === "powershell"
          ? buildPowerShellInitializationReadySequence(
              session.commandProtocolToken,
              attempt,
            )
          : buildInitializationReadyMarker(
              session.commandProtocolToken,
              attempt,
            );
      const opened = session.initializationGate.beginAttempt(readyRecord);
      const attemptTimeoutMs = this.getShellInitRetryIntervalMs(
        session.remote.commandShellFamily,
      );

      console.log(`[SSH] Injection attempt ${attempt}...`);
      if (session.remote.commandShellFamily !== "powershell" || attempt > 1) {
        // PowerShell handles Ctrl-C immediately. Extra newline bytes can stay
        // queued across a nested -NoExit retry and generate a prompt after
        // readiness, invalidating the bootstrap-proven sidecar baseline.
        const recoveryInput =
          session.remote.commandShellFamily === "powershell"
            ? "\x03"
            : "\x03\n\n";
        if (
          !(await writeShellInitializationInput(
            stream,
            recoveryInput,
            attemptTimeoutMs,
            signal,
          ))
        ) {
          if (isCurrent()) {
            this.fail(
              session,
              emitExit,
              "the shell channel closed while preparing an attempt",
            );
          }
          return;
        }
      }

      if (
        !(await this.waitForShellInitializationDelay(
          SHELL_INIT_INTERRUPT_SETTLE_MS,
          signal,
        )) ||
        !isCurrent()
      ) {
        return;
      }

      const retryCommand =
        session.remote.commandShellFamily === "powershell" && attempt > 1
          ? session.sidecar.buildRetryCommand(readyRecord)
          : undefined;
      const launchCommand =
        session.remote.commandShellFamily === "powershell"
          ? `${retryCommand ?? session.sidecar.buildLaunchCommand(readyRecord)}\r`
          : session.unixBootstrap.buildLaunchCommand(attempt);
      if (
        !(await writeShellInitializationInput(
          stream,
          launchCommand,
          attemptTimeoutMs,
          signal,
        ))
      ) {
        if (isCurrent()) {
          this.fail(
            session,
            emitExit,
            "the shell channel closed while sending an attempt",
          );
        }
        return;
      }

      const ready = await waitForShellInitializationAttempt(
        opened,
        attemptTimeoutMs,
        signal,
      );
      if (ready || !isCurrent()) return;

      if (attempt < SHELL_INIT_MAX_ATTEMPTS) {
        session.events.emitStatus(
          "warning",
          `Initialization timeout, retrying (${attempt}/${SHELL_INIT_MAX_ATTEMPTS})...`,
        );
      }
    }

    this.fail(
      session,
      emitExit,
      `no ready marker after ${SHELL_INIT_MAX_ATTEMPTS} attempts`,
    );
  }

  /** Lets output through once the shell proved that it is initialized. */
  acceptOutput(
    session: SshSession,
    chunk: string,
    emit: (data: string) => void,
  ): void {
    const projected = session.initializationGate.accept(chunk);
    if (projected.kind === "suppressed") return;
    if (projected.kind === "visible") {
      if (projected.visibleData) emit(projected.visibleData);
      return;
    }

    session.commandProtocolAvailable =
      session.remote.commandShellFamily === "powershell"
        ? session.sidecar.hasReliableCommandProtocol()
        : projected.suppressedData.includes(
            "__GYSHELL_COMMAND_PROTOCOL__=verified",
          );
    session.initializationState = "ready";

    // TerminalService synchronizes backend readiness from emitted data, so the
    // complete ready state must be committed before the first public event.
    session.emitInitializationClearOnce(emit);
    const visibleData = projected.visibleData.trimStart();
    if (visibleData) emit(visibleData);
    if (session.remote.commandShellFamily === "unix") {
      void session.unixBootstrap.release().catch(() => {});
    }
  }

  fail(
    session: SshSession,
    emitExit: (code: number) => void,
    reason: string,
  ): void {
    if (session.initializationState !== "initializing") return;
    session.cancelInitialization();
    session.events.emitStatus(
      "error",
      "Shell initialization failed. Reconnect to retry.",
    );
    console.error(`[SSH] Initialization failed for ${session.id}: ${reason}`);
    emitExit(-1);
  }

  private getShellInitRetryIntervalMs(
    shellFamily: TerminalCommandShellFamily | undefined,
  ): number {
    return shellFamily === "powershell"
      ? WINDOWS_SHELL_INIT_RETRY_INTERVAL_MS
      : SHELL_INIT_RETRY_INTERVAL_MS;
  }

  private waitForShellInitializationDelay(
    delayMs: number,
    signal: AbortSignal,
  ): Promise<boolean> {
    if (signal.aborted) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      const finish = (completed: boolean): void => {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        resolve(completed);
      };
      const timer = setTimeout(() => finish(true), delayMs);
      const onAbort = (): void => finish(false);
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }
}
