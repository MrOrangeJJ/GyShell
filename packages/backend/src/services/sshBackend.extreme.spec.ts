import { SSHBackend } from "./SSHBackend";
import { buildBaseConnectConfig } from "./ssh/SshConnectionRoutes";
import { SshSession, type SshSessionOptions } from "./ssh/SshSession";
import { buildUnixShellIntegrationScript } from "./ssh/UnixShellBootstrap";
import { buildInlineBootstrapEncodedCommand } from "./ssh/WindowsPowerShellSidecar";
import { EventEmitter } from "node:events";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { COMMAND_CAPTURE_MAX_UTF8_BYTES } from "@gyshell/shared";
import {
  buildInitializationReadyMarker,
  buildPowerShellInitializationReadySequence,
} from "./terminal/CommandStreamProtocol";
import { PrivateShellInitializationGate } from "./terminal/PrivateShellInitializationGate";
import { SSH_INITIALIZATION_CLEAR_SEQUENCE } from "./terminal/TerminalInitializationProtocol";
import { WINDOWS_POWERSHELL_INITIAL_PROMPT_SEQUENCE } from "./windowsPowerShellTracking";

const assertEqual = <T>(actual: T, expected: T, message: string): void => {
  if (actual !== expected) {
    throw new Error(
      `${message}. expected=${String(expected)} actual=${String(actual)}`,
    );
  }
};

const assertCondition = (condition: unknown, message: string): void => {
  if (!condition) {
    throw new Error(message);
  }
};

const runCase = async (
  name: string,
  fn: () => Promise<void> | void,
): Promise<void> => {
  await fn();
  console.log(`PASS ${name}`);
};

const createSession = (options: Partial<SshSessionOptions> = {}) =>
  new SshSession({
    id: "pty",
    client: {} as any,
    commandProtocolToken: "00000000000000000000000000000000",
    ...options,
  }) as any;

/** An ssh2 SFTP channel whose callback API is served by the given promise functions. */
const createFakeSftp = (
  operations: Record<string, (...args: any[]) => Promise<unknown>>,
) =>
  Object.fromEntries(
    Object.entries(operations).map(([name, operation]) => [
      name,
      (...args: any[]) => {
        const callback = args.pop();
        void operation(...args).then(
          (value) => callback(undefined, value),
          (error) => callback(error),
        );
      },
    ]),
  ) as any;

class StalledJumpClient extends EventEmitter {
  ends = 0;
  forwardCallback:
    | ((error: Error | undefined, stream?: EventEmitter) => void)
    | null = null;

  connect(): void {
    queueMicrotask(() => this.emit("ready"));
  }

  forwardOut(
    _sourceHost: string,
    _sourcePort: number,
    _targetHost: string,
    _targetPort: number,
    callback: (error: Error | undefined, stream?: EventEmitter) => void,
  ): void {
    this.forwardCallback = callback;
  }

  end(): void {
    this.ends += 1;
  }
}

class PendingSshClient extends EventEmitter {
  ends = 0;

  connect(): void {}

  end(): void {
    this.ends += 1;
  }
}

