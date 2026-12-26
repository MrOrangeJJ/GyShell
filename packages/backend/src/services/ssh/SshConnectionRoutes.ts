import * as fs from "fs";
import * as net from "net";
import { SocksClient } from "socks";
import * as ssh2 from "ssh2";
import type { TerminalConnectionStatusFlags } from "@gyshell/shared";
import type {
  SSHConnectionConfig,
  TerminalConnectionStatusLevel,
} from "../../types";
import { connectViaHttpProxy } from "./httpProxyTunnel";
import { hostKeyName, requireHostKey, type SshHostKeys } from "./SshHostKeys";

const SSH_CONNECT_READY_TIMEOUT_MS = 20_000;
const SSH_KEEPALIVE_INTERVAL_MS = 30_000;
const SSH_KEEPALIVE_COUNT_MAX = 3;
const SSH_DIRECT_CONTROL_READY_TIMEOUT_MS = 4_000;

type SshStatusReporter = (
  level: TerminalConnectionStatusLevel,
  text: string,
  flags?: TerminalConnectionStatusFlags,
) => void;

interface SshRouteConnectOptions {
  signal?: AbortSignal;
  readyTimeoutMs?: number;
  forwardTimeoutMs?: number;
  /** Told the key of each jump host that was accepted, by hostKeyName(). */
  onJumpHostKey?: (name: string, key: Buffer) => void;
  /** Accepts these keys only, whatever is stored: the route of a running session. */
  requiredJumpHostKeys?: ReadonlyMap<string, Buffer>;
}

/** What an executor connection needs to know about the session it repeats. */
interface SshExecutorTarget {
  sshConfig?: SSHConnectionConfig;
  observedHostKey?: Buffer;
  jumpHostKeys?: ReadonlyMap<string, Buffer>;
}

export const createRouteAbortError = (): Error => {
  const error = new Error("SSH route setup was cancelled.");
  error.name = "AbortError";
  return error;
};

export function buildBaseConnectConfig(
  sshConfig: SSHConnectionConfig,
  sock?: ssh2.ConnectConfig["sock"],
): ssh2.ConnectConfig {
  return {
    host: sshConfig.host,
    port: sshConfig.port,
    username: sshConfig.username,
    readyTimeout: SSH_CONNECT_READY_TIMEOUT_MS,
    keepaliveInterval: SSH_KEEPALIVE_INTERVAL_MS,
    keepaliveCountMax: SSH_KEEPALIVE_COUNT_MAX,
    ...(sock ? { sock } : {}),
  };
}

/**
 * Fills in the password or the private key. An unreadable key file is returned
 * instead of thrown, because each caller reports it differently.
 */
export function applyAuthentication(
  connectConfig: ssh2.ConnectConfig,
  sshConfig: SSHConnectionConfig,
): Error | undefined {
  let keyFileError: Error | undefined;
  if (sshConfig.authMethod === "password") {
    connectConfig.password = sshConfig.password;
  } else if (sshConfig.authMethod === "privateKey") {
    if (sshConfig.privateKey) {
      connectConfig.privateKey = sshConfig.privateKey;
    } else if (sshConfig.privateKeyPath) {
      try {
        connectConfig.privateKey = fs.readFileSync(sshConfig.privateKeyPath);
      } catch (error) {
        keyFileError = error as Error;
      }
    }
    if (sshConfig.passphrase) {
      connectConfig.passphrase = sshConfig.passphrase;
    }
  }
  return keyFileError;
}

async function connectViaSocks5Proxy(opts: {
  proxyHost: string;
  proxyPort: number;
  proxyUsername?: string;
  proxyPassword?: string;
  dstHost: string;
  dstPort: number;
}): Promise<net.Socket> {
  const info = await SocksClient.createConnection({
    proxy: {
      host: opts.proxyHost,
      port: opts.proxyPort,
      type: 5,
      userId: opts.proxyUsername,
      password: opts.proxyPassword,
    },
    command: "connect",
    destination: {
      host: opts.dstHost,
      port: opts.dstPort,
    },
    timeout: 10000, // 10s timeout for proxy handshake
  });

  return info.socket;
}

