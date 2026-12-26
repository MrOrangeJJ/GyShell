import http from "node:http";
import { WebSocketServer } from "ws";
import type { IWebSocketConnectionLike } from "../WebSocketClientTransport";

export interface IWebSocketServerLike {
  on(
    event: "connection",
    listener: (socket: IWebSocketConnectionLike, request?: any) => void,
  ): void;
  on(event: "error", listener: (error: unknown) => void): void;
  close(callback?: (error?: Error) => void): void;
}

export type WebSocketServerFactory = (options: {
  host: string;
  port: number;
}) => IWebSocketServerLike;

/** A plain HTTP request (no websocket upgrade) is answered 426 Upgrade Required, as ws's own server answers it. */
function answerUpgradeRequired(
  _request: http.IncomingMessage,
  response: http.ServerResponse,
): void {
  const body = http.STATUS_CODES[426] ?? "Upgrade Required";
  response.writeHead(426, {
    "Content-Length": Buffer.byteLength(body),
    "Content-Type": "text/plain",
  });
  response.end(body);
}

/**
 * The ws server runs on an HTTP server of its own that closing ends at once: every websocket client, signed in or
 * not, and every connection still sending its request. Left alone, an HTTP server waits for each of them to leave,
 * which may be never, and quitting the app waits on the close.
 */
export function createDefaultWebSocketServerFactory(): WebSocketServerFactory {
  return ({ host, port }) => {
    const httpServer = http.createServer(answerUpgradeRequired);
    const server = new WebSocketServer({ server: httpServer });
    httpServer.listen(port, host);
    return {
      on: (
        event: "connection" | "error",
        listener: (...args: any[]) => void,
      ) => {
        server.on(event, listener);
      },
      close: (callback?: (error?: Error) => void) => {
        for (const client of server.clients) client.terminate();
        server.close();
        // an HTTP server that never listened (its port was taken) has nothing to close
        httpServer.close(() => callback?.());
        httpServer.closeAllConnections();
      },
    };
  };
}
