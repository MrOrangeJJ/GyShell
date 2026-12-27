import type { IGatewayRuntime } from "./types";
import {
  WebSocketClientTransport,
  type IWebSocketConnectionLike,
} from "./WebSocketClientTransport";
import type { WebSocketGatewayBridges } from "./webSocket/bridges";
import {
  isLoopbackAddress,
  resolveConnectionAuthError,
  resolveIpFilterError,
  type WebSocketAccessTokenAuth,
  type WebSocketIpFilter,
} from "./webSocket/connectionAccess";
import { findWebSocketOperation } from "./webSocket/operations";
import {
  badRequest,
  normalizeRpcError,
  WebSocketRpcError,
} from "./webSocket/rpcErrors";
import type { RpcParams } from "./webSocket/rpcParams";
import {
  createDefaultWebSocketServerFactory,
  type IWebSocketServerLike,
  type WebSocketServerFactory,
} from "./webSocket/webSocketServer";

export { createDefaultWebSocketServerFactory };
export type {
  IWebSocketServerLike,
  WebSocketAccessTokenAuth,
  WebSocketIpFilter,
  WebSocketServerFactory,
};

interface WebSocketRpcRequest {
  id?: string | number;
  method: string;
  params?: RpcParams;
}

export interface IWebSocketGatewayAdapterLogger {
  info(message: string): void;
  warn(message: string, error?: unknown): void;
  error(message: string, error?: unknown): void;
}

export interface WebSocketGatewayAdapterOptions extends WebSocketGatewayBridges {
  host: string;
  port: number;
  accessTokenAuth?: WebSocketAccessTokenAuth;
  ipFilter?: WebSocketIpFilter;
  serverFactory?: WebSocketServerFactory;
  logger?: IWebSocketGatewayAdapterLogger;
}

/**
 * A client that only asks and never watches says so with this header, and is not sent the broadcasts: all terminal
 * output, every chat update. An older GyShell ignores it.
 */
export const WEBSOCKET_EVENTS_HEADER = "x-gyshell-events";

interface ClientConnection {
  transportId: string;
  isSameMachine: boolean;
  /** Ends the waits of this client's requests. */
  requests: AbortController;
}

/**
 * Websocket adapter for Gateway runtime. It is transport-only and does not own business logic: it holds the client
 * connections and hands each request to its operation (webSocket/operations.ts).
 */
export class WebSocketGatewayAdapter {
  private server: IWebSocketServerLike | null = null;
  private readonly connections = new Map<
    IWebSocketConnectionLike,
    ClientConnection
  >();
  private readonly serverFactory: WebSocketServerFactory;
  private readonly logger: IWebSocketGatewayAdapterLogger;

  constructor(
    private gateway: IGatewayRuntime,
    private options: WebSocketGatewayAdapterOptions,
  ) {
    this.serverFactory =
      options.serverFactory ?? createDefaultWebSocketServerFactory();
    this.logger = options.logger ?? console;
  }

  start(): void {
    if (this.server) return;
    this.server = this.serverFactory({
      host: this.options.host,
      port: this.options.port,
    });
    this.server.on("error", (error) => {
      this.logger.error("[WebSocketGatewayAdapter] Server error.", error);
    });
    this.server.on("connection", (socket, request) =>
      this.handleConnection(socket, request),
    );
    this.logger.info(
      `[WebSocketGatewayAdapter] Listening on ws://${this.options.host}:${this.options.port}`,
    );
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    const server = this.server;
    this.server = null;
    const closed = new Promise<void>((resolve, reject) => {
      server.close((error?: Error) => {
        if (error) {
          reject(error);
          return;
        }
        resolve();
      });
    });
    // A client (a phone, a watching CLI) may stay for good, and quitting the app waits on this: end each signed-in
    // client and tell the gateway it left. The server's close ends every other connection, and a client still
    // signing in is ended when its check returns.
    for (const socket of [...this.connections.keys()]) {
      this.cleanupSocket(socket);
      this.endSocket(socket);
    }
    await closed;
    this.logger.info("[WebSocketGatewayAdapter] Stopped.");
  }

  private handleConnection(
    socket: IWebSocketConnectionLike,
    request?: any,
  ): void {
    const pendingMessages: unknown[] = [];
    const state = {
      authorized: false,
      closed: false,
    };

    socket.on("message", (raw: unknown) => {
      if (!state.authorized) {
        pendingMessages.push(raw);
        return;
      }
      void this.handleIncomingMessage(socket, raw);
    });

    socket.on("close", () => {
      state.closed = true;
      if (!state.authorized) return;
      this.cleanupSocket(socket);
    });

    socket.on("error", (error: unknown) => {
      if (!state.authorized) {
        this.logger.warn(
          "[WebSocketGatewayAdapter] Client socket error before authorization.",
          error,
        );
        return;
      }
      const transportId =
        this.connections.get(socket)?.transportId || "unknown";
      this.logger.warn(
        `[WebSocketGatewayAdapter] Client socket error (${transportId}).`,
        error,
      );
    });

    void this.authorizeAndAttach(socket, request, state, pendingMessages);
  }

