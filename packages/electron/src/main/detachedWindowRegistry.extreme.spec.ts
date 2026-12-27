import {
  DETACHED_WINDOW_INITIAL_STATE_MAX_LENGTH,
  DetachedWindowRegistry,
  normalizeDetachedWindowInitialState,
  normalizeDetachedWindowOpenOptions,
  normalizeDetachedWindowTabOwnership,
  normalizeDetachedWindowTabTarget,
  type DetachedWindowHandle,
} from "./DetachedWindowRegistry";

const assertEqual = <T>(actual: T, expected: T, message: string): void => {
  if (actual !== expected) {
    throw new Error(
      `${message}. expected=${String(expected)} actual=${String(actual)}`,
    );
  }
};

const runCase = (name: string, fn: () => void): void => {
  fn();
  console.log(`PASS ${name}`);
};

const createWindow = (id: number) => {
  const calls: string[] = [];
  let onFocus: (() => void) | undefined;
  let destroyed = false;
  let minimized = false;
  const window: DetachedWindowHandle = {
    id,
    isDestroyed: () => destroyed,
    isMinimized: () => minimized,
    restore: () => {
      calls.push("restore");
      minimized = false;
    },
    show: () => calls.push("show"),
    showInactive: () => calls.push("showInactive"),
    focus: () => calls.push("focus"),
    moveTop: () => calls.push("moveTop"),
    once: (_event, listener) => {
      onFocus = listener;
    },
    removeListener: (_event, listener) => {
      if (onFocus === listener) onFocus = undefined;
    },
  };
  return {
    window,
    calls,
    minimize: () => {
      minimized = true;
    },
    /** The system gives the window the focus. */
    getFocus: () => {
      const listener = onFocus;
      onFocus = undefined;
      listener?.();
    },
    destroy: () => {
      destroyed = true;
    },
  };
};

runCase("focus reuses the detached window that owns the requested tab", () => {
  const registry = new DetachedWindowRegistry();
  const windowA = createWindow(11);
  const windowB = createWindow(12);
  registry.register(windowA.window, {
    terminal: ["term-a"],
  });
  registry.register(windowB.window, {
    terminal: ["term-b"],
  });
  windowB.minimize();

  const focused = registry.raiseWindowHostingTab(
    {
      kind: "terminal",
      tabId: "term-b",
    },
    windowA.window,
  );

  assertEqual(
    focused,
    windowB.window,
    "the existing tab host should be reused",
  );
  assertEqual(
    windowB.calls.join(","),
    "restore,show,focus,moveTop",
    "the reused window should be restored and brought to the front",
  );
  assertEqual(
    windowA.calls.length,
    0,
    "unrelated detached windows should not be changed",
  );
});

runCase(
  "ownership updates move tab lookup without leaving stale matches",
  () => {
    const registry = new DetachedWindowRegistry();
    const windowA = createWindow(21);
    registry.register(windowA.window, {
      terminal: ["term-a"],
      filesystem: ["term-a"],
    });

    registry.updateOwnership(windowA.window, {
      terminal: ["term-b"],
    });

    assertEqual(
      registry.findWindowHostingTab({
        kind: "terminal",
        tabId: "term-a",
      }),
      null,
      "old ownership should be replaced",
    );
    assertEqual(
      registry.findWindowHostingTab({
        kind: "filesystem",
        tabId: "term-a",
      }),
      null,
      "removed panel kinds should not retain stale ownership",
    );
    assertEqual(
      registry.findWindowHostingTab({
        kind: "terminal",
        tabId: "term-b",
      }),
      windowA.window,
      "new ownership should be discoverable",
    );
    assertEqual(
      JSON.stringify(registry.collectOwnership()),
      JSON.stringify({
        chat: [],
        terminal: ["term-b"],
        filesystem: [],
        monitor: [],
      }),
      "layout switching should be able to reclaim the complete child ownership inventory",
    );
  },
);

runCase("ownership preserves exact opaque ids and __proto__ safely", () => {
  const registry = new DetachedWindowRegistry();
  const windowA = createWindow(25);
  const ids = [" Terminal ", "Terminal", "terminal", "终端🙂", "__proto__"];

  assertEqual(
    registry.register(windowA.window, { chat: ids }),
    true,
    "valid exact ownership should register",
  );
  ids.forEach((tabId) => {
    assertEqual(
      registry.findWindowHostingTab({ kind: "chat", tabId }),
      windowA.window,
      `exact chat id ${JSON.stringify(tabId)} should remain discoverable`,
    );
  });
  assertEqual(
    registry.findWindowHostingTab({ kind: "chat", tabId: " terminal " }),
    null,
    "case- or whitespace-distinct lookalikes must not match",
  );
});