async function awaitRouteSocketWithCancellation(
  socketPromise: Promise<net.Socket>,
  signal?: AbortSignal,
): Promise<net.Socket> {
  if (!signal) return await socketPromise;
  if (signal.aborted) throw createRouteAbortError();
  return await new Promise<net.Socket>((resolve, reject) => {
    let settled = false;
    const finish = (socket?: net.Socket, error?: Error): void => {
      if (settled) {
        try {
          socket?.destroy();
        } catch {}
        return;
      }
      settled = true;
      signal.removeEventListener("abort", onAbort);
      if (error || !socket) reject(error || createRouteAbortError());
      else resolve(socket);
    };
    const onAbort = (): void => finish(undefined, createRouteAbortError());
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) {
      onAbort();
      return;
    }
    void socketPromise
      .then((socket) => finish(socket))
      .catch((error) => finish(undefined, error as Error));
  });
}

/** One jump host being connected, with the socket that carries it (if any). */
interface JumpConnection {
  jumpId: string;
  jumpClient: ssh2.Client;
  jumpSock?: net.Socket;
  signal?: AbortSignal;
  /** Checks the jump host's own key. */
  guardHostKey: (connectConfig: ssh2.ConnectConfig) => void;
}

function connectJumpClient(
  { jumpId, jumpClient, jumpSock, signal, guardHostKey }: JumpConnection,
  jumpHost: SSHConnectionConfig,
  readyTimeoutMs: number,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const closeRoute = (): void => {
      try {
        jumpClient.end();
      } catch {}
      try {
        jumpSock?.destroy();
      } catch {}
    };
    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (error) {
        closeRoute();
        reject(error);
      } else {
        resolve();
      }
    };
    const onAbort = (): void => finish(createRouteAbortError());
    const jumpConnectConfig = buildBaseConnectConfig(jumpHost, jumpSock);
    jumpConnectConfig.readyTimeout = readyTimeoutMs;
    guardHostKey(jumpConnectConfig);

    const keyFileError = applyAuthentication(jumpConnectConfig, jumpHost);
    if (keyFileError) {
      finish(
        new Error(
          `${jumpId} Failed to read private key: ${keyFileError.message}`,
        ),
      );
      return;
    }

    jumpClient.once("ready", () => {
      console.log(`${jumpId} Jump host connection READY.`);
      finish();
    });

    // A failed handshake may emit both the underlying socket error and a
    // later "Connection lost before handshake" protocol error. The
    // promise settles once, but the client must retain an error listener
    // until it is fully closed.
    jumpClient.on("error", (err) => {
      console.error(`${jumpId} Jump host connection ERROR:`, err);
      finish(err);
    });
    jumpClient.once("close", () => {
      finish(new Error(`${jumpId} Jump host closed before becoming ready.`));
    });
    timer = setTimeout(
      () => finish(new Error(`${jumpId} Jump host connection timed out.`)),
      readyTimeoutMs,
    );
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) {
      onAbort();
      return;
    }
    try {
      jumpClient.connect(jumpConnectConfig);
    } catch (error) {
      finish(error as Error);
    }
  });
}

/** Opens the stream to the target and ties the jump connection to its life. */
function forwardThroughJumpClient(
  { jumpId, jumpClient, jumpSock, signal }: JumpConnection,
  destination: SSHConnectionConfig,
  timeoutMs: number,
): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (stream?: ssh2.ClientChannel, error?: Error): void => {
      if (settled) {
        try {
          stream?.close();
        } catch {}
        return;
      }
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (error || !stream) {
        try {
          jumpClient.end();
        } catch {}
        try {
          jumpSock?.destroy();
        } catch {}
        reject(error || new Error(`${jumpId} Jump forwarding failed.`));
        return;
      }
      console.log(`${jumpId} forwardOut SUCCESS. Tunnel established.`);
      // Keep the jump chain alive exactly as long as the returned stream.
      stream.once("close", () => {
        console.log(
          `${jumpId} Tunnel stream closed, ending jump client connection.`,
        );
        jumpClient.end();
      });
      resolve(stream as unknown as net.Socket);
    };
    const onAbort = (): void => finish(undefined, createRouteAbortError());
    timer = setTimeout(
      () =>
        finish(undefined, new Error(`${jumpId} Jump forwarding timed out.`)),
      timeoutMs,
    );
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) {
      onAbort();
      return;
    }
    try {
      jumpClient.forwardOut(
        "127.0.0.1",
        0,
        destination.host,
        destination.port,
        (err, stream) => {
          if (err) {
            console.error(
              `${jumpId} forwardOut FAILED to ${destination.host}:`,
              err,
            );
            finish(
              undefined,
              new Error(
                `${jumpId} Jump host failed to forward to ${destination.host}: ${err.message}`,
              ),
            );
            return;
          }
          finish(stream);
        },
      );
    } catch (error) {
      finish(undefined, error as Error);
    }
  });
}

