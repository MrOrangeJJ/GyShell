import fs from "node:fs";
import { fileURLToPath } from "node:url";
import type { HistoryMigrationState } from "../../../backend/src/services/history/HistoryStorageMigration";
import {
  buildHistoryStartupErrorState,
  buildReadyHistoryStartupState,
  INITIAL_HISTORY_STARTUP_STATE,
  normalizeHistoryMigrationStateForStartupBarrier,
} from "./historyMigrationStartupState";

const assertEqual = <T>(actual: T, expected: T, message: string): void => {
  if (actual !== expected) {
    throw new Error(
      `${message}. expected=${String(expected)} actual=${String(actual)}`,
    );
  }
};

const assertCondition = (condition: unknown, message: string): void => {
  if (!condition) {
    throw new Error(message);
  }
};

const runCase = (name: string, fn: () => void): void => {
  fn();
  console.log(`PASS ${name}`);
};

const createState = (
  overrides?: Partial<HistoryMigrationState>,
): HistoryMigrationState => ({
  status: "running",
  ready: false,
  active: true,
  blocking: false,
  detectedLegacy: false,
  upgrading: false,
  phase: "detecting",
  title: "Preparing history storage",
  message: "Checking stored conversations.",
  completedUnits: 0,
  totalUnits: 0,
  percent: 0,
  ...overrides,
});

runCase(
  "initial startup state keeps the blocker active before migration begins",
  () => {
    assertEqual(
      INITIAL_HISTORY_STARTUP_STATE.blocking,
      true,
      "startup barrier should be active before initialization settles",
    );
    assertEqual(
      INITIAL_HISTORY_STARTUP_STATE.ready,
      false,
      "startup barrier should not report ready before initialization settles",
    );
  },
);

runCase(
  "completed migration stays blocking until the rest of startup finishes",
  () => {
    const normalized = normalizeHistoryMigrationStateForStartupBarrier(
      createState({
        status: "done",
        ready: true,
        active: false,
        blocking: false,
        phase: "done",
        completedUnits: 0,
        totalUnits: 0,
        percent: 100,
      }),
    );

    assertEqual(
      normalized.status,
      "running",
      "successful migration should stay in a running startup phase until startup settles",
    );
    assertEqual(
      normalized.phase,
      "finalizing",
      "successful migration should transition into startup finalization",
    );
    assertEqual(
      normalized.blocking,
      true,
      "startup blocker should remain active until initialization settles",
    );
    assertEqual(
      normalized.ready,
      false,
      "ready should remain false until the full startup barrier completes",
    );
    assertCondition(
      normalized.message.includes("Finishing application startup."),
      "finalizing message should explain why the blocker remains visible",
    );
  },
);

runCase(
  "startup ready state clears the blocker and publishes a done state",
  () => {
    const readyState = buildReadyHistoryStartupState(
      createState({
        status: "running",
        ready: false,
        active: false,
        blocking: true,
        detectedLegacy: true,
        phase: "finalizing",
        completedUnits: 1,
        totalUnits: 1,
        percent: 100,
      }),
    );

    assertEqual(readyState.status, "done", "ready state should be done");
    assertEqual(readyState.ready, true, "ready state should report readiness");
    assertEqual(
      readyState.blocking,
      false,
      "startup blocker should clear once startup is complete",
    );
    assertEqual(
      readyState.message,
      "Conversation history migration finished.",
      "ready message should retain legacy migration context",
    );
  },
);

runCase(
  "a finished upgrade of an existing database says so while finalizing and when ready, at 100%",
  () => {
    const upgraded = createState({
      status: "done",
      ready: true,
      active: false,
      upgrading: true,
      phase: "done",
      completedUnits: 0,
      totalUnits: 0,
      percent: 100,
    });
    const finalizing = normalizeHistoryMigrationStateForStartupBarrier(upgraded);
    assertEqual(
      finalizing.message,
      "Conversation history upgrade finished. Finishing application startup.",
      "the finalizing message names the upgrade",
    );
    assertEqual(finalizing.percent, 100, "the bar stays full while finalizing");
    assertEqual(finalizing.upgrading, true, "the upgrade flag is kept for the overlay");
    const ready = buildReadyHistoryStartupState(finalizing);
    assertEqual(ready.message, "Conversation history upgrade finished.", "the ready message names the upgrade");
    assertEqual(ready.percent, 100, "the ready bar is full");

    // a legacy import that was then upgraded is still reported as the migration the user started with
    const imported = normalizeHistoryMigrationStateForStartupBarrier({ ...upgraded, detectedLegacy: true });
    assertEqual(
      imported.message,
      "Conversation history migration finished. Finishing application startup.",
      "the legacy migration message wins over the upgrade message",
    );
    // a plain start (nothing to upgrade) keeps the neutral messages
    const plain = buildReadyHistoryStartupState({ ...upgraded, upgrading: false });
    assertEqual(plain.message, "History storage is ready.", "no upgrade, no upgrade message");
  },
);

runCase("startup failure forces a blocking error state", () => {
  const errorState = buildHistoryStartupErrorState(
    createState({
      detectedLegacy: true,
      phase: "finalizing",
    }),
    new Error("sqlite open failed"),
    {
      title: "Application startup failed",
      message:
        "GyShell could not finish startup after preparing history storage.",
    },
  );

  assertEqual(
    errorState.status,
    "error",
    "startup failure should produce an error state",
  );
  assertEqual(
    errorState.blocking,
    true,
    "error state should keep the blocker visible",
  );
  assertEqual(
    errorState.ready,
    false,
    "error state should not report readiness",
  );
  assertEqual(
    errorState.error,
    "sqlite open failed",
    "error state should surface the underlying startup failure",
  );
  assertEqual(
    errorState.message,
    "GyShell could not finish startup after preparing history storage.",
    "error message should reflect the mapped startup failure",
  );
});

runCase(
  "the window controls answer during the history upgrade: registered once, before the startup run",
  () => {
    // Linux windows have no system frame: their title bar buttons call these. The upgrade's overlay says the user
    // can quit, and a failed startup shows an error screen; neither waits for the startup run to finish.
    const source = fs.readFileSync(
      fileURLToPath(new URL("./startElectronMain.ts", import.meta.url)),
      "utf8",
    );
    const startupRun = source.indexOf("const startRuntimeInitialization = ");
    assertCondition(startupRun > 0, "the startup run is found");
    for (const channel of ["window:minimize", "window:maximize", "window:close"]) {
      const registration = `ipcMain.handle("${channel}"`;
      const at = source.indexOf(registration);
      assertCondition(at > 0, `${channel} is registered`);
      assertEqual(source.indexOf(registration, at + 1), -1, `${channel} is registered once`);
      assertCondition(at < startupRun, `${channel} is registered before the startup run`);
    }
  },
);

console.log("All history migration startup state extreme tests passed.");
