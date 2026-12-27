/**
 * Runs SSHBackend against a real SSH server: ssh2's own Server on loopback, a
 * bash in a PTY behind the shell channel, and an SFTP subsystem on the local
 * disk. Only the public API is used.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import { tmpdir } from "node:os";
import * as path from "node:path";
import * as nodePty from "node-pty";
import ssh2 from "ssh2";
import { PortForwardType, type SSHConnectionConfig } from "../types";
import { SSHBackend } from "./SSHBackend";

const { STATUS_CODE, flagsToString } = ssh2.utils.sftp;
const HOST = "127.0.0.1";
const USER = "tester";
const PASSWORD = randomBytes(16).toString("hex");
const workDirectory = fs.mkdtempSync(path.join(tmpdir(), "gyshell-ssh-"));

// ssh2 now and then generates an ed25519 key that it cannot parse itself.
const createPrivateKey = (): string =>
  ssh2.utils.generateKeyPairSync("ecdsa", { bits: 256 }).private;

const runCase = async (name: string, fn: () => Promise<void>) => {
  await fn();
  console.log(`PASS ${name}`);
};

const waitFor = async (
  what: string,
  condition: () => boolean,
  timeoutMs = 15_000,
): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

const listen = async (
  server: net.Server | ssh2.Server,
  port = 0,
): Promise<number> => {
  await new Promise<void>((resolve) =>
    (server as net.Server).listen(port, HOST, resolve),
  );
  return ((server as net.Server).address() as net.AddressInfo).port;
};

const freePort = async (): Promise<number> => {
  const server = net.createServer();
  const port = await listen(server);
  await new Promise((resolve) => server.close(resolve));
  return port;
};

const connect = (port: number): Promise<net.Socket> =>
  new Promise((resolve, reject) => {
    const socket = net.connect(port, HOST, () => resolve(socket));
    socket.once("error", reject);
  });

const refusesConnections = (port: number): Promise<boolean> =>
  connect(port).then(
    (socket) => {
      socket.destroy();
      return false;
    },
    () => true,
  );

/** Sends and collects exactly as many bytes as were expected. */
const exchange = (
  socket: net.Socket,
  payload: Buffer,
  replyLength: number,
): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    let received = Buffer.alloc(0);
    const onData = (data: Buffer): void => {
      received = Buffer.concat([received, data]);
      if (received.length < replyLength) return;
      socket.off("data", onData);
      resolve(received);
    };
    socket.on("data", onData);
    socket.once("error", reject);
    socket.once("close", () => reject(new Error("closed during exchange")));
    socket.write(payload);
  });

/** Lets writes fail, and sees with which modes files are written. */
const sftpWrites = { failing: 0, modes: new Set<number>() };