const run = async (): Promise<void> => {
  await runCase(
    "private SSH initialization gate opens only for the current retry",
    async () => {
      const token = "0123456789abcdef0123456789abcdef";
      const firstMarker = buildInitializationReadyMarker(token, 1);
      const secondMarker = buildInitializationReadyMarker(token, 2);
      const gate = new PrivateShellInitializationGate();
      const firstAttempt = gate.beginAttempt(firstMarker);

      assertEqual(
        gate.accept("private bootstrap prefix").kind,
        "suppressed",
        "bootstrap output must stay private before readiness",
      );
      const secondAttempt = gate.beginAttempt(secondMarker);
      assertEqual(
        await firstAttempt,
        false,
        "a newer retry must supersede the previous ready marker",
      );
      assertEqual(
        gate.accept(
          `late ${firstMarker}\r\ntrace ${secondMarker}\r\nprivate retry echo\r\n${secondMarker.slice(0, -3)}`,
        ).kind,
        "suppressed",
        "a stale marker or a traced current marker must not open the privacy gate",
      );

      const opened = gate.accept(
        `${secondMarker.slice(-3)}\r\nPS C:\\Users\\test> `,
      );
      assertEqual(
        opened.kind,
        "opened",
        "the current retry marker should open the gate",
      );
      assertCondition(
        opened.kind === "opened" &&
          opened.suppressedData.includes(firstMarker) &&
          opened.visibleData.includes("PS C:\\Users\\test>"),
        "the gate should retain private history while returning only post-marker terminal data",
      );
      assertEqual(
        await secondAttempt,
        true,
        "the current retry should resolve ready",
      );

      const visible = gate.accept("echo visible\r\n");
      assertCondition(
        visible.kind === "visible" &&
          visible.visibleData === "echo visible\r\n",
        "ordinary terminal output should pass through after readiness",
      );
    },
  );

  await runCase(
    "failed SSH initialization remains private after late shell output",
    async () => {
      const token = "fedcba9876543210fedcba9876543210";
      const marker = buildInitializationReadyMarker(token, 1);
      const gate = new PrivateShellInitializationGate();
      const attempt = gate.beginAttempt(marker);
      gate.accept("private bootstrap data");
      gate.fail();

      assertEqual(
        await attempt,
        false,
        "failure should settle the active attempt",
      );
      assertEqual(
        gate.accept(`${marker}\r\nprivate late payload`).kind,
        "suppressed",
        "late output must never turn a failed initialization into raw passthrough",
      );
    },
  );

  await runCase(
    "private SSH initialization gate accepts a split PowerShell OSC record only",
    async () => {
      const token = "fedcba9876543210fedcba9876543210";
      const readySequence = buildPowerShellInitializationReadySequence(
        token,
        3,
      );
      const gate = new PrivateShellInitializationGate();
      const attempt = gate.beginAttempt(readySequence);

      assertEqual(
        gate.accept(`private gyshell-init-ready;runtime=${token};attempt=3`)
          .kind,
        "suppressed",
        "a printable PowerShell readiness lookalike must remain private",
      );
      assertEqual(
        gate.accept(readySequence.slice(0, -1)).kind,
        "suppressed",
        "a split PowerShell readiness sequence must remain buffered",
      );
      const opened = gate.accept(`${readySequence.slice(-1)}PS C:\\> `);
      assertCondition(
        opened.kind === "opened" && opened.visibleData === "PS C:\\> ",
        "only the complete exact PowerShell OSC record should open the gate",
      );
      assertEqual(
        await attempt,
        true,
        "the exact PowerShell OSC should settle readiness",
      );
    },
  );

  await runCase(
    "SSH readiness is committed before the marker-only chunk is published",
    async () => {
      const backend = new SSHBackend() as any;
      const session = createSession({
        id: "marker-only",
        commandProtocolToken: "10101010101010101010101010101010",
      });
      session.remote.commandShellFamily = "powershell";
      session.sidecar.commandTrackingMode = "windows-powershell-sidecar";
      session.sidecar.promptMarkerPath = "C:/Temp/prompt.log";
      session.sidecar.commandRequestPath = "C:/Temp/request.b64";
      session.sidecar.commandOutputPath = "C:/Temp/output.txt";
      session.sidecar.bootstrapPath = "C:/Temp/bootstrap.ps1";
      session.sftp.channel = {};
      const stream = new EventEmitter() as any;
      session.shell.stream = stream;
      backend.sessions.live.set("marker-only", session);
      const marker = buildPowerShellInitializationReadySequence(
        session.commandProtocolToken,
        1,
      );
      const opened = session.initializationGate.beginAttempt(marker);
      const observedStates: string[] = [];
      const observedProtocolAvailability: boolean[] = [];

      backend.shellInitializer.acceptOutput(session, marker, () => {
        observedStates.push(session.initializationState);
        observedProtocolAvailability.push(
          session.commandProtocolAvailable === true,
        );
      });

      assertEqual(
        await opened,
        true,
        "the final marker chunk should open the gate",
      );
      assertEqual(
        session.initializationState,
        "ready",
        "marker-only readiness should not depend on a later shell chunk",
      );
      assertEqual(
        observedStates[0],
        "ready",
        "the first public event must observe the committed backend ready state",
      );
      assertEqual(
        observedProtocolAvailability[0],
        true,
        "the first public event must observe the committed command protocol state",
      );
    },
  );

  await runCase(
    "SSH PowerShell exposes its bootstrap-proven prompt baseline only after readiness",
    () => {
      const backend = new SSHBackend() as any;
      const session = createSession({
        id: "initial-prompt-baseline",
        commandProtocolToken: "13131313131313131313131313131313",
      });
      session.sidecar.commandTrackingMode = "windows-powershell-sidecar";
      backend.sessions.live.set("initial-prompt-baseline", session);

      assertEqual(
        backend.getInitialCommandTrackingToken("initial-prompt-baseline"),
        undefined,
        "an initializing shell must not expose an unproven prompt baseline",
      );
      session.initializationState = "ready";
      const token = backend.getInitialCommandTrackingToken(
        "initial-prompt-baseline",
      );
      assertCondition(
        token?.baselineSequence ===
          WINDOWS_POWERSHELL_INITIAL_PROMPT_SEQUENCE &&
          token.trackingScopeId === session.commandProtocolToken,
        "the ready sidecar should expose the exact runtime-scoped bootstrap prompt",
      );
    },
  );

  await runCase(
    "fatal SSH errors open one no-throw circuit and notify exit once",
    async () => {
      class FatalClient extends EventEmitter {
        destroys = 0;
        connects = 0;

        connect(): void {
          this.connects += 1;
        }
        end(): void {}
        destroy(): void {
          this.destroys += 1;
        }
      }

      const backend = new SSHBackend() as any;
      const client = new FatalClient();
      backend.routes.createSshClient = () => client;
      const terminalId = "fatal-circuit";
      await backend.spawn({
        type: "ssh",
        id: terminalId,
        title: "Fatal Circuit",
        cols: 80,
        rows: 24,
        host: "fatal.example.test",
        port: 22,
        username: "test",
        authMethod: "password",
        password: "secret",
      });

      const output: string[] = [];
      const statusErrors: string[] = [];
      let exits = 0;
      backend.onData(terminalId, (data: string) => {
        output.push(data);
        throw new Error("simulated downstream xterm failure");
      });
      backend.onStatus(terminalId, (event: { level: string; text: string }) => {
        if (event.level === "error") statusErrors.push(event.text);
        throw new Error("simulated downstream status failure");
      });
      backend.onExit(terminalId, () => {
        exits += 1;
      });

      assertCondition(
        client.listenerCount("error") > 0,
        "spawn should install its fatal transport listener before connecting",
      );
      assertCondition(
        (() => {
          try {
            client.emit(
              "error",
              new Error("Invalid state for operation setAuthTag"),
            );
            client.emit(
              "error",
              new Error("Invalid state for operation setAuthTag"),
            );
            return true;
          } catch {
            return false;
          }
        })(),
        "a terminal subscriber failure must never escape the ssh2 error listener",
      );
      assertEqual(
        client.destroys,
        1,
        "fatal transport should be destroyed once",
      );
      assertEqual(exits, 1, "fatal transport should emit one terminal exit");
      assertEqual(
        statusErrors.length,
        1,
        "repeated protocol errors should collapse into one status diagnostic",
      );
      assertCondition(
        statusErrors[0]?.includes("fatal transport error"),
        "the fatal diagnostic should be reported as connection status",
      );
      assertEqual(
        output.join("").includes("fatal transport error"),
        false,
        "connection diagnostics must never be emitted as terminal content",
      );
      await new Promise((resolve) => setTimeout(resolve, 70));
      assertEqual(
        client.connects,
        0,
        "a pre-connect fatal error must cancel the delayed connection pipeline",
      );
    },
  );

  await runCase(
    "late SSH subscribers receive output and exit state from a completed session",
    () => {
      const backend = new SSHBackend() as any;
      const session = createSession({ id: "late-ssh-runtime" });
      session.events.pendingData = "early SSH output\r\n";
      session.events.exitEmitted = true;
      session.events.exitCode = 23;
      backend.sessions.completed.set("late-ssh-runtime", session);
      const output: string[] = [];
      const exits: number[] = [];

      backend.onData("late-ssh-runtime", (data: string) => output.push(data));
      backend.onExit("late-ssh-runtime", (code: number) => exits.push(code));

      assertEqual(
        output.join(""),
        "early SSH output\r\n",
        "late SSH data subscribers should receive buffered session output",
      );
      assertEqual(
        exits[0],
        23,
        "late SSH exit subscribers should receive the completed exit code",
      );
    },
  );

  await runCase(
    "SSH initialization clear is emitted once across readiness callbacks",
    () => {
      const session = createSession();
      const emitted: string[] = [];
      const emit = (data: string) => emitted.push(data);

      session.emitInitializationClearOnce(emit);
      session.emitInitializationClearOnce(emit);

      assertEqual(
        emitted.join(""),
        SSH_INITIALIZATION_CLEAR_SEQUENCE,
        "repeated connection and shell readiness must not clear the screen twice",
      );
      assertEqual(
        emitted.length,
        1,
        "the initialization clear sequence must be a single event",
      );
    },
  );

  await runCase(
    "completed SSH sessions are evicted after their bounded retention window",
    async () => {
      const backend = new SSHBackend() as any;
      backend.sessions.completedRuntimeRetentionMs = 10;
      const session = createSession({ id: "expired-ssh-runtime" });
      backend.sessions.retainCompleted(session);
      assertCondition(
        backend.sessions.completed.has("expired-ssh-runtime"),
        "completed SSH session should remain addressable during retention",
      );

      await new Promise((resolve) => setTimeout(resolve, 30));
      assertCondition(
        !backend.sessions.completed.has("expired-ssh-runtime"),
        "completed SSH session should be removed after retention expires",
      );
    },
  );

  await runCase(
    "fatal SSH close cancels a ready-handler pipeline and closes late setup resources",
    async () => {
      class ReadyClient extends EventEmitter {
        destroys = 0;
        shellCalls = 0;

        connect(): void {
          queueMicrotask(() => this.emit("ready"));
        }
        destroy(): void {
          this.destroys += 1;
        }
        end(): void {}
        shell(): void {
          this.shellCalls += 1;
        }
      }

      const backend = new SSHBackend() as any;
      const client = new ReadyClient();
      backend.routes.createSshClient = () => client;
      let releaseSetup: () => void = () => {};
      const setupGate = new Promise<void>((resolve) => {
        releaseSetup = resolve;
      });
      let enteredSetup: () => void = () => {};
      const setupStarted = new Promise<void>((resolve) => {
        enteredSetup = resolve;
      });
      let lateServerCloses = 0;
      let osDetectionCalls = 0;

      const terminalId = "fatal-ready-pipeline";
      await backend.spawn({
        type: "ssh",
        id: terminalId,
        title: "Fatal Ready Pipeline",
        cols: 80,
        rows: 24,
        host: "fatal-ready.example.test",
        port: 22,
        username: "test",
        authMethod: "password",
        password: "secret",
      });
      const instance = backend.sessions.get(terminalId);
      instance.portForwards.open = async () => {
        enteredSetup();
        await setupGate;
        instance.portForwards.forwardServers.push({
          close: () => {
            lateServerCloses += 1;
          },
        });
      };
      instance.exec = async () => {
        osDetectionCalls += 1;
        return { stdout: "Linux", stderr: "", code: 0 };
      };
      await setupStarted;
      client.emit("error", new Error("Invalid state for operation setAuthTag"));
      releaseSetup();
      await Promise.resolve();
      await Promise.resolve();

      assertEqual(
        client.destroys,
        1,
        "fatal ready pipeline should destroy once",
      );
      assertEqual(
        lateServerCloses,
        1,
        "a forward server created after fatal cleanup must be closed immediately",
      );
      assertEqual(
        osDetectionCalls,
        0,
        "fatal setup must not continue into remote OS detection",
      );
      assertEqual(
        client.shellCalls,
        0,
        "fatal setup must never open a late interactive shell",
      );
    },
  );

  await runCase(
    "SSH initialization retries wait for each complete write and use a fresh marker",
    async () => {
      class DelayedShellStream extends EventEmitter {
        writes: string[] = [];
        writeInProgress = false;
        observedOverlap = false;
        launchCount = 0;

        write(
          input: string,
          callback?: (error?: Error | null) => void,
        ): boolean {
          if (this.writeInProgress) this.observedOverlap = true;
          this.writeInProgress = true;
          this.writes.push(input);
          const launchAttempt = input.match(
            /initialization_attempt=(\d+)/,
          )?.[1];
          setTimeout(() => {
            this.writeInProgress = false;
            callback?.(null);
            if (!launchAttempt) return;
            this.launchCount += 1;
            if (this.launchCount === 2) {
              const marker = buildInitializationReadyMarker(
                session.commandProtocolToken,
                Number(launchAttempt),
              );
              session.initializationGate.accept(`\r\n${marker}\r\n`);
              session.initializationState = "ready";
            }
          }, 5);
          return false;
        }
      }

      const backend = new SSHBackend() as any;
      const session = createSession({
        id: "retry-pty",
        commandProtocolToken: "11111111111111111111111111111111",
      });
      session.remote.commandShellFamily = "unix";
      session.unixBootstrap.remotePath =
        "/tmp/.gyshell-bootstrap-11111111111111111111111111111111.sh";
      const stream = new DelayedShellStream();
      session.shell.stream = stream;
      backend.sessions.live.set("retry-pty", session);
      backend.shellInitializer.waitForShellInitializationDelay = async () =>
        true;
      backend.shellInitializer.getShellInitRetryIntervalMs = () => 10;
      const emitted: string[] = [];
      session.events.statusCallbacks = new Set([
        (event: { text: string }) => emitted.push(event.text),
      ]);
      let exitCount = 0;

      await backend.shellInitializer.run(session, stream, () => {
        exitCount += 1;
      });

      assertEqual(
        stream.launchCount,
        2,
        "the second attempt should recover readiness",
      );
      assertEqual(
        stream.observedOverlap,
        false,
        "a retry must never be written before the previous PTY write callback",
      );
      assertEqual(
        exitCount,
        0,
        "a successful retry should keep the shell alive",
      );
      assertCondition(
        emitted.some((data) =>
          data.includes("Initialization timeout, retrying"),
        ),
        "a timed-out first attempt should report one public retry status",
      );
    },
  );

  await runCase(
    "PowerShell SSH retries use distinct non-rendering readiness records",
    async () => {
      const readyRecords: string[] = [];
      class PowerShellRetryStream extends EventEmitter {
        launchCount = 0;
        retryCount = 0;
        writes: string[] = [];

        write(
          input: string,
          callback?: (error?: Error | null) => void,
        ): boolean {
          this.writes.push(input);
          setTimeout(() => {
            callback?.(null);
            if (input.startsWith("launch-")) {
              this.launchCount += 1;
            } else if (input.startsWith("rearm-")) {
              this.retryCount += 1;
            } else {
              return;
            }
            if (this.launchCount + this.retryCount === 2) {
              session.initializationGate.accept(readyRecords[1]);
              session.initializationState = "ready";
            }
          }, 5);
          return false;
        }
      }

      const backend = new SSHBackend() as any;
      const session = createSession({
        id: "powershell-retry-pty",
        commandProtocolToken: "12121212121212121212121212121212",
      });
      session.remote.commandShellFamily = "powershell";
      session.sidecar.commandTrackingMode = "windows-powershell-sidecar";
      const stream = new PowerShellRetryStream();
      session.shell.stream = stream;
      backend.sessions.live.set("powershell-retry-pty", session);
      backend.shellInitializer.waitForShellInitializationDelay = async () =>
        true;
      backend.shellInitializer.getShellInitRetryIntervalMs = () => 10;
      session.sidecar.buildLaunchCommand = (readyRecord: string): string => {
        readyRecords.push(readyRecord);
        return `launch-${readyRecords.length}`;
      };
      session.sidecar.buildRetryCommand = (readyRecord: string): string => {
        readyRecords.push(readyRecord);
        return `rearm-${readyRecords.length}`;
      };

      await backend.shellInitializer.run(session, stream, () => {
        throw new Error("a successful PowerShell retry must not exit");
      });

      assertEqual(
        stream.launchCount,
        1,
        "a PowerShell readiness retry must not launch a nested -NoExit shell",
      );
      assertEqual(
        stream.retryCount,
        1,
        "the second PowerShell attempt should re-arm the initialized shell",
      );
      assertCondition(
        stream.writes.includes("\x03") && !stream.writes.includes("\x03\n\n"),
        "a PowerShell retry must interrupt without queuing newline prompts across -NoExit shells",
      );
      assertCondition(
        readyRecords.length === 2 &&
          readyRecords[0] !== readyRecords[1] &&
          readyRecords[0] ===
            buildPowerShellInitializationReadySequence(
              session.commandProtocolToken,
              1,
            ) &&
          readyRecords[1] ===
            buildPowerShellInitializationReadySequence(
              session.commandProtocolToken,
              2,
            ),
        "each PowerShell retry must have an exact attempt-scoped OSC readiness record",
      );
    },
  );

  await runCase(
    "PowerShell SSH retry re-arms an installed shell or reloads the staged bootstrap",
    async () => {
      const session = createSession({
        commandProtocolToken: "34343434343434343434343434343434",
      });
      session.sidecar.commandTrackingMode = "windows-powershell-sidecar";
      session.sidecar.bootstrapPath =
        "C:/Windows/Temp/GyShell/prompt-markers/bootstrap.ps1";
      const readySequence = buildPowerShellInitializationReadySequence(
        session.commandProtocolToken,
        2,
      );

      const command = session.sidecar.buildRetryCommand(
        readySequence,
      ) as string;
      const encodedReadySequence = Buffer.from(readySequence, "utf8").toString(
        "base64",
      );
      const encodedBootstrapPath = Buffer.from(
        "C:\\Windows\\Temp\\GyShell\\prompt-markers\\bootstrap.ps1",
        "utf8",
      ).toString("base64");
      assertCondition(
        command.includes(encodedReadySequence) &&
          command.includes(encodedBootstrapPath) &&
          command.includes(
            `$global:__gyshell_${session.commandProtocolToken}_bootstrap_installed`,
          ) &&
          command.includes(
            `$global:__gyshell_${session.commandProtocolToken}_pending_ready_sequence`,
          ) &&
          command.includes(
            `$global:__gyshell_${session.commandProtocolToken}_prompt_seq=0`,
          ) &&
          command.includes("Clear-Host;") &&
          command.includes(". $__gyshell_retry_bootstrap_path") &&
          !command.includes("-NoExit") &&
          !command.includes("-EncodedCommand"),
        "retry should clear an installed ConPTY screen and fall back to the staged script without nesting a shell",
      );
    },
  );

  await runCase("SSH initialization exhausts retries fail closed", async () => {
    class SilentShellStream extends EventEmitter {
      write(
        _input: string,
        callback?: (error?: Error | null) => void,
      ): boolean {
        callback?.(null);
        return true;
      }
    }

    const backend = new SSHBackend() as any;
    const session = createSession({
      id: "failed-pty",
      commandProtocolToken: "22222222222222222222222222222222",
    });
    session.remote.commandShellFamily = "unix";
    session.unixBootstrap.remotePath =
      "/tmp/.gyshell-bootstrap-22222222222222222222222222222222.sh";
    const stream = new SilentShellStream();
    session.shell.stream = stream;
    backend.sessions.live.set("failed-pty", session);
    backend.shellInitializer.waitForShellInitializationDelay = async () => true;
    backend.shellInitializer.getShellInitRetryIntervalMs = () => 1;
    let exitCount = 0;

    await backend.shellInitializer.run(session, stream, () => {
      exitCount += 1;
    });

    assertEqual(
      session.initializationState,
      "failed",
      "retry exhaustion should fail",
    );
    assertEqual(
      exitCount,
      1,
      "retry exhaustion should close the unusable runtime",
    );
    assertEqual(
      session.initializationGate.accept(
        `${buildInitializationReadyMarker(session.commandProtocolToken, 3)}\r\nprivate late output`,
      ).kind,
      "suppressed",
      "late bootstrap bytes must remain quarantined after retry exhaustion",
    );
  });

  await runCase(
    "peer transfer passes only active Unix SSH session descriptors",
    async () => {
      const backend = new SSHBackend() as any;
      const source = createSession({ id: "source-pty" });
      const target = createSession({ id: "target-pty" });
      source.remote.remoteOs = "unix";
      target.remote.remoteOs = "unix";
      source.observedHostKey = Buffer.from("source-host-key");
      target.observedHostKey = Buffer.from("target-host-key");
      source.sshConfig = {
        type: "ssh",
        id: "source",
        title: "Source",
        cols: 80,
        rows: 24,
        host: "source.example.test",
        port: 22,
        username: "source-user",
        authMethod: "password",
        password: "source-password",
      };
      target.sshConfig = {
        type: "ssh",
        id: "target",
        title: "Target",
        cols: 80,
        rows: 24,
        host: "target.example.test",
        port: 22,
        username: "target-user",
        authMethod: "password",
        password: "target-password",
      };
      backend.sessions.live.set("source-pty", source);
      backend.sessions.live.set("target-pty", target);

      let captured: any = null;
      backend.directFileTransfer.tryTransfer = async (request: any) => {
        captured = request;
        return { status: "transferred", transferredBytes: 99 };
      };
      const result = await backend.tryPeerFileTransfer(
        "source-pty",
        "/src/file.bin",
        "target-pty",
        "/dst/file.bin",
        { expectedBytes: 99 },
      );

      assertEqual(
        result.status,
        "transferred",
        "eligible sessions should reach direct service",
      );
      assertEqual(
        captured.sourceClient,
        source.client,
        "source client should come from active tab",
      );
      assertEqual(
        captured.targetClient,
        target.client,
        "target client should come from active tab",
      );
      assertCondition(
        captured.targetObservedHostKey.equals(target.observedHostKey),
        "target host pin should be the active session key",
      );
    },
  );

  await runCase(
    "peer transfer fails closed for Windows or unobserved host keys",
    async () => {
      const backend = new SSHBackend() as any;
      const source = createSession({ id: "source-pty" });
      const target = createSession({ id: "target-pty" });
      source.remote.remoteOs = "unix";
      target.remote.remoteOs = "windows";
      backend.sessions.live.set("source-pty", source);
      backend.sessions.live.set("target-pty", target);

      const windowsResult = await backend.tryPeerFileTransfer(
        "source-pty",
        "/src/file.bin",
        "target-pty",
        "C:/dst/file.bin",
        { expectedBytes: 99 },
      );
      assertEqual(
        windowsResult.status,
        "fallback",
        "Windows target should use relay",
      );
      assertEqual(
        (windowsResult as any).reason,
        "unsupported-os",
        "Windows fallback should be typed",
      );

      target.remote.remoteOs = "unix";
      const missingKeyResult = await backend.tryPeerFileTransfer(
        "source-pty",
        "/src/file.bin",
        "target-pty",
        "/dst/file.bin",
        { expectedBytes: 99 },
      );
      assertEqual(
        missingKeyResult.status,
        "fallback",
        "missing host key should use relay",
      );
      assertEqual(
        (missingKeyResult as any).reason,
        "missing-host-key",
        "missing host key fallback should be typed",
      );
    },
  );

  await runCase(
    "base ssh connect config enables protocol keepalive for direct connections",
    () => {
      const connectConfig = buildBaseConnectConfig({
        type: "ssh",
        id: "direct-keepalive",
        title: "Direct Keepalive",
        host: "example.test",
        port: 22,
        username: "tester",
        authMethod: "password",
        password: "secret",
        cols: 80,
        rows: 24,
      });

      assertEqual(
        connectConfig.keepaliveInterval,
        30_000,
        "direct SSH connections should send encrypted keepalive probes",
      );
      assertEqual(
        connectConfig.keepaliveCountMax,
        3,
        "direct SSH connections should keep ssh2's bounded keepalive failure threshold",
      );
      assertEqual(
        connectConfig.readyTimeout,
        20_000,
        "direct SSH connections should preserve the existing ready timeout",
      );
    },
  );

  await runCase(
    "base ssh connect config keeps protocol keepalive for tunneled jump connections",
    () => {
      const sock = new EventEmitter() as any;
      const connectConfig = buildBaseConnectConfig(
        {
          type: "ssh",
          id: "jump-keepalive",
          title: "Jump Keepalive",
          host: "jump.example.test",
          port: 2222,
          username: "jumper",
          authMethod: "privateKey",
          privateKey: "key",
          cols: 80,
          rows: 24,
        },
        sock,
      );

      assertEqual(
        connectConfig.keepaliveInterval,
        30_000,
        "jump SSH connections should send encrypted keepalive probes",
      );
      assertEqual(
        connectConfig.keepaliveCountMax,
        3,
        "jump SSH connections should keep ssh2's bounded keepalive failure threshold",
      );
      assertEqual(
        connectConfig.sock,
        sock,
        "jump SSH connections should preserve the tunnel socket",
      );
    },
  );

  await runCase(
    "direct key control route reuses jump ingress with a short timeout",
    async () => {
      const backend = new SSHBackend() as any;
      const socket = new EventEmitter();
      let capturedTimeout = 0;
      backend.routes.buildConnectSocketIfNeeded = async (
        _config: unknown,
        _emit: unknown,
        options: { readyTimeoutMs: number },
      ) => {
        capturedTimeout = options.readyTimeoutMs;
        return socket;
      };

      const result = await backend.routes.openDirectControlRouteSocket({
        type: "ssh",
        id: "private-endpoint",
        title: "Private Endpoint",
        host: "10.0.0.2",
        port: 22,
        username: "endpoint-user",
        authMethod: "privateKey",
        privateKey: "key",
        cols: 80,
        rows: 24,
        jumpHost: {
          type: "ssh",
          id: "jump",
          title: "Jump",
          host: "jump.example.test",
          port: 22,
          username: "jump-user",
          authMethod: "password",
          password: "secret",
          cols: 80,
          rows: 24,
        },
      });

      assertEqual(
        result,
        socket,
        "direct control should use the routed socket",
      );
      assertEqual(
        capturedTimeout,
        4_000,
        "direct control jump setup should use the short ready timeout",
      );
    },
  );

  await runCase(
    "cancelled direct control route destroys a late jump socket",
    async () => {
      const backend = new SSHBackend() as any;
      let resolveRoute!: (socket: unknown) => void;
      backend.routes.buildConnectSocketIfNeeded = () =>
        new Promise((resolve) => {
          resolveRoute = resolve;
        });
      const controller = new AbortController();
      const pending = backend.routes.openDirectControlRouteSocket(
        {
          type: "ssh",
          id: "private-endpoint",
          title: "Private Endpoint",
          host: "10.0.0.2",
          port: 22,
          username: "endpoint-user",
          authMethod: "privateKey",
          privateKey: "key",
          cols: 80,
          rows: 24,
        },
        controller.signal,
      );
      controller.abort();
      let caught: Error | null = null;
      try {
        await pending;
      } catch (error) {
        caught = error as Error;
      }
      assertEqual(caught?.name, "AbortError", "cancelled route should reject");

      let destroys = 0;
      resolveRoute({
        destroy: () => {
          destroys += 1;
        },
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      assertEqual(destroys, 1, "late route socket should be destroyed once");
    },
  );

  await runCase(
    "cancelled private-key executor connection rejects and closes the client",
    async () => {
      const backend = new SSHBackend() as any;
      const client = new EventEmitter() as EventEmitter & {
        connect: () => void;
        end: () => void;
      };
      let ends = 0;
      client.connect = () => undefined;
      client.end = () => {
        ends += 1;
      };
      backend.routes.createSshClient = () => client;
      const instance = createSession();
      instance.observedHostKey = Buffer.from("executor-host-key");
      instance.sshConfig = {
        type: "ssh",
        id: "executor",
        title: "Executor",
        host: "executor.example.test",
        port: 22,
        username: "executor-user",
        authMethod: "privateKey",
        privateKey: "private-key",
        cols: 80,
        rows: 24,
      };
      const controller = new AbortController();
      const pending = backend.routes.openAgentExecutorClient(
        instance,
        "/tmp/gyshell-test-agent.sock",
        controller.signal,
      );
      controller.abort();

      let caught: Error | null = null;
      try {
        await pending;
      } catch (error) {
        caught = error as Error;
      }
      assertEqual(
        caught?.name,
        "AbortError",
        "cancelled executor connection should reject",
      );
      assertCondition(ends >= 1, "cancelled executor client should close");
    },
  );

  await runCase(
    "executor client retains its error sink after a failed handshake settles",
    async () => {
      const backend = new SSHBackend() as any;
      const client = new PendingSshClient();
      backend.routes.createSshClient = () => client;
      const instance = createSession();
      instance.observedHostKey = Buffer.from("executor-host-key");
      instance.sshConfig = {
        type: "ssh",
        id: "executor-double-error",
        title: "Executor Double Error",
        host: "executor.example.test",
        port: 22,
        username: "executor-user",
        authMethod: "privateKey",
        privateKey: "private-key",
        cols: 80,
        rows: 24,
      };

      const pending = backend.routes.openAgentExecutorClient(
        instance,
        "/tmp/gyshell-test-agent.sock",
      );
      client.emit("error", new Error("simulated socket reset"));
      assertEqual(
        await pending,
        null,
        "the first executor error should settle as unavailable",
      );
      assertEqual(
        client.listenerCount("error"),
        1,
        "the executor error sink must survive settlement",
      );

      let secondError: Error | null = null;
      try {
        client.emit("error", new Error("Connection lost before handshake"));
      } catch (error) {
        secondError = error as Error;
      }
      assertEqual(
        secondError,
        null,
        "a second executor handshake error must remain handled",
      );
    },
  );

  await runCase(
    "jump client retains its error sink after route setup rejects",
    async () => {
      const backend = new SSHBackend() as any;
      const jumpClient = new PendingSshClient();
      backend.routes.createSshClient = () => jumpClient;
      const pending = backend.routes.buildConnectSocketIfNeeded(
        {
          type: "ssh",
          id: "private-endpoint-double-error",
          title: "Private Endpoint Double Error",
          host: "10.0.0.2",
          port: 22,
          username: "endpoint-user",
          authMethod: "password",
          password: "endpoint-secret",
          cols: 80,
          rows: 24,
          jumpHost: {
            type: "ssh",
            id: "jump-double-error",
            title: "Jump Double Error",
            host: "jump.example.test",
            port: 22,
            username: "jump-user",
            authMethod: "password",
            password: "jump-secret",
            cols: 80,
            rows: 24,
          },
        },
        () => {},
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
      jumpClient.emit("error", new Error("simulated socket reset"));

      let firstError: Error | null = null;
      try {
        await pending;
      } catch (error) {
        firstError = error as Error;
      }
      assertEqual(
        firstError?.message,
        "simulated socket reset",
        "the first jump error should reject route setup",
      );
      assertEqual(
        jumpClient.listenerCount("error"),
        1,
        "the jump error sink must survive settlement",
      );

      let secondError: Error | null = null;
      try {
        jumpClient.emit("error", new Error("Connection lost before handshake"));
      } catch (error) {
        secondError = error as Error;
      }
      assertEqual(
        secondError,
        null,
        "a second jump handshake error must remain handled",
      );
    },
  );

  await runCase(
    "jump forward timeout closes the route and any late stream",
    async () => {
      const backend = new SSHBackend() as any;
      const jumpClient = new StalledJumpClient();
      backend.routes.createSshClient = () => jumpClient;
      const startedAt = Date.now();
      let caught: Error | null = null;
      try {
        await backend.routes.buildConnectSocketIfNeeded(
          {
            type: "ssh",
            id: "private-endpoint",
            title: "Private Endpoint",
            host: "10.0.0.2",
            port: 22,
            username: "endpoint-user",
            authMethod: "password",
            password: "endpoint-secret",
            cols: 80,
            rows: 24,
            jumpHost: {
              type: "ssh",
              id: "jump",
              title: "Jump",
              host: "jump.example.test",
              port: 22,
              username: "jump-user",
              authMethod: "password",
              password: "jump-secret",
              cols: 80,
              rows: 24,
            },
          },
          () => {},
          { readyTimeoutMs: 50, forwardTimeoutMs: 20 },
        );
      } catch (error) {
        caught = error as Error;
      }

      assertCondition(!!caught, "stalled forward should reject");
      assertCondition(
        Date.now() - startedAt < 500,
        "stalled forward should respect its short deadline",
      );
      assertCondition(jumpClient.ends >= 1, "timeout should close jump client");

      let lateCloses = 0;
      const lateStream = new EventEmitter() as EventEmitter & {
        close: () => void;
      };
      lateStream.close = () => {
        lateCloses += 1;
      };
      jumpClient.forwardCallback?.(undefined, lateStream);
      assertEqual(lateCloses, 1, "late forward stream should close once");
    },
  );

  await runCase(
    "jump forward cancellation closes the underlying jump client",
    async () => {
      const backend = new SSHBackend() as any;
      const jumpClient = new StalledJumpClient();
      backend.routes.createSshClient = () => jumpClient;
      const controller = new AbortController();
      const pending = backend.routes.buildConnectSocketIfNeeded(
        {
          type: "ssh",
          id: "private-endpoint",
          title: "Private Endpoint",
          host: "10.0.0.2",
          port: 22,
          username: "endpoint-user",
          authMethod: "password",
          password: "endpoint-secret",
          cols: 80,
          rows: 24,
          jumpHost: {
            type: "ssh",
            id: "jump",
            title: "Jump",
            host: "jump.example.test",
            port: 22,
            username: "jump-user",
            authMethod: "password",
            password: "jump-secret",
            cols: 80,
            rows: 24,
          },
        },
        () => {},
        {
          signal: controller.signal,
          readyTimeoutMs: 1_000,
          forwardTimeoutMs: 1_000,
        },
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
      controller.abort();
      let caught: Error | null = null;
      try {
        await pending;
      } catch (error) {
        caught = error as Error;
      }

      assertEqual(
        caught?.name,
        "AbortError",
        "route cancellation should abort",
      );
      assertCondition(jumpClient.ends >= 1, "abort should close jump client");
    },
  );

  await runCase(
    "windows in-band fallback keeps the existing OSC prompt path for supported builds",
    async () => {
      const runtimeToken = "0123456789abcdef0123456789abcdef";
      const privatePrefix = `__gyshell_${runtimeToken}`;
      const encoded = buildInlineBootstrapEncodedCommand({
        commandTrackingMode: "shell-integration",
        commandProtocolToken: runtimeToken,
      });
      const decoded = Buffer.from(encoded, "base64").toString("utf16le");
      const readySequenceBase64 = Buffer.from(
        buildPowerShellInitializationReadySequence(runtimeToken),
        "utf8",
      ).toString("base64");

      assertCondition(
        decoded.includes(
          `[Console]::InputEncoding=$${privatePrefix}_utf8;[Console]::OutputEncoding=$${privatePrefix}_utf8;$OutputEncoding=$${privatePrefix}_utf8`,
        ),
        "modern Windows SSH shells must use UTF-8 for input, output, and native pipelines",
      );
      assertCondition(
        decoded.includes(`FromBase64String('${readySequenceBase64}')`) &&
          decoded.includes("[Console]::OpenStandardOutput()") &&
          decoded.includes(`${privatePrefix}_ready_stdout.Write(`),
        "the Windows SSH bootstrap must emit its runtime-scoped readiness record through raw stdout",
      );
      assertCondition(
        decoded.includes(
          `Write-Host -NoNewline "$([char]27)]1337;gyshell_${runtimeToken}_precmd;seq=$($global:${privatePrefix}_prompt_seq)$${privatePrefix}_ec_field;cwd_b64=$${privatePrefix}_cwd_b64;home_b64=$${privatePrefix}_home_b64$([char]7)"`,
        ),
        "windows init script should collision-harden the precmd marker and omit an untrustworthy exit code",
      );
      assertCondition(
        decoded.includes(
          `$${privatePrefix}_ok=$?;$${privatePrefix}_native=$LASTEXITCODE`,
        ) &&
          decoded.includes(
            `$${privatePrefix}_has_native_error=$${privatePrefix}_has_new_error -and (([string]$${privatePrefix}_error_ref.FullyQualifiedErrorId) -like 'NativeCommandError*')`,
          ) &&
          decoded.includes(
            `$${privatePrefix}_outcome_known=$true;$${privatePrefix}_ec=if($${privatePrefix}_ok){0}elseif($${privatePrefix}_has_native_error){$${privatePrefix}_outcome_known=$false;if($${privatePrefix}_native -is [int]){$${privatePrefix}_native}else{1}}elseif($${privatePrefix}_native -is [int] -and $${privatePrefix}_native -ne 0){$${privatePrefix}_outcome_known=$false;$${privatePrefix}_native}else{1}`,
          ) &&
          decoded.includes(
            `$${privatePrefix}_ec_field=if($${privatePrefix}_outcome_known){';ec='+$${privatePrefix}_ec}else{''}`,
          ),
        "modern prompt outcome logic should report native attribution and stale-native ambiguity conservatively",
      );
      assertCondition(
        decoded.includes(`$global:${privatePrefix}_prompt_seq`) &&
          !decoded.includes("$global:__gyshell_prompt_seq"),
        "windows init helper state should use the same private runtime namespace",
      );
      assertCondition(
        !decoded.includes("__GYSHELL_TASK_FINISH__::ec=$ec"),
        "windows init script should avoid visible finish markers that skew the rendered cursor position",
      );
      assertCondition(
        decoded.includes(
          ";\"PS $($PWD.Path)> \"} -Force -Options 'AllScope,ReadOnly'",
        ),
        "windows init script should keep visible prompt text separate and protect its managed hook",
      );
      assertCondition(
        !decoded.includes('return "$oscPS $($PWD.Path)> "'),
        "windows init script should not smuggle the OSC marker through the prompt return value",
      );
      assertCondition(
        !decoded.includes("\n"),
        "windows init script should stay minified to avoid slow cmd-shell echo during SSH bootstrap",
      );
    },
  );

  await runCase(
    "windows sidecar init script combines hidden stream capture with request-bound raw frames",
    async () => {
      const encoded = buildInlineBootstrapEncodedCommand({
        commandTrackingMode: "windows-powershell-sidecar",
        promptMarkerPath:
          "C:/Windows/Temp/GyShell/prompt-markers/gyshell-prompt-ssh-1.log",
        commandRequestPath:
          "C:/Windows/Temp/GyShell/prompt-markers/exec-request.b64",
        commandOutputPath:
          "C:/Windows/Temp/GyShell/prompt-markers/exec-output.txt",
      });
      const decoded = Buffer.from(encoded, "base64").toString("utf16le");

      assertCondition(
        decoded.includes(
          "[Console]::InputEncoding=$__gyshell_utf8;[Console]::OutputEncoding=$__gyshell_utf8;$OutputEncoding=$__gyshell_utf8",
        ),
        "Windows SSH sidecars must share the UTF-8 console contract",
      );
      assertCondition(
        decoded.includes(
          "[IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($global:__gyshell_marker_path))|Out-Null",
        ),
        "sidecar init should ensure the temp marker directory exists before writing the hidden file",
      );
      assertCondition(
        decoded.includes(
          "[IO.File]::WriteAllText($global:__gyshell_marker_path,'',$__gyshell_utf8)",
        ),
        "sidecar init should truncate the hidden marker file before first prompt",
      );
      assertCondition(
        decoded.includes(
          "[IO.File]::AppendAllText($global:__gyshell_marker_path,$__line+[Environment]::NewLine,$__gyshell_utf8)",
        ),
        "sidecar init should journal prompt states so a later unrelated prompt cannot erase a matching completion",
      );
      const promptDefinitionIndex = decoded.indexOf(
        "Set-Item -Path Function:\\Global:prompt",
      );
      const promptJournalIndex = decoded.indexOf(
        "[IO.File]::AppendAllText($global:__gyshell_marker_path",
        promptDefinitionIndex,
      );
      const promptReadyWriteIndex = decoded.indexOf(
        "$__gyshell_ready_stdout.Write(",
        promptJournalIndex,
      );
      const promptReturnIndex = decoded.indexOf(
        "'PS '+$PWD.Path+'> '",
        promptReadyWriteIndex,
      );
      assertCondition(
        promptDefinitionIndex >= 0 &&
          promptJournalIndex > promptDefinitionIndex &&
          promptReadyWriteIndex > promptJournalIndex &&
          promptReturnIndex > promptReadyWriteIndex &&
          (decoded.match(/\$__gyshell_ready_stdout\.Write\(/g) || []).length ===
            1 &&
          !decoded.includes("prompt|Out-Null") &&
          decoded.endsWith(";Clear-Host"),
        "sidecar readiness must be emitted by the first naturally rendered, journaled prompt",
      );
      assertCondition(
        decoded.includes("Set-Item -Path Function:\\Global:prompt") &&
          decoded.includes("-Options 'AllScope,ReadOnly'"),
        "the sidecar should protect its managed prompt from accidental replacement",
      );
      const submissionRuntimeToken = "abcdef0123456789abcdef0123456789";
      const submissionDecoded = Buffer.from(
        buildInlineBootstrapEncodedCommand({
          commandTrackingMode: "windows-powershell-sidecar",
          promptMarkerPath:
            "C:/Windows/Temp/GyShell/prompt-markers/submission-prompt.log",
          commandRequestPath:
            "C:/Windows/Temp/GyShell/prompt-markers/submission-request.b64",
          commandOutputPath:
            "C:/Windows/Temp/GyShell/prompt-markers/submission-output.txt",
          commandProtocolToken: submissionRuntimeToken,
        }),
        "base64",
      ).toString("utf16le");
      assertCondition(
        submissionDecoded.includes(
          "Register-EngineEvent -SourceIdentifier PowerShell.OnIdle",
        ) &&
          submissionDecoded.includes(
            `gyshell_${submissionRuntimeToken}_inputidle;seq=`,
          ) &&
          submissionDecoded.includes(";rev='+") &&
          submissionDecoded.includes("nonce=manual_input_drained") &&
          submissionDecoded.includes("input_revision_path") &&
          submissionDecoded.includes("PSConsoleReadLine]::GetBufferState") &&
          !submissionDecoded.includes("Set-PSReadLineKeyHandler") &&
          submissionDecoded.includes(
            "Set-PSReadLineOption -AddToHistoryHandler",
          ) &&
          submissionDecoded.includes(
            "Microsoft.PowerShell.Core\\Get-History -ErrorAction SilentlyContinue",
          ) &&
          submissionDecoded.includes(".CommandLine -ceq $global:") &&
          submissionDecoded.includes(
            "Microsoft.PowerShell.Core\\Clear-History -Id ([long[]]$",
          ) &&
          !submissionDecoded.includes("Remove-History") &&
          submissionDecoded.includes("catch{};[Console]::Clear()"),
        "the runtime-authenticated sidecar should publish input-idle state while excluding its trigger from history and redraw",
      );
      assertCondition(
        decoded.includes(
          "[IO.File]::WriteAllText($global:__gyshell_request_path,'',$__gyshell_utf8)",
        ),
        "sidecar init should initialize the hidden command request file for prompt-file dispatch",
      );
      assertCondition(
        decoded.includes(
          "[IO.File]::WriteAllText($global:__gyshell_output_path,'',$__gyshell_utf8)",
        ),
        "sidecar init should initialize the hidden command output file for prompt-file dispatch",
      );
      assertCondition(
        (
          decoded.match(
            /\[scriptblock\]::Create\(\$__gyshell_instrumented_cmd\)/g,
          ) || []
        ).length === 1,
        "sidecar init must contain exactly one user-command invocation",
      );
      assertCondition(
        decoded.includes("$Host.UI.RawUI.BufferSize.Width") &&
          decoded.includes(
            "Out-String -Stream -Width $__gyshell_format_width -ErrorAction Stop",
          ) &&
          !decoded.includes("Out-String -Stream -Width 2147483647") &&
          decoded.includes(
            `$global:__gyshell_output_max_bytes=[int64]${COMMAND_CAPTURE_MAX_UTF8_BYTES}`,
          ) &&
          decoded.includes(
            "$global:__gyshell_output_observed=[int64]$global:__gyshell_output_observed+[int64]$__gyshell_bytes.Length;if($global:__gyshell_output_truncated){return}",
          ) &&
          decoded.includes(
            "catch{$global:__gyshell_output_capture_failed=$true}",
          ),
        "sidecar output should use a bounded live terminal width and separate capture failure from retention",
      );
      assertCondition(
        decoded.includes(
          "Set-Variable -Scope Global -Name '__GyShell_InternalRecordOutcome'",
        ) &&
          decoded.includes(
            ";& $global:__GyShell_InternalRecordOutcome ([bool]$?)",
          ) &&
          decoded.includes(
            "$__GyShell_InternalUserCommandBlock=[scriptblock]::Create(",
          ) &&
          decoded.includes("[Management.Automation.ParseException]::new(") &&
          decoded.includes("$null=$Error.Insert(0,$__gyshell_parse_record)") &&
          !decoded.includes("throw $__gyshell_parse_errors[0]") &&
          decoded.includes("$global:__gyshell_user_outcome_sampled=$true") &&
          !decoded.includes(
            "if($_ -is [Management.Automation.ErrorRecord]){[string]$_}else{$_}",
          ) &&
          decoded.includes(
            "$__gyshell_safe_error=[Management.Automation.ErrorRecord]::new(",
          ) &&
          decoded.includes(
            "$__gyshell_safe_error.ErrorDetails=$_.ErrorDetails",
          ) &&
          decoded.includes(
            "$global:__gyshell_user_exception | Microsoft.PowerShell.Core\\ForEach-Object {",
          ),
        "sidecar status sampling must preserve safe structured error details without private invocation metadata",
      );
      assertCondition(
        decoded.includes(
          "[Management.Automation.Language.Parser]::ParseInput($__gyshell_cmd",
        ) &&
          decoded.indexOf(
            "[Management.Automation.Language.Parser]::ParseInput($__gyshell_cmd",
          ) <
            decoded.indexOf(
              "[scriptblock]::Create($__gyshell_instrumented_cmd)",
            ),
        "sidecar init must reject malformed source before applying ordinary or named-block instrumentation",
      );
      assertCondition(
        decoded.includes(
          "@('DynamicParamBlock','BeginBlock','ProcessBlock','EndBlock','CleanBlock')",
        ) && decoded.includes("$__gyshell_named_block.Extent.EndOffset-1"),
        "named-block scripts must receive their outcome probe inside the last executed block",
      );
      assertCondition(
        decoded.includes(
          "$__has_native_error=$__has_new_error -and (([string]$__error_ref.FullyQualifiedErrorId) -like 'NativeCommandError*')",
        ) &&
          decoded.includes(
            "$__returned_without_sample=$__gyshell_has_request -and -not $global:__gyshell_user_outcome_sampled -and -not $__user_threw",
          ) &&
          decoded.includes(
            "if($__returned_without_sample){$__outcome_known=$false;1}elseif($__ok){0}elseif($__user_threw){1}elseif($__has_native_error){$__outcome_known=$false;",
          ) &&
          decoded.includes(
            "elseif($__native -is [int] -and $__native -ne 0){$__outcome_known=$false;$__native}else{1}",
          ) &&
          decoded.includes(
            "$global:__gyshell_user_ok=$false;$global:__gyshell_user_native=$LASTEXITCODE",
          ) &&
          !decoded.includes("$global:__gyshell_user_ok=$?"),
        "only sampled non-native status should remain exact while native attribution and unsampled control flow are reported conservatively",
      );
      assertCondition(
        decoded.includes(
          "__gyshell_emit_raw_boundary 'preexec' $__gyshell_request_id",
        ) &&
          decoded.includes(
            "__gyshell_emit_raw_boundary 'preend' $__gyshell_request_id",
          ) &&
          decoded.includes(
            "finally{__gyshell_emit_raw_boundary 'preend' $__gyshell_request_id}",
          ) &&
          decoded.includes("nonce=00000000000000000000000000000000"),
        "sidecar dispatch should close raw console framing in finally and synchronize away the dispatcher echo before the real request boundary",
      );
      assertCondition(
        decoded.includes("';request_id='") &&
          decoded.includes("';outcome_known='") &&
          decoded.includes("';output_bytes='") &&
          decoded.includes("';retained_bytes='") &&
          decoded.includes("';output_truncated='") &&
          decoded.includes("';output_capture_failed='"),
        "sidecar prompt markers should publish request identity and verifiable output metadata",
      );
      assertCondition(
        decoded.includes(
          "$__gyshell_request_raw.Substring(33,1) -match '^[pc]$'",
        ) &&
          decoded.includes(
            "$global:__gyshell_completed_request_kind=$__gyshell_request_kind",
          ) &&
          decoded.includes(
            "if(-not $__gyshell_has_request -or $__gyshell_request_kind -eq 'c')",
          ) &&
          decoded.includes("$global:__gyshell_logical_user_ok=[bool]$__ok") &&
          decoded.includes(
            "Write-Error 'GyShell status restoration sentinel' -ErrorAction Ignore",
          ),
        "request roles must preserve the logical PowerShell status restored for a real user request",
      );
      assertCondition(
        !decoded.includes("__gyshell_should_native_fallback") &&
          !decoded.includes("cmd.exe /q /d /s /c") &&
          !decoded.includes("$__gyshell_capture_path") &&
          !decoded.includes(
            "Get-Content -LiteralPath $__gyshell_capture_path -Raw",
          ),
        "sidecar init must not replay commands or create an unbounded intermediate capture",
      );
      assertCondition(
        decoded.includes("$global:__gyshell_last_error_count=@($Error).Count"),
        "sidecar init should track PowerShell error state without mutating LASTEXITCODE",
      );
      assertCondition(
        !decoded.includes("$global:LASTEXITCODE=0"),
        "sidecar init should preserve the user-visible LASTEXITCODE variable",
      );
      assertCondition(
        !decoded.includes("__GYSHELL_TASK_FINISH__::ec=$ec"),
        "sidecar init should not emit the visible task-finish marker in the terminal stream",
      );
      assertCondition(
        decoded.includes("'PS '+$PWD.Path+'> '"),
        "sidecar init should preserve the standard PowerShell prompt text",
      );
    },
  );

  await runCase(
    "unix SSH integration declares whether command boundaries were installed",
    () => {
      const runtimeToken = "0123456789abcdef0123456789abcdef";
      const script = buildUnixShellIntegrationScript(runtimeToken);

      assertCondition(
        script.includes("__GYSHELL_COMMAND_PROTOCOL__="),
        "the hidden bootstrap should report command protocol capability before readiness",
      );
      assertCondition(
        script.includes(`__gyshell_${runtimeToken}_command_protocol=verified`),
        "bash and zsh branches should declare verified boundaries in a private namespace",
      );
      assertCondition(
        script.includes(`gyshell_${runtimeToken}_preexec`) &&
          script.includes(`__gyshell_${runtimeToken}_command_seq`),
        "SSH markers and hook state should share the runtime-derived namespace",
      );
      assertCondition(
        !script.includes("__gyshell_command_seq") &&
          !script.includes("gyshell_precmd()"),
        "tokenized SSH scripts must not retain public fixed state or hook names",
      );
      assertCondition(
        script.includes(`__gyshell_${runtimeToken}_precmd_begin`) &&
          script.includes(`__gyshell_${runtimeToken}_prompt_commands=()`) &&
          script.includes(
            `PROMPT_COMMAND=(__gyshell_${runtimeToken}_precmd_begin "\${__gyshell_${runtimeToken}_prompt_commands[@]}" __gyshell_${runtimeToken}_precmd)`,
          ),
        "SSH Bash integration must deduplicate and bracket existing prompt hooks",
      );
      assertCondition(
        script.includes(
          `typeset -gi __gyshell_${runtimeToken}_command_exit=0`,
        ) &&
          script.includes(
            `__gyshell_${runtimeToken}_precmd_begin() { local prior=$?;`,
          ) &&
          script.includes(
            `if [ "\${__gyshell_${runtimeToken}_dispatch_completion_ready-0}" != 1 ]; then if [ "\${__gyshell_${runtimeToken}_dispatch_interrupted-0}" = 1 ]; then prior=130; fi; __gyshell_${runtimeToken}_command_exit=$prior; fi;`,
          ) &&
          script.includes(`gyshell_${runtimeToken}_preend;seq=%s;nonce=%s`) &&
          script.includes(
            `precmd_functions=(__gyshell_${runtimeToken}_precmd_begin \${precmd_functions:#__gyshell_${runtimeToken}_precmd_begin})`,
          ) &&
          script.includes(
            `precmd_functions=(\${precmd_functions:#__gyshell_${runtimeToken}_precmd} __gyshell_${runtimeToken}_precmd)`,
          ),
        "SSH zsh integration must freeze the exit code first and publish its marker last",
      );
      assertCondition(
        script.includes("unsupported"),
        "other remote shells should explicitly fail closed",
      );
    },
  );

  await runCase(
    "staged Unix SSH initialization reuses one bounded source command for every retry",
    () => {
      const runtimeToken = "abcdef0123456789abcdef0123456789";
      const session = createSession({ commandProtocolToken: runtimeToken });
      const tempDirectory = mkdtempSync(
        join(tmpdir(), "gyshell-staged-bootstrap-"),
      );
      session.unixBootstrap.remotePath = join(
        tempDirectory,
        `.gyshell-bootstrap-${runtimeToken}.sh`,
      );

      const launchCommand = session.unixBootstrap.buildLaunchCommand(
        1,
      ) as string;
      const retryCommand = session.unixBootstrap.buildLaunchCommand(
        2,
      ) as string;
      const script = buildUnixShellIntegrationScript(runtimeToken);
      const attemptMarker = buildInitializationReadyMarker(runtimeToken, 1);
      const retryMarker = buildInitializationReadyMarker(runtimeToken, 2);

      assertCondition(
        launchCommand.length < 256 &&
          launchCommand.includes("initialization_attempt=1") &&
          launchCommand.includes(session.unixBootstrap.remotePath) &&
          !launchCommand.includes("base64") &&
          !launchCommand.includes("__GYSHELL_READY__"),
        "the interactive PTY should receive only a bounded source command without its completion marker",
      );
      assertCondition(
        retryCommand.includes("initialization_attempt=2") &&
          retryCommand.includes(session.unixBootstrap.remotePath) &&
          !retryCommand.includes("base64") &&
          !retryCommand.includes("__GYSHELL_READY__"),
        "a timed-out staged bootstrap should reuse the same bounded private source file",
      );
      assertCondition(
        script.includes(buildInitializationReadyMarker(runtimeToken)) &&
          !script.includes(attemptMarker),
        "the staged script should compose readiness from a runtime marker and the active attempt number",
      );
      try {
        writeFileSync(session.unixBootstrap.remotePath, `${script}\n`, {
          mode: 0o600,
        });
        const result = spawnSync("/bin/bash", ["--noprofile", "--norc"], {
          input: launchCommand,
          encoding: "utf8",
        });
        assertCondition(
          result.status === 0 && result.stdout.includes(attemptMarker),
          `a real Bash process should source the staged script and emit exactly the attempt marker: ${result.stderr}`,
        );
        const retryResult = spawnSync("/bin/bash", ["--noprofile", "--norc"], {
          input: retryCommand,
          encoding: "utf8",
        });
        assertCondition(
          retryResult.status === 0 && retryResult.stdout.includes(retryMarker),
          `a real Bash process should source the staged retry and emit its attempt marker: ${retryResult.stderr}`,
        );
      } finally {
        rmSync(tempDirectory, { recursive: true, force: true });
      }
    },
  );

  await runCase(
    "Unix bootstrap staging is private at creation and cleans up a failed SFTP upload",
    async () => {
      const session = createSession({
        commandProtocolToken: "bcdef0123456789abcdef0123456789a",
      });
      let createMode: number | undefined;
      let unlinkedPath = "";
      let execFallbackUsed = false;
      session.sftp.channel = createFakeSftp({
        writeFile: async (
          _path: string,
          _content: Buffer,
          options?: { mode?: number },
        ) => {
          createMode = options?.mode;
          throw new Error("simulated partial upload");
        },
        unlink: async (remotePath: string) => {
          unlinkedPath = remotePath;
        },
      });
      session.exec = async () => {
        execFallbackUsed = true;
        return {
          stdout: `__GYSHELL_BOOTSTRAP_STAGED__:${session.commandProtocolToken}`,
          stderr: "",
        };
      };

      await session.unixBootstrap.stage();

      assertEqual(
        createMode,
        0o600,
        "the SFTP create request must make the private bootstrap owner-only immediately",
      );
      assertEqual(
        unlinkedPath,
        session.unixBootstrap.remotePath,
        "a partial SFTP bootstrap should be removed before falling back",
      );
      assertEqual(
        execFallbackUsed,
        true,
        "failed SFTP staging should retain the existing exec-channel fallback",
      );
    },
  );

  await runCase(
    "repeated SSH Bash integration preserves a failing command exit code",
    () => {
      const runtimeToken = "2123456789abcdef2123456789abcdef";
      const script = buildUnixShellIntegrationScript(runtimeToken);
      const beginHook = `__gyshell_${runtimeToken}_precmd_begin`;
      const endHook = `__gyshell_${runtimeToken}_precmd`;
      const result = spawnSync("/bin/bash", ["--noprofile", "--norc"], {
        input: [
          "PROMPT_COMMAND=':'",
          script,
          script,
          "trap - DEBUG",
          'printf "PROMPT_LINE=%s\\n" "$PROMPT_COMMAND"',
          "false",
          'eval "$PROMPT_COMMAND"',
        ].join("\n"),
        encoding: "utf8",
      });

      assertEqual(
        result.status,
        1,
        `the completed prompt hook should return the preserved failing status: ${result.stderr}`,
      );
      assertCondition(
        result.stdout.includes(`PROMPT_LINE=${beginHook}; :; ${endHook}`),
        "repeated injection must retain exactly one begin/end hook pair",
      );
      assertCondition(
        result.stdout.includes(";ec=1;"),
        "the first prompt hook must preserve false's exit status across reinjection",
      );
    },
  );

  await runCase(
    "SSH command shell detection is independent from the remote host OS",
    async () => {
      const unixPowerShell = createSession({
        commandProtocolToken: "0123456789abcdef0123456789abcdef",
      });
      unixPowerShell.remote.remoteOs = "unix";
      unixPowerShell.exec = async (command: string) => ({
        stdout: command.includes("$PSVersionTable")
          ? "__GYSHELL_SHELL_POWERSHELL__0123456789abcdef0123456789abcdef"
          : "",
        stderr: "",
      });

      assertEqual(
        await unixPowerShell.remote.detectCommandShellFamily(),
        "powershell",
        "a Unix host with a pwsh login shell must select PowerShell lifecycle semantics",
      );
      assertEqual(
        unixPowerShell.remote.powerShellExecutable,
        "pwsh",
        "Unix-hosted PowerShell must launch through pwsh",
      );
      assertEqual(
        unixPowerShell.remote.remoteOs,
        "unix",
        "shell detection must not alter Unix filesystem semantics",
      );

      const windowsBash = createSession({
        commandProtocolToken: "fedcba9876543210fedcba9876543210",
      });
      windowsBash.remote.remoteOs = "windows";
      windowsBash.exec = async (command: string) => ({
        stdout: command.includes("BASH_VERSION")
          ? "__GYSHELL_SHELL_UNIX__fedcba9876543210fedcba9876543210"
          : "",
        stderr: "",
      });
      assertEqual(
        await windowsBash.remote.detectCommandShellFamily(),
        "unix",
        "a Windows host with a Bash login shell must select Unix lifecycle semantics",
      );
      assertEqual(
        windowsBash.remote.remoteOs,
        "windows",
        "Unix shell detection must not alter Windows filesystem semantics",
      );
    },
  );

  await runCase(
    "Unix-hosted pwsh receives a Unix-path PowerShell sidecar",
    async () => {
      const session = createSession({
        commandProtocolToken: "1234567890abcdef1234567890abcdef",
      });
      session.remote.remoteOs = "unix";
      session.remote.commandShellFamily = "powershell";
      session.remote.powerShellExecutable = "pwsh";
      const invocations: string[] = [];
      session.exec = async (command: string) => {
        invocations.push(command);
        return invocations.length === 1
          ? {
              stdout: JSON.stringify({
                Version: "6.8.0",
                TempPath: "/tmp/",
                Arch: "x64",
                PSVersionMajor: 7,
              }),
              stderr: "",
            }
          : { stdout: "", stderr: "" };
      };
      session.sidecar.cleanupStaleWindowsPromptMarkers = async () => {};
      let uploadedPath = "";
      let uploadedBootstrap = "";
      session.sftp.channel = createFakeSftp({
        writeFile: async (remotePath: string, data: Buffer) => {
          uploadedPath = remotePath;
          uploadedBootstrap = data.toString("utf8");
        },
      });

      await session.sidecar.bootstrap();

      assertEqual(
        session.sidecar.commandTrackingMode,
        "windows-powershell-sidecar",
        "Unix pwsh should use the same exact sidecar lifecycle as Windows PowerShell",
      );
      assertCondition(
        session.sidecar.promptMarkerPath.startsWith("/tmp/GyShell/") &&
          session.sidecar.commandRequestPath.startsWith("/tmp/GyShell/") &&
          session.sidecar.commandOutputPath.startsWith("/tmp/GyShell/") &&
          uploadedPath.startsWith("/tmp/GyShell/"),
        "Unix pwsh sidecar paths must retain Unix separators",
      );
      assertCondition(
        invocations.every((command) => command.startsWith("pwsh ")),
        "every remote PowerShell helper must use pwsh on a Unix host",
      );
      const readySequence = buildPowerShellInitializationReadySequence(
        session.commandProtocolToken,
        2,
      );
      const launchCommand = session.sidecar.buildLaunchCommand(
        readySequence,
      ) as string;
      const loaderEncoded = launchCommand.split("-EncodedCommand ")[1] || "";
      const loader = Buffer.from(loaderEncoded, "base64").toString("utf16le");
      const encodedBootstrapPath =
        Array.from(loader.matchAll(/FromBase64String\('([^']+)'\)/g)).at(
          -1,
        )?.[1] || "";
      const decodedBootstrapPath = Buffer.from(
        encodedBootstrapPath,
        "base64",
      ).toString("utf8");
      assertCondition(
        launchCommand.startsWith("pwsh ") &&
          !launchCommand.includes("-ExecutionPolicy") &&
          decodedBootstrapPath.startsWith("/tmp/GyShell/prompt-markers/") &&
          !decodedBootstrapPath.includes("\\tmp\\GyShell"),
        "interactive Unix pwsh bootstrap must use pwsh and a native Unix path",
      );
      const encodedReadySequence = Buffer.from(readySequence, "utf8").toString(
        "base64",
      );
      assertCondition(
        loader.includes(encodedReadySequence) &&
          !uploadedBootstrap.includes(encodedReadySequence) &&
          uploadedBootstrap.includes(
            `__gyshell_${session.commandProtocolToken}_initialization_ready_marker`,
          ),
        "the reusable sidecar must read an attempt-scoped marker supplied by its encoded loader",
      );
    },
  );

  await runCase(
    "windows powershell prefers sidecar tracking whenever its private channel is available and falls back safely",
    async () => {
      const sidecarSession = createSession();
      sidecarSession.sftp.channel = {} as any;
      sidecarSession.sshConfig = { id: "ssh-2016" } as any;
      sidecarSession.systemInfo.value = { shell: "powershell.exe" };
      sidecarSession.sidecar.buildNumber = 14393;
      assertEqual(
        sidecarSession.sidecar.shouldUseWindowsPowerShellSidecar(),
        true,
        "downlevel Windows PowerShell should opt into the sidecar route",
      );
      sidecarSession.sidecar.commandTrackingMode = "windows-powershell-sidecar";
      sidecarSession.sidecar.promptMarkerPath = "C:/Temp/prompt.log";
      sidecarSession.sidecar.commandRequestPath = "C:/Temp/request.b64";
      sidecarSession.sidecar.commandOutputPath = "C:/Temp/output.txt";
      sidecarSession.sidecar.bootstrapPath = "C:/Temp/bootstrap.ps1";
      assertEqual(
        sidecarSession.sidecar.hasReliableCommandProtocol(),
        true,
        "sidecar mode should advertise exec_command only after every private channel exists",
      );

      const modernSession = createSession();
      modernSession.sftp.channel = {} as any;
      modernSession.sshConfig = { id: "ssh-2022" } as any;
      modernSession.systemInfo.value = { shell: "powershell.exe" };
      modernSession.sidecar.buildNumber = 17763;
      assertEqual(
        modernSession.sidecar.shouldUseWindowsPowerShellSidecar(),
        true,
        "modern Windows PowerShell should prefer exact sidecar capture when SFTP is available",
      );
      modernSession.sidecar.commandTrackingMode = "windows-powershell-sidecar";
      modernSession.sidecar.promptMarkerPath = "C:/Temp/modern-prompt.log";
      modernSession.sidecar.commandRequestPath = "C:/Temp/modern-request.b64";
      modernSession.sidecar.commandOutputPath = "C:/Temp/modern-output.txt";
      modernSession.sidecar.bootstrapPath = "C:/Temp/modern-bootstrap.ps1";
      assertEqual(
        modernSession.sidecar.hasReliableCommandProtocol(),
        true,
        "modern sidecar mode should be command-capable after all private paths are installed",
      );

      const modernFallbackSession = createSession();
      modernFallbackSession.systemInfo.value = { shell: "powershell.exe" };
      modernFallbackSession.sidecar.buildNumber = 17763;
      modernFallbackSession.sftp.openError = "unavailable";
      modernFallbackSession.sidecar.commandTrackingMode = "shell-integration";
      assertEqual(
        modernFallbackSession.sidecar.shouldUseWindowsPowerShellSidecar(),
        false,
        "a missing private channel should select the in-band fallback",
      );
      assertEqual(
        modernFallbackSession.sidecar.hasReliableCommandProtocol(),
        true,
        "a known modern build should retain the existing in-band command fallback",
      );

      const noSftpSession = createSession();
      noSftpSession.systemInfo.value = { shell: "powershell.exe" };
      noSftpSession.sidecar.buildNumber = 14393;
      noSftpSession.sftp.openError = "unavailable";
      noSftpSession.sidecar.commandTrackingMode = "shell-integration";
      assertEqual(
        noSftpSession.sidecar.shouldUseWindowsPowerShellSidecar(),
        false,
        "the sidecar route should stay disabled when the hidden marker channel is unavailable",
      );
      assertEqual(
        noSftpSession.sidecar.hasReliableCommandProtocol(),
        false,
        "downlevel Windows without SFTP must fail closed instead of advertising shell integration",
      );

      const unknownBuildSession = createSession();
      unknownBuildSession.sftp.channel = {} as any;
      unknownBuildSession.sidecar.commandTrackingMode =
        "windows-powershell-sidecar";
      unknownBuildSession.sidecar.promptMarkerPath =
        "C:/Temp/unknown-prompt.log";
      unknownBuildSession.sidecar.commandRequestPath =
        "C:/Temp/unknown-request.b64";
      unknownBuildSession.sidecar.commandOutputPath =
        "C:/Temp/unknown-output.txt";
      unknownBuildSession.sidecar.bootstrapPath =
        "C:/Temp/unknown-bootstrap.ps1";
      assertEqual(
        unknownBuildSession.sidecar.hasReliableCommandProtocol(),
        true,
        "a fully installed sidecar protocol should not depend on OS build detection",
      );
      unknownBuildSession.sidecar.commandTrackingMode = "shell-integration";
      assertEqual(
        unknownBuildSession.sidecar.hasReliableCommandProtocol(),
        false,
        "unknown Windows builds must not assume that the in-band fallback is available",
      );
    },
  );

  await runCase(
    "reconnected SSH runtimes receive distinct Windows sidecar paths",
    async () => {
      const uploaded = new Map<string, Buffer>();
      const sftp = createFakeSftp({
        writeFile: async (remotePath: string, data: Buffer) => {
          uploaded.set(remotePath, data);
        },
      });
      const first = createSession({
        commandProtocolToken: "0123456789abcdef0123456789abcdef",
      });
      const second = createSession({
        commandProtocolToken: "fedcba9876543210fedcba9876543210",
      });
      first.sftp.channel = second.sftp.channel = sftp;
      first.sidecar.cleanupStaleWindowsPromptMarkers =
        second.sidecar.cleanupStaleWindowsPromptMarkers = async () => {};
      first.exec = second.exec = async () => ({
        stdout: JSON.stringify({
          Version: "10.0.14393.0",
          TempPath: "C:/Windows/Temp",
          Arch: "x64",
          CSName: "host",
        }),
        stderr: "",
      });
      first.sshConfig = second.sshConfig = { id: "stable-public-id" } as any;

      await first.sidecar.bootstrap();
      await second.sidecar.bootstrap();

      assertCondition(
        first.sidecar.commandRequestPath.includes(first.commandProtocolToken) &&
          second.sidecar.commandRequestPath.includes(
            second.commandProtocolToken,
          ),
        "each request path should be scoped by the random runtime protocol token",
      );
      assertCondition(
        first.sidecar.commandRequestPath !==
          second.sidecar.commandRequestPath &&
          first.sidecar.promptMarkerPath !== second.sidecar.promptMarkerPath &&
          first.sidecar.commandOutputPath !==
            second.sidecar.commandOutputPath &&
          first.sidecar.bootstrapPath !== second.sidecar.bootstrapPath,
        "a reconnect must never reuse marker, request, output, or bootstrap files from the abandoned runtime",
      );
      const firstBootstrap = uploaded.get(first.sidecar.bootstrapPath);
      assertCondition(
        firstBootstrap
          ?.subarray(0, 3)
          .equals(Buffer.from([0xef, 0xbb, 0xbf])) &&
          firstBootstrap
            .subarray(3)
            .toString("utf8")
            .includes(`gyshell_${first.commandProtocolToken}_preexec`),
        "bootstrap should be uploaded as BOM-tagged UTF-8 and scoped to the runtime token",
      );
      const readySequence = buildPowerShellInitializationReadySequence(
        first.commandProtocolToken,
        1,
      );
      const launchCommand = first.sidecar.buildLaunchCommand(
        readySequence,
      ) as string;
      const loaderEncoded = launchCommand.split("-EncodedCommand ")[1] || "";
      const loader = Buffer.from(loaderEncoded, "base64").toString("utf16le");
      const encodedReadySequence = Buffer.from(readySequence, "utf8").toString(
        "base64",
      );
      assertCondition(
        launchCommand.length < 8_191 &&
          launchCommand.includes("-ExecutionPolicy Bypass") &&
          loader.includes("[Convert]::FromBase64String") &&
          loader.includes(". $__gyshell_bootstrap_path") &&
          loader.includes(encodedReadySequence) &&
          !loader.includes("Out-String -Stream"),
        "SSH startup should pass cmd.exe a short path loader, never the full sidecar program",
      );
    },
  );

  await runCase(
    "prepareCommandTracking rejects cached marker state when the live read and reset both fail",
    async () => {
      const backend = new SSHBackend() as any;
      const session = createSession({ id: "pty-prepare-fallback" });
      session.sidecar.commandTrackingMode = "windows-powershell-sidecar";
      session.sidecar.promptMarkerState = { sequence: 7, exitCode: 0 };
      session.sidecar.commandRequestPath =
        "C:/Windows/Temp/GyShell/prompt-markers/exec-request.b64";
      backend.sessions.live.set("pty-prepare-fallback", session);
      session.tracking.refreshPromptMarkerState = async () => {
        throw new Error("temporary sftp failure");
      };
      session.sidecar.resetPromptMarker = async () => false;

      const outcome = await Promise.allSettled([
        backend.prepareCommandTracking("pty-prepare-fallback"),
      ]);

      assertEqual(
        outcome[0]?.status,
        "rejected",
        "cached state must never authorize dispatch when no live baseline can be established",
      );
    },
  );

  await runCase(
    "prepareCommandTracking resets an unreadable marker before using sequence zero",
    async () => {
      const backend = new SSHBackend() as any;
      const session = createSession({ id: "pty-await-fresh" });
      session.sidecar.commandTrackingMode = "windows-powershell-sidecar";
      session.sidecar.commandRequestPath =
        "C:/Windows/Temp/GyShell/prompt-markers/exec-request.b64";
      session.sidecar.commandOutputPath =
        "C:/Windows/Temp/GyShell/prompt-markers/exec-output.txt";
      backend.sessions.live.set("pty-await-fresh", session);
      session.tracking.refreshPromptMarkerState = async () => {
        throw new Error("temporary sftp failure");
      };
      session.sidecar.resetPromptMarker = async () => true;

      const token = await backend.prepareCommandTracking("pty-await-fresh");

      assertEqual(
        token?.baselineSequence,
        0,
        "missing marker baselines should start from sequence zero",
      );
      assertEqual(
        token?.awaitingInitialFreshMarker,
        undefined,
        "a successful reset should not need a cross-machine wall-clock freshness mode",
      );
      assertEqual(
        token?.dispatchMode,
        "prompt-file",
        "sidecar SSH tokens should opt into prompt-file dispatch",
      );
      assertEqual(
        token?.displayMode,
        "synthetic-transcript",
        "downlevel SSH prompt-file dispatch should opt into synthetic transcript rendering",
      );
      assertEqual(
        token?.commandOutputPath,
        session.sidecar.commandOutputPath,
        "downlevel SSH prompt-file dispatch should carry the hidden output file path",
      );
    },
  );

  await runCase(
    "prepareCommandTracking bounds a readable SSH marker journal after taking its baseline",
    async () => {
      const backend = new SSHBackend() as any;
      const session = createSession({ id: "pty-readable-journal" });
      session.sidecar.commandTrackingMode = "windows-powershell-sidecar";
      session.sidecar.commandRequestPath =
        "C:/Windows/Temp/GyShell/prompt-markers/request.b64";
      backend.sessions.live.set("pty-readable-journal", session);
      session.tracking.refreshPromptMarkerState = async () => ({
        sequence: 7,
        exitCode: 0,
      });
      let resetCount = 0;
      session.sidecar.resetPromptMarker = async () => {
        resetCount += 1;
        return true;
      };

      const token = await backend.prepareCommandTracking(
        "pty-readable-journal",
      );

      assertEqual(
        token?.baselineSequence,
        7,
        "preparation should keep the live monotonic sequence",
      );
      assertEqual(
        resetCount,
        1,
        "every command should truncate the append-only journal after reading it",
      );
    },
  );

  await runCase(
    "prepareCommandTracking clears the remote marker file when no baseline could be read",
    async () => {
      const backend = new SSHBackend() as any;
      const session = createSession({ id: "pty-reset-marker" });
      session.sidecar.commandTrackingMode = "windows-powershell-sidecar";
      session.sidecar.promptMarkerPath =
        "C:/Windows/Temp/GyShell/prompt-markers/gyshell-prompt-ssh-reset.log";
      backend.sessions.live.set("pty-reset-marker", session);
      session.tracking.refreshPromptMarkerState = async () => null;
      session.sidecar.resetPromptMarker = async function (this: unknown) {
        assertEqual(
          this,
          session.sidecar,
          "prepare should reset the marker file on the active SSH session",
        );
        return true;
      };

      const token = await backend.prepareCommandTracking("pty-reset-marker");

      assertEqual(
        token?.baselineSequence,
        0,
        "marker resets should restart the sequence baseline",
      );
      assertEqual(
        token?.awaitingInitialFreshMarker,
        undefined,
        "successful marker resets should avoid the legacy fresh-marker wait path",
      );
    },
  );

  await runCase(
    "pollCommandTracking falls back to exec-based marker reads when SFTP marker reads fail",
    async () => {
      const backend = new SSHBackend() as any;
      const session = createSession({
        id: "pty-poll-fallback",
        client: {} as any,
      });
      session.sidecar.commandTrackingMode = "windows-powershell-sidecar";
      session.sidecar.commandOutputPath =
        "C:/Windows/Temp/GyShell/prompt-markers/exec-output.txt";
      backend.sessions.live.set("pty-poll-fallback", session);
      session.tracking.reader.readPromptMarkerState = async () => {
        throw Object.assign(new Error("sftp channel reset"), { code: "EIO" });
      };
      session.tracking.reader.readPromptMarkerStateViaExec = async () => ({
        sequence: 5,
        exitCode: 0,
        outputObservedUtf8Bytes: 33554432,
        outputRetainedUtf8Bytes: 17,
        outputTruncated: true,
        cwd: "C:/Windows",
        homeDir: "C:/Users/Administrator",
      });
      session.tracking.reader.readCommandOutputViaExec = async () => ({
        text: "fallback-output\r\n",
        observedUtf8Bytes: 17,
        truncated: false,
      });

      const update = await backend.pollCommandTracking("pty-poll-fallback", {
        mode: "windows-powershell-sidecar",
        baselineSequence: 4,
        commandOutputPath: session.sidecar.commandOutputPath,
      });

      assertEqual(
        update?.sequence,
        5,
        "poll should still complete through the exec fallback path",
      );
      assertEqual(
        update?.cwd,
        "C:/Windows",
        "poll fallback should preserve cwd updates",
      );
      assertEqual(
        update?.output,
        "fallback-output\r\n",
        "poll fallback should also recover the hidden rendered output",
      );
      assertEqual(
        update?.outputObservedUtf8Bytes,
        33554432,
        "poll fallback should prefer the generator-observed byte count over the retained file size",
      );
      assertEqual(
        update?.outputTruncated,
        true,
        "poll fallback should propagate generator-side truncation",
      );
    },
  );

  await runCase(
    "large Windows sidecar output is read through a bounded concurrent SFTP pipeline",
    async () => {
      const session = createSession();
      const source = Buffer.from("0123456789abcdef".repeat(40_000), "utf8");
      let activeReads = 0;
      let maxActiveReads = 0;
      session.sftp.channel = createFakeSftp({
        stat: async () => ({ size: source.length }),
        open: async () => Buffer.from("handle"),
        close: async () => {},
        read: async (
          _handle: Buffer,
          target: Buffer,
          targetOffset: number,
          length: number,
          position: number,
        ) => {
          activeReads += 1;
          maxActiveReads = Math.max(maxActiveReads, activeReads);
          await Promise.resolve();
          const bytesRead = Math.max(
            0,
            Math.min(length, source.length - position),
          );
          if (bytesRead > 0) {
            source.copy(target, targetOffset, position, position + bytesRead);
          }
          activeReads -= 1;
          return bytesRead;
        },
      });

      const output = await session.tracking.reader.readCommandOutput(
        "C:/Windows/Temp/GyShell/output.txt",
      );

      assertEqual(
        output?.text,
        source.toString("utf8"),
        "concurrent ranges must reassemble in file order without gaps",
      );
      assertEqual(
        output?.observedUtf8Bytes,
        source.length,
        "concurrent output reads should preserve the exact remote byte count",
      );
      assertCondition(
        maxActiveReads > 1 && maxActiveReads <= 16,
        "large reads should pipeline several bounded requests without unbounded concurrency",
      );
    },
  );

  await runCase(
    "failed concurrent SFTP reads settle before their shared handle is closed",
    async () => {
      const sourceLength = 2 * 1024 * 1024;
      let activeReads = 0;
      let startedReads = 0;
      let closeActiveReads = -1;
      let releasePendingReads: (() => void) | undefined;
      let reportAllStarted: (() => void) | undefined;
      const pendingReadsReleased = new Promise<void>((resolve) => {
        releasePendingReads = resolve;
      });
      const allStarted = new Promise<void>((resolve) => {
        reportAllStarted = resolve;
      });

      const session = createSession();
      session.sftp.channel = createFakeSftp({
        stat: async () => ({ size: sourceLength }),
        open: async () => Buffer.from("handle"),
        close: async () => {
          closeActiveReads = activeReads;
        },
        read: async (
          _handle: Buffer,
          target: Buffer,
          targetOffset: number,
          length: number,
          position: number,
        ) => {
          activeReads += 1;
          startedReads += 1;
          if (startedReads === 16) {
            reportAllStarted?.();
          }
          await allStarted;
          if (position === 0) {
            setTimeout(() => releasePendingReads?.(), 20);
            activeReads -= 1;
            throw new Error("synthetic SFTP read failure");
          }
          await pendingReadsReleased;
          target.fill(0x52, targetOffset, targetOffset + length);
          activeReads -= 1;
          return length;
        },
      });

      const outcome = await Promise.allSettled([
        session.tracking.reader.readCommandOutput(
          "C:/Windows/Temp/GyShell/output.txt",
        ),
      ]);

      assertEqual(
        outcome[0]?.status,
        "rejected",
        "the original SFTP read failure must propagate",
      );
      assertEqual(
        closeActiveReads,
        0,
        "the shared handle must remain open until every in-flight range has settled",
      );
    },
  );

  await runCase(
    "a short SFTP prefix read fails before completion can be consumed",
    async () => {
      let readCount = 0;
      let closeCount = 0;
      const session = createSession();
      session.sftp.channel = createFakeSftp({
        stat: async () => ({ size: 128 }),
        open: async () => Buffer.from("handle"),
        close: async () => {
          closeCount += 1;
        },
        read: async (
          _handle: Buffer,
          target: Buffer,
          targetOffset: number,
          length: number,
        ) => {
          readCount += 1;
          if (readCount > 1) return 0;
          const bytesRead = Math.min(64, length);
          target.fill(0x53, targetOffset, targetOffset + bytesRead);
          return bytesRead;
        },
      });

      const outcome = await Promise.allSettled([
        session.tracking.reader.readCommandOutput(
          "C:/Windows/Temp/GyShell/output.txt",
        ),
      ]);
      assertEqual(
        outcome[0]?.status,
        "rejected",
        "stat-length output must never be accepted after an early EOF",
      );
      assertEqual(
        closeCount,
        1,
        "the failed short-read handle should still close once",
      );
    },
  );

  await runCase(
    "a leading U+FEFF remains verified Windows sidecar output",
    async () => {
      const source = Buffer.from("\ufeffVISIBLE", "utf8");
      const session = createSession();
      session.sftp.channel = createFakeSftp({
        stat: async () => ({ size: source.length }),
        open: async () => Buffer.from("handle"),
        close: async () => {},
        read: async (
          _handle: Buffer,
          target: Buffer,
          targetOffset: number,
          length: number,
          position: number,
        ) => {
          const bytesRead = Math.min(length, source.length - position);
          source.copy(target, targetOffset, position, position + bytesRead);
          return bytesRead;
        },
      });

      const output = await session.tracking.reader.readCommandOutput(
        "C:/Windows/Temp/GyShell/output.txt",
      );
      assertEqual(
        output?.text,
        "\ufeffVISIBLE",
        "U+FEFF must not be stripped as a BOM",
      );
      assertEqual(
        output?.observedUtf8Bytes,
        source.length,
        "U+FEFF must remain in sidecar byte accounting",
      );
    },
  );

  await runCase(
    "exec-based Windows sidecar reads propagate bounded-output metadata",
    async () => {
      const session = createSession();
      let decodedScript = "";
      session.exec = async (command: string) => {
        const encoded = command.split(" ").at(-1) || "";
        decodedScript = Buffer.from(encoded, "base64").toString("utf16le");
        return {
          stdout: "😀",
          stderr: "__GYSHELL_OUTPUT_BYTES__=4\r\n__GYSHELL_OUTPUT_READ__=4\r\n",
        };
      };

      const output = await session.tracking.reader.readCommandOutputViaExec(
        "C:/Windows/Temp/GyShell/output.txt",
      );

      assertEqual(
        output?.text,
        "😀",
        "exec fallback should preserve Unicode output",
      );
      assertEqual(
        output?.observedUtf8Bytes,
        4,
        "exec fallback should preserve the remote file byte count",
      );
      assertEqual(
        output?.truncated,
        false,
        "an exactly read remote file must not be reported as truncated",
      );
      assertCondition(
        decodedScript.includes(String(COMMAND_CAPTURE_MAX_UTF8_BYTES + 6)),
        "the remote PowerShell fallback must bound its file read before emitting stdout",
      );
      assertCondition(
        decodedScript.includes("__GYSHELL_OUTPUT_READ__") &&
          !decodedScript.includes("ReadAllText"),
        "the bounded fallback must not load the whole sidecar file into memory",
      );

      session.exec = async () => ({
        stdout: "\ufeffVISIBLE",
        stderr: "__GYSHELL_OUTPUT_BYTES__=10\r\n__GYSHELL_OUTPUT_READ__=10\r\n",
      });
      const leadingOutput =
        await session.tracking.reader.readCommandOutputViaExec(
          "C:/Windows/Temp/GyShell/output.txt",
        );
      assertEqual(
        leadingOutput?.text,
        "\ufeffVISIBLE",
        "the exec fallback must preserve a leading U+FEFF as transcript data",
      );

      session.exec = async () => ({
        stdout: "short",
        stderr: "__GYSHELL_OUTPUT_BYTES__=8\r\n__GYSHELL_OUTPUT_READ__=8\r\n",
      });
      const shortOutput =
        await session.tracking.reader.readCommandOutputViaExec(
          "C:/Windows/Temp/GyShell/output.txt",
        );
      assertEqual(
        shortOutput,
        undefined,
        "the exec fallback must reject a stdout payload shorter than its authenticated read count",
      );
    },
  );

  await runCase(
    "exec-based SSH marker reads use the durable request-specific completion file",
    async () => {
      const session = createSession();
      session.sidecar.promptMarkerPath =
        "C:/Windows/Temp/GyShell/prompt-markers/prompt.log";
      const cwdB64 = Buffer.from("C:/Windows", "utf8").toString("base64");
      const homeB64 = Buffer.from("C:/Users/Admin", "utf8").toString("base64");
      const expectedRequestId = "0123456789abcdef0123456789abcdef";
      let decodedScript = "";
      session.exec = async (command: string) => {
        decodedScript = Buffer.from(
          command.split(" ").at(-1) || "",
          "base64",
        ).toString("utf16le");
        return {
          stdout: `__GYSHELL_PROMPT__::seq=8;ec=9;request_id=${expectedRequestId};output_bytes=5;retained_bytes=5;output_truncated=0;cwd_b64=${cwdB64};home_b64=${homeB64}`,
          stderr: "",
        };
      };

      const marker =
        await session.tracking.reader.readPromptMarkerStateViaExec(
          expectedRequestId,
        );

      assertEqual(
        marker?.sequence,
        8,
        "the matching completion should survive a later no-request prompt",
      );
      assertEqual(
        marker?.requestId,
        expectedRequestId,
        "exec fallback must filter by expected request identity",
      );
      assertEqual(
        marker?.outputRetainedUtf8Bytes,
        5,
        "journal parsing should preserve retained byte metadata",
      );
      assertCondition(
        decodedScript.includes(`prompt.log.${expectedRequestId}`) &&
          decodedScript.includes("ReadAllText") &&
          decodedScript.includes("__GYSHELL_REQUEST_MARKER_EXISTS__=1") &&
          !decodedScript.includes("-Tail 128") &&
          !decodedScript.includes("ToUnixTimeMilliseconds"),
        "request polling should read its immutable commit file without tail eviction or new .NET APIs",
      );
    },
  );

  await runCase(
    "exec-based request polling distinguishes a missing commit from a corrupt empty commit",
    async () => {
      const session = createSession();
      session.sidecar.promptMarkerPath =
        "C:/Windows/Temp/GyShell/prompt-markers/prompt.log";
      const requestId = "3123456789abcdef3123456789abcdef";
      session.exec = async () => ({ stdout: "", stderr: "" });

      const missing =
        await session.tracking.reader.readPromptMarkerStateViaExec(requestId);
      assertEqual(
        missing,
        null,
        "an absent exact marker should remain a normal pending poll",
      );

      session.exec = async () => ({
        stdout: "",
        stderr: "__GYSHELL_REQUEST_MARKER_EXISTS__=1\r\n",
      });
      const corrupt = await Promise.allSettled([
        session.tracking.reader.readPromptMarkerStateViaExec(requestId),
      ]);
      assertEqual(
        corrupt[0]?.status,
        "rejected",
        "an atomically committed but empty marker must fail closed",
      );
    },
  );

  await runCase(
    "SFTP request polling reads an immutable completion file instead of a bounded journal tail",
    async () => {
      const session = createSession();
      const expectedRequestId = "1123456789abcdef1123456789abcdef";
      const cwdB64 = Buffer.from("C:/Windows", "utf8").toString("base64");
      const homeB64 = Buffer.from("C:/Users/Admin", "utf8").toString("base64");
      const markerText = `__GYSHELL_PROMPT__::seq=41;ec=0;request_id=${expectedRequestId};output_bytes=0;retained_bytes=0;output_truncated=0;cwd_b64=${cwdB64};home_b64=${homeB64}\n`;
      session.sidecar.promptMarkerPath =
        "C:/Windows/Temp/GyShell/prompt-markers/prompt.log";
      let statPath = "";
      let openPath = "";
      session.sftp.channel = createFakeSftp({
        stat: async (targetPath: string) => {
          statPath = targetPath;
          return { size: Buffer.byteLength(markerText), mtime: 1 };
        },
        open: async (targetPath: string) => {
          openPath = targetPath;
          return Buffer.from("handle");
        },
        read: async (_handle: Buffer, buffer: Buffer) => {
          const source = Buffer.from(markerText, "utf8");
          source.copy(buffer);
          return source.length;
        },
        close: async () => {},
      });

      const marker =
        await session.tracking.reader.readPromptMarkerState(expectedRequestId);
      const expectedPath = `${session.sidecar.promptMarkerPath}.${expectedRequestId}`;

      assertEqual(
        marker?.sequence,
        41,
        "the request-specific SFTP marker should complete normally",
      );
      assertEqual(
        statPath,
        expectedPath,
        "SFTP stat must target the durable request commit file",
      );
      assertEqual(
        openPath,
        expectedPath,
        "SFTP read must never fall back to the shared journal tail",
      );
    },
  );

  await runCase(
    "SFTP request polling rejects an oversized immutable completion marker",
    async () => {
      const session = createSession();
      const requestId = "4123456789abcdef4123456789abcdef";
      session.sidecar.promptMarkerPath =
        "C:/Windows/Temp/GyShell/prompt-markers/prompt.log";
      session.sftp.channel = createFakeSftp({
        stat: async () => ({ size: 16 * 1024 + 1, mtime: 1 }),
      });

      const outcome = await Promise.allSettled([
        session.tracking.reader.readPromptMarkerState(requestId),
      ]);
      assertEqual(
        outcome[0]?.status,
        "rejected",
        "a request commit larger than the protocol limit must not be tail-parsed",
      );
    },
  );

  await runCase(
    "SSH sidecar polling rejects a truncated marker whose retained output is short",
    async () => {
      const backend = new SSHBackend() as any;
      const session = createSession({ id: "pty-short-output" });
      session.sidecar.commandTrackingMode = "windows-powershell-sidecar";
      session.sidecar.commandOutputPath =
        "C:/Windows/Temp/GyShell/prompt-markers/short-output.txt";
      backend.sessions.live.set("pty-short-output", session);
      session.tracking.refreshPromptMarkerState = async () => ({
        sequence: 5,
        exitCode: 0,
        outputObservedUtf8Bytes: 100000000,
        outputRetainedUtf8Bytes: 8,
        outputTruncated: true,
      });
      session.tracking.reader.readCommandOutputBestEffort = async () => ({
        text: "short",
        observedUtf8Bytes: 5,
        truncated: false,
      });

      const outcome = await Promise.allSettled([
        backend.pollCommandTracking("pty-short-output", {
          mode: "windows-powershell-sidecar",
          baselineSequence: 4,
          commandOutputPath: session.sidecar.commandOutputPath,
          expectCommandOutput: true,
        }),
      ]);

      assertEqual(
        outcome[0]?.status,
        "rejected",
        "generator truncation must not conceal additional loss in the retained output file",
      );
    },
  );

  await runCase(
    "SSH sidecar does not delete a completion commit before decoded output validation",
    async () => {
      const backend = new SSHBackend() as any;
      const session = createSession({ id: "pty-short-decoded-output" });
      const requestId = "7123456789abcdef7123456789abcdef";
      session.sidecar.commandTrackingMode = "windows-powershell-sidecar";
      session.sidecar.promptMarkerPath =
        "C:/Windows/Temp/GyShell/prompt-markers/prompt.log";
      session.sidecar.commandOutputPath =
        "C:/Windows/Temp/GyShell/prompt-markers/short-output.txt";
      backend.sessions.live.set("pty-short-decoded-output", session);
      session.tracking.refreshPromptMarkerState = async () => ({
        sequence: 5,
        exitCode: 0,
        requestId,
        outputObservedUtf8Bytes: 8,
        outputRetainedUtf8Bytes: 8,
        outputTruncated: false,
      });
      let outputReadCount = 0;
      session.tracking.reader.readCommandOutputBestEffort = async () => {
        outputReadCount += 1;
        return {
          text: outputReadCount === 1 ? "short" : "12345678",
          observedUtf8Bytes: 8,
          truncated: false,
        };
      };
      let unlinkCount = 0;
      session.sftp.channel = createFakeSftp({
        unlink: async () => {
          unlinkCount += 1;
        },
      });

      const token = {
        mode: "windows-powershell-sidecar",
        baselineSequence: 4,
        expectedRequestId: requestId,
        commandOutputPath: session.sidecar.commandOutputPath,
        expectCommandOutput: true,
      } as const;
      const outcome = await Promise.allSettled([
        backend.pollCommandTracking("pty-short-decoded-output", token),
      ]);
      assertEqual(
        outcome[0]?.status,
        "rejected",
        "decoded output loss must fail inside the backend validation boundary",
      );
      assertEqual(
        unlinkCount,
        0,
        "a retryable completion commit must survive until output is fully validated",
      );
      const recovered = await backend.pollCommandTracking(
        "pty-short-decoded-output",
        token,
      );
      assertEqual(
        recovered?.output,
        "12345678",
        "a later complete read must recover from the same immutable completion commit",
      );
      assertEqual(
        unlinkCount,
        1,
        "the completion commit should be acknowledged exactly once after full validation",
      );
    },
  );

  await runCase(
    "SSH sidecar polling rejects a completion whose owned output file is unreadable",
    async () => {
      const backend = new SSHBackend() as any;
      const session = createSession({ id: "pty-missing-output" });
      session.sidecar.commandTrackingMode = "windows-powershell-sidecar";
      session.sidecar.commandOutputPath =
        "C:/Windows/Temp/GyShell/prompt-markers/missing-output.txt";
      backend.sessions.live.set("pty-missing-output", session);
      session.tracking.refreshPromptMarkerState = async () => ({
        sequence: 5,
        exitCode: 0,
        outputObservedUtf8Bytes: 3,
        outputRetainedUtf8Bytes: 3,
        outputTruncated: false,
      });
      session.tracking.reader.readCommandOutputBestEffort = async () =>
        undefined;

      const outcome = await Promise.allSettled([
        backend.pollCommandTracking("pty-missing-output", {
          mode: "windows-powershell-sidecar",
          baselineSequence: 4,
          commandOutputPath: session.sidecar.commandOutputPath,
          expectCommandOutput: true,
        }),
      ]);

      assertEqual(
        outcome[0]?.status,
        "rejected",
        "an unreadable owned output file must never become a successful empty capture",
      );
    },
  );

  await runCase(
    "SSH sidecar capture failure retries when retained partial output is unreadable",
    async () => {
      const backend = new SSHBackend() as any;
      const session = createSession({ id: "pty-missing-partial-output" });
      session.sidecar.commandTrackingMode = "windows-powershell-sidecar";
      session.sidecar.commandOutputPath =
        "C:/Windows/Temp/GyShell/prompt-markers/missing-partial-output.txt";
      backend.sessions.live.set("pty-missing-partial-output", session);
      session.tracking.refreshPromptMarkerState = async () => ({
        sequence: 5,
        exitCode: 1,
        outputObservedUtf8Bytes: 9,
        outputRetainedUtf8Bytes: 3,
        outputTruncated: false,
        outputCaptureFailed: true,
      });
      session.tracking.reader.readCommandOutputBestEffort = async () =>
        undefined;

      const outcome = await Promise.allSettled([
        backend.pollCommandTracking("pty-missing-partial-output", {
          mode: "windows-powershell-sidecar",
          baselineSequence: 4,
          commandOutputPath: session.sidecar.commandOutputPath,
          expectCommandOutput: true,
        }),
      ]);

      assertEqual(
        outcome[0]?.status,
        "rejected",
        "known retained bytes must be recovered before a capture-failed completion is consumed",
      );
    },
  );

  await runCase(
    "pollCommandTracking accepts a greater sequence despite remote and client clock skew",
    async () => {
      const backend = new SSHBackend() as any;
      const session = createSession({ id: "pty-stale-marker" });
      session.sidecar.commandTrackingMode = "windows-powershell-sidecar";
      backend.sessions.live.set("pty-stale-marker", session);

      session.tracking.refreshPromptMarkerState = async () => {
        throw new Error(
          "the legacy compatibility path should use its explicit exec read",
        );
      };
      session.tracking.refreshPromptMarkerStateViaExec = async () => ({
        sequence: 2,
        exitCode: 0,
        cwd: "C:/Windows",
        homeDir: "C:/Users/Administrator",
        modifiedAtMs: 1000,
      });

      const token = {
        mode: "windows-powershell-sidecar",
        baselineSequence: 1,
        awaitingInitialFreshMarker: true,
        dispatchedAtMs: 9000000000000,
      } as any;

      const fresh = await backend.pollCommandTracking(
        "pty-stale-marker",
        token,
      );

      assertEqual(
        fresh?.sequence,
        2,
        "a greater sequence should finish even when the remote mtime is far behind the client clock",
      );
    },
  );

  await runCase(
    "pollCommandTracking uses exec-based marker reads for same-second fresh-marker checks",
    async () => {
      const backend = new SSHBackend() as any;
      const session = createSession({ id: "pty-highres-marker" });
      session.sidecar.commandTrackingMode = "windows-powershell-sidecar";
      backend.sessions.live.set("pty-highres-marker", session);
      session.tracking.refreshPromptMarkerState = async () => {
        throw new Error(
          "same-second freshness checks should bypass the sftp marker path",
        );
      };
      session.tracking.refreshPromptMarkerStateViaExec = async () => ({
        sequence: 3,
        exitCode: 0,
        cwd: "C:/Windows",
        homeDir: "C:/Users/Administrator",
        modifiedAtMs: 2500,
      });

      const token = {
        mode: "windows-powershell-sidecar",
        baselineSequence: 0,
        awaitingInitialFreshMarker: true,
        dispatchedAtMs: 2000,
      } as any;

      const update = await backend.pollCommandTracking(
        "pty-highres-marker",
        token,
      );

      assertEqual(
        update?.sequence,
        3,
        "exec-based marker reads should accept fresh same-second completions",
      );
      assertEqual(
        token.awaitingInitialFreshMarker,
        false,
        "fresh exec-based markers should clear the wait flag",
      );
    },
  );

  await runCase(
    "windows marker cleanup removes the current temp file and clears cached tracking state",
    async () => {
      const removedPaths: string[] = [];
      const removedDirs: string[] = [];
      const session = createSession();
      session.sftp.channel = createFakeSftp({
        unlink: async (normalizedPath: string) => {
          removedPaths.push(normalizedPath);
        },
        rmdir: async (normalizedPath: string) => {
          removedDirs.push(normalizedPath);
        },
      });
      session.sidecar.promptMarkerPath =
        "C:/Windows/Temp/GyShell/prompt-markers/gyshell-prompt-ssh-clean.log";
      session.sidecar.commandOutputPath =
        "C:/Windows/Temp/GyShell/prompt-markers/gyshell-output-ssh-clean.txt";
      session.sidecar.promptMarkerState = { sequence: 4, exitCode: 0 };

      await session.sidecar.release();

      assertEqual(
        removedPaths[0],
        "C:/Windows/Temp/GyShell/prompt-markers/gyshell-prompt-ssh-clean.log",
        "cleanup should unlink the current marker file from the temp marker directory",
      );
      assertEqual(
        removedPaths[1],
        "C:/Windows/Temp/GyShell/prompt-markers/gyshell-output-ssh-clean.txt",
        "cleanup should unlink the hidden output file from the temp marker directory",
      );
      assertEqual(
        removedDirs[0],
        "C:/Windows/Temp/GyShell/prompt-markers",
        "cleanup should try to remove the prompt-marker temp directory when it becomes empty",
      );
      assertEqual(
        removedDirs[1],
        "C:/Windows/Temp/GyShell",
        "cleanup should also try to prune the parent GyShell temp directory when empty",
      );
      assertEqual(
        session.sidecar.promptMarkerPath,
        undefined,
        "cleanup should clear the marker path from the session",
      );
      assertEqual(
        session.sidecar.commandOutputPath,
        undefined,
        "cleanup should clear the output path from the session",
      );
      assertEqual(
        session.sidecar.promptMarkerState,
        undefined,
        "cleanup should clear cached marker state",
      );
    },
  );

  await runCase(
    "PowerShell bootstrap waits longer before retrying on every host OS",
    async () => {
      const backend = new SSHBackend() as any;
      assertEqual(
        backend.shellInitializer.getShellInitRetryIntervalMs("powershell"),
        20000,
        "PowerShell bootstrap should tolerate slow startup before retrying",
      );
      assertEqual(
        backend.shellInitializer.getShellInitRetryIntervalMs("unix"),
        8000,
        "unix bootstrap should keep the existing faster retry cadence",
      );
    },
  );

  await runCase(
    "PowerShell input revision commits after the interactive SSH write barrier",
    async () => {
      const backend = new SSHBackend() as any;
      const session = createSession({ id: "pty-input-barrier" });
      session.sidecar.commandTrackingMode = "windows-powershell-sidecar";
      session.sidecar.promptMarkerPath =
        "C:/Windows/Temp/GyShell/prompt-markers/input-barrier.log";
      let finishInteractiveWrite: ((error?: Error | null) => void) | undefined;
      session.shell.stream = {
        write: (
          _input: string,
          callback?: (error?: Error | null) => void,
        ): boolean => {
          finishInteractiveWrite = callback;
          return false;
        },
      };
      backend.sessions.live.set("pty-input-barrier", session);
      const fileWrites: Array<{ path: string; content: string }> = [];
      backend.writeFile = async (
        _ptyId: string,
        filePath: string,
        content: string,
      ): Promise<void> => {
        fileWrites.push({ path: filePath, content });
      };

      backend.write("pty-input-barrier", "Write-Output 'SECOND'\r");
      const committing = backend.commitPowerShellInputRevision(
        "pty-input-barrier",
        7,
        4,
      );
      await Promise.resolve();
      assertEqual(
        fileWrites.length,
        0,
        "the sidecar revision must not overtake PTY bytes under SSH backpressure",
      );

      finishInteractiveWrite?.(null);
      await committing;
      assertCondition(
        fileWrites.length === 1 &&
          fileWrites[0]?.path.endsWith(".input-revision") &&
          fileWrites[0]?.content === "7:4",
        "the released transport barrier should commit the revision and prompt floor",
      );
    },
  );

  await runCase(
    "resize requests before SSH shell stream opens are cached and applied on attach",
    async () => {
      const backend = new SSHBackend() as any;
      const session = createSession({ id: "pty-window-race" });
      const windowCalls: Array<{
        rows: number;
        cols: number;
        height: number;
        width: number;
      }> = [];
      (backend as any).sessions.live.set("pty-window-race", session);

      backend.resize("pty-window-race", 132.9, 43.8);
      assertEqual(
        session.shell.requestedCols,
        132,
        "pending SSH resize should store normalized cols",
      );
      assertEqual(
        session.shell.requestedRows,
        43,
        "pending SSH resize should store normalized rows",
      );

      session.shell.stream = {
        setWindow: (
          rows: number,
          cols: number,
          height: number,
          width: number,
        ) => {
          windowCalls.push({ rows, cols, height, width });
        },
      };
      session.shell.applyRequestedWindowSize();

      assertEqual(
        windowCalls.length,
        1,
        "attaching the stream should apply the cached window size once",
      );
      assertEqual(
        windowCalls[0]?.rows,
        43,
        "SSH setWindow should receive the cached row count",
      );
      assertEqual(
        windowCalls[0]?.cols,
        132,
        "SSH setWindow should receive the cached column count",
      );
    },
  );

  await runCase(
    "client-level disconnect notifies exit callbacks exactly once",
    async () => {
      const backend = new SSHBackend() as any;
      const session = createSession({
        id: "pty-disconnect-once",
        client: {
          endCalls: 0,
          end() {
            this.endCalls += 1;
          },
          unforwardIn() {},
        } as any,
      });
      let exitCount = 0;
      let exitCode: number | undefined;
      session.sftp.channel = {
        end() {},
      };
      session.events.exitCallbacks.add((code: number) => {
        exitCount += 1;
        exitCode = code;
      });
      backend.sessions.live.set("pty-disconnect-once", session);

      backend.shutdown.exitOnce(session, -1);
      backend.shutdown.exitOnce(session, 0);

      assertEqual(
        exitCount,
        1,
        "disconnect fan-out should only notify subscribers once",
      );
      assertEqual(
        exitCode,
        -1,
        "the first observed disconnect code should be preserved",
      );
      assertEqual(
        backend.sessions.live.has("pty-disconnect-once"),
        false,
        "disconnect should remove the dead SSH runtime session",
      );
      assertEqual(
        session.client.endCalls,
        1,
        "a runtime without Unix bootstrap cleanup should close immediately",
      );
    },
  );

  await runCase(
    "SSH shutdown waits for staged Unix bootstrap cleanup without delaying logical exit",
    async () => {
      const backend = new SSHBackend() as any;
      const session = createSession({
        id: "unix-cleanup-exit",
        client: {
          end: () => (clientEnds += 1),
          unforwardIn() {},
        } as any,
      });
      let settleCleanup!: () => void;
      let cleanupCalls = 0;
      let exitCalls = 0;
      let streamEnds = 0;
      let sftpEnds = 0;
      let clientEnds = 0;
      session.unixBootstrap.remotePath = "/tmp/.gyshell-bootstrap-test.sh";
      session.shell.stream = { end: () => (streamEnds += 1) };
      session.sftp.channel = { end: () => (sftpEnds += 1) };
      session.events.exitCallbacks.add(() => (exitCalls += 1));
      session.unixBootstrap.release = () => {
        cleanupCalls += 1;
        return new Promise<void>((resolve) => {
          settleCleanup = resolve;
        });
      };
      backend.sessions.live.set("unix-cleanup-exit", session);

      backend.shutdown.exitOnce(session, -1);
      backend.shutdown.exitOnce(session, 0);

      assertEqual(exitCalls, 1, "logical exit should still be synchronous");
      assertEqual(
        backend.sessions.live.has("unix-cleanup-exit"),
        false,
        "logical exit should remove the runtime immediately",
      );
      assertEqual(
        streamEnds,
        1,
        "the interactive shell should stop immediately",
      );
      assertEqual(
        clientEnds,
        0,
        "SSH must remain open while cleanup is pending",
      );
      settleCleanup();
      await new Promise((resolve) => setImmediate(resolve));

      assertEqual(cleanupCalls, 1, "shutdown cleanup should start only once");
      assertEqual(sftpEnds, 1, "SFTP should close after cleanup settles");
      assertEqual(clientEnds, 1, "SSH should close after cleanup settles");
    },
  );

  await runCase(
    "SSH shutdown closes once when Unix bootstrap cleanup rejects",
    async () => {
      const backend = new SSHBackend() as any;
      const session = createSession({
        id: "unix-cleanup-reject",
        client: {
          end: () => (clientEnds += 1),
          unforwardIn() {},
        } as any,
      });
      let clientEnds = 0;
      session.unixBootstrap.remotePath = "/tmp/.gyshell-bootstrap-test.sh";
      session.unixBootstrap.release = async () => {
        throw new Error("simulated cleanup failure");
      };
      backend.sessions.live.set("unix-cleanup-reject", session);

      backend.kill("unix-cleanup-reject");
      backend.shutdown.exitOnce(session, -1);
      await new Promise((resolve) => setImmediate(resolve));

      assertEqual(
        backend.sessions.live.has("unix-cleanup-reject"),
        false,
        "kill should remove the runtime immediately",
      );
      assertEqual(
        clientEnds,
        1,
        "cleanup rejection should still close SSH once",
      );
    },
  );

  await runCase("SSH shutdown cleanup has a bounded grace period", () => {
    const backend = new SSHBackend() as any;
    const session = createSession({
      id: "unix-cleanup-timeout",
      client: {
        end: () => (clientEnds += 1),
        unforwardIn() {},
      } as any,
    });
    const originalSetTimeout = globalThis.setTimeout;
    const originalClearTimeout = globalThis.clearTimeout;
    let deadline: (() => void) | undefined;
    let clientEnds = 0;
    session.unixBootstrap.remotePath = "/tmp/.gyshell-bootstrap-test.sh";
    session.unixBootstrap.release = () => new Promise<void>(() => {});
    (globalThis as any).setTimeout = (callback: () => void) => {
      deadline = callback;
      return { fake: true } as any;
    };
    (globalThis as any).clearTimeout = () => {};

    try {
      backend.sessions.live.set("unix-cleanup-timeout", session);
      backend.kill("unix-cleanup-timeout");
      assertEqual(clientEnds, 0, "cleanup grace should not close SSH early");
      assertCondition(deadline, "cleanup shutdown should install a deadline");
      deadline?.();
      assertEqual(
        clientEnds,
        1,
        "cleanup deadline should close SSH exactly once",
      );
    } finally {
      globalThis.setTimeout = originalSetTimeout;
      globalThis.clearTimeout = originalClearTimeout;
    }
  });

  await runCase(
    "a delayed old SSH close cannot delete a replacement runtime with the same public id",
    async () => {
      const backend = new SSHBackend() as any;
      const oldSession = createSession({
        id: "stable-pty-id",
        client: { end() {}, unforwardIn() {} } as any,
      });
      const replacementSession = createSession({
        id: "stable-pty-id",
        client: { end() {}, unforwardIn() {} } as any,
      });
      oldSession.sidecar.release = async () => {};
      backend.sessions.live.set("stable-pty-id", replacementSession);

      backend.shutdown.exitOnce(oldSession, -1);

      assertEqual(
        backend.sessions.get("stable-pty-id"),
        replacementSession,
        "old runtime cleanup must use instance identity before deleting the stable map entry",
      );
    },
  );

  await runCase(
    "getSystemInfo schedules a backend retry when remote os is not ready yet",
    async () => {
      const backend = new SSHBackend();
      const session = createSession({ id: "pty-a" });
      (backend as any).sessions.live.set("pty-a", session);
      const originalSetTimeout = globalThis.setTimeout;
      const originalClearTimeout = globalThis.clearTimeout;
      const scheduled: Array<() => void> = [];

      (globalThis as any).setTimeout = (callback: () => void) => {
        scheduled.push(callback);
        return { fake: true } as any;
      };
      (globalThis as any).clearTimeout = () => {};

      let remoteOs: "windows" | undefined;
      let execCallCount = 0;
      (backend as any).systemInfo.waitForRemoteOs = async () => remoteOs;
      session.exec = async () => {
        execCallCount += 1;
        return {
          stdout: JSON.stringify({
            Version: "10.0.26200",
            CSName: "QUIET-HOST",
            Arch: "x64",
          }),
          stderr: "",
        };
      };

      try {
        const info = await backend.getSystemInfo("pty-a");

        assertEqual(
          info,
          undefined,
          "system info should stay undefined while remote os is unresolved",
        );
        assertEqual(
          session.systemInfo.value,
          undefined,
          "unresolved system info should not be cached",
        );
        assertEqual(
          scheduled.length,
          1,
          "backend should schedule an independent retry after a miss",
        );

        remoteOs = "windows";
        scheduled[0]?.();
        await Promise.resolve();
        await Promise.resolve();

        assertEqual(
          execCallCount,
          1,
          "scheduled retry should probe system info without more terminal output",
        );
        assertEqual(
          session.systemInfo.value?.hostname,
          "QUIET-HOST",
          "scheduled retry should eventually populate system info",
        );
      } finally {
        (globalThis as any).setTimeout = originalSetTimeout;
        (globalThis as any).clearTimeout = originalClearTimeout;
      }
    },
  );

  await runCase(
    "getSystemInfo retries after a temporary windows collection failure",
    async () => {
      const backend = new SSHBackend();
      const session = createSession({ id: "pty-b" });
      session.initializationState = "ready";
      session.remote.remoteOs = "windows";
      (backend as any).sessions.live.set("pty-b", session);

      let callCount = 0;
      session.exec = async () => {
        callCount += 1;
        if (callCount === 1) {
          throw new Error("temporary failure");
        }
        return {
          stdout: JSON.stringify({
            Version: "10.0.26200",
            CSName: "TUOTUO-SERVER",
            Arch: "x64",
          }),
          stderr: "",
        };
      };

      const first = await backend.getSystemInfo("pty-b");
      const second = await backend.getSystemInfo("pty-b");

      assertEqual(
        first,
        undefined,
        "failed collections should not cache fallback unknown data",
      );
      assertCondition(
        second !== undefined,
        "subsequent calls should retry and return real system info",
      );
      assertEqual(
        second.hostname,
        "TUOTUO-SERVER",
        "retried collection should parse hostname",
      );
      assertEqual(
        session.systemInfo.value?.hostname,
        "TUOTUO-SERVER",
        "successful retry should populate the cache",
      );
    },
  );

  await runCase(
    "execOnSession writes stdin payloads to the SSH exec channel",
    async () => {
      class FakeStream extends EventEmitter {
        readonly stderr = new EventEmitter();
        endPayload: string | undefined;

        end(input?: string): this {
          this.endPayload = input;
          this.emit("data", Buffer.from("monitor-json"));
          this.emit("close");
          return this;
        }
      }

      const backend = new SSHBackend();
      const stream = new FakeStream();
      let observedCommand = "";
      const session = createSession({
        id: "pty-c",
        client: {
          exec: (
            command: string,
            callback: (err: Error | null, stream: FakeStream) => void,
          ) => {
            observedCommand = command;
            callback(null, stream);
          },
        } as any,
      });
      (backend as any).sessions.live.set("pty-c", session);

      const result = await backend.execOnSession(
        "pty-c",
        "powershell.exe -NoLogo -NoProfile -NonInteractive -Command -",
        1000,
        { stdin: "Write-Output 123\n" },
      );

      assertEqual(
        observedCommand,
        "powershell.exe -NoLogo -NoProfile -NonInteractive -Command -",
        "ssh exec should preserve the requested command verbatim",
      );
      assertEqual(
        stream.endPayload,
        "Write-Output 123\n",
        "ssh exec should stream stdin payloads to the remote process",
      );
      assertEqual(
        result?.stdout,
        "monitor-json",
        "ssh exec should still collect stdout when stdin is used",
      );
    },
  );
};

void run().catch((error) => {
  console.error(error);
  process.exit(1);
});
