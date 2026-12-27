import { formatBytes } from "./format";

/** Of one answer. Tools that run gyll cut longer output, often in the middle and without a way back to it. */
export const MAX_ANSWER_BYTES = 16 * 1024;

const LINE_FEED = 0x0a;

const isInsideCharacter = (bytes: Buffer, index: number): boolean =>
  index < bytes.length && (bytes[index] & 0xc0) === 0x80;

/** The beginning of a text that fits, cut after a line where there is one. */
export const cutBeginning = (bytes: Buffer, maxBytes: number): Buffer => {
  if (bytes.length <= maxBytes) return bytes;
  const lineEnd = bytes.lastIndexOf(LINE_FEED, maxBytes - 1);
  if (lineEnd !== -1) return bytes.subarray(0, lineEnd + 1);
  let end = maxBytes;
  while (end > 0 && isInsideCharacter(bytes, end)) end -= 1;
  return bytes.subarray(0, end);
};

const cutEnd = (bytes: Buffer, maxBytes: number): Buffer => {
  let start = bytes.length - maxBytes;
  const lineEnd = bytes.indexOf(LINE_FEED, start - 1);
  if (lineEnd !== -1 && lineEnd + 1 < bytes.length)
    return bytes.subarray(lineEnd + 1);
  while (start < bytes.length && isInsideCharacter(bytes, start)) start += 1;
  return bytes.subarray(start);
};

/** Stands in stdout where text is missing: joined without it, both parts would read as one text. */
export const gapMarker = (what: string): string =>
  `[gyll: ${what} left out here]\n`;

/** A text of any length as beginning and end. */
export const boundText = (
  text: string,
  full = false,
): { text: string; omittedBytes: number } => {
  const bytes = Buffer.from(text, "utf8");
  if (full || bytes.length <= MAX_ANSWER_BYTES)
    return { text, omittedBytes: 0 };
  const beginning = cutBeginning(bytes, Math.floor(MAX_ANSWER_BYTES * 0.6));
  const end = cutEnd(bytes, MAX_ANSWER_BYTES - beginning.length);
  const omittedBytes = bytes.length - beginning.length - end.length;
  const head = beginning.toString("utf8");
  return {
    text: `${head}${head.endsWith("\n") ? "" : "\n"}${gapMarker(formatBytes(omittedBytes))}${end.toString("utf8")}`,
    omittedBytes,
  };
};
