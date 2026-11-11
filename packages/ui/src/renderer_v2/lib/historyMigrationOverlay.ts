interface HistoryMigrationOverlayState {
  status: string;
  ready: boolean;
  detectedLegacy: boolean;
  upgrading?: boolean;
}

/**
 * Only show the startup overlay while stored history is really being migrated: the legacy JSON import, or the upgrade
 * (or one-time repair) of an existing history database, which takes tens of seconds on a large history. Normal
 * startup finalization stays silent once that work was completed in a previous launch.
 */
export const shouldShowHistoryMigrationOverlay = (
  state: HistoryMigrationOverlayState | null | undefined,
): boolean => {
  if (!state) {
    return false;
  }

  if (state.status === "error") {
    return true;
  }

  return (state.detectedLegacy || state.upgrading === true) && !state.ready;
};

/**
 * The "done/total" counter under the bar. Only the legacy JSON import counts units (sessions and messages); the
 * upgrade of an existing database has none to show (the startup barrier turns its 0/0 into 1/1 when it finishes),
 * so the counter is hidden for it.
 */
export const historyMigrationUnitsLabel = (
  state:
    | { detectedLegacy?: boolean; completedUnits?: number; totalUnits?: number }
    | null
    | undefined,
): string | null => {
  const total = state?.totalUnits ?? 0;
  if (!state?.detectedLegacy || !(total > 0)) {
    return null;
  }
  return `${state.completedUnits ?? 0}/${total}`;
};
