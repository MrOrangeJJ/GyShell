import { readOpaqueNonBlankWellFormedString } from "@gyshell/shared";

export const readAgentSessionId = (value: unknown): string | undefined =>
  readOpaqueNonBlankWellFormedString(value);

export const requireAgentSessionId = (value: unknown): string => {
  const sessionId = readAgentSessionId(value);
  if (sessionId === undefined) throw new Error("Session id is required.");
  return sessionId;
};

export const requireAgentSessionIds = (value: unknown): string[] => {
  if (!Array.isArray(value)) throw new Error("Session ids must be an array.");
  return Array.from(
    new Set(value.map((candidate) => requireAgentSessionId(candidate))),
  );
};