runCase("malformed ownership updates fail atomically", () => {
  const registry = new DetachedWindowRegistry();
  const windowA = createWindow(26);
  registry.register(windowA.window, { terminal: ["term-stable"] });

  assertEqual(
    registry.updateOwnership(windowA.window, {
      terminal: ["term-new", "   "] as any,
    }),
    false,
    "one malformed id should reject the whole ownership update",
  );
  assertEqual(
    registry.findWindowHostingTab({
      kind: "terminal",
      tabId: "term-stable",
    }),
    windowA.window,
    "a rejected update must leave prior ownership intact",
  );
  assertEqual(
    registry.findWindowHostingTab({ kind: "terminal", tabId: "term-new" }),
    null,
    "a rejected update must not partially install valid ids",
  );

  assertEqual(
    normalizeDetachedWindowTabOwnership({ terminal: null }),
    null,
    "explicit null kind arrays must reject",
  );
  assertEqual(
    normalizeDetachedWindowTabOwnership({ unknown: [] }),
    null,
    "unknown ownership keys must reject",
  );
  assertEqual(
    normalizeDetachedWindowTabOwnership(
      Object.assign(Object.create({ inherited: true }), { chat: [] }),
    ),
    null,
    "prototype-bearing ownership records must reject",
  );

  const symbolOwnership = { chat: ["chat-safe"] } as Record<PropertyKey, unknown>;
  Object.defineProperty(symbolOwnership, Symbol("unexpected"), {
    value: true,
    enumerable: false,
  });
  assertEqual(
    normalizeDetachedWindowTabOwnership(symbolOwnership),
    null,
    "symbol ownership keys must reject even when non-enumerable",
  );

  const throwingOwnership = new Proxy(
    { chat: ["chat-safe"] },
    {
      ownKeys: () => {
        throw new Error("hostile ownKeys trap");
      },
    },
  );
  assertEqual(
    normalizeDetachedWindowTabOwnership(throwingOwnership),
    null,
    "proxy trap failures must fail closed",
  );
});

runCase("a tab asked for is found in any window but the one asking", () => {
  const registry = new DetachedWindowRegistry();
  const main = createWindow(51);
  const detached = createWindow(52);
  registry.register(detached.window, { terminal: ["term-moved"] });
  assertEqual(
    registry.updateMainWindowTabs(main.window, {
      terminal: ["term-main", "term-moved"],
      chat: ["chat-main"],
    }),
    true,
    "the main window reports its tabs",
  );
  assertEqual(
    registry.updateMainWindowTabs(main.window, { terminal: ["  "] }),
    false,
    "a malformed report must reject",
  );
  const ask = (
    kind: "terminal" | "chat",
    tabId: string,
    asker: DetachedWindowHandle,
  ) => registry.raiseOtherWindowHostingTab({ kind, tabId }, asker);

  assertEqual(
    ask("terminal", "term-moved", main.window),
    detached.window,
    "a moved tab is the detached window's, whatever the main window reported before the move",
  );
  assertEqual(detached.calls.join(","), "show,focus,moveTop", "it comes to the front");
  assertEqual(
    ask("chat", "chat-main", detached.window),
    main.window,
    "a detached window is sent to the main window",
  );
  assertEqual(main.calls.join(","), "show,focus,moveTop", "which comes to the front");
  assertEqual(ask("chat", "chat-main", main.window), null, "never to itself");
  const ownCalls = detached.calls.length;
  registry.updateMainWindowTabs(main.window, { chat: ["chat-main"] });
  assertEqual(
    ask("terminal", "term-moved", detached.window),
    null,
    "nor is a detached window sent to itself for its own tab",
  );
  assertEqual(detached.calls.length, ownCalls, "it is not raised either");
  assertEqual(ask("chat", "chat-closed", detached.window), null, "a tab no window has");
  assertEqual(
    registry.getWindows().length,
    1,
    "the main window is not one of the detached windows a layout switch closes",
  );
  main.destroy();
  assertEqual(ask("chat", "chat-main", detached.window), null, "a closed main window is not shown");
});

