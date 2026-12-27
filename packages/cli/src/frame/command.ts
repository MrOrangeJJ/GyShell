import type { Readable, Writable } from "node:stream";
import type { ParsedArguments } from "./arguments";
import type { Endpoint, Environment } from "./endpoint";
import type { GatewayClient } from "./gatewayClient";

export interface Flag {
  /** Without the dashes. */
  name: string;
  short?: string;
  /** What its value is; a flag without one is a switch. */
  value?: string;
  repeatable?: boolean;
  about: string;
}

export interface CommandContext {
  /** Connects on first use. */
  gateway(): Promise<GatewayClient>;
  endpoint: Endpoint;
  environment: Environment;
  stdin: Readable & { isTTY?: boolean };
  /** Tells something before the answer is there, for a reader whose call may be cut off. */
  tell(note: string): void;
}

/** What a command says. Text and JSON are the same answer for two readers. */
export interface Answer {
  /** The result, for stdout. Bytes are written as they are. */
  text?: string | Buffer;
  /** What to know about it and what to do next, for stderr. */
  notes?: string[];
  json: Record<string, unknown>;
  exitCode?: number;
}

export interface Command {
  /** As typed: `exec`, `file read`. */
  name: string;
  /** The arguments, as in a usage line. */
  usage: string;
  /** One line for lists. */
  about: string;
  flags?: readonly Flag[];
  /** What the one line cannot say. */
  details?: string;
  examples?: readonly string[];
  /** Takes everything after `--` as it is. */
  takesCommand?: boolean;
  /** Lists or changes something: says which GyShell when that is not the default one. */
  namesInstance?: boolean;
  run(args: ParsedArguments, context: CommandContext): Promise<Answer>;
}

export interface CommandGroup {
  name: string;
  about: string;
}

export interface ProgramIo {
  stdin: CommandContext["stdin"];
  stdout: Pick<Writable, "write">;
  stderr: Pick<Writable, "write">;
}