/**
 * Opens the connections that lead to a host: through proxies, through nested
 * jump hosts, and the short-lived agent-forwarding connection of a peer
 * transfer. Every intermediate connection ends with the socket that is
 * returned, or here when the route fails or is cancelled.
 */
export class SshConnectionRoutes {
  constructor(private readonly hostKeys: SshHostKeys) {}

  createSshClient(): ssh2.Client {
    return new ssh2.Client();
  }

  async buildConnectSocketIfNeeded(
    sshConfig: SSHConnectionConfig,
    status: SshStatusReporter,
    options: SshRouteConnectOptions = {},
  ): Promise<net.Socket | undefined> {
    if (options.signal?.aborted) throw createRouteAbortError();
    const routeReadyTimeoutMs =
      options.readyTimeoutMs ?? SSH_CONNECT_READY_TIMEOUT_MS;
    const routeForwardTimeoutMs =
      options.forwardTimeoutMs ?? routeReadyTimeoutMs;
    // 1. Handle Jump Host (Recursive)
    if (sshConfig.jumpHost) {
      const { jumpHost } = sshConfig;
      const jumpId = `[Jump:${jumpHost.host}]`;
      console.log(`${jumpId} Starting jump host connection flow...`);
      status(
        "info",
        `${jumpId} Establishing tunnel via jump host ${sshConfig.jumpHost.host}...`,
      );

      const jumpClient = this.createSshClient();

      // Recursive call to handle nested jump hosts or proxies for the jump host itself
      const jumpSock = await this.buildConnectSocketIfNeeded(
        sshConfig.jumpHost,
        status,
        options,
      );
      if (jumpSock) {
        console.log(
          `${jumpId} Jump host will itself connect via a proxy/nested jump.`,
        );
      }

      const jump: JumpConnection = {
        jumpId,
        jumpClient,
        jumpSock,
        signal: options.signal,
        guardHostKey: (connectConfig) => {
          const name = hostKeyName(jumpHost);
          if (options.requiredJumpHostKeys) {
            const key = options.requiredJumpHostKeys.get(name);
            requireHostKey(connectConfig, key);
            return;
          }
          this.hostKeys.guard(connectConfig, jumpHost, status, (key) =>
            options.onJumpHostKey?.(name, key),
          );
        },
      };
      await connectJumpClient(jump, jumpHost, routeReadyTimeoutMs);

      status(
        "success",
        `${jumpId} Jump host ready. Requesting forward to target ${sshConfig.host}:${sshConfig.port}...`,
      );
      console.log(
        `${jumpId} Requesting forwardOut to ${sshConfig.host}:${sshConfig.port}`,
      );

      // Create stream to target
      return await forwardThroughJumpClient(
        jump,
        sshConfig,
        routeForwardTimeoutMs,
      );
    }

    // 2. Handle Proxy
    const proxy = sshConfig.proxy;
    if (!proxy) return undefined;

    if (proxy.type === "socks5") {
      return await awaitRouteSocketWithCancellation(
        connectViaSocks5Proxy({
          proxyHost: proxy.host,
          proxyPort: proxy.port,
          proxyUsername: proxy.username,
          proxyPassword: proxy.password,
          dstHost: sshConfig.host,
          dstPort: sshConfig.port,
        }),
        options.signal,
      );
    }
    if (proxy.type === "http") {
      return await awaitRouteSocketWithCancellation(
        connectViaHttpProxy(proxy, sshConfig, options.signal),
        options.signal,
      );
    }

    return undefined;
  }