runCase("a window raised without focus leaves the keyboard with the asker", () => {
  const registry = new DetachedWindowRegistry();
  const main = createWindow(61);
  const detached = createWindow(62);
  registry.register(detached.window, { terminal: ["term-moved"] });
  registry.updateMainWindowTabs(main.window, { terminal: ["term-main"] });
  const moved = { kind: "terminal", tabId: "term-moved", focus: false } as const;
  const raised = (window: ReturnType<typeof createWindow>) =>
    window.calls.splice(0).join(",");

  registry.raiseOtherWindowHostingTab(moved, main.window);
  assertEqual(raised(detached), "showInactive,moveTop", "a detached window");
  registry.raiseOtherWindowHostingTab(
    { kind: "terminal", tabId: "term-main", focus: false },
    detached.window,
  );
  assertEqual(raised(main), "showInactive,moveTop", "the main window");
  registry.raiseWindowHostingTab(moved, main.window);
  assertEqual(raised(detached), "showInactive,moveTop", "a window asked to open the tab again");
  detached.minimize();
  registry.raiseOtherWindowHostingTab(moved, main.window);
  assertEqual(raised(detached), "restore,showInactive,moveTop", "a minimized window is restored first");
  assertEqual(raised(main), "", "the asker is left alone while nothing took its focus");
  detached.getFocus();
  assertEqual(raised(main), "focus", "macOS focuses a restored window: the focus goes back to the asker");
  detached.getFocus();
  assertEqual(raised(main), "", "only that once: the next focus is the user's own click");
  registry.raiseOtherWindowHostingTab({ ...moved, focus: true }, main.window);
  assertEqual(raised(detached), "show,focus,moveTop", "asked for with the keyboard, it takes it");
  detached.minimize();
  registry.raiseOtherWindowHostingTab({ ...moved, focus: true }, main.window);
  detached.getFocus();
  assertEqual(raised(main), "", "and keeps it");
  detached.minimize();
  registry.raiseOtherWindowHostingTab(moved, main.window);
  main.destroy();
  detached.getFocus();
  assertEqual(raised(main), "", "an asker that closed meanwhile is not focused");
});

runCase("detached open options and focus targets are strict", () => {
  const exactId = " Chat #]::🙂 ";
  const normalized = normalizeDetachedWindowOpenOptions({
    tabOwnership: { chat: [exactId, exactId] },
    focusTarget: { kind: "chat", tabId: exactId },
  });
  assertEqual(
    JSON.stringify(normalized),
    JSON.stringify({
      tabOwnership: {
        chat: [exactId],
        terminal: [],
        filesystem: [],
        monitor: [],
      },
      focusTarget: { kind: "chat", tabId: exactId },
    }),
    "open options should preserve exact ids and collapse only exact duplicates",
  );
  assertEqual(
    normalizeDetachedWindowOpenOptions(null),
    null,
    "explicit null options must reject",
  );
  assertEqual(
    normalizeDetachedWindowOpenOptions({ extra: true }),
    null,
    "unknown option keys must reject",
  );
  assertEqual(
    normalizeDetachedWindowOpenOptions({ focusTarget: null }),
    null,
    "explicit null focus targets must reject",
  );
  assertEqual(
    normalizeDetachedWindowTabTarget({
      kind: "chat",
      tabId: exactId,
      extra: true,
    }),
    null,
    "focus target unknown keys must reject",
  );
  assertEqual(
    JSON.stringify(
      normalizeDetachedWindowTabTarget({ kind: "chat", tabId: exactId, focus: false }),
    ),
    JSON.stringify({ kind: "chat", tabId: exactId, focus: false }),
    "a target says whether it takes the keyboard",
  );
  assertEqual(
    normalizeDetachedWindowTabTarget({ kind: "chat", tabId: exactId, focus: "no" }),
    null,
    "a focus wish must be a boolean",
  );
  const terminalTarget = { kind: "terminal", tabId: "term-1", focus: false };
  assertEqual(
    JSON.stringify(
      normalizeDetachedWindowTabTarget({
        ...terminalTarget,
        command: { messageId: "call-1" },
      }),
    ),
    JSON.stringify({ ...terminalTarget, command: { messageId: "call-1" } }),
    "a command to show travels with its terminal",
  );
  for (const [command, why] of [
    [{}, "a command must be named by something"],
    [{ activityId: "" }, "a blank id must reject"],
    [{ activityId: "a", text: "rm" }, "unknown command keys must reject"],
    ["a", "a command must be an object"],
    [null, "an explicit null command must reject"],
  ] as const) {
    assertEqual(
      normalizeDetachedWindowTabTarget({ ...terminalTarget, command }),
      null,
      why,
    );
  }
  assertEqual(
    normalizeDetachedWindowTabTarget({
      kind: "chat",
      tabId: exactId,
      command: { activityId: "a" },
    }),
    null,
    "only a terminal has commands",
  );
  assertEqual(
    normalizeDetachedWindowTabTarget({ kind: "terminal", tabId: "\ud800" }),
    null,
    "malformed UTF-16 terminal ids must reject",
  );
});

