import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import * as net from "node:net";
import * as path from "node:path";
import { PortForwardType, type SSHConnectionConfig } from "../../types";
import { SftpChunkWrites } from "./SftpChunkWrites";
import { SshSession } from "./SshSession";
import { SshSessionRegistry } from "./SshSessionRegistry";
import { SshSessionShutdown } from "./SshSessionShutdown";
import { SshSftpAccess } from "./SshSftpChannel";
import { SshShellInitializer } from "./SshShellInitializer";
import { SshSystemInfo } from "./SshSystemInfo";

const ID = "terminal";
const TOKEN = "0123456789abcdef0123456789abcdef";
/** Of another session on the same host. */
const FOREIGN_FILE = `C:/T/GyShell/prompt-markers/gyshell-prompt-${"f".repeat(32)}.log`;
const TUNNELS: SSHConnectionConfig["tunnels"] = [
  {
    id: "local",
    name: "local",
    type: PortForwardType.Local,
    host: "127.0.0.1",
    port: 0,
    targetAddress: "127.0.0.1",
    targetPort: 80,
  },
  {
    id: "remote",
    name: "remote",
    type: PortForwardType.Remote,
    host: "0.0.0.0",
    port: 9000,
  },
];

const runCase = async (
  name: string,
  fn: () => Promise<void> | void,
): Promise<void> => {
  await fn();
  console.log(`PASS ${name}`);
};

const settle = (): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, 5));

/** A session bootstraps one kind of shell, never both. */
type ShellKind = "unix" | "powershell";

/** The remote side: remembers what the session left open or on disk. */
class FakeHost extends EventEmitter {
  readonly files = new Set<string>();
  readonly openHandles = new Set<string>();
  readonly remoteForwards = new Set<string>();
  readonly closed: string[] = [];
  /** Files that cannot be deleted yet, as one a Windows process has open. */
  readonly locked = new Set<string>();
  readonly commands: string[] = [];
  private sftpEnded = false;

  readonly shell = Object.assign(new EventEmitter(), {
    setWindow: () => {},
    pause: () => {},
    // As OpenSSH: only closing the channel ends the shell and what it runs.
    end: () => {},
    close: () => {
      this.closed.push("shell");
      setTimeout(() => this.locked.clear(), 250);
    },
    destroy: () => this.closed.push("shell"),
  });

  readonly sftpChannel = {
    writeFile: (file: string, _data: Buffer, ...rest: any[]) => {
      this.files.add(file);
      rest.at(-1)();
    },
    chmod: (_file: string, _mode: number, callback: () => void) => callback(),
    unlink: (file: string, callback: (error?: Error) => void) => {
      // As ssh2: a request made after the channel ended is never answered.
      if (this.sftpEnded) return;
      if (this.locked.has(file)) return callback(new Error("in use"));
      this.files.delete(file);
      callback();
    },
    readdir: (
      directory: string,
      callback: (error: null, list: Array<{ filename: string }>) => void,
    ) => {
      if (this.sftpEnded) return;
      const inside = [...this.files].filter(
        (file) => path.posix.dirname(file) === directory,
      );
      callback(
        null,
        inside.map((file) => ({ filename: path.posix.basename(file) })),
      );
    },
    rmdir: (_path: string, callback: () => void) => callback(),
    open: (
      file: string,
      _flags: string,
      callback: (e: null, handle: Buffer) => void,
    ) => {
      this.openHandles.add(file);
      callback(null, Buffer.from(file));
    },
    write: (...args: any[]) => args.at(-1)(),
    close: (handle: Buffer, callback: () => void) => {
      this.openHandles.delete(String(handle));
      callback();
    },
    end: () => {
      this.sftpEnded = true;
      this.closed.push("sftp");
    },
  };

  sftp(callback: (error: undefined, channel: unknown) => void): void {
    callback(undefined, this.sftpChannel);
  }

