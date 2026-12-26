/** A model's stated reason as one log line. */
export function normalizeLogReason(reason: unknown): string {
  const text = typeof reason === "string" ? reason : String(reason ?? "");
  const compact = text.replace(/\s+/g, " ").trim();
  return compact || "no reason provided";
}
