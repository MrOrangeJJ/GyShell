import { usageError } from "./errors";

export const REDACTED = "[REDACTED]";

const SECRET_NAME =
  /(?:password|passwd|passphrase|passcode|private.?key|api.?key|access.?key|secret|token|authorization|cookie|credentials?)$/i;
/** Named like a secret, but a place, a limit or a switch. */
const HARMLESS_NAME = /(?:max.?tokens?|private.?key.?path|token.?count)$/i;
/** Free-form maps whose names say nothing reliable: the environment and headers of MCP servers and models. */
const SECRET_MAP_NAME = /^(?:env|headers|custom.?headers|request.?headers)$/i;
const CREDENTIALS_IN_URL =
  /\b([a-z][a-z0-9+.-]{0,30}:\/\/)[^\s/@:]+(?::[^\s/@]*)?@/gi;
const SECRET_IN_QUERY =
  /([?&](?:[\w.-]*(?:token|key|secret|password))=)[^&\s"]+/gi;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

/** A value as gyll may print it: what authenticates is replaced, everything else stays readable. */
export const redactSecrets = (value: unknown, name = ""): unknown => {
  if (value === null || value === undefined || value === "") return value;
  if (
    SECRET_NAME.test(name) &&
    !HARMLESS_NAME.test(name) &&
    typeof value !== "boolean" &&
    typeof value !== "number"
  ) {
    return REDACTED;
  }
  if (typeof value === "string") {
    return value
      .replace(CREDENTIALS_IN_URL, `$1${REDACTED}@`)
      .replace(SECRET_IN_QUERY, `$1${REDACTED}`);
  }
  if (Array.isArray(value)) return value.map((item) => redactSecrets(item));
  if (!isRecord(value)) return value;
  const hidesAll = SECRET_MAP_NAME.test(name);
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      hidesAll && typeof item === "string" && item
        ? REDACTED
        : redactSecrets(item, key),
    ]),
  );
};

/** Redacted settings that are sent back would overwrite the real secret. */
export const refuseRedacted = (value: unknown): void => {
  if (value === REDACTED) {
    throw usageError(
      `The JSON contains ${REDACTED}, which would replace a stored secret.`,
      "Leave that field out, or read the real value with --include-secrets.",
    );
  }
  if (Array.isArray(value)) value.forEach(refuseRedacted);
  else if (isRecord(value)) Object.values(value).forEach(refuseRedacted);
};

/** Drops advice that only the user may follow, such as how to forget a changed SSH host key, wherever it is. */
export const withoutUserOnlyAdvice = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    return value
      .filter((item) => !(isRecord(item) && item.userOnly === true))
      .map(withoutUserOnlyAdvice);
  }
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      withoutUserOnlyAdvice(item),
    ]),
  );
};
