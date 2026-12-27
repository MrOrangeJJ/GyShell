import { usageError } from "./errors";

export type Environment = Record<string, string | undefined>;

export interface Endpoint {
  url: string;
  token?: string;
  /** Not the GyShell this machine's user normally has: answers then say where they come from. */
  isDefault: boolean;
}

const DEFAULT_URL = "ws://127.0.0.1:17888";
const URL_VARIABLES = ["GYSHELL_URL", "GYSHELL_WS_URL", "GYLL_URL"];
const PORT_VARIABLES = ["GYSHELL_WS_PORT", "GYBACKEND_WS_PORT"];
const TOKEN_VARIABLES = ["GYSHELL_TOKEN", "GYSHELL_ACCESS_TOKEN", "GYLL_TOKEN"];

/**
 * A variable that is set but empty comes from a script whose own value is missing. Falling back to the default address
 * would act on another GyShell than the one that was meant.
 */
const readVariable = (
  environment: Environment,
  names: readonly string[],
): string | undefined => {
  const name = names.find((candidate) => environment[candidate] !== undefined);
  if (name === undefined) return undefined;
  const value = environment[name]!.trim();
  if (!value) {
    throw usageError(
      `${name} is set but empty.`,
      `Set it to the address of the GyShell you mean, or unset it to use ${DEFAULT_URL}.`,
    );
  }
  return value;
};

const normalizeUrl = (value: string, source: string): string => {
  const url = /^[a-z]+:\/\//i.test(value) ? value : `ws://${value}`;
  try {
    const { protocol, hostname } = new URL(url);
    if ((protocol === "ws:" || protocol === "wss:") && hostname) return url;
  } catch {
    // reported below
  }
  throw usageError(
    `${source} is no gateway address.`,
    "It looks like ws://127.0.0.1:17888 (or wss://...).",
  );
};

export function resolveEndpoint(
  flags: { url?: string; token?: string },
  environment: Environment,
): Endpoint {
  const token =
    flags.token ??
    TOKEN_VARIABLES.map((name) => environment[name]?.trim()).find(Boolean);
  const url = ((): string => {
    if (flags.url !== undefined) return normalizeUrl(flags.url, "--url");
    const fromEnvironment = readVariable(environment, URL_VARIABLES);
    if (fromEnvironment !== undefined) {
      return normalizeUrl(fromEnvironment, "GYSHELL_URL");
    }
    const port = readVariable(environment, PORT_VARIABLES);
    if (port === undefined) return DEFAULT_URL;
    if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) {
      throw usageError(`${port} is no port number (GYSHELL_WS_PORT).`);
    }
    return `ws://127.0.0.1:${port}`;
  })();
  return { url, ...(token ? { token } : {}), isDefault: url === DEFAULT_URL };
}

/** The address without what it may carry to sign in. */
export const describeUrl = (url: string): string => {
  const parsed = new URL(url);
  return `${parsed.protocol}//${parsed.host}${parsed.pathname === "/" ? "" : parsed.pathname}`;
};
