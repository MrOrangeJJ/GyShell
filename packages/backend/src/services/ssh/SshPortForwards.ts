import * as net from "net";
import type * as ssh2 from "ssh2";
import type { SSHConnectionConfig } from "../../types";
import { createRouteAbortError } from "./SshConnectionRoutes";

type SshTunnelConfig = NonNullable<SSHConnectionConfig["tunnels"]>[number];

/** Ties an accepted client socket to the session. False means it is already over. */
function bindAcceptedSocketLifetime(
  sock: net.Socket,
  signal: AbortSignal,
): boolean {
  if (signal.aborted) {
    sock.destroy();
    return false;
  }
  let cleaned = false;
  const cleanup = (): void => {
    if (cleaned) return;
    cleaned = true;
    signal.removeEventListener("abort", onAbort);
    sock.removeListener("error", onError);
    sock.removeListener("close", cleanup);
  };
  const onAbort = (): void => {
    sock.destroy();
  };
  const onError = (): void => {
    sock.destroy();
  };
  sock.on("error", onError);
  sock.once("close", cleanup);
  signal.addEventListener("abort", onAbort, { once: true });
  if (signal.aborted) {
    onAbort();
    return false;
  }
  return true;
}

/** Relays both directions; closing either end closes the other. */
function joinSocketAndChannel(
  sock: net.Socket,
  stream: ssh2.ClientChannel,
): void {
  sock.pipe(stream);
  stream.pipe(sock);
  stream.on("close", () => sock.destroy());
  sock.on("close", () => {
    try {
      stream.close();
    } catch {}
  });
}