  async openAgentExecutorClient(
    target: SshExecutorTarget,
    agentSocketPath: string,
    signal?: AbortSignal,
  ): Promise<ssh2.Client | null> {
    const sshConfig = target.sshConfig;
    const expectedHostKey = target.observedHostKey;
    if (signal?.aborted) throw createRouteAbortError();
    if (!sshConfig || !expectedHostKey || sshConfig.proxy) {
      return null;
    }

    let executorPrivateKey: Buffer | string | undefined;
    if (sshConfig.authMethod === "password") {
      if (!sshConfig.password) return null;
    } else {
      executorPrivateKey = sshConfig.privateKey;
      if (!executorPrivateKey && sshConfig.privateKeyPath) {
        try {
          executorPrivateKey = fs.readFileSync(sshConfig.privateKeyPath);
        } catch {
          return null;
        }
      }
      if (!executorPrivateKey) return null;
    }

    let controlSocket: net.Socket | undefined;
    if (sshConfig.jumpHost) {
      const routedSocket = await this.openDirectControlRouteSocket(
        sshConfig,
        signal,
        target.jumpHostKeys,
      );
      if (!routedSocket) return null;
      controlSocket = routedSocket;
    }

    const connectConfig = buildBaseConnectConfig(sshConfig, controlSocket);
    connectConfig.readyTimeout = SSH_DIRECT_CONTROL_READY_TIMEOUT_MS;
    connectConfig.agent = agentSocketPath;
    connectConfig.agentForward = true;
    requireHostKey(connectConfig, expectedHostKey);

    if (sshConfig.authMethod === "password") {
      connectConfig.password = sshConfig.password;
      connectConfig.authHandler = ["password"];
    } else {
      connectConfig.privateKey = executorPrivateKey;
      if (sshConfig.passphrase) {
        connectConfig.passphrase = sshConfig.passphrase;
      }
      connectConfig.authHandler = ["publickey"];
    }

    const client = this.createSshClient();
    return await new Promise<ssh2.Client | null>((resolve, reject) => {
      let settled = false;
      const finish = (result: ssh2.Client | null, error?: Error): void => {
        if (settled) {
          if (result) {
            try {
              result.end();
            } catch {
              // A late-ready connection after cancellation is cleanup-only.
            }
          }
          return;
        }
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        if (!result) {
          try {
            client.end();
          } catch {
            // Failed short-lived connections have no further cleanup contract.
          }
          try {
            controlSocket?.destroy();
          } catch {
            // The routed socket may already have closed with the SSH client.
          }
        }
        if (error) reject(error);
        else resolve(result);
      };
      const onAbort = (): void => finish(null, createRouteAbortError());
      client.once("ready", () => finish(client));
      // ssh2 can emit a socket error followed by a protocol error while a
      // handshake is failing. Keep the listener for the client's full
      // lifetime; finish remains the one-shot settlement gate.
      client.on("error", () => finish(null));
      client.once("close", () => finish(null));
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) {
        onAbort();
        return;
      }
      try {
        client.connect(connectConfig);
      } catch {
        finish(null);
      }
    });
  }

  private async openDirectControlRouteSocket(
    sshConfig: SSHConnectionConfig,
    signal?: AbortSignal,
    jumpHostKeys: ReadonlyMap<string, Buffer> = new Map(),
  ): Promise<net.Socket | null> {
    if (signal?.aborted) throw createRouteAbortError();
    return await new Promise<net.Socket | null>((resolve, reject) => {
      let settled = false;
      const finish = (socket: net.Socket | null, error?: Error): void => {
        if (settled) {
          try {
            socket?.destroy();
          } catch {
            // A late route socket after cancellation is cleanup-only.
          }
          return;
        }
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        if (error) reject(error);
        else resolve(socket);
      };
      const onAbort = (): void => finish(null, createRouteAbortError());
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) {
        onAbort();
        return;
      }
      void this.buildConnectSocketIfNeeded(sshConfig, () => {}, {
        signal,
        readyTimeoutMs: SSH_DIRECT_CONTROL_READY_TIMEOUT_MS,
        forwardTimeoutMs: SSH_DIRECT_CONTROL_READY_TIMEOUT_MS,
        requiredJumpHostKeys: jumpHostKeys,
      })
        .then((socket) => finish(socket ?? null))
        .catch((error: unknown) => {
          if (
            signal?.aborted ||
            (error as { name?: unknown } | null)?.name === "AbortError"
          ) {
            finish(null, createRouteAbortError());
            return;
          }
          finish(null);
        });
    });
  }
}
