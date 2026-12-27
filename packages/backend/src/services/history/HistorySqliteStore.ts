import fs from "node:fs";
import path from "node:path";
import type {
  ChatMessage,
  DeferredUiMessageField,
  UIChatSession,
} from "../../types/ui-chat";
import {
  StaleChatSessionWriteError,
  type ChatSessionMergeOptions,
  type ChatSessionRewriteOptions,
  type ChatSessionSummaryRecord,
  type ChatSessionWindowOptions,
  type ChatSessionWriteFence,
  type PositionedUiMessage,
  type StoredChatMessageRecord,
  type StoredChatSessionHeader,
  type StoredChatSessionRecord,
  type UiMessagePage,
  type UiMessagePageRequest,
  type UiMessageSearchResult,
  type UISessionSummaryRecord,
} from "./historyTypes";
import {
  chatContentGeometryText,
  compactChatCiteMentionTokens,
  createChatSearch,
  createChatTextGeometryShape,
  extractCommandOutputDisplayText,
  joinChatPreviewAroundCites,
  parseCommandOutputContractV1,
  readOpaqueNonBlankWellFormedString,
  CUT_LINE_GAP,
  CUT_TEXT_GAP,
  type ApprovalState,
  type ChatGeometryDeferredField,
  type CommandOutputContractV1,
  type ChatMessageGeometryMetadata,
  type ChatMessageGeometryProjection,
  type UiMessageGeometryEntry,
  type UiMessageGeometryIndex,
} from "@gyshell/shared";
import {
  applyStandardSqlitePragmas,
  openBetterSqlite3Database,
  type DatabaseHandle,
} from "./betterSqlite3Runtime";
import { resolveHistoryStoragePaths } from "./historyStoragePaths";
import { ChatSearchWorkerClient, type ChatSearchWorkerFactory } from "./chatSearchWorkerClient";
import type { createSqliteChatSearch } from "./chatSearchSqlite";
import {
  HISTORY_SCHEMA_VERSION,
  HISTORY_V2_PLAN,
  HistorySchemaTooNewError,
  SqliteHistoryMigrationTarget,
  applyHistorySchemaV2Additions,
  isUninitializedHistoryDatabase,
  readRecordedHistorySchemaVersion,
  writeHistorySchemaVersion,
} from "./historySchemaV2";
import { runJournaledMigration, type MigrationProgress } from "./migrationJournal";
import type { NativeSidecarRecord } from "../model/nativeSidecar";
import { GY_TURN_META_KEY } from "../model/turnMetaKey";
import {
  copyNativeRecords,
  prepareNativeRecords,
  pruneNativeRecords as pruneNativeRecordsIn,
  readNativeSidecars,
  writeNativeRecords,
} from "./nativeSidecarTable";
import {
  markReadFileImageSupplementRepairDone,
  noReadFileImageSupplementRepair,
  readFileImageSupplementRepairDone,
  runReadFileImageSupplementRepair,
  type ReadFileImageSupplementRepairResult,
} from "./readFileImageRepair";
import {
  asStoredMessageData,
  storedRowRole,
  type ChatSessionMessageRow,
} from "./storedChatMessageRows";

const readHistorySessionId = (value: unknown): string | undefined =>
  readOpaqueNonBlankWellFormedString(value);

const requireHistorySessionId = (value: unknown): string => {
  const sessionId = readHistorySessionId(value);
  if (sessionId === undefined) throw new Error("Session id is required.");
  return sessionId;
};

const requireHistorySessionIds = (value: unknown): string[] => {
  if (!Array.isArray(value)) throw new Error("Session ids must be an array.");
  const sessionIds = value.map((candidate) => {
    return requireHistorySessionId(candidate);
  });
  return Array.from(new Set(sessionIds));
};

export interface HistoryOpenOptions {
  /** Hears the progress of the history-v2 upgrade when the database needs it (see runJournaledMigration). */
  onUpgradeProgress?: (progress: MigrationProgress) => void;
}

interface HistorySqliteStoreOptions extends HistoryOpenOptions {
  filePath?: string;
  createChatSearchWorker?: ChatSearchWorkerFactory;
}

export interface ReadFileImageSupplementRepairOptions {
  /**
   * Reported only when the repair runs: 0 of 0 before the scan for candidate sessions, then work done of the scan
   * (two units per candidate session, at least one) plus one unit per candidate session.
   */
  onProgress?: (done: number, total: number) => void;
}

const readExpectedRevision = (
  fence: ChatSessionWriteFence | undefined,
): number | null | undefined => {
  const expected = fence?.expectedRevision;
  if (expected === undefined || expected === null) return expected;
  if (!Number.isSafeInteger(expected) || expected < 0) {
    throw new Error(`Invalid expected chat session revision: ${String(expected)}.`);
  }
  return expected;
};

/**
 * One UI history write lists each UI message once: rows are keyed by UI message id, so
 * a repeated id would keep one of the two messages and leave its position empty.
 */
const requireDistinctUiMessageIds = (
  sessionId: string,
  messages: readonly ChatMessage[],
): void => {
  const seen = new Set<string>();
  for (const message of messages) {
    if (seen.has(message.id)) {
      throw new Error(
        `Invalid UI history for session ${JSON.stringify(sessionId)}: message ${JSON.stringify(message.id)} is listed more than once; nothing was written.`,
      );
    }
    seen.add(message.id);
  }
};

/** Store-wide transcript epoch counter (history_meta). */
const CHAT_SESSION_EPOCH_META_KEY = "chat_session_epoch";

/**
 * A transcript holds each message id once: the store keys rows, positions and native records by message id, so two
 * different messages under one id would silently collapse into one row. An append-preserving merge, being
 * idempotent, accepts an exact repeat of a message (same type and data: it is the same message, written once);
 * an authoritative rewrite accepts no repeat at all.
 */
const requireDistinctMessageIds = (
  sessionId: string,
  messages: readonly StoredChatMessageRecord[],
  acceptExactRepeats: boolean,
): void => {
  const firstById = new Map<string, StoredChatMessageRecord>();
  for (const message of messages) {
    const first = firstById.get(message.id);
    if (!first) {
      firstById.set(message.id, message);
      continue;
    }
    if (
      acceptExactRepeats &&
      first.type === message.type &&
      JSON.stringify(first.data) === JSON.stringify(message.data)
    ) {
      continue;
    }
    throw new Error(
      `Invalid transcript for chat session ${JSON.stringify(sessionId)}: message ${JSON.stringify(message.id)} is listed more than once${acceptExactRepeats ? " with different content" : ""}; nothing was written.`,
    );
  }
};

interface ChatSessionRow {
  id: string;
  title: string;
  last_checkpoint_offset: number;
  last_profile_max_tokens: number | null;
  created_at: number;
  updated_at: number;
}

interface UiSessionRow {
  id: string;
  title: string;
  updated_at: number;
  messages_count: number;
  last_message_preview: string;
  ui_revision: number;
}

interface UiSessionMessageRow {
  position?: number;
  ui_message_id: string;
  backend_message_id: string | null;
  role: ChatMessage["role"];
  message_type: ChatMessage["type"];
  content: string;
  metadata_json: string | null;
  timestamp: number;
  streaming: number;
}

interface UiCommandOutputProjectionFields {
  metadata_command_output_contract_version: unknown;
  metadata_command_output_terminal_id: unknown;
  metadata_command_output_history_command_match_id: unknown;
  metadata_command_output_execution_state: unknown;
  metadata_command_output_exit_code: unknown;
  metadata_command_output_capture_state: unknown;
  metadata_command_output_capture_reason: unknown;
  metadata_command_output_observed_utf8_bytes: unknown;
  metadata_command_output_retained_utf8_bytes: unknown;
  metadata_command_output_available_line_count: unknown;
  metadata_command_output_capture_revision: unknown;
  metadata_command_output_terminal_controls_observed: unknown;
  metadata_command_output_presentation_state: unknown;
  metadata_command_output_returned_utf8_bytes: unknown;
  metadata_command_output_has_more_captured_output: unknown;
  metadata_command_output_next_cursor: unknown;
  metadata_command_output_poll_cursor: unknown;
}

interface UiSessionMessageProjectionRow
  extends
    Omit<UiSessionMessageRow, "content" | "metadata_json">,
    UiCommandOutputProjectionFields {
  content_length: number;
  content_head: string | null;
  content_tail: string | null;
  metadata_tab_name: string | null;
  metadata_intent: string | null;
  metadata_terminal_id: string | null;
  metadata_command_id: string | null;
  metadata_duration_ms: number | null;
  metadata_exit_code: number | null;
  metadata_output_length: number | null;
  metadata_output_head: string | null;
  metadata_output_tail: string | null;
  metadata_diff_length: number | null;
  metadata_diff_head: string | null;
  metadata_diff_tail: string | null;
  metadata_file_path: string | null;
  metadata_action: string | null;
  metadata_collapsed: number | null;
  metadata_is_nowait: number | null;
  metadata_tool_name: string | null;
  metadata_sub_tool_title: string | null;
  metadata_sub_tool_hint: string | null;
  metadata_sub_tool_level: string | null;
  metadata_approval_id: string | null;
  metadata_decision: string | null;
  metadata_command: string | null;
  metadata_model_name: string | null;
  metadata_total_tokens: number | null;
  metadata_max_tokens: number | null;
  metadata_details_length: number | null;
  metadata_details_head: string | null;
  metadata_details_tail: string | null;
  metadata_input_kind: string | null;
  metadata_input_images_json: string | null;
  metadata_input_images_length: number | null;
  metadata_compaction_target: string | null;
  metadata_compaction_previous: string | null;
  metadata_compaction_summary: string | null;
  metadata_compaction_rounds: number | null;
}

interface UiSessionMessageGeometryRow
  extends
    Omit<UiSessionMessageRow, "metadata_json">,
    UiCommandOutputProjectionFields {
  metadata_tab_name: unknown;
  metadata_intent: unknown;
  metadata_terminal_id: unknown;
  metadata_command_id: unknown;
  metadata_duration_ms: unknown;
  metadata_exit_code: unknown;
  metadata_output: unknown;
  metadata_diff: unknown;
  metadata_file_path: unknown;
  metadata_action: unknown;
  metadata_collapsed: unknown;
  metadata_is_nowait: unknown;
  metadata_tool_name: unknown;
  metadata_sub_tool_title: unknown;
  metadata_sub_tool_hint: unknown;
  metadata_sub_tool_level: unknown;
  metadata_approval_id: unknown;
  metadata_decision: unknown;
  metadata_command: unknown;
  metadata_model_name: unknown;
  metadata_total_tokens: unknown;
  metadata_max_tokens: unknown;
  metadata_details: unknown;
  metadata_input_kind: unknown;
  metadata_input_image_count: number | null;
  metadata_compaction_target: unknown;
  metadata_compaction_previous: unknown;
  metadata_compaction_summary: unknown;
  metadata_compaction_rounds: unknown;
  metadata_deferred: number | null;
}

const UI_MESSAGE_PAGE_DEFAULT_LIMIT = 300;
const UI_MESSAGE_PAGE_MAX_LIMIT = 1_000;
const UI_MESSAGE_LIST_FIELD_LIMIT = 12_000;
const UI_MESSAGE_GEOMETRY_PREVIEW_LIMIT = 512;
const UI_GEOMETRY_OUTPUT_MESSAGE_TYPES: ReadonlySet<ChatMessage["type"]> =
  new Set(["command", "tool_call", "file_edit", "sub_tool", "reasoning"]);
const UI_MESSAGE_STRUCTURAL_METADATA_STRING_FIELDS = [
  "tabName",
  "intent",
  "terminalId",
  "commandId",
  "filePath",
  "toolName",
  "subToolTitle",
  "subToolHint",
  "approvalId",
  "command",
  "modelName",
  "compactionBoundaryTargetBackendMessageId",
  "compactionBoundaryPreviousBackendMessageId",
  "compactionBoundarySummaryBackendMessageId",
] as const;

const isHighSurrogate = (codeUnit: number): boolean =>
  codeUnit >= 0xd800 && codeUnit <= 0xdbff;
const isLowSurrogate = (codeUnit: number): boolean =>
  codeUnit >= 0xdc00 && codeUnit <= 0xdfff;

const sliceFromStartAtUnicodeBoundary = (
  value: string,
  maxCodeUnits: number,
): string => {
  let end = Math.min(value.length, Math.max(0, maxCodeUnits));
  if (
    end > 0 &&
    end < value.length &&
    isHighSurrogate(value.charCodeAt(end - 1)) &&
    isLowSurrogate(value.charCodeAt(end))
  ) {
    end -= 1;
  }
  return value.slice(0, end);
};

const sliceFromEndAtUnicodeBoundary = (
  value: string,
  maxCodeUnits: number,
): string => {
  let start = Math.max(0, value.length - Math.max(0, maxCodeUnits));
  if (
    start > 0 &&
    start < value.length &&
    isHighSurrogate(value.charCodeAt(start - 1)) &&
    isLowSurrogate(value.charCodeAt(start))
  ) {
    start += 1;
  }
  return value.slice(start);
};

const normalizePageLimit = (value: unknown): number => {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return UI_MESSAGE_PAGE_DEFAULT_LIMIT;
  return Math.min(UI_MESSAGE_PAGE_MAX_LIMIT, Math.max(1, Math.floor(parsed)));
};

/**
 * How the head and tail of a bounded preview are joined: with a gap that says something is missing, and for user text
 * around cut cite tokens. `full` is the whole value when it is at hand (not for the head and tail SQLite already cut).
 */
type PreviewJoin = (head: string, tail: string, full?: string) => string;
const joinPreviewParts: PreviewJoin = (head, tail) =>
  `${head}${CUT_TEXT_GAP}${tail}`;
const joinPreviewAroundCites: PreviewJoin = (head, tail, full) =>
  joinChatPreviewAroundCites(head, tail, CUT_TEXT_GAP, full);
const previewJoinForContent = (role: ChatMessage["role"]): PreviewJoin =>
  role === "user" ? joinPreviewAroundCites : joinPreviewParts;

/** Head and tail of a preview of `limit` characters, its gap included. */
const previewLengths = (limit: number): { head: number; tail: number } => {
  const room = limit - CUT_TEXT_GAP.length;
  return { head: Math.ceil(room / 2), tail: Math.floor(room / 2) };
};

const createBoundedListPreview = (
  value: string,
  join: PreviewJoin = joinPreviewParts,
): string => {
  if (value.length <= UI_MESSAGE_LIST_FIELD_LIMIT) return value;
  const { head, tail } = previewLengths(UI_MESSAGE_LIST_FIELD_LIMIT);
  return join(
    sliceFromStartAtUnicodeBoundary(value, head),
    sliceFromEndAtUnicodeBoundary(value, tail),
    value,
  );
};

const isApprovalState = (value: unknown): value is ApprovalState =>
  value === "allow" || value === "deny" || value === "unanswered";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