  exec(command: string, callback: (error?: Error, stream?: any) => void): void {
    this.commands.push(command);
    if (!command.includes("-EncodedCommand")) {
      callback(new Error("exec is refused"));
      return;
    }
    const stream: any = new EventEmitter();
    stream.stderr = new EventEmitter();
    callback(undefined, stream);
    stream.emit("data", Buffer.from('{"Version":"10.0.1","TempPath":"C:/T"}'));
    stream.emit("close");
  }

  forwardIn(host: string, port: number, callback: () => void): void {
    this.remoteForwards.add(`${host}:${port}`);
    callback();
  }

  unforwardIn(host: string, port: number): void {
    this.remoteForwards.delete(`${host}:${port}`);
  }

  end(): void {
    this.closed.push("client");
  }

  destroy(): void {
    this.closed.push("client");
  }
}

/** The parts of a session that hold something open, found by their release(). */
const releasableParts = (session: SshSession): string[] =>
  Object.keys(session).filter(
    (name) => typeof (session as any)[name]?.release === "function",
  );

/** A session that has only just connected. */
const createStartingSession = async () => {
  const host = new FakeHost();
  const sessions = new SshSessionRegistry();
  const shutdown = new SshSessionShutdown(sessions, () => {});
  const session = new SshSession({
    id: ID,
    client: host as any,
    commandProtocolToken: TOKEN,
  });
  sessions.activate(session);
  await session.sftp.open();
  return { host, shutdown, session };
};

const createWorld = async (shellKind: ShellKind = "unix") => {
  const host = new FakeHost();
  const sessions = new SshSessionRegistry();
  const chunkWrites = new SftpChunkWrites(
    new SshSftpAccess((ptyId) => sessions.get(ptyId)),
  );
  const shutdown = new SshSessionShutdown(sessions, (ptyId) =>
    chunkWrites.closeForTerminal(ptyId),
  );
  const session = new SshSession({
    id: ID,
    client: host as any,
    commandProtocolToken: TOKEN,
  });
  sessions.activate(session);

  const released = new Map<string, number>();
  for (const name of releasableParts(session)) {
    const part = (session as any)[name];
    const release = part.release.bind(part);
    part.release = () => {
      released.set(name, (released.get(name) ?? 0) + 1);
      return release();
    };
  }

  // Open one of everything.
  await session.sftp.open();
  session.shell.attach(host.shell as any);
  await session.portForwards.open(
    TUNNELS,
    session.initializationAbortController.signal,
  );
  if (shellKind === "unix") {
    await session.unixBootstrap.stage();
  } else {
    await session.sidecar.bootstrap();
  }
  await chunkWrites.write(ID, "/half-written", 0, Buffer.from("x"));
  session.remote.remoteOs = "unix";
  session.systemInfo.value = undefined;
  await new SshSystemInfo((ptyId) => sessions.get(ptyId)).get(ID);

  const [listener] = (session.portForwards as any)
    .forwardServers as net.Server[];
  assert.ok(listener.listening);
  assert.deepEqual([...host.remoteForwards], ["0.0.0.0:9000"]);
  assert.equal(host.files.size, 1, "the bootstrap file should be staged");
  if (shellKind === "powershell") {
    // What the remote shell and the tracking write during a session.
    const marker = session.sidecar.promptMarkerPath!;
    for (const file of [
      marker,
      session.sidecar.commandRequestPath!,
      session.sidecar.commandOutputPath!,
      `${marker}.input-revision`,
      `${marker}.${"ab".repeat(16)}`,
    ])
      host.files.add(file);
  }
  host.files.add(FOREIGN_FILE);
  assert.equal(host.openHandles.size, 1);
  assert.ok(session.systemInfo.retryTimer, "a system info retry should wait");

  return { host, sessions, chunkWrites, shutdown, session, released, listener };
};

type World = Awaited<ReturnType<typeof createWorld>>;

