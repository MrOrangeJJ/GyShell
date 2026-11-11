import React from "react";
import {
  buildTerminalSessionTitleMaps,
  type TerminalSessionTitleEntry,
  type TerminalSessionTitleMaps,
} from "../../lib/sessionTitleDisplay";

export interface TerminalSessionTitleState extends TerminalSessionTitleMaps {}

/**
 * Titles of the stored chat sessions by id, or null when there are none to load.
 * The panel can mount before the main process registers `session:list` (that happens in its
 * history startup task), so this waits for the same startup barrier as `AppStore.bootstrap`.
 */
export const loadHistoricalSessionTitles = async (): Promise<Record<
  string,
  string
> | null> => {
  if (typeof window.gyshell.agent.listSessionSummaries !== "function") {
    return null;
  }
  const startup = await window.gyshell.historyMigration.waitUntilSettled();
  if (startup.status === "error") return null;
  const summaries = await window.gyshell.agent.listSessionSummaries();
  if (!Array.isArray(summaries)) return null;
  const titleMap: Record<string, string> = {};
  for (const item of summaries) {
    if (item?.id && item?.title) titleMap[item.id] = item.title;
  }
  return titleMap;
};

/** Loads historical titles once and overlays live Chat tabs on every render. */
export const useTerminalSessionTitles = (
  activeSessions: readonly TerminalSessionTitleEntry[],
): TerminalSessionTitleState => {
  const [historicalTitles, setHistoricalTitles] = React.useState<
    Record<string, string>
  >({});
  const activeSessionTitleSignature = activeSessions
    .map(
      (session) =>
        String(session?.id || "") + "\u0000" + String(session?.title || ""),
    )
    .join("\u0001");

  React.useEffect(() => {
    let cancelled = false;
    const loadSessionSummaries = async (): Promise<void> => {
      try {
        const titleMap = await loadHistoricalSessionTitles();
        if (!cancelled && titleMap) {
          setHistoricalTitles((previous) => ({ ...previous, ...titleMap }));
        }
      } catch (error) {
        if (!cancelled) {
          console.warn("[TerminalPanel] Failed to load session summaries.", error);
        }
      }
    };
    void loadSessionSummaries();
    return () => {
      cancelled = true;
    };
  }, []);

  return React.useMemo(
    () => buildTerminalSessionTitleMaps(historicalTitles, activeSessions),
    [activeSessionTitleSignature, activeSessions, historicalTitles],
  );
};