const sanitizeUiMessageMetadata = (value: unknown): ChatMessage["metadata"] => {
  if (!isRecord(value)) return undefined;
  const metadata: NonNullable<ChatMessage["metadata"]> = {};
  const assignString = <K extends keyof typeof metadata>(key: K): void => {
    const candidate = value[key];
    if (typeof candidate === "string") {
      metadata[key] = candidate as (typeof metadata)[K];
    }
  };
  for (const field of [
    ...UI_MESSAGE_STRUCTURAL_METADATA_STRING_FIELDS,
    "output",
    "diff",
    "details",
  ] as const) {
    assignString(field);
  }
  if (
    value.action === "created" ||
    value.action === "edited" ||
    value.action === "error"
  ) {
    metadata.action = value.action;
  }
  if (
    value.subToolLevel === "info" ||
    value.subToolLevel === "warning" ||
    value.subToolLevel === "error"
  ) {
    metadata.subToolLevel = value.subToolLevel;
  }
  if (isApprovalState(value.decision)) {
    metadata.decision = value.decision;
  }
  if (value.inputKind === "normal" || value.inputKind === "inserted") {
    metadata.inputKind = value.inputKind;
  }
  for (const field of ["collapsed", "isNowait"] as const) {
    if (typeof value[field] === "boolean") {
      metadata[field] = value[field];
    }
  }
  if (Number.isSafeInteger(value.exitCode)) {
    metadata.exitCode = Number(value.exitCode);
  }
  for (const field of [
    "durationMs",
    "totalTokens",
    "maxTokens",
    "compactionBoundaryProtectedNormalRounds",
  ] as const) {
    if (Number.isSafeInteger(value[field]) && Number(value[field]) >= 0) {
      metadata[field] = Number(value[field]);
    }
  }
  const commandOutput = parseCommandOutputContractV1(value.commandOutput);
  if (commandOutput) metadata.commandOutput = commandOutput;
  if (Array.isArray(value.inputImages)) {
    const images = value.inputImages.flatMap((candidate) => {
      if (!isRecord(candidate)) return [];
      const image: NonNullable<
        NonNullable<ChatMessage["metadata"]>["inputImages"]
      >[number] = {};
      for (const field of [
        "attachmentId",
        "fileName",
        "mimeType",
        "sha256",
        "previewDataUrl",
      ] as const) {
        if (typeof candidate[field] === "string") {
          image[field] = candidate[field];
        }
      }
      if (
        Number.isSafeInteger(candidate.sizeBytes) &&
        Number(candidate.sizeBytes) >= 0
      ) {
        image.sizeBytes = Number(candidate.sizeBytes);
      }
      if (candidate.status === "ready" || candidate.status === "missing") {
        image.status = candidate.status;
      }
      return Object.keys(image).length > 0 ? [image] : [];
    });
    if (images.length > 0) metadata.inputImages = images;
  }
  return Object.keys(metadata).length > 0 ? metadata : undefined;
};

const parseUiMessageMetadata = (
  rawMetadata: string | null,
): ChatMessage["metadata"] => {
  if (!rawMetadata) return undefined;
  try {
    return sanitizeUiMessageMetadata(JSON.parse(rawMetadata));
  } catch {
    return undefined;
  }
};

const parseUiMessageRow = (row: UiSessionMessageRow): ChatMessage => ({
  id: row.ui_message_id,
  backendMessageId: row.backend_message_id ?? undefined,
  role: row.role,
  type: row.message_type,
  content: row.content,
  metadata: parseUiMessageMetadata(row.metadata_json),
  timestamp: row.timestamp,
  streaming: Boolean(row.streaming),
});

const combineProjectedText = (
  head: string | null,
  tail: string | null,
  length: number | null | undefined,
  join: PreviewJoin = joinPreviewParts,
): { value: string; deferred: boolean } => {
  const normalizedLength = Number(length || 0);
  const headValue = String(head || "");
  if (
    !Number.isFinite(normalizedLength) ||
    normalizedLength <= UI_MESSAGE_LIST_FIELD_LIMIT
  ) {
    return { value: headValue, deferred: false };
  }
  const tailValue = String(tail || "");
  const lengths = previewLengths(UI_MESSAGE_LIST_FIELD_LIMIT);
  return {
    value: join(
      sliceFromStartAtUnicodeBoundary(headValue, lengths.head),
      sliceFromEndAtUnicodeBoundary(tailValue, lengths.tail),
    ),
    deferred: true,
  };
};

const parseUiMessageProjectionRow = (
  row: UiSessionMessageProjectionRow,
): ChatMessage => {
  const content = combineProjectedText(
    row.content_head,
    row.content_tail,
    row.content_length,
    previewJoinForContent(row.role),
  );
  const output = combineProjectedText(
    row.metadata_output_head,
    row.metadata_output_tail,
    row.metadata_output_length,
  );
  const diff = combineProjectedText(
    row.metadata_diff_head,
    row.metadata_diff_tail,
    row.metadata_diff_length,
  );
  const details = combineProjectedText(
    row.metadata_details_head,
    row.metadata_details_tail,
    row.metadata_details_length,
  );
  const deferredFields: DeferredUiMessageField[] = [];
  const defer = (field: DeferredUiMessageField): void => {
    if (!deferredFields.includes(field)) deferredFields.push(field);
  };
  if (content.deferred) defer("content");
  if (output.deferred) defer("output");
  if (diff.deferred) defer("diff");
  if (details.deferred) defer("details");
  if (
    Number(row.metadata_input_images_length || 0) > UI_MESSAGE_LIST_FIELD_LIMIT
  ) {
    defer("inputImages");
  }
  const metadata: Record<string, any> = {};
  const assign = (key: string, value: unknown): void => {
    if (value !== null && value !== undefined && value !== "") {
      metadata[key] = value;
    }
  };
  const assignBoundedString = (key: string, value: unknown): void => {
    if (typeof value !== "string" || value.length === 0) return;
    const bounded = createBoundedListPreview(value);
    metadata[key] = bounded;
    if (bounded !== value) defer("metadata");
  };
  assignBoundedString("tabName", row.metadata_tab_name);
  assignBoundedString("intent", row.metadata_intent);
  assignBoundedString("terminalId", row.metadata_terminal_id);
  assignBoundedString("commandId", row.metadata_command_id);
  assign("durationMs", row.metadata_duration_ms);
  assign("exitCode", row.metadata_exit_code);
  if (output.value) assign("output", output.value);
  if (diff.value) assign("diff", diff.value);
  assignBoundedString("filePath", row.metadata_file_path);
  assignBoundedString("action", row.metadata_action);
  if (row.metadata_collapsed !== null) {
    metadata.collapsed = Boolean(row.metadata_collapsed);
  }
  if (row.metadata_is_nowait !== null) {
    metadata.isNowait = Boolean(row.metadata_is_nowait);
  }
  const commandOutput = readProjectedCommandOutput(row);
  if (commandOutput) metadata.commandOutput = commandOutput;
  assignBoundedString("toolName", row.metadata_tool_name);
  assignBoundedString("subToolTitle", row.metadata_sub_tool_title);
  assignBoundedString("subToolHint", row.metadata_sub_tool_hint);
  assignBoundedString("subToolLevel", row.metadata_sub_tool_level);
  assignBoundedString("approvalId", row.metadata_approval_id);
  assignBoundedString("decision", row.metadata_decision);
  assignBoundedString("command", row.metadata_command);
  assignBoundedString("modelName", row.metadata_model_name);
  assign("totalTokens", row.metadata_total_tokens);
  assign("maxTokens", row.metadata_max_tokens);
  if (details.value) assign("details", details.value);
  assignBoundedString("inputKind", row.metadata_input_kind);
  if (
    row.metadata_input_images_json &&
    !deferredFields.includes("inputImages")
  ) {
    try {
      metadata.inputImages = JSON.parse(row.metadata_input_images_json);
    } catch {
      // Ignore malformed optional metadata in the bounded list projection.
    }
  }
  assignBoundedString(
    "compactionBoundaryTargetBackendMessageId",
    row.metadata_compaction_target,
  );
  assignBoundedString(
    "compactionBoundaryPreviousBackendMessageId",
    row.metadata_compaction_previous,
  );
  assignBoundedString(
    "compactionBoundarySummaryBackendMessageId",
    row.metadata_compaction_summary,
  );
  assign(
    "compactionBoundaryProtectedNormalRounds",
    row.metadata_compaction_rounds,
  );

  const message: ChatMessage = {
    id: row.ui_message_id,
    backendMessageId: row.backend_message_id ?? undefined,
    role: row.role,
    type: row.message_type,
    content: content.value,
    metadata: Object.keys(metadata).length > 0 ? metadata : undefined,
    timestamp: row.timestamp,
    streaming: Boolean(row.streaming),
  };
  if (deferredFields.length > 0) {
    message.deferredPayload = { fields: deferredFields };
  }
  return message;
};

const SQL_JSON_TEXT_FIELD = (field: string): string =>
  `CASE WHEN json_valid(metadata_json) AND json_type(metadata_json, '$.${field}') = 'text' THEN json_extract(metadata_json, '$.${field}') END`;

const SQL_JSON_INTEGER_FIELD = (field: string): string =>
  `CASE WHEN json_valid(metadata_json) AND json_type(metadata_json, '$.${field}') = 'integer' THEN json_extract(metadata_json, '$.${field}') END`;

const SQL_JSON_BOOLEAN_FIELD = (field: string): string =>
  `CASE WHEN json_valid(metadata_json) AND json_type(metadata_json, '$.${field}') IN ('true', 'false') THEN json_extract(metadata_json, '$.${field}') END`;

const SQL_JSON_ARRAY_FIELD = (field: string): string =>
  `CASE WHEN json_valid(metadata_json) AND json_type(metadata_json, '$.${field}') = 'array' THEN json_extract(metadata_json, '$.${field}') END`;

const SQL_JSON_TEXT_PATH_FIELD = (path: string): string =>
  `CASE WHEN json_valid(metadata_json) AND json_type(metadata_json, '$.${path}') = 'text' THEN json_extract(metadata_json, '$.${path}') END`;

const SQL_JSON_INTEGER_PATH_FIELD = (path: string): string =>
  `CASE WHEN json_valid(metadata_json) AND json_type(metadata_json, '$.${path}') = 'integer' THEN json_extract(metadata_json, '$.${path}') END`;

const SQL_JSON_BOOLEAN_PATH_FIELD = (path: string): string =>
  `CASE WHEN json_valid(metadata_json) AND json_type(metadata_json, '$.${path}') IN ('true', 'false') THEN json_extract(metadata_json, '$.${path}') END`;

const SQL_JSON_BOUNDED_TEXT_PATH_FIELD = (
  path: string,
  maximumLength: number,
): string => {
  const expression = SQL_JSON_TEXT_PATH_FIELD(path);
  return `CASE WHEN length(${expression}) <= ${maximumLength} THEN ${expression} END`;
};

const UI_COMMAND_OUTPUT_IDENTIFIER_LIMIT = 1_024;
const UI_COMMAND_OUTPUT_CURSOR_LIMIT = 4_096;
const UI_COMMAND_OUTPUT_ENUM_LIMIT = 64;

const UI_COMMAND_OUTPUT_PROJECTION_COLUMNS = `
  ${SQL_JSON_INTEGER_PATH_FIELD("commandOutput.contractVersion")} AS metadata_command_output_contract_version,
  ${SQL_JSON_BOUNDED_TEXT_PATH_FIELD(
    "commandOutput.terminalId",
    UI_COMMAND_OUTPUT_IDENTIFIER_LIMIT,
  )} AS metadata_command_output_terminal_id,
  ${SQL_JSON_BOUNDED_TEXT_PATH_FIELD(
    "commandOutput.historyCommandMatchId",
    UI_COMMAND_OUTPUT_IDENTIFIER_LIMIT,
  )} AS metadata_command_output_history_command_match_id,
  ${SQL_JSON_BOUNDED_TEXT_PATH_FIELD(
    "commandOutput.executionState",
    UI_COMMAND_OUTPUT_ENUM_LIMIT,
  )} AS metadata_command_output_execution_state,
  ${SQL_JSON_INTEGER_PATH_FIELD("commandOutput.exitCode")} AS metadata_command_output_exit_code,
  ${SQL_JSON_BOUNDED_TEXT_PATH_FIELD(
    "commandOutput.capture.state",
    UI_COMMAND_OUTPUT_ENUM_LIMIT,
  )} AS metadata_command_output_capture_state,
  ${SQL_JSON_BOUNDED_TEXT_PATH_FIELD(
    "commandOutput.capture.reason",
    UI_COMMAND_OUTPUT_ENUM_LIMIT,
  )} AS metadata_command_output_capture_reason,
  ${SQL_JSON_INTEGER_PATH_FIELD("commandOutput.capture.observedUtf8Bytes")} AS metadata_command_output_observed_utf8_bytes,
  ${SQL_JSON_INTEGER_PATH_FIELD("commandOutput.capture.retainedUtf8Bytes")} AS metadata_command_output_retained_utf8_bytes,
  ${SQL_JSON_INTEGER_PATH_FIELD("commandOutput.capture.availableLineCount")} AS metadata_command_output_available_line_count,
  ${SQL_JSON_INTEGER_PATH_FIELD("commandOutput.capture.revision")} AS metadata_command_output_capture_revision,
  ${SQL_JSON_BOOLEAN_PATH_FIELD("commandOutput.capture.terminalControlsObserved")} AS metadata_command_output_terminal_controls_observed,
  ${SQL_JSON_BOUNDED_TEXT_PATH_FIELD(
    "commandOutput.presentation.state",
    UI_COMMAND_OUTPUT_ENUM_LIMIT,
  )} AS metadata_command_output_presentation_state,
  ${SQL_JSON_INTEGER_PATH_FIELD("commandOutput.presentation.returnedUtf8Bytes")} AS metadata_command_output_returned_utf8_bytes,
  ${SQL_JSON_BOOLEAN_PATH_FIELD("commandOutput.presentation.hasMoreCapturedOutput")} AS metadata_command_output_has_more_captured_output,
  ${SQL_JSON_BOUNDED_TEXT_PATH_FIELD(
    "commandOutput.presentation.nextCursor",
    UI_COMMAND_OUTPUT_CURSOR_LIMIT,
  )} AS metadata_command_output_next_cursor,
  ${SQL_JSON_BOUNDED_TEXT_PATH_FIELD(
    "commandOutput.presentation.pollCursor",
    UI_COMMAND_OUTPUT_CURSOR_LIMIT,
  )} AS metadata_command_output_poll_cursor`;

const readSqlBoolean = (value: unknown): unknown => {
  if (value === 0 || value === 1) return Boolean(value);
  return value;
};