const serveSftp = (sftp: any, openHandles: Set<number>): void => {
  const directories = new Map<number, string[]>();
  let nextDirectory = 1_000_000;
  const toHandle = (id: number): Buffer => {
    const handle = Buffer.alloc(4);
    handle.writeUInt32BE(id);
    return handle;
  };
  const fail = (request: number, error: any): void =>
    sftp.status(
      request,
      error?.code === "ENOENT" ? STATUS_CODE.NO_SUCH_FILE : STATUS_CODE.FAILURE,
      String(error?.message),
    );
  /** Runs one request; anything but an own reply is answered with OK. */
  const on = (name: string, run: (id: number, ...args: any[]) => unknown) =>
    sftp.on(name, (id: number, ...args: any[]) => {
      try {
        if (run(id, ...args) !== true) sftp.status(id, STATUS_CODE.OK);
      } catch (error) {
        fail(id, error);
      }
    });
  on("OPEN", (id, file: string, flags: number, attrs: any) => {
    const descriptor = fs.openSync(
      file,
      flagsToString(flags) as string,
      attrs?.mode ?? 0o666,
    );
    openHandles.add(descriptor);
    sftp.handle(id, toHandle(descriptor));
    return true;
  });
  on("READ", (id, handle: Buffer, offset: number, length: number) => {
    const data = Buffer.alloc(length);
    const read = fs.readSync(handle.readUInt32BE(), data, 0, length, offset);
    if (read) sftp.data(id, data.subarray(0, read));
    else sftp.status(id, STATUS_CODE.EOF);
    return true;
  });
  on("WRITE", (_id, handle: Buffer, offset: number, data: Buffer) => {
    if (sftpWrites.failing > 0) {
      sftpWrites.failing -= 1;
      throw new Error("Failure");
    }
    sftpWrites.modes.add(fs.fstatSync(handle.readUInt32BE()).mode & 0o7777);
    fs.writeSync(handle.readUInt32BE(), data, 0, data.length, offset);
  });
  on("CLOSE", (_id, handle: Buffer) => {
    const descriptor = handle.readUInt32BE();
    if (!directories.delete(descriptor)) {
      openHandles.delete(descriptor);
      fs.closeSync(descriptor);
    }
  });
  const attributes = (id: number, stats: fs.Stats): true => {
    sftp.attrs(id, {
      mode: stats.mode,
      uid: stats.uid,
      gid: stats.gid,
      size: stats.size,
      atime: Math.floor(stats.atimeMs / 1000),
      mtime: Math.floor(stats.mtimeMs / 1000),
    });
    return true;
  };
  on("STAT", (id, file: string) => attributes(id, fs.statSync(file)));
  on("LSTAT", (id, file: string) => attributes(id, fs.lstatSync(file)));
  on("FSTAT", (id, handle: Buffer) =>
    attributes(id, fs.fstatSync(handle.readUInt32BE())),
  );
  on("SETSTAT", (_id, file: string, attrs: any) => {
    if (attrs.mode !== undefined) fs.chmodSync(file, attrs.mode);
  });
  on("FSETSTAT", (_id, handle: Buffer, attrs: any) => {
    if (attrs.mode !== undefined)
      fs.fchmodSync(handle.readUInt32BE(), attrs.mode);
  });
  on("OPENDIR", (id, directory: string) => {
    const descriptor = nextDirectory++;
    directories.set(
      descriptor,
      fs.readdirSync(directory).map((name) => path.join(directory, name)),
    );
    sftp.handle(id, toHandle(descriptor));
    return true;
  });
  on("READDIR", (id, handle: Buffer) => {
    const entries = directories.get(handle.readUInt32BE())!.splice(0);
    if (!entries.length) {
      sftp.status(id, STATUS_CODE.EOF);
      return true;
    }
    sftp.name(
      id,
      entries.map((entry) => {
        const stats = fs.lstatSync(entry);
        const { mode, size, uid, gid } = stats;
        const mtime = Math.floor(stats.mtimeMs / 1000);
        return {
          filename: path.basename(entry),
          longname: `${stats.isDirectory() ? "d" : "-"} ${path.basename(entry)}`,
          attrs: { mode, size, uid, gid, atime: mtime, mtime },
        };
      }),
    );
    return true;
  });
  on("REALPATH", (id, file: string) => {
    const filename = path.resolve(workDirectory, file);
    sftp.name(id, [{ filename, longname: filename, attrs: {} }]);
    return true;
  });
  on("REMOVE", (_id, file: string) => fs.unlinkSync(file));
  on(
    "MKDIR",
    (_id, directory: string, attrs: any) =>
      void fs.mkdirSync(directory, { mode: attrs?.mode }),
  );
  on("RMDIR", (_id, directory: string) => fs.rmdirSync(directory));
  on("RENAME", (_id, from: string, to: string) => fs.renameSync(from, to));
};

interface TestServer {
  port: number;
  connections: Set<ssh2.Connection>;
  shells: Set<nodePty.IPty>;
  windowSizes: string[];
  openHandles: Set<number>;
  forwards: Set<string>;
  /** File name to permissions, seen when a shell opens. */
  bootstrapModes: Map<string, string>;
  /** Passwords clients have sent. */
  passwords: string[];
  close(): Promise<void>;
}