runCase("window id collisions and mismatched updates preserve live ownership", () => {
  const registry = new DetachedWindowRegistry();
  const original = createWindow(29);
  const colliding = createWindow(29);
  assertEqual(
    registry.register(original.window, { terminal: ["term-original"] }),
    true,
    "the original window should register",
  );
  assertEqual(
    registry.register(colliding.window, { terminal: ["term-colliding"] }),
    false,
    "a live colliding window handle must not replace the original",
  );
  assertEqual(
    registry.updateOwnership(colliding.window, {
      terminal: ["term-colliding"],
    }),
    false,
    "a mismatched handle must not update ownership",
  );
  assertEqual(
    registry.findWindowHostingTab({
      kind: "terminal",
      tabId: "term-original",
    }),
    original.window,
    "rejected colliding operations must preserve original ownership",
  );
  assertEqual(
    registry.findWindowHostingTab({
      kind: "terminal",
      tabId: "term-colliding",
    }),
    null,
    "rejected colliding operations must not install new ownership",
  );
});

runCase("destroyed and unregistered windows cannot be reused", () => {
  const registry = new DetachedWindowRegistry();
  const destroyedWindow = createWindow(31);
  registry.register(destroyedWindow.window, {
    chat: ["chat-a"],
  });
  destroyedWindow.destroy();

  assertEqual(
    registry.getWindows().length,
    0,
    "destroyed windows should be pruned",
  );

  const closedWindow = createWindow(32);
  registry.register(closedWindow.window, {
    chat: ["chat-b"],
  });
  registry.unregister(closedWindow.window);
  assertEqual(
    registry.findWindowHostingTab({
      kind: "chat",
      tabId: "chat-b",
    }),
    null,
    "unregistered windows should not remain discoverable",
  );
});

