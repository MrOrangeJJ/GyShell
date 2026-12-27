import { readOpaqueNonBlankString } from "@gyshell/shared";
import { canReconnectTerminalRuntime } from "../../lib/terminalConnectionModel";
import { normalizeSessionTitleText } from "../../lib/sessionTitleDisplay";

export type ListPanelTabKind = "terminal" | "chat";
export type ListPanelRowContextAction = "reconnect" | "rename";

export interface ListPanelHostInfo {
  panelId: string;
  panelIndex: number;
  tabIndex: number;
}

export interface ListPanelTabSource {
  id: string;
  kind: ListPanelTabKind;
  title: string;
  subtitle: string;
  statusLabel: string;
  updatedAt?: number;
  /** Also found by the search, and shown in the subtitle's place when only it says why. */
  preview?: string;
  /** Also found by the search, never shown: other names of what the row shows. */
  keywords?: string;
}

export interface ListPanelTerminalSourceInput {
  id: string;
  title: string;
  /** What it connects to, in the app's language, or the connection type. */
  connectionLabel: string;
  connectionType: string;
  /** user@host of a remote tab. */
  address: string | null;
  /** The name the machine gives itself: what its prompt shows. */
  hostname?: string;
  runtimeState: string;
}

export interface ListPanelChatSourceInput {
  id: string;
  title: string;
  loadedMessageCount: number;
  totalMessageCount?: number;
  isSessionBusy: boolean;
  updatedAt?: number;
  /** The beginning of its last message, once the stored chats are loaded. */
  preview?: string;
}

export interface ListPanelChatSourceLabels {
  messages: (count: number) => string;
  running: string;
  ready: string;
}

export interface ListPanelRow extends ListPanelTabSource {
  host: ListPanelHostInfo | null;
  active: boolean;
  /** Another window has the tab: opening it brings that window up. */
  inOtherWindow: boolean;
}

/** Terminals in the order they were opened; the list shows the newest first. */
export const buildListPanelTerminalSources = (
  terminals: readonly ListPanelTerminalSourceInput[],
): ListPanelTabSource[] =>
  terminals.map((terminal, index) => {
    // an unnamed connection is titled by its address already
    const address = terminal.address === terminal.title ? null : terminal.address;
    return {
      id: terminal.id,
      kind: "terminal",
      title: terminal.title,
      subtitle: address
        ? `${terminal.connectionLabel} · ${address}`
        : terminal.connectionLabel,
      statusLabel: terminal.runtimeState,
      updatedAt: index,
      keywords: terminal.connectionType,
      ...(terminal.address && terminal.hostname
        ? { preview: terminal.hostname }
        : {}),
    };
  });

export const resolveListPanelChatStatusLabel = (
  isSessionBusy: boolean,
): "running" | "inactive" => (isSessionBusy ? "running" : "inactive");

export const buildListPanelChatSources = (
  sessions: readonly ListPanelChatSourceInput[],
  labels: ListPanelChatSourceLabels,
): ListPanelTabSource[] =>
  sessions.map((session) => {
    const loadedMessageCount = Math.max(
      0,
      Math.floor(Number(session.loadedMessageCount) || 0),
    );
    const totalMessageCount = Math.max(
      loadedMessageCount,
      Math.floor(Number(session.totalMessageCount) || 0),
    );
    // Loaded messages are a mutable pagination window, so they must never
    // determine directory order. Only stable session metadata owns recency.
    const metadataUpdatedAt = Number(session.updatedAt);
    const stableUpdatedAt = Number.isFinite(metadataUpdatedAt)
      ? metadataUpdatedAt
      : undefined;

    return {
      id: session.id,
      kind: "chat",
      title: normalizeSessionTitleText(session.title),
      subtitle:
        totalMessageCount > 0
          ? labels.messages(totalMessageCount)
          : session.isSessionBusy
            ? labels.running
            : labels.ready,
      statusLabel: resolveListPanelChatStatusLabel(session.isSessionBusy),
      updatedAt: stableUpdatedAt,
      ...(session.preview ? { preview: session.preview } : {}),
    };
  });

export const resolveListPanelRowContextAction = (input: {
  kind: ListPanelTabKind;
  terminalType?: string;
  terminalRuntimeState?: unknown;
}): ListPanelRowContextAction | null => {
  if (input.kind === "chat") {
    return "rename";
  }
  if (
    input.terminalType &&
    canReconnectTerminalRuntime(
      { type: input.terminalType },
      input.terminalRuntimeState,
    )
  ) {
    return "reconnect";
  }
  return null;
};

export const resolveListPanelHost = (
  panelIds: readonly string[],
  getPanelTabIds: (panelId: string) => readonly string[],
  tabId: string,
): ListPanelHostInfo | null => {
  const normalizedTabId = readOpaqueNonBlankString(tabId);
  if (!normalizedTabId) return null;

  for (let panelIndex = 0; panelIndex < panelIds.length; panelIndex += 1) {
    const panelId = panelIds[panelIndex];
    const tabIndex = getPanelTabIds(panelId).indexOf(normalizedTabId);
    if (tabIndex >= 0) {
      return {
        panelId,
        panelIndex,
        tabIndex,
      };
    }
  }

  return null;
};

export const buildListPanelRows = (input: {
  sources: readonly ListPanelTabSource[];
  /** The tabs that are this window's to show; the others are in another window. */
  ownedTabIds: readonly string[];
  panelIds: readonly string[];
  getPanelTabIds: (panelId: string) => readonly string[];
  getPanelActiveTabId: (panelId: string) => string | null;
  globalActiveTabId: string | null;
}): ListPanelRow[] => {
  const owned = new Set(input.ownedTabIds);
  return input.sources
    .map((source, sourceIndex) => ({ source, sourceIndex }))
    .sort((left, right) => {
      const leftUpdatedAt = Number(left.source.updatedAt);
      const rightUpdatedAt = Number(right.source.updatedAt);
      const leftRecency = Number.isFinite(leftUpdatedAt)
        ? leftUpdatedAt
        : left.sourceIndex;
      const rightRecency = Number.isFinite(rightUpdatedAt)
        ? rightUpdatedAt
        : right.sourceIndex;
      if (leftRecency !== rightRecency) {
        return rightRecency - leftRecency;
      }
      return right.sourceIndex - left.sourceIndex;
    })
    .map(({ source }) => {
      const host = resolveListPanelHost(
        input.panelIds,
        input.getPanelTabIds,
        source.id,
      );
      const active = host
        ? input.getPanelActiveTabId(host.panelId) === source.id
        : input.globalActiveTabId === source.id;
      return {
        ...source,
        host,
        active,
        inOtherWindow: !owned.has(source.id),
      };
    });
};