const startServer = async (
  clientKey?: string,
  hostKeys: string[] = [createPrivateKey()],
  fixedPort?: number,
): Promise<TestServer> => {
  const passwords: string[] = [];
  const connections = new Set<ssh2.Connection>();
  const shells = new Set<nodePty.IPty>();
  const windowSizes: string[] = [];
  const openHandles = new Set<number>();
  const forwards = new Set<string>();
  const bootstrapModes = new Map<string, string>();

  const server = new ssh2.Server({ hostKeys }, (client) => {
    connections.add(client);
    client.on("error", () => {});
    const ownShells = new Set<nodePty.IPty>();
    client.on("close", () => {
      connections.delete(client);
      // A channel that was gone before its shell started reports no close.
      for (const pty of ownShells) if (shells.has(pty)) pty.kill();
    });
    client.on("authentication", (context) => {
      if (context.method === "password") passwords.push(context.password);
      const accepted =
        context.username === USER &&
        ((context.method === "password" && context.password === PASSWORD) ||
          (context.method === "publickey" &&
            clientKey !== undefined &&
            context.key.data.equals(
              (ssh2.utils.parseKey(clientKey) as any).getPublicSSH(),
            )));
      if (accepted) context.accept();
      else context.reject(["password", "publickey"]);
    });
    client.on("tcpip", (accept, reject, info) => {
      const upstream = net.connect(info.destPort, info.destIP);
      upstream.once("error", () => reject());
      upstream.once("connect", () => {
        const channel = accept();
        channel.pipe(upstream).pipe(channel);
        channel.on("close", () => upstream.destroy());
        upstream.on("error", () => channel.close());
      });
    });
    client.on("request", (accept, _reject, name, info: any) => {
      const key = `${info.bindAddr}:${info.bindPort}`;
      if (name === "tcpip-forward") forwards.add(key);
      else forwards.delete(key);
      accept?.();
    });
    client.on("session", (accept) => {
      const session = accept();
      let size = { cols: 80, rows: 24 };
      let terminal: nodePty.IPty | undefined;
      session.on("env", (acceptEnv) => acceptEnv?.());
      session.on("pty", (acceptPty, _reject, info) => {
        size = { cols: info.cols, rows: info.rows };
        acceptPty();
      });
      session.on("window-change", (acceptChange, _reject, info) => {
        windowSizes.push(`${info.cols}x${info.rows}`);
        terminal?.resize(info.cols, info.rows);
        acceptChange?.();
      });
      session.on("shell", (acceptShell) => {
        for (const file of fs.readdirSync("/tmp")) {
          if (!file.startsWith(".gyshell-bootstrap-")) continue;
          const stats = fs.statSync(`/tmp/${file}`, { throwIfNoEntry: false });
          if (stats) bootstrapModes.set(file, (stats.mode & 0o777).toString(8));
        }
        const channel = acceptShell();
        const pty = nodePty.spawn("/bin/bash", ["--noprofile", "--norc"], {
          ...size,
          cwd: workDirectory,
          env: { PATH: process.env.PATH!, HOME: workDirectory, TERM: "xterm" },
        });
        terminal = pty;
        shells.add(pty);
        ownShells.add(pty);
        pty.onData((data) => channel.write(data));
        pty.onExit(({ exitCode }) => {
          shells.delete(pty);
          channel.exit(exitCode);
          channel.close();
        });
        channel.on("data", (data: Buffer) => pty.write(data.toString()));
        // As OpenSSH: the end of input does not end an interactive shell.
        channel.on("close", () => pty.kill());
      });
      session.on("exec", (acceptExec, _reject, info) => {
        const channel = acceptExec();
        const child = spawn("/bin/bash", ["-c", info.command], {
          cwd: workDirectory,
        });
        channel.pipe(child.stdin);
        child.stdin.on("error", () => {});
        child.stdout.pipe(channel, { end: false });
        child.stderr.pipe(channel.stderr, { end: false });
        child.on("close", (code) => {
          channel.exit(code ?? 1);
          channel.close();
        });
      });
      session.on("sftp", (acceptSftp) => serveSftp(acceptSftp(), openHandles));
    });
  });
  const port = await listen(server, fixedPort);
  return {
    port,
    passwords,
    connections,
    shells,
    windowSizes,
    openHandles,
    forwards,
    bootstrapModes,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
};

const createConfig = (
  id: string,
  port: number,
  overrides: Partial<SSHConnectionConfig> = {},
): SSHConnectionConfig => ({
  type: "ssh",
  id,
  title: id,
  cols: 91,
  rows: 27,
  host: HOST,
  port,
  username: USER,
  authMethod: "password",
  password: PASSWORD,
  ...overrides,
});

const open = async (backend: SSHBackend, config: SSHConnectionConfig) => {
  const observed = {
    output: "",
    status: [] as string[],
    exits: [] as number[],
  };
  await backend.spawn(config);
  backend.onData(config.id, (data) => (observed.output += data));
  backend.onStatus(config.id, (event) => observed.status.push(event.text));
  backend.onExit(config.id, (code) => observed.exits.push(code));
  await waitFor(
    `shell of ${config.id}: ${observed.status.at(-1)}`,
    () => backend.getInitializationState(config.id) !== "initializing",
  );
  assert.equal(
    backend.getInitializationState(config.id),
    "ready",
    observed.status.join("\n"),
  );
  return observed;
};

const remainingBootstrapFiles = (token: string | undefined): string[] =>
  fs.readdirSync("/tmp").filter((file) => file.includes(token ?? "?"));

// Session logs are not part of the result.
console.log = (
  (log) =>
  (first: unknown, ...rest: unknown[]) => {
    if (!/^\[(SSH|Jump)/.test(String(first))) log(first, ...rest);
  }
)(console.log);

const target = await startServer();
const echo = net.createServer((socket) => {
  socket.on("error", () => {});
  socket.pipe(socket);
});
const echoPort = await listen(echo);

await runCase(
  "a real shell initializes privately, runs input and reports its exit",
  async () => {
    const backend = new SSHBackend();
    const observed = await open(backend, createConfig("shell", target.port));
    const token = backend.getCommandProtocolToken("shell");
    assert.equal(backend.getRemoteOs("shell"), "unix");
    assert.equal(backend.getCommandShellFamily("shell"), "unix");
    assert.equal(backend.getCommandProtocolAvailability("shell"), true);
    assert.equal(
      target.bootstrapModes.get(`.gyshell-bootstrap-${token}.sh`),
      "600",
      "the staged bootstrap must be owner-only while it exists",
    );
    await waitFor("bootstrap file removal", () => {
      return remainingBootstrapFiles(token).length === 0;
    });
    assert.ok(!observed.output.includes("GYSHELL_READY"));

    assert.deepEqual(target.windowSizes, ["91x27"]);
    backend.resize("shell", 120, 40);
    backend.write("shell", "stty size; echo marker-$((40+2))\r");
    await waitFor("typed command output", () =>
      observed.output.includes("marker-42"),
    );
    assert.match(observed.output, /40 120/);
    assert.ok(observed.output.includes(`gyshell_${token}_precmd`));

    backend.write("shell", "exit 7\r");
    await waitFor("shell exit", () => observed.exits.length > 0);
    assert.deepEqual(observed.exits, [7]);
    await waitFor("connection close", () => target.connections.size === 0);
    assert.equal(backend.getInitializationState("shell"), undefined);
    let lateExit: number | undefined;
    backend.onExit("shell", (code) => (lateExit = code));
    assert.equal(lateExit, 7, "a late subscriber still learns the exit code");
    backend.kill("shell");
  },
);

await runCase("remote files round-trip over real SFTP", async () => {
  const backend = new SSHBackend();
  await open(backend, createConfig("files", target.port));
  const root = path.join(workDirectory, "files");
  assert.equal(await backend.getHomeDir("files"), workDirectory);
  await backend.createDirectory("files", root);
  await backend.writeFile("files", `${root}/note.txt`, "héllo");
  assert.equal(
    (await backend.readFile("files", `${root}/note.txt`)).toString(),
    "héllo",
  );
  await assert.rejects(
    backend.createFile("files", `${root}/note.txt`),
    /already exists/,
  );
  await backend.renamePath("files", `${root}/note.txt`, `${root}/b.txt`);
  assert.deepEqual(
    (await backend.listDirectory("files", root)).map((entry) => entry.name),
    ["b.txt"],
  );
  assert.equal((await backend.statFile("files", `${root}/gone`)).exists, false);

  // What a replaced file is about to become: private while it is written, then as the old one.
  const [old, next] = [`${root}/b.txt`, `${root}/next.txt`];
  const modeOf = (file: string) => (fs.statSync(file).mode & 0o7777).toString(8);
  fs.chmodSync(old, 0o640);
  await backend.createFile("files", next, 0o600);
  await assert.rejects(backend.createFile("files", next, 0o600));
  await backend.writeFileChunk("files", next, 0, Buffer.from("new"), {
    truncate: true,
    close: true,
  });
  assert.equal(modeOf(next), "600");
  await backend.takeOverFileAttributes("files", old, next);
  assert.equal(modeOf(next), "640");
  assert.equal(fs.readFileSync(next, "utf8"), "new");
  assert.equal((await backend.statFile("files", next)).mode, 0o640);
  await backend.restrictMode("files", next, 0o755);
  assert.equal(modeOf(next), "640", "rights are only taken away");
  await backend.restrictMode("files", next, 0o404);
  assert.equal(modeOf(next), "400");
  await backend.createDirectory("files", `${root}/private`, 0o700);
  assert.equal(modeOf(`${root}/private`), "700");
  await backend.deletePath("files", next);
  await backend.deletePath("files", `${root}/private`);

  const payload = randomBytes(700_000);
  const local = path.join(workDirectory, "local.bin");
  fs.writeFileSync(local, payload);
  await backend.uploadFileFromLocalPath("files", local, `${root}/big.bin`);
  await backend.downloadFileToLocalPath(
    "files",
    `${root}/big.bin`,
    `${local}.back`,
  );
  assert.ok(fs.readFileSync(`${local}.back`).equals(payload));

  // The fast way fails: the slow one must not open the file to others.
  const secret = `${root}/secret.bin`;
  await backend.createFile("files", secret, 0o600);
  sftpWrites.failing = 1;
  sftpWrites.modes.clear();
  await backend.uploadFileFromLocalPath("files", local, secret);
  assert.equal(sftpWrites.failing, 0, "the fast way was tried");
  assert.ok(fs.readFileSync(secret).equals(payload));
  assert.deepEqual([...sftpWrites.modes], [0o600]);

  const copy = `${root}/chunks.bin`;
  for (let offset = 0; offset < payload.length; ) {
    const part = await backend.readFileChunk(
      "files",
      `${root}/big.bin`,
      offset,
      256 * 1024,
    );
    await backend.writeFileChunk("files", copy, offset, part.chunk, {
      truncate: offset === 0,
      close: part.eof,
    });
    offset = part.nextOffset;
  }
  assert.ok(fs.readFileSync(copy).equals(payload));
  assert.equal(target.openHandles.size, 0, "no handle may stay open");

  assert.deepEqual(
    await backend.execOnSession("files", "cat; echo err >&2", 5000, {
      stdin: "piped",
    }),
    { stdout: "piped", stderr: "err\n" },
  );
  assert.equal((await backend.getSystemInfo("files")).isRemote, true);
  await backend.deletePath("files", root, { recursive: true });
  assert.equal(fs.existsSync(root), false);
  backend.kill("files");
  await waitFor("connection close", () => target.connections.size === 0);
});

const localPort = await freePort();
const socksPort = await freePort();
const tunnels: SSHConnectionConfig["tunnels"] = [
  {
    id: "local",
    name: "local",
    type: PortForwardType.Local,
    host: HOST,
    port: localPort,
    targetAddress: HOST,
    targetPort: echoPort,
  },
  {
    id: "socks",
    name: "socks",
    type: PortForwardType.Dynamic,
    host: HOST,
    port: socksPort,
  },
  {
    id: "remote",
    name: "remote",
    type: PortForwardType.Remote,
    host: HOST,
    port: 45_678,
    targetAddress: HOST,
    targetPort: echoPort,
  },
];

for (const end of ["kill", "remote exit", "broken transport"] as const) {
  await runCase(
    `tunnels carry data and everything a session opened is released on ${end}`,
    async () => {
      const backend = new SSHBackend();
      const id = `tunnels-${end}`;
      const observed = await open(
        backend,
        createConfig(id, target.port, { tunnels }),
      );
      const token = backend.getCommandProtocolToken(id);

      const viaLocal = await connect(localPort);
      assert.equal(
        String(await exchange(viaLocal, Buffer.from("local"), 5)),
        "local",
      );
      const viaSocks = await connect(socksPort);
      assert.deepEqual(
        [...(await exchange(viaSocks, Buffer.from([5, 1, 0]), 2))],
        [5, 0],
      );
      const port = [echoPort >> 8, echoPort & 0xff];
      const reply = await exchange(
        viaSocks,
        Buffer.from([5, 1, 0, 1, 127, 0, 0, 1, ...port]),
        10,
      );
      assert.equal(reply[1], 0, "the SOCKS request should succeed");
      assert.equal(
        String(await exchange(viaSocks, Buffer.from("socks"), 5)),
        "socks",
      );
      assert.deepEqual([...target.forwards], [`${HOST}:45678`]);
      const [connection] = target.connections;
      const viaRemote = await new Promise<ssh2.ServerChannel>(
        (resolve, reject) =>
          connection.forwardOut(HOST, 45_678, HOST, 1, (error, channel) =>
            error ? reject(error) : resolve(channel as ssh2.ServerChannel),
          ),
      );
      const remoteReply = await new Promise((resolve) => {
        viaRemote.on("data", (data: Buffer) => resolve(String(data)));
        viaRemote.write("remote");
      });
      assert.equal(remoteReply, "remote");

      const chunkFile = path.join(workDirectory, "unfinished.bin");
      await backend.writeFileChunk(id, chunkFile, 0, Buffer.from("half"));
      assert.equal(target.openHandles.size, 1, "a chunk write stays open");

      const accepted = [viaLocal, viaSocks];
      for (const socket of accepted) socket.on("error", () => {});
      if (end === "kill") backend.kill(id);
      else if (end === "remote exit") backend.write(id, "exit 0\r");
      else (connection as any)._sock.destroy();

      await waitFor("connection close", () => target.connections.size === 0);
      await waitFor("tunnel sockets close", () =>
        accepted.every((socket) => socket.destroyed),
      );
      assert.ok(await refusesConnections(localPort), "local listener closed");
      assert.ok(await refusesConnections(socksPort), "SOCKS listener closed");
      await waitFor("remote shell end", () => target.shells.size === 0);
      assert.equal(backend.getInitializationState(id), undefined);
      assert.deepEqual(remainingBootstrapFiles(token), []);
      if (end !== "broken transport") {
        assert.equal(target.forwards.size, 0, "remote forward withdrawn");
        assert.equal(target.openHandles.size, 0, "chunk write handle closed");
      }
      // Only a shell that ended by itself has an exit code.
      assert.deepEqual(observed.exits, [end === "remote exit" ? 0 : -1]);
      target.forwards.clear();
      target.openHandles.clear();
      backend.kill(id);
    },
  );
}

await runCase(
  "a jump host carries the session and ends together with it",
  async () => {
    const key = createPrivateKey();
    const jump = await startServer(key);
    const backend = new SSHBackend();
    const observed = await open(
      backend,
      createConfig("jumped", target.port, {
        jumpHost: createConfig("jump", jump.port, {
          authMethod: "privateKey",
          password: undefined,
          privateKey: key,
        }),
      }),
    );
    assert.ok(observed.status.some((text) => text.includes("Jump host ready")));
    assert.equal(jump.connections.size, 1);
    assert.equal(jump.shells.size, 0, "the shell runs on the target only");
    assert.equal(target.shells.size, 1);
    backend.kill("jumped");
    await waitFor(
      "both connections close",
      () => jump.connections.size + target.connections.size === 0,
    );
    await jump.close();
  },
);

/** Stops a server together with the connections it still has. */
const closeAbruptly = async (server: TestServer): Promise<void> => {
  const closed = server.close();
  for (const connection of server.connections)
    (connection as any)._sock.destroy();
  await closed;
};

/** Connects where that must fail, and returns what the user is told. */
const expectFailure = async (
  backend: SSHBackend,
  config: SSHConnectionConfig,
): Promise<string> => {
  const status: string[] = [];
  let exits = 0;
  await backend.spawn(config);
  backend.onStatus(config.id, (event) => status.push(event.text));
  backend.onExit(config.id, () => (exits += 1));
  const logError = console.error;
  console.error = () => {};
  await waitFor("failed connection", () => exits > 0);
  await new Promise((resolve) => setTimeout(resolve, 50));
  console.error = logError;
  assert.equal(exits, 1);
  return status.join("\n");
};

await runCase(
  "a host is trusted on the first connection and refused once its key changes",
  async () => {
    const knownHostsPath = path.join(workDirectory, "data", "ssh_known_hosts");
    const connectOnce = async (server: TestServer) => {
      const backend = new SSHBackend({ knownHostsPath });
      const { status } = await open(backend, createConfig("k", server.port));
      await backend.close();
      return status.join("\n");
    };
    const stored = () => fs.readFileSync(knownHostsPath, "utf8");

    const real = await startServer();
    const { port } = real;
    const first = await connectOnce(real);
    assert.match(first, /First connection to \[127\.0\.0\.1\]:\d+/);
    assert.equal(fs.statSync(knownHostsPath).mode & 0o777, 0o600);
    // OpenSSH reads the same entry, and shows the fingerprint the user was told.
    const name = `[${HOST}]:${port}`;
    const keygen = (...args: string[]) =>
      spawnSync("ssh-keygen", [...args, "-f", knownHostsPath], {
        encoding: "utf8",
      });
    const listed = keygen("-l", "-F", name).stdout;
    const fingerprint = /SHA256:\S+/.exec(listed)?.[0];
    assert.ok(fingerprint && first.includes(fingerprint), listed);

    const before = stored();
    assert.ok(!(await connectOnce(real)).includes("host key"));
    assert.equal(stored(), before, "a known key is not stored again");
    await waitFor("connection close", () => real.connections.size === 0);
    await real.close();

    const impostor = await startServer(undefined, undefined, port);
    const backend = new SSHBackend({ knownHostsPath });
    const refused = await expectFailure(backend, createConfig("k", port));
    assert.match(refused, /host key of \S+ has changed\. Known: ECDSA SHA256:/);
    assert.ok(refused.includes(fingerprint), "the known key is named");
    assert.ok(
      refused.includes(`ssh-keygen -R "${name}" -f "${knownHostsPath}"`),
    );
    assert.deepEqual(impostor.passwords, [], "no password may be sent");
    assert.equal(stored(), before);

    assert.equal(keygen("-R", name).status, 0);
    assert.match(await connectOnce(impostor), /First connection/);
    assert.deepEqual(impostor.passwords, [PASSWORD]);
    await impostor.close();
  },
);

await runCase(
  "a server with several keys is asked for the one that is known",
  async () => {
    const knownHostsPath = path.join(workDirectory, "several_known_hosts");
    const rsa = ssh2.utils.generateKeyPairSync("rsa", { bits: 2048 }).private;
    const config = async (server: TestServer) => {
      const backend = new SSHBackend({ knownHostsPath });
      await open(backend, createConfig("several", server.port));
      await backend.close();
    };
    const old = await startServer(undefined, [rsa]);
    await config(old);
    await old.close();
    // ssh2 would take the ECDSA key by itself, which is not the known one.
    const upgraded = await startServer(
      undefined,
      [createPrivateKey(), rsa],
      old.port,
    );
    await config(upgraded);
    assert.equal(
      fs.readFileSync(knownHostsPath, "utf8").match(/^\[/gm)?.length,
      1,
    );
    await upgraded.close();
  },
);

await runCase("a host key that cannot be checked is not accepted", async () => {
  // Reading a directory fails, as reading a file without permission does.
  const backend = new SSHBackend({ knownHostsPath: workDirectory });
  const passwordsBefore = target.passwords.length;
  assert.match(
    await expectFailure(backend, createConfig("unreadable", target.port)),
    /Cannot check the host key/,
  );
  assert.equal(target.passwords.length, passwordsBefore);
});

await runCase(
  "jump hosts are checked too, and an address behind another one is another host",
  async () => {
    const knownHostsPath = path.join(workDirectory, "jump_known_hosts");
    const backend = new SSHBackend({ knownHostsPath });
    const viaJump = (id: string, jumpPort: number, targetPort: number) =>
      createConfig(id, targetPort, { jumpHost: createConfig("j", jumpPort) });
    const connectOnce = async (config: SSHConnectionConfig) => {
      await open(backend, config);
      await backend.close();
    };
    const jumpA = await startServer();
    const jumpB = await startServer();
    const site = await startServer();
    await connectOnce(viaJump("a", jumpA.port, site.port));
    await waitFor("connection close", () => site.connections.size === 0);
    await site.close();
    // The same private address at another site is another machine.
    const otherSite = await startServer(undefined, undefined, site.port);
    await connectOnce(viaJump("b", jumpB.port, otherSite.port));
    assert.match(
      await expectFailure(backend, viaJump("a", jumpA.port, otherSite.port)),
      /host key of \S+\/via\/\S+ has changed/,
    );
    await otherSite.close();

    await waitFor("connection close", () => jumpA.connections.size === 0);
    await jumpA.close();
    const impostor = await startServer(undefined, undefined, jumpA.port);
    assert.match(
      await expectFailure(backend, viaJump("a", jumpA.port, target.port)),
      new RegExp(`host key of \\[127.0.0.1\\]:${jumpA.port} has changed`),
    );
    assert.deepEqual(impostor.passwords, []);
    await impostor.close();
    await jumpB.close();
  },
);

await runCase(
  "the connection of a peer transfer takes only the jump host its session came through",
  async () => {
    const jump = await startServer();
    // Nothing can be stored: only the session knows its jump host's key.
    const knownHostsPath = path.join(workDirectory, "file", "ssh_known_hosts");
    fs.writeFileSync(path.dirname(knownHostsPath), "");
    fs.mkdirSync(path.join(workDirectory, "readable"));
    const backend = new SSHBackend({ knownHostsPath }) as any;
    backend.hostKeys.read = () => "";
    const config = createConfig("peer", target.port, {
      jumpHost: createConfig("j", jump.port),
    });
    const { status } = await open(backend, config);
    assert.match(
      status.join("\n"),
      /could not be saved, so it is only checked/,
    );
    const session = backend.sessions.get("peer");
    const openExecutor = () =>
      backend.routes.openAgentExecutorClient(session, "/tmp/no-agent.sock");
    const executor = await openExecutor();
    assert.ok(executor, "the real jump host is accepted");
    executor.end();
    // The target itself is held to the key its session saw, too.
    const { observedHostKey } = session;
    session.observedHostKey = Buffer.from("another key");
    assert.equal(await openExecutor(), null);
    session.observedHostKey = observedHostKey;

    // The jump host is replaced while the session is up, and its key forgotten.
    await closeAbruptly(jump);
    const impostor = await startServer(undefined, undefined, jump.port);
    assert.match(
      await expectFailure(backend, { ...config, id: "again" }),
      /has changed/,
      "a key that could not be saved still counts until GyShell quits",
    );
    backend.hostKeys.unsavedText = "";
    const { error } = console;
    console.error = () => {};
    assert.equal(await openExecutor(), null);
    console.error = error;
    assert.deepEqual(impostor.passwords, [], "no password may be sent");
    await backend.close();
    await impostor.close();
    await waitFor("connection close", () => target.connections.size === 0);
  },
);

await runCase(
  "every entry ssh-keygen can leave in the file still counts",
  async () => {
    const knownHostsPath = path.join(workDirectory, "edited_known_hosts");
    const server = await startServer();
    const { port } = server;
    const connectOnce = async () => {
      const backend = new SSHBackend({ knownHostsPath });
      const { status } = await open(backend, createConfig("e", port));
      await backend.close();
      return status.join("\n");
    };
    await connectOnce();
    const entry = fs.readFileSync(knownHostsPath, "utf8");
    // Hashed names, as after `ssh-keygen -H`.
    assert.equal(
      spawnSync("ssh-keygen", ["-H", "-f", knownHostsPath]).status,
      0,
    );
    const hashed = fs.readFileSync(knownHostsPath, "utf8");
    assert.ok(hashed.includes("|1|") && !hashed.includes(HOST));
    assert.ok(!(await connectOnce()).includes("First connection"));
    assert.equal(fs.readFileSync(knownHostsPath, "utf8"), hashed);
    await waitFor("connection close", () => server.connections.size === 0);
    await server.close();

    const impostor = await startServer(undefined, undefined, port);
    const refusal = () =>
      expectFailure(
        new SSHBackend({ knownHostsPath }),
        createConfig("e", port),
      );
    assert.match(await refusal(), /has changed/);
    // A line cut short is no reason to trust any key.
    fs.writeFileSync(knownHostsPath, entry.replace(/ ecdsa\S+ \S+/, ""));
    assert.match(await refusal(), /its entry is damaged\. Delete its line in/);
    assert.deepEqual(impostor.passwords, []);
    await impostor.close();
  },
);

await runCase("an HTTP proxy carries the session through CONNECT", async () => {
  const requests: string[] = [];
  const tunnels = new Set<net.Socket>();
  const proxy = http.createServer((_request, response) => response.end());
  proxy.on("connect", (request, client: net.Socket, head) => {
    tunnels.add(client);
    client.on("error", () => {});
    requests.push(`${request.url} ${request.headers.host}`);
    const expected = `Basic ${Buffer.from("né:p:w").toString("base64")}`;
    if (request.headers["proxy-authorization"] !== expected) {
      client.end("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n");
      return;
    }
    const [host, port] = request.url!.split(":");
    const upstream = net.connect(Number(port), host);
    upstream.on("error", () => client.destroy());
    // The answer and the server's greeting in one packet.
    upstream.once("data", (greeting) => {
      client.write(
        Buffer.concat([Buffer.from("HTTP/1.1 200 OK\r\n\r\n"), greeting]),
      );
      upstream.pipe(client);
    });
    upstream.write(head);
    client.pipe(upstream);
  });
  const proxyPort = await listen(proxy);
  const backend = new SSHBackend();
  const viaProxy = (id: string, port: number, password?: string) =>
    createConfig(id, target.port, {
      proxy: {
        id: "proxy",
        name: "proxy",
        type: "http",
        host: HOST,
        port,
        ...(password ? { username: "né", password } : {}),
      },
    });

  const observed = await open(backend, viaProxy("proxied", proxyPort, "p:w"));
  backend.write("proxied", "echo through-$((40+2))\r");
  await waitFor("typed command output", () =>
    observed.output.includes("through-42"),
  );
  assert.deepEqual(requests, [`${HOST}:${target.port} ${HOST}:${target.port}`]);
  await backend.close();
  await waitFor("proxy tunnel close", () =>
    [...tunnels].every((socket) => socket.destroyed),
  );

  assert.match(
    await expectFailure(backend, viaProxy("refused", proxyPort)),
    /HTTP proxy \S+ refused to connect to \S+: 407 Proxy Authentication Required/,
  );
  // A SOCKS5 server hangs up on anything that does not start with a 5.
  const socks = net.createServer((socket) => {
    socket.on("error", () => {});
    socket.once("data", () => socket.destroy());
  });
  const socksServerPort = await listen(socks);
  assert.match(
    await expectFailure(backend, viaProxy("socks", socksServerPort)),
    /if it is a SOCKS5 proxy, change its type/,
  );
  socks.close();

  // A proxy that never answers must not outlive a closed tab.
  const silent = net.createServer((socket) => {
    tunnels.add(socket);
    socket.on("error", () => {});
    socket.resume();
  });
  const silentPort = await listen(silent);
  tunnels.clear();
  await backend.spawn(viaProxy("silent", silentPort));
  await waitFor("proxy connection", () => tunnels.size === 1);
  backend.kill("silent");
  await waitFor(
    "abandoned proxy connection close",
    () => [...tunnels].every((socket) => socket.destroyed),
    // well before the proxy timeout would close it anyway
    3_000,
  );
  silent.close();
  proxy.close();
});

for (const end of [
  "kill",
  "remote exit",
  "app exit",
  "connection loss",
] as const) {
  await runCase(
    end === "connection loss"
      ? "nothing is waited for once the connection is gone"
      : `a PowerShell session leaves no file on the host after ${end}`,
    async () => {
      const backend = new SSHBackend();
      const id = `sidecar-${end}`;
      await open(backend, createConfig(id, target.port));
      // There is no PowerShell here: stage its files over the real channel.
      const session = (backend as any).sessions.get(id);
      const temp = path.join(workDirectory, "temp");
      const directory = path.join(temp, "GyShell/prompt-markers");
      fs.mkdirSync(directory, { recursive: true });
      session.remote.remoteOs = "windows";
      session.exec = async () => ({
        stdout: JSON.stringify({ Version: "10.0.26100", TempPath: temp }),
        stderr: "",
      });
      await session.sidecar.bootstrap();
      const { promptMarkerPath, commandOutputPath } = session.sidecar;
      assert.equal(fs.readdirSync(directory).length, 1);
      fs.writeFileSync(promptMarkerPath, "marker");
      fs.writeFileSync(`${promptMarkerPath}.input-revision`, "0:0");
      fs.writeFileSync(commandOutputPath, "secret output");

      if (end === "connection loss") {
        let exited = false;
        backend.onExit(id, () => (exited = true));
        for (const connection of target.connections)
          (connection as any)._sock.end();
        await waitFor("exit", () => exited);
        const from = Date.now();
        await backend.close();
        assert.ok(Date.now() - from < 1_000, "closing must not wait");
        fs.rmSync(temp, { recursive: true });
      } else if (end === "kill") backend.kill(id);
      else if (end === "remote exit") backend.write(id, "exit 0\r");
      else {
        await backend.close();
        assert.ok(!fs.existsSync(temp) || !fs.readdirSync(temp).length);
      }
      await waitFor("connection close", () => target.connections.size === 0);
      assert.deepEqual(fs.existsSync(temp) ? fs.readdirSync(temp) : [], []);
    },
  );
}

await runCase(
  "a rejected login and an unreachable jump host fail as status and exit",
  async () => {
    const backend = new SSHBackend();
    const attempt = (config: SSHConnectionConfig) =>
      expectFailure(backend, config);
    assert.match(
      await attempt(createConfig("denied", target.port, { password: "no" })),
      /authentication methods failed/,
    );
    assert.match(
      await attempt(
        createConfig("unreachable", target.port, {
          jumpHost: createConfig("closed", await freePort()),
        }),
      ),
      /Connection failed: connect ECONNREFUSED/,
    );
    await waitFor("connection close", () => target.connections.size === 0);
  },
);

echo.close();
await target.close();
fs.rmSync(workDirectory, { recursive: true, force: true });
// Nothing calls process.exit(): a leaked timer, socket or listener would keep
// this process alive until the watchdog reports it.
setTimeout(() => {
  console.error("Still open:", process.getActiveResourcesInfo());
  process.exit(1);
}, 40_000).unref();