runCase("a detached window's initial state is handed only to that window", () => {
  const registry = new DetachedWindowRegistry();
  const detached = createWindow(41);
  const other = createWindow(42);
  const unregistered = createWindow(43);
  registry.register(detached.window, { chat: ["chat-a"] });
  registry.register(other.window, {});
  const state = JSON.stringify({ layoutTree: "opaque to the main process" });

  assertEqual(
    registry.attachInitialState(unregistered.window, "token-a", state),
    false,
    "an unregistered window must not hold a state",
  );
  assertEqual(
    registry.attachInitialState(detached.window, "token-a", ""),
    false,
    "an empty state must reject",
  );
  assertEqual(
    registry.attachInitialState(detached.window, "  ", state),
    false,
    "a blank token must reject",
  );
  assertEqual(
    registry.attachInitialState(
      detached.window,
      "token-a",
      "x".repeat(DETACHED_WINDOW_INITIAL_STATE_MAX_LENGTH + 1),
    ),
    false,
    "an oversized state must reject",
  );
  assertEqual(
    registry.attachInitialState(detached.window, "token-a", state),
    true,
    "the created window should receive its state",
  );
  assertEqual(
    registry.attachInitialState(detached.window, "token-a", "{}"),
    false,
    "the initial state is set once",
  );

  assertEqual(
    registry.getInitialState(detached.window, "token-a"),
    state,
    "the window opened under the token should read its state",
  );
  assertEqual(
    registry.getInitialState(detached.window, "token-a"),
    state,
    "a reload of the window should read it again",
  );
  assertEqual(
    registry.getInitialState(detached.window, "token-b"),
    null,
    "another token must not read the state",
  );
  assertEqual(
    registry.getInitialState(other.window, "token-a"),
    null,
    "another window must not read the state",
  );
  assertEqual(
    registry.getInitialState(unregistered.window, "token-a"),
    null,
    "a window that is not a registered detached window reads nothing",
  );
  assertEqual(
    registry.updateOwnership(detached.window, { chat: ["chat-b"] }),
    true,
    "ownership updates should succeed",
  );
  assertEqual(
    registry.getInitialState(detached.window, "token-a"),
    state,
    "ownership updates keep the initial state",
  );

  // A snapshot the window could not keep itself replaces what it boots from.
  assertEqual(
    registry.replaceStoredState(detached.window, "token-b", "{\"other\":true}"),
    false,
    "another token must not replace the state",
  );
  assertEqual(
    registry.replaceStoredState(other.window, "token-a", "{\"other\":true}"),
    false,
    "another window must not replace the state",
  );
  assertEqual(
    registry.replaceStoredState(detached.window, "token-a", 42 as any),
    false,
    "an invalid state must not replace the state",
  );
  assertEqual(
    registry.getInitialState(detached.window, "token-a"),
    state,
    "refused replacements keep the state",
  );
  assertEqual(
    registry.replaceStoredState(detached.window, "token-a", "{\"latest\":true}"),
    true,
    "the window may replace its own state",
  );
  assertEqual(
    registry.getInitialState(detached.window, "token-a"),
    "{\"latest\":true}",
    "a reload boots from the latest replacement",
  );

  registry.unregister(detached.window);
  assertEqual(
    registry.getInitialState(detached.window, "token-a"),
    null,
    "a closed window's state is released",
  );
  assertEqual(
    normalizeDetachedWindowInitialState(42),
    null,
    "a non-string state must reject",
  );
});

runCase("a closing window returns the tabs it owns to its source window once", () => {
  const registry = new DetachedWindowRegistry();
  const handed = { chat: ["chat-a"], terminal: ["term-a"], filesystem: [], monitor: [] };

  // Closed before it reported anything: the tabs it was handed.
  const unbooted = createWindow(31);
  registry.register(unbooted.window, handed, "win-main");
  assertEqual(
    JSON.stringify(registry.takeOwnershipToReturn(unbooted.window)),
    JSON.stringify({ sourceClientId: "win-main", tabsByKind: handed }),
    "the tabs it was handed go back to its source window",
  );
  assertEqual(registry.takeOwnershipToReturn(unbooted.window), null, "only once");

  // Its renderer reported its tabs: the ones it last reported (tabs it moved
  // out are not returned; tabs moved in are).
  const booted = createWindow(32);
  registry.register(booted.window, handed, "win-main");
  registry.updateOwnership(booted.window, { chat: ["chat-a"], monitor: ["mon-b"] });
  assertEqual(
    JSON.stringify(registry.takeOwnershipToReturn(booted.window)),
    JSON.stringify({
      sourceClientId: "win-main",
      tabsByKind: { chat: ["chat-a"], terminal: [], filesystem: [], monitor: ["mon-b"] },
    }),
    "a booted window returns the tabs it last reported",
  );

  // A window that moved all its tabs out returns nothing visible.
  const emptied = createWindow(33);
  registry.register(emptied.window, handed, "win-main");
  registry.updateOwnership(emptied.window, {});
  assertEqual(
    JSON.stringify(registry.takeOwnershipToReturn(emptied.window)?.tabsByKind),
    JSON.stringify({ chat: [], terminal: [], filesystem: [], monitor: [] }),
    "an emptied window returns no tabs",
  );

  // A cascade close reclaims every window's tabs centrally.
  const cascaded = createWindow(34);
  registry.register(cascaded.window, handed, "win-main");
  registry.markOwnershipReclaimed(cascaded.window);
  assertEqual(registry.takeOwnershipToReturn(cascaded.window), null, "a cascade close is not handed back twice");

  // Without a known source window there is nobody to hand the tabs to.
  const sourceless = createWindow(35);
  registry.register(sourceless.window, handed);
  assertEqual(registry.takeOwnershipToReturn(sourceless.window), null, "no source window, no handback");

  assertEqual(
    registry.takeOwnershipToReturn(createWindow(36).window),
    null,
    "an unregistered window hands nothing back",
  );
});
