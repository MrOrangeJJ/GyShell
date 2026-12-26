import type { BaseMessage } from "@langchain/core/messages";
import { TokenManager } from "../../AgentHelper/TokenManager";

// Metadata keys of a zero-retention summary marker (persisted in the message's additional_kwargs).
export const ZERO_RETENTION_HISTORY_PATH_KEY = "zero_retention_history_path";
export const ZERO_RETENTION_PROGRESS_DIGEST_KEY =
  "zero_retention_progress_digest";
export const ZERO_RETENTION_RESUME_AFTER_LINE_KEY =
  "zero_retention_resume_after_line";
export const ZERO_RETENTION_HISTORY_READ_COMPLETE_KEY =
  "zero_retention_history_read_complete";
export const ZERO_RETENTION_PHYSICAL_LINE_COUNT_KEY =
  "zero_retention_physical_line_count";
export const ZERO_RETENTION_LOCAL_TERMINAL_ID_KEY =
  "zero_retention_local_terminal_id";
export const ZERO_RETENTION_READ_LIMIT_KEY = "zero_retention_read_limit";
export const ZERO_RETENTION_SAFE_SKIP_AFTER_LINE_KEY =
  "zero_retention_safe_skip_after_line";

/** read_file lines per page a new recovery starts with */
export const ZERO_RETENTION_INITIAL_READ_LIMIT = 5;

/** The recovery a zero-retention marker started, while the model still reads the exported history. */
export interface ActiveZeroRetentionRecovery {
  markerIndex: number;
  filePath: string;
  localTerminalId: string;
  physicalLineCount: number;
  progressDigest: string;
  resumeAfterLine?: number;
  safeSkipAfterLine?: number;
  recommendedReadLimit: number;
  historyReadComplete: boolean;
}

export function hasLatestZeroRetentionCompactionMarker(
  messages: BaseMessage[],
): boolean {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!TokenManager.hasLastCompactionFlag(message)) continue;
    return (
      (message as any)?.additional_kwargs?.zero_retention_compaction === true
    );
  }
  return false;
}