const waysToEnd: Record<string, (world: World) => void> = {
  kill: ({ shutdown }) => shutdown.kill(ID),
  "remote exit": ({ shutdown, session }) => shutdown.exitOnce(session, 0),
  "broken transport": ({ shutdown, session }) =>
    shutdown.failTransport(session, new Error("reset")),
  "failed shell initialization": ({ sessions, shutdown, session }) =>
    new SshShellInitializer(sessions).fail(
      session,
      (code) => shutdown.exitOnce(session, code),
      "test",
    ),
};

const logError = console.error;
console.error = () => {};

for (const [name, end] of Object.entries(waysToEnd)) {
  for (const shellKind of ["unix", "powershell"] as const) {
    await runCase(
      `${name} releases everything a ${shellKind} session has open`,
      async () => {
        const world = await createWorld(shellKind);
        const { host, sessions, session, released, listener } = world;
        const exits: number[] = [];
        session.events.onExit((code) => exits.push(code));

        end(world);

        assert.ok(!listener.listening, "local listeners must stop at once");
        assert.equal(host.remoteForwards.size, 0);
        assert.equal(session.systemInfo.retryTimer, undefined);
        assert.ok(session.initializationAbortController.signal.aborted);
        assert.equal(session.initializationState, "failed");
        assert.equal(sessions.get(ID), undefined);
        await world.shutdown.whenClosed();
        await settle();
        const parts = releasableParts(session);
        // A broken transport has no channel left through which to delete files.
        const expected = parts.filter(
          (part) =>
            name !== "broken transport" ||
            !["unixBootstrap", "sidecar"].includes(part),
        );
        assert.deepEqual(
          expected.filter((part) => !released.has(part)),
          [],
          "every part with a release() must be released",
        );
        assert.equal(host.openHandles.size, 0, "chunk writes must be closed");
        assert.deepEqual([...new Set(host.closed)].sort(), [
          "client",
          "sftp",
          "shell",
        ]);
        if (name !== "broken transport") {
          assert.deepEqual([...host.files], [FOREIGN_FILE], "files left");
          assert.ok(
            host.closed.lastIndexOf("client") === host.closed.length - 1,
            "the connection must outlive the cleanup that needs it",
          );
        }

        // The transport reports its own end afterwards, whatever ended the session.
        world.shutdown.exitOnce(session, -1);
        world.shutdown.failTransport(session, new Error("late"));
        assert.equal(exits.length, 1, "subscribers must hear exactly one exit");
        assert.equal(
          host.closed.filter((part) => part === "client").length,
          1,
          "the transport must be closed once",
        );
        assert.equal(
          sessions.getIncludingCompleted(ID),
          name === "kill" ? undefined : session,
          "only a killed session is gone for late subscribers",
        );
        sessions.discard(ID);
      },
    );
  }
}

await runCase(
  "a file that is still in use is deleted once the ending shell lets go of it",
  async () => {
    const { host, shutdown, session } = await createWorld("powershell");
    const output = session.sidecar.commandOutputPath!;
    host.locked.add(output);

    shutdown.kill(ID);
    await settle();
    assert.deepEqual([...host.files], [output, FOREIGN_FILE]);
    assert.ok(!host.closed.includes("client"));
    await shutdown.whenClosed();
    assert.deepEqual([...host.files], [FOREIGN_FILE]);
    assert.equal(host.closed.at(-1), "client");
  },
);

for (const shellKind of ["unix", "powershell"] as const) {
  await runCase(
    `a ${shellKind} bootstrap file still being written when the session ends is deleted too`,
    async () => {
      const { host, shutdown, session } = await createStartingSession();
      let finishWriting!: () => void;
      const { writeFile } = host.sftpChannel;
      host.sftpChannel.writeFile = (file, data, ...rest) => {
        finishWriting = () => writeFile(file, data, ...rest);
      };
      const staging =
        shellKind === "unix"
          ? session.unixBootstrap.stage()
          : session.sidecar.bootstrap();
      await settle();

      shutdown.kill(ID);
      await settle();
      assert.ok(!host.closed.includes("client"), "the write must be awaited");
      finishWriting();
      await staging;
      await shutdown.whenClosed();
      assert.deepEqual([...host.files], []);
      assert.equal(host.closed.at(-1), "client");
    },
  );
}

