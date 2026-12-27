import type { CommandContext } from "./command";
import { usageError } from "./errors";

const FIRST_BYTE_TIMEOUT_MS = 5_000;

/**
 * All of stdin, byte for byte. A tool that starts gyll may leave an open pipe there which nobody ever writes to: without a first byte
 * within a few seconds this is a mistake to report, not a reason to hang.
 */
export async function readStdinBytes(
  stdin: CommandContext["stdin"],
  missing: { message: string; hint: string },
): Promise<Buffer> {
  const nothingThere = usageError(missing.message, missing.hint);
  if (stdin.isTTY) throw nothingThere;
  const chunks: Buffer[] = [];
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      (async () => {
        for await (const chunk of stdin) {
          clearTimeout(timer);
          chunks.push(Buffer.from(chunk));
        }
      })(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(nothingThere), FIRST_BYTE_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    stdin.destroy();
  }
  return Buffer.concat(chunks);
}

/** Text on stdin. Other bytes would arrive changed, without anybody noticing. */
export async function readStdin(
  stdin: CommandContext["stdin"],
  missing: { message: string; hint: string },
): Promise<string> {
  const bytes = await readStdinBytes(stdin, missing);
  const text = bytes.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(bytes)) {
    throw usageError(
      "What came on stdin is not UTF-8 text, so nothing was done.",
      "A file of any kind: gyll file put, or gyll file write.",
    );
  }
  return text;
}