export function listenForwardServer(
  server: net.Server,
  host: string,
  port: number,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) return Promise.reject(createRouteAbortError());
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const onRuntimeError = (error: Error): void => {
      console.error("[SSH] Port forward server error after listen:", error);
    };
    const removeRuntimeErrorHandler = (): void => {
      server.removeListener("error", onRuntimeError);
    };
    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      server.removeListener("error", onError);
      signal.removeEventListener("abort", onAbort);
      if (error) reject(error);
      else resolve();
    };
    const onError = (error: Error): void => finish(error);
    const onAbort = (): void => {
      try {
        server.close();
      } catch {}
      finish(createRouteAbortError());
    };
    server.once("error", onError);
    server.once("close", removeRuntimeErrorHandler);
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) {
      onAbort();
      return;
    }
    try {
      server.listen(port, host, () => {
        server.on("error", onRuntimeError);
        finish();
      });
    } catch (error) {
      finish(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

function requestRemoteForward(
  client: ssh2.Client,
  host: string,
  port: number,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) return Promise.reject(createRouteAbortError());
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      if (error) reject(error);
      else resolve();
    };
    const onAbort = (): void => finish(createRouteAbortError());
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) {
      onAbort();
      return;
    }
    try {
      client.forwardIn(host, port, (error) => {
        if (settled) {
          if (!error) {
            try {
              client.unforwardIn(host, port);
            } catch {}
          }
          return;
        }
        finish(error || undefined);
      });
    } catch (error) {
      finish(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

/** Exact-length reads for the SOCKS handshake; surplus bytes stay buffered. */
class SocksHandshakeReader {
  private buf = Buffer.alloc(0);

  constructor(
    private readonly sock: net.Socket,
    private readonly signal: AbortSignal,
  ) {}

  async read(n: number): Promise<Buffer> {
    const { sock, signal } = this;
    while (this.buf.length < n) {
      if (signal.aborted) throw createRouteAbortError();
      if (sock.destroyed) {
        throw new Error("SOCKS client socket closed during handshake.");
      }
      const chunk = await new Promise<Buffer>((resolve, reject) => {
        let settled = false;
        const cleanup = (): void => {
          sock.removeListener("data", onData);
          sock.removeListener("error", onError);
          sock.removeListener("close", onClose);
          sock.removeListener("end", onClose);
          signal.removeEventListener("abort", onAbort);
        };
        const finish = (data?: Buffer, error?: Error): void => {
          if (settled) return;
          settled = true;
          cleanup();
          if (error) reject(error);
          else resolve(data ?? Buffer.alloc(0));
        };
        const onData = (data: Buffer): void => finish(data);
        const onError = (error: Error): void => finish(undefined, error);
        const onClose = (): void =>
          finish(
            undefined,
            new Error("SOCKS client socket closed during handshake."),
          );
        const onAbort = (): void => finish(undefined, createRouteAbortError());
        sock.once("data", onData);
        sock.once("error", onError);
        sock.once("close", onClose);
        sock.once("end", onClose);
        signal.addEventListener("abort", onAbort, { once: true });
        if (signal.aborted) onAbort();
      });
      this.buf = Buffer.concat([this.buf, chunk]);
    }
    const out = this.buf.subarray(0, n);
    this.buf = this.buf.subarray(n);
    return out;
  }

  /** Bytes the client sent after its request, before the tunnel was open. */
  takeRest(): Buffer {
    const rest = this.buf;
    this.buf = Buffer.alloc(0);
    return rest;
  }
}

/** Answers one SOCKS5 CONNECT client and tunnels it to the requested host. */
async function serveSocksClient(
  client: ssh2.Client,
  sock: net.Socket,
  signal: AbortSignal,
): Promise<void> {
  const input = new SocksHandshakeReader(sock, signal);
  try {
    if (signal.aborted) throw createRouteAbortError();
    const hello = await input.read(2);
    if (hello[0] !== 0x05) throw new Error("SOCKS version mismatch");
    const nMethods = hello[1];
    const methods = await input.read(nMethods);
    const wantsAuth = false;
    const method = wantsAuth ? 0x02 : 0x00;
    if (!methods.includes(method)) {
      sock.write(Buffer.from([0x05, 0xff]));
      sock.destroy();
      return;
    }
    sock.write(Buffer.from([0x05, method]));

    const reqHead = await input.read(4);
    if (reqHead[0] !== 0x05) throw new Error("SOCKS request version mismatch");
    const cmd = reqHead[1];
    const atyp = reqHead[3];
    if (cmd !== 0x01) {
      sock.write(Buffer.from([0x05, 0x07, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
      sock.destroy();
      return;
    }

    let dstAddr = "";
    if (atyp === 0x01) {
      const a = await input.read(4);
      dstAddr = `${a[0]}.${a[1]}.${a[2]}.${a[3]}`;
    } else if (atyp === 0x03) {
      const l = await input.read(1);
      const name = await input.read(l[0]);
      dstAddr = name.toString("utf8");
    } else if (atyp === 0x04) {
      const a = await input.read(16);
      const parts: string[] = [];
      for (let i = 0; i < 16; i += 2) {
        parts.push(((a[i] << 8) | a[i + 1]).toString(16));
      }
      dstAddr = parts.join(":");
    } else {
      throw new Error("Unknown ATYP");
    }
    const p = await input.read(2);
    const dstPort = (p[0] << 8) | p[1];

    if (signal.aborted) throw createRouteAbortError();

    client.forwardOut(
      sock.remoteAddress ?? "127.0.0.1",
      sock.remotePort ?? 0,
      dstAddr,
      dstPort,
      (err, stream) => {
        if (signal.aborted || sock.destroyed) {
          try {
            stream?.destroy();
          } catch {}
          sock.destroy();
          return;
        }
        if (err || !stream) {
          sock.write(Buffer.from([0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
          sock.destroy();
          return;
        }
        sock.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
        const early = input.takeRest();
        if (early.length) stream.write(early);
        joinSocketAndChannel(sock, stream);
      },
    );
  } catch {
    sock.destroy();
  }
}

/**
 * The tunnels of one session. Owns every local listener and every forward
 * requested from the server until release().
 */
export class SshPortForwards {
  private readonly forwardServers: net.Server[] = [];
  private readonly remoteForwards: Array<{ host: string; port: number }> = [];
  private remoteForwardHandlerInstalled = false;

  constructor(private readonly client: ssh2.Client) {}

  /** `signal` ends the setup and every connection accepted later on. */
  async open(
    tunnels: SSHConnectionConfig["tunnels"],
    signal: AbortSignal,
  ): Promise<void> {
    if (signal.aborted) throw createRouteAbortError();
    if (!tunnels?.length) return;

    const remoteTunnels = tunnels.filter((t) => t.type === "Remote");
    if (remoteTunnels.length && !this.remoteForwardHandlerInstalled) {
      this.remoteForwardHandlerInstalled = true;
      this.acceptRemoteConnections(remoteTunnels, signal);
    }

    for (const t of tunnels) {
      if (signal.aborted) throw createRouteAbortError();
      if (t.type === "Local" || t.type === "Dynamic") {
        const server =
          t.type === "Local"
            ? this.createLocalServer(t, signal)
            : this.createSocksServer(signal);
        await listenForwardServer(server, t.host, t.port, signal);
        if (signal.aborted) {
          server.close();
          throw createRouteAbortError();
        }
        this.forwardServers.push(server);
      } else if (t.type === "Remote") {
        await requestRemoteForward(this.client, t.host, t.port, signal);
        if (signal.aborted) throw createRouteAbortError();
        this.remoteForwards.push({ host: t.host, port: t.port });
      }
    }
  }

  /** Stops listening and withdraws the remote forwards. Safe to repeat. */
  release(): void {
    this.close(this.forwardServers, this.remoteForwards);
  }

  /** Releases what a setup step still added after the session had ended. */
  releaseLate(): void {
    this.close(this.forwardServers.splice(0), this.remoteForwards.splice(0));
  }

  private close(
    forwardServers: net.Server[],
    remoteForwards: Array<{ host: string; port: number }>,
  ): void {
    for (const server of forwardServers) {
      try {
        server.close();
      } catch {}
    }
    for (const remoteForward of remoteForwards) {
      try {
        this.client.unforwardIn(remoteForward.host, remoteForward.port);
      } catch {}
    }
  }

  private acceptRemoteConnections(
    remoteTunnels: SshTunnelConfig[],
    signal: AbortSignal,
  ): void {
    this.client.on("tcp connection", (info: any, accept, reject) => {
      if (signal.aborted) {
        reject?.();
        return;
      }
      const match = remoteTunnels.find(
        (t) => t.host === info.destIP && t.port === info.destPort,
      );
      if (!match || !match.targetAddress || !match.targetPort) {
        reject?.();
        return;
      }
      const upstream = net.connect(match.targetPort, match.targetAddress);
      upstream.once("error", () => {
        try {
          reject?.();
        } catch {}
      });
      const ch = accept();
      ch.on("data", (d: Buffer) => upstream.write(d));
      upstream.on("data", (d) => ch.write(d));
      ch.on("close", () => upstream.destroy());
      upstream.on("close", () => {
        try {
          ch.close();
        } catch {}
      });
    });
  }

  private createLocalServer(
    t: SshTunnelConfig,
    signal: AbortSignal,
  ): net.Server {
    return net.createServer((sock) => {
      if (!bindAcceptedSocketLifetime(sock, signal)) return;
      const srcAddr = sock.remoteAddress ?? "127.0.0.1";
      const srcPort = sock.remotePort ?? 0;
      const dstAddr = t.targetAddress ?? "127.0.0.1";
      const dstPort = t.targetPort ?? 0;
      this.client.forwardOut(
        srcAddr,
        srcPort,
        dstAddr,
        dstPort,
        (err, stream) => {
          if (signal.aborted || sock.destroyed) {
            try {
              stream?.destroy();
            } catch {}
            sock.destroy();
            return;
          }
          if (err || !stream) {
            sock.destroy();
            return;
          }
          joinSocketAndChannel(sock, stream);
        },
      );
    });
  }

  private createSocksServer(signal: AbortSignal): net.Server {
    return net.createServer((sock) => {
      if (!bindAcceptedSocketLifetime(sock, signal)) return;
      void serveSocksClient(this.client, sock, signal);
    });
  }
}
