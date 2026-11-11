import fs from "node:fs";
import path from "node:path";
import { setImmediate as setImmediateAsync } from "node:timers/promises";
import type { UIChatSession } from "../../types/ui-chat";
import type { StoredChatSessionRecord } from "./historyTypes";
import {
  LEGACY_CHAT_HISTORY_FILE_NAME,
  LEGACY_UI_HISTORY_FILE_NAME,
  resolveHistoryStoragePaths,
} from "./historyStoragePaths";
import { buildUiSessionSummary, sanitizeUiSession } from "./uiHistoryHelpers";
import {
  HistoryUpgradeProgressTracker,
  type HistoryUpgradeOutcome,
  type HistoryUpgradeRunner,
  type HistoryUpgradeStage,
  type HistoryUpgradeView,
} from "./historyUpgradeProgress";
import type { DatabaseHandle } from "./betterSqlite3Runtime";

interface LegacyChatHistoryFile {
  sessions?: StoredChatSessionRecord[];
}

interface LegacyUiHistoryFile {
  sessions?: Record<string, UIChatSession>;
}

export interface HistoryMigrationState {
  status: "idle" | "running" | "done" | "error";
  ready: boolean;
  active: boolean;
  blocking: boolean;
  detectedLegacy: boolean;
  /** this start upgrades (or repairs) the stored history database: the progress overlay shows */
  upgrading: boolean;
  phase:
    | "idle"
    | "detecting"
    | "reading"
    | "migrating-backend"
    | "migrating-ui"
    | "upgrading"
    | "finalizing"
    | "done"
    | "error";
  title: string;
  message: string;
  completedUnits: number;
  totalUnits: number;
  percent: number;
  error?: string;
}

export interface HistoryMigrationResult {
  migrated: boolean;
  detectedLegacy: boolean;
  sqliteDbPath: string;
  migratedChatSessions: number;
  migratedUiSessions: number;
}

interface HistoryStorageMigrationOptions {
  baseDir?: string;
  chunkSize?: number;
  onStateChange?: (state: HistoryMigrationState) => void;
  /**
   * Upgrades and repairs an existing (or just imported) database. Runs in this thread unless given: Electron passes
   * a worker-thread runner so that its windows stay responsive during a long upgrade.
   */
  upgradeDatabase?: HistoryUpgradeRunner;
}

/** Share of the bar the legacy JSON import fills; the upgrade of the imported database fills the rest. */
const LEGACY_IMPORT_PERCENT_SHARE = 50;

/**
 * A failure in the read_file repair, the cleanup that runs once the upgrade itself has finished (the schema is current
 * by then; the repair keeps the conversations it has cleaned up and runs again on the next start).
 */
const REPAIR_FAILED_TITLE = "Conversation history cleanup failed";
const REPAIR_FAILED_MESSAGE =
  "Your conversation history is upgraded, but cleaning up duplicated images in it failed. GyShell tries again the " +
  "next time it starts.";

/** Runs upgradeHistoryDatabase in the calling thread. */
export const runHistoryUpgradeInThisThread: HistoryUpgradeRunner = async (filePath, onProgress) => {
  // loaded only when a database exists, so fresh installs never load SQLite here
  const { upgradeHistoryDatabase } = await import("./historyUpgrade");
  return upgradeHistoryDatabase(filePath, onProgress);
};

const INITIAL_STATE: HistoryMigrationState = {
  status: "idle",
  ready: false,
  active: false,
  blocking: false,
  detectedLegacy: false,
  upgrading: false,
  phase: "idle",
  title: "Preparing history storage",
  message: "Checking stored conversations.",
  completedUnits: 0,
  totalUnits: 0,
  percent: 0,
};

export class HistoryStorageMigration {
  private readonly baseDir?: string;
  private readonly chunkSize: number;
  private readonly onStateChange?: (state: HistoryMigrationState) => void;
  private readonly upgradeDatabase: HistoryUpgradeRunner;
  private state: HistoryMigrationState = INITIAL_STATE;
  /**
   * The stage the database upgrade had reached when it failed; null when it did not fail (a failure after it, such as
   * renaming the legacy files, is not the upgrade's). The failure state says whether the repair is what failed.
   */
  private upgradeFailedIn: HistoryUpgradeStage | null = null;