await runCase(
  "a Unix bootstrap that cannot be written over SFTP is not written another way once the session ended",
  async () => {
    const { host, shutdown, session } = await createStartingSession();
    let failWriting!: () => void;
    host.sftpChannel.writeFile = (_file, _data, ...rest) => {
      failWriting = () => rest.at(-1)(new Error("denied"));
    };
    const staging = session.unixBootstrap.stage();
    await settle();
    shutdown.kill(ID);
    failWriting();
    await assert.rejects(staging, /ended while/);
    await shutdown.whenClosed();
    assert.deepEqual(host.commands, []);
  },
);

await runCase(
  "a bootstrap survives another session removing the folder they share",
  async () => {
    const { host, session } = await createStartingSession();
    const { writeFile } = host.sftpChannel;
    let attempts = 0;
    host.sftpChannel.writeFile = (file, data, ...rest) => {
      attempts += 1;
      if (attempts > 1) return writeFile(file, data, ...rest);
      rest.at(-1)(Object.assign(new Error("No such file"), { code: 2 }));
    };
    await session.sidecar.bootstrap();
    assert.equal(attempts, 2);
    assert.equal(host.files.size, 1);
    assert.equal(
      session.sidecar.commandTrackingMode,
      "windows-powershell-sidecar",
    );
  },
);

await runCase(
  "a session that ended while its bootstrap was prepared writes nothing more",
  async () => {
    const { host, session } = await createStartingSession();
    const bootstrap = session.sidecar.bootstrap();
    await session.sidecar.release();
    await bootstrap;
    assert.deepEqual([...host.files], []);
    assert.equal(session.sidecar.needsCleanup, false);
  },
);

await runCase(
  "a setup step that finishes after the end is closed by its own check",
  async () => {
    const { host, sessions, shutdown, session } = await createWorld();
    assert.equal(shutdown.stopIfInactive(session), false);
    shutdown.exitOnce(session, 0);
    assert.equal(shutdown.stopIfInactive(session), true);
    assert.ok(
      !host.closed.includes("sftp"),
      "the channel that deletes the staged file must stay open until then",
    );
    await shutdown.whenClosed();
    assert.deepEqual([...host.files], [FOREIGN_FILE]);

    // Simulates a listener whose listen() completed during the shutdown.
    const late = net.createServer();
    await new Promise<void>((resolve) => late.listen(0, "127.0.0.1", resolve));
    (session.portForwards as any).forwardServers.push(late);
    host.forwardIn("0.0.0.0", 9001, () => {});
    (session.portForwards as any).remoteForwards.push({
      host: "0.0.0.0",
      port: 9001,
    });
    // ... and a shell and an SFTP channel that opened after a broken transport.
    host.closed.length = 0;
    session.fatalCloseStarted = true;
    session.shell.destroy = () => void host.closed.push("late shell");
    session.sftp.release = () => void host.closed.push("late sftp");

    assert.equal(shutdown.stopIfInactive(session), true);
    assert.deepEqual(host.closed, ["late shell", "late sftp"]);
    assert.ok(!late.listening);
    assert.equal(host.remoteForwards.size, 0);
    sessions.discard(ID);
  },
);

await runCase(
  "the late exit of a replaced session leaves its replacement alone",
  async () => {
    const { sessions, shutdown, session: replaced } = await createWorld();
    shutdown.kill(ID);
    const replacement = new SshSession({
      id: ID,
      client: new FakeHost() as any,
      commandProtocolToken: TOKEN.toUpperCase(),
    });
    sessions.activate(replacement);

    shutdown.exitOnce(replaced, -1);

    assert.equal(sessions.get(ID), replacement);
    assert.equal(sessions.getIncludingCompleted(ID), replacement);
    assert.equal(sessions.isCurrent(replaced), false);
    assert.equal(shutdown.stopIfInactive(replacement), false);
    assert.equal(replacement.initializationState, "initializing");
  },
);

console.error = logError;
