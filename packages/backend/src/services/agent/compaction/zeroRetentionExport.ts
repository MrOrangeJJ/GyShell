const ZERO_RETENTION_EXPORT_LINE_CHUNK_CHARS = 1_400;
const ZERO_RETENTION_WRAPPED_LINE_PREFIX = "[[GYSHELL-WRAPPED-LINE-V1";
const ZERO_RETENTION_LITERAL_LINE_PREFIX = "[[GYSHELL-LITERAL-LINE-V1]]";

/** The page-safe export of a conversation captured right before a zero-retention compaction. */
export function renderZeroRetentionExport(snapshot: {
  recoveryCapsule: string;
  readableHistory: string;
  storedAgentHistory: unknown;
}): string {
  const rawMarkdown = [
    "# GyShell zero-retention recovery snapshot",
    "",
    "This file is the complete conversation snapshot captured immediately before GyShell removed every earlier turn from the active model context.",
    "",
    "## Reversible read_file line wrapping",
    "",
    `read_file clips physical lines above 2,000 characters. To prevent data loss, a logical line longer than ${ZERO_RETENTION_EXPORT_LINE_CHUNK_CHARS} characters is represented by consecutive lines beginning with ${ZERO_RETENTION_WRAPPED_LINE_PREFIX}. Reconstruct that logical line by removing each wrapper prefix and concatenating its payloads in part order without inserting newlines. A source line that already began with [[GYSHELL- is escaped once with ${ZERO_RETENTION_LITERAL_LINE_PREFIX}; remove that literal prefix exactly once and treat the remainder literally rather than interpreting it again. All other physical lines are unchanged.`,
    "",
    "Opaque base64/data-URI chunks remain present for completeness. For semantic recovery, record their location and purpose and use the displayed physical line number plus the wrapper part count to jump past the remaining parts instead of loading every encoded byte into model context. For ordinary sequential paging, always use the exact next offset reported by read_file's footer.",
    "",
    "## Local recovery capsule",
    "",
    "This capsule is a lossy navigation aid. The two complete sections below remain the source of truth.",
    "",
    snapshot.recoveryCapsule,
    "",
    "---",
    "",
    "# Complete readable UI conversation",
    "",
    snapshot.readableHistory.trimEnd(),
    "",
    "---",
    "",
    "# Complete backend agent history snapshot",
    "",
    "The serialization below is a complete LangChain stored-message snapshot captured immediately before zero-retention compaction. Provider-encrypted reasoning, reasoning signatures and raw debug responses are omitted; readable reasoning is kept. Long JSON lines use the reversible wrappers documented above; concatenate their payloads to recover the original JSON exactly. Use this section when the readable transcript omits internal tool-call or continuation details.",
    "",
    "BEGIN_GYSHELL_BACKEND_HISTORY_JSON",
    JSON.stringify(snapshot.storedAgentHistory, null, 2),
    "END_GYSHELL_BACKEND_HISTORY_JSON",
    "",
  ].join("\n");
  return wrapZeroRetentionExportForReadFile(rawMarkdown);
}

/**
 * Makes a complete history export page-safe for read_file. That tool clips a
 * single physical line at 2,000 UTF-16 code units, so every longer logical
 * line is represented by ordered, reversible chunks below that hard limit.
 */
function wrapZeroRetentionExportForReadFile(input: string): string {
  const physicalLines: string[] = [];
  const logicalLines = input.split("\n");

  logicalLines.forEach((line, logicalIndex) => {
    if (line.length <= ZERO_RETENTION_EXPORT_LINE_CHUNK_CHARS) {
      physicalLines.push(
        line.startsWith("[[GYSHELL-")
          ? `${ZERO_RETENTION_LITERAL_LINE_PREFIX}${line}`
          : line,
      );
      return;
    }

    const chunks = splitSurrogateSafeChunks(
      line,
      ZERO_RETENTION_EXPORT_LINE_CHUNK_CHARS,
    );
    chunks.forEach((chunk, chunkIndex) => {
      physicalLines.push(
        `${ZERO_RETENTION_WRAPPED_LINE_PREFIX} logical=${logicalIndex + 1} part=${chunkIndex + 1}/${chunks.length}]] ${chunk}`,
      );
    });
  });

  return physicalLines.join("\n");
}

function splitSurrogateSafeChunks(input: string, maxChars: number): string[] {
  if (input.length <= maxChars) return [input];

  const chunks: string[] = [];
  let offset = 0;
  while (offset < input.length) {
    let end = Math.min(input.length, offset + maxChars);
    if (
      end < input.length &&
      end > offset &&
      /[\uD800-\uDBFF]/.test(input.charAt(end - 1)) &&
      /[\uDC00-\uDFFF]/.test(input.charAt(end))
    ) {
      end -= 1;
    }
    chunks.push(input.slice(offset, end));
    offset = end;
  }
  return chunks;
}