const readProjectedCommandOutput = (
  row: UiCommandOutputProjectionFields,
): CommandOutputContractV1 | undefined => {
  const captureReason = row.metadata_command_output_capture_reason;
  const nextCursor = row.metadata_command_output_next_cursor;
  const pollCursor = row.metadata_command_output_poll_cursor;
  return parseCommandOutputContractV1({
    contractVersion: row.metadata_command_output_contract_version,
    terminalId: row.metadata_command_output_terminal_id,
    historyCommandMatchId: row.metadata_command_output_history_command_match_id,
    executionState: row.metadata_command_output_execution_state,
    exitCode:
      row.metadata_command_output_exit_code === null ||
      row.metadata_command_output_exit_code === undefined
        ? null
        : row.metadata_command_output_exit_code,
    capture: {
      state: row.metadata_command_output_capture_state,
      ...(captureReason !== null && captureReason !== undefined
        ? { reason: captureReason }
        : {}),
      observedUtf8Bytes: row.metadata_command_output_observed_utf8_bytes,
      retainedUtf8Bytes: row.metadata_command_output_retained_utf8_bytes,
      availableLineCount: row.metadata_command_output_available_line_count,
      revision: row.metadata_command_output_capture_revision,
      terminalControlsObserved: readSqlBoolean(
        row.metadata_command_output_terminal_controls_observed,
      ),
    },
    presentation: {
      state: row.metadata_command_output_presentation_state,
      returnedUtf8Bytes: row.metadata_command_output_returned_utf8_bytes,
      hasMoreCapturedOutput: readSqlBoolean(
        row.metadata_command_output_has_more_captured_output,
      ),
      ...(nextCursor !== null && nextCursor !== undefined
        ? { nextCursor }
        : {}),
      ...(pollCursor !== null && pollCursor !== undefined
        ? { pollCursor }
        : {}),
    },
  });
};

const UI_MESSAGE_LIST_COLUMNS = `
  position, ui_message_id, backend_message_id, role, message_type,
  length(content) AS content_length,
  CASE WHEN length(content) <= ${UI_MESSAGE_LIST_FIELD_LIMIT}
       THEN content ELSE substr(content, 1, ${Math.ceil(
         UI_MESSAGE_LIST_FIELD_LIMIT / 2,
       )}) END AS content_head,
  CASE WHEN length(content) <= ${UI_MESSAGE_LIST_FIELD_LIMIT}
       THEN '' ELSE substr(content, -${Math.floor(
         UI_MESSAGE_LIST_FIELD_LIMIT / 2,
       )}) END AS content_tail,
  timestamp, streaming,
  ${SQL_JSON_TEXT_FIELD("tabName")} AS metadata_tab_name,
  ${SQL_JSON_TEXT_FIELD("intent")} AS metadata_intent,
  ${SQL_JSON_TEXT_FIELD("terminalId")} AS metadata_terminal_id,
  ${SQL_JSON_TEXT_FIELD("commandId")} AS metadata_command_id,
  ${SQL_JSON_INTEGER_FIELD("durationMs")} AS metadata_duration_ms,
  ${SQL_JSON_INTEGER_FIELD("exitCode")} AS metadata_exit_code,
  length(${SQL_JSON_TEXT_FIELD("output")}) AS metadata_output_length,
  CASE WHEN length(${SQL_JSON_TEXT_FIELD("output")}) <= ${UI_MESSAGE_LIST_FIELD_LIMIT}
       THEN ${SQL_JSON_TEXT_FIELD("output")}
       ELSE substr(${SQL_JSON_TEXT_FIELD("output")}, 1, ${Math.ceil(
         UI_MESSAGE_LIST_FIELD_LIMIT / 2,
       )}) END AS metadata_output_head,
  CASE WHEN length(${SQL_JSON_TEXT_FIELD("output")}) <= ${UI_MESSAGE_LIST_FIELD_LIMIT}
       THEN '' ELSE substr(${SQL_JSON_TEXT_FIELD("output")}, -${Math.floor(
         UI_MESSAGE_LIST_FIELD_LIMIT / 2,
       )}) END AS metadata_output_tail,
  length(${SQL_JSON_TEXT_FIELD("diff")}) AS metadata_diff_length,
  CASE WHEN length(${SQL_JSON_TEXT_FIELD("diff")}) <= ${UI_MESSAGE_LIST_FIELD_LIMIT}
       THEN ${SQL_JSON_TEXT_FIELD("diff")}
       ELSE substr(${SQL_JSON_TEXT_FIELD("diff")}, 1, ${Math.ceil(
         UI_MESSAGE_LIST_FIELD_LIMIT / 2,
       )}) END AS metadata_diff_head,
  CASE WHEN length(${SQL_JSON_TEXT_FIELD("diff")}) <= ${UI_MESSAGE_LIST_FIELD_LIMIT}
       THEN '' ELSE substr(${SQL_JSON_TEXT_FIELD("diff")}, -${Math.floor(
         UI_MESSAGE_LIST_FIELD_LIMIT / 2,
       )}) END AS metadata_diff_tail,
  ${SQL_JSON_TEXT_FIELD("filePath")} AS metadata_file_path,
  ${SQL_JSON_TEXT_FIELD("action")} AS metadata_action,
  ${SQL_JSON_BOOLEAN_FIELD("collapsed")} AS metadata_collapsed,
  ${SQL_JSON_BOOLEAN_FIELD("isNowait")} AS metadata_is_nowait,
  ${UI_COMMAND_OUTPUT_PROJECTION_COLUMNS},
  ${SQL_JSON_TEXT_FIELD("toolName")} AS metadata_tool_name,
  ${SQL_JSON_TEXT_FIELD("subToolTitle")} AS metadata_sub_tool_title,
  ${SQL_JSON_TEXT_FIELD("subToolHint")} AS metadata_sub_tool_hint,
  ${SQL_JSON_TEXT_FIELD("subToolLevel")} AS metadata_sub_tool_level,
  ${SQL_JSON_TEXT_FIELD("approvalId")} AS metadata_approval_id,
  ${SQL_JSON_TEXT_FIELD("decision")} AS metadata_decision,
  ${SQL_JSON_TEXT_FIELD("command")} AS metadata_command,
  ${SQL_JSON_TEXT_FIELD("modelName")} AS metadata_model_name,
  ${SQL_JSON_INTEGER_FIELD("totalTokens")} AS metadata_total_tokens,
  ${SQL_JSON_INTEGER_FIELD("maxTokens")} AS metadata_max_tokens,
  length(${SQL_JSON_TEXT_FIELD("details")}) AS metadata_details_length,
  CASE WHEN length(${SQL_JSON_TEXT_FIELD("details")}) <= ${UI_MESSAGE_LIST_FIELD_LIMIT}
       THEN ${SQL_JSON_TEXT_FIELD("details")}
       ELSE substr(${SQL_JSON_TEXT_FIELD("details")}, 1, ${Math.ceil(
         UI_MESSAGE_LIST_FIELD_LIMIT / 2,
       )}) END AS metadata_details_head,
  CASE WHEN length(${SQL_JSON_TEXT_FIELD("details")}) <= ${UI_MESSAGE_LIST_FIELD_LIMIT}
       THEN '' ELSE substr(${SQL_JSON_TEXT_FIELD("details")}, -${Math.floor(
         UI_MESSAGE_LIST_FIELD_LIMIT / 2,
       )}) END AS metadata_details_tail,
  ${SQL_JSON_TEXT_FIELD("inputKind")} AS metadata_input_kind,
  CASE WHEN length(CAST(${SQL_JSON_ARRAY_FIELD("inputImages")} AS TEXT)) <= ${UI_MESSAGE_LIST_FIELD_LIMIT}
       THEN CAST(${SQL_JSON_ARRAY_FIELD("inputImages")} AS TEXT) END AS metadata_input_images_json,
  length(CAST(${SQL_JSON_ARRAY_FIELD("inputImages")} AS TEXT)) AS metadata_input_images_length,
  ${SQL_JSON_TEXT_FIELD("compactionBoundaryTargetBackendMessageId")} AS metadata_compaction_target,
  ${SQL_JSON_TEXT_FIELD("compactionBoundaryPreviousBackendMessageId")} AS metadata_compaction_previous,
  ${SQL_JSON_TEXT_FIELD("compactionBoundarySummaryBackendMessageId")} AS metadata_compaction_summary,
  ${SQL_JSON_INTEGER_FIELD("compactionBoundaryProtectedNormalRounds")} AS metadata_compaction_rounds`;

const SQL_GEOMETRY_BOUNDED_STRING_FIELD = (field: string): string => {
  const expression = SQL_JSON_TEXT_FIELD(field);
  const room = UI_MESSAGE_GEOMETRY_PREVIEW_LIMIT - CUT_LINE_GAP.length;
  const headLength = Math.ceil(room / 2);
  const tailLength = Math.floor(room / 2);
  return `CASE WHEN length(${expression}) <= ${UI_MESSAGE_GEOMETRY_PREVIEW_LIMIT}
               THEN ${expression}
               ELSE substr(${expression}, 1, ${headLength}) || '${CUT_LINE_GAP}' || substr(${expression}, -${tailLength}) END`;
};

const SQL_GEOMETRY_METADATA_DEFERRED = [
  ...UI_MESSAGE_STRUCTURAL_METADATA_STRING_FIELDS,
  "action",
  "subToolLevel",
  "decision",
  "inputKind",
]
  .map(
    (field) =>
      `length(${SQL_JSON_TEXT_FIELD(field)}) > ${UI_MESSAGE_GEOMETRY_PREVIEW_LIMIT}`,
  )
  .join(" OR ");

const UI_MESSAGE_GEOMETRY_COLUMNS = `
  position, ui_message_id, backend_message_id, role, message_type, content,
  timestamp, streaming,
  ${SQL_GEOMETRY_BOUNDED_STRING_FIELD("tabName")} AS metadata_tab_name,
  ${SQL_GEOMETRY_BOUNDED_STRING_FIELD("intent")} AS metadata_intent,
  ${SQL_GEOMETRY_BOUNDED_STRING_FIELD("terminalId")} AS metadata_terminal_id,
  ${SQL_GEOMETRY_BOUNDED_STRING_FIELD("commandId")} AS metadata_command_id,
  ${SQL_JSON_INTEGER_FIELD("durationMs")} AS metadata_duration_ms,
  ${SQL_JSON_INTEGER_FIELD("exitCode")} AS metadata_exit_code,
  ${SQL_JSON_TEXT_FIELD("output")} AS metadata_output,
  ${SQL_JSON_TEXT_FIELD("diff")} AS metadata_diff,
  ${SQL_GEOMETRY_BOUNDED_STRING_FIELD("filePath")} AS metadata_file_path,
  ${SQL_GEOMETRY_BOUNDED_STRING_FIELD("action")} AS metadata_action,
  ${SQL_JSON_BOOLEAN_FIELD("collapsed")} AS metadata_collapsed,
  ${SQL_JSON_BOOLEAN_FIELD("isNowait")} AS metadata_is_nowait,
  ${UI_COMMAND_OUTPUT_PROJECTION_COLUMNS},
  ${SQL_GEOMETRY_BOUNDED_STRING_FIELD("toolName")} AS metadata_tool_name,
  ${SQL_GEOMETRY_BOUNDED_STRING_FIELD("subToolTitle")} AS metadata_sub_tool_title,
  ${SQL_GEOMETRY_BOUNDED_STRING_FIELD("subToolHint")} AS metadata_sub_tool_hint,
  ${SQL_GEOMETRY_BOUNDED_STRING_FIELD("subToolLevel")} AS metadata_sub_tool_level,
  ${SQL_GEOMETRY_BOUNDED_STRING_FIELD("approvalId")} AS metadata_approval_id,
  ${SQL_GEOMETRY_BOUNDED_STRING_FIELD("decision")} AS metadata_decision,
  ${SQL_GEOMETRY_BOUNDED_STRING_FIELD("command")} AS metadata_command,
  ${SQL_GEOMETRY_BOUNDED_STRING_FIELD("modelName")} AS metadata_model_name,
  ${SQL_JSON_INTEGER_FIELD("totalTokens")} AS metadata_total_tokens,
  ${SQL_JSON_INTEGER_FIELD("maxTokens")} AS metadata_max_tokens,
  ${SQL_JSON_TEXT_FIELD("details")} AS metadata_details,
  ${SQL_GEOMETRY_BOUNDED_STRING_FIELD("inputKind")} AS metadata_input_kind,
  CASE WHEN json_valid(metadata_json)
             AND json_type(metadata_json, '$.inputImages') = 'array'
       THEN json_array_length(metadata_json, '$.inputImages') ELSE 0 END AS metadata_input_image_count,
  ${SQL_GEOMETRY_BOUNDED_STRING_FIELD("compactionBoundaryTargetBackendMessageId")} AS metadata_compaction_target,
  ${SQL_GEOMETRY_BOUNDED_STRING_FIELD("compactionBoundaryPreviousBackendMessageId")} AS metadata_compaction_previous,
  ${SQL_GEOMETRY_BOUNDED_STRING_FIELD("compactionBoundarySummaryBackendMessageId")} AS metadata_compaction_summary,
  ${SQL_JSON_INTEGER_FIELD("compactionBoundaryProtectedNormalRounds")} AS metadata_compaction_rounds,
  CASE WHEN ${SQL_GEOMETRY_METADATA_DEFERRED} THEN 1 ELSE 0 END AS metadata_deferred`;

export const projectUiMessageForList = (message: ChatMessage): ChatMessage => {
  const deferredFields: DeferredUiMessageField[] = Array.from(
    new Set(message.deferredPayload?.fields || []),
  );
  const defer = (field: DeferredUiMessageField): void => {
    if (!deferredFields.includes(field)) deferredFields.push(field);
  };
  const boundedContent = createBoundedListPreview(
    message.content,
    previewJoinForContent(message.role),
  );
  if (boundedContent !== message.content) defer("content");

  let metadata = sanitizeUiMessageMetadata(message.metadata);
  if (metadata) {
    for (const field of ["output", "diff", "details"] as const) {
      const current = metadata[field];
      if (typeof current !== "string") continue;
      const bounded = createBoundedListPreview(current);
      if (bounded !== current) {
        metadata[field] = bounded;
        defer(field);
      }
    }
    for (const field of UI_MESSAGE_STRUCTURAL_METADATA_STRING_FIELDS) {
      const current = metadata[field];
      if (typeof current !== "string") continue;
      const bounded = createBoundedListPreview(current);
      if (bounded !== current) {
        metadata[field] = bounded as never;
        defer("metadata");
      }
    }
    const commandOutput = parseCommandOutputContractV1(metadata.commandOutput);
    if (commandOutput) {
      metadata.commandOutput = commandOutput;
    } else {
      delete metadata.commandOutput;
    }
    if (Array.isArray(metadata.inputImages)) {
      let serializedImagesLength = Number.POSITIVE_INFINITY;
      try {
        serializedImagesLength = JSON.stringify(metadata.inputImages).length;
      } catch {
        // Cyclic or otherwise non-serializable attachment metadata is deferred.
      }
      if (serializedImagesLength > UI_MESSAGE_LIST_FIELD_LIMIT) {
        delete metadata.inputImages;
        defer("inputImages");
      }
    }
  }

  return {
    ...message,
    content: boundedContent,
    metadata,
    ...(deferredFields.length > 0
      ? { deferredPayload: { fields: deferredFields } }
      : {}),
  };
};

const serializeUiMessageMetadata = (message: ChatMessage): string | null =>
  message.metadata ? JSON.stringify(message.metadata) : null;

const readStoredTurnMeta = (data: any): unknown =>
  data?.data?.additional_kwargs?.[GY_TURN_META_KEY] ??
  data?.additional_kwargs?.[GY_TURN_META_KEY];

