import assert from "node:assert/strict";
import {
  historyMigrationUnitsLabel,
  shouldShowHistoryMigrationOverlay,
} from "./historyMigrationOverlay";

assert.equal(
  shouldShowHistoryMigrationOverlay(null),
  false,
  "missing state should not render the overlay",
);

assert.equal(
  shouldShowHistoryMigrationOverlay({
    status: "idle",
    ready: false,
    detectedLegacy: false,
  }),
  false,
  "plain startup barrier state should stay hidden before legacy detection",
);

assert.equal(
  shouldShowHistoryMigrationOverlay({
    status: "running",
    ready: false,
    detectedLegacy: false,
  }),
  false,
  "startup finalization without legacy migration should not render the overlay",
);

assert.equal(
  shouldShowHistoryMigrationOverlay({
    status: "running",
    ready: false,
    detectedLegacy: true,
  }),
  true,
  "active legacy migration should keep the overlay visible",
);

assert.equal(
  shouldShowHistoryMigrationOverlay({
    status: "done",
    ready: true,
    detectedLegacy: true,
  }),
  false,
  "completed migration should dismiss the overlay once startup settles",
);

assert.equal(
  shouldShowHistoryMigrationOverlay({
    status: "error",
    ready: false,
    detectedLegacy: false,
  }),
  true,
  "startup errors should still remain visible",
);

// the upgrade of an existing database (tens of seconds on a large history) shows the overlay too
assert.equal(
  shouldShowHistoryMigrationOverlay({
    status: "running",
    ready: false,
    detectedLegacy: false,
    upgrading: true,
  }),
  true,
  "an upgrade of the stored history keeps the overlay visible",
);

assert.equal(
  shouldShowHistoryMigrationOverlay({
    status: "done",
    ready: true,
    detectedLegacy: false,
    upgrading: true,
  }),
  false,
  "a finished upgrade dismisses the overlay once startup settles",
);

assert.equal(
  shouldShowHistoryMigrationOverlay({
    status: "running",
    ready: false,
    detectedLegacy: false,
    upgrading: false,
  }),
  false,
  "checking an up-to-date database stays silent",
);

// the unit counter belongs to the legacy import only
assert.equal(
  historyMigrationUnitsLabel({ detectedLegacy: true, completedUnits: 12, totalUnits: 40 }),
  "12/40",
  "the legacy import shows its counted units",
);
assert.equal(
  historyMigrationUnitsLabel({ detectedLegacy: false, completedUnits: 1, totalUnits: 1 }),
  null,
  "a finished upgrade (the barrier's 1/1) shows no counter",
);
assert.equal(
  historyMigrationUnitsLabel({ detectedLegacy: true, completedUnits: 0, totalUnits: 0 }),
  null,
  "no counter while nothing is counted",
);
assert.equal(historyMigrationUnitsLabel(null), null, "no state, no counter");

console.log("historyMigrationOverlay.extreme.spec.ts passed");
