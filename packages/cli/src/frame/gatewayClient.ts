import WebSocket from "ws";
import { describeUrl, type Endpoint } from "./endpoint";
import { GyllError } from "./errors";
import { isReading, lostRequest, type DoneRequest } from "./lostRequest";

export interface GatewayClient {
  /** `waitMs` is how long the gateway may take on purpose, on top of the time any answer needs. */
  request<T>(
    method: string,
    params?: Record<string, unknown>,
    waitMs?: number,
  ): Promise<T>;
  close(): void;
}

/** An error the gateway answered with; `details` lets a command say what to do instead. */
export class GatewayError extends GyllError {
  constructor(
    code: string,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(code, message);
  }
}

interface ResponseEnvelope {
  type?: string;
  id?: string;
  ok?: boolean;
  result?: unknown;
  error?: {
    code?: string;
    message?: string;
    details?: Record<string, unknown>;
  };
}

const isMissingMethod = (code: string | undefined): boolean =>
  code === "UNKNOWN_METHOD" || code === "METHOD_NOT_FOUND";

const isUnauthorized = (reason: string): boolean =>
  /unauthorized|1008/i.test(reason);

const connectionError = (endpoint: Endpoint, reason: string): GyllError => {
  const address = describeUrl(endpoint.url);
  if (isUnauthorized(reason)) {
    return new GyllError(
      "UNAUTHORIZED",
      `The GyShell at ${address} refused the connection: ${endpoint.token ? "the access token is not valid" : "it needs an access token"}.`,
      "Ask the user for an access token (GyShell, Settings) and set it as GYSHELL_TOKEN.",
    );
  }
  return new GyllError(
    "NO_CONNECTION",
    `No GyShell answers at ${address} (${reason}).`,
    "GyShell must be running with its WebSocket gateway on. Another address: --url or GYSHELL_URL. Ask the user when you cannot tell which.",
  );
};

export async function connectGateway(
  endpoint: Endpoint,
  timeoutMs: number,
): Promise<GatewayClient> {
  const socket = new WebSocket(endpoint.url, {
    handshakeTimeout: timeoutMs,
    headers: {
      // This client asks and never watches: it needs none of the broadcasts.
      "x-gyshell-events": "none",
      ...(endpoint.token ? { authorization: `Bearer ${endpoint.token}` } : {}),
    },
  });
  const pending = new Map<
    string,
    {
      resolve(value: unknown): void;
      reject(error: Error): void;
      /** The error of this request when the connection ends before its answer. */
      lost(what: string): GyllError;
    }
  >();
  let hasAnswered = false;
  let lastChange: DoneRequest | undefined;
  let closedBy: GyllError | undefined;
  const fail = (reason: string): GyllError => {
    // Before the first answer it was never signed in, or never there: then nothing was done.
    const isRefusal = !hasAnswered && isUnauthorized(reason);
    closedBy ??=
      !isUnauthorized(reason) && (hasAnswered || isOpen)
        ? new GyllError(
            "CONNECTION_LOST",
            `The connection to the GyShell at ${describeUrl(endpoint.url)} was lost (${reason}).`,
            "This step was not done any more. Look with `gyll status` how far it came.",
          )
        : connectionError(endpoint, reason);
    for (const request of pending.values()) {
      request.reject(
        isRefusal
          ? closedBy
          : request.lost(
              `The connection to the GyShell at ${describeUrl(endpoint.url)} was lost (${reason})`,
            ),
      );
    }
    pending.clear();
    return closedBy;
  };
  let isOpen = false;
  socket.on("close", (code, reason) => {
    fail(`closed: ${code} ${reason.toString()}`.trim());
  });
  socket.on("message", (raw) => {
    const envelope = JSON.parse(String(raw)) as ResponseEnvelope;
    if (envelope.type !== "gateway:response" || !envelope.id) return;
    hasAnswered = true;
    const request = pending.get(envelope.id);
    pending.delete(envelope.id);
    if (envelope.ok) request?.resolve(envelope.result);
    else {
      const {
        code = "FAILED",
        message = "The gateway gave no reason.",
        details,
      } = envelope.error ?? {};
      request?.reject(new GatewayError(code, message, details));
    }
  });
  await new Promise<void>((resolve, reject) => {
    socket.once("open", () => {
      isOpen = true;
      resolve();
    });
    socket.on("error", (error: Error & { code?: string }) =>
      reject(fail(error.code || error.message)),
    );
  });

  let lastId = 0;
  return {
    async request<T>(
      method: string,
      params: Record<string, unknown> = {},
      waitMs = 0,
    ): Promise<T> {
      if (closedBy) throw closedBy;
      const id = String((lastId += 1));
      let timer: NodeJS.Timeout | undefined;
      try {
        return await new Promise<T>((resolve, reject) => {
          timer = setTimeout(() => {
            pending.delete(id);
            reject(
              lostRequest(
                "TIMEOUT",
                `GyShell did not answer within ${Math.round((waitMs + timeoutMs) / 1000)} s (more: --timeout <seconds>)`,
                { method, params },
                lastChange,
              ),
            );
          }, waitMs + timeoutMs);
          pending.set(id, {
            resolve: (value) => {
              if (!isReading(method)) {
                lastChange = { method, params, result: value };
              }
              resolve(value as T);
            },
            reject,
            lost: (what) =>
              lostRequest(
                "CONNECTION_LOST",
                what,
                { method, params },
                lastChange,
              ),
          });
          socket.send(JSON.stringify({ id, method, params }));
        });
      } catch (error) {
        if (error instanceof GatewayError && isMissingMethod(error.code)) {
          throw new GyllError(
            "GYSHELL_TOO_OLD",
            `This GyShell is older than this gyll and does not know ${method}.`,
            "Tell the user to update GyShell.",
          );
        }
        throw error;
      } finally {
        clearTimeout(timer);
      }
    },
    close: () => socket.terminate(),
  };
}