/**
 * JSON of an incoming merge row. Merges never drop turn metadata: when the incoming row has none, the
 * stored row's metadata is carried over (a merge writes a snapshot that may predate the commit annotation).
 * The caller's object is never mutated.
 */
const serializeMergedMessageData = (
  incoming: StoredChatMessageRecord,
  storedJson: string | undefined,
): string => {
  const json = JSON.stringify(incoming.data);
  if (storedJson === undefined || readStoredTurnMeta(incoming.data) != null) {
    return json;
  }
  let storedMeta: unknown;
  try {
    storedMeta = readStoredTurnMeta(JSON.parse(storedJson));
  } catch {
    return json;
  }
  if (storedMeta == null) return json;
  const copy = JSON.parse(json);
  const holder =
    copy?.data && typeof copy.data === "object" && !Array.isArray(copy.data)
      ? copy.data
      : copy && typeof copy === "object" && !Array.isArray(copy)
        ? copy
        : null;
  if (!holder) return json;
  const kwargs = holder.additional_kwargs;
  holder.additional_kwargs = {
    ...(kwargs && typeof kwargs === "object" && !Array.isArray(kwargs)
      ? kwargs
      : {}),
    [GY_TURN_META_KEY]: storedMeta,
  };
  return JSON.stringify(copy);
};

const isStoredCompactionMarker = (message: StoredChatMessageRecord): boolean =>
  message.data?.data?.additional_kwargs?.last_compaction === true ||
  message.data?.additional_kwargs?.last_compaction === true;

/**
 * null: the row's stored JSON is unreadable (damaged on disk, or a legacy row the v2 migration kept as it was).
 * The record's type is the row's role (storedRowRole), not the column as stored.
 */
const mapStoredChatMessageRow = (
  message: ChatSessionMessageRow,
): StoredChatMessageRecord | null => {
  let data: unknown;
  try {
    data = JSON.parse(message.message_data_json);
  } catch {
    return null;
  }
  return {
    id: message.message_id,
    type: storedRowRole(message, asStoredMessageData(data)),
    data,
  };
};

/**
 * The readable messages of some rows of one session. An unreadable row is skipped (logged with its position, never
 * its content), so one damaged row cannot make the session, or the history list, fail to load. Append-preserving
 * saves leave the skipped row in place; an authoritative rewrite (rollback) replaces the transcript as loaded,
 * without it.
 */
const mapReadableChatMessageRows = (
  sessionId: string,
  rows: readonly ChatSessionMessageRow[],
): StoredChatMessageRecord[] => {
  const messages: StoredChatMessageRecord[] = [];
  const skipped: Array<number | string> = [];
  for (const row of rows) {
    const message = mapStoredChatMessageRow(row);
    if (message) messages.push(message);
    else skipped.push(row.position ?? row.message_id);
  }
  if (skipped.length > 0) {
    console.warn(
      `[HistorySqliteStore] Skipped ${skipped.length} unreadable stored message(s) of chat session ${JSON.stringify(sessionId)} (positions ${skipped.slice(0, 10).join(", ")}${skipped.length > 10 ? ", …" : ""}).`,
    );
  }
  return messages;
};

const createGeometryPreview = (
  value: string,
  join: PreviewJoin = joinPreviewParts,
): { value: string; deferred: boolean } => {
  if (value.length <= UI_MESSAGE_GEOMETRY_PREVIEW_LIMIT) {
    return { value, deferred: false };
  }
  const { head, tail } = previewLengths(UI_MESSAGE_GEOMETRY_PREVIEW_LIMIT);
  return {
    // The full field is loaded on demand.
    value: join(
      sliceFromStartAtUnicodeBoundary(value, head),
      sliceFromEndAtUnicodeBoundary(value, tail),
      value,
    ),
    deferred: true,
  };
};

const readGeometryMetadata = (
  row: UiSessionMessageGeometryRow,
): {
  metadata?: ChatMessageGeometryMetadata;
  output: string;
  diff: string;
  details: string;
  inputImageCount: number;
  deferred: boolean;
} => {
  const output = extractCommandOutputDisplayText(
    typeof row.metadata_output === "string" ? row.metadata_output : "",
  );
  const diff = typeof row.metadata_diff === "string" ? row.metadata_diff : "";
  const details =
    typeof row.metadata_details === "string" ? row.metadata_details : "";
  const inputImageCount = Math.max(
    0,
    Math.floor(Number(row.metadata_input_image_count || 0)),
  );
  const metadata: ChatMessageGeometryMetadata = {};
  let deferred = row.metadata_deferred === 1;
  const assignBoundedString = <K extends keyof ChatMessageGeometryMetadata>(
    key: K,
    value: unknown,
  ): void => {
    if (typeof value !== "string" || value.length === 0) return;
    const bounded = createGeometryPreview(value);
    metadata[key] = bounded.value as ChatMessageGeometryMetadata[K];
    deferred ||= bounded.deferred;
  };
  assignBoundedString("tabName", row.metadata_tab_name);
  assignBoundedString("intent", row.metadata_intent);
  assignBoundedString("terminalId", row.metadata_terminal_id);
  assignBoundedString("commandId", row.metadata_command_id);
  assignBoundedString("filePath", row.metadata_file_path);
  assignBoundedString("toolName", row.metadata_tool_name);
  assignBoundedString("subToolTitle", row.metadata_sub_tool_title);
  assignBoundedString("subToolHint", row.metadata_sub_tool_hint);
  assignBoundedString("approvalId", row.metadata_approval_id);
  assignBoundedString("command", row.metadata_command);
  assignBoundedString("modelName", row.metadata_model_name);
  assignBoundedString(
    "compactionBoundaryTargetBackendMessageId",
    row.metadata_compaction_target,
  );
  assignBoundedString(
    "compactionBoundaryPreviousBackendMessageId",
    row.metadata_compaction_previous,
  );
  assignBoundedString(
    "compactionBoundarySummaryBackendMessageId",
    row.metadata_compaction_summary,
  );

  if (Number.isSafeInteger(row.metadata_exit_code)) {
    metadata.exitCode = Number(row.metadata_exit_code);
  }
  if (typeof row.metadata_collapsed === "boolean") {
    metadata.collapsed = row.metadata_collapsed;
  } else if (row.metadata_collapsed === 0 || row.metadata_collapsed === 1) {
    metadata.collapsed = Boolean(row.metadata_collapsed);
  }
  if (typeof row.metadata_is_nowait === "boolean") {
    metadata.isNowait = row.metadata_is_nowait;
  } else if (row.metadata_is_nowait === 0 || row.metadata_is_nowait === 1) {
    metadata.isNowait = Boolean(row.metadata_is_nowait);
  }
  if (
    row.metadata_action === "created" ||
    row.metadata_action === "edited" ||
    row.metadata_action === "error"
  ) {
    metadata.action = row.metadata_action;
  }
  if (
    row.metadata_sub_tool_level === "info" ||
    row.metadata_sub_tool_level === "warning" ||
    row.metadata_sub_tool_level === "error"
  ) {
    metadata.subToolLevel = row.metadata_sub_tool_level;
  }
  if (isApprovalState(row.metadata_decision)) {
    metadata.decision = row.metadata_decision;
  }
  if (
    row.metadata_input_kind === "normal" ||
    row.metadata_input_kind === "inserted"
  ) {
    metadata.inputKind = row.metadata_input_kind;
  }
  for (const [key, value] of [
    ["durationMs", row.metadata_duration_ms],
    ["totalTokens", row.metadata_total_tokens],
    ["maxTokens", row.metadata_max_tokens],
    ["compactionBoundaryProtectedNormalRounds", row.metadata_compaction_rounds],
  ] as const) {
    if (Number.isSafeInteger(value) && Number(value) >= 0) {
      metadata[key] = Number(value);
    }
  }
  const commandOutput = readProjectedCommandOutput(row);
  if (commandOutput) metadata.commandOutput = commandOutput;
  return {
    metadata: Object.keys(metadata).length > 0 ? metadata : undefined,
    output,
    diff,
    details,
    inputImageCount,
    deferred,
  };
};

const createUiMessageGeometryEntry = (
  row: UiSessionMessageGeometryRow,
): UiMessageGeometryEntry => {
  const metadata = readGeometryMetadata(row);
  const needsContent =
    row.message_type !== "tokens_count" &&
    row.message_type !== "compaction_boundary";
  const needsOutput = UI_GEOMETRY_OUTPUT_MESSAGE_TYPES.has(row.message_type);
  const needsDiff = row.message_type === "file_edit";
  const needsDetails = row.message_type === "error";
  const contentPreview = createGeometryPreview(
    needsContent ? row.content : "",
    previewJoinForContent(row.role),
  );
  const outputPreview = createGeometryPreview(
    needsOutput ? metadata.output : "",
  );
  const diffPreview = createGeometryPreview(needsDiff ? metadata.diff : "");
  const detailsPreview = createGeometryPreview(
    needsDetails ? metadata.details : "",
  );
  const deferredFields: ChatGeometryDeferredField[] = [];
  if (contentPreview.deferred) deferredFields.push("content");
  if (outputPreview.deferred) deferredFields.push("output");
  if (diffPreview.deferred) deferredFields.push("diff");
  if (detailsPreview.deferred) deferredFields.push("details");
  if (metadata.inputImageCount > 0) deferredFields.push("inputImages");
  if (metadata.deferred) deferredFields.push("metadata");
  const projection: ChatMessageGeometryProjection = {
    content: contentPreview.value,
    ...(outputPreview.value ? { output: outputPreview.value } : {}),
    ...(diffPreview.value ? { diff: diffPreview.value } : {}),
    ...(detailsPreview.value ? { details: detailsPreview.value } : {}),
    ...(deferredFields.length > 0 ? { deferredFields } : {}),
  };
  return {
    position: Number(row.position),
    id: row.ui_message_id,
    ...(row.backend_message_id
      ? { backendMessageId: row.backend_message_id }
      : {}),
    role: row.role,
    type: row.message_type,
    timestamp: row.timestamp,
    streaming: Boolean(row.streaming),
    ...(metadata.metadata ? { metadata: metadata.metadata } : {}),
    geometry: {
      contentShape: needsContent
        ? createChatTextGeometryShape(chatContentGeometryText(row.role, row.content))
        : { lineBuckets: [], blankLineCount: 1 },
      ...(needsOutput && metadata.output
        ? { outputShape: createChatTextGeometryShape(metadata.output) }
        : {}),
      ...(needsDiff && metadata.diff
        ? { diffShape: createChatTextGeometryShape(metadata.diff) }
        : {}),
      ...(needsDetails && metadata.details
        ? { detailsShape: createChatTextGeometryShape(metadata.details) }
        : {}),
      inputImageCount: metadata.inputImageCount,
    },
    projection,
  };
};

export class HistorySqliteStore {
  private readonly filePath: string;
  private readonly db: DatabaseHandle;
  private readonly searchWorker?: ChatSearchWorkerClient;
  private localSearch?: ReturnType<typeof createSqliteChatSearch>;
  constructor(options?: HistorySqliteStoreOptions) {
    this.filePath =
      options?.filePath || resolveHistoryStoragePaths().sqliteDbPath;
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    this.db = HistorySqliteStore.openAtCurrentSchema(this.filePath, options);
    if (options?.createChatSearchWorker && this.filePath !== ':memory:') {
      this.searchWorker = new ChatSearchWorkerClient(this.filePath, options.createChatSearchWorker);
    }
  }

  /**
   * Opens the history database at the current schema: a new database is created at v2; an older one is upgraded by
   * the journaled history-v2 migration (backup, per-step transactions, verify, restore on failure); a newer one is
   * refused. Throws (with no connection left open) when the database cannot be brought to the current schema.
   *
   * The recorded version is read before the first write (pragmas and DDL included): a database written by a newer
   * release, even one that holds only its version record, is refused exactly as it was found. One GyShell process
   * uses a data folder at a time (see dataFolderLock), so nothing else writes the file meanwhile.
   */
  static openAtCurrentSchema(filePath: string, options?: HistoryOpenOptions): DatabaseHandle {
    let db = openBetterSqlite3Database(filePath);
    try {
      const recorded = readRecordedHistorySchemaVersion(db);
      if (recorded !== undefined && recorded > HISTORY_SCHEMA_VERSION) {
        throw new HistorySchemaTooNewError(recorded, HISTORY_SCHEMA_VERSION);
      }
      const fresh = isUninitializedHistoryDatabase(db);
      HistorySqliteStore.initializeDatabase(db);
      if (fresh) {
        db.transaction(() => {
          applyHistorySchemaV2Additions(db);
          writeHistorySchemaVersion(db, HISTORY_SCHEMA_VERSION);
          // nothing to repair: this release writes every read_file supplement with its id (without the mark, the
          // next start would run the repair's scan, and show it as an upgrade)
          markReadFileImageSupplementRepairDone(db);
        })();
        return db;
      }
      const target = new SqliteHistoryMigrationTarget(filePath, db);
      try {
        const outcome = runJournaledMigration(target, HISTORY_V2_PLAN, {
          onProgress: options?.onUpgradeProgress,
        });
        if (outcome.status === "migrated") {
          target.removeStaleBackups(outcome.backup);
          console.log(
            `[HistorySqliteStore] Conversation history upgraded to schema v${outcome.version}${outcome.resumed ? " (resumed)" : ""}; the previous database is kept as ${outcome.backup.ref}.`,
          );
        } else {
          // idempotent: a current database also holds every object of the current schema
          target.transaction(() => applyHistorySchemaV2Additions(target.handle()));
        }
      } finally {
        // a byte-copy backup, the check of restored data against one and restore() replace the connection
        db = target.handle();
      }
      return db;
    } catch (error) {
      try {
        if (db.open) db.close();
      } catch {
        // surface the original error
      }
      throw error;
    }
  }

  /**
   * The one-time read_file supplement repair (see readFileImageRepair.ts). Each session is rewritten in its own
   * transaction; the mark is written after the last one.
   */
  repairReadFileImageSupplementDuplicates(
    options?: ReadFileImageSupplementRepairOptions,
  ): ReadFileImageSupplementRepairResult {
    if (readFileImageSupplementRepairDone(this.db)) return noReadFileImageSupplementRepair();
    const listener = options?.onProgress;
    // progress is advisory: a listener that throws must not stop the repair part way
    const report = (done: number, total: number): void => {
      try {
        listener?.(done, total);
      } catch {
        // ignored
      }
    };
    return runReadFileImageSupplementRepair(
      this.db,
      {
        nextChatSessionEpoch: () => this.nextChatSessionEpoch(),
        pruneNativeRecords: (sessionId) => this.pruneNativeRecords(sessionId),
      },
      report,
    );
  }

