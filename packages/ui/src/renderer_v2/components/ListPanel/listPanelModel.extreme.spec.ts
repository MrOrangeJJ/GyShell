import {
  buildListPanelChatSources,
  buildListPanelRows,
  resolveListPanelChatStatusLabel,
  resolveListPanelHost,
  resolveListPanelRowContextAction,
  type ListPanelTabSource,
} from "./listPanelModel";

const assertEqual = <T>(actual: T, expected: T, message: string): void => {
  if (actual !== expected) {
    throw new Error(
      `${message}. expected=${String(expected)} actual=${String(actual)}`,
    );
  }
};

const assertDeepEqual = (
  actual: unknown,
  expected: unknown,
  message: string,
): void => {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(
      `${message}. expected=${JSON.stringify(expected)} actual=${JSON.stringify(actual)}`,
    );
  }
};

const runCase = (name: string, fn: () => void): void => {
  fn();
  console.log(`PASS ${name}`);
};

const chatSourceLabels = {
  messages: (count: number) => `${count} messages`,
  running: "Running",
  ready: "Ready",
};

const sources: ListPanelTabSource[] = [
  {
    id: "term-a",
    kind: "terminal",
    title: "Local",
    subtitle: "Local",
    statusLabel: "ready",
    updatedAt: 10,
  },
  {
    id: "term-b",
    kind: "terminal",
    title: "Server",
    subtitle: "SSH",
    statusLabel: "ready",
    updatedAt: 30,
  },
  {
    id: "term-unhosted",
    kind: "terminal",
    title: "Detached",
    subtitle: "Local",
    statusLabel: "ready",
    updatedAt: 20,
  },
];

runCase(
  "host resolution finds the exact source panel and tab index across repeated panel kinds",
  () => {
    const host = resolveListPanelHost(
      ["panel-term-1", "panel-term-2"],
      (panelId) => (panelId === "panel-term-1" ? ["term-a"] : ["term-b"]),
      "term-b",
    );

    assertDeepEqual(
      host,
      {
        panelId: "panel-term-2",
        panelIndex: 1,
        tabIndex: 0,
      },
      "host should point to the second terminal panel",
    );
  },
);

runCase(
  "rows keep newest entries first and say which tabs another window has",
  () => {
    const rows = buildListPanelRows({
      sources,
      ownedTabIds: ["term-a", "term-b"],
      panelIds: ["panel-term-1"],
      getPanelTabIds: () => ["term-a", "term-b"],
      getPanelActiveTabId: () => "term-b",
      globalActiveTabId: "term-unhosted",
    });

    assertEqual(
      rows.length,
      3,
      "every terminal should be listed, wherever it is",
    );
    assertDeepEqual(
      rows.map((row) => row.id),
      ["term-b", "term-unhosted", "term-a"],
      "newer terminal rows should render above older rows",
    );
    assertEqual(
      rows[0].inOtherWindow,
      false,
      "a tab of this window is not marked",
    );
    assertEqual(
      rows[0].active,
      true,
      "host active tab should drive row active state",
    );
    assertEqual(
      rows[1].host,
      null,
      "unhosted inventory tab should not have a host",
    );
    assertEqual(
      rows[1].inOtherWindow,
      true,
      "a tab moved to another window should say so",
    );
    assertEqual(
      rows[1].active,
      true,
      "global active state should still be visible for an unhosted tab",
    );
  },
);

