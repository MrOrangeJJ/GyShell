/** Longest chat title written into a model-facing history reference. */
export const FALLBACK_COMPACTION_TITLE_MAX_CHARS = 240;

export function clipTextMiddle(input: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (input.length <= maxChars) return input;
  const marker = `\n...[truncated ${input.length - maxChars} chars]...\n`;
  if (marker.length >= maxChars) {
    return input.slice(0, maxChars);
  }
  const available = maxChars - marker.length;
  const headLength = Math.ceil(available * 0.64);
  const tailLength = Math.max(0, available - headLength);
  return `${input.slice(0, headLength)}${marker}${tailLength > 0 ? input.slice(-tailLength) : ""}`;
}

export function compactSingleLine(input: string, maxChars: number): string {
  const normalized = input.replace(/\s+/g, " ").trim();
  if (maxChars <= 0) return "";
  if (normalized.length <= maxChars) return normalized;
  const marker = ` ...[truncated ${normalized.length - maxChars} chars]... `;
  if (marker.length >= maxChars) {
    return normalized.slice(0, maxChars);
  }
  const available = maxChars - marker.length;
  const headLength = Math.ceil(available * 0.64);
  const tailLength = Math.max(0, available - headLength);
  return `${normalized.slice(0, headLength)}${marker}${
    tailLength > 0 ? normalized.slice(-tailLength) : ""
  }`;
}