  constructor(options?: HistoryStorageMigrationOptions) {
    this.baseDir = options?.baseDir;
    this.chunkSize = Math.max(1, options?.chunkSize ?? 24);
    this.onStateChange = options?.onStateChange;
    this.upgradeDatabase = options?.upgradeDatabase ?? runHistoryUpgradeInThisThread;
  }

  getState(): HistoryMigrationState {
    return { ...this.state };
  }

  async run(): Promise<HistoryMigrationResult> {
    const paths = resolveHistoryStoragePaths(this.baseDir);
    this.emitState({
      status: "running",
      ready: false,
      active: false,
      blocking: false,
      detectedLegacy: false,
      upgrading: false,
      phase: "detecting",
      title: "Preparing history storage",
      message: "Checking stored conversations.",
      completedUnits: 0,
      totalUnits: 0,
      percent: 0,
    });

    // Fast path: with no legacy JSON files and no database (a fresh install) there is nothing to migrate or upgrade,
    // so the history database is not opened here.
    const legacyChatExists = fs.existsSync(paths.legacyChatHistoryPath);
    const legacyUiExists = fs.existsSync(paths.legacyUiHistoryPath);

    if (
      !legacyChatExists &&
      !legacyUiExists &&
      !fs.existsSync(paths.sqliteDbPath)
    ) {
      this.emitReady("History storage is ready.");
      return {
        migrated: false,
        detectedLegacy: false,
        sqliteDbPath: paths.sqliteDbPath,
        migratedChatSessions: 0,
        migratedUiSessions: 0,
      };
    }

    // SQLite DB already exists — legacy files are leftover backups or stale copies.
    if (fs.existsSync(paths.sqliteDbPath)) {
      this.emitState({
        status: "running",
        ready: false,
        active: true,
        blocking: true,
        detectedLegacy: false,
        upgrading: false,
        phase: "reading",
        title: "Checking conversation history",
        message: "Checking stored conversations and upgrading their format if needed.",
        completedUnits: 0,
        totalUnits: 1,
        percent: 0,
      });
      try {
        // the overlay appears with the first progress report: a database that is up to date reports none
        const { repair: repairResult } = await this.runUpgrade(paths.sqliteDbPath, "existing");
        const repairMessage =
          repairResult.sessionsRepaired > 0
            ? `History storage is ready. Repaired ${repairResult.removedMessages} duplicated read_file image message(s) across ${repairResult.sessionsRepaired} conversation(s).`
            : "History storage is ready.";
        this.emitReady(repairMessage);
        return {
          migrated: false,
          detectedLegacy: false,
          sqliteDbPath: paths.sqliteDbPath,
          migratedChatSessions: 0,
          migratedUiSessions: 0,
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const upgrading = this.state.upgrading;
        const inRepair = this.upgradeFailedIn === "repair";
        this.emitState({
          status: "error",
          ready: false,
          active: false,
          blocking: true,
          detectedLegacy: false,
          upgrading,
          phase: "error",
          title: inRepair
            ? REPAIR_FAILED_TITLE
            : upgrading
              ? "Conversation history upgrade failed"
              : "Conversation history check failed",
          message: inRepair
            ? REPAIR_FAILED_MESSAGE
            : upgrading
              ? "Stored conversation history could not be upgraded automatically."
              : "Stored conversation history could not be checked automatically.",
          completedUnits: this.state.completedUnits,
          totalUnits: this.state.totalUnits,
          percent: this.state.percent,
          error: message,
        });
        throw error;
      }
    }

    this.emitState({
      status: "running",
      ready: false,
      active: true,
      blocking: true,
      detectedLegacy: true,
      upgrading: false,
      phase: "reading",
      title: "Migrating conversation history",
      message: `Detected legacy chat history files (${LEGACY_CHAT_HISTORY_FILE_NAME}, ${LEGACY_UI_HISTORY_FILE_NAME}). Reading stored data.`,
      completedUnits: 0,
      totalUnits: 1,
      percent: 0,
    });

    try {
      const legacyChat = this.readLegacyJson<LegacyChatHistoryFile>(
        paths.legacyChatHistoryPath,
      );
      const legacyUi = this.readLegacyJson<LegacyUiHistoryFile>(
        paths.legacyUiHistoryPath,
      );
      const chatSessions = Array.isArray(legacyChat?.sessions)
        ? legacyChat.sessions
        : [];
      const uiSessions = Object.values(legacyUi?.sessions || {});
      const tempDbPath = `${paths.sqliteDbPath}.migrating`;

      const totalUnits = this.calculateTotalUnits(chatSessions, uiSessions);
      let completedUnits = 0;
      const advance = (
        delta: number,
        message: string,
        phase: HistoryMigrationState["phase"],
      ) => {
        completedUnits += delta;
        this.emitProgress({
          phase,
          message,
          completedUnits,
          totalUnits,
        });
      };

      this.emitProgress({
        phase: "migrating-backend",
        message: `Migrating ${chatSessions.length} backend conversation sessions.`,
        completedUnits,
        totalUnits,
      });

      if (fs.existsSync(tempDbPath)) {
        fs.unlinkSync(tempDbPath);
      }

      // Lazy-load SQLite only when migration is actually needed.
      const { openBetterSqlite3Database } =
        await import("./betterSqlite3Runtime");
      const { HistorySqliteStore } = await import("./HistorySqliteStore");
      const db: DatabaseHandle = openBetterSqlite3Database(tempDbPath);
      try {
        HistorySqliteStore.initializeDatabase(db);
        await this.importChatSessions(db, chatSessions, advance);
        this.emitProgress({
          phase: "migrating-ui",
          message: `Migrating ${uiSessions.length} UI conversation sessions.`,
          completedUnits,
          totalUnits,
        });
        await this.importUiSessions(db, uiSessions, advance);
        this.emitProgress({
          phase: "finalizing",
          message: "Finalizing migrated history storage.",
          completedUnits,
          totalUnits,
        });
        db.prepare(
          `INSERT INTO history_meta (key, value)
           VALUES (?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        ).run("history_schema_version", "1");
        db.prepare(
          `INSERT INTO history_meta (key, value)
           VALUES (?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        ).run("storage_format", "sqlite");
        db.prepare(
          `INSERT INTO history_meta (key, value)
           VALUES (?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        ).run("legacy_json_migrated_at", String(Date.now()));
      } finally {
        db.close();
      }

      if (fs.existsSync(paths.sqliteDbPath)) {
        fs.unlinkSync(paths.sqliteDbPath);
      }
      fs.renameSync(tempDbPath, paths.sqliteDbPath);
      // the imported database has the v1 schema: its upgrade fills the rest of the bar
      await this.runUpgrade(paths.sqliteDbPath, "imported");
      this.backupAndCleanupLegacy(paths.legacyChatHistoryPath);
      this.backupAndCleanupLegacy(paths.legacyUiHistoryPath);
      this.emitReady("Conversation history migration finished.");
      return {
        migrated: true,
        detectedLegacy: true,
        sqliteDbPath: paths.sqliteDbPath,
        migratedChatSessions: chatSessions.length,
        migratedUiSessions: uiSessions.length,
      };
    } catch (error) {
      const tempDbPath = `${paths.sqliteDbPath}.migrating`;
      if (fs.existsSync(tempDbPath)) {
        try {
          fs.unlinkSync(tempDbPath);
        } catch {
          // Ignore temp file cleanup failures and surface the migration error instead.
        }
      }
      const message = error instanceof Error ? error.message : String(error);
      // (a failure of the upgrade in its repair comes after the import and the upgrade itself finished; one renaming
      // the legacy files after that is the migration's)
      const inRepair = this.upgradeFailedIn === "repair";
      this.emitState({
        status: "error",
        ready: false,
        active: false,
        blocking: true,
        detectedLegacy: true,
        upgrading: this.state.upgrading,
        phase: "error",
        title: inRepair ? REPAIR_FAILED_TITLE : "Conversation history migration failed",
        message: inRepair ? REPAIR_FAILED_MESSAGE : "The legacy chat history could not be migrated automatically.",
        completedUnits: this.state.completedUnits,
        totalUnits: this.state.totalUnits,
        percent: this.state.percent,
        error: message,
      });
      throw error;
    }
  }

  private calculateTotalUnits(
    chatSessions: StoredChatSessionRecord[],
    uiSessions: UIChatSession[],
  ): number {
    const chatMessageCount = chatSessions.reduce(
      (sum, session) => sum + session.messages.length,
      0,
    );
    const uiMessageCount = uiSessions.reduce(
      (sum, session) => sum + session.messages.length,
      0,
    );
    return Math.max(
      1,
      3 +
        chatSessions.length +
        chatMessageCount +
        uiSessions.length +
        uiMessageCount,
    );
  }

  private emitProgress(params: {
    phase: HistoryMigrationState["phase"];
    message: string;
    completedUnits: number;
    totalUnits: number;
  }): void {
    // the import fills the first part of the bar; the upgrade of the imported database fills the rest
    const percent =
      params.totalUnits > 0
        ? Math.max(
            0,
            Math.min(
              LEGACY_IMPORT_PERCENT_SHARE,
              Math.round((params.completedUnits / params.totalUnits) * LEGACY_IMPORT_PERCENT_SHARE),
            ),
          )
        : 0;
    this.emitState({
      status: "running",
      ready: false,
      active: true,
      blocking: true,
      detectedLegacy: true,
      upgrading: false,
      phase: params.phase,
      title: "Migrating conversation history",
      message: params.message,
      completedUnits: params.completedUnits,
      totalUnits: params.totalUnits,
      percent,
    });
  }

  /**
   * Runs the upgrade of an existing database ("existing") or of the one the legacy import just wrote ("imported"),
   * with one bar. Its failure is thrown as it is, having noted the stage it failed in.
   */
  private async runUpgrade(filePath: string, source: "existing" | "imported"): Promise<HistoryUpgradeOutcome> {
    const tracker = new HistoryUpgradeProgressTracker();
    let reached: HistoryUpgradeStage | null = null;
    try {
      return await this.upgradeDatabase(filePath, (progress) => {
        reached = progress.stage;
        this.emitUpgradeView(tracker.update(progress), source);
      });
    } catch (error) {
      this.upgradeFailedIn = reached;
      throw error;
    }
  }

  /**
   * Upgrade progress of an existing database ("existing": the bar is the upgrade's own) or of the database the legacy
   * import just wrote ("imported": the upgrade fills what the import left of the bar). Emitted only when what the
   * overlay shows changes.
   */
  private emitUpgradeView(view: HistoryUpgradeView, source: "existing" | "imported"): void {
    const imported = source === "imported";
    const percent = imported
      ? LEGACY_IMPORT_PERCENT_SHARE + Math.floor((view.percent * (100 - LEGACY_IMPORT_PERCENT_SHARE)) / 100)
      : view.percent;
    if (
      this.state.phase === "upgrading" &&
      this.state.percent === percent &&
      this.state.message === view.message
    ) {
      return;
    }
    this.emitState({
      status: "running",
      ready: false,
      active: true,
      blocking: true,
      detectedLegacy: imported,
      upgrading: true,
      phase: "upgrading",
      title: imported ? "Migrating conversation history" : "Upgrading conversation history",
      message: view.message,
      // the upgrade counts no units: after an import its counter stays full, otherwise there is none
      completedUnits: imported ? this.state.totalUnits : 0,
      totalUnits: imported ? this.state.totalUnits : 0,
      percent,
    });
  }

  private emitReady(message: string): void {
    this.emitState({
      status: "done",
      ready: true,
      active: false,
      blocking: false,
      detectedLegacy: this.state.detectedLegacy,
      upgrading: this.state.upgrading,
      phase: "done",
      title: "History storage ready",
      message,
      completedUnits: this.state.totalUnits,
      totalUnits: this.state.totalUnits,
      percent: this.state.totalUnits > 0 || this.state.upgrading ? 100 : this.state.percent,
    });
  }

  private emitState(nextState: HistoryMigrationState): void {
    this.state = nextState;
    this.onStateChange?.(this.getState());
  }

  private readLegacyJson<T>(filePath: string): T | undefined {
    if (!fs.existsSync(filePath)) {
      return undefined;
    }
    const text = fs.readFileSync(filePath, "utf8").trim();
    if (!text) {
      return undefined;
    }
    return JSON.parse(text) as T;
  }

  private async importChatSessions(
    db: DatabaseHandle,
    sessions: StoredChatSessionRecord[],
    advance: (
      delta: number,
      message: string,
      phase: HistoryMigrationState["phase"],
    ) => void,
  ): Promise<void> {
    if (sessions.length === 0) {
      advance(
        1,
        "No backend conversation sessions required migration.",
        "migrating-backend",
      );
      return;
    }

    const upsertSession = db.prepare(
      `INSERT INTO chat_sessions (
         id, title, last_checkpoint_offset, last_profile_max_tokens, created_at, updated_at
       ) VALUES (
         @id, @title, @lastCheckpointOffset, @lastProfileMaxTokens, @createdAt, @updatedAt
       )`,
    );
    const insertMessage = db.prepare(
      `INSERT INTO chat_session_messages (
         session_id, position, message_id, message_type, message_data_json
       ) VALUES (?, ?, ?, ?, ?)`,
    );
    const importBatch = db.transaction((batch: StoredChatSessionRecord[]) => {
      batch.forEach((session) => {
        upsertSession.run({
          id: session.id,
          title: session.title,
          lastCheckpointOffset: session.lastCheckpointOffset,
          lastProfileMaxTokens: session.lastProfileMaxTokens ?? null,
          createdAt: session.createdAt,
          updatedAt: session.updatedAt,
        });
        session.messages.forEach((message, index) => {
          insertMessage.run(
            session.id,
            index,
            message.id,
            message.type,
            JSON.stringify(message.data),
          );
        });
      });
    });

    for (let index = 0; index < sessions.length; index += this.chunkSize) {
      const batch = sessions.slice(index, index + this.chunkSize);
      importBatch(batch);
      const unitDelta = batch.reduce(
        (sum, session) => sum + 1 + session.messages.length,
        0,
      );
      advance(
        unitDelta,
        `Migrated ${Math.min(index + batch.length, sessions.length)} of ${sessions.length} backend conversation sessions.`,
        "migrating-backend",
      );
      await setImmediateAsync();
    }
  }

  private async importUiSessions(
    db: DatabaseHandle,
    sessions: UIChatSession[],
    advance: (
      delta: number,
      message: string,
      phase: HistoryMigrationState["phase"],
    ) => void,
  ): Promise<void> {
    if (sessions.length === 0) {
      advance(
        1,
        "No UI conversation sessions required migration.",
        "migrating-ui",
      );
      return;
    }

    const upsertSession = db.prepare(
      `INSERT INTO ui_sessions (
         id, title, updated_at, messages_count, last_message_preview
       ) VALUES (
         @id, @title, @updatedAt, @messagesCount, @lastMessagePreview
       )`,
    );
    const insertMessage = db.prepare(
      `INSERT INTO ui_session_messages (
         session_id, position, ui_message_id, backend_message_id, role, message_type, content, metadata_json, timestamp, streaming
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const importBatch = db.transaction((batch: UIChatSession[]) => {
      batch.forEach((rawSession) => {
        const session = sanitizeUiSession(rawSession, {
          restoreLegacyAutoTitle: true,
        });
        const summary = buildUiSessionSummary(session);
        upsertSession.run(summary);
        session.messages.forEach((message, index) => {
          insertMessage.run(
            session.id,
            index,
            message.id,
            message.backendMessageId ?? null,
            message.role,
            message.type,
            message.content,
            message.metadata ? JSON.stringify(message.metadata) : null,
            message.timestamp,
            message.streaming ? 1 : 0,
          );
        });
      });
    });

    for (let index = 0; index < sessions.length; index += this.chunkSize) {
      const batch = sessions.slice(index, index + this.chunkSize);
      importBatch(batch);
      const unitDelta = batch.reduce(
        (sum, session) => sum + 1 + session.messages.length,
        0,
      );
      advance(
        unitDelta,
        `Migrated ${Math.min(index + batch.length, sessions.length)} of ${sessions.length} UI conversation sessions.`,
        "migrating-ui",
      );
      await setImmediateAsync();
    }
  }

  private backupAndCleanupLegacy(filePath: string): void {
    if (!fs.existsSync(filePath)) {
      return;
    }
    const backupPath = this.buildBackupPath(filePath);
    fs.renameSync(filePath, backupPath);
  }

  private buildBackupPath(filePath: string): string {
    const ext = path.extname(filePath);
    const base = filePath.slice(0, filePath.length - ext.length);
    const now = new Date();
    const pad = (value: number): string => String(value).padStart(2, "0");
    const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
    let candidate = `${base}.backup-${stamp}${ext}`;
    let suffix = 1;
    while (fs.existsSync(candidate)) {
      candidate = `${base}.backup-${stamp}-${suffix}${ext}`;
      suffix += 1;
    }
    return candidate;
  }
}
