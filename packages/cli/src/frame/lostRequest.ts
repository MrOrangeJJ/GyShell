import { GyllError } from "./errors";
import { shellWord } from "./format";

/** Methods that only look: after a lost connection they can simply be asked again. */
const READING_METHOD =
  /:(?:describe|get\w*|list\w*|read\w*|stat|wait\w*|ping|isSameMachine)$/;

export const isReading = (method: string): boolean =>
  READING_METHOD.test(method);

export interface SentRequest {
  method: string;
  params: Record<string, unknown>;
}

/** A request that was answered. */
export interface DoneRequest extends SentRequest {
  result: unknown;
}

/** The look was lost, but not what the same call had changed before it. */
const describeDone = ({ method, params, result }: DoneRequest): string => {
  if (method === "terminal:open" || method === "terminal:reconnect") {
    const id = (result as { id?: unknown } | undefined)?.id;
    return `The tab ${String(id ?? params.terminalId)} is open. Whether it takes commands yet: gyll status`;
  }
  if (method === "filesystem:writeFileChunk") {
    return `The file was written. Whether all of it is there: gyll file stat -t ${shellWord(String(params.terminalId))} ${shellWord(String(params.filePath))}`;
  }
  return `${method} was done before that. ${howToCheck(method, params)}`;
};

/** Not "it goes on": what was waited for may have ended together with GyShell. */
const howToAskAgain = (
  { method, params }: SentRequest,
  done: DoneRequest | undefined,
): string => {
  const { commandId, sessionId, transferId, until } = params;
  if (typeof commandId === "string") {
    return `Ask again: gyll wait ${commandId}${typeof until === "string" ? ` --until ${shellWord(until)}` : ""}`;
  }
  if (method === "agent:waitForRun") {
    return `Ask again: gyll agent wait ${sessionId}`;
  }
  if (typeof transferId === "string") {
    return `Ask again: gyll file wait ${transferId}`;
  }
  if (done) return describeDone(done);
  return "This call changed nothing and can be repeated. Is GyShell there: gyll status";
};

/** Where the reader sees whether it was done. */
const howToCheck = (
  method: string,
  params: Record<string, unknown>,
): string => {
  const { terminalId, sessionId } = params;
  const tab = typeof terminalId === "string" ? shellWord(terminalId) : "<tab>";
  if (method === "filesystem:writeFileChunk") {
    return "The file may be incomplete now. The same call again writes all of it.";
  }
  if (method.startsWith("filesystem:")) {
    return "Look at the files before you repeat it: gyll file ls, gyll file stat, gyll file read";
  }
  if (method === "terminal:runCommand") {
    return `The command may have been started. Look before you run it again: gyll history -t ${tab} --limit 3`;
  }
  if (
    method === "terminal:sendInput" ||
    method === "terminal:interruptCommand"
  ) {
    return `Look before you repeat it: gyll screen -t ${tab}`;
  }
  if (method === "agent:runTask" && typeof sessionId !== "string") {
    return "The agent may be working on it. Look before you give the task again: gyll agent sessions --limit 3";
  }
  if (method.startsWith("agent:")) {
    return "Look before you repeat it: gyll agent sessions, gyll agent approvals";
  }
  return "Look before you repeat it: gyll status, or the list command of what you changed";
};

/** A request that was sent and not answered: whether it was done can be unknown, and then must be said. */
export const lostRequest = (
  code: "CONNECTION_LOST" | "TIMEOUT",
  what: string,
  { method, params }: SentRequest,
  /** The last change that the same call made before. */
  done: DoneRequest | undefined,
): GyllError =>
  isReading(method)
    ? new GyllError(code, `${what}.`, howToAskAgain({ method, params }, done))
    : new GyllError(
        code,
        `${what}, after ${method} had been sent. Whether it was done is unknown.`,
        howToCheck(method, params),
      );