  private async authorizeAndAttach(
    socket: IWebSocketConnectionLike,
    request: any | undefined,
    state: { authorized: boolean; closed: boolean },
    pendingMessages: unknown[],
  ): Promise<void> {
    const remote = request?.socket?.remoteAddress || "unknown";
    const server = this.server;

    // Check IP filter first (for lan/custom modes)
    const ipFilterError = resolveIpFilterError(this.options.ipFilter, remote);
    if (ipFilterError) {
      this.logger.warn(
        `[WebSocketGatewayAdapter] Rejected client ${remote}: ${ipFilterError}`,
      );
      this.closeSocketUnauthorized(socket);
      return;
    }

    const authError = await resolveConnectionAuthError(
      this.options.accessTokenAuth,
      request,
      this.logger,
    );
    if (authError) {
      this.logger.warn(
        `[WebSocketGatewayAdapter] Rejected client ${remote}: ${authError}`,
      );
      this.closeSocketUnauthorized(socket);
      return;
    }
    if (state.closed) {
      return;
    }
    if (this.server !== server) {
      // the gateway stopped (or restarted) while this client was signing in
      this.endSocket(socket);
      return;
    }

    const transport = new WebSocketClientTransport(socket, this.logger);
    this.connections.set(socket, {
      transportId: transport.id,
      isSameMachine: isLoopbackAddress(String(remote)),
      requests: new AbortController(),
    });
    if (request?.headers?.[WEBSOCKET_EVENTS_HEADER] !== "none") {
      this.gateway.registerTransport(transport);
    }
    state.authorized = true;
    this.logger.info(
      `[WebSocketGatewayAdapter] Client connected: ${remote} (${transport.id})`,
    );

    for (const raw of pendingMessages.splice(0)) {
      void this.handleIncomingMessage(socket, raw);
    }
  }

  private closeSocketUnauthorized(socket: IWebSocketConnectionLike): void {
    try {
      if (typeof socket.close === "function") {
        socket.close(1008, "Unauthorized");
        return;
      }
    } catch {
      // noop
    }

    try {
      if (typeof socket.terminate === "function") {
        socket.terminate();
      }
    } catch {
      // noop
    }
  }

  /** Ends a client's connection at once, without a closing handshake. */
  private endSocket(socket: IWebSocketConnectionLike): void {
    try {
      if (typeof socket.terminate === "function") {
        socket.terminate();
      } else {
        socket.close?.(1001, "Server stopped");
      }
    } catch {
      // already closed
    }
  }

  private cleanupSocket(socket: IWebSocketConnectionLike): void {
    const connection = this.connections.get(socket);
    if (!connection) return;
    this.connections.delete(socket);
    this.gateway.unregisterTransport(connection.transportId);
    connection.requests.abort();
    this.logger.info(
      `[WebSocketGatewayAdapter] Client disconnected: ${connection.transportId}`,
    );
  }

  private async handleIncomingMessage(
    socket: IWebSocketConnectionLike,
    raw: unknown,
  ): Promise<void> {
    let requestId: string | undefined;
    try {
      const parsed = this.parseRequest(raw);
      requestId = parsed.id !== undefined ? String(parsed.id) : undefined;
      const result = await this.executeRequest(parsed, socket);
      if (requestId) {
        this.sendRpcSuccess(socket, requestId, result);
      }
    } catch (error) {
      const rpcError = normalizeRpcError(error);
      if (requestId) {
        this.sendRpcFailure(socket, requestId, rpcError);
        return;
      }
      this.logger.warn(
        `[WebSocketGatewayAdapter] Dropped invalid notification (${rpcError.code}): ${rpcError.message}`,
      );
    }
  }

  private parseRequest(raw: unknown): WebSocketRpcRequest {
    const text = this.coerceRawMessage(raw);
    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch {
      throw new WebSocketRpcError(
        "BAD_JSON",
        "Incoming websocket message is not valid JSON.",
      );
    }

    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      throw badRequest("Websocket request payload must be an object.");
    }
    const request = payload as WebSocketRpcRequest;
    if (typeof request.method !== "string" || request.method.length === 0) {
      throw badRequest("Websocket request method must be a non-empty string.");
    }
    return request;
  }

  private coerceRawMessage(raw: unknown): string {
    if (typeof raw === "string") return raw;
    if (Buffer.isBuffer(raw)) return raw.toString("utf8");
    if (Array.isArray(raw)) {
      return Buffer.concat(
        raw.map((chunk) =>
          Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)),
        ),
      ).toString("utf8");
    }
    if (raw instanceof ArrayBuffer) return Buffer.from(raw).toString("utf8");
    throw badRequest("Unsupported websocket payload type.");
  }

  private executeRequest(
    request: WebSocketRpcRequest,
    socket: IWebSocketConnectionLike,
  ): Promise<unknown> {
    const operation = findWebSocketOperation(request.method);
    if (!operation) {
      return Promise.reject(
        new WebSocketRpcError(
          "UNKNOWN_METHOD",
          `Unsupported websocket method: ${request.method}`,
        ),
      );
    }
    const connection = this.connections.get(socket);
    return operation(request.params ?? {}, {
      method: request.method,
      gateway: this.gateway,
      bridges: this.options,
      isSameMachine: connection?.isSameMachine === true,
      signal: connection?.requests.signal ?? AbortSignal.abort(),
      logger: this.logger,
    });
  }

  private sendRpcSuccess(
    socket: IWebSocketConnectionLike,
    id: string,
    result: unknown,
  ): void {
    this.safeSocketSend(socket, {
      type: "gateway:response",
      id,
      ok: true,
      result,
    });
  }

  private sendRpcFailure(
    socket: IWebSocketConnectionLike,
    id: string,
    { code, message, details }: WebSocketRpcError,
  ): void {
    this.safeSocketSend(socket, {
      type: "gateway:response",
      id,
      ok: false,
      error: { code, message, ...(details ? { details } : {}) },
    });
  }

  private safeSocketSend(
    socket: IWebSocketConnectionLike,
    payload: Record<string, any>,
  ): void {
    try {
      socket.send(JSON.stringify(payload));
    } catch (error) {
      this.logger.warn(
        "[WebSocketGatewayAdapter] Failed to send RPC response.",
        error,
      );
    }
  }
}