  static initializeDatabase(db: DatabaseHandle): void {
    applyStandardSqlitePragmas(db);

    db.exec(`
      CREATE TABLE IF NOT EXISTS history_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS chat_sessions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        last_checkpoint_offset INTEGER NOT NULL DEFAULT 0,
        last_profile_max_tokens INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS chat_session_messages (
        session_id TEXT NOT NULL,
        position INTEGER NOT NULL,
        message_id TEXT NOT NULL,
        message_type TEXT NOT NULL,
        message_data_json TEXT NOT NULL,
        is_compaction_marker INTEGER,
        PRIMARY KEY (session_id, position),
        UNIQUE (session_id, message_id),
        FOREIGN KEY (session_id) REFERENCES chat_sessions(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_chat_session_messages_session_id
      ON chat_session_messages(session_id, position);

      CREATE TABLE IF NOT EXISTS ui_sessions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        messages_count INTEGER NOT NULL DEFAULT 0,
        last_message_preview TEXT NOT NULL DEFAULT '',
        ui_revision INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS ui_session_messages (
        session_id TEXT NOT NULL,
        position INTEGER NOT NULL,
        ui_message_id TEXT NOT NULL,
        backend_message_id TEXT,
        role TEXT NOT NULL,
        message_type TEXT NOT NULL,
        content TEXT NOT NULL,
        metadata_json TEXT,
        timestamp INTEGER NOT NULL,
        streaming INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (session_id, position),
        UNIQUE (ui_message_id),
        FOREIGN KEY (session_id) REFERENCES ui_sessions(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_ui_session_messages_session_id
      ON ui_session_messages(session_id, position);

      CREATE INDEX IF NOT EXISTS idx_ui_session_messages_backend_message
      ON ui_session_messages(session_id, backend_message_id);

      CREATE INDEX IF NOT EXISTS idx_ui_sessions_updated_at
      ON ui_sessions(updated_at DESC);
    `);

    const chatMessageColumns = db.pragma(
      "table_info(chat_session_messages)",
    ) as Array<{ name: string }>;
    if (
      !chatMessageColumns.some(
        (column) => column.name === "is_compaction_marker",
      )
    ) {
      db.exec(
        "ALTER TABLE chat_session_messages ADD COLUMN is_compaction_marker INTEGER",
      );
    }
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_chat_session_messages_compaction
      ON chat_session_messages(session_id, is_compaction_marker, position);
    `);

    const uiSessionColumns = db.pragma("table_info(ui_sessions)") as Array<{
      name: string;
    }>;
    if (!uiSessionColumns.some((column) => column.name === "ui_revision")) {
      db.exec(
        "ALTER TABLE ui_sessions ADD COLUMN ui_revision INTEGER NOT NULL DEFAULT 0",
      );
    }
  }


  getFilePath(): string {
    return this.filePath;
  }

  close(): void {
    this.searchWorker?.close();
    this.localSearch = undefined;
    this.db.close();
  }

  getMaxUiRevision(): number {
    const row = this.db
      .prepare("SELECT COALESCE(MAX(ui_revision), 0) AS value FROM ui_sessions")
      .get() as { value: number };
    return Math.max(0, Math.floor(Number(row?.value || 0)));
  }

  /** Raises the stored ui_revision; changes no content. */
  updateUiSessionRevision(sessionId: string, uiRevision: number): boolean {
    sessionId = requireHistorySessionId(sessionId);
    const normalizedRevision = Math.max(0, Math.floor(uiRevision));
    const result = this.db
      .prepare(
        `UPDATE ui_sessions
         SET ui_revision = MAX(ui_revision, ?)
         WHERE id = ?`,
      )
      .run(normalizedRevision, sessionId);
    return result.changes > 0;
  }

  /**
   * Call inside the write transaction, before writing the given messages to the UI session. UI message ids are unique
   * across the store (ui_session_messages UNIQUE (ui_message_id)) while every read and write addresses a row by
   * session and id, so an id stored under another session is refused (writing it would change the other session's
   * row and leave this one without it). With keptBefore, an id stored in this session
   * before that position is refused too: the write keeps those rows, so the id would be listed twice.
   */
  private requireWritableUiMessageIds(
    sessionId: string,
    messages: readonly ChatMessage[],
    keptBefore?: number,
  ): void {
    const findStored = this.db.prepare(
      "SELECT session_id, position FROM ui_session_messages WHERE ui_message_id = ?",
    );
    for (const message of messages) {
      const stored = findStored.get(message.id) as
        | { session_id: string; position: number }
        | undefined;
      if (!stored) continue;
      if (stored.session_id !== sessionId) {
        throw new Error(
          `Invalid UI history for session ${JSON.stringify(sessionId)}: message ${JSON.stringify(message.id)} belongs to another session; nothing was written.`,
        );
      }
      if (keptBefore !== undefined && Number(stored.position) < keptBefore) {
        throw new Error(
          `Invalid UI history for session ${JSON.stringify(sessionId)}: message ${JSON.stringify(message.id)} is already stored at position ${Number(stored.position)}, before the written range (from ${keptBefore}); nothing was written.`,
        );
      }
    }
  }

  getMeta(key: string): string | null {
    const row = this.db
      .prepare("SELECT value FROM history_meta WHERE key = ?")
      .get(key) as { value: string } | undefined;
    return row?.value ?? null;
  }

  setMeta(key: string, value: string): void {
    this.db
      .prepare(
        `INSERT INTO history_meta (key, value)
         VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run(key, value);
  }

