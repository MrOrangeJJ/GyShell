import type { IGatewayRuntime } from "../types";
import type {
  CompleteWebSocketGatewayBridges,
  WebSocketGatewayBridges,
} from "./bridges";
import { WebSocketRpcError } from "./rpcErrors";
import type { RpcParams } from "./rpcParams";

export interface WebSocketOperationContext {
  /** The method the client asked for. */
  method: string;
  gateway: IGatewayRuntime;
  bridges: WebSocketGatewayBridges;
  /** Whether the client is connected from the machine GyShell runs on. */
  isSameMachine: boolean;
  /** Aborts when the client's connection ends: an operation that waits must stop waiting then. */
  signal: AbortSignal;
  logger: { error(message: string, error?: unknown): void };
}

/**
 * One WebSocket method: checks that this gateway has what it needs, reads its parameters, does the work, and returns
 * the answer. Always an async function, so that whatever it throws is the request's answer.
 */
export type WebSocketOperation = (
  params: RpcParams,
  context: WebSocketOperationContext,
) => Promise<unknown>;

export type WebSocketOperations = Record<
  `${string}:${string}`,
  WebSocketOperation
>;

/** The answer to an operation this gateway was built without. */
export function unavailable(
  method: string,
  message = `${method} is not available on this websocket gateway.`,
): WebSocketRpcError {
  return new WebSocketRpcError("METHOD_NOT_FOUND", message);
}

/** The answer of an operation whose bridge method returns nothing. */
export const acknowledged = (): { ok: true } => ({ ok: true });

type BridgeName = keyof CompleteWebSocketGatewayBridges;
type BridgeMethod<
  Name extends BridgeName,
  Method extends keyof CompleteWebSocketGatewayBridges[Name],
> = CompleteWebSocketGatewayBridges[Name][Method] extends (
  ...args: infer Args
) => infer Answer
  ? (...args: Args) => Answer
  : never;

/**
 * The operation of one bridge method. The order is part of the protocol: a bridge without the method is reported
 * before any parameter error, and the bridge is called only once every parameter was read.
 */
export function bridgeOperation<
  Name extends BridgeName,
  Method extends keyof CompleteWebSocketGatewayBridges[Name],
  Args extends Parameters<BridgeMethod<Name, Method>>,
>(
  bridgeName: Name,
  methodName: Method,
  definition: {
    /** The error message when this gateway has no such bridge method, when it does not simply name the method. */
    unavailable?: string;
    /** The arguments of the bridge method, read from the request in the order their errors are reported in. */
    params?: (
      params: RpcParams,
      context: WebSocketOperationContext,
    ) => [...Args];
    /** The answer; left out, it is what the bridge method returned. */
    answer?: (
      returned: Awaited<ReturnType<BridgeMethod<Name, Method>>>,
    ) => unknown;
    /** The error to report for one the bridge method threw. */
    failure?: (error: unknown) => unknown;
  } = {},
): WebSocketOperation {
  return async (params, context) => {
    const { method, bridges } = context;
    const bridge = bridges[bridgeName] as
      | Record<Method, ((...args: unknown[]) => unknown) | undefined>
      | undefined;
    if (!bridge?.[methodName]) {
      throw unavailable(method, definition.unavailable);
    }
    const args = definition.params ? definition.params(params, context) : [];
    let returned: unknown;
    try {
      returned = await bridge[methodName](...args);
    } catch (error) {
      throw definition.failure ? definition.failure(error) : error;
    }
    return definition.answer
      ? definition.answer(
          returned as Awaited<ReturnType<BridgeMethod<Name, Method>>>,
        )
      : returned;
  };
}
