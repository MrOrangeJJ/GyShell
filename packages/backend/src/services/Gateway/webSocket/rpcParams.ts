import { LinePattern } from "../../terminal/commands/LinePattern";
import { readOpaqueNonBlankWellFormedString } from "@gyshell/shared";
import type { CommandPolicyListName } from "../../CommandPolicy/CommandPolicyService";
import { badRequest } from "./rpcErrors";

/**
 * Readers for the parameters of a WebSocket request, which come from any client. Each throws the BAD_REQUEST the
 * client is answered with; an operation reads its parameters in the order it reports their errors in.
 */
export type RpcParams = Record<string, any>;

export function readString(params: RpcParams, name: string): string {
  const value = params[name];
  if (typeof value !== "string" || value.length === 0) {
    throw badRequest(`Missing or invalid parameter: ${name}`);
  }
  return value;
}

/** A string that may be empty: its emptiness means something (a cleared selection, an emptied memory). */
export function readText(params: RpcParams, name: string): string {
  const value = params[name];
  if (typeof value !== "string") {
    throw badRequest(`${name} must be string.`);
  }
  return value;
}

export function readBoolean(params: RpcParams, name: string): boolean {
  const value = params[name];
  if (typeof value !== "boolean") {
    throw badRequest(`${name} must be boolean.`);
  }
  return value;
}

export function readInteger(
  params: RpcParams,
  name: string,
  min: number,
  max: number,
): number {
  const value = params[name];
  if (!Number.isInteger(value)) {
    throw badRequest(`Missing or invalid parameter: ${name}`);
  }
  if (value < min || value > max) {
    throw badRequest(`Parameter out of range: ${name}`);
  }
  return value;
}

export function readObject(
  params: RpcParams,
  name: string,
): Record<string, any> {
  const value = params[name];
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw badRequest(`Missing or invalid parameter: ${name}`);
  }
  return value as Record<string, any>;
}

export function readStringArray(
  params: RpcParams,
  name: string,
  errorMessage: string,
): string[] {
  const value = params[name];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw badRequest(errorMessage);
  }
  return value;
}

export function readSessionId(params: RpcParams, name: string): string {
  const sessionId = readOpaqueNonBlankWellFormedString(params[name]);
  if (sessionId === undefined) {
    throw badRequest(`Missing or invalid parameter: ${name}`);
  }
  return sessionId;
}

/** A session selector that is there but malformed (null included) is refused, never taken for none. */
export function readOptionalSessionId(
  params: RpcParams,
  name: string,
): string | undefined {
  if (!Object.prototype.hasOwnProperty.call(params, name)) {
    return undefined;
  }
  const sessionId = readOpaqueNonBlankWellFormedString(params[name]);
  if (sessionId === undefined) {
    throw badRequest(
      `${name} must be a non-blank, well-formed string when provided.`,
    );
  }
  return sessionId;
}

export function readOptionalString(
  params: RpcParams,
  name: string,
): string | undefined {
  const value = params[name];
  if (value !== undefined && typeof value !== "string") {
    throw badRequest(`${name} must be string when provided.`);
  }
  return value;
}

export function readOptionalBoolean(
  params: RpcParams,
  name: string,
): boolean | undefined {
  const value = params[name];
  if (value !== undefined && typeof value !== "boolean") {
    throw badRequest(`${name} must be boolean when provided.`);
  }
  return value;
}

export function readOptionalInteger(
  params: RpcParams,
  name: string,
  min: number,
  max: number,
): number | undefined {
  return params[name] === undefined
    ? undefined
    : readInteger(params, name, min, max);
}

/** A regular expression as JavaScript writes them, without the slashes. */
export function readOptionalPattern(
  params: RpcParams,
  name: string,
): LinePattern | undefined {
  const source = readOptionalString(params, name);
  if (source === undefined) return undefined;
  try {
    return new LinePattern(source);
  } catch (error) {
    throw badRequest(
      `${name} is no valid regular expression: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** The one optional reader that takes null for a parameter left out. */
export function readOptionalPositiveInteger(
  params: RpcParams,
  name: string,
): number | undefined {
  const value = params[name];
  if (value === undefined || value === null) {
    return undefined;
  }
  if (!Number.isInteger(value) || value <= 0) {
    throw badRequest(`${name} must be a positive integer when provided.`);
  }
  return value;
}

function isOneOf<Choice extends string>(
  value: unknown,
  choices: readonly Choice[],
): value is Choice {
  return choices.includes(value as Choice);
}

export function readOptionalTransferMode(
  params: RpcParams,
): "copy" | "move" | undefined {
  const mode: unknown = params.mode;
  if (mode !== undefined && !isOneOf(mode, ["copy", "move"])) {
    throw badRequest('mode must be "copy" or "move" when provided.');
  }
  return mode;
}

export function readOptionalTransferOrigin(
  params: RpcParams,
): "user" | "agent" | undefined {
  const origin: unknown = params.origin;
  if (origin !== undefined && !isOneOf(origin, ["user", "agent"])) {
    throw badRequest('origin must be "user" or "agent" when provided.');
  }
  return origin;
}

export function readOptionalConflictStrategy(
  params: RpcParams,
): "error" | "overwrite" | "rename" | undefined {
  const strategy: unknown = params.conflictStrategy;
  if (
    strategy !== undefined &&
    !isOneOf(strategy, ["error", "overwrite", "rename"])
  ) {
    throw badRequest(
      'conflictStrategy must be "error", "overwrite", or "rename" when provided.',
    );
  }
  return strategy;
}

export function readApprovalDecision(params: RpcParams): "allow" | "deny" {
  const decision = readString(params, "decision");
  if (!isOneOf(decision, ["allow", "deny"])) {
    throw badRequest('decision must be "allow" or "deny".');
  }
  return decision;
}

export function readPolicyListName(params: RpcParams): CommandPolicyListName {
  const listName: unknown = params.listName;
  if (!isOneOf(listName, ["allowlist", "denylist", "asklist"])) {
    throw badRequest("listName must be one of allowlist|denylist|asklist.");
  }
  return listName;
}

/** The options with a value: one left out stays left out for the service that reads them. */
export function withoutUndefined<T extends object>(
  options: T,
): {
  [Name in keyof T]?: Exclude<T[Name], undefined>;
} {
  return Object.fromEntries(
    Object.entries(options).filter(([, value]) => value !== undefined),
  ) as { [Name in keyof T]?: Exclude<T[Name], undefined> };
}