  loadChatSession(sessionId: string): StoredChatSessionRecord | null {
    const exactSessionId = readHistorySessionId(sessionId);
    if (exactSessionId === undefined) return null;
    sessionId = exactSessionId;
    const row = this.db
      .prepare(
        `SELECT id, title, last_checkpoint_offset, last_profile_max_tokens, created_at, updated_at
         FROM chat_sessions
         WHERE id = ?`,
      )
      .get(sessionId) as ChatSessionRow | undefined;
    if (!row || row.id !== sessionId) {
      return null;
    }

    const messageRows = this.db
      .prepare(
        `SELECT position, message_id, message_type, message_data_json
         FROM chat_session_messages
         WHERE session_id = ?
         ORDER BY position ASC`,
      )
      .all(sessionId) as ChatSessionMessageRow[];

    return {
      id: row.id,
      title: row.title,
      messages: mapReadableChatMessageRows(sessionId, messageRows),
      lastCheckpointOffset: row.last_checkpoint_offset,
      lastProfileMaxTokens: row.last_profile_max_tokens ?? undefined,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  loadChatSessionHeader(sessionId: string): StoredChatSessionHeader | null {
    const exactSessionId = readHistorySessionId(sessionId);
    if (exactSessionId === undefined) return null;
    sessionId = exactSessionId;
    const row = this.db
      .prepare(
        `SELECT chat.id, chat.title, chat.last_checkpoint_offset,
                chat.last_profile_max_tokens, chat.created_at, chat.updated_at,
                COUNT(messages.message_id) AS messages_count
         FROM chat_sessions AS chat
         LEFT JOIN chat_session_messages AS messages
           ON messages.session_id = chat.id
         WHERE chat.id = ?
         GROUP BY chat.id`,
      )
      .get(sessionId) as
      | (ChatSessionRow & { messages_count: number })
      | undefined;
    if (!row || row.id !== sessionId) return null;

    this.backfillChatCompactionMarkers(sessionId);
    const marker = this.db
      .prepare(
        `SELECT position, message_id
         FROM chat_session_messages
         WHERE session_id = ? AND is_compaction_marker = 1
         ORDER BY position DESC
         LIMIT 1`,
      )
      .get(sessionId) as { position: number; message_id: string } | undefined;

    return {
      id: row.id,
      title: row.title,
      updatedAt: row.updated_at,
      createdAt: row.created_at,
      messagesCount: row.messages_count,
      lastCheckpointOffset: row.last_checkpoint_offset,
      lastProfileMaxTokens: row.last_profile_max_tokens ?? undefined,
      ...(marker
        ? {
            runtimeStartPosition: marker.position,
            runtimeMarkerMessageId: marker.message_id,
          }
        : {}),
    };
  }

  loadChatSessionTail(
    sessionId: string,
    limit = 768,
  ): {
    messages: StoredChatMessageRecord[];
    startPosition: number;
    totalCount: number;
  } | null {
    const header = this.loadChatSessionHeader(sessionId);
    if (!header) return null;
    const safeLimit = Math.min(2_000, Math.max(1, Math.floor(limit)));
    const rows = (
      this.db
        .prepare(
          `SELECT position, message_id, message_type, message_data_json,
                  is_compaction_marker
           FROM chat_session_messages
           WHERE session_id = ?
           ORDER BY position DESC
           LIMIT ?`,
        )
        .all(sessionId, safeLimit) as ChatSessionMessageRow[]
    ).reverse();
    return {
      messages: mapReadableChatMessageRows(sessionId, rows),
      startPosition: rows[0]?.position ?? header.messagesCount,
      totalCount: header.messagesCount,
    };
  }

  loadChatSessionMessagesFromPosition(
    sessionId: string,
    startPosition: number,
  ): StoredChatMessageRecord[] {
    const exactSessionId = readHistorySessionId(sessionId);
    if (exactSessionId === undefined) return [];
    sessionId = exactSessionId;
    const rows = this.db
      .prepare(
        `SELECT position, message_id, message_type, message_data_json,
                is_compaction_marker
         FROM chat_session_messages
         WHERE session_id = ? AND position >= ?
         ORDER BY position ASC`,
      )
      .all(
        sessionId,
        Math.max(0, Math.floor(startPosition)),
      ) as ChatSessionMessageRow[];
    return mapReadableChatMessageRows(sessionId, rows);
  }

  loadLeadingChatSystemMessages(
    sessionId: string,
    beforePosition: number,
  ): StoredChatMessageRecord[] {
    const exactSessionId = readHistorySessionId(sessionId);
    if (exactSessionId === undefined) return [];
    sessionId = exactSessionId;
    const boundary = Math.max(0, Math.floor(beforePosition));
    if (boundary === 0) return [];

    const pageSize = 64;
    const leading: StoredChatMessageRecord[] = [];
    for (let offset = 0; offset < boundary; offset += pageSize) {
      const rows = this.db
        .prepare(
          `SELECT position, message_id, message_type, message_data_json,
                  is_compaction_marker
           FROM chat_session_messages
           WHERE session_id = ? AND position >= ? AND position < ?
           ORDER BY position ASC
           LIMIT ?`,
        )
        .all(sessionId, offset, boundary, pageSize) as ChatSessionMessageRow[];
      if (rows.length === 0) break;
      for (const row of rows) {
        const message = mapStoredChatMessageRow(row);
        // an unreadable row is not a system prompt: the leading run ends there
        if (message?.data?.type !== "system") return leading;
        leading.push(message);
      }
      if (rows.length < pageSize) break;
    }
    return leading;
  }

  private backfillChatCompactionMarkers(sessionId: string): void {
    const pending = this.db
      .prepare(
        `SELECT 1
         FROM chat_session_messages
         WHERE session_id = ? AND is_compaction_marker IS NULL
         LIMIT 1`,
      )
      .get(sessionId);
    if (!pending) return;

    this.db
      .prepare(
        // CASE tests its branches in order: json_extract never sees an unreadable row (it would throw)
        `UPDATE chat_session_messages
         SET is_compaction_marker = CASE
           WHEN NOT json_valid(message_data_json) THEN 0
           WHEN json_extract(
             message_data_json,
             '$.data.additional_kwargs.last_compaction'
           ) = 1 THEN 1
           ELSE 0
         END
         WHERE session_id = ? AND is_compaction_marker IS NULL`,
      )
      .run(sessionId);
  }

  listChatSessionSummaries(): ChatSessionSummaryRecord[] {
    const rows = this.db
      .prepare(
        `SELECT chat.id, chat.title, chat.updated_at, chat.created_at,
                chat.last_checkpoint_offset, chat.last_profile_max_tokens,
                COUNT(messages.message_id) AS messages_count
         FROM chat_sessions AS chat
         LEFT JOIN chat_session_messages AS messages
           ON messages.session_id = chat.id
         GROUP BY chat.id
         ORDER BY chat.updated_at DESC`,
      )
      .all() as Array<
      ChatSessionRow & {
        messages_count: number;
      }
    >;

    return rows
      .filter((row) => readHistorySessionId(row.id) !== undefined)
      .map((row) => this.toChatSessionSummary(row));
  }

  loadChatSessionSummary(sessionId: string): ChatSessionSummaryRecord | null {
    const exactSessionId = readHistorySessionId(sessionId);
    if (exactSessionId === undefined) return null;
    sessionId = exactSessionId;
    // Counting through a correlated subquery keeps this on the session index
    // instead of aggregating every message row like the list query does.
    const row = this.db
      .prepare(
        `SELECT chat.id, chat.title, chat.updated_at, chat.created_at,
                chat.last_checkpoint_offset, chat.last_profile_max_tokens,
                (SELECT COUNT(*)
                   FROM chat_session_messages AS messages
                  WHERE messages.session_id = chat.id) AS messages_count
         FROM chat_sessions AS chat
         WHERE chat.id = ?`,
      )
      .get(sessionId) as
      | (ChatSessionRow & { messages_count: number })
      | undefined;

    return row?.id === sessionId ? this.toChatSessionSummary(row) : null;
  }

  private toChatSessionSummary(
    row: ChatSessionRow & { messages_count: number },
  ): ChatSessionSummaryRecord {
    return {
      id: row.id,
      title: row.title,
      updatedAt: row.updated_at,
      createdAt: row.created_at,
      messagesCount: row.messages_count,
      lastCheckpointOffset: row.last_checkpoint_offset,
      lastProfileMaxTokens: row.last_profile_max_tokens ?? undefined,
    };
  }

  listChatSessions(): StoredChatSessionRecord[] {
    return this.listChatSessionSummaries()
      .map((summary) => this.loadChatSession(summary.id))
      .filter(
        (session): session is StoredChatSessionRecord => session !== null,
      );
  }

  saveChatSession(
    session: StoredChatSessionRecord,
    options?: ChatSessionRewriteOptions,
  ): void {
    requireHistorySessionId(session?.id);
    this.saveChatSessionWindow(session, options);
  }

  /** Records of messages the session no longer holds (call inside the transaction that removed them). */
  private pruneNativeRecords(sessionId: string): void {
    pruneNativeRecordsIn(this.db, sessionId);
  }

  /**
   * Stored sidecars of a session (optionally only of some messages), re-validated on read: a record that no longer
   * validates is skipped (its turn simply is not replayed natively) and counted. With message ids, only those
   * messages' rows are read (idx_native_sidecars_message): a request asks for the few messages it replays, while the
   * session keeps the records of every message it still holds.
   */
  loadNativeSidecars(
    sessionId: string,
    messageIds?: readonly string[],
  ): { records: NativeSidecarRecord[]; invalid: number } {
    const exactSessionId = readHistorySessionId(sessionId);
    if (exactSessionId === undefined) return { records: [], invalid: 0 };
    if (messageIds && messageIds.length === 0) return { records: [], invalid: 0 };
    return readNativeSidecars(this.db, exactSessionId, messageIds);
  }

  /**
   * Current transcript epoch: the stored session's revision, or the pending claim of a session whose first save has
   * not happened yet; null when there is neither (never saved nor claimed, or deleted).
   */
  loadChatSessionRevision(sessionId: string): number | null {
    const exactSessionId = readHistorySessionId(sessionId);
    if (exactSessionId === undefined) return null;
    const row = this.db
      .prepare("SELECT revision FROM chat_sessions WHERE id = ?")
      .get(exactSessionId) as { revision: number } | undefined;
    if (row) return Number(row.revision);
    const claim = this.db
      .prepare("SELECT revision FROM chat_session_claims WHERE session_id = ?")
      .get(exactSessionId) as { revision: number } | undefined;
    return claim ? Number(claim.revision) : null;
  }

  /**
   * A consistent snapshot for an authoritative rewrite: the session and the revision it was read at (one read
   * transaction). Fence the rewrite with that revision, so it is refused when another writer committed meanwhile.
   */
  loadChatSessionSnapshot(
    sessionId: string,
  ): { session: StoredChatSessionRecord; revision: number } | null {
    return this.db.transaction(() => {
      const session = this.loadChatSession(sessionId);
      const revision = session ? this.loadChatSessionRevision(session.id) : null;
      return session && revision !== null ? { session, revision } : null;
    })();
  }

  /**
   * Starts a writer epoch: gives the session a new revision and returns it. Saves fenced with the returned revision
   * are refused after any later claim, authoritative rewrite or delete. A session without a stored row keeps the
   * claim in chat_session_claims; its first save creates the row at the claimed revision.
   */
  claimChatSessionRevision(sessionId: string): number {
    sessionId = requireHistorySessionId(sessionId);
    return this.db
      .transaction(() => {
        const revision = this.nextChatSessionEpoch();
        const claimed = this.db
          .prepare("UPDATE chat_sessions SET revision = ? WHERE id = ?")
          .run(revision, sessionId);
        if (claimed.changes === 0) {
          this.db
            .prepare(
              `INSERT INTO chat_session_claims (session_id, revision) VALUES (?, ?)
               ON CONFLICT(session_id) DO UPDATE SET revision = excluded.revision`,
            )
            .run(sessionId, revision);
        }
        return revision;
      })
      .immediate();
  }

  /**
   * Next transcript epoch (call inside the write transaction). Store-wide and increasing, so no revision is ever
   * handed out twice, whatever was deleted since. Never below a stored revision, even one written without the
   * counter (databases from before it, or edited by hand).
   */
  private nextChatSessionEpoch(): number {
    const row = this.db
      .prepare(
        `SELECT 1 + MAX(
           COALESCE((SELECT CAST(value AS INTEGER) FROM history_meta WHERE key = ?), 0),
           COALESCE((SELECT MAX(revision) FROM chat_sessions), 0),
           COALESCE((SELECT MAX(revision) FROM chat_session_claims), 0)
         ) AS next`,
      )
      .get(CHAT_SESSION_EPOCH_META_KEY) as { next: number };
    const next = Number(row.next);
    this.setMeta(CHAT_SESSION_EPOCH_META_KEY, String(next));
    return next;
  }

  /**
   * Revision for a session row this write creates (call inside the write transaction, only when the row does not
   * exist): the pending claim, which it consumes, so the claiming run keeps its epoch; else a new epoch, so a session
   * deleted and created again never takes back a revision that a writer may still hold as its fence.
   */
  private takeNewRowRevision(sessionId: string): number {
    const claim = this.db
      .prepare("SELECT revision FROM chat_session_claims WHERE session_id = ?")
      .get(sessionId) as { revision: number } | undefined;
    if (!claim) return this.nextChatSessionEpoch();
    this.dropPendingClaim(sessionId);
    return Number(claim.revision);
  }

  /** A stored row carries the epoch from now on (call inside the transaction that wrote it). */
  private dropPendingClaim(sessionId: string): void {
    this.db.prepare("DELETE FROM chat_session_claims WHERE session_id = ?").run(sessionId);
  }

  /** Call inside the write transaction: throws StaleChatSessionWriteError when the fence no longer holds. */
  private assertChatSessionRevision(
    sessionId: string,
    expectedRevision: number | null | undefined,
  ): void {
    if (expectedRevision === undefined) return;
    const actual = this.loadChatSessionRevision(sessionId);
    if (actual !== expectedRevision) {
      throw new StaleChatSessionWriteError(sessionId, expectedRevision, actual);
    }
  }

  mergeChatSessionTranscript(
    session: StoredChatSessionRecord,
    options?: ChatSessionMergeOptions,
  ): void {
    requireHistorySessionId(session?.id);
    const expectedRevision = readExpectedRevision(options);
    requireDistinctMessageIds(session.id, session.messages, true);
    const nativeRecords = prepareNativeRecords(session.id, options?.nativeRecords);
    const selectExistingRows = this.db.prepare(
      `SELECT position, message_id
       FROM chat_session_messages
       WHERE session_id = ?
       ORDER BY position ASC`,
    );
    const incomingIds = session.messages.map((message) => message.id);
    const incomingById = new Map(
      session.messages.map((message) => [message.id, message] as const),
    );

    // an existing row keeps its revision (a merge is not a new epoch)
    const upsertSession = this.db.prepare(
      `INSERT INTO chat_sessions (
         id, title, last_checkpoint_offset, last_profile_max_tokens,
         created_at, updated_at, revision
       ) VALUES (
         @id, @title, @lastCheckpointOffset, @lastProfileMaxTokens,
         @createdAt, @updatedAt, @revision
       )
       ON CONFLICT(id) DO UPDATE SET
         title = excluded.title,
         last_checkpoint_offset = excluded.last_checkpoint_offset,
         last_profile_max_tokens = excluded.last_profile_max_tokens,
         updated_at = excluded.updated_at`,
    );
    const updateIncomingMessage = this.db.prepare(
      `UPDATE chat_session_messages
       SET message_type = ?, message_data_json = ?, is_compaction_marker = ?
       WHERE session_id = ? AND message_id = ?`,
    );
    const selectStoredTurnMetaRow = this.db.prepare(
      `SELECT message_data_json
       FROM chat_session_messages
       WHERE session_id = ? AND message_id = ?
         AND instr(message_data_json, '"${GY_TURN_META_KEY}"') > 0`,
    );
    const insertMessage = this.db.prepare(
      `INSERT INTO chat_session_messages (
         session_id, position, message_id, message_type, message_data_json,
         is_compaction_marker
       ) VALUES (?, ?, ?, ?, ?, ?)`,
    );

    // immediate: the rows this merge positions against are read under the write lock
    this.db.transaction(() => {
      this.assertChatSessionRevision(session.id, expectedRevision);
      const existingRows = selectExistingRows.all(session.id) as Array<{
        position: number;
        message_id: string;
      }>;
      const positionById = new Map(
        existingRows.map((row) => [row.message_id, row.position] as const),
      );
      const existingCreatedAt = this.db
        .prepare("SELECT created_at FROM chat_sessions WHERE id = ?")
        .get(session.id) as { created_at: number } | undefined;
      upsertSession.run({
        id: session.id,
        title: session.title,
        lastCheckpointOffset: session.lastCheckpointOffset,
        lastProfileMaxTokens: session.lastProfileMaxTokens ?? null,
        createdAt: existingCreatedAt?.created_at ?? session.createdAt,
        updatedAt: session.updatedAt,
        // unused for an existing row (the upsert keeps its revision)
        revision: existingCreatedAt ? 0 : this.takeNewRowRevision(session.id),
      });

      let incomingIndex = 0;
      while (incomingIndex < incomingIds.length) {
        const currentId = incomingIds[incomingIndex];
        if (positionById.has(currentId)) {
          incomingIndex += 1;
          continue;
        }

        const missingIds: string[] = [];
        while (
          incomingIndex < incomingIds.length &&
          !positionById.has(incomingIds[incomingIndex])
        ) {
          const id = incomingIds[incomingIndex];
          if (id && !missingIds.includes(id)) missingIds.push(id);
          incomingIndex += 1;
        }
        if (missingIds.length === 0) continue;

        const nextKnownId = incomingIds[incomingIndex];
        const nextKnownPosition = nextKnownId
          ? positionById.get(nextKnownId)
          : undefined;
        let insertionPosition: number;
        if (nextKnownPosition !== undefined) {
          insertionPosition = nextKnownPosition;
        } else {
          let previousKnownPosition: number | undefined;
          for (
            let previous = incomingIndex - missingIds.length - 1;
            previous >= 0;
            previous -= 1
          ) {
            const candidatePosition = positionById.get(incomingIds[previous]);
            if (candidatePosition !== undefined) {
              previousKnownPosition = candidatePosition;
              break;
            }
          }
          insertionPosition =
            previousKnownPosition !== undefined
              ? previousKnownPosition + 1
              : positionById.size;
        }

        this.shiftChatMessagePositions(
          session.id,
          insertionPosition,
          missingIds.length,
        );
        for (const [messageId, position] of positionById) {
          if (position >= insertionPosition) {
            positionById.set(messageId, position + missingIds.length);
          }
        }
        missingIds.forEach((messageId, offset) => {
          const message = incomingById.get(messageId);
          if (!message) return;
          const position = insertionPosition + offset;
          insertMessage.run(
            session.id,
            position,
            message.id,
            message.type,
            JSON.stringify(message.data),
            isStoredCompactionMarker(message) ? 1 : 0,
          );
          positionById.set(message.id, position);
        });
      }

      for (const message of session.messages) {
        const storedRow =
          readStoredTurnMeta(message.data) == null
            ? (selectStoredTurnMetaRow.get(session.id, message.id) as
                | { message_data_json: string }
                | undefined)
            : undefined;
        updateIncomingMessage.run(
          message.type,
          serializeMergedMessageData(message, storedRow?.message_data_json),
          isStoredCompactionMarker(message) ? 1 : 0,
          session.id,
          message.id,
        );
      }
      if (nativeRecords) writeNativeRecords(this.db, session.id, nativeRecords);
    }).immediate();
  }

  private shiftChatMessagePositions(
    sessionId: string,
    startPosition: number,
    amount: number,
  ): void {
    if (amount <= 0) return;
    this.db
      .prepare(
        `UPDATE chat_session_messages
         SET position = -position - 1
         WHERE session_id = ? AND position >= ?`,
      )
      .run(sessionId, startPosition);
    this.db
      .prepare(
        `UPDATE chat_session_messages
         SET position = -position + ?
         WHERE session_id = ? AND position < 0`,
      )
      .run(amount - 1, sessionId);
  }

  /**
   * Authoritative rewrite of the transcript from startPosition on. It starts a new transcript epoch (a new
   * store-wide revision), so saves fenced with an earlier claim or snapshot are refused afterwards. Writers that can
   * race a run fence it: rollback with the revision of the snapshot it rewrites
   * (loadChatSessionSnapshot), branch with null (the new session must not exist yet).
   */
  saveChatSessionWindow(
    session: StoredChatSessionRecord,
    options?: ChatSessionWindowOptions,
  ): void {
    requireHistorySessionId(session?.id);
    const expectedRevision = readExpectedRevision(options);
    requireDistinctMessageIds(session.id, session.messages, false);
    const requestedStartPosition = options?.startPosition;
    const startPosition =
      typeof requestedStartPosition === "number" &&
      Number.isFinite(requestedStartPosition)
        ? Math.max(0, Math.floor(requestedStartPosition))
        : 0;

    const upsertSession = this.db.prepare(
      `INSERT INTO chat_sessions (
         id, title, last_checkpoint_offset, last_profile_max_tokens, created_at, updated_at,
         revision
       ) VALUES (
         @id, @title, @lastCheckpointOffset, @lastProfileMaxTokens, @createdAt, @updatedAt,
         @revision
       )
       ON CONFLICT(id) DO UPDATE SET
         title = excluded.title,
         last_checkpoint_offset = excluded.last_checkpoint_offset,
         last_profile_max_tokens = excluded.last_profile_max_tokens,
         updated_at = excluded.updated_at,
         revision = excluded.revision`,
    );
    const deleteMessages = this.db.prepare(
      `DELETE FROM chat_session_messages
       WHERE session_id = ? AND position >= ?`,
    );
    const insertMessage = this.db.prepare(
      `INSERT INTO chat_session_messages (
         session_id, position, message_id, message_type, message_data_json,
         is_compaction_marker
       ) VALUES (?, ?, ?, ?, ?, ?)`,
    );
    const updateLeadingMessage = this.db.prepare(
      `UPDATE chat_session_messages
       SET message_type = ?, message_data_json = ?, is_compaction_marker = ?
       WHERE session_id = ? AND message_id = ?`,
    );

    this.db.transaction(() => {
      this.assertChatSessionRevision(session.id, expectedRevision);
      const existingCreatedAt = this.db
        .prepare("SELECT created_at FROM chat_sessions WHERE id = ?")
        .get(session.id) as { created_at: number } | undefined;
      upsertSession.run({
        id: session.id,
        title: session.title,
        lastCheckpointOffset: session.lastCheckpointOffset,
        lastProfileMaxTokens: session.lastProfileMaxTokens ?? null,
        createdAt: existingCreatedAt?.created_at ?? session.createdAt,
        updatedAt: session.updatedAt,
        revision: this.nextChatSessionEpoch(),
      });
      // the rewrite supersedes a pending claim: its writer's fenced saves are refused
      this.dropPendingClaim(session.id);
      for (const message of options?.leadingMessages || []) {
        updateLeadingMessage.run(
          message.type,
          JSON.stringify(message.data),
          isStoredCompactionMarker(message) ? 1 : 0,
          session.id,
          message.id,
        );
      }
      deleteMessages.run(session.id, startPosition);
      session.messages.forEach((message, index) => {
        insertMessage.run(
          session.id,
          startPosition + index,
          message.id,
          message.type,
          JSON.stringify(message.data),
          isStoredCompactionMarker(message) ? 1 : 0,
        );
      });
      // prune first: only records of messages the session still holds can conflict with copied ones
      this.pruneNativeRecords(session.id);
      const copyFrom = options?.copyNativeRecordsFrom;
      if (typeof copyFrom === "string" && copyFrom.length > 0 && copyFrom !== session.id) {
        copyNativeRecords(this.db, copyFrom, session.id);
      }
    }).immediate();
  }

  loadChatMessagesByIds(
    sessionId: string,
    messageIds: string[],
  ): StoredChatMessageRecord[] {
    const exactSessionId = readHistorySessionId(sessionId);
    if (exactSessionId === undefined) return [];
    sessionId = exactSessionId;
    const ids = Array.from(new Set(messageIds.filter(Boolean)));
    if (ids.length === 0) return [];
    const placeholders = ids.map(() => "?").join(", ");
    const rows = this.db
      .prepare(
        `SELECT position, message_id, message_type, message_data_json,
                is_compaction_marker
         FROM chat_session_messages
         WHERE session_id = ? AND message_id IN (${placeholders})
         ORDER BY position ASC`,
      )
      .all(sessionId, ...ids) as ChatSessionMessageRow[];
    return mapReadableChatMessageRows(sessionId, rows);
  }

  updateChatMessage(
    sessionId: string,
    message: StoredChatMessageRecord,
    updatedAt: number,
  ): boolean {
    sessionId = requireHistorySessionId(sessionId);
    const result = this.db
      .prepare(
        `UPDATE chat_session_messages
         SET message_type = ?, message_data_json = ?, is_compaction_marker = ?
         WHERE session_id = ? AND message_id = ?`,
      )
      .run(
        message.type,
        JSON.stringify(message.data),
        isStoredCompactionMarker(message) ? 1 : 0,
        sessionId,
        message.id,
      );
    if (result.changes === 0) return false;
    this.db
      .prepare("UPDATE chat_sessions SET updated_at = ? WHERE id = ?")
      .run(updatedAt, sessionId);
    return true;
  }

  /** Deletes sessions and their pending claims: a run that claimed one before the delete cannot recreate it. */
  deleteChatSessions(sessionIds: string[]): void {
    const ids = requireHistorySessionIds(sessionIds);
    if (ids.length === 0) return;
    const deleteSession = this.db.prepare(
      "DELETE FROM chat_sessions WHERE id = ?",
    );
    this.db
      .transaction(() => {
        ids.forEach((id) => {
          deleteSession.run(id);
          this.dropPendingClaim(id);
        });
      })
      .immediate();
  }

  clearChatSessions(): void {
    this.db
      .transaction(() => {
        this.db.prepare("DELETE FROM chat_sessions").run();
        this.db.prepare("DELETE FROM chat_session_claims").run();
      })
      .immediate();
  }

  /**
   * A rename keeps the revision and the session's `updatedAt` (a rename is not chat activity). A rename of a session
   * without a row creates it, at `createdAt`, at its pending claim's revision (its first run keeps writing) or at a
   * new epoch.
   */
  renameChatSession(
    sessionId: string,
    newTitle: string,
    createdAt: number,
  ): void {
    sessionId = requireHistorySessionId(sessionId);
    this.db
      .transaction(() => {
        const renamed = this.db
          .prepare("UPDATE chat_sessions SET title = ? WHERE id = ?")
          .run(newTitle, sessionId);
        if (renamed.changes > 0) return;
        this.db
          .prepare(
            `INSERT INTO chat_sessions (
               id, title, last_checkpoint_offset, last_profile_max_tokens, created_at, updated_at, revision
             ) VALUES (?, ?, 0, NULL, ?, ?, ?)`,
          )
          .run(sessionId, newTitle, createdAt, createdAt, this.takeNewRowRevision(sessionId));
      })
      .immediate();
  }

  loadUiSession(sessionId: string): UIChatSession | null {
    const exactSessionId = readHistorySessionId(sessionId);
    if (exactSessionId === undefined) return null;
    sessionId = exactSessionId;
    const row = this.db
      .prepare(
        `SELECT id, title, updated_at, messages_count, last_message_preview,
                ui_revision
         FROM ui_sessions
         WHERE id = ?`,
      )
      .get(sessionId) as UiSessionRow | undefined;
    if (!row || row.id !== sessionId) {
      return null;
    }

    const messageRows = this.db
      .prepare(
        `SELECT ui_message_id, backend_message_id, role, message_type, content, metadata_json, timestamp, streaming
         FROM ui_session_messages
         WHERE session_id = ?
         ORDER BY position ASC`,
      )
      .all(sessionId) as UiSessionMessageRow[];

    return {
      id: row.id,
      title: row.title,
      updatedAt: row.updated_at,
      uiRevision: row.ui_revision,
      messages: messageRows.map<ChatMessage>((message) => ({
        id: message.ui_message_id,
        backendMessageId: message.backend_message_id ?? undefined,
        role: message.role,
        type: message.message_type,
        content: message.content,
        metadata: parseUiMessageMetadata(message.metadata_json),
        timestamp: message.timestamp,
        streaming: Boolean(message.streaming),
      })),
    };
  }

  /** The newest messages of a UI session (one read transaction). */
  loadUiSessionTail(
    sessionId: string,
    limit = UI_MESSAGE_PAGE_DEFAULT_LIMIT,
  ): {
    session: UIChatSession;
    startPosition: number;
    totalCount: number;
  } | null {
    const exactSessionId = readHistorySessionId(sessionId);
    if (exactSessionId === undefined) return null;
    sessionId = exactSessionId;
    const safeLimit = normalizePageLimit(limit);
    return this.db.transaction(() => {
      const row = this.db
        .prepare(
          `SELECT id, title, updated_at, messages_count, last_message_preview,
                  ui_revision
           FROM ui_sessions
           WHERE id = ?`,
        )
        .get(sessionId) as UiSessionRow | undefined;
      if (!row || row.id !== sessionId) return null;
      const rows = (
        this.db
          .prepare(
            `SELECT ${UI_MESSAGE_LIST_COLUMNS}
             FROM ui_session_messages
             WHERE session_id = ?
             ORDER BY position DESC
             LIMIT ?`,
          )
          .all(sessionId, safeLimit) as UiSessionMessageProjectionRow[]
      ).reverse();
      return {
        session: {
          id: row.id,
          title: row.title,
          updatedAt: row.updated_at,
          uiRevision: row.ui_revision,
          messages: rows.map(parseUiMessageProjectionRow),
        },
        startPosition:
          rows.length > 0
            ? Number(rows[0].position)
            : Math.max(0, row.messages_count),
        totalCount: row.messages_count,
      };
    })();
  }

  getUiSessionSummary(sessionId: string): UISessionSummaryRecord | null {
    const exactSessionId = readHistorySessionId(sessionId);
    if (exactSessionId === undefined) return null;
    sessionId = exactSessionId;
    const row = this.db
      .prepare(
        `SELECT id, title, updated_at, messages_count, last_message_preview,
                ui_revision
         FROM ui_sessions
         WHERE id = ?`,
      )
      .get(sessionId) as UiSessionRow | undefined;
    if (!row || row.id !== sessionId) return null;
    return {
      id: row.id,
      title: row.title,
      updatedAt: row.updated_at,
      messagesCount: row.messages_count,
      lastMessagePreview: row.last_message_preview,
      uiRevision: row.ui_revision,
    };
  }

  loadUiMessagePage(
    sessionId: string,
    request?: UiMessagePageRequest,
  ): UiMessagePage | null {
    const exactSessionId = readHistorySessionId(sessionId);
    if (exactSessionId === undefined) return null;
    sessionId = exactSessionId;
    const summary = this.db
      .prepare(
        `SELECT id, messages_count, ui_revision
         FROM ui_sessions
         WHERE id = ?`,
      )
      .get(sessionId) as
      | Pick<UiSessionRow, "id" | "messages_count" | "ui_revision">
      | undefined;
    if (!summary || summary.id !== sessionId) return null;

    const limit = normalizePageLimit(request?.limit);
    let rows: UiSessionMessageProjectionRow[];
    if (
      typeof request?.aroundPosition === "number" &&
      Number.isFinite(request.aroundPosition)
    ) {
      const center = Math.max(0, Math.floor(request.aroundPosition));
      const start = Math.max(0, center - Math.floor(limit / 2));
      rows = this.db
        .prepare(
          `SELECT ${UI_MESSAGE_LIST_COLUMNS}
           FROM ui_session_messages
           WHERE session_id = ? AND position >= ?
           ORDER BY position ASC
           LIMIT ?`,
        )
        .all(sessionId, start, limit) as UiSessionMessageProjectionRow[];
    } else if (
      typeof request?.beforePosition === "number" &&
      Number.isFinite(request.beforePosition)
    ) {
      const before = Math.max(0, Math.floor(request.beforePosition));
      rows = (
        this.db
          .prepare(
            `SELECT ${UI_MESSAGE_LIST_COLUMNS}
             FROM ui_session_messages
             WHERE session_id = ? AND position < ?
             ORDER BY position DESC
             LIMIT ?`,
          )
          .all(sessionId, before, limit) as UiSessionMessageProjectionRow[]
      ).reverse();
    } else if (
      typeof request?.afterPosition === "number" &&
      Number.isFinite(request.afterPosition)
    ) {
      const after = Math.floor(request.afterPosition);
      rows = this.db
        .prepare(
          `SELECT ${UI_MESSAGE_LIST_COLUMNS}
           FROM ui_session_messages
           WHERE session_id = ? AND position > ?
           ORDER BY position ASC
           LIMIT ?`,
        )
        .all(sessionId, after, limit) as UiSessionMessageProjectionRow[];
    } else {
      rows = (
        this.db
          .prepare(
            `SELECT ${UI_MESSAGE_LIST_COLUMNS}
             FROM ui_session_messages
             WHERE session_id = ?
             ORDER BY position DESC
             LIMIT ?`,
          )
          .all(sessionId, limit) as UiSessionMessageProjectionRow[]
      ).reverse();
    }

    const entries: PositionedUiMessage[] = rows.map((row) => ({
      position: Number(row.position),
      message: parseUiMessageProjectionRow(row),
    }));
    const startPosition = entries[0]?.position ?? null;
    const endPosition = entries[entries.length - 1]?.position ?? null;
    return {
      sessionId,
      entries,
      totalCount: summary.messages_count,
      startPosition,
      endPosition,
      hasOlder: startPosition !== null && startPosition > 0,
      hasNewer:
        endPosition !== null && endPosition < summary.messages_count - 1,
      uiRevision: summary.ui_revision,
    };
  }

  loadUiMessageGeometryIndex(sessionId: string): UiMessageGeometryIndex | null {
    const exactSessionId = readHistorySessionId(sessionId);
    if (exactSessionId === undefined) return null;
    sessionId = exactSessionId;
    const summary = this.db
      .prepare(
        `SELECT messages_count, ui_revision
         FROM ui_sessions
         WHERE id = ?`,
      )
      .get(sessionId) as
      | { messages_count: number; ui_revision: number }
      | undefined;
    if (!summary) return null;

    const entries: UiMessageGeometryEntry[] = [];
    const statement = this.db.prepare(
      `SELECT ${UI_MESSAGE_GEOMETRY_COLUMNS}
       FROM ui_session_messages
       WHERE session_id = ?
       ORDER BY position ASC`,
    );
    for (const row of statement.iterate(
      sessionId,
    ) as Iterable<UiSessionMessageGeometryRow>) {
      entries.push(createUiMessageGeometryEntry(row));
    }
    const index: UiMessageGeometryIndex = {
      sessionId,
      entries,
      totalCount: Math.max(summary.messages_count, entries.length),
      uiRevision: Math.max(0, Math.floor(Number(summary.ui_revision || 0))),
    };
    return index;
  }

  loadUiMessagesByIds(sessionId: string, messageIds: string[]): ChatMessage[] {
    const exactSessionId = readHistorySessionId(sessionId);
    if (exactSessionId === undefined) return [];
    sessionId = exactSessionId;
    const ids = Array.from(new Set(messageIds.filter(Boolean)));
    if (ids.length === 0) return [];
    const placeholders = ids.map(() => "?").join(", ");
    const rows = this.db
      .prepare(
        `SELECT position, ui_message_id, backend_message_id, role,
                message_type, content, metadata_json, timestamp, streaming
         FROM ui_session_messages
         WHERE session_id = ? AND ui_message_id IN (${placeholders})
         ORDER BY position ASC`,
      )
      .all(sessionId, ...ids) as UiSessionMessageRow[];
    return rows.map(parseUiMessageRow);
  }

  loadUiMessageByBackendId(
    sessionId: string,
    backendMessageId: string,
  ): PositionedUiMessage | null {
    const row = this.db
      .prepare(
        `SELECT position, ui_message_id, backend_message_id, role,
                message_type, content, metadata_json, timestamp, streaming
         FROM ui_session_messages
         WHERE session_id = ? AND backend_message_id = ?
         ORDER BY position DESC
         LIMIT 1`,
      )
      .get(sessionId, backendMessageId) as UiSessionMessageRow | undefined;
    if (!row) return null;
    return {
      position: Number(row.position),
      message: parseUiMessageRow(row),
    };
  }

  loadUiMessageByCommandId(
    sessionId: string,
    commandId: string,
  ): PositionedUiMessage | null {
    const row = this.db
      .prepare(
        `SELECT position, ui_message_id, backend_message_id, role,
                message_type, content, metadata_json, timestamp, streaming
         FROM ui_session_messages
         WHERE session_id = ?
           AND json_extract(metadata_json, '$.commandId') = ?
         ORDER BY position DESC
         LIMIT 1`,
      )
      .get(sessionId, commandId) as UiSessionMessageRow | undefined;
    if (!row) return null;
    return {
      position: Number(row.position),
      message: parseUiMessageRow(row),
    };
  }

  hasUiUserMessage(sessionId: string): boolean {
    return Boolean(
      this.db
        .prepare(
          `SELECT 1
           FROM ui_session_messages
           WHERE session_id = ? AND role = 'user'
           LIMIT 1`,
        )
        .get(sessionId),
    );
  }

  loadUiMessage(
    sessionId: string,
    messageId: string,
  ): PositionedUiMessage | null {
    const row = this.db
      .prepare(
        `SELECT position, ui_message_id, backend_message_id, role,
                message_type, content, metadata_json, timestamp, streaming
         FROM ui_session_messages
         WHERE session_id = ? AND ui_message_id = ?`,
      )
      .get(sessionId, messageId) as UiSessionMessageRow | undefined;
    if (!row) return null;
    return {
      position: Number(row.position),
      message: parseUiMessageRow(row),
    };
  }

  /**
   * False when the session has no such message (nothing was written). Editing
   * a stored message keeps the session's `updatedAt` (its activity time).
   */
  updateUiMessage(sessionId: string, message: ChatMessage): boolean {
    const result = this.db
      .prepare(
        `UPDATE ui_session_messages
         SET backend_message_id = ?, role = ?, message_type = ?, content = ?,
             metadata_json = ?, timestamp = ?, streaming = ?
         WHERE session_id = ? AND ui_message_id = ?`,
      )
      .run(
        message.backendMessageId ?? null,
        message.role,
        message.type,
        message.content,
        serializeUiMessageMetadata(message),
        message.timestamp,
        message.streaming ? 1 : 0,
        sessionId,
        message.id,
      );
    return result.changes > 0;
  }

  findUiMessageByFeedbackId(
    feedbackId: string,
  ): { sessionId: string; position: number; message: ChatMessage } | null {
    const row = this.db
      .prepare(
        `SELECT session_id, position, ui_message_id, backend_message_id, role,
                message_type, content, metadata_json, timestamp, streaming
         FROM ui_session_messages
         WHERE message_type = 'ask'
           AND (
             backend_message_id = ? OR
             json_extract(metadata_json, '$.approvalId') = ?
           )
         ORDER BY timestamp DESC
         LIMIT 1`,
      )
      .get(feedbackId, feedbackId) as
      | (UiSessionMessageRow & { session_id: string; position: number })
      | undefined;
    if (!row) return null;
    return {
      sessionId: row.session_id,
      position: row.position,
      message: parseUiMessageRow(row),
    };
  }

  /** Null when the session has no message with that backend id (nothing was written). */
  truncateUiSessionBeforeBackendMessage(
    sessionId: string,
    backendMessageId: string,
    updatedAt: number,
  ): { removedCount: number; remainingCount: number } | null {
    return this.db.transaction(() => {
      const row = this.db
        .prepare(
          `SELECT position
           FROM ui_session_messages
           WHERE session_id = ? AND backend_message_id = ?
           ORDER BY position ASC
           LIMIT 1`,
        )
        .get(sessionId, backendMessageId) as { position: number } | undefined;
      if (!row) return null;
      const currentSummary = this.getUiSessionSummary(sessionId);
      if (!currentSummary) return null;
      const remainingCount = Math.max(0, row.position);
      const removedCount = Math.max(
        0,
        currentSummary.messagesCount - remainingCount,
      );
      const lastMessage =
        remainingCount > 0
          ? (this.db
              .prepare(
                `SELECT position, ui_message_id, backend_message_id, role,
                      message_type, content, metadata_json, timestamp, streaming
               FROM ui_session_messages
               WHERE session_id = ? AND position < ?
               ORDER BY position DESC
               LIMIT 1`,
              )
              .get(sessionId, row.position) as UiSessionMessageRow | undefined)
          : undefined;
      // a cite token holds its whole text: the preview keeps a short quotation (as getLastVisiblePreview does)
      const lastPreview = lastMessage
        ? compactChatCiteMentionTokens(
            String(
              parseUiMessageRow(lastMessage).content ||
                parseUiMessageRow(lastMessage).metadata?.output ||
                "",
            ),
          )
        : "";
      this.db
        .prepare(
          `DELETE FROM ui_session_messages
           WHERE session_id = ? AND position >= ?`,
        )
        .run(sessionId, row.position);
      this.db
        .prepare(
          `UPDATE ui_sessions
           SET updated_at = ?, messages_count = ?, last_message_preview = ?
           WHERE id = ?`,
        )
        .run(updatedAt, remainingCount, lastPreview, sessionId);
      return { removedCount, remainingCount };
    }).immediate();
  }

  async searchUiMessages(
    sessionId: string,
    query: string,
    limit?: number,
  ): Promise<UiMessageSearchResult | null> {
    const revision = () => this.getUiSessionSummary(sessionId)?.uiRevision ?? 0;
    if (typeof query !== 'string' || !query.trim()) return createChatSearch(sessionId, '', revision(), limit).result;
    if (this.searchWorker) {
      const result = await this.searchWorker.search(sessionId, query, limit);
      return result.uiRevision === revision() ? result : null;
    }
    // Direct/in-memory embedders have no shipped worker entry. Production
    // runtimes inject their own packaged worker; both paths use the same reader.
    this.localSearch ??= (await import('./chatSearchSqlite')).createSqliteChatSearch(this.db);
    return this.localSearch(sessionId, query, limit);
  }

  listUiSessions(): UIChatSession[] {
    return this.listUiSessionSummaries()
      .map((summary) => this.loadUiSession(summary.id))
      .filter((session): session is UIChatSession => session !== null);
  }

  listUiSessionSummaries(): UISessionSummaryRecord[] {
    const rows = this.db
      .prepare(
        `SELECT id, title, updated_at, messages_count, last_message_preview,
                ui_revision
         FROM ui_sessions
         ORDER BY updated_at DESC`,
      )
      .all() as UiSessionRow[];

    return rows.map((row) => ({
      id: row.id,
      title: row.title,
      updatedAt: row.updated_at,
      messagesCount: row.messages_count,
      lastMessagePreview: row.last_message_preview,
      uiRevision: row.ui_revision,
    }));
  }

  /** Rewrites whole UI sessions, all or none (one transaction). */
  saveUiSessions(
    entries: Array<{ session: UIChatSession; summary: UISessionSummaryRecord }>,
  ): void {
    entries.forEach(({ session, summary }) => {
      const sessionId = requireHistorySessionId(session?.id);
      if (summary?.id !== sessionId) {
        throw new Error("UI session summary id must match the session id.");
      }
    });
    this.db
      .transaction(() =>
        entries.forEach(({ session, summary }) =>
          this.saveUiSessionWindow(session, summary, 0),
        ),
      )
      .immediate();
  }

  /**
   * Writes the listed (else every) message of a UI session window starting at startPosition, keeping the other rows;
   * false when the positions collide with the stored ordering (nothing was written; the caller rewrites the window
   * instead).
   */
  upsertUiMessagesIncremental(
    session: UIChatSession,
    summary: UISessionSummaryRecord,
    startPosition: number,
    dirtyMessageIds?: ReadonlySet<string>,
  ): boolean {
    const sessionId = requireHistorySessionId(session?.id);
    if (summary?.id !== sessionId) {
      throw new Error("UI session summary id must match the session id.");
    }
    requireDistinctUiMessageIds(sessionId, session.messages);
    const normalizedStart = Math.max(0, Math.floor(startPosition));
    const upsertSession = this.db.prepare(
      `INSERT INTO ui_sessions (
         id, title, updated_at, messages_count, last_message_preview, ui_revision
       ) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         title = excluded.title,
         updated_at = excluded.updated_at,
         messages_count = excluded.messages_count,
         last_message_preview = excluded.last_message_preview,
         ui_revision = MAX(ui_sessions.ui_revision, excluded.ui_revision)`,
    );
    const findPosition = this.db.prepare(
      `SELECT position
       FROM ui_session_messages
       WHERE session_id = ? AND ui_message_id = ?`,
    );
    const updateMessage = this.db.prepare(
      `UPDATE ui_session_messages
       SET position = ?, backend_message_id = ?, role = ?, message_type = ?,
           content = ?, metadata_json = ?, timestamp = ?, streaming = ?
       WHERE session_id = ? AND ui_message_id = ?`,
    );
    const insertMessage = this.db.prepare(
      `INSERT INTO ui_session_messages (
         session_id, position, ui_message_id, backend_message_id, role,
         message_type, content, metadata_json, timestamp, streaming
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    try {
      return this.db.transaction(() => {
        const messagesToPersist =
          dirtyMessageIds !== undefined
            ? session.messages.filter((message) =>
                dirtyMessageIds.has(message.id),
              )
            : session.messages;
        this.requireWritableUiMessageIds(
          sessionId,
          messagesToPersist,
          normalizedStart,
        );
        upsertSession.run(
          session.id,
          summary.title,
          summary.updatedAt,
          summary.messagesCount,
          summary.lastMessagePreview,
          summary.uiRevision,
        );
        const messageIndexById = new Map(
          session.messages.map(
            (message, index) => [message.id, index] as const,
          ),
        );
        messagesToPersist.forEach((message) => {
          const index = messageIndexById.get(message.id);
          if (index === undefined) return;
          const position = normalizedStart + index;
          const existing = findPosition.get(session.id, message.id) as
            | { position: number }
            | undefined;
          if (existing) {
            updateMessage.run(
              position,
              message.backendMessageId ?? null,
              message.role,
              message.type,
              message.content,
              serializeUiMessageMetadata(message),
              message.timestamp,
              message.streaming ? 1 : 0,
              session.id,
              message.id,
            );
            return;
          }
          insertMessage.run(
            session.id,
            position,
            message.id,
            message.backendMessageId ?? null,
            message.role,
            message.type,
            message.content,
            serializeUiMessageMetadata(message),
            message.timestamp,
            message.streaming ? 1 : 0,
          );
        });
        return true;
      }).immediate();
    } catch (error) {
      // A position collision means the cached tail no longer describes the
      // durable ordering (for example after rollback). The caller can safely
      // fall back to the authoritative tail rewrite transaction.
      if (String((error as any)?.code || "").startsWith("SQLITE_CONSTRAINT")) {
        return false;
      }
      throw error;
    }
  }

  /**
   * Writes a UI session window starting at startPosition, updating rows already stored under its message ids and
   * keeping every other row.
   */
  appendUiSessionTail(
    session: UIChatSession,
    summary: UISessionSummaryRecord,
    startPosition: number,
  ): void {
    const sessionId = requireHistorySessionId(session?.id);
    if (summary?.id !== sessionId) {
      throw new Error("UI session summary id must match the session id.");
    }
    requireDistinctUiMessageIds(sessionId, session.messages);
    const normalizedStart = Math.max(0, Math.floor(startPosition));
    const upsertSession = this.db.prepare(
      `INSERT INTO ui_sessions (
         id, title, updated_at, messages_count, last_message_preview, ui_revision
       ) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         title = excluded.title,
         updated_at = excluded.updated_at,
         messages_count = excluded.messages_count,
         last_message_preview = excluded.last_message_preview,
         ui_revision = MAX(ui_sessions.ui_revision, excluded.ui_revision)`,
    );
    // requireWritableUiMessageIds below leaves only conflicts with this session's own rows
    const upsertMessage = this.db.prepare(
      `INSERT INTO ui_session_messages (
         session_id, position, ui_message_id, backend_message_id, role,
         message_type, content, metadata_json, timestamp, streaming
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(ui_message_id) DO UPDATE SET
         position = excluded.position,
         backend_message_id = excluded.backend_message_id,
         role = excluded.role,
         message_type = excluded.message_type,
         content = excluded.content,
         metadata_json = excluded.metadata_json,
         timestamp = excluded.timestamp,
         streaming = excluded.streaming`,
    );

    this.db.transaction(() => {
      this.requireWritableUiMessageIds(
        sessionId,
        session.messages,
        normalizedStart,
      );
      upsertSession.run(
        session.id,
        summary.title,
        summary.updatedAt,
        summary.messagesCount,
        summary.lastMessagePreview,
        summary.uiRevision,
      );
      session.messages.forEach((message, index) => {
        upsertMessage.run(
          session.id,
          normalizedStart + index,
          message.id,
          message.backendMessageId ?? null,
          message.role,
          message.type,
          message.content,
          serializeUiMessageMetadata(message),
          message.timestamp,
          message.streaming ? 1 : 0,
        );
      });
    }).immediate();
  }

  /** Replaces the UI session's rows from startPosition on with the given window, keeping the rows before it. */
  saveUiSessionWindow(
    session: UIChatSession,
    summary: UISessionSummaryRecord,
    startPosition: number,
  ): void {
    const sessionId = requireHistorySessionId(session?.id);
    if (summary?.id !== sessionId) {
      throw new Error("UI session summary id must match the session id.");
    }
    requireDistinctUiMessageIds(sessionId, session.messages);
    const normalizedStart = Math.max(0, Math.floor(startPosition));
    const upsertSession = this.db.prepare(
      `INSERT INTO ui_sessions (
         id, title, updated_at, messages_count, last_message_preview, ui_revision
       ) VALUES (
         @id, @title, @updatedAt, @messagesCount, @lastMessagePreview, @uiRevision
       )
       ON CONFLICT(id) DO UPDATE SET
         title = excluded.title,
         updated_at = excluded.updated_at,
         messages_count = excluded.messages_count,
         last_message_preview = excluded.last_message_preview,
         ui_revision = MAX(ui_sessions.ui_revision, excluded.ui_revision)`,
    );
    const deleteMessages = this.db.prepare(
      `DELETE FROM ui_session_messages
       WHERE session_id = ? AND position >= ?`,
    );
    const insertMessage = this.db.prepare(
      `INSERT INTO ui_session_messages (
         session_id, position, ui_message_id, backend_message_id, role,
         message_type, content, metadata_json, timestamp, streaming
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    this.db.transaction(() => {
      this.requireWritableUiMessageIds(
        sessionId,
        session.messages,
        normalizedStart,
      );
      upsertSession.run({
        id: session.id,
        title: summary.title,
        updatedAt: summary.updatedAt,
        messagesCount: summary.messagesCount,
        lastMessagePreview: summary.lastMessagePreview,
        uiRevision: summary.uiRevision,
      });
      deleteMessages.run(session.id, normalizedStart);
      session.messages.forEach((message, index) => {
        insertMessage.run(
          session.id,
          normalizedStart + index,
          message.id,
          message.backendMessageId ?? null,
          message.role,
          message.type,
          message.content,
          serializeUiMessageMetadata(message),
          message.timestamp,
          message.streaming ? 1 : 0,
        );
      });
    }).immediate();
  }

  /** False when the session has no message with the anchor backend id (nothing was written). */
  insertUiMessageRelativeToBackendId(
    sessionId: string,
    message: ChatMessage,
    anchorBackendMessageId: string,
    placement: "before" | "after",
    summary: UISessionSummaryRecord,
  ): boolean {
    sessionId = requireHistorySessionId(sessionId);
    if (summary?.id !== sessionId) {
      throw new Error("UI session summary id must match the session id.");
    }
    const shiftNegative = this.db.prepare(
      `UPDATE ui_session_messages
       SET position = -position - 1
       WHERE session_id = ? AND position >= ?`,
    );
    const restoreShifted = this.db.prepare(
      `UPDATE ui_session_messages
       SET position = -position
       WHERE session_id = ? AND position < 0`,
    );
    const insertMessage = this.db.prepare(
      `INSERT INTO ui_session_messages (
         session_id, position, ui_message_id, backend_message_id, role,
         message_type, content, metadata_json, timestamp, streaming
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const updateSummary = this.db.prepare(
      `UPDATE ui_sessions
       SET title = ?, updated_at = ?, messages_count = ?, last_message_preview = ?,
           ui_revision = MAX(ui_revision, ?)
       WHERE id = ?`,
    );

    return this.db.transaction((): boolean => {
      const anchor = this.db
        .prepare(
          `SELECT position
           FROM ui_session_messages
           WHERE session_id = ? AND backend_message_id = ?
           ORDER BY position ASC
           LIMIT 1`,
        )
        .get(sessionId, anchorBackendMessageId) as
        | { position: number }
        | undefined;
      if (!anchor) return false;
      // an inserted message is new: refuse its id when this or another session already stores it
      this.requireWritableUiMessageIds(sessionId, [message]);
      if (this.loadUiMessage(sessionId, message.id)) {
        throw new Error(
          `Invalid UI history for session ${JSON.stringify(sessionId)}: message ${JSON.stringify(message.id)} is already stored in this session; nothing was written.`,
        );
      }
      const insertPosition = anchor.position + (placement === "after" ? 1 : 0);
      shiftNegative.run(sessionId, insertPosition);
      restoreShifted.run(sessionId);
      insertMessage.run(
        sessionId,
        insertPosition,
        message.id,
        message.backendMessageId ?? null,
        message.role,
        message.type,
        message.content,
        serializeUiMessageMetadata(message),
        message.timestamp,
        message.streaming ? 1 : 0,
      );
      updateSummary.run(
        summary.title,
        summary.updatedAt,
        summary.messagesCount,
        summary.lastMessagePreview,
        summary.uiRevision,
        sessionId,
      );
      return true;
    }).immediate();
  }

  deleteUiSessions(sessionIds: string[]): void {
    const ids = requireHistorySessionIds(sessionIds);
    if (ids.length === 0) return;
    const deleteSession = this.db.prepare(
      "DELETE FROM ui_sessions WHERE id = ?",
    );
    this.db.transaction(() => {
      ids.forEach((id) => deleteSession.run(id));
    })();
  }

  /** A rename keeps the session's `updatedAt` (its activity time). */
  renameUiSession(sessionId: string, newTitle: string): void {
    sessionId = requireHistorySessionId(sessionId);
    this.db
      .prepare(
        `UPDATE ui_sessions
         SET title = ?
         WHERE id = ?`,
      )
      .run(newTitle, sessionId);
  }
}