runCase(
  "chat hydration preserves metadata order and total-count subtitles",
  () => {
    const metadataSessions = [
      {
        id: "chat-newest",
        title: "Newest",
        loadedMessageCount: 0,
        totalMessageCount: 80,
        isSessionBusy: false,
        updatedAt: 300,
      },
      {
        id: "chat-target",
        title: "Target",
        loadedMessageCount: 0,
        totalMessageCount: 2_400,
        isSessionBusy: false,
        updatedAt: 200,
      },
      {
        id: "chat-oldest",
        title: "Oldest",
        loadedMessageCount: 0,
        totalMessageCount: 40,
        isSessionBusy: false,
        updatedAt: 100,
      },
    ];
    const metadataOnlySources = buildListPanelChatSources(
      metadataSessions,
      chatSourceLabels,
    );
    const hydratedSources = buildListPanelChatSources(
      metadataSessions.map((session) =>
        session.id === "chat-target"
          ? { ...session, loadedMessageCount: 300 }
          : session,
      ),
      chatSourceLabels,
    );
    const buildRows = (chatSources: ListPanelTabSource[]) =>
      buildListPanelRows({
        sources: chatSources,
        ownedTabIds: chatSources.map((source) => source.id),
        panelIds: ["panel-chat"],
        getPanelTabIds: () => chatSources.map((source) => source.id),
        getPanelActiveTabId: () => "chat-target",
        globalActiveTabId: "chat-target",
      });
    const beforeRows = buildRows(metadataOnlySources);
    const afterRows = buildRows(hydratedSources);

    assertDeepEqual(
      beforeRows.map((row) => row.id),
      ["chat-newest", "chat-target", "chat-oldest"],
      "metadata-only rows should use durable session recency",
    );
    assertDeepEqual(
      afterRows.map((row) => row.id),
      beforeRows.map((row) => row.id),
      "loading a bounded message page must not reorder the chat directory",
    );
    assertEqual(
      afterRows.find((row) => row.id === "chat-target")?.subtitle,
      "2400 messages",
      "hydration should keep the durable total instead of showing the 300-row page size",
    );
  },
);

runCase(
  "new chat activity can still move a session after its metadata advances",
  () => {
    const chatSources = buildListPanelChatSources(
      [
        {
          id: "chat-current",
          title: "Current",
          loadedMessageCount: 20,
          totalMessageCount: 20,
          isSessionBusy: false,
          updatedAt: 300,
        },
        {
          id: "chat-active",
          title: "Active",
          loadedMessageCount: 21,
          totalMessageCount: 21,
          isSessionBusy: true,
          updatedAt: 400,
        },
      ],
      chatSourceLabels,
    );
    const rows = buildListPanelRows({
      sources: chatSources,
      ownedTabIds: chatSources.map((source) => source.id),
      panelIds: ["panel-chat"],
      getPanelTabIds: () => chatSources.map((source) => source.id),
      getPanelActiveTabId: () => "chat-active",
      globalActiveTabId: "chat-active",
    });

    assertDeepEqual(
      rows.map((row) => row.id),
      ["chat-active", "chat-current"],
      "a genuinely newer message should still move its session to the top",
    );
  },
);

runCase("chat status dots are green only for busy sessions", () => {
  assertEqual(
    resolveListPanelChatStatusLabel(true),
    "running",
    "busy chat sessions should use the running status dot",
  );
  assertEqual(
    resolveListPanelChatStatusLabel(false),
    "inactive",
    "idle chat sessions should use the inactive status dot",
  );
});

runCase(
  "row context actions match terminal reconnect and chat rename rules",
  () => {
    assertEqual(
      resolveListPanelRowContextAction({
        kind: "terminal",
        terminalType: "ssh",
        terminalRuntimeState: "exited",
      }),
      "reconnect",
      "an exited SSH terminal should expose reconnect",
    );
    assertEqual(
      resolveListPanelRowContextAction({
        kind: "terminal",
        terminalType: "ssh",
        terminalRuntimeState: "ready",
      }),
      null,
      "a ready SSH terminal should not expose reconnect",
    );
    assertEqual(
      resolveListPanelRowContextAction({
        kind: "terminal",
        terminalType: "local",
        terminalRuntimeState: "exited",
      }),
      null,
      "an exited local terminal should not expose reconnect",
    );
    assertEqual(
      resolveListPanelRowContextAction({ kind: "chat" }),
      "rename",
      "chat rows should always expose rename",
    );
  },
);

console.log("All ListPanel model extreme tests passed.");
