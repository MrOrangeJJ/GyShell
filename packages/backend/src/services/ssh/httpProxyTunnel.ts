import * as http from "node:http";
import type * as net from "node:net";
import type { ProxyEntry } from "../../types";

const HTTP_PROXY_TIMEOUT_MS = 10_000;

/** Asks an HTTP proxy for a tunnel (CONNECT) and returns the socket that carries it. */
export function connectViaHttpProxy(
  proxy: ProxyEntry,
  destination: { host: string; port: number },
  signal?: AbortSignal,
): Promise<net.Socket> {
  const { host } = destination;
  const authority = `${host.includes(":") ? `[${host}]` : host}:${destination.port}`;
  const label = `HTTP proxy ${proxy.host}:${proxy.port}`;
  const headers: http.OutgoingHttpHeaders = { Host: authority };
  if (proxy.username || proxy.password) {
    const credentials = `${proxy.username ?? ""}:${proxy.password ?? ""}`;
    headers["Proxy-Authorization"] =
      `Basic ${Buffer.from(credentials, "utf8").toString("base64")}`;
  }

  return new Promise<net.Socket>((resolve, reject) => {
    const request = http.request({
      host: proxy.host,
      port: proxy.port,
      method: "CONNECT",
      path: authority,
      headers,
      agent: false,
      signal,
    });
    const timer = setTimeout(
      () => request.destroy(new Error("no answer in time")),
      HTTP_PROXY_TIMEOUT_MS,
    );
    request.once("connect", (response, socket, head) => {
      clearTimeout(timer);
      // Until the SSH client listens, an error must not go unhandled.
      socket.on("error", () => {});
      const status = response.statusCode ?? 0;
      if (status < 200 || status > 299) {
        socket.destroy();
        const answer = `${status} ${response.statusMessage ?? ""}`.trim();
        reject(
          new Error(`${label} refused to connect to ${authority}: ${answer}`),
        );
        return;
      }
      // The server may greet in the same packet as the proxy's answer.
      if (head.length > 0) socket.unshift(head);
      resolve(socket);
    });
    request.once("error", (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      const otherProtocol =
        error.code === "ECONNRESET" || error.code?.startsWith("HPE_");
      const hint = otherProtocol
        ? ". Its answer is not HTTP: if it is a SOCKS5 proxy, change its type"
        : "";
      reject(new Error(`${label} failed: ${error.message}${hint}`));
    });
    request.end();
  });
}
