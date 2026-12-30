import { autorun, isObservable, isObservableArray, runInAction } from "mobx";
import { applyModelSettingsChange } from "@gyshell/shared";
import { AppStore } from "./AppStore";
import { ChatMediaStore } from "./ChatMediaStore";
import { ChatStore } from "./ChatStore";
import { describeTerminalAddress } from "../lib/terminalConnectionModel";
import {
  asComposableProfile,
  asGlobalProfile,
  withRoleModel,
} from "../lib/modelProfileModel";
import type { LayoutTree } from "../layout";
import {
  WINDOW_CONTEXT,
  WINDOWING_BROADCAST_CHANNEL,
  parseDetachedWindowState,
  type DetachedWindowState,
  buildDetachedLayoutTree,
} from "../lib/windowing";
import type { FileTransferTaskSnapshot } from "../lib/ipcTypes";

const assertCondition = (condition: unknown, message: string): void => {
  if (!condition) {
    throw new Error(message);
  }
};

const assertEqual = <T>(actual: T, expected: T, message: string): void => {
  if (actual !== expected) {
    throw new Error(
      `${message}. expected=${String(expected)} actual=${String(actual)}`,
    );
  }
};

const runCase = async (
  name: string,
  fn: () => Promise<void> | void,
): Promise<void> => {
  await fn();
  console.log(`PASS ${name}`);
};

/**
 * The model settings of one backend behind the settings IPC: `changeModels` applies one change to what is stored
 * when it runs, in the order the window sent them (IPC from one window arrives in order, and the main process
 * queues each change on arrival: AgentSettingProfileService.changeModelSettings); `get` returns a copy. There is no
 * whole-models `set`: a window that still wrote one would fail here. `writes` and `log` record each change sent;
 * `pause` lets a change wait a macrotask before it runs, so other clients' edits land between changes, and a change
 * waits for the promise `holdUntil` returns for it (if any) before it runs. `onAnnounce` stands for the backend's settings:updated broadcast: the listener gets a copy of the stored settings
 * after each change stored, before that change's IPC answer (AgentSettingProfileService.onModelSettingsChanged runs
 * inside the change), and whenever the test calls `announce` (another client's change, an Agent Setting operation).
 * `onStored` runs after a change is stored and announced, then the change's answer waits for `beforeAnswer`.
 * `refuse` refuses the changes it returns true for, and `failNextWritesAfterStoring` (or `failAfterStoring`, for
 * the changes it returns true for) stores the next changes and then answers each with an error, announcing nothing
 * (a step after the write failed). `get` takes its copy when called and, when `slowRead` returns true, answers a
 * macrotask later.
 */
const createModelSettingsBackend = (
  models: unknown,
  options: {
    pause?: () => boolean;
    holdUntil?: (change: any) => Promise<void> | undefined;
    onStored?: (change: any) => void;
    beforeAnswer?: () => Promise<void>;
    refuse?: (change: any) => boolean;
    failAfterStoring?: (change: any) => boolean;
    slowRead?: () => boolean;
  } = {},
) => {
  const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value));
  let stored: any = { models: clone(models) };
  let failingWrites = 0;
  let failingAfterStoring = 0;
  let queue: Promise<void> = Promise.resolve();
  const writes: any[] = [];
  const log: string[] = [];
  let listener: ((settings: any) => void) | null = null;
  const announce = () => listener?.(clone(stored));
  const macrotask = () => new Promise((resolve) => setTimeout(resolve, 0));
  const pause = async () => {
    if (options.pause?.()) await macrotask();
  };
  return {
    writes,
    log,
    stored: (): any => clone(stored),
    /** a write by another window or client */
    writeElsewhere: (change: (models: any) => any) => {
      stored = { ...stored, models: change(clone(stored.models)) };
    },
    failNextWrites: (count: number) => {
      failingWrites = count;
    },
    failNextWritesAfterStoring: (count: number) => {
      failingAfterStoring = count;
    },
    onAnnounce: (callback: (settings: any) => void) => {
      listener = callback;
    },
    announce,
    ipc: {
      get: async () => {
        const copy = clone(stored);
        if (options.slowRead?.()) await macrotask();
        return copy;
      },
      changeModels: (change: any): Promise<void> => {
        // the window's API copies the change when it is sent, with the structured clone Electron uses: an observable
        // object (a MobX proxy) cannot be cloned, so a change still holding one is never sent. Here the copy throws
        // at once, as the context bridge's copy may; a failure inside Electron's invoke rejects, which the store
        // handles as a refusal
        const sent = structuredClone(change);
        log.push(String(sent.type));
        const run = queue.then(async () => {
          await pause();
          await options.holdUntil?.(sent);
          if (failingWrites > 0) {
            failingWrites -= 1;
            throw new Error("settings write failed");
          }
          if (options.refuse?.(sent)) throw new Error("refused by the backend");
          writes.push(sent);
          stored = { ...stored, models: applyModelSettingsChange(stored.models, sent) };
          if (failingAfterStoring > 0 || options.failAfterStoring?.(sent)) {
            failingAfterStoring = Math.max(0, failingAfterStoring - 1);
            throw new Error("failed after the write");
          }
          announce();
          options.onStored?.(sent);
          await options.beforeAnswer?.();
        });
        queue = run.then(
          () => undefined,
          () => undefined,
        );
        return run;
      },
    },
  };
};

const createStorage = (state: Map<string, string>) => ({
  getItem(key: string) {
    return state.has(key) ? state.get(key)! : null;
  },
  setItem(key: string, value: string) {
    state.set(key, value);
  },
  removeItem(key: string) {
    state.delete(key);
  },
});

const buildPersistedTree = (options?: {
  focusedPanelId?: string;
}): LayoutTree => ({
  schemaVersion: 2,
  root: {
    type: "split",
    id: "root",
    direction: "horizontal",
    children: [
      {
        type: "panel",
        id: "node-chat-a",
        panel: { id: "panel-chat-a", kind: "chat" },
      },
      {
        type: "panel",
        id: "node-chat-b",
        panel: { id: "panel-chat-b", kind: "chat" },
      },
      {
        type: "panel",
        id: "node-terminal",
        panel: { id: "panel-terminal", kind: "terminal" },
      },
    ],
    sizes: [34, 33, 33],
  },
  focusedPanelId: options?.focusedPanelId || "panel-chat-b",
  panelTabs: {
    "panel-chat-a": {
      tabIds: ["chat-a"],
      activeTabId: "chat-a",
    },
    "panel-chat-b": {
      tabIds: ["chat-b", "chat-c"],
      activeTabId: "chat-c",
    },
    "panel-terminal": {
      tabIds: ["term-a"],
      activeTabId: "term-a",
    },
  },
});

const buildFileTransferTask = (
  overrides: Partial<FileTransferTaskSnapshot> & { id: string },
): FileTransferTaskSnapshot => ({
  id: overrides.id,
  origin: overrides.origin || "user",
  mode: overrides.mode || "copy",
  sourceTerminalId: overrides.sourceTerminalId || "source-terminal",
  sourceTerminalName: overrides.sourceTerminalName || "Source",
  sourceMachineIdentity: overrides.sourceMachineIdentity || "local://source",
  sourcePaths: overrides.sourcePaths || ["/src/report.txt"],
  targetTerminalId: overrides.targetTerminalId || "target-terminal",
  targetTerminalName: overrides.targetTerminalName || "Target",
  targetMachineIdentity: overrides.targetMachineIdentity || "ssh://target:22",
  targetDirPath: overrides.targetDirPath || "/dst",
  itemNames: overrides.itemNames || ["report.txt"],
  conflictStrategy: overrides.conflictStrategy || "rename",
  status: overrides.status || "queued",
  bytesDone: overrides.bytesDone || 0,
  totalBytes: overrides.totalBytes || 10,
  transferredFiles: overrides.transferredFiles || 0,
  totalFiles: overrides.totalFiles || 1,
  percent: overrides.percent || 0,
  message: overrides.message ?? null,
  errorMessage: overrides.errorMessage ?? null,
  cancelRequested: overrides.cancelRequested || false,
  createdAt: overrides.createdAt || 1,
  updatedAt: overrides.updatedAt || 1,
  startedAt: overrides.startedAt,
  completedAt: overrides.completedAt,
  sessionId: overrides.sessionId,
  agentRunId: overrides.agentRunId,
  toolMessageId: overrides.toolMessageId,
});

const installBootstrapWindowMock = (
  layoutTree: LayoutTree,
  options?: {
    allChatHistory?: Array<{ id: string; title?: string }>;
    uiMessagesBySessionId?: Record<string, any[]>;
    getUiMessages?: (sessionId: string) => Promise<any[]>;
    getSessionSnapshot?: (sessionId: string) => Promise<any>;
    runtimeSnapshotsBySessionId?: Record<string, any>;
    onUiUpdateRegister?: (callback: (action: any) => void) => void;
    onSettingsUpdatedRegister?: (callback: (settings: any) => void) => void;
    onCommandPolicyListsUpdatedRegister?: (
      callback: (lists: any) => void,
    ) => void;
    onMemoryUpdatedRegister?: (callback: (snapshot: any) => void) => void;
    loadChatSessionCalls?: string[];
    terminalListPayload?: { terminals: any[] };
    isGyllMissing?: () => boolean;
    onGyllCommandChangedRegister?: (callback: () => void) => void;
  },
): void => {
  const versionPayload = {
    status: "up-to-date",
    currentVersion: "1.0.0",
    latestVersion: "1.0.0",
  };

  (globalThis as unknown as { document: unknown }).document = {
    documentElement: {
      style: {
        setProperty: () => {},
      },
    },
  };
  (globalThis as unknown as { window: unknown }).window = {
    gyshell: {
      windowing: noChatDrafts,
      historyMigration: {
        getState: async () => ({
          status: "done",
          ready: true,
          active: false,
          blocking: false,
          detectedLegacy: false,
          phase: "done",
          title: "History storage ready",
          message: "History storage is ready.",
          completedUnits: 1,
          totalUnits: 1,
          percent: 100,
        }),
        waitUntilSettled: async () => ({
          status: "done",
          ready: true,
          active: false,
          blocking: false,
          detectedLegacy: false,
          phase: "done",
          title: "History storage ready",
          message: "History storage is ready.",
          completedUnits: 1,
          totalUnits: 1,
          percent: 100,
        }),
        onStateChanged: () => () => {},
      },
      settings: {
        get: async () => ({
          themeId: "gyshell-dark",
          language: "en",
          layout: {
            v2: layoutTree,
          },
        }),
        set: async () => {},
        getCommandPolicyLists: async () => ({
          allowlist: [],
          denylist: [],
          asklist: [],
        }),
        onUpdated: (callback: (settings: any) => void) => {
          options?.onSettingsUpdatedRegister?.(callback);
          return () => {};
        },
        onCommandPolicyListsUpdated: (callback: (lists: any) => void) => {
          options?.onCommandPolicyListsUpdatedRegister?.(callback);
          return () => {};
        },
        setWsGatewayConfig: async (ws: {
          access: string;
          port: number;
          allowedCidrs?: string[];
        }) => ws,
      },
      mobileWeb: {
        getStatus: async () => ({ running: false }),
        start: async () => ({ running: true }),
        stop: async () => ({ ok: true }),
        setPort: async () => ({ ok: true }),
      },
      uiSettings: {
        get: async () => ({}),
      },
      themes: {
        getCustom: async () => [],
      },
      agent: {
        onUiUpdate: (callback: (action: any) => void) => {
          options?.onUiUpdateRegister?.(callback);
        },
        getAllChatHistory: async () => options?.allChatHistory || [],
        getUiMessages: async (sessionId: string) => {
          if (options?.getUiMessages) {
            return await options.getUiMessages(sessionId);
          }
          return options?.uiMessagesBySessionId?.[sessionId] || [];
        },
        getSessionSnapshot: async (sessionId: string) => {
          if (options?.getSessionSnapshot) {
            return await options.getSessionSnapshot(sessionId);
          }
          return (
            options?.runtimeSnapshotsBySessionId?.[sessionId] || {
              id: sessionId,
              isBusy: false,
              lockedProfileId: null,
            }
          );
        },
        loadChatSession: async (sessionId: string) => {
          options?.loadChatSessionCalls?.push(sessionId);
          return null;
        },
      },
      terminal: {
        onExit: () => {},
        onTabsUpdated: () => {},
        list: async () =>
          options?.terminalListPayload || {
            terminals: [
              {
                id: "term-a",
                title: "Local",
                type: "local",
                cols: 80,
                rows: 24,
                runtimeState: "ready",
              },
            ],
          },
      },
      filesystem: {
        listTransfers: async () => [],
        onTransferTaskUpdated: () => () => {},
        onTransferTaskRemoved: () => () => {},
        startTransfer: async (input: any) => ({
          id: input.transferId || "transfer-test",
          origin: input.origin || "user",
          mode: input.mode || "copy",
          sourceTerminalId: input.sourceTerminalId,
          sourceTerminalName: "Source",
          sourceMachineIdentity: "local://source",
          sourcePaths: input.sourcePaths || [],
          targetTerminalId: input.targetTerminalId,
          targetTerminalName: "Target",
          targetMachineIdentity: "ssh://target:22",
          targetDirPath: input.targetDirPath,
          itemNames: [],
          conflictStrategy: input.conflictStrategy || "rename",
          status: "queued",
          bytesDone: 0,
          totalBytes: 0,
          transferredFiles: 0,
          totalFiles: 0,
          percent: 0,
          message: null,
          errorMessage: null,
          cancelRequested: false,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        }),
        cancelTransferTask: async () => null,
      },
      monitor: {
        start: async () => ({ ok: true }),
        stop: async () => ({ ok: true }),
        subscribe: async () => ({ ok: true }),
        unsubscribe: async () => ({ ok: true }),
        snapshot: async () => null,
        isMonitoring: async () => ({ monitoring: false }),
        onSnapshot: () => () => {},
      },
      tools: {
        getMcp: async () => [],
        getBuiltIn: async () => [],
        onMcpUpdated: () => {},
        onBuiltInUpdated: () => {},
      },
      skills: {
        getAll: async () => [],
        getEnabled: async () => [],
        onUpdated: () => {},
      },
      memory: {
        get: async () => ({
          filePath: "",
          content: "",
        }),
        onUpdated: (callback: (snapshot: any) => void) => {
          options?.onMemoryUpdatedRegister?.(callback);
          return () => {};
        },
      },
      accessTokens: {
        list: async () => [],
      },
      gyllSkill: {
        getState: async () => ({
          status: "missing",
          version: "3.2.0",
          path: "",
          isCommandMissing: options?.isGyllMissing?.() ?? false,
          shouldOffer: true,
        }),
        onCommandChanged: (callback: () => void) => {
          options?.onGyllCommandChangedRegister?.(callback);
          return () => {};
        },
      },
      version: {
        getState: async () => versionPayload,
        check: async () => versionPayload,
      },
    },
  };
};

/**
 * The main process side of the detached-window handoff, on the mocked window: it holds `state` (when given; a string
 * is sent as is) and the tabs the window owns for the window opened under `token`, and records whether the renderer
 * closed itself.
 */
/** The windowing calls of a window whose chats come without drafts. */
const noChatDrafts = {
  onChatDraftsLeft: () => () => {},
  collectChatDrafts: async () => [],
  leaveChatDrafts: async () => {},
};

const installDetachedWindowHandoff = (
  token: string,
  state: DetachedWindowState | string | null,
): { closeCalls: () => number } => {
  let closeCalls = 0;
  const mockedWindow = (globalThis as any).window;
  mockedWindow.gyshell.windowing = {
    ...noChatDrafts,
    getInitialState: async (requestedToken: string) =>
      state !== null && requestedToken === token
        ? typeof state === "string"
          ? state
          : JSON.stringify(state)
        : null,
  };
  mockedWindow.close = () => {
    closeCalls += 1;
  };
  return { closeCalls: () => closeCalls };
};

const run = async (): Promise<void> => {
  await runCase(
    "terminal view mode is one persisted setting (Classic/Block)",
    async () => {
      const originalWindow = (globalThis as any).window;
      const writes: any[] = [];
      try {
        (globalThis as any).window = {
          gyshell: {
            uiSettings: {
              set: async (patch: unknown) => {
                writes.push(JSON.parse(JSON.stringify(patch)));
              },
            },
          },
        };
        const store = new AppStore();
        assertEqual(store.terminalViewMode, "classic", "no settings yet: Classic");

        store.settings = {
          terminal: { fontSize: 14, viewMode: "classic" },
        } as any;
        const seen: string[] = [];
        const dispose = autorun(() => seen.push(store.terminalViewMode));

        store.setTerminalViewMode("block");
        assertEqual(store.terminalViewMode, "block", "switch to Block applies");
        assertEqual(writes.length, 1, "switch is persisted once");
        assertEqual(
          writes[0].terminal.viewMode,
          "block",
          "persisted as terminal.viewMode=block",
        );
        assertEqual(
          writes[0].terminal.fontSize,
          14,
          "other terminal settings are kept",
        );
        store.setTerminalViewMode("block");
        assertEqual(writes.length, 1, "same mode again writes nothing");
        assertEqual(
          JSON.stringify(seen),
          JSON.stringify(["classic", "block"]),
          "views re-render on change",
        );
        dispose();

        // A restart reads the persisted value back.
        const restarted = new AppStore();
        restarted.settings = { terminal: writes[0].terminal } as any;
        assertEqual(restarted.terminalViewMode, "block", "restart keeps Block");
        restarted.setTerminalViewMode("classic");
        assertEqual(
          writes[1]?.terminal.viewMode,
          "classic",
          "switch back persists Classic",
        );
      } finally {
        (globalThis as any).window = originalWindow;
      }
    },
  );

  await runCase(
    "saving a model writes it as edited, with its API type and capability switches, and sends nothing to the model",
    async () => {
      const originalWindow = (globalThis as any).window;
      const stored = {
        id: "m1",
        name: "Claude",
        model: "claude-x",
        apiKey: "k",
        maxTokens: 200000,
        apiType: "anthropic-messages",
        capabilities: { imageInput: "forbidden", midHistorySystem: "forbidden" },
      };
      const backend = createModelSettingsBackend({
        items: [stored],
        profiles: [{ id: "p", name: "P", globalModelId: "m1" }],
      });
      const writes = backend.writes;
      const modelApiReads: string[] = [];
      const json = (value: unknown) => JSON.stringify(value);
      try {
        (globalThis as any).window = {
          gyshell: {
            // the window has no model API any more; a read of it is recorded and fails the save
            get models() {
              modelApiReads.push("models");
              throw new Error("window.gyshell.models was read");
            },
            settings: backend.ipc,
          },
        };
        const store = new AppStore();
        store.settings = {
          models: { items: [stored], profiles: [{ id: "p", name: "P", globalModelId: "m1" }] },
        } as any;
        const savedItem = (index: number) => writes[index].model;

        // Image switched back to Auto: only that switch goes; the API type and the other switch stay
        await store.saveModel({ ...stored, capabilities: { midHistorySystem: "forbidden" } } as any);
        assertEqual(writes.length, 1, "one write");
        assertEqual(writes[0].type, "upsertModel", "one model is saved");
        assertEqual(json(savedItem(0).capabilities), json({ midHistorySystem: "forbidden" }), "settings get the edited switches");
        assertEqual(savedItem(0).apiType, "anthropic-messages", "the API type is kept");
        assertEqual(json(backend.stored().models.profiles), json([{ id: "p", name: "P", globalModelId: "m1" }]), "profiles untouched");
        assertEqual(
          json((store.settings as any).models.items[0].capabilities),
          json({ midHistorySystem: "forbidden" }),
          "the store shows what was saved",
        );
        for (const key of ["profile", "structuredOutputMode", "supportsStructuredOutput", "supportsObjectToolChoice"]) {
          assertCondition(!(key in savedItem(0)), `no ${key} is written`);
        }

        // every switch on Auto: the field is omitted, not stored empty
        for (const capabilities of [undefined, {}, { imageInput: "yes" }, null]) {
          await store.saveModel({ ...stored, capabilities } as any);
          assertCondition(
            !("capabilities" in savedItem(writes.length - 1)),
            `settings: no switches key for ${json(capabilities)}`,
          );
        }

        // invalid states and removed switch names (sampling: GyShell sends no temperature of its own) are dropped,
        // valid switches kept
        await store.saveModel({
          ...stored,
          apiType: "openai-chat",
          capabilities: {
            sampling: "forbidden",
            midHistorySystem: "forbidden",
            imageInput: "maybe",
            forcedToolChoice: "allowed",
            structuredJsonSchema: "allowed",
            thinking: "required",
            nativeReasoningReplay: "allowed",
          },
        } as any);
        const last = savedItem(writes.length - 1);
        assertEqual(
          json(last.capabilities),
          json({ midHistorySystem: "forbidden", nativeReasoningReplay: "allowed" }),
          "only valid switches are saved",
        );
        assertEqual(last.apiType, "openai-chat", "a changed API type is saved");
        assertEqual(backend.stored().models.items.length, 1, "the model is replaced, not duplicated");
        assertEqual(writes.length, 6, "each save is written once");
        assertEqual(modelApiReads.length, 0, "no save reads the model API");
      } finally {
        (globalThis as any).window = originalWindow;
      }
    },
  );

  await runCase(
    "model settings writes never undo each other: the newest save of a model wins; sibling, profile and other-window edits are kept",
    async () => {
      const originalWindow = (globalThis as any).window;
      const model = (id: string, name: string) => ({
        id,
        name,
        model: `${name}-model`,
        apiKey: `key-${id}`,
        baseUrl: `https://${name}.example.invalid/v1`,
        maxTokens: 1000,
        apiType: "openai-chat",
      });
      const initial = () => ({
        items: [model("m1", "m1-v0"), model("m2", "m2-v0")],
        profiles: [{ id: "p1", name: "Profile old", globalModelId: "m1" }],
        activeProfileId: "p1",
      });
      const names = (list: Array<{ name: string }>) =>
        JSON.stringify(list.map((entry) => entry.name));
      const setup = () => {
        const backend = createModelSettingsBackend(initial(), { pause: () => true });
        const uiWrites: any[] = [];
        (globalThis as any).window = {
          gyshell: {
            settings: backend.ipc,
            uiSettings: {
              set: async (patch: unknown) => {
                uiWrites.push(JSON.parse(JSON.stringify(patch)));
              },
            },
          },
        };
        const store = new AppStore();
        store.settings = { models: initial() } as any;
        const stored = (id: string) =>
          backend.stored().models.items.find((item: any) => item.id === id);
        const shown = (id: string) =>
          (store.settings as any).models.items.find((item: any) => item.id === id);
        return { backend, store, stored, shown, uiWrites };
      };
      try {
        // control: one save writes the model once and keeps the rest
        {
          const { backend, store, stored } = setup();
          await store.saveModel(model("m1", "m1-v1") as any);
          assertEqual(backend.writes.length, 1, "control: one write");
          assertEqual(stored("m1").name, "m1-v1", "control: the save is stored");
          assertEqual(stored("m2").name, "m2-v0", "control: the other model is kept");
        }

        // the same model saved twice before the first write ran: both are written in order, the newer one stays
        {
          const { backend, store, stored, shown } = setup();
          const older = store.saveModel(model("m1", "m1-v1") as any);
          const newer = store.saveModel(model("m1", "m1-v2") as any);
          assertEqual(shown("m1").name, "m1-v2", "the window shows the newer save at once");
          await Promise.all([older, newer]);
          assertEqual(
            backend.writes.map((write) => write.model.name).join(","),
            "m1-v1,m1-v2",
            "both saves are written, in the order made",
          );
          assertEqual(stored("m1").name, "m1-v2", "the newer save is stored");
          assertEqual(stored("m1").baseUrl, "https://m1-v2.example.invalid/v1", "with its endpoint");
          assertEqual(shown("m1").name, "m1-v2", "the window shows the newer save");
          assertEqual(stored("m2").name, "m2-v0", "the other model is kept");
        }

        // while one save waits in the settings queue: a save of another model, profile edits, a new active
        // profile, another window's write
        {
          const { backend, store, stored, shown } = setup();
          const slow = store.saveModel(model("m1", "m1-v1") as any);
          const fast = store.saveModel(model("m2", "m2-v1") as any);
          const profileEdits = Promise.all([
            store.saveProfile({ id: "p1", name: "Profile new", globalModelId: "m1" } as any),
            store.saveProfile({ id: "p2", name: "Second", globalModelId: "m2" } as any),
            store.setActiveProfile("p2"),
          ]);
          backend.writeElsewhere((models) => ({
            ...models,
            items: [...models.items, model("m3", "m3-v0")],
          }));
          await Promise.all([slow, fast, profileEdits]);
          const final = backend.stored().models;
          assertEqual(stored("m1").name, "m1-v1", "the first save is stored");
          assertEqual(stored("m2").name, "m2-v1", "the save of another model is kept");
          assertEqual(stored("m3")?.name, "m3-v0", "another window's model is kept");
          assertEqual(names(final.profiles), names([{ name: "Profile new" }, { name: "Second" }]), "profile edits are kept");
          assertEqual(final.activeProfileId, "p2", "the new active profile is kept");
          assertEqual(shown("m1").name, "m1-v1", "the window shows the first save");
          assertEqual(shown("m2").name, "m2-v1", "and the other save");
          assertEqual((store.settings as any).models.activeProfileId, "p2", "and the active profile");
        }

        // a delete after a save wins; a save started after the delete adds the model again
        {
          const { backend, store, stored, shown } = setup();
          const save = store.saveModel(model("m1", "m1-v1") as any);
          const remove = store.deleteModel("m1");
          await Promise.all([save, remove]);
          assertEqual(stored("m1"), undefined, "the deleted model stays deleted");
          assertEqual(shown("m1"), undefined, "and is not shown");
          assertEqual(
            backend.writes.map((write) => write.type).join(","),
            "upsertModel,removeModel",
            "the save and the delete are written in the order made",
          );
          await store.saveModel(model("m1", "m1-v3") as any);
          assertEqual(stored("m1")?.name, "m1-v3", "a later save adds it again");
        }

        // deleting the active profile makes the first one left active, from what is stored
        {
          const { backend, store, uiWrites } = setup();
          const save = store.saveModel(model("m1", "m1-v1") as any);
          backend.writeElsewhere((models) => ({
            ...models,
            profiles: [...models.profiles, { id: "p9", name: "Elsewhere", globalModelId: "m2" }],
          }));
          await store.deleteProfile("p1");
          await save;
          const final = backend.stored().models;
          assertEqual(names(final.profiles), names([{ name: "Elsewhere" }]), "the profile is deleted, another window's kept");
          assertEqual(final.activeProfileId, "p9", "the first profile left is active");
          assertEqual(final.items[0].name, "m1-v1", "the save before the delete is kept");
          assertEqual(uiWrites.length, 1, "the command draft profile is written once");
        }

        // each edit is sent as the change it is, once, in the order it was made
        {
          const { backend, store } = setup();
          await Promise.all(
            ["a", "b", "c", "d"].map((name) =>
              store.saveProfile({ id: "p1", name, globalModelId: "m1" } as any),
            ),
          );
          assertEqual(
            backend.writes.map((write) => `${write.type}:${write.profile.name}`).join(","),
            "upsertProfile:a,upsertProfile:b,upsertProfile:c,upsertProfile:d",
            "each edit is sent once, as the change it is, in the order made",
          );
          assertEqual(backend.stored().models.profiles[0].name, "d", "the last edit is stored");
          assertEqual((store.settings as any).models.profiles[0].name, "d", "and shown");
        }

        // a failed write rejects for its own change only; the writes after it still run
        {
          const { backend, store } = setup();
          backend.failNextWrites(1);
          const failed = store.saveProfile({ id: "p1", name: "lost", globalModelId: "m1" } as any);
          const next = store.saveProfile({ id: "p2", name: "kept", globalModelId: "m2" } as any);
          let message = "";
          await failed.catch((error: Error) => {
            message = error.message;
          });
          await next;
          assertEqual(message, "settings write failed", "the failed write is reported to its caller");
          assertEqual(
            names(backend.stored().models.profiles),
            names([{ name: "Profile old" }, { name: "kept" }]),
            "the next write runs from what is stored",
          );
        }

        // a failed model save rejects to the editor; the save after it still runs
        {
          const { backend, store, stored } = setup();
          backend.failNextWrites(1);
          const failed = store.saveModel(model("m1", "m1-lost") as any);
          const next = store.saveModel(model("m2", "m2-kept") as any);
          let message = "";
          await failed.catch((error: Error) => {
            message = error.message;
          });
          await next;
          assertEqual(message, "settings write failed", "the failed model save is reported to the editor");
          assertEqual(stored("m1").name, "m1-v0", "the failed save changed nothing stored");
          assertEqual(stored("m2").name, "m2-kept", "the next save runs");
        }
      } finally {
        (globalThis as any).window = originalWindow;
      }
    },
  );

  await runCase(
    "property: seeded interleavings of model saves, deletes, profile edits and other-window writes keep the newest edit of everything (300 schedules)",
    async () => {
      const originalWindow = (globalThis as any).window;
      const seed0 = 0x18c0ffee;
      let seed = seed0;
      const random = () => {
        seed = (seed + 0x6d2b79f5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
      const model = (id: string, name: string) => ({
        id,
        name,
        model: `${name}-model`,
        apiKey: `key-${id}`,
        baseUrl: `https://${name}.example.invalid/v1`,
        maxTokens: 1000,
        apiType: "openai-chat",
      });
      const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
      // coverage: edits started while an earlier edit of this window was still waiting to be written
      let overlappingEdits = 0;
      try {
        for (let schedule = 0; schedule < 300; schedule += 1) {
          const initial = {
            items: [model("m1", "m1-v0"), model("m2", "m2-v0")],
            profiles: [{ id: "p1", name: "P-start", globalModelId: "m1" }],
            activeProfileId: "p1",
          };
          const backend = createModelSettingsBackend(initial, { pause: () => random() < 0.5 });
          (globalThis as any).window = {
            gyshell: { settings: backend.ipc },
          };
          const store = new AppStore();
          store.settings = { models: JSON.parse(JSON.stringify(initial)) } as any;
          // the newest edit started for each model: a save or a delete
          const newest = new Map<string, string | "deleted">();
          const elsewhere: string[] = [];
          const running: Promise<void>[] = [];
          let pending = 0;
          let edits = 0;
          const track = (edit: Promise<void>) => {
            if (pending > 0) overlappingEdits += 1;
            pending += 1;
            edits += 1;
            running.push(
              edit.finally(() => {
                pending -= 1;
              }),
            );
          };
          let profileName = "P-start";
          const steps = 6 + Math.floor(random() * 10);
          for (let step = 1; step <= steps; step += 1) {
            const kind = random();
            const id = random() < 0.5 ? "m1" : "m2";
            if (kind < 0.45) {
              const name = `${id}-v${step}`;
              newest.set(id, name);
              track(store.saveModel(model(id, name) as any));
            } else if (kind < 0.55) {
              newest.set(id, "deleted");
              track(store.deleteModel(id));
            } else if (kind < 0.75) {
              profileName = `P-${step}`;
              track(store.saveProfile({ id: "p1", name: profileName, globalModelId: "m1" } as any));
            } else {
              const other = `x${step}`;
              elsewhere.push(other);
              backend.writeElsewhere((models) => ({
                ...models,
                items: [...models.items, model(other, other)],
              }));
            }
            if (random() < 0.5) await tick();
          }
          await Promise.all(running);

          const label = `seed=${seed0} schedule=${schedule}`;
          assertEqual(backend.writes.length, edits, `${label}: every edit is written once`);
          const final = backend.stored().models;
          for (const id of ["m1", "m2"]) {
            const expected = newest.get(id);
            const storedItem = final.items.find((item: any) => item.id === id);
            const shownItem = (store.settings as any).models.items.find((item: any) => item.id === id);
            if (expected === "deleted") {
              assertEqual(storedItem, undefined, `${label}: ${id} deleted last stays deleted`);
              assertEqual(shownItem, undefined, `${label}: ${id} deleted last is not shown`);
              continue;
            }
            const name = expected ?? `${id}-v0`;
            assertEqual(storedItem?.name, name, `${label}: ${id} is its newest save`);
            assertEqual(shownItem?.name, name, `${label}: ${id} shown is its newest save`);
          }
          for (const other of elsewhere) {
            assertCondition(
              final.items.some((item: any) => item.id === other),
              `${label}: another window's ${other} is kept`,
            );
          }
          assertEqual(final.profiles[0].name, profileName, `${label}: the newest profile edit is stored`);
          assertEqual(
            (store.settings as any).models.profiles[0].name,
            profileName,
            `${label}: the newest profile edit is shown`,
          );
        }
        assertCondition(overlappingEdits > 0, `some edits start while an earlier one waits (${overlappingEdits})`);
      } finally {
        (globalThis as any).window = originalWindow;
      }
    },
  );

  await runCase(
    "a copy of the settings the backend sends while this window's model changes wait shows them on top of it; a refused change is shown no more",
    async () => {
      const originalWindow = (globalThis as any).window;
      const json = (value: unknown) => JSON.stringify(value);
      const model = (id: string, name: string) => ({
        id,
        name,
        model: `${name}-model`,
        apiKey: `key-${id}`,
        maxTokens: 1000,
        apiType: "openai-chat",
        // levels for every effort the cases choose (a role whose model has none is refused)
        reasoning: { efforts: { off: "none", low: "low", high: "high" }, defaultEffort: "low" },
      });
      const initial = () => ({
        items: [model("m1", "m1-v0"), model("m2", "m2-v0")],
        profiles: [
          { id: "p1", name: "P-start", globalModelId: "m1" },
          { id: "c", name: "C", kind: "composable", globalModelId: "m1", efforts: { main: "low" } },
        ],
        activeProfileId: "p1",
      });
      const macrotask = () => new Promise((resolve) => setTimeout(resolve, 0));
      const setup = (
        options: NonNullable<Parameters<typeof createModelSettingsBackend>[1]> & { announced?: boolean } = {},
      ) => {
        const backend = createModelSettingsBackend(initial(), options);
        (globalThis as any).window = { gyshell: { settings: backend.ipc } };
        const store = new AppStore();
        store.settings = { models: initial() } as any;
        // the backend's settings:updated broadcast, as the window's listener applies it (bootstrap)
        if (options.announced !== false) {
          backend.onAnnounce((settings) => runInAction(() => (store as any).applyBackendSettingsBroadcast(settings)));
        }
        const shown = () => (store.settings as any).models;
        const shownModel = (id: string) => shown().items.find((item: any) => item.id === id);
        const shownProfile = (id: string) => shown().profiles.find((profile: any) => profile.id === id);
        const showsStored = (label: string) =>
          assertEqual(json(shown()), json(backend.stored().models), `${label}: the window shows what is stored`);
        return { backend, store, shownModel, shownProfile, showsStored };
      };
      try {
        // another client's change, broadcast while this window's save waits in the settings queue
        {
          const { backend, store, shownModel, showsStored } = setup({ pause: () => true });
          const save = store.saveModel(model("m1", "m1-v1") as any);
          backend.writeElsewhere((models) => ({ ...models, items: [...models.items, model("m3", "m3-v0")] }));
          backend.announce();
          assertEqual(shownModel("m1").name, "m1-v1", "the waiting save is still shown");
          assertEqual(shownModel("m3")?.name, "m3-v0", "with the other client's model");
          await save;
          assertEqual(shownModel("m1").name, "m1-v1", "the stored save is shown");
          showsStored("other client");
        }
        // two effort choices in a row: the copy stored after the first does not show it again over the second
        {
          const { store, shownProfile, showsStored } = setup({ pause: () => true });
          const first = store.setProfileEffort("c", "main", "high");
          const second = store.setProfileEffort("c", "main", "off");
          await first;
          assertEqual(shownProfile("c").efforts.main, "off", "the newer choice stays shown while it waits");
          await second;
          assertEqual(shownProfile("c").efforts.main, "off", "and once stored");
          showsStored("two efforts");
        }
        // a change the backend refuses is shown no more; the change after it still is, with or without broadcasts
        for (const announced of [true, false]) {
          const { backend, store, shownProfile, shownModel, showsStored } = setup({ pause: () => true, announced });
          const label = announced ? "with broadcasts" : "without broadcasts";
          backend.failNextWrites(1);
          const failed = store.saveProfile({ id: "p1", name: "lost", globalModelId: "m1" } as any);
          const next = store.saveModel(model("m2", "m2-v1") as any);
          assertEqual(shownProfile("p1").name, "lost", `${label}: shown at once, like every change`);
          let message = "";
          await failed.catch((error: Error) => {
            message = error.message;
          });
          assertEqual(message, "settings write failed", `${label}: the failure is reported to its caller`);
          assertEqual(shownProfile("p1").name, "P-start", `${label}: the refused change is shown no more`);
          assertEqual(shownModel("m2").name, "m2-v1", `${label}: the change after it still is`);
          await next;
          showsStored(label);
        }
        // another client's newer save of the same model, stored and broadcast before this window's save is answered:
        // the newer one is shown, not this window's save again
        {
          let stores = 0;
          const context = setup({
            onStored: () => {
              stores += 1;
              if (stores !== 1) return;
              context.backend.writeElsewhere((models) => ({
                ...models,
                items: models.items.map((item: any) => (item.id === "m1" ? model("m1", "m1-elsewhere") : item)),
              }));
              context.backend.announce();
            },
          });
          await context.store.saveModel(model("m1", "m1-v1") as any);
          assertEqual(context.backend.stored().models.items[0].name, "m1-elsewhere", "precondition: stored last");
          assertEqual(context.shownModel("m1").name, "m1-elsewhere", "the newer save is shown");
          context.showsStored("newer save elsewhere");
        }
        // a copy the window reads itself (skills loaded) while a save waits: the save is still shown over it, and once
        // stored, also by a window not listening to broadcasts (a read is no broadcast: it does not show the save)
        for (const announced of [true, false]) {
          const label = announced ? "with broadcasts" : "without broadcasts";
          const { backend, store, shownModel, showsStored } = setup({ pause: () => true, announced });
          (globalThis as any).window.gyshell = {
            ...(globalThis as any).window.gyshell,
            uiSettings: { get: async () => ({}) },
            skills: { getAll: async () => [], getEnabled: async () => [] },
          };
          const save = store.saveModel(model("m1", "m1-v1") as any);
          await store.loadSkills();
          assertEqual(backend.writes.length, 0, `${label}: precondition: the copy was read before the save ran`);
          assertEqual(shownModel("m1").name, "m1-v1", `${label}: the waiting save is shown over the copy read`);
          await save;
          assertEqual(shownModel("m1").name, "m1-v1", `${label}: the stored save is shown`);
          showsStored(`${label}: copy read`);
        }
        // a slow read sent before a change and answered after it was stored and answered: the read does not show the
        // models from before the change
        for (const announced of [true, false]) {
          const label = announced ? "with broadcasts" : "without broadcasts";
          const { store, showsStored } = setup({ announced });
          const shown = () => (store.settings as any).models;
          let releaseReload!: () => void;
          const reloadWaits = new Promise<void>((resolve) => {
            releaseReload = resolve;
          });
          (globalThis as any).window.gyshell = {
            ...(globalThis as any).window.gyshell,
            uiSettings: { get: async () => ({}) },
            skills: {
              reload: async () => {
                await reloadWaits;
                return [];
              },
              getEnabled: async () => [],
            },
          };
          const reload = store.reloadSkills();
          await store.setActiveProfile("c");
          assertEqual(shown().activeProfileId, "c", `${label}: the stored choice is shown`);
          releaseReload();
          await reload;
          assertEqual(shown().activeProfileId, "c", `${label}: the read answered after it does not undo it`);
          showsStored(`${label}: slow read`);
        }
        // a change the backend stores and then answers with an error (a step after the write failed), announcing
        // nothing for it: the settings read again after the failure show it as stored, in a window listening to
        // broadcasts or not
        for (const announced of [true, false]) {
          const label = announced ? "listening to broadcasts" : "not listening to broadcasts";
          const { backend, store, shownModel, showsStored } = setup({ announced });
          backend.failNextWritesAfterStoring(1);
          let message = "";
          await store.saveModel(model("m1", "m1-v1") as any).catch((error: Error) => {
            message = error.message;
          });
          assertEqual(message, "failed after the write", `${label}: the failure is reported to its caller`);
          assertEqual(backend.stored().models.items[0].name, "m1-v1", `${label}: precondition: stored`);
          await new Promise((resolve) => setTimeout(resolve, 0));
          assertEqual(shownModel("m1").name, "m1-v1", `${label}: shown again as read after the failure`);
          showsStored(`${label}: stored, then failed`);
        }
        // the same while a later change of this window still waits: the settings read again show the failed change as
        // stored, with the waiting change still shown on top, and once that one is stored too, what is stored
        for (const announced of [true, false]) {
          const label = announced ? "listening to broadcasts" : "not listening to broadcasts";
          let releaseNext!: () => void;
          const nextHeld = new Promise<void>((resolve) => {
            releaseNext = resolve;
          });
          const { backend, store, shownModel, showsStored } = setup({
            announced,
            failAfterStoring: (change) => change.type === "upsertModel" && change.model.id === "m1",
            holdUntil: (change) => (change.type === "upsertModel" && change.model.id === "m2" ? nextHeld : undefined),
          });
          let message = "";
          const failed = store.saveModel(model("m1", "m1-v1") as any).catch((error: Error) => {
            message = error.message;
          });
          const next = store.saveModel(model("m2", "m2-v1") as any);
          await failed;
          await macrotask();
          assertEqual(message, "failed after the write", `${label}: the failure is reported to its caller`);
          assertEqual(backend.writes.length, 1, `${label}: precondition: the later change still waits`);
          assertEqual(shownModel("m1").name, "m1-v1", `${label}: the failed change is shown as read, stored`);
          assertEqual(shownModel("m2").name, "m2-v1", `${label}: the waiting change is shown over the copy read`);
          releaseNext();
          await next;
          showsStored(`${label}: stored, then failed, with a change waiting`);
        }
        // a read answered after a broadcast that arrived while it was in flight (another client's change; this window
        // changed nothing): the read's older copy does not undo what the broadcast shows
        {
          let readsLeft = 1;
          const context = setup({
            slowRead: () => {
              if (readsLeft === 0) return false;
              readsLeft -= 1;
              // the read's copy is taken: another client's change is stored and broadcast before the read is answered
              context.backend.writeElsewhere((models) => ({ ...models, items: [...models.items, model("m3", "m3-v0")] }));
              context.backend.announce();
              return true;
            },
          });
          (globalThis as any).window.gyshell = {
            ...(globalThis as any).window.gyshell,
            uiSettings: { get: async () => ({}) },
            skills: { getAll: async () => [], getEnabled: async () => [] },
          };
          await context.store.loadSkills();
          assertEqual(readsLeft, 0, "precondition: the read was in flight during the broadcast");
          assertEqual(context.backend.writes.length, 0, "precondition: this window changed nothing");
          assertEqual(context.shownModel("m3")?.name, "m3-v0", "the broadcast model is still shown after the read");
          context.showsStored("read over a broadcast");
        }
        // the settings read again after a change stored and then failed, answered after another client's change was
        // broadcast: the read's copy, older than the broadcast, is not shown; the broadcast shows both
        {
          let readsLeft = 1;
          const context = setup({
            failAfterStoring: (change) => change.type === "upsertModel" && change.model.id === "m1",
            slowRead: () => {
              if (readsLeft === 0) return false;
              readsLeft -= 1;
              context.backend.writeElsewhere((models) => ({ ...models, items: [...models.items, model("m3", "m3-v0")] }));
              context.backend.announce();
              return true;
            },
          });
          let message = "";
          await context.store.saveModel(model("m1", "m1-v1") as any).catch((error: Error) => {
            message = error.message;
          });
          await macrotask();
          await macrotask();
          assertEqual(message, "failed after the write", "precondition: stored, then failed");
          assertEqual(readsLeft, 0, "precondition: the settings were read again, during the broadcast");
          assertEqual(context.shownModel("m1").name, "m1-v1", "the failed change is shown, as broadcast");
          assertEqual(context.shownModel("m3")?.name, "m3-v0", "with the other client's model");
          context.showsStored("read again over a broadcast");
        }
        // an Agent Setting operation that chooses the active model profile, and a model change of this window sent
        // right after it: the backend broadcasts the operation's copy of the settings when the operation ends, then
        // runs the change (stored, broadcast, answered); the operation's result, the same older copy, can arrive after
        // the change's answer or before it. Either way the window keeps showing the change, with the operation's choice
        const operationResult = (settings: any) => ({
          settings,
          commandPolicyLists: { allowlist: ["from the operation"], denylist: [], asklist: [] },
          mcpTools: [],
          builtInTools: [],
          skills: [],
          memory: { filePath: "/tmp/agent-setting/memory.md", content: "from the operation" },
          warnings: [],
        });
        const operations = {
          apply: (store: AppStore) => store.applyAgentSetting("agent-setting-slot-1"),
          saveCurrent: (store: AppStore) => store.saveCurrentAgentSetting(),
          delete: (store: AppStore) => store.deleteAgentSetting("agent-setting-slot-1"),
        };
        const orders = (Object.keys(operations) as Array<keyof typeof operations>).flatMap((operation) =>
          [true, false].map((resultAfterChange) => ({ operation, resultAfterChange })),
        );
        for (const { operation, resultAfterChange } of orders) {
          const run = operations[operation];
          const label = `${operation}: ${resultAfterChange ? "result after the change's answer" : "result before the change runs"}`;
          let releaseResult!: () => void;
          const resultHeld = new Promise<void>((resolve) => {
            releaseResult = resolve;
          });
          let releaseChange!: () => void;
          const changeHeld = new Promise<void>((resolve) => {
            releaseChange = resolve;
          });
          const { backend, store, shownModel, showsStored } = setup({
            holdUntil: () => (resultAfterChange ? undefined : changeHeld),
          });
          (globalThis as any).window.gyshell = {
            ...(globalThis as any).window.gyshell,
            agentSettings: {
              [operation]: async () => {
                backend.writeElsewhere((models) => ({ ...models, activeProfileId: "c" }));
                const copy = backend.stored();
                backend.announce();
                await resultHeld;
                return operationResult(copy);
              },
            },
          };
          const applying = run(store);
          const change = store.saveModel(model("m1", "m1-v1") as any);
          if (resultAfterChange) {
            await change;
            assertEqual(backend.writes.length, 1, `${label}: precondition: the change is stored and answered`);
            releaseResult();
            await applying;
          } else {
            releaseResult();
            await applying;
            assertEqual(backend.writes.length, 0, `${label}: precondition: the change still waits`);
            assertEqual(shownModel("m1").name, "m1-v1", `${label}: the waiting change is shown over the result`);
            releaseChange();
            await change;
          }
          assertEqual(shownModel("m1").name, "m1-v1", `${label}: the change is shown`);
          assertEqual((store.settings as any).models.activeProfileId, "c", `${label}: with the operation's choice`);
          assertEqual(store.memoryContent, "from the operation", `${label}: the rest of the result is shown`);
          assertEqual(store.commandPolicyLists.allowlist[0], "from the operation", `${label}: its command lists too`);
          showsStored(label);
        }
        // the operation's result in a window not listening to broadcasts, with nothing else in between: its models are
        // shown
        {
          const { backend, store, showsStored } = setup({ announced: false });
          (globalThis as any).window.gyshell = {
            ...(globalThis as any).window.gyshell,
            agentSettings: {
              apply: async () => {
                backend.writeElsewhere((models) => ({ ...models, activeProfileId: "c" }));
                return operationResult(backend.stored());
              },
            },
          };
          await store.applyAgentSetting("agent-setting-slot-1");
          assertEqual((store.settings as any).models.activeProfileId, "c", "the operation's choice is shown");
          showsStored("operation result, nothing in between");
        }
        // an effort choice waits while another client deletes its profile: the broadcast is shown without it (the
        // waiting choice no longer applies), and the backend refuses the choice
        {
          const { backend, store, shownProfile, showsStored } = setup({ pause: () => true });
          const effort = store.setProfileEffort("c", "main", "high");
          assertEqual(shownProfile("c").efforts.main, "high", "precondition: the choice is shown at once");
          backend.writeElsewhere((models) => ({
            ...models,
            profiles: models.profiles.filter((profile: any) => profile.id !== "c"),
          }));
          backend.announce();
          assertEqual(shownProfile("c"), undefined, "the profile deleted elsewhere is shown deleted");
          let message = "";
          await effort.catch((error: Error) => {
            message = error.message;
          });
          assertEqual(message, "Unknown model profile: c", "the backend refuses the choice");
          assertEqual(shownProfile("c"), undefined, "and it is not shown again");
          showsStored("effort for a deleted profile");
        }
        // a change whose call throws at once, before anything is sent, as the context bridge's copy may (a safeguard:
        // the store sends plain JSON, and a failure inside Electron's invoke rejects): shown no more, also over later
        // copies
        {
          const { backend, store, shownModel, showsStored } = setup({ pause: () => true });
          const ipc = (globalThis as any).window.gyshell.settings;
          const send = ipc.changeModels;
          ipc.changeModels = () => {
            throw new Error("could not be cloned");
          };
          let message = "";
          await store.saveModel(model("m1", "m1-unsent") as any).catch((error: Error) => {
            message = error.message;
          });
          ipc.changeModels = send;
          assertEqual(message, "could not be cloned", "the caller gets the error");
          assertEqual(shownModel("m1").name, "m1-v0", "the change not sent is shown no more");
          backend.announce();
          assertEqual(shownModel("m1").name, "m1-v0", "nor over a later copy");
          await store.saveModel(model("m2", "m2-v1") as any);
          assertEqual(shownModel("m1").name, "m1-v0", "nor after a later change");
          showsStored("not sent");
        }
        // the same change tried while a read is in flight, in a window not listening to broadcasts: nothing was sent,
        // so the read's copy, with another client's model stored before the read, is shown
        {
          let readsLeft = 1;
          let message = "";
          const context = setup({
            announced: false,
            slowRead: () => {
              if (readsLeft === 0) return false;
              readsLeft -= 1;
              // the read's copy is taken; the window tries a change its IPC cannot send
              const ipc = (globalThis as any).window.gyshell.settings;
              const send = ipc.changeModels;
              ipc.changeModels = () => {
                throw new Error("could not be cloned");
              };
              void context.store.saveModel(model("m1", "m1-unsent") as any).catch((error: Error) => {
                message = error.message;
              });
              ipc.changeModels = send;
              return true;
            },
          });
          context.backend.writeElsewhere((models) => ({ ...models, items: [...models.items, model("m3", "m3-v0")] }));
          (globalThis as any).window.gyshell = {
            ...(globalThis as any).window.gyshell,
            uiSettings: { get: async () => ({}) },
            skills: { getAll: async () => [], getEnabled: async () => [] },
          };
          await context.store.loadSkills();
          assertEqual(readsLeft, 0, "precondition: the change was tried while the read was in flight");
          assertEqual(message, "could not be cloned", "precondition: the change was not sent");
          assertEqual(context.backend.log.length, 0, "precondition: nothing reached the backend");
          assertEqual(context.shownModel("m3")?.name, "m3-v0", "the read's copy is shown");
          assertEqual(context.shownModel("m1").name, "m1-v0", "without the change not sent");
          context.showsStored("read over a change not sent");
        }
      } finally {
        (globalThis as any).window = originalWindow;
      }
    },
  );

  await runCase(
    "property: with the backend's broadcasts, seeded interleavings of model edits, other clients' writes, slow reads of the settings and changes stored then failed always show each model's newest edit, and at the end what is stored (300 schedules)",
    async () => {
      const originalWindow = (globalThis as any).window;
      const seed0 = 0x5e771ed;
      let seed = seed0;
      const random = () => {
        seed = (seed + 0x6d2b79f5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
      const model = (id: string, name: string) => ({
        id,
        name,
        model: `${name}-model`,
        apiKey: `key-${id}`,
        maxTokens: 1000,
        apiType: "openai-chat",
        // levels for every effort the cases choose (a role whose model has none is refused)
        reasoning: { efforts: { off: "none", low: "low", high: "high" }, defaultEffort: "low" },
      });
      const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
      // coverage: broadcasts received while an edit of this window waited for its answer; edits refused; edits stored
      // and then failed; choices of the active profile and of an effort; reads of the settings answered after a
      // broadcast that arrived while they were in flight
      let broadcastsOverPending = 0;
      let refusals = 0;
      let storedThenFailed = 0;
      let choices = 0;
      let readsOverBroadcast = 0;
      // an edit whose value the window may show or not for now: stored, then failed, and its stored value not read
      // again yet
      const unsettled = Symbol("unsettled");
      try {
        for (let schedule = 0; schedule < 300; schedule += 1) {
          const label = `seed=${seed0} schedule=${schedule}`;
          // the effort choices are for c, whose main model m0 no edit touches: a choice is refused only as the other
          // edits are (a role whose model has no levels, or none, is refused before anything is sent)
          const initial = {
            items: [model("m0", "m0-v0"), model("m1", "m1-v0"), model("m2", "m2-v0")],
            profiles: [
              { id: "p1", name: "P-start", globalModelId: "m1" },
              { id: "c", name: "C", kind: "composable", globalModelId: "m0", efforts: { main: "low" } },
            ],
            activeProfileId: "p1",
          };
          const backend = createModelSettingsBackend(initial, {
            pause: () => random() < 0.5,
            // a model save named "...-refused" is refused (a write that fails)
            refuse: (change) => change.type === "upsertModel" && String(change.model.name).endsWith("-refused"),
            // one named "...-stored-failed" is stored and then answered with an error, broadcasting nothing
            failAfterStoring: (change) =>
              change.type === "upsertModel" && String(change.model.name).endsWith("-stored-failed"),
            slowRead: () => random() < 0.5,
          });
          (globalThis as any).window = {
            gyshell: {
              settings: backend.ipc,
              uiSettings: { get: async () => ({}) },
              skills: { getAll: async () => [], getEnabled: async () => [] },
            },
          };
          const store = new AppStore();
          store.settings = { models: JSON.parse(JSON.stringify(initial)) } as any;
          let pending = 0;
          let broadcasts = 0;
          backend.onAnnounce((settings) => {
            broadcasts += 1;
            if (pending > 0) broadcastsOverPending += 1;
            runInAction(() => (store as any).applyBackendSettingsBroadcast(settings));
          });
          const read = backend.ipc.get;
          backend.ipc.get = async () => {
            const before = broadcasts;
            const copy = await read();
            if (broadcasts !== before) readsOverBroadcast += 1;
            return copy;
          };
          // every edit of this window, per thing it edits, in the order made, with its outcome once answered: the
          // window shows the newest edit not refused (waiting or stored), or the initial value; one stored and then
          // failed is shown once its stored value is read or broadcast again, so until a newer edit of the same thing
          // it is checked only at the end
          type EditRecord = { value: string; state: "waiting" | "stored" | "refused" | "stored, then failed" };
          const edits = new Map<string, EditRecord[]>();
          const initialValues: Record<string, string> = {
            m1: "m1-v0",
            m2: "m2-v0",
            p1: "P-start",
            active: "p1",
            effort: "low",
          };
          const running: Promise<void>[] = [];
          const track = (key: string, value: string, edit: Promise<void>) => {
            const record: EditRecord = { value, state: "waiting" };
            edits.set(key, [...(edits.get(key) ?? []), record]);
            pending += 1;
            running.push(
              edit.then(
                () => {
                  record.state = "stored";
                },
                () => {
                  if (value.endsWith("-stored-failed")) {
                    record.state = "stored, then failed";
                    storedThenFailed += 1;
                  } else {
                    record.state = "refused";
                    refusals += 1;
                  }
                },
              ).finally(() => {
                pending -= 1;
              }),
            );
          };
          const expected = (key: string, atEnd = false): string | typeof unsettled => {
            const newest = [...(edits.get(key) ?? [])].reverse().find((record) => record.state !== "refused");
            if (!newest) return initialValues[key];
            return newest.state === "stored, then failed" && !atEnd ? unsettled : newest.value;
          };
          const showsNewest = (when: string, atEnd = false) => {
            const shown = (store.settings as any).models;
            for (const id of ["m1", "m2"]) {
              const item = shown.items.find((entry: any) => entry.id === id);
              const value = expected(id, atEnd);
              if (value === unsettled) continue;
              assertEqual(item?.name, value === "deleted" ? undefined : value, `${label} ${when}: ${id} shows its newest edit`);
            }
            const profile = (id: string) => shown.profiles.find((entry: any) => entry.id === id);
            assertEqual(profile("p1")?.name, expected("p1"), `${label} ${when}: the profile shows its newest edit`);
            assertEqual(shown.activeProfileId, expected("active"), `${label} ${when}: the newest active profile choice`);
            assertEqual(profile("c")?.efforts?.main, expected("effort"), `${label} ${when}: the newest effort choice`);
          };
          const steps = 6 + Math.floor(random() * 10);
          for (let step = 1; step <= steps; step += 1) {
            const kind = random();
            const id = random() < 0.5 ? "m1" : "m2";
            if (kind < 0.3) {
              const outcome = random();
              const name =
                outcome < 0.2
                  ? `${id}-v${step}-refused`
                  : outcome < 0.35
                    ? `${id}-v${step}-stored-failed`
                    : `${id}-v${step}`;
              track(id, name, store.saveModel(model(id, name) as any));
            } else if (kind < 0.38) {
              track(id, "deleted", store.deleteModel(id));
            } else if (kind < 0.5) {
              const name = `P-${step}`;
              track("p1", name, store.saveProfile({ id: "p1", name, globalModelId: "m1" } as any));
            } else if (kind < 0.58) {
              const profileId = random() < 0.5 ? "p1" : "c";
              choices += 1;
              track("active", profileId, store.setActiveProfile(profileId));
            } else if (kind < 0.66) {
              const effort = (["low", "high", "off"] as const)[Math.floor(random() * 3)];
              choices += 1;
              track("effort", effort, store.setProfileEffort("c", "main", effort));
            } else if (kind < 0.78) {
              const other = `x${step}`;
              backend.writeElsewhere((models) => ({ ...models, items: [...models.items, model(other, other)] }));
              backend.announce();
            } else if (kind < 0.9) {
              // the window reads the settings itself (skills loaded)
              running.push(store.loadSkills());
            } else {
              // a copy sent for something else (an Agent Setting operation, a skill switch)
              backend.announce();
            }
            showsNewest(`after step ${step}`);
            if (random() < 0.5) {
              await tick();
              showsNewest(`after the tick of step ${step}`);
            }
          }
          await Promise.all(running);
          // the settings read again after a refusal or a failure land too (a slow read answers a macrotask later)
          await tick();
          await tick();
          showsNewest("at the end", true);
          assertEqual(
            JSON.stringify((store.settings as any).models),
            JSON.stringify(backend.stored().models),
            `${label}: the window shows what is stored`,
          );
        }
        assertCondition(broadcastsOverPending > 0, `some broadcasts arrive while an edit waits (${broadcastsOverPending})`);
        assertCondition(refusals > 0, `some edits are refused (${refusals})`);
        assertCondition(storedThenFailed > 0, `some edits are stored and then fail (${storedThenFailed})`);
        assertCondition(choices > 0, `some active profile and effort choices are made (${choices})`);
        assertCondition(
          readsOverBroadcast > 0,
          `some reads are answered after a broadcast that arrived meanwhile (${readsOverBroadcast})`,
        );
      } finally {
        (globalThis as any).window = originalWindow;
      }
    },
  );

  await runCase(
    "a model is saved with its API key in stored form; a key that cannot be sent is refused before the write and changes nothing",
    async () => {
      const originalWindow = (globalThis as any).window;
      const base = {
        id: "m1",
        name: "M",
        model: "m",
        maxTokens: 1000,
        apiType: "openai-chat",
      };
      const initial = () => ({
        items: [{ ...base, apiKey: "sk-old" }],
        profiles: [{ id: "p", name: "P", globalModelId: "m1" }],
        activeProfileId: "p",
      });
      const setup = () => {
        const backend = createModelSettingsBackend(initial(), { pause: () => true });
        (globalThis as any).window = {
          gyshell: { settings: backend.ipc },
        };
        const store = new AppStore();
        store.settings = { models: initial() } as any;
        return { backend, store };
      };
      try {
        for (const [entered, kept] of [
          ["  sk-padded \n", "sk-padded"],
          ["\tmy local key\r\n", "my local key"],
          ["\u00a0sk-nbsp\ufeff", "sk-nbsp"],
          [" \t\r\n ", ""],
          ["", ""],
          ["sk-clean", "sk-clean"],
        ]) {
          const { backend, store } = setup();
          await store.saveModel({ ...base, apiKey: entered } as any);
          const label = JSON.stringify(entered);
          assertEqual(backend.writes[0].model.apiKey, kept, `${label}: the stored form is sent`);
          assertEqual(backend.stored().models.items[0].apiKey, kept, `${label}: settings get the stored form`);
          assertEqual((store.settings as any).models.items[0].apiKey, kept, `${label}: the window shows the stored form`);
        }
        // no key at all: saved without one
        {
          const { backend, store } = setup();
          await store.saveModel({ ...base } as any);
          assertCondition(!("apiKey" in backend.stored().models.items[0]), "no key: none is stored");
        }
        for (const entered of [
          "sk-a\nX-Injected: yes",
          " sk-a\r\nb ",
          "sk-\u0000x",
          "sk-\u007f",
          "sk-\u0436",
          "sk-a\u2028b",
          "sk-\u00e9",
        ]) {
          const { backend, store } = setup();
          // a save of the same model still waiting to be written is not affected by the refused one
          const running = store.saveModel({ ...base, apiKey: "sk-running" } as any);
          const label = JSON.stringify(entered);
          const refused = store.saveModel({ ...base, apiKey: entered } as any);
          let message = "";
          await refused.catch((error: Error) => {
            message = error.message;
          });
          assertEqual(message.indexOf("cannot be sent") !== -1, true, `${label}: refused (${message})`);
          assertEqual(backend.log.join(","), "upsertModel", `${label}: only the running save is sent`);
          assertEqual(
            (store.settings as any).models.items[0].apiKey,
            "sk-running",
            `${label}: the window copy shows the running save, not the refused key`,
          );
          await running;
          assertEqual(backend.stored().models.items[0].apiKey, "sk-running", `${label}: the running save is stored`);
          assertEqual(backend.writes.length, 1, `${label}: the refused save writes nothing`);
        }
      } finally {
        (globalThis as any).window = originalWindow;
      }
    },
  );

  await runCase(
    "a profile role's effort is one named change: sent in order, kept by a later profile save from an older copy, refused for a global profile's other roles and a role whose model has no levels",
    async () => {
      const originalWindow = (globalThis as any).window;
      const json = (value: unknown) => JSON.stringify(value);
      const initial = () => ({
        items: [
          {
            id: "m1",
            name: "M",
            model: "m",
            apiKey: "k",
            maxTokens: 1000,
            apiType: "openai-chat",
            reasoning: { efforts: { off: "none", low: "low", high: "high" }, defaultEffort: "low" },
          },
          { id: "plain", name: "Plain", model: "plain", apiKey: "k", maxTokens: 1000, apiType: "openai-chat" },
        ],
        profiles: [
          { id: "g", name: "G", kind: "global", globalModelId: "m1" },
          { id: "c", name: "C", kind: "composable", globalModelId: "m1", efforts: { main: "low" } },
          { id: "flat", name: "Flat", kind: "composable", globalModelId: "m1", thinkingModelId: "plain" },
        ],
        activeProfileId: "g",
      });
      const setup = (pause?: () => boolean) => {
        const backend = createModelSettingsBackend(initial(), { pause });
        (globalThis as any).window = { gyshell: { settings: backend.ipc } };
        const store = new AppStore();
        store.settings = { models: initial() } as any;
        const shown = (id: string) => (store.settings as any).models.profiles.find((p: any) => p.id === id);
        const storedProfile = (id: string) => backend.stored().models.profiles.find((p: any) => p.id === id);
        return { backend, store, shown, storedProfile };
      };
      try {
        {
          const { backend, store, shown, storedProfile } = setup();
          await store.setProfileEffort("g", "main", "high");
          assertEqual(
            json(backend.writes),
            json([{ type: "setProfileEffort", profileId: "g", role: "main", effort: "high" }]),
            "one named change is sent",
          );
          assertEqual(json(storedProfile("g").efforts), json({ main: "high" }), "settings get the effort");
          assertEqual(json(shown("g").efforts), json({ main: "high" }), "the window shows it at once");
          assertEqual(json(storedProfile("c")), json(initial().profiles[1]), "other profiles untouched");
          // a level the model does not offer is stored as chosen (calls clamp it)
          await store.setProfileEffort("c", "thinking", "max");
          assertEqual(json(storedProfile("c").efforts), json({ main: "low", thinking: "max" }), "stored as chosen");
          // a profile saved from a copy taken before the effort keeps the effort
          await store.saveProfile({ ...initial().profiles[1], name: "Renamed" } as any);
          assertEqual(storedProfile("c").name, "Renamed", "the rename is saved");
          assertEqual(json(storedProfile("c").efforts), json({ main: "low", thinking: "max" }), "the effort survives the rename");
          assertEqual(json(shown("c").efforts), json({ main: "low", thinking: "max" }), "the window keeps it too");
          // an effort set elsewhere (the phone, another window) survives a save from this window's copy
          backend.writeElsewhere((models) => ({
            ...models,
            profiles: models.profiles.map((p: any) => (p.id === "c" ? { ...p, efforts: { ...p.efforts, action: "off" } } : p)),
          }));
          await store.saveProfile({ ...shown("c"), name: "Again" } as any);
          assertEqual(json(storedProfile("c").efforts), json({ main: "low", thinking: "max", action: "off" }), "the other client's effort is kept");
        }
        {
          // refused before anything is written: a global profile's other roles, an unknown profile, a role whose model
          // has no effort levels (the window shows no select for it)
          const { backend, store, shown } = setup();
          for (const [profileId, role] of [
            ["g", "thinking"],
            ["g", "action"],
            ["g", "compaction"],
            ["ghost", "main"],
            ["flat", "thinking"],
          ] as const) {
            let message = "";
            await store.setProfileEffort(profileId, role, "low").catch((error: Error) => {
              message = error.message;
            });
            assertCondition(message.length > 0, `${profileId}/${role}: refused`);
          }
          assertEqual(backend.log.length, 0, "nothing is sent");
          assertEqual(json(shown("g")), json(initial().profiles[0]), "the window copy is unchanged");
          // a failed write rejects
          backend.failNextWrites(1);
          let failed = false;
          await store.setProfileEffort("g", "main", "off").catch(() => {
            failed = true;
          });
          assertEqual(failed, true, "a failed write rejects");
        }
        {
          // changes reach the backend in the order they are made, also while earlier ones wait
          const { backend, store, storedProfile } = setup(() => true);
          const pending = [
            store.setProfileEffort("c", "main", "high"),
            store.saveProfile({ ...initial().profiles[1], name: "Later" } as any),
            store.setProfileEffort("c", "main", "off"),
            store.setActiveProfile("c"),
          ];
          await Promise.all(pending);
          assertEqual(backend.log.join(","), "setProfileEffort,upsertProfile,setProfileEffort,setActiveProfile", "sent in order");
          assertEqual(json(storedProfile("c").efforts), json({ main: "off" }), "the last effort wins");
          assertEqual(storedProfile("c").name, "Later", "the save in between is kept");
          assertEqual(backend.stored().models.activeProfileId, "c", "the active profile is chosen");
        }
      } finally {
        (globalThis as any).window = originalWindow;
      }
    },
  );

  await runCase(
    "card edits of a profile with efforts, and a model saved from the window's copy, reach the backend: the copies the cards build hold the store's observable objects, which the IPC cannot clone",
    async () => {
      const originalWindow = (globalThis as any).window;
      const json = (value: unknown) => JSON.stringify(value);
      const model = (id: string) => ({
        id,
        name: id.toUpperCase(),
        model: id,
        apiKey: "k",
        maxTokens: 1000,
        apiType: "openai-chat",
        dialect: "openrouter",
        capabilities: { imageInput: "forbidden", nativeReasoningReplay: "allowed" },
        reasoning: { efforts: { off: "none", low: "low", high: "high" }, defaultEffort: "low" },
        requestParameters: { top_p: 0.5 },
      });
      const initial = () => ({
        items: [model("m1"), model("m2")],
        profiles: [
          { id: "g", name: "G", kind: "global", globalModelId: "m1", efforts: { main: "high" } },
          { id: "c", name: "C", kind: "composable", globalModelId: "m1", actionModelId: "m2", efforts: { main: "low", action: "off" } },
        ],
        activeProfileId: "g",
      });
      const backend = createModelSettingsBackend(initial());
      (globalThis as any).window = { gyshell: { settings: backend.ipc } };
      try {
        const store = new AppStore();
        store.settings = { models: initial() } as any;
        const shown = (id: string) => (store.settings as any).models.profiles.find((p: any) => p.id === id);
        const shownModel = (id: string) => (store.settings as any).models.items.find((m: any) => m.id === id);
        const storedProfile = (id: string) => backend.stored().models.profiles.find((p: any) => p.id === id);
        const storedModel = (id: string) => backend.stored().models.items.find((m: any) => m.id === id);
        assertCondition(isObservable(shown("g").efforts), "precondition: the window's profile holds an observable efforts object");
        assertCondition(isObservable(shownModel("m1").reasoning), "precondition: the window's model holds an observable reasoning section");

        // each edit as the profile card and the kind chooser build it (ModelProfileCards, SettingsView)
        const edits: Array<[string, () => Promise<void>, (profile: any) => boolean]> = [
          ["rename", () => store.saveProfile({ ...shown("g"), name: "G2" }), (p) => p.name === "G2"],
          ["model", () => store.saveProfile({ ...shown("g"), globalModelId: "m2" }), (p) => p.globalModelId === "m2"],
          ["to composable", () => store.saveProfile(asComposableProfile(shown("g"))), (p) => p.kind === "composable"],
          ["role model", () => store.saveProfile(withRoleModel(shown("g"), "thinking", "m1")), (p) => p.thinkingModelId === "m1"],
          ["to global", () => store.saveProfile(asGlobalProfile(shown("g"))), (p) => p.kind === "global" && p.thinkingModelId === undefined],
        ];
        for (const [label, edit, applied] of edits) {
          await edit();
          assertCondition(applied(storedProfile("g")), `${label}: stored`);
          assertCondition(applied(shown("g")), `${label}: shown`);
          assertEqual(json(storedProfile("g").efforts), json({ main: "high" }), `${label}: the stored effort is kept`);
          assertEqual(json(shown("g").efforts), json({ main: "high" }), `${label}: the window keeps the effort`);
        }
        await store.saveProfile({ ...shown("c"), name: "C2" });
        assertEqual(storedProfile("c").name, "C2", "a composable profile's rename is stored");
        assertEqual(json(storedProfile("c").efforts), json({ main: "low", action: "off" }), "with its role efforts");

        // a model saved from the window's copy (the editor opens on the stored model)
        await store.saveModel({ ...shownModel("m1"), name: "M1 renamed" });
        assertEqual(storedModel("m1").name, "M1 renamed", "the model save is stored");
        assertEqual(json(storedModel("m1").reasoning), json(initial().items[0].reasoning), "its reasoning section is kept");
        assertEqual(json(storedModel("m1").requestParameters), json({ top_p: 0.5 }), "its request parameters are kept");
        assertEqual(backend.writes.length, 7, "every edit was written once");
      } finally {
        (globalThis as any).window = originalWindow;
      }
    },
  );

  await runCase(
    "saving a model stores its reasoning section as settings normalization stores it; no section, or one its API cannot use, is omitted",
    async () => {
      const originalWindow = (globalThis as any).window;
      const json = (value: unknown) => JSON.stringify(value);
      const base = { id: "m1", name: "M", model: "m", apiKey: "k", maxTokens: 1000, apiType: "openai-chat" };
      const backend = createModelSettingsBackend({ items: [base], profiles: [], activeProfileId: "" });
      try {
        (globalThis as any).window = { gyshell: { settings: backend.ipc } };
        const store = new AppStore();
        store.settings = { models: { items: [base], profiles: [], activeProfileId: "" } } as any;
        const last = () => backend.writes[backend.writes.length - 1].model;
        const cases: Array<[string, unknown, unknown]> = [
          // unknown levels dropped, a default that is not offered clamped (max -> high)
          ["openai-chat", { efforts: { off: "none", high: "high", bogus: "x" }, defaultEffort: "max" }, { efforts: { off: "none", high: "high" }, defaultEffort: "high" }],
          ["anthropic-messages", { efforts: { off: null, low: 1024 }, defaultEffort: "low" }, { efforts: { off: null, low: 1024 }, defaultEffort: "low" }],
          // a budget is Anthropic only: no level left, not a reasoning model
          ["openai-chat", { efforts: { high: 4096 }, defaultEffort: "high" }, undefined],
          ["openai-responses", { efforts: { high: 4096, low: "low" }, defaultEffort: "high" }, { efforts: { low: "low" }, defaultEffort: "low" }],
          ["openai-chat", undefined, undefined],
          ["openai-chat", null, undefined],
          ["openai-chat", "high", undefined],
        ];
        for (const [apiType, reasoning, expected] of cases) {
          const label = `${apiType} ${json(reasoning)}`;
          await store.saveModel({ ...base, apiType, reasoning } as any);
          if (expected === undefined) {
            assertCondition(!("reasoning" in last()), `${label}: no reasoning key is written`);
            assertCondition(!("reasoning" in (store.settings as any).models.items[0]), `${label}: the window shows none`);
          } else {
            assertEqual(json(last().reasoning), json(expected), `${label}: the stored form is sent`);
            assertEqual(json((store.settings as any).models.items[0].reasoning), json(expected), `${label}: the window shows it`);
          }
          assertEqual(json(backend.stored().models.items[0].reasoning), json(expected), `${label}: settings get it`);
        }
        assertEqual(backend.writes.length, cases.length, "each save is one write");
      } finally {
        (globalThis as any).window = originalWindow;
      }
    },
  );

  await runCase(
    "agent setting operation result refreshes visible settings slices together",
    async () => {
      const originalWindow = (globalThis as any).window;
      try {
        const store = new AppStore();
        store.settings = {
          schemaVersion: 4,
          themeId: "gyshell-dark",
          language: "en",
          commandPolicyMode: "safe",
          commandPolicyRules: [],
          layout: {},
          models: {
            items: [],
            profiles: [],
            activeProfileId: null,
          },
          tools: {
            builtIn: {
              exec_command: false,
            },
            skills: {
              docs: false,
            },
          },
          memory: {
            enabled: true,
          },
          agentSettings: {
            profiles: [],
            activeProfileId: null,
          },
        } as any;
        store.mcpTools = [
          {
            name: "search",
            enabled: false,
            status: "disabled",
          } as any,
        ];
        store.builtInTools = [
          {
            name: "exec_command",
            enabled: false,
          } as any,
        ];
        store.skills = [
          {
            name: "docs",
            description: "Docs",
            enabled: false,
          } as any,
        ];
        store.memoryFilePath = "/tmp/default/memory.md";
        store.memoryContent = "default";

        (globalThis as any).window = {
          gyshell: {
            agentSettings: {
              saveCurrent: async () => ({
                settings: {
                  schemaVersion: 4,
                  commandPolicyMode: "standard",
                  models: {
                    items: [],
                    profiles: [],
                    activeProfileId: null,
                  },
                  tools: {
                    builtIn: {
                      exec_command: true,
                    },
                    skills: {
                      docs: true,
                    },
                  },
                  memory: {
                    enabled: false,
                  },
                  agentSettings: {
                    profiles: [
                      {
                        id: "agent-setting-slot-1",
                        slotNumber: 1,
                        name: "Agent 1",
                        createdAt: 1,
                        updatedAt: 2,
                        snapshot: {
                          version: 1,
                          commandPolicyMode: "standard",
                          commandPolicyLists: {
                            allowlist: [],
                            denylist: [],
                            asklist: [],
                          },
                          mcpTools: {},
                          builtInTools: {
                            exec_command: true,
                          },
                          skills: {
                            docs: true,
                          },
                          memory: {
                            enabled: false,
                          },
                          workflow: {
                            recursionLimit: 2147483647,
                            experimental: {},
                          },
                          model: {
                            activeProfileId: null,
                            activeProfileName: null,
                          },
                        },
                      },
                    ],
                    activeProfileId: "agent-setting-slot-1",
                  },
                },
                commandPolicyLists: {
                  allowlist: ["ls"],
                  denylist: ["rm -rf /"],
                  asklist: [],
                },
                mcpTools: [
                  {
                    name: "search",
                    enabled: true,
                    status: "connected",
                  },
                ],
                builtInTools: [
                  {
                    name: "exec_command",
                    enabled: true,
                  },
                ],
                skills: [
                  {
                    name: "docs",
                    enabled: true,
                  },
                ],
                memory: {
                  filePath: "/tmp/agent-setting-slot-1/memory.md",
                  content: "slot memory",
                },
                warnings: [
                  'Saved model profile "Deep" no longer exists. Current model profile was preserved.',
                ],
              }),
            },
          },
        };

        await store.saveCurrentAgentSetting();

        assertEqual(
          store.agentSettingState.activeProfileId,
          "agent-setting-slot-1",
          "agent setting profile state should update from operation result",
        );
        assertEqual(
          store.commandPolicyLists.allowlist[0],
          "ls",
          "command policy lists should refresh from operation result",
        );
        assertEqual(
          store.mcpTools[0]?.enabled,
          true,
          "mcp tool states should refresh from operation result",
        );
        assertEqual(
          store.settings?.tools.builtIn.exec_command,
          true,
          "built-in tool settings should refresh from operation result",
        );
        assertEqual(
          store.settings?.tools.skills?.docs,
          true,
          "skill settings should refresh from operation result",
        );
        assertEqual(
          store.memoryContent,
          "slot memory",
          "active memory content should refresh from operation result",
        );
        assertEqual(
          store.agentSettingWarnings[0],
          'Saved model profile "Deep" no longer exists. Current model profile was preserved.',
          "agent setting warnings should surface from operation result",
        );

        store.clearAgentSettingWarnings();
        assertEqual(
          store.agentSettingWarnings.length,
          0,
          "agent setting warnings should be dismissible",
        );
      } finally {
        (globalThis as any).window = originalWindow;
      }
    },
  );

  await runCase(
    "AppStore bootstrap consumes cross-window agent setting broadcasts",
    async () => {
      let settingsUpdatedHandler: ((settings: any) => void) | null = null;
      let policyListsUpdatedHandler: ((lists: any) => void) | null = null;
      let memoryUpdatedHandler: ((snapshot: any) => void) | null = null;
      installBootstrapWindowMock(buildPersistedTree(), {
        onSettingsUpdatedRegister: (callback) => {
          settingsUpdatedHandler = callback;
        },
        onCommandPolicyListsUpdatedRegister: (callback) => {
          policyListsUpdatedHandler = callback;
        },
        onMemoryUpdatedRegister: (callback) => {
          memoryUpdatedHandler = callback;
        },
      });

      const store = new AppStore();
      (store.layout as any).bootstrap = () => {};
      (store.layout as any).syncPanelBindings = () => {};
      (store as any).loadTools = async () => {};
      (store as any).loadSkills = async () => {};
      (store as any).loadMemory = async () => {};
      (store as any).loadCommandPolicyLists = async () => {};
      (store as any).loadAccessTokens = async () => {};
      (store as any).loadVersionState = async () => {};
      (store as any).checkVersion = async () => {};

      await store.bootstrap();

      assertCondition(
        !!settingsUpdatedHandler,
        "bootstrap should subscribe to backend settings broadcasts",
      );
      assertCondition(
        !!policyListsUpdatedHandler,
        "bootstrap should subscribe to command policy list broadcasts",
      );
      assertCondition(
        !!memoryUpdatedHandler,
        "bootstrap should subscribe to memory broadcasts",
      );

      settingsUpdatedHandler!({
        schemaVersion: 4,
        commandPolicyMode: "smart",
        models: {
          items: [],
          profiles: [
            {
              id: "profile-deep",
              name: "Deep",
              globalModelId: "model-deep",
            },
          ],
          activeProfileId: "profile-deep",
        },
        tools: {
          builtIn: {},
          skills: {},
        },
        memory: {
          enabled: false,
        },
        agentSettings: {
          profiles: [
            {
              id: "agent-setting-slot-1",
              slotNumber: 1,
              createdAt: 1,
              updatedAt: 2,
              snapshot: {
                version: 1,
                security: {
                  commandPolicyMode: "smart",
                  commandPolicyLists: {
                    allowlist: [],
                    denylist: [],
                    asklist: [],
                  },
                },
                tools: {
                  builtIn: {},
                  mcp: {},
                },
                skills: {},
                memory: {
                  enabled: false,
                },
                workflow: {
                  recursionLimit: 2147483647,
                  experimental: {},
                },
                model: {
                  activeProfileId: "profile-deep",
                  activeProfileName: "Deep",
                },
              },
            },
          ],
          activeProfileId: "agent-setting-slot-1",
        },
      });
      policyListsUpdatedHandler!({
        allowlist: ["ls *"],
        denylist: ["rm -rf /"],
        asklist: ["git push"],
      });
      memoryUpdatedHandler!({
        filePath: "/tmp/agent-setting-slot-1/memory.md",
        content: "slot memory",
      });

      assertEqual(
        store.settings?.commandPolicyMode,
        "smart",
        "settings broadcast should update policy mode",
      );
      assertEqual(
        store.settings?.models.activeProfileId,
        "profile-deep",
        "settings broadcast should update active model profile",
      );
      assertEqual(
        store.agentSettingState.activeProfileId,
        "agent-setting-slot-1",
        "settings broadcast should update active agent setting slot",
      );
      assertEqual(
        store.commandPolicyLists.denylist[0],
        "rm -rf /",
        "policy list broadcast should update command policy lists",
      );
      assertEqual(
        store.memoryContent,
        "slot memory",
        "memory broadcast should update active memory content",
      );
    },
  );

  await runCase(
    "filesystem clipboard snapshots remain plain structured-cloneable data",
    () => {
      const store = new AppStore();

      store.setFileSystemClipboard({
        mode: "copy",
        sourceTerminalId: "term-a",
        sourcePaths: ["/tmp/a.txt", "/tmp/b.txt"],
        itemNames: ["a.txt", "b.txt"],
        sourceBasePath: "/tmp",
        createdAt: 123,
      });

      const clipboard = store.fileSystemClipboard;
      assertCondition(!!clipboard, "clipboard should be populated");
      assertCondition(
        !isObservable(clipboard),
        "clipboard snapshot should not be wrapped by MobX",
      );
      assertCondition(
        !isObservableArray(clipboard!.sourcePaths),
        "clipboard source paths should stay plain arrays",
      );
      assertCondition(
        !isObservableArray(clipboard!.itemNames),
        "clipboard item names should stay plain arrays",
      );

      const cloned = structuredClone(clipboard);
      assertEqual(
        JSON.stringify(cloned),
        JSON.stringify({
          mode: "copy",
          sourceTerminalId: "term-a",
          sourcePaths: ["/tmp/a.txt", "/tmp/b.txt"],
          itemNames: ["a.txt", "b.txt"],
          sourceBasePath: "/tmp",
          createdAt: 123,
        }),
        "clipboard snapshot should survive structured cloning",
      );
    },
  );

  await runCase(
    "file transfer updates ignore older snapshots and same-timestamp regressions",
    () => {
      const store = new AppStore();
      store.applyFileTransferTaskUpdate(
        buildFileTransferTask({
          id: "transfer-a",
          status: "running",
          bytesDone: 5,
          percent: 50,
          updatedAt: 20,
        }),
      );

      store.applyFileTransferTaskUpdate(
        buildFileTransferTask({
          id: "transfer-a",
          status: "queued",
          bytesDone: 0,
          percent: 0,
          updatedAt: 10,
        }),
      );
      assertEqual(
        store.fileTransferTasks["transfer-a"].status,
        "running",
        "older startTransfer response should not regress a running task",
      );

      store.applyFileTransferTaskUpdate(
        buildFileTransferTask({
          id: "transfer-a",
          status: "success",
          bytesDone: 10,
          percent: 100,
          updatedAt: 20,
        }),
      );
      store.applyFileTransferTaskUpdate(
        buildFileTransferTask({
          id: "transfer-a",
          status: "running",
          bytesDone: 5,
          percent: 50,
          updatedAt: 20,
        }),
      );
      assertEqual(
        store.fileTransferTasks["transfer-a"].status,
        "success",
        "same-timestamp non-terminal snapshot should not overwrite a terminal state",
      );
    },
  );

  await runCase(
    "file transfer bootstrap list merges without overwriting newer task events",
    () => {
      const store = new AppStore();
      store.applyFileTransferTaskUpdate(
        buildFileTransferTask({
          id: "transfer-a",
          status: "running",
          bytesDone: 5,
          percent: 50,
          updatedAt: 20,
        }),
      );

      store.applyFileTransferTasks([
        buildFileTransferTask({
          id: "transfer-a",
          status: "queued",
          bytesDone: 0,
          percent: 0,
          updatedAt: 10,
        }),
        buildFileTransferTask({
          id: "transfer-b",
          status: "queued",
          updatedAt: 12,
        }),
      ]);

      assertEqual(
        store.fileTransferTasks["transfer-a"].status,
        "running",
        "older bootstrap list item should not regress a newer event",
      );
      assertEqual(
        store.fileTransferTasks["transfer-b"].status,
        "queued",
        "bootstrap list should still add unseen transfer tasks",
      );
    },
  );

  await runCase(
    "createLocalTab marks non-Windows local tabs ready immediately",
    () => {
      (globalThis as unknown as { window: unknown }).window = {
        gyshell: {
          system: {
            platform: "darwin",
          },
        },
      };
      const store = new AppStore();
      (store.layout as any).getPrimaryPanelId = () => null;
      (store.layout as any).ensurePrimaryPanelForKind = () => null;
      (store.layout as any).attachTabToPanel = () => {};
      (store.layout as any).syncPanelBindings = () => {};

      const tabId = store.createLocalTab();
      const tab = store.terminalTabs.find((entry) => entry.id === tabId);

      assertEqual(
        tab?.runtimeState,
        "ready",
        "non-Windows local tabs should not render as disconnected while backend hydration catches up",
      );
    },
  );

  await runCase(
    "createLocalTab without a terminal panel stays unhosted until one exists",
    () => {
      (globalThis as unknown as { window: unknown }).window = {
        gyshell: {
          system: {
            platform: "darwin",
          },
        },
      };
      const store = new AppStore();
      (store.layout as any).saveLayoutDebounced = () => {};
      store.layout.setViewport(1400, 900);

      const initialTerminalPanelId = store.layout.getPrimaryPanelId("terminal");
      assertCondition(
        Boolean(initialTerminalPanelId),
        "default layout should start with a terminal panel",
      );
      store.layout.removePanel(initialTerminalPanelId!);
      assertEqual(
        store.layout.getPrimaryPanelId("terminal"),
        null,
        "test setup should remove all terminal panels before local creation",
      );

      const tabId = store.createLocalTab(undefined, { ensurePanel: false });
      assertEqual(
        store.layout.getPrimaryPanelId("terminal"),
        null,
        "list-panel local creation should not recreate a terminal panel by itself",
      );
      assertCondition(
        store.getOwnedTabIds("terminal").includes(tabId),
        "unhosted local tab should remain eligible for a future terminal panel",
      );

      const restoredPanelId =
        store.layout.ensurePrimaryPanelForKind("terminal");
      assertCondition(
        Boolean(restoredPanelId),
        "terminal panel should be restorable after local background creation",
      );
      assertEqual(
        JSON.stringify(store.layout.getPanelTabIds(restoredPanelId!)),
        JSON.stringify([tabId]),
        "future terminal panel should automatically host the unhosted local tab",
      );
      assertEqual(
        store.layout.getPanelActiveTabId(restoredPanelId!),
        tabId,
        "future terminal panel should activate the unhosted local tab",
      );
    },
  );

  await runCase(
    "createLocalTab can start runtime without attaching to a terminal panel",
    async () => {
      const originalWindow = (globalThis as any).window;
      let createdConfig: any = null;

      (globalThis as any).window = {
        gyshell: {
          system: {
            platform: "darwin",
          },
          terminal: {
            createTab: async (config: any) => {
              createdConfig = config;
              return { id: config.id };
            },
            list: async () => ({
              terminals: createdConfig
                ? [
                    {
                      id: createdConfig.id,
                      title: createdConfig.title,
                      type: "local",
                      cols: createdConfig.cols,
                      rows: createdConfig.rows,
                      runtimeState: "ready",
                    },
                  ]
                : [],
            }),
          },
        },
      };

      try {
        const store = new AppStore();
        (store.layout as any).saveLayoutDebounced = () => {};
        store.layout.setViewport(1400, 900);

        const initialTerminalPanelId =
          store.layout.getPrimaryPanelId("terminal");
        assertCondition(
          Boolean(initialTerminalPanelId),
          "default layout should start with a terminal panel",
        );
        store.layout.removePanel(initialTerminalPanelId!);

        const tabId = store.createLocalTab(undefined, {
          ensurePanel: false,
          startRuntime: true,
        });
        const initializingTab = store.terminalTabs.find(
          (entry) => entry.id === tabId,
        );
        assertEqual(
          initializingTab?.runtimeState,
          "initializing",
          "background local tabs should not look ready before backend creation",
        );
        assertEqual(
          store.layout.getPrimaryPanelId("terminal"),
          null,
          "background local runtime creation should not create a terminal panel",
        );

        await new Promise((resolve) => setTimeout(resolve, 0));

        assertEqual(
          createdConfig?.id,
          tabId,
          "background local creation should create the backend terminal runtime",
        );
        assertEqual(
          store.layout.getPrimaryPanelId("terminal"),
          null,
          "backend local runtime creation should keep the tab unhosted when no terminal panel exists",
        );
        assertCondition(
          store.getOwnedTabIds("terminal").includes(tabId),
          "background local runtime should stay eligible for future terminal panels after reconciliation",
        );
        assertEqual(
          store.activeTerminalId,
          tabId,
          "background local runtime should remain the active terminal after reconciliation",
        );
        assertEqual(
          store.terminalTabs.find((entry) => entry.id === tabId)?.runtimeState,
          "ready",
          "background local runtime should reconcile to the backend ready state",
        );
      } finally {
        (globalThis as any).window = originalWindow;
      }
    },
  );

  await runCase(
    "createSshTab can start runtime without attaching to a terminal panel",
    async () => {
      const originalWindow = (globalThis as any).window;
      let createdConfig: any = null;
      let attachCallCount = 0;
      let syncCallCount = 0;

      (globalThis as any).window = {
        gyshell: {
          terminal: {
            createTab: async (config: any) => {
              createdConfig = config;
              return { id: config.id };
            },
            list: async () => ({
              terminals: createdConfig
                ? [
                    {
                      id: createdConfig.id,
                      title: createdConfig.title,
                      type: "ssh",
                      cols: createdConfig.cols,
                      rows: createdConfig.rows,
                      runtimeState: "initializing",
                    },
                  ]
                : [],
            }),
          },
        },
      };

      try {
        const store = new AppStore();
        store.settings = {
          connections: {
            ssh: [
              {
                id: "ssh-entry",
                name: "Deploy Host",
                host: "deploy.example.test",
                port: 22,
                username: "deploy",
                authMethod: "password",
                password: "secret",
              },
            ],
            proxies: [],
            tunnels: [],
          },
        } as any;
        (store.layout as any).getPrimaryPanelId = () => null;
        (store.layout as any).getPanelIdsByKind = () => [];
        (store.layout as any).attachTabToPanel = () => {
          attachCallCount += 1;
        };
        (store.layout as any).syncPanelBindings = () => {
          syncCallCount += 1;
        };

        const tabId = store.createSshTab("ssh-entry", undefined, {
          ensurePanel: false,
          attachToPanel: false,
          startRuntime: true,
        });
        await new Promise((resolve) => setTimeout(resolve, 0));

        assertCondition(Boolean(tabId), "SSH tab should be created");
        assertEqual(
          attachCallCount,
          0,
          "background SSH creation should not attach to a visible terminal panel",
        );
        assertEqual(
          syncCallCount,
          2,
          "background SSH creation should sync layout locally and after backend reconciliation",
        );
        assertEqual(
          createdConfig?.id,
          tabId,
          "background SSH creation should start the backend runtime with the new tab id",
        );
        assertEqual(
          createdConfig?.host,
          "deploy.example.test",
          "background SSH creation should preserve SSH connection config",
        );
        assertEqual(
          createdConfig?.savedConnectionId,
          "ssh-entry",
          "the backend should learn which saved connection the tab belongs to",
        );
        assertEqual(
          JSON.stringify(store.getOwnedTabIds("terminal")),
          JSON.stringify([tabId]),
          "background SSH creation should keep the tab visible in global terminal inventory",
        );
        assertEqual(
          JSON.stringify(store.getOwnedTabIds("terminal")),
          JSON.stringify([tabId]),
          "background SSH creation should remain bindable when a terminal panel appears later",
        );
        assertEqual(
          store.activeTerminalId,
          tabId,
          "background SSH creation should make the new tab active in global inventory",
        );
      } finally {
        (globalThis as any).window = originalWindow;
      }
    },
  );

  await runCase(
    "background SSH tab binds when a terminal panel appears later",
    async () => {
      const store = new AppStore();
      store.settings = {
        connections: {
          ssh: [
            {
              id: "ssh-entry",
              name: "Deploy Host",
              host: "deploy.example.test",
              port: 22,
              username: "deploy",
              authMethod: "password",
              password: "secret",
            },
          ],
          proxies: [],
          tunnels: [],
        },
      } as any;
      store.layout.setViewport(1400, 900);

      const initialTerminalPanelId = store.layout.getPrimaryPanelId("terminal");
      assertCondition(
        Boolean(initialTerminalPanelId),
        "default main layout should start with a terminal panel",
      );
      store.layout.removePanel(initialTerminalPanelId!);
      assertEqual(
        store.layout.getPrimaryPanelId("terminal"),
        null,
        "test setup should remove all terminal panels before background creation",
      );

      const tabId = store.createSshTab("ssh-entry", undefined, {
        ensurePanel: false,
        attachToPanel: false,
        startRuntime: false,
      });
      assertCondition(Boolean(tabId), "background SSH tab should be created");
      assertEqual(
        store.layout.getPrimaryPanelId("terminal"),
        null,
        "background SSH creation should not recreate a terminal panel by itself",
      );
      assertCondition(
        store.getOwnedTabIds("terminal").includes(tabId!),
        "background SSH tab should stay eligible for future terminal panels",
      );

      const restoredPanelId =
        store.layout.ensurePrimaryPanelForKind("terminal");
      assertCondition(
        Boolean(restoredPanelId),
        "terminal panel should be restorable after background tab creation",
      );
      assertEqual(
        JSON.stringify(store.layout.getPanelTabIds(restoredPanelId!)),
        JSON.stringify([tabId]),
        "restored terminal panel should automatically host the background tab",
      );
      assertEqual(
        store.layout.getPanelActiveTabId(restoredPanelId!),
        tabId,
        "restored terminal panel should activate the background tab",
      );
    },
  );

  await runCase(
    "background SSH tab binds when a terminal panel already exists",
    async () => {
      const store = new AppStore();
      store.settings = {
        connections: {
          ssh: [
            {
              id: "ssh-entry",
              name: "Deploy Host",
              host: "deploy.example.test",
              port: 22,
              username: "deploy",
              authMethod: "password",
              password: "secret",
            },
          ],
          proxies: [],
          tunnels: [],
        },
      } as any;
      (store.layout as any).saveLayoutDebounced = () => {};
      store.layout.setViewport(1400, 900);

      const terminalPanelId = store.layout.getPrimaryPanelId("terminal");
      assertCondition(
        Boolean(terminalPanelId),
        "default main layout should start with a terminal panel",
      );

      const tabId = store.createSshTab("ssh-entry", undefined, {
        ensurePanel: false,
        attachToPanel: false,
        startRuntime: false,
      });
      assertCondition(Boolean(tabId), "background SSH tab should be created");
      assertEqual(
        JSON.stringify(store.getOwnedTabIds("terminal")),
        JSON.stringify([tabId]),
        "background SSH tab should stay visible in global terminal inventory",
      );
      assertEqual(
        JSON.stringify(store.getOwnedTabIds("terminal")),
        JSON.stringify([tabId]),
        "background SSH tab should stay layout-bindable when a terminal panel exists",
      );
      assertEqual(
        JSON.stringify(store.layout.getPanelTabIds(terminalPanelId!)),
        JSON.stringify([tabId]),
        "existing terminal panel should automatically receive a background SSH tab",
      );
      assertEqual(
        store.layout.getPanelActiveTabId(terminalPanelId!),
        tabId,
        "existing terminal panel should activate the new background SSH tab",
      );
    },
  );

  await runCase(
    "background SSH tab binds to an existing monitor without a terminal panel",
    async () => {
      const store = new AppStore();
      store.settings = {
        connections: {
          ssh: [
            {
              id: "ssh-entry",
              name: "Deploy Host",
              host: "deploy.example.test",
              port: 22,
              username: "deploy",
              authMethod: "password",
              password: "secret",
            },
          ],
          proxies: [],
          tunnels: [],
        },
      } as any;
      (store.layout as any).saveLayoutDebounced = () => {};
      store.layout.setViewport(1400, 900);

      const listPanelId = store.layout.ensurePrimaryPanelForKind("listPanel");
      assertCondition(
        Boolean(listPanelId),
        "test setup should create a list panel",
      );
      const initialTerminalPanelId = store.layout.getPrimaryPanelId("terminal");
      assertCondition(
        Boolean(initialTerminalPanelId),
        "default main layout should start with a terminal panel",
      );
      store.layout.removePanel(initialTerminalPanelId!);
      const initialChatPanelId = store.layout.getPrimaryPanelId("chat");
      if (initialChatPanelId) {
        store.layout.removePanel(initialChatPanelId);
      }
      assertEqual(
        store.layout.getPrimaryPanelId("terminal"),
        null,
        "test setup should remove terminal panels before background creation",
      );
      assertEqual(
        store.layout.getPrimaryPanelId("chat"),
        null,
        "test setup should leave only the list panel before adding monitor",
      );
      const monitorPanelId = store.layout.ensurePrimaryPanelForKind("monitor");
      assertCondition(
        Boolean(monitorPanelId),
        "test setup should create a monitor panel",
      );

      const tabId = store.createSshTab("ssh-entry", undefined, {
        ensurePanel: false,
        attachToPanel: false,
        startRuntime: false,
      });
      assertCondition(Boolean(tabId), "background SSH tab should be created");
      assertCondition(
        store.getOwnedTabIds("terminal").includes(tabId!),
        "background SSH tab should remain eligible for a future terminal panel",
      );
      assertCondition(
        store.getOwnedTabIds("filesystem").includes(tabId!),
        "background SSH tab should remain eligible for filesystem panels",
      );
      assertCondition(
        store.getOwnedTabIds("monitor").includes(tabId!),
        "background SSH tab should stay bindable to the existing monitor panel",
      );
      assertEqual(
        JSON.stringify(store.layout.getPanelTabIds(monitorPanelId!)),
        JSON.stringify([tabId]),
        "existing monitor panel should receive the background SSH tab",
      );
      assertEqual(
        store.layout.getPanelActiveTabId(monitorPanelId!),
        tabId,
        "existing monitor panel should activate the background SSH tab",
      );

      store.reconcileTerminalTabs({
        terminals: [
          {
            id: tabId,
            title: "Deploy Host",
            type: "ssh",
            cols: 80,
            rows: 24,
            runtimeState: "ready",
            monitorIdentity: "ssh://deploy@deploy.example.test:22",
          },
        ],
      } as any);
      assertEqual(
        JSON.stringify(store.layout.getPanelTabIds(monitorPanelId!)),
        JSON.stringify([tabId]),
        "backend reconciliation should preserve the monitor panel binding",
      );
    },
  );

  await runCase(
    "showing a folder in the Files panel keeps the tab order",
    async () => {
      const store = new AppStore();
      const entry = (id: string) => ({
        id,
        name: id,
        host: `${id}.example.test`,
        port: 22,
        username: "deploy",
        authMethod: "password",
        password: "secret",
      });
      store.settings = {
        connections: { ssh: [entry("ssh-a"), entry("ssh-b"), entry("ssh-c")], proxies: [], tunnels: [] },
      } as any;
      (store.layout as any).saveLayoutDebounced = () => {};
      store.layout.setViewport(1400, 900);
      // the same layout setup as "background SSH tab binds to future filesystem and monitor panels"
      store.layout.ensurePrimaryPanelForKind("listPanel");
      for (const kind of ["terminal", "chat"] as const) {
        const existing = store.layout.getPrimaryPanelId(kind);
        if (existing) store.layout.removePanel(existing);
      }
      const tabIds = ["ssh-a", "ssh-b", "ssh-c"].map((id) =>
        store.createSshTab(id, undefined, { ensurePanel: false, attachToPanel: false, startRuntime: false }),
      );
      const panelId = store.layout.ensurePrimaryPanelForKind("filesystem");
      assertCondition(Boolean(panelId), "a Files panel is created");
      const before = store.layout.getPanelTabIds(panelId!);
      assertEqual(JSON.stringify(before), JSON.stringify(tabIds), "the panel hosts the three tabs");

      const outcome = store.revealInFileSystemPanel(tabIds[0]!, "/srv");
      assertEqual(outcome.ok, true, "the folder is shown");
      assertEqual(
        JSON.stringify(store.layout.getPanelTabIds(panelId!)),
        JSON.stringify(before),
        "the tab it already held stays where it was",
      );
      assertEqual(store.layout.getPanelActiveTabId(panelId!), tabIds[0], "and becomes the active tab");
      assertEqual(store.fileSystemRevealRequest?.path, "/srv", "the panel is asked to list the folder");
    },
  );

  await runCase(
    "background SSH tab binds to future filesystem and monitor panels",
    async () => {
      const store = new AppStore();
      store.settings = {
        connections: {
          ssh: [
            {
              id: "ssh-entry",
              name: "Deploy Host",
              host: "deploy.example.test",
              port: 22,
              username: "deploy",
              authMethod: "password",
              password: "secret",
            },
          ],
          proxies: [],
          tunnels: [],
        },
      } as any;
      (store.layout as any).saveLayoutDebounced = () => {};
      store.layout.setViewport(1400, 900);

      const listPanelId = store.layout.ensurePrimaryPanelForKind("listPanel");
      assertCondition(
        Boolean(listPanelId),
        "test setup should create a list panel",
      );
      const initialTerminalPanelId = store.layout.getPrimaryPanelId("terminal");
      assertCondition(
        Boolean(initialTerminalPanelId),
        "default main layout should start with a terminal panel",
      );
      store.layout.removePanel(initialTerminalPanelId!);
      const initialChatPanelId = store.layout.getPrimaryPanelId("chat");
      if (initialChatPanelId) {
        store.layout.removePanel(initialChatPanelId);
      }
      assertEqual(
        store.layout.getPrimaryPanelId("terminal"),
        null,
        "test setup should remove terminal panels before background creation",
      );
      assertEqual(
        store.layout.getPrimaryPanelId("filesystem"),
        null,
        "test setup should not have a filesystem panel before background creation",
      );
      assertEqual(
        store.layout.getPrimaryPanelId("monitor"),
        null,
        "test setup should not have a monitor panel before background creation",
      );

      const tabId = store.createSshTab("ssh-entry", undefined, {
        ensurePanel: false,
        attachToPanel: false,
        startRuntime: false,
      });
      assertCondition(Boolean(tabId), "background SSH tab should be created");
      assertCondition(
        store.getOwnedTabIds("terminal").includes(tabId!),
        "background SSH tab should remain eligible for a future terminal panel",
      );
      assertCondition(
        store.getOwnedTabIds("filesystem").includes(tabId!),
        "background SSH tab should remain bindable to future filesystem panels",
      );
      assertCondition(
        store.getOwnedTabIds("monitor").includes(tabId!),
        "background SSH tab should remain bindable to future monitor panels",
      );

      const filesystemPanelId =
        store.layout.ensurePrimaryPanelForKind("filesystem");
      const monitorPanelId = store.layout.ensurePrimaryPanelForKind("monitor");
      assertCondition(
        Boolean(filesystemPanelId),
        "future filesystem panel should be creatable",
      );
      assertCondition(
        Boolean(monitorPanelId),
        "future monitor panel should be creatable",
      );
      assertEqual(
        JSON.stringify(store.layout.getPanelTabIds(filesystemPanelId!)),
        JSON.stringify([tabId]),
        "future filesystem panel should automatically host the background SSH tab",
      );
      assertEqual(
        JSON.stringify(store.layout.getPanelTabIds(monitorPanelId!)),
        JSON.stringify([tabId]),
        "future monitor panel should automatically host the background SSH tab",
      );
      assertEqual(
        store.layout.getPanelActiveTabId(filesystemPanelId!),
        tabId,
        "future filesystem panel should activate the background SSH tab",
      );
      assertEqual(
        store.layout.getPanelActiveTabId(monitorPanelId!),
        tabId,
        "future monitor panel should activate the background SSH tab",
      );
    },
  );

  await runCase(
    "filesystem and monitor panels retain every terminal-derived tab exactly once including exited tabs",
    () => {
      const store = new AppStore();
      (store.layout as any).saveLayoutDebounced = () => {};
      store.layout.setViewport(1800, 1000);
      (store as any).terminalTabs = [
        {
          id: "term-ready",
          title: "Ready Host",
          config: {
            type: "ssh",
            id: "term-ready",
            title: "Ready Host",
            cols: 80,
            rows: 24,
          },
          capabilities: { supportsFilesystem: true, supportsMonitor: true },
          runtimeState: "ready",
        },
        {
          id: "term-exited",
          title: "Exited Host",
          config: {
            type: "ssh",
            id: "term-exited",
            title: "Exited Host",
            cols: 80,
            rows: 24,
          },
          capabilities: { supportsFilesystem: true, supportsMonitor: true },
          runtimeState: "exited",
          lastExitCode: 255,
        },
      ];
      store.terminalTabsHydrated = true;
      const filesystemPanelIds = ["panel-filesystem-a", "panel-filesystem-b"];
      const monitorPanelId = "panel-monitor";
      (store.layout as any).tree = {
        schemaVersion: 2,
        root: {
          type: "split",
          id: "root-derived-tab-ownership",
          direction: "horizontal",
          children: [
            {
              type: "panel",
              id: "node-filesystem-a",
              panel: {
                id: filesystemPanelIds[0],
                kind: "filesystem",
              },
            },
            {
              type: "panel",
              id: "node-filesystem-b",
              panel: {
                id: filesystemPanelIds[1],
                kind: "filesystem",
              },
            },
            {
              type: "panel",
              id: "node-monitor",
              panel: { id: monitorPanelId, kind: "monitor" },
            },
          ],
          sizes: [34, 33, 33],
        },
        focusedPanelId: filesystemPanelIds[0],
        panelTabs: {
          [filesystemPanelIds[0]!]: {
            tabIds: ["term-ready", "term-exited"],
            activeTabId: "term-ready",
          },
          [filesystemPanelIds[1]!]: {
            tabIds: ["term-exited"],
            activeTabId: "term-exited",
          },
          [monitorPanelId]: {
            tabIds: ["term-ready"],
            activeTabId: "term-ready",
          },
        },
      };
      store.layout.syncPanelBindings({ persist: false });

      const assignedFilesystemIds = filesystemPanelIds.flatMap((panelId) =>
        store.layout.getPanelTabIds(panelId),
      );
      assertEqual(
        JSON.stringify(assignedFilesystemIds),
        JSON.stringify(["term-ready", "term-exited"]),
        "duplicate persisted filesystem bindings should normalize to one owner per tab",
      );
      assertEqual(
        JSON.stringify(store.layout.getPanelTabIds(monitorPanelId)),
        JSON.stringify(["term-ready", "term-exited"]),
        "the only monitor panel should hold the complete terminal-derived inventory",
      );
      assertCondition(
        store.fileSystemTabs.some(
          (tab) =>
            tab.id === "term-exited" && tab.runtimeState === "exited",
        ),
        "an exited terminal should remain available to render as a disconnected filesystem tab",
      );
      assertCondition(
        store.monitorTabs.some(
          (tab) =>
            tab.id === "term-exited" && tab.runtimeState === "exited",
        ),
        "an exited terminal should remain available to render as a disconnected monitor tab",
      );
    },
  );

  await runCase(
    "terminal title uniqueness preserves numeric suffixes in user titles",
    () => {
      const store = new AppStore();
      (store as any).terminalTabs = [
        {
          id: "gpu-root",
          title: "GPU",
          config: {
            type: "ssh",
            id: "gpu-root",
            title: "GPU",
            cols: 80,
            rows: 24,
          },
          capabilities: { supportsFilesystem: true, supportsMonitor: true },
          runtimeState: "ready",
        },
        {
          id: "gpu-a",
          title: "GPU (8)",
          config: {
            type: "ssh",
            id: "gpu-a",
            title: "GPU (8)",
            cols: 80,
            rows: 24,
          },
          capabilities: { supportsFilesystem: true, supportsMonitor: true },
          runtimeState: "ready",
        },
      ];

      assertEqual(
        store.getUniqueTitle("GPU (8)"),
        "GPU (8) (1)",
        "numeric suffixes in user-provided terminal titles should be preserved",
      );
    },
  );

  await runCase(
    "collectPersistedChatInventoryState preserves focused chat active tab",
    async () => {
      const store = new AppStore();
      const layoutTree = buildPersistedTree({
        focusedPanelId: "panel-chat-b",
      });

      const state = (store as any).collectPersistedChatInventoryState({
        v2: layoutTree,
      });
      assertEqual(
        JSON.stringify(state.tabIds),
        JSON.stringify(["chat-a", "chat-b", "chat-c"]),
        "chat tab ids should preserve persisted ordering by panel binding",
      );
      assertEqual(
        state.preferredActiveTabId,
        "chat-c",
        "focused chat panel active tab should be restored as preferred active tab",
      );
    },
  );

  await runCase(
    "collectPersistedChatInventoryState falls back to first available active chat tab",
    async () => {
      const store = new AppStore();
      const layoutTree = buildPersistedTree({
        focusedPanelId: "panel-terminal",
      });

      const state = (store as any).collectPersistedChatInventoryState({
        v2: layoutTree,
      });
      assertEqual(
        state.preferredActiveTabId,
        "chat-a",
        "first available active chat tab should be used when focused panel is not chat",
      );
    },
  );

  await runCase(
    "ChatStore hydration honors preferred active session id",
    async () => {
      const chatStore = new ChatStore();
      chatStore.hydrateSessionInventoryFromLayout(
        ["chat-a", "chat-b", "chat-c"],
        "chat-c",
      );
      assertEqual(
        chatStore.activeSessionId,
        "chat-c",
        "preferred active chat session should win over default first tab fallback",
      );
    },
  );

  await runCase(
    "creating a chat in one panel preserves the active chat in other panels",
    async () => {
      const store = new AppStore();
      const layoutTree = buildPersistedTree({
        focusedPanelId: "panel-chat-b",
      });
      layoutTree.panelTabs = {
        ...layoutTree.panelTabs,
        "panel-chat-a": {
          tabIds: ["chat-a", "chat-b"],
          activeTabId: "chat-b",
        },
        "panel-chat-b": {
          tabIds: ["chat-c"],
          activeTabId: "chat-c",
        },
      };
      store.settings = { layout: { v2: layoutTree } } as any;
      store.chat.hydrateSessionInventoryFromLayout(
        ["chat-a", "chat-b", "chat-c"],
        "chat-c",
      );
      (store as any).lastKnownChatSessionIds = new Set([
        "chat-a",
        "chat-b",
        "chat-c",
      ]);
      (store as any).shouldPersistLayout = () => false;
      store.layout.bootstrap();

      const newSessionId = store.chat.createSession("New Chat", {
        activate: false,
      });
      store.layout.attachTabToPanel("chat", newSessionId, "panel-chat-b");

      assertEqual(
        store.layout.getPanelActiveTabId("panel-chat-a"),
        "chat-b",
        "creating a chat in panel B must not change panel A's active chat",
      );
      assertEqual(
        store.layout.getPanelActiveTabId("panel-chat-b"),
        newSessionId,
        "the new chat should become active in the panel where it was created",
      );
    },
  );

  await runCase(
    "AppStore bootstrap passes preferred active chat id into hydration",
    async () => {
      const layoutTree = buildPersistedTree({
        focusedPanelId: "panel-chat-b",
      });
      let isGyllMissing = true;
      let changeGyllCommand = () => {};
      installBootstrapWindowMock(layoutTree, {
        isGyllMissing: () => isGyllMissing,
        onGyllCommandChangedRegister: (callback) => {
          changeGyllCommand = callback;
        },
      });

      const store = new AppStore();
      (store.layout as any).bootstrap = () => {};
      (store.layout as any).syncPanelBindings = () => {};
      (store as any).loadTools = async () => {};
      (store as any).loadSkills = async () => {};
      (store as any).loadMemory = async () => {};
      (store as any).loadCommandPolicyLists = async () => {};
      (store as any).loadAccessTokens = async () => {};
      (store as any).loadVersionState = async () => {};
      let finishVersionCheck = () => {};
      (store as any).checkVersion = () =>
        new Promise<void>((resolve) => {
          finishVersionCheck = resolve;
        });

      const originalHydrate = store.chat.hydrateSessionInventoryFromLayout.bind(
        store.chat,
      );
      let capturedHydrationArgs: {
        tabIds: string[];
        preferredActiveSessionId: string | null;
      } | null = null;
      store.chat.hydrateSessionInventoryFromLayout = ((
        tabIds: string[],
        preferredActiveSessionId?: string | null,
      ) => {
        capturedHydrationArgs = {
          tabIds: [...tabIds],
          preferredActiveSessionId: preferredActiveSessionId ?? null,
        };
        originalHydrate(tabIds, preferredActiveSessionId);
      }) as ChatStore["hydrateSessionInventoryFromLayout"];

      await store.bootstrap();
      const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
      await settle();
      assertEqual(
        store.gyllSkill.isOffered,
        false,
        "the gyll skill should wait for the version check, which has a dialog of its own",
      );
      finishVersionCheck();
      await settle();
      assertEqual(
        store.gyllSkill.isOffered,
        true,
        "the main window should ask about the gyll skill",
      );
      isGyllMissing = false;
      changeGyllCommand();
      await settle();
      assertEqual(
        store.gyllSkill.state?.isCommandMissing,
        false,
        "a gyll command installed from the menu should be known at once",
      );
      assertCondition(
        !!capturedHydrationArgs,
        "bootstrap should hydrate chat inventory exactly once",
      );
      const hydrationArgs = capturedHydrationArgs || {
        tabIds: [],
        preferredActiveSessionId: null,
      };
      assertEqual(
        JSON.stringify(hydrationArgs.tabIds),
        JSON.stringify(["chat-a", "chat-b", "chat-c"]),
        "bootstrap should pass persisted chat tab ids in deterministic order",
      );
      assertEqual(
        hydrationArgs.preferredActiveSessionId,
        "chat-c",
        "bootstrap should pass preferred active chat session id to hydration",
      );
    },
  );

  await runCase(
    "AppStore bootstrap hydrates restored chat tabs with persisted titles/messages",
    async () => {
      const layoutTree = buildPersistedTree({
        focusedPanelId: "panel-chat-b",
      });
      const loadChatSessionCalls: string[] = [];
      installBootstrapWindowMock(layoutTree, {
        allChatHistory: [
          { id: "chat-a", title: "Alpha Chat" },
          { id: "chat-b", title: "Beta Chat" },
          { id: "chat-c", title: "Gamma Chat" },
        ],
        uiMessagesBySessionId: {
          "chat-a": [
            {
              id: "msg-a1",
              role: "user",
              type: "text",
              content: "hello",
              timestamp: 1,
            },
          ],
          "chat-b": [
            {
              id: "msg-b1",
              role: "assistant",
              type: "text",
              content: "ok",
              timestamp: 2,
            },
          ],
          "chat-c": [
            {
              id: "msg-c1",
              role: "user",
              type: "text",
              content: "resume",
              timestamp: 3,
            },
          ],
        },
        runtimeSnapshotsBySessionId: {
          "chat-c": {
            id: "chat-c",
            isBusy: true,
            lockedProfileId: "profile-1",
          },
        },
        loadChatSessionCalls,
      });

      const store = new AppStore();
      (store.layout as any).bootstrap = () => {};
      (store.layout as any).syncPanelBindings = () => {};
      (store as any).loadTools = async () => {};
      (store as any).loadSkills = async () => {};
      (store as any).loadMemory = async () => {};
      (store as any).loadCommandPolicyLists = async () => {};
      (store as any).loadAccessTokens = async () => {};
      (store as any).loadVersionState = async () => {};
      (store as any).checkVersion = async () => {};

      await store.bootstrap();

      assertEqual(
        store.chat.getSessionById("chat-a")?.title,
        "Alpha Chat",
        "restored chat-a title should be hydrated",
      );
      assertEqual(
        store.chat.getSessionById("chat-b")?.title,
        "Beta Chat",
        "restored chat-b title should be hydrated",
      );
      assertEqual(
        store.chat.getSessionById("chat-c")?.title,
        "Gamma Chat",
        "restored chat-c title should be hydrated",
      );
      assertEqual(
        store.chat.getSessionById("chat-c")?.messageIds.length,
        1,
        "restored chat-c messages should be hydrated",
      );
      assertEqual(
        store.chat.activeSessionId,
        "chat-c",
        "preferred active restored tab should stay active after hydration",
      );
      assertEqual(
        JSON.stringify(loadChatSessionCalls),
        JSON.stringify(["chat-c"]),
        "bootstrap should load runtime backend context for active restored chat session",
      );
    },
  );

  await runCase(
    "reconcileTerminalTabs pins unresolved terminal panels only on first hydration",
    async () => {
      const store = new AppStore();
      let missingCallCount = 0;
      let pinCallCount = 0;
      let capturedIncomingIds: string[] = [];
      let capturedPinnedPanels: string[] = [];

      (store.layout as any).getPanelsWithMissingTabBindings = (
        _kind: string,
        ownerTabIds: string[],
      ) => {
        missingCallCount += 1;
        capturedIncomingIds = [...ownerTabIds];
        return ["panel-term-missing"];
      };
      (store.layout as any).pinPanelsAsRestorePlaceholder = (
        panelIds: string[],
      ) => {
        pinCallCount += 1;
        capturedPinnedPanels = [...panelIds];
      };
      (store.layout as any).syncPanelBindings = () => {};

      store.reconcileTerminalTabs({
        terminals: [
          {
            id: "term-1",
            title: "Local",
            type: "local",
            cols: 80,
            rows: 24,
            runtimeState: "ready",
          },
        ],
      } as any);

      assertEqual(
        missingCallCount,
        1,
        "first hydration should detect unresolved terminal panels",
      );
      assertEqual(
        pinCallCount,
        1,
        "first hydration should pin unresolved terminal panels",
      );
      assertEqual(
        JSON.stringify(capturedIncomingIds),
        JSON.stringify(["term-1"]),
        "incoming ids should be forwarded to layout",
      );
      assertEqual(
        JSON.stringify(capturedPinnedPanels),
        JSON.stringify(["panel-term-missing"]),
        "layout should receive unresolved panel ids",
      );

      store.reconcileTerminalTabs({
        terminals: [
          {
            id: "term-1",
            title: "Local",
            type: "local",
            cols: 120,
            rows: 40,
            runtimeState: "ready",
          },
        ],
      } as any);

      assertEqual(
        missingCallCount,
        1,
        "subsequent updates should not re-run first hydration placeholder detection",
      );
      assertEqual(
        pinCallCount,
        1,
        "subsequent updates should not re-pin placeholders",
      );
    },
  );

  await runCase(
    "reconcileTerminalTabs keeps display titles unique across duplicate backend titles",
    () => {
      const store = new AppStore();
      (store.layout as any).getPanelsWithMissingTabBindings = () => [];
      (store.layout as any).pinPanelsAsRestorePlaceholder = () => {};
      (store.layout as any).syncPanelBindings = () => {};

      const duplicatePayload = {
        terminals: [
          {
            id: "local-a",
            title: "Local (1)",
            type: "local",
            cols: 80,
            rows: 24,
            runtimeState: "ready",
          },
          {
            id: "local-b",
            title: "Local (1)",
            type: "local",
            cols: 80,
            rows: 24,
            runtimeState: "ready",
          },
          {
            id: "local-c",
            title: "Local (3)",
            type: "local",
            cols: 80,
            rows: 24,
            runtimeState: "ready",
          },
        ],
      } as any;

      store.reconcileTerminalTabs(duplicatePayload);
      assertEqual(
        JSON.stringify(store.terminalTabs.map((tab) => tab.title)),
        JSON.stringify(["Local (1)", "Local (1) (1)", "Local (3)"]),
        "duplicate backend terminal titles should keep user numeric suffixes intact",
      );

      store.reconcileTerminalTabs(duplicatePayload);
      assertEqual(
        JSON.stringify(store.terminalTabs.map((tab) => tab.title)),
        JSON.stringify(["Local (1)", "Local (1) (1)", "Local (3)"]),
        "repeated duplicate backend snapshots should keep stable display titles",
      );
      assertEqual(
        JSON.stringify(store.terminalTabs.map((tab) => tab.config.title)),
        JSON.stringify(["Local (1)", "Local (1) (1)", "Local (3)"]),
        "terminal configs should carry the unique display title",
      );
    },
  );

  await runCase(
    "AppStore bootstrap should buffer ui updates emitted during chat hydration",
    async () => {
      const layoutTree = buildPersistedTree({
        focusedPanelId: "panel-chat-b",
      });
      let uiUpdateHandler: ((action: any) => void) | null = null;
      let resolveHydrationGate: (() => void) | null = null;
      const hydrationGate = new Promise<void>((resolve) => {
        resolveHydrationGate = resolve;
      });

      installBootstrapWindowMock(layoutTree, {
        allChatHistory: [
          { id: "chat-a", title: "Alpha Chat" },
          { id: "chat-b", title: "Beta Chat" },
          { id: "chat-c", title: "Gamma Chat" },
        ],
        onUiUpdateRegister: (callback) => {
          uiUpdateHandler = callback;
        },
        getUiMessages: async (sessionId: string) => {
          if (sessionId === "chat-c") {
            await hydrationGate;
          }
          return [];
        },
      });

      const store = new AppStore();
      (store.layout as any).bootstrap = () => {};
      (store.layout as any).syncPanelBindings = () => {};
      (store as any).loadTools = async () => {};
      (store as any).loadSkills = async () => {};
      (store as any).loadMemory = async () => {};
      (store as any).loadCommandPolicyLists = async () => {};
      (store as any).loadAccessTokens = async () => {};
      (store as any).loadVersionState = async () => {};
      (store as any).checkVersion = async () => {};

      const bootstrapPromise = store.bootstrap();
      for (let i = 0; i < 20 && !uiUpdateHandler; i += 1) {
        await Promise.resolve();
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      assertCondition(
        !!uiUpdateHandler,
        "bootstrap should register ui update listener before hydration awaits",
      );

      uiUpdateHandler!({
        type: "ADD_MESSAGE",
        sessionId: "chat-c",
        message: {
          id: "msg-during-hydration",
          role: "assistant",
          type: "text",
          content: "streaming while hydrating",
          timestamp: 10,
        },
      });

      resolveHydrationGate!();

      await bootstrapPromise;

      const restoredSession = store.chat.getSessionById("chat-c");
      assertCondition(
        !!restoredSession,
        "restored session should exist after bootstrap",
      );
      assertCondition(
        restoredSession?.messageIds.includes("msg-during-hydration"),
        "ui update emitted during hydration should be replayed after hydration",
      );
    },
  );

  await runCase(
    "AppStore bootstrap listens to the backend's settings broadcasts once it shows the settings, while the chats still load",
    async () => {
      const originalWindow = (globalThis as any).window;
      let settingsUpdatedHandler: ((settings: any) => void) | null = null;
      let hydrating = false;
      let releaseHydration!: () => void;
      const hydrationGate = new Promise<void>((resolve) => {
        releaseHydration = resolve;
      });
      try {
        installBootstrapWindowMock(buildPersistedTree({ focusedPanelId: "panel-chat-b" }), {
          allChatHistory: [
            { id: "chat-a", title: "Alpha Chat" },
            { id: "chat-b", title: "Beta Chat" },
            { id: "chat-c", title: "Gamma Chat" },
          ],
          onSettingsUpdatedRegister: (callback) => {
            settingsUpdatedHandler = callback;
          },
          getUiMessages: async (sessionId: string) => {
            if (sessionId === "chat-c") {
              hydrating = true;
              await hydrationGate;
            }
            return [];
          },
        });
        const store = new AppStore();
        (store.layout as any).bootstrap = () => {};
        (store.layout as any).syncPanelBindings = () => {};
        (store as any).loadTools = async () => {};
        (store as any).loadSkills = async () => {};
        (store as any).loadMemory = async () => {};
        (store as any).loadCommandPolicyLists = async () => {};
        (store as any).loadAccessTokens = async () => {};
        (store as any).loadVersionState = async () => {};
        (store as any).checkVersion = async () => {};

        const bootstrapPromise = store.bootstrap();
        for (let i = 0; i < 50 && !hydrating; i += 1) {
          await new Promise((resolve) => setTimeout(resolve, 0));
        }
        assertCondition(hydrating, "precondition: the chats are still loading");
        assertCondition(!!settingsUpdatedHandler, "the settings broadcasts are listened to while the chats load");
        const models = {
          items: [],
          profiles: [{ id: "profile-elsewhere", name: "Elsewhere", globalModelId: "model-x" }],
          activeProfileId: "profile-elsewhere",
        };
        settingsUpdatedHandler!({ models });
        assertEqual(
          (store.settings as any)?.models?.activeProfileId,
          "profile-elsewhere",
          "a broadcast while the chats load is shown",
        );
        releaseHydration();
        await bootstrapPromise;
        assertEqual(
          (store.settings as any)?.models?.activeProfileId,
          "profile-elsewhere",
          "and still once the window has started",
        );
      } finally {
        (globalThis as any).window = originalWindow;
      }
    },
  );

  await runCase(
    "AppStore bootstrap replay should not duplicate messages already present in hydrated snapshot",
    async () => {
      const layoutTree = buildPersistedTree({
        focusedPanelId: "panel-chat-b",
      });
      let uiUpdateHandler: ((action: any) => void) | null = null;
      let resolveHydrationGate: (() => void) | null = null;
      const hydrationGate = new Promise<void>((resolve) => {
        resolveHydrationGate = resolve;
      });

      installBootstrapWindowMock(layoutTree, {
        allChatHistory: [
          { id: "chat-a", title: "Alpha Chat" },
          { id: "chat-b", title: "Beta Chat" },
          { id: "chat-c", title: "Gamma Chat" },
        ],
        onUiUpdateRegister: (callback) => {
          uiUpdateHandler = callback;
        },
        getUiMessages: async (sessionId: string) => {
          if (sessionId === "chat-c") {
            await hydrationGate;
            return [
              {
                id: "msg-shared",
                role: "assistant",
                type: "text",
                content: "shared message",
                timestamp: 20,
              },
            ];
          }
          return [];
        },
      });

      const store = new AppStore();
      (store.layout as any).bootstrap = () => {};
      (store.layout as any).syncPanelBindings = () => {};
      (store as any).loadTools = async () => {};
      (store as any).loadSkills = async () => {};
      (store as any).loadMemory = async () => {};
      (store as any).loadCommandPolicyLists = async () => {};
      (store as any).loadAccessTokens = async () => {};
      (store as any).loadVersionState = async () => {};
      (store as any).checkVersion = async () => {};

      const bootstrapPromise = store.bootstrap();
      for (let i = 0; i < 20 && !uiUpdateHandler; i += 1) {
        await Promise.resolve();
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      assertCondition(
        !!uiUpdateHandler,
        "bootstrap should register ui update listener before hydration awaits",
      );

      uiUpdateHandler!({
        type: "ADD_MESSAGE",
        sessionId: "chat-c",
        message: {
          id: "msg-shared",
          role: "assistant",
          type: "text",
          content: "shared message",
          timestamp: 20,
        },
      });

      resolveHydrationGate!();
      await bootstrapPromise;

      const restoredSession = store.chat.getSessionById("chat-c");
      assertCondition(
        !!restoredSession,
        "restored session should exist after bootstrap",
      );
      const duplicateCount =
        restoredSession?.messageIds.filter((id) => id === "msg-shared")
          .length || 0;
      assertEqual(
        duplicateCount,
        1,
        "deferred replay should not duplicate hydrated message ids",
      );
    },
  );

  await runCase(
    "detached bootstrap restores filesystem visibility after terminal hydration",
    async () => {
      const originalWindow = (globalThis as any).window;
      const originalContext = {
        role: WINDOW_CONTEXT.role,
        detachedStateToken: WINDOW_CONTEXT.detachedStateToken,
        sourceClientId: WINDOW_CONTEXT.sourceClientId,
      };
      const localStorageState = new Map<string, string>();
      const sessionStorageState = new Map<string, string>();
      const token = "detached-fs-bootstrap";
      const detachedLayoutTree: LayoutTree = {
        schemaVersion: 2,
        root: {
          type: "panel",
          id: "node-fs",
          panel: { id: "panel-fs", kind: "filesystem" },
        },
        focusedPanelId: "panel-fs",
        panelTabs: {
          "panel-fs": {
            tabIds: ["term-a"],
            activeTabId: "term-a",
          },
        },
      };

      try {
        installBootstrapWindowMock(buildPersistedTree());
        (globalThis as any).window.localStorage =
          createStorage(localStorageState);
        (globalThis as any).window.sessionStorage =
          createStorage(sessionStorageState);
        installDetachedWindowHandoff(token, {
          sourceClientId: "win-main",
          layoutTree: detachedLayoutTree,
          createdAt: 123,
        });
        (WINDOW_CONTEXT as any).role = "detached";
        (WINDOW_CONTEXT as any).detachedStateToken = token;
        (WINDOW_CONTEXT as any).sourceClientId = "win-main";

        const store = new AppStore();
        (store.layout as any).bootstrap = () => {};
        (store.layout as any).syncPanelBindings = () => {};
        (store as any).loadTools = async () => {};
        (store as any).loadSkills = async () => {};
        (store as any).loadMemory = async () => {};
        (store as any).loadCommandPolicyLists = async () => {};
        (store as any).loadAccessTokens = async () => {};
        (store as any).loadVersionState = async () => {};
        (store as any).loadMobileWebStatus = async () => {};
        (store as any).checkVersion = async () => {};

        await store.bootstrap();

        assertEqual(
          JSON.stringify(store.getOwnedTabIds("filesystem")),
          JSON.stringify(["term-a"]),
          "detached bootstrap should restore file-capable terminal visibility for filesystem panels",
        );
        await new Promise((resolve) => setTimeout(resolve, 0));
        assertEqual(
          store.gyllSkill.isOffered,
          false,
          "only the main window should ask about the gyll skill",
        );
      } finally {
        (WINDOW_CONTEXT as any).role = originalContext.role;
        (WINDOW_CONTEXT as any).detachedStateToken =
          originalContext.detachedStateToken;
        (WINDOW_CONTEXT as any).sourceClientId = originalContext.sourceClientId;
        (globalThis as any).window = originalWindow;
      }
    },
  );

  await runCase(
    "detached bootstrap materializes terminal snapshots before backend runtime exists",
    async () => {
      const originalWindow = (globalThis as any).window;
      const originalContext = {
        role: WINDOW_CONTEXT.role,
        detachedStateToken: WINDOW_CONTEXT.detachedStateToken,
        sourceClientId: WINDOW_CONTEXT.sourceClientId,
      };
      const localStorageState = new Map<string, string>();
      const sessionStorageState = new Map<string, string>();
      const token = "detached-ssh-bootstrap";
      const detachedLayoutTree: LayoutTree = {
        schemaVersion: 2,
        root: {
          type: "panel",
          id: "node-terminal",
          panel: { id: "panel-terminal-detached", kind: "terminal" },
        },
        focusedPanelId: "panel-terminal-detached",
        panelTabs: {
          "panel-terminal-detached": {
            tabIds: ["ssh-detached"],
            activeTabId: "ssh-detached",
          },
        },
      };

      try {
        installBootstrapWindowMock(buildPersistedTree(), {
          terminalListPayload: { terminals: [] },
        });
        (globalThis as any).window.localStorage =
          createStorage(localStorageState);
        (globalThis as any).window.sessionStorage =
          createStorage(sessionStorageState);
        installDetachedWindowHandoff(token, {
          sourceClientId: "win-main",
          layoutTree: detachedLayoutTree,
          createdAt: 123,
          terminalTabs: [
            {
              id: "ssh-detached",
              title: "Deploy Host",
              config: {
                type: "ssh",
                id: "ssh-detached",
                title: "Deploy Host",
                cols: 120,
                rows: 32,
                host: "deploy.example.test",
                port: 22,
                username: "deploy",
                authMethod: "password",
              } as any,
              connectionRef: { type: "ssh", entryId: "ssh-entry" },
              runtimeState: "initializing",
            },
          ],
        });
        (WINDOW_CONTEXT as any).role = "detached";
        (WINDOW_CONTEXT as any).detachedStateToken = token;
        (WINDOW_CONTEXT as any).sourceClientId = "win-main";

        const store = new AppStore();
        (store.layout as any).bootstrap = () => {};
        (store.layout as any).syncPanelBindings = () => {};
        (store as any).loadTools = async () => {};
        (store as any).loadSkills = async () => {};
        (store as any).loadMemory = async () => {};
        (store as any).loadCommandPolicyLists = async () => {};
        (store as any).loadAccessTokens = async () => {};
        (store as any).loadVersionState = async () => {};
        (store as any).loadMobileWebStatus = async () => {};
        (store as any).checkVersion = async () => {};

        await store.bootstrap();

        assertEqual(
          JSON.stringify(store.getOwnedTabIds("terminal")),
          JSON.stringify(["ssh-detached"]),
          "detached bootstrap should expose the transferred SSH terminal tab",
        );
        assertEqual(
          store.activeTerminalId,
          "ssh-detached",
          "detached bootstrap should activate the transferred SSH terminal tab",
        );
        assertEqual(
          (store.terminalTabs[0]?.config as any).host,
          "deploy.example.test",
          "detached bootstrap should preserve the SSH config needed to create the runtime",
        );
      } finally {
        (WINDOW_CONTEXT as any).role = originalContext.role;
        (WINDOW_CONTEXT as any).detachedStateToken =
          originalContext.detachedStateToken;
        (WINDOW_CONTEXT as any).sourceClientId = originalContext.sourceClientId;
        (globalThis as any).window = originalWindow;
      }
    },
  );

  await runCase(
    "a window opened for a command shows it in its terminal, and does not ask for the keyboard",
    async () => {
      const originalWindow = (globalThis as any).window;
      const originalContext = {
        role: WINDOW_CONTEXT.role,
        detachedStateToken: WINDOW_CONTEXT.detachedStateToken,
        sourceClientId: WINDOW_CONTEXT.sourceClientId,
      };
      const token = "detached-with-command";
      try {
        const terminal = {
          id: "term-moved",
          title: "Moved",
          type: "local",
          cols: 80,
          rows: 24,
          runtimeState: "ready",
        };
        installBootstrapWindowMock(buildPersistedTree(), {
          terminalListPayload: { terminals: [terminal] },
        });
        (globalThis as any).window.sessionStorage = createStorage(new Map());
        const command = { messageId: "call-1" };
        installDetachedWindowHandoff(
          token,
          JSON.stringify({
            sourceClientId: "win-main",
            layoutTree: buildDetachedLayoutTree("terminal", {
              tabIds: ["term-moved"],
              activeTabId: "term-moved",
            }),
            createdAt: 1,
            terminalCommand: { terminalId: "term-moved", command },
          }),
        );
        (WINDOW_CONTEXT as any).role = "detached";
        (WINDOW_CONTEXT as any).detachedStateToken = token;
        (WINDOW_CONTEXT as any).sourceClientId = "win-main";

        const store = new AppStore();
        await store.bootstrap();
        assertEqual(
          JSON.stringify([
            store.terminalCommandRequest?.terminalId,
            store.terminalCommandRequest?.command,
          ]),
          JSON.stringify(["term-moved", command]),
          "its terminal is asked for the command",
        );
        assertEqual(store.tabFocusRequest, null, "the keyboard stays with the chat");
      } finally {
        (WINDOW_CONTEXT as any).role = originalContext.role;
        (WINDOW_CONTEXT as any).detachedStateToken =
          originalContext.detachedStateToken;
        (WINDOW_CONTEXT as any).sourceClientId = originalContext.sourceClientId;
        (globalThis as any).window = originalWindow;
      }
    },
  );

  await runCase(
    "a detached window without its state closes instead of booting the main workspace",
    async () => {
      const originalWindow = (globalThis as any).window;
      const originalContext = {
        role: WINDOW_CONTEXT.role,
        detachedStateToken: WINDOW_CONTEXT.detachedStateToken,
        sourceClientId: WINDOW_CONTEXT.sourceClientId,
      };
      const token = "detached-missing-state";

      try {
        installBootstrapWindowMock(buildPersistedTree());
        (globalThis as any).window.sessionStorage = createStorage(new Map());
        const handoff = installDetachedWindowHandoff(token, null);
        (WINDOW_CONTEXT as any).role = "detached";
        (WINDOW_CONTEXT as any).detachedStateToken = token;
        (WINDOW_CONTEXT as any).sourceClientId = "win-main";

        const store = new AppStore();
        let layoutBootstrapped = false;
        (store.layout as any).bootstrap = () => {
          layoutBootstrapped = true;
        };

        await store.bootstrap();

        assertEqual(
          handoff.closeCalls(),
          1,
          "the window should close itself when its state is unavailable",
        );
        assertEqual(
          store.isBootstrapped,
          false,
          "the window must not bootstrap without its state",
        );
        assertEqual(
          layoutBootstrapped,
          false,
          "the main workspace layout must never be built in a detached window",
        );

        // A state the window cannot read, a bootstrap that fails, or a history
        // migration that ended in an error: the window closes without
        // reporting any tabs (the main process then returns the ones it was
        // handed to its source window), and never falls back to a default
        // workspace with a new local tab.
        for (const failure of ["unreadable-state", "bootstrap-throws", "migration-error"] as const) {
          installBootstrapWindowMock(buildPersistedTree());
          (globalThis as any).window.sessionStorage = createStorage(new Map());
          const failing = installDetachedWindowHandoff(
            token,
            failure === "unreadable-state"
              ? '{"not":"a detached state"}'
              : JSON.stringify({
                  sourceClientId: "win-main",
                  layoutTree: buildPersistedTree(),
                  createdAt: 1,
                }),
          );
          const published: unknown[] = [];
          (globalThis as any).window.gyshell.windowing.updateTabOwnership = async (
            ownership: unknown,
          ) => {
            published.push(ownership);
            return { ok: true, registered: true };
          };
          if (failure === "bootstrap-throws") {
            (globalThis as any).window.gyshell.settings.get = async () => {
              throw new Error("settings unavailable");
            };
          } else if (failure === "migration-error") {
            (globalThis as any).window.gyshell.historyMigration.waitUntilSettled =
              async () => ({ status: "error", ready: false, active: false, blocking: true });
          }
          const listener = new BroadcastChannel(WINDOWING_BROADCAST_CHANNEL);
          const broadcast = new Promise<unknown>((resolve) => {
            listener.onmessage = (event) => resolve(event.data);
            setTimeout(() => resolve(null), 300);
          });
          const originalConsoleError = console.error;
          console.error = () => {};
          try {
            const failingStore = new AppStore();
            await failingStore.bootstrap();
            failingStore.publishDetachedTabOwnership();
            assertEqual(failing.closeCalls(), 1, `${failure}: the window should close`);
            assertEqual(
              published.length,
              0,
              `${failure}: an unbooted window reports no tabs, so the main process hands back the ones it was handed`,
            );
            assertEqual(
              await broadcast,
              null,
              `${failure}: the window itself broadcasts no handback (the main process owns it)`,
            );
            assertEqual(
              failingStore.terminalTabs.length,
              0,
              `${failure}: no fallback local tab is created in a detached window`,
            );
          } finally {
            console.error = originalConsoleError;
            listener.close();
          }
        }
      } finally {
        (WINDOW_CONTEXT as any).role = originalContext.role;
        (WINDOW_CONTEXT as any).detachedStateToken =
          originalContext.detachedStateToken;
        (WINDOW_CONTEXT as any).sourceClientId = originalContext.sourceClientId;
        (globalThis as any).window = originalWindow;
      }
    },
  );

  await runCase(
    "the main window shows again the tabs a closed detached window was handed",
    () => {
      const store = new AppStore();
      (store as any).windowClientId = "win-main";
      const suppressed = (store as any).suppressedTabIdsByKind as Record<string, Set<string>>;
      store.suppressTabs("terminal", ["term-moved"], { syncLayout: false });
      assertEqual(suppressed.terminal.has("term-moved"), true, "the handed-over tab is hidden");

      store.reclaimDetachedTabs("win-other", { terminal: ["term-moved"] });
      assertEqual(
        suppressed.terminal.has("term-moved"),
        true,
        "tabs handed over by another window are not this window's to show",
      );

      store.reclaimDetachedTabs("win-main", { terminal: ["term-moved"] });
      assertEqual(suppressed.terminal.has("term-moved"), false, "the source window shows its tab again");

      const detached = new AppStore();
      (detached as any).windowRole = "detached";
      (detached as any).windowClientId = "win-main";
      detached.suppressTabs("terminal", ["term-moved"], { syncLayout: false });
      detached.reclaimDetachedTabs("win-main", { terminal: ["term-moved"] });
      assertEqual(
        ((detached as any).suppressedTabIdsByKind as Record<string, Set<string>>).terminal.has("term-moved"),
        true,
        "only the main window reclaims",
      );
    },
  );

  await runCase(
    "a detached window publishes its tabs only after it booted from its state",
    async () => {
      const originalWindow = (globalThis as any).window;
      const originalContext = {
        role: WINDOW_CONTEXT.role,
        detachedStateToken: WINDOW_CONTEXT.detachedStateToken,
        sourceClientId: WINDOW_CONTEXT.sourceClientId,
      };
      const token = "detached-publish-gate";
      const detachedLayoutTree: LayoutTree = {
        schemaVersion: 2,
        root: {
          type: "panel",
          id: "node-chat",
          panel: { id: "panel-chat", kind: "chat" },
        },
        focusedPanelId: "panel-chat",
        panelTabs: {
          "panel-chat": { tabIds: ["chat-moved"], activeTabId: "chat-moved" },
        },
      };

      try {
        installBootstrapWindowMock(buildPersistedTree(), {
          allChatHistory: [{ id: "chat-moved", title: "Moved" }],
        });
        (globalThis as any).window.sessionStorage = createStorage(new Map());
        installDetachedWindowHandoff(token, {
          sourceClientId: "win-main",
          layoutTree: detachedLayoutTree,
          createdAt: 123,
        });
        const published: unknown[] = [];
        (globalThis as any).window.gyshell.windowing.updateTabOwnership = async (
          ownership: unknown,
        ) => {
          published.push(JSON.parse(JSON.stringify(ownership)));
          return { ok: true, registered: true };
        };
        (WINDOW_CONTEXT as any).role = "detached";
        (WINDOW_CONTEXT as any).detachedStateToken = token;
        (WINDOW_CONTEXT as any).sourceClientId = "win-main";

        const store = new AppStore();
        (store as any).loadTools = async () => {};
        (store as any).loadSkills = async () => {};
        (store as any).loadMemory = async () => {};
        (store as any).loadCommandPolicyLists = async () => {};
        (store as any).loadAccessTokens = async () => {};
        (store as any).loadVersionState = async () => {};
        (store as any).loadMobileWebStatus = async () => {};
        (store as any).checkVersion = async () => {};

        // What LayoutWorkspace does on mount, before bootstrap has run.
        assertEqual(
          store.canPublishDetachedWindowState,
          false,
          "a detached window that has not booted must not publish",
        );
        store.publishDetachedTabOwnership();
        assertEqual(
          published.length,
          0,
          "the empty default layout must not overwrite the ownership the main process registered",
        );

        await store.bootstrap();
        assertEqual(
          store.canPublishDetachedWindowState,
          true,
          "a booted detached window publishes",
        );
        store.publishDetachedTabOwnership();
        assertEqual(published.length, 1, "the booted window reports its tabs");
        assertEqual(
          JSON.stringify((published[0] as any).chat),
          JSON.stringify(["chat-moved"]),
          "the reported tabs come from the layout the window booted from",
        );

        // Its only panel moved to another window: the tabs are hidden here but
        // still in the panel that is about to go. They are no longer this
        // window's, so its close must not hand them back to the main window.
        store.suppressTabs("chat", ["chat-moved"], { syncLayout: false });
        assertEqual(
          JSON.stringify(store.collectAssignedTabsByKind().chat),
          JSON.stringify(["chat-moved"]),
          "the moved tab is still in the layout",
        );
        await store.publishDetachedTabOwnership();
        assertEqual(
          JSON.stringify((published[published.length - 1] as any).chat),
          JSON.stringify([]),
          "a tab handed to another window is not reported as owned",
        );

        // A failure after the window booted keeps what it shows: no main-window
        // fallback (empty inventory, new local tab), and the window stays open.
        installBootstrapWindowMock(buildPersistedTree(), {
          allChatHistory: [{ id: "chat-moved", title: "Moved" }],
        });
        (globalThis as any).window.sessionStorage = createStorage(new Map());
        const lateFailure = installDetachedWindowHandoff(token, {
          sourceClientId: "win-main",
          layoutTree: detachedLayoutTree,
          createdAt: 123,
        });
        (globalThis as any).window.gyshell.windowing.updateTabOwnership = async () => ({
          ok: true,
          registered: true,
        });
        (globalThis as any).window.gyshell.filesystem.listTransfers = async () => {
          throw new Error("transfers unavailable");
        };
        const lateStore = new AppStore();
        (lateStore as any).loadTools = async () => {};
        (lateStore as any).loadSkills = async () => {};
        (lateStore as any).loadMemory = async () => {};
        (lateStore as any).loadCommandPolicyLists = async () => {};
        (lateStore as any).loadAccessTokens = async () => {};
        (lateStore as any).loadVersionState = async () => {};
        (lateStore as any).loadMobileWebStatus = async () => {};
        (lateStore as any).checkVersion = async () => {};
        const originalConsoleError = console.error;
        console.error = () => {};
        try {
          await lateStore.bootstrap();
        } finally {
          console.error = originalConsoleError;
        }
        assertEqual(lateFailure.closeCalls(), 0, "a booted window that fails later stays open");
        assertEqual(lateStore.terminalTabs.length, 0, "no fallback local tab is created");
        assertEqual(
          JSON.stringify(lateStore.layout.getPanelIdsByKind("terminal")),
          JSON.stringify([]),
          "no terminal panel is added to the detached window",
        );
        assertEqual(
          JSON.stringify(lateStore.collectAssignedTabsByKind().chat),
          JSON.stringify(["chat-moved"]),
          "the window keeps the chat it booted with",
        );
      } finally {
        (WINDOW_CONTEXT as any).role = originalContext.role;
        (WINDOW_CONTEXT as any).detachedStateToken =
          originalContext.detachedStateToken;
        (WINDOW_CONTEXT as any).sourceClientId = originalContext.sourceClientId;
        (globalThis as any).window = originalWindow;
      }

      const mainStore = new AppStore();
      (mainStore as any).isBootstrapped = true;
      (mainStore.layout as any).isReady = true;
      assertEqual(
        mainStore.canPublishDetachedWindowState,
        false,
        "the main window never publishes detached-window state",
      );
    },
  );

  await runCase(
    "canClosePanel blocks dirty file editor when user cancels discard",
    async () => {
      const originalWindow = (globalThis as any).window;
      let confirmCalled = 0;
      (globalThis as any).window = {
        confirm: () => {
          confirmCalled += 1;
          return false;
        },
      };
      try {
        const store = new AppStore();
        (store.fileEditor as any).mode = "text";
        (store.fileEditor as any).dirty = true;
        const allowed = store.canClosePanel("fileEditor");
        assertEqual(
          allowed,
          false,
          "dirty editor close should be rejected when user cancels",
        );
        assertEqual(
          confirmCalled,
          1,
          "dirty editor close should ask for confirmation once",
        );
      } finally {
        (globalThis as any).window = originalWindow;
      }
    },
  );

  await runCase(
    "canClosePanel allows close without prompt when editor is clean",
    async () => {
      const originalWindow = (globalThis as any).window;
      let confirmCalled = 0;
      (globalThis as any).window = {
        confirm: () => {
          confirmCalled += 1;
          return true;
        },
      };
      try {
        const store = new AppStore();
        (store.fileEditor as any).mode = "text";
        (store.fileEditor as any).dirty = false;
        const allowed = store.canClosePanel("fileEditor");
        assertEqual(
          allowed,
          true,
          "clean editor close should pass immediately",
        );
        assertEqual(
          confirmCalled,
          0,
          "clean editor close should not prompt for confirmation",
        );
      } finally {
        (globalThis as any).window = originalWindow;
      }
    },
  );

  await runCase(
    "fileSystemTabs inventory includes both local and ssh terminal tabs",
    async () => {
      const store = new AppStore();
      (store.layout as any).syncPanelBindings = () => {};
      store.reconcileTerminalTabs({
        terminals: [
          {
            id: "local-1",
            title: "Local",
            type: "local",
            cols: 80,
            rows: 24,
            runtimeState: "ready",
          },
          {
            id: "ssh-1",
            title: "SSH",
            type: "ssh",
            cols: 120,
            rows: 32,
            runtimeState: "ready",
          },
        ],
      } as any);

      assertEqual(
        store.fileSystemTabs.length,
        2,
        "filesystem inventory should include local and ssh tabs",
      );
      assertCondition(
        store.fileSystemTabs.some((tab) => tab.config.type === "local"),
        "filesystem inventory should include local tab",
      );
      assertCondition(
        store.fileSystemTabs.some((tab) => tab.config.type === "ssh"),
        "filesystem inventory should include ssh tab",
      );
    },
  );

  await runCase(
    "fileSystemTabs inventory excludes terminal-only connection types",
    async () => {
      const store = new AppStore();
      (store.layout as any).syncPanelBindings = () => {};
      store.reconcileTerminalTabs({
        terminals: [
          {
            id: "local-1",
            title: "Local",
            type: "local",
            cols: 80,
            rows: 24,
            runtimeState: "ready",
          },
          {
            id: "serial-1",
            title: "Serial",
            type: "serial",
            cols: 80,
            rows: 24,
            runtimeState: "ready",
          },
        ],
      } as any);

      assertEqual(
        JSON.stringify(store.fileSystemTabs.map((tab) => tab.id)),
        JSON.stringify(["local-1"]),
        "filesystem inventory should include only file-capable terminal tabs",
      );
      assertEqual(
        JSON.stringify(store.getOwnedTabIds("filesystem")),
        JSON.stringify(["local-1"]),
        "filesystem owner ids should exclude terminal-only connection types",
      );
    },
  );

  await runCase(
    "detached getOwnedTabIds filters terminal/filesystem to detached-visible tab set",
    async () => {
      const store = new AppStore();
      (store as any).windowRole = "detached";
      (store as any).detachedVisibleTabIdsByKind = {
        chat: new Set<string>(),
        terminal: new Set<string>(["term-b"]),
        filesystem: new Set<string>(["term-b"]),
      };
      (store as any).suppressedTabIdsByKind = {
        chat: new Set<string>(),
        terminal: new Set<string>(),
        filesystem: new Set<string>(),
      };
      store.terminalTabs = [
        {
          id: "term-a",
          title: "Local A",
          config: {
            type: "local",
            id: "term-a",
            title: "Local A",
            cols: 80,
            rows: 24,
          },
          capabilities: { supportsFilesystem: true, supportsMonitor: true },
          connectionRef: { type: "local" },
          runtimeState: "ready",
        },
        {
          id: "term-b",
          title: "Local B",
          config: {
            type: "local",
            id: "term-b",
            title: "Local B",
            cols: 80,
            rows: 24,
          },
          capabilities: { supportsFilesystem: true, supportsMonitor: true },
          connectionRef: { type: "local" },
          runtimeState: "ready",
        },
      ];
      store.terminalTabsHydrated = true;

      assertEqual(
        JSON.stringify(store.getOwnedTabIds("terminal")),
        JSON.stringify(["term-b"]),
        "detached terminal owner tabs should be constrained to detached-visible set",
      );
      assertEqual(
        JSON.stringify(store.getOwnedTabIds("filesystem")),
        JSON.stringify(["term-b"]),
        "detached filesystem owner tabs should be constrained to detached-visible set",
      );
    },
  );

  await runCase(
    "detached terminal-only tabs do not mirror into filesystem visibility",
    async () => {
      const store = new AppStore();
      (store as any).windowRole = "detached";
      (store as any).detachedVisibleTabIdsByKind = {
        chat: new Set<string>(),
        terminal: new Set<string>(["term-a"]),
        filesystem: new Set<string>(["term-a"]),
      };
      store.terminalTabs = [
        {
          id: "term-a",
          title: "Local A",
          config: {
            type: "local",
            id: "term-a",
            title: "Local A",
            cols: 80,
            rows: 24,
          },
          capabilities: { supportsFilesystem: true, supportsMonitor: true },
          connectionRef: { type: "local" },
          runtimeState: "ready",
        },
        {
          id: "term-b",
          title: "Local B",
          config: {
            type: "serial",
            id: "term-b",
            title: "Local B",
            cols: 80,
            rows: 24,
          },
          capabilities: { supportsFilesystem: false },
          connectionRef: { type: "serial", entryId: "serial-entry" },
          runtimeState: "ready",
        },
      ] as any;
      store.terminalTabsHydrated = true;
      let syncCallCount = 0;
      (store.layout as any).syncPanelBindings = () => {
        syncCallCount += 1;
      };

      store.unsuppressTabs("terminal", ["term-b"]);
      assertEqual(
        JSON.stringify(
          Array.from(
            (
              (store as any).detachedVisibleTabIdsByKind
                .filesystem as Set<string>
            ).values(),
          ),
        ),
        JSON.stringify(["term-a"]),
        "terminal-only tabs should not be mirrored into detached filesystem visibility",
      );
      assertEqual(
        syncCallCount,
        1,
        "unsuppress should still trigger a single layout sync",
      );
    },
  );

  await runCase(
    "detached filesystem visibility still restores known file-capable tabs from persisted layout",
    async () => {
      const store = new AppStore();
      (store as any).windowRole = "detached";
      store.terminalTabs = [
        {
          id: "term-a",
          title: "Local A",
          config: {
            type: "local",
            id: "term-a",
            title: "Local A",
            cols: 80,
            rows: 24,
          },
          capabilities: { supportsFilesystem: true, supportsMonitor: true },
          connectionRef: { type: "local" },
          runtimeState: "ready",
        },
      ];
      const visible = (store as any).collectDetachedVisibleTabIdsByKind({
        schemaVersion: 2,
        root: {
          type: "panel",
          id: "node-fs",
          panel: { id: "panel-fs", kind: "filesystem" },
        },
        panelTabs: {
          "panel-fs": { tabIds: ["term-a"], activeTabId: "term-a" },
        },
      });

      assertEqual(
        JSON.stringify(Array.from(visible.filesystem.values())),
        JSON.stringify(["term-a"]),
        "filesystem panels in detached layouts should preserve file-capable tab visibility",
      );
    },
  );

  await runCase(
    "detached suppress/unsuppress updates detached-visible tab set for terminal/filesystem",
    async () => {
      const store = new AppStore();
      (store as any).windowRole = "detached";
      (store as any).detachedVisibleTabIdsByKind = {
        chat: new Set<string>(),
        terminal: new Set<string>(["term-a"]),
        filesystem: new Set<string>(["term-a"]),
      };
      store.terminalTabs = [
        {
          id: "term-a",
          title: "Local A",
          config: {
            type: "local",
            id: "term-a",
            title: "Local A",
            cols: 80,
            rows: 24,
          },
          capabilities: { supportsFilesystem: true, supportsMonitor: true },
          connectionRef: { type: "local" },
          runtimeState: "ready",
        },
        {
          id: "term-b",
          title: "Local B",
          config: {
            type: "local",
            id: "term-b",
            title: "Local B",
            cols: 80,
            rows: 24,
          },
          capabilities: { supportsFilesystem: true, supportsMonitor: true },
          connectionRef: { type: "local" },
          runtimeState: "ready",
        },
      ];
      store.terminalTabsHydrated = true;
      let syncCallCount = 0;
      (store.layout as any).syncPanelBindings = () => {
        syncCallCount += 1;
      };

      store.unsuppressTabs("terminal", ["term-b"]);
      assertEqual(
        JSON.stringify(store.getOwnedTabIds("terminal")),
        JSON.stringify(["term-a", "term-b"]),
        "unsuppress in detached should make tab visible inside detached terminal owner inventory",
      );
      assertEqual(
        JSON.stringify(store.getOwnedTabIds("filesystem")),
        JSON.stringify(["term-a", "term-b"]),
        "unsuppress in detached should mirror visibility to filesystem owner inventory",
      );

      store.suppressTabs("filesystem", ["term-a"]);
      assertEqual(
        JSON.stringify(store.getOwnedTabIds("terminal")),
        JSON.stringify(["term-b"]),
        "suppress in detached should hide tab from detached terminal owner inventory",
      );
      assertEqual(
        JSON.stringify(store.getOwnedTabIds("filesystem")),
        JSON.stringify(["term-b"]),
        "suppress in detached should hide tab from detached filesystem owner inventory",
      );
      assertCondition(
        syncCallCount >= 2,
        "detached visibility updates should trigger binding sync",
      );
    },
  );

  await runCase(
    "detached new chat sessions become visible to the current window immediately",
    async () => {
      const store = new AppStore();
      (store as any).windowRole = "detached";
      const existingChatIds = store.chat.sessions.map((session) => session.id);
      (store as any).detachedVisibleTabIdsByKind = {
        chat: new Set<string>(existingChatIds),
        terminal: new Set<string>(),
        filesystem: new Set<string>(),
      };
      (store as any).lastKnownChatSessionIds = new Set(existingChatIds);
      let syncCallCount = 0;
      (store.layout as any).syncPanelBindings = () => {
        syncCallCount += 1;
      };

      const sessionId = store.chat.createSession("Detached Chat");

      assertCondition(
        store.getOwnedTabIds("chat").includes(sessionId),
        "new detached chat session should be visible to detached chat owner inventory",
      );
      assertCondition(
        syncCallCount >= 1,
        "new detached chat session should trigger layout binding sync",
      );
    },
  );

  await runCase(
    "ensureTabInventoryEntry materializes missing chat sessions for cross-window drops",
    async () => {
      const store = new AppStore();
      (store as any).windowRole = "detached";
      const existingChatIds = store.chat.sessions.map((session) => session.id);
      (store as any).detachedVisibleTabIdsByKind = {
        chat: new Set<string>(existingChatIds),
        terminal: new Set<string>(),
        filesystem: new Set<string>(),
      };
      (store as any).lastKnownChatSessionIds = new Set(existingChatIds);
      (store.layout as any).syncPanelBindings = () => {};

      store.ensureTabInventoryEntry("chat", "chat-remote-new");

      assertCondition(
        !!store.chat.getSessionById("chat-remote-new"),
        "cross-window chat drop target should create a placeholder session when inventory is missing",
      );
      assertCondition(
        store.getOwnedTabIds("chat").includes("chat-remote-new"),
        "materialized chat session should be immediately visible to detached chat owner inventory",
      );
    },
  );

  await runCase(
    "ensureTabInventoryEntry materializes missing terminal inventory for cross-window drops",
    async () => {
      const store = new AppStore();
      (store as any).terminalTabs = [
        {
          id: "term-existing",
          title: "Remote Terminal",
          config: {
            type: "local",
            id: "term-existing",
            title: "Remote Terminal",
            cols: 80,
            rows: 24,
          },
          capabilities: { supportsFilesystem: true, supportsMonitor: true },
          connectionRef: { type: "local" },
          runtimeState: "ready",
        },
      ];
      (store.layout as any).syncPanelBindings = () => {};

      store.ensureTabInventoryEntry("terminal", "term-remote-new", {
        terminalTab: {
          id: "term-remote-new",
          title: "Remote Terminal",
          config: {
            type: "local",
            id: "term-remote-new",
            title: "Remote Terminal",
            cols: 80,
            rows: 24,
          },
          connectionRef: { type: "local" },
          runtimeState: "ready",
        },
      });

      assertCondition(
        store.getOwnedTabIds("terminal").includes("term-remote-new"),
        "terminal drop target should seed missing terminal inventory before backend onTabsUpdated arrives",
      );
      const materialized = store.terminalTabs.find(
        (tab) => tab.id === "term-remote-new",
      );
      assertEqual(
        materialized?.title,
        "Remote Terminal (1)",
        "transferred terminal placeholder should receive a unique title",
      );
      assertEqual(
        materialized?.config.title,
        "Remote Terminal (1)",
        "transferred terminal placeholder config should use the unique title",
      );
      assertCondition(
        store.getOwnedTabIds("filesystem").includes("term-remote-new"),
        "filesystem owner inventory should see the same shared terminal placeholder",
      );
    },
  );

  await runCase(
    "materializeTransferredTabs restores detached-created chat sessions before unsuppress",
    async () => {
      const store = new AppStore();
      (store.layout as any).syncPanelBindings = () => {};

      const restoredIds = store.materializeTransferredTabs("chat", [
        "chat-detached-new",
        "chat-detached-new",
      ]);

      assertEqual(
        JSON.stringify(restoredIds),
        JSON.stringify(["chat-detached-new"]),
        "materializeTransferredTabs should normalize duplicate transferred chat ids",
      );
      assertCondition(
        !!store.chat.getSessionById("chat-detached-new"),
        "main window should materialize detached-created chat inventory before unsuppressing it back into layout",
      );
    },
  );

  await runCase(
    "materializeTransferredTabs seeds terminal placeholders from payload snapshots",
    async () => {
      const store = new AppStore();
      (store.layout as any).syncPanelBindings = () => {};

      const restoredIds = store.materializeTransferredTabs(
        "filesystem",
        ["term-fs-remote"],
        {
          terminalTabs: [
            {
              id: "term-fs-remote",
              title: "Shared Terminal",
              config: {
                type: "local",
                id: "term-fs-remote",
                title: "Shared Terminal",
                cols: 120,
                rows: 32,
              },
              connectionRef: { type: "local" },
              runtimeState: "ready",
            },
          ],
        },
      );

      assertEqual(
        JSON.stringify(restoredIds),
        JSON.stringify(["term-fs-remote"]),
        "materializeTransferredTabs should normalize transferred terminal ids",
      );
      assertCondition(
        store.getOwnedTabIds("filesystem").includes("term-fs-remote"),
        "filesystem drop target should keep the transferred terminal placeholder visible",
      );
    },
  );

  await runCase(
    "hydrateTransferredTabEntry hydrates chat history without forcing activation",
    async () => {
      const store = new AppStore();
      let hydratedSessionId: string | null = null;
      let hydrateActivate: boolean | undefined;
      let hydrateLoadAgentContext: boolean | undefined;
      (store.chat as any).hydrateSessionFromBackend = async (
        sessionId: string,
        options?: { activate?: boolean; loadAgentContext?: boolean },
      ) => {
        hydratedSessionId = sessionId;
        hydrateActivate = options?.activate;
        hydrateLoadAgentContext = options?.loadAgentContext;
      };

      store.hydrateTransferredTabEntry("chat", "chat-remote-history");

      await Promise.resolve();

      assertCondition(
        !!store.chat.getSessionById("chat-remote-history"),
        "background hydration should still materialize a placeholder chat session first",
      );
      assertEqual(
        hydratedSessionId,
        "chat-remote-history",
        "transferred chat hydration should target the moved session id",
      );
      assertEqual(
        hydrateActivate,
        false,
        "transferred chat hydration should not steal active focus",
      );
      assertEqual(
        hydrateLoadAgentContext,
        false,
        "transferred chat hydration should not switch backend agent context during cross-window drop",
      );
    },
  );

  await runCase(
    "hydrateTransferredTabs hydrates every moved chat session in the background",
    async () => {
      const store = new AppStore();
      const hydratedSessionIds: string[] = [];
      (store.chat as any).hydrateSessionFromBackend = async (
        sessionId: string,
        options?: { activate?: boolean; loadAgentContext?: boolean },
      ) => {
        hydratedSessionIds.push(
          `${sessionId}:${String(options?.activate)}:${String(options?.loadAgentContext)}`,
        );
      };

      store.hydrateTransferredTabs("chat", ["chat-1", "chat-2"]);

      await Promise.resolve();

      assertEqual(
        JSON.stringify(hydratedSessionIds),
        JSON.stringify(["chat-1:false:false", "chat-2:false:false"]),
        "bulk transferred chat hydration should preserve the non-activating background load contract",
      );
    },
  );

  await runCase(
    "openChatSessionFromHistory restores a moved chat session to the current window",
    async () => {
      const loadChatSessionCalls: string[] = [];
      installBootstrapWindowMock(buildPersistedTree(), {
        allChatHistory: [
          { id: "chat-a", title: "Chat A" },
          { id: "chat-b", title: "Chat B" },
          { id: "chat-c", title: "Chat C" },
          { id: "chat-remote", title: "Remote Session" },
        ],
        uiMessagesBySessionId: {
          "chat-remote": [
            {
              id: "msg-remote",
              role: "assistant",
              type: "text",
              content: "Recovered remote message",
              timestamp: 1,
            },
          ],
        },
        runtimeSnapshotsBySessionId: {
          "chat-a": {
            id: "chat-a",
            title: "Chat A",
            isBusy: false,
            lockedProfileId: null,
          },
          "chat-b": {
            id: "chat-b",
            title: "Chat B",
            isBusy: false,
            lockedProfileId: null,
          },
          "chat-c": {
            id: "chat-c",
            title: "Chat C",
            isBusy: false,
            lockedProfileId: null,
          },
          "chat-remote": {
            id: "chat-remote",
            title: "Remote Session",
            isBusy: false,
            lockedProfileId: null,
          },
        },
        loadChatSessionCalls,
      });

      const store = new AppStore();
      await store.bootstrap();

      store.suppressTabs("chat", ["chat-remote"]);
      await store.openChatSessionFromHistory("chat-remote");

      assertEqual(
        store.chat.activeSessionId,
        "chat-remote",
        "history reopen should activate the restored session",
      );
      assertCondition(
        store.getOwnedTabIds("chat").includes("chat-remote"),
        "history reopen should unsuppress the moved chat session",
      );
      assertCondition(
        store.layout
          .getPanelIdsByKind("chat")
          .some((panelId) =>
            store.layout.getPanelTabIds(panelId).includes("chat-remote"),
          ),
        "history reopen should bind the restored chat session back into a chat panel",
      );
      const restoredPanelId = store.layout
        .getPanelIdsByKind("chat")
        .find((panelId) =>
          store.layout.getPanelTabIds(panelId).includes("chat-remote"),
        );
      assertEqual(
        restoredPanelId
          ? store.layout.getPanelActiveTabId(restoredPanelId)
          : null,
        "chat-remote",
        "history reopen should select the restored session in its chat panel",
      );
      assertCondition(
        loadChatSessionCalls.includes("chat-remote"),
        "history reopen should restore backend agent context for the selected session",
      );
    },
  );

  /** A booted window with the persisted layout, two terminals, and a main process that records what it is asked. */
  const bootOpenTabStore = async (options?: {
    showTab?: (target: any) => Promise<{ ok: boolean }>;
    allChatHistory?: Array<{ id: string; title?: string }>;
  }) => {
    const asked: any[] = [];
    const reported: any[] = [];
    installBootstrapWindowMock(buildPersistedTree(), {
      allChatHistory: options?.allChatHistory ?? [
        { id: "chat-a", title: "Chat A" },
        { id: "chat-b", title: "Chat B" },
        { id: "chat-c", title: "Chat C" },
      ],
      terminalListPayload: {
        terminals: ["term-a", "term-b"].map((id) => ({
          id,
          title: id,
          type: "local",
          cols: 80,
          rows: 24,
          runtimeState: "ready",
        })),
      },
    });
    (globalThis as any).window.gyshell.windowing = {
      ...noChatDrafts,
      showTab: async (target: any) => {
        asked.push(target);
        return (await options?.showTab?.(target)) ?? { ok: false };
      },
      updateTabOwnership: async (ownership: any) => {
        reported.push(JSON.parse(JSON.stringify(ownership)));
        return { ok: true, registered: true };
      },
    };
    const store = new AppStore();
    await store.bootstrap();
    store.layout.setViewport(1800, 1000);
    const activeTabOf = (kind: "terminal" | "chat") => {
      const panelId = store.layout.tree.focusedPanelId;
      return panelId && store.layout.getPanelKindById(panelId) === kind
        ? store.layout.getPanelActiveTabId(panelId)
        : null;
    };
    return { store, asked, reported, activeTabOf };
  };

  await runCase(
    "openTab selects a tab in the panel that has it at once, and asks for the keyboard unless told not to",
    async () => {
      const { store, asked, activeTabOf } = await bootOpenTabStore();
      const orderBefore = JSON.stringify(store.layout.getPanelTabIds("panel-chat-b"));

      store.view = "settings";
      const opening = store.openTab("chat", "chat-b");
      assertEqual(activeTabOf("chat"), "chat-b", "the tab is active before the call returns");
      assertEqual(await opening, "here", "outcome");
      assertEqual(store.view, "main", "Settings no longer covers the tab");
      assertEqual(
        JSON.stringify(store.layout.getPanelTabIds("panel-chat-b")),
        orderBefore,
        "opening a tab does not move it in its panel",
      );
      const request = store.tabFocusRequest;
      assertEqual(`${request?.kind}:${request?.tabId}`, "chat:chat-b", "its composer is to take the keyboard");
      store.consumeTabFocusRequest((request?.nonce ?? 0) - 1);
      assertEqual(store.tabFocusRequest, request, "an older request does not consume a newer one");
      store.consumeTabFocusRequest(request!.nonce);
      assertEqual(store.tabFocusRequest, null, "consumed once");

      assertEqual(await store.openTab("terminal", "term-b", { focus: false }), "here", "outcome without focus");
      assertEqual(activeTabOf("terminal"), "term-b", "the terminal is shown");
      assertEqual(store.tabFocusRequest, null, "the keyboard stays where it is");

      assertEqual(await store.openTab("terminal", "term-closed"), "gone", "a closed terminal");
      assertEqual(await store.openTab("chat", "chat-closed"), "gone", "a chat no window tab has");
      assertEqual(asked.length, 0, "tabs of this window need no other window");
    },
  );

  await runCase(
    "openTab opens a panel for a tab without one, and says when the layout has no room",
    async () => {
      const { store, activeTabOf } = await bootOpenTabStore();
      store.layout.removePanel("panel-terminal");
      assertEqual(store.layout.getPrimaryPanelId("terminal"), null, "no terminal panel is left");
      assertEqual(await store.openTab("terminal", "term-b"), "here", "outcome");
      assertEqual(activeTabOf("terminal"), "term-b", "a panel was opened with the tab active");

      store.layout.removePanel(store.layout.getPrimaryPanelId("terminal")!);
      store.layout.setViewport(620, 400);
      const treeBefore = store.layout.tree;
      store.consumeTabFocusRequest(store.tabFocusRequest!.nonce);
      assertEqual(await store.openTab("terminal", "term-b"), "no-room", "outcome in a full layout");
      assertEqual(store.layout.tree, treeBefore, "the layout is left alone");
      assertEqual(store.tabFocusRequest, null, "nothing asks for the keyboard");
    },
  );

  await runCase(
    "openTab brings up the window a tab was moved to, and shows the tab here when no window has it",
    async () => {
      let hosted = true;
      const { store, asked, activeTabOf } = await bootOpenTabStore({
        showTab: async () => ({ ok: hosted }),
      });
      store.suppressTabs("terminal", ["term-b"]);
      store.suppressTabs("chat", ["chat-c"]);
      const treeBefore = store.layout.tree;
      assertEqual(await store.openTab("terminal", "term-b", { focus: false }), "other-window", "a moved terminal");
      assertEqual(
        JSON.stringify(asked),
        JSON.stringify([{ kind: "terminal", tabId: "term-b", focus: false }]),
        "the other window is told not to take the keyboard",
      );
      assertEqual(await store.openChatSessionFromHistory("chat-c"), "other-window", "a moved chat, from the history");
      assertEqual(store.layout.tree, treeBefore, "this window's layout is left alone");
      assertEqual(store.getOwnedTabIds("terminal").includes("term-b"), false, "the tab stays the other window's");

      hosted = false;
      assertEqual(await store.openTab("terminal", "term-b"), "here", "no window has it any more");
      assertEqual(activeTabOf("terminal"), "term-b", "shown here");

      // a main process that cannot answer must not leave the user with nothing
      (globalThis as any).window.gyshell.windowing.showTab = async () => {
        throw new Error("no answer");
      };
      assertEqual(await store.openTab("chat", "chat-c"), "here", "shown here after a failed question");
      assertEqual(activeTabOf("chat"), "chat-c", "shown here");
    },
  );

  await runCase(
    "a command of a chat is shown in its terminal, in whichever window that is, and the keyboard stays",
    async () => {
      let hosted = true;
      const { store, asked, activeTabOf } = await bootOpenTabStore({
        showTab: async () => ({ ok: hosted }),
      });
      const command = { activityId: "activity-1" };
      assertEqual(
        await store.showCommandInTerminal({ terminalId: "term-b", command }),
        "here",
        "outcome",
      );
      assertEqual(activeTabOf("terminal"), "term-b", "its tab is up");
      assertEqual(store.tabFocusRequest, null, "what the user types next stays in the chat");
      const first = store.terminalCommandRequest!;
      assertEqual(
        `${first.terminalId}:${first.command.activityId}`,
        "term-b:activity-1",
        "the terminal is asked for the command",
      );
      await store.showCommandInTerminal({ terminalId: "term-b", command });
      const second = store.terminalCommandRequest!;
      assertEqual(second.nonce > first.nonce, true, "the same command again is a new request");
      store.consumeTerminalCommandRequest(first.nonce);
      assertEqual(store.terminalCommandRequest, second, "an older request does not consume a newer one");
      store.consumeTerminalCommandRequest(second.nonce);
      assertEqual(store.terminalCommandRequest, null, "taken once");

      assertEqual(
        await store.showCommandInTerminal({ terminalId: "term-closed", command }),
        "gone",
        "a closed tab",
      );
      assertEqual(store.terminalCommandRequest, null, "nothing waits for a closed tab");

      store.suppressTabs("terminal", ["term-b"]);
      assertEqual(
        await store.showCommandInTerminal({ terminalId: "term-b", command }),
        "other-window",
        "a tab in a window of its own",
      );
      assertEqual(
        JSON.stringify(asked.at(-1)),
        JSON.stringify({ kind: "terminal", tabId: "term-b", focus: false, command }),
        "the other window is asked for the command, without the keyboard",
      );
      assertEqual(store.terminalCommandRequest, null, "this window has nothing to show");

      hosted = false;
      store.activateRequestedTab({ kind: "terminal", tabId: "term-a", focus: false, command });
      assertEqual(
        store.terminalCommandRequest?.terminalId,
        "term-a",
        "asked by another window, this one shows the command",
      );
      assertEqual(store.tabFocusRequest, null, "and leaves the keyboard alone");
    },
  );

  await runCase(
    "a chat of the history opens under its title at once, and leaves no empty tab when it is gone",
    async () => {
      const { store, activeTabOf } = await bootOpenTabStore({
        allChatHistory: [
          { id: "chat-a", title: "Chat A" },
          { id: "chat-b", title: "Chat B" },
          { id: "chat-c", title: "Chat C" },
          { id: "chat-old", title: "Old chat" },
        ],
      });
      const agent = (globalThis as any).window.gyshell.agent;
      agent.getSessionMetadata = async (id: string) => {
        if (id === "chat-deleted") {
          throw new Error(
            `Error invoking remote method 'session:metadata': Error: Session not found: ${id}`,
          );
        }
        return { id, title: "Old chat", messagesCount: 0 };
      };
      let answer: () => void = () => undefined;
      const answered = new Promise<void>((resolve) => {
        answer = resolve;
      });
      agent.getUiMessages = async () => {
        await answered;
        return [];
      };
      const opening = store.openChatSessionFromHistory("chat-old", { title: "Old chat" });
      await new Promise((resolve) => setTimeout(resolve, 0));
      assertEqual(activeTabOf("chat"), "chat-old", "the tab is there while the messages load");
      assertEqual(store.chat.getSessionById("chat-old")?.title, "Old chat", "under its title");
      answer();
      assertEqual(await opening, "here", "outcome");

      assertEqual(
        await store.openChatSessionFromHistory("chat-deleted", { title: "Deleted" }),
        "gone",
        "a chat deleted since it was listed",
      );
      assertEqual(store.chat.getSessionById("chat-deleted"), null, "does not come back as an empty chat");
      assertEqual(activeTabOf("chat"), "chat-old", "what was shown stays");
    },
  );

  await runCase(
    "the main window reports the tabs that are its to show, once per change; a detached window asks for them",
    async () => {
      const { store, reported } = await bootOpenTabStore();
      store.publishMainWindowTabs();
      assertEqual(
        JSON.stringify(reported),
        JSON.stringify([{ chat: ["chat-a", "chat-b", "chat-c"], terminal: ["term-a", "term-b"] }]),
        "every tab, in a panel or not",
      );
      store.layout.setPanelActiveTab("panel-chat-b", "chat-b");
      store.publishMainWindowTabs();
      assertEqual(reported.length, 1, "an unchanged inventory is not sent again");
      store.suppressTabs("terminal", ["term-b"]);
      store.publishMainWindowTabs();
      assertEqual(
        JSON.stringify(reported[1].terminal),
        JSON.stringify(["term-a"]),
        "a tab handed to another window is no longer its to show",
      );
    },
  );

  await runCase(
    "a window asked for a tab shows it as the request says",
    async () => {
      const { store, activeTabOf } = await bootOpenTabStore();
      assertEqual(store.activateRequestedTab({ kind: "terminal", tabId: "term-b", focus: false }), "here", "shown");
      assertEqual(activeTabOf("terminal"), "term-b", "the terminal is active");
      assertEqual(store.tabFocusRequest, null, "without the keyboard, as asked");
      store.activateRequestedTab({ kind: "chat", tabId: "chat-a" });
      assertEqual(store.tabFocusRequest?.tabId, "chat-a", "the keyboard goes to the tab by default");
      store.layout.removePanel("panel-terminal");
      assertEqual(store.activateRequestedTab({ kind: "terminal", tabId: "term-a" }), "here", "a tab without a panel");
      assertEqual(activeTabOf("terminal"), "term-a", "gets one");
      assertEqual(store.activateRequestedTab({ kind: "monitor", tabId: "term-a" }), "gone", "no monitor panel");
    },
  );

  await runCase(
    "a chat that was never sent to survives a start when a draft waits for it, with the draft",
    async () => {
      installBootstrapWindowMock(buildPersistedTree(), {
        allChatHistory: [{ id: "chat-a", title: "Chat A" }],
      });
      const { gyshell } = (globalThis as any).window;
      gyshell.agent.getSessionMetadata = async (id: string) => {
        if (id !== "chat-a") throw new Error(`Session not found: ${id}`);
        return { id, title: "Chat A", messagesCount: 1 };
      };
      const asked: string[][] = [];
      gyshell.windowing = {
        ...noChatDrafts,
        collectChatDrafts: async (ids: string[]) => {
          asked.push(ids);
          return asked.length > 1
            ? []
            : [{ sessionId: "chat-b", body: { text: "unsent" }, images: [] }];
        },
      };
      const store = new AppStore();
      await store.bootstrap();
      assertEqual(asked[0].join(), "chat-a,chat-b,chat-c", "every chat of the window is asked for");
      assertEqual(store.chat.sessions.map((session) => session.id).join(), "chat-a,chat-b", "the one with a draft stays");
      assertEqual(store.chat.getSessionById("chat-b")?.draft.body.text, "unsent", "with its draft");
      assertEqual(store.chat.getSessionById("chat-b")?.hasLoadedMessagePage, true, "and has nothing to load");
    },
  );

  await runCase(
    "bootstrap prunes stale chat session ids from persisted layout inventory",
    async () => {
      const orphanLayoutTree: LayoutTree = {
        schemaVersion: 2,
        root: {
          type: "split",
          id: "root",
          direction: "horizontal",
          children: [
            {
              type: "panel",
              id: "node-chat",
              panel: { id: "panel-chat", kind: "chat" },
            },
            {
              type: "panel",
              id: "node-terminal",
              panel: { id: "panel-terminal", kind: "terminal" },
            },
          ],
          sizes: [50, 50],
        },
        focusedPanelId: "panel-chat",
        panelTabs: {
          "panel-chat": {
            tabIds: ["chat-stale"],
            activeTabId: "chat-stale",
          },
          "panel-terminal": {
            tabIds: ["term-a"],
            activeTabId: "term-a",
          },
        },
      };

      installBootstrapWindowMock(orphanLayoutTree, {
        allChatHistory: [],
        getSessionSnapshot: async (sessionId: string) => {
          if (sessionId === "chat-stale") {
            throw new Error("Session not found: chat-stale");
          }
          return {
            id: sessionId,
            isBusy: false,
            lockedProfileId: null,
          };
        },
      });

      const store = new AppStore();
      await store.bootstrap();

      assertCondition(
        !store.chat.sessions.some((session) => session.id === "chat-stale"),
        "bootstrap should drop stale chat sessions that no longer exist in backend or UI history",
      );
      assertCondition(
        !store.layout
          .getPanelIdsByKind("chat")
          .flatMap((panelId) => store.layout.getPanelTabIds(panelId))
          .includes("chat-stale"),
        "layout sync should remove stale chat session ids after bootstrap pruning",
      );
    },
  );

  await runCase(
    "main suppress terminal should not hide filesystem owner inventory",
    async () => {
      const store = new AppStore();
      (store as any).suppressedTabIdsByKind = {
        chat: new Set<string>(),
        terminal: new Set<string>(),
        filesystem: new Set<string>(),
      };
      store.terminalTabs = [
        {
          id: "term-a",
          title: "Local A",
          config: {
            type: "local",
            id: "term-a",
            title: "Local A",
            cols: 80,
            rows: 24,
          },
          capabilities: { supportsFilesystem: true, supportsMonitor: true },
          connectionRef: { type: "local" },
          runtimeState: "ready",
        },
      ];
      store.terminalTabsHydrated = true;
      (store.layout as any).syncPanelBindings = () => {};

      store.suppressTabs("terminal", ["term-a"]);
      assertEqual(
        JSON.stringify(store.getOwnedTabIds("terminal")),
        JSON.stringify([]),
        "terminal suppression should hide terminal owner tab",
      );
      assertEqual(
        JSON.stringify(store.getOwnedTabIds("filesystem")),
        JSON.stringify(["term-a"]),
        "terminal suppression should not hide filesystem owner tab",
      );
    },
  );

  await runCase(
    "layout switching closes detached windows before releasing suppressed ownership",
    async () => {
      const originalWindow = (globalThis as any).window;
      let closeCalls = 0;
      try {
        (globalThis as any).window = {
          gyshell: {
            windowing: {
              ...noChatDrafts,
              closeDetachedWindows: async () => {
                closeCalls += 1;
                return {
                  ok: true,
                  closed: 2,
                  tabsByKind: {
                    terminal: ["term-detached"],
                  },
                };
              },
            },
          },
        };
        const store = new AppStore();
        store.terminalTabs = [
          {
            id: "term-detached",
            title: "Detached",
            config: {
              type: "local",
              id: "term-detached",
              title: "Detached",
              cols: 80,
              rows: 24,
            },
            capabilities: { supportsFilesystem: true, supportsMonitor: true },
            connectionRef: { type: "local" },
            runtimeState: "ready",
          },
        ];
        store.terminalTabsHydrated = true;
        (store.layout as any).syncPanelBindings = () => {};
        store.suppressTabs("terminal", ["term-detached"]);
        store.suppressTabs("filesystem", ["term-detached"]);
        store.suppressTabs("monitor", ["term-detached"]);
        assertEqual(
          store.getOwnedTabIds("terminal").length,
          0,
          "detached ownership should suppress the source terminal before switching",
        );

        const prepared = await store.prepareForLayoutSwitch();

        assertEqual(prepared, true, "successful detached cleanup should allow the switch");
        assertEqual(
          closeCalls,
          1,
          "layout switching should request one detached-window cascade close",
        );
        assertEqual(
          JSON.stringify(store.getOwnedTabIds("terminal")),
          JSON.stringify(["term-detached"]),
          "closing child windows should release source ownership for rebinding",
        );
        assertEqual(
          JSON.stringify(store.getOwnedTabIds("filesystem")),
          JSON.stringify(["term-detached"]),
          "filesystem ownership should return before the saved layout is bound",
        );
        assertEqual(
          JSON.stringify(store.getOwnedTabIds("monitor")),
          JSON.stringify(["term-detached"]),
          "monitor ownership should return before the saved layout is bound",
        );
      } finally {
        (globalThis as any).window = originalWindow;
      }
    },
  );

  await runCase(
    "layout switching brings the drafts of every chat that comes back, made here or in the other window",
    async () => {
      const originalWindow = (globalThis as any).window;
      try {
        const left = new Map([["chat-here", "draft here"], ["chat-made-there", "draft there"]]);
        (globalThis as any).window = {
          gyshell: {
            agent: {},
            windowing: {
              ...noChatDrafts,
              collectChatDrafts: async (ids: string[]) =>
                ids.flatMap((sessionId) => {
                  const text = left.get(sessionId);
                  left.delete(sessionId);
                  return text ? [{ sessionId, body: { text }, images: [] }] : [];
                }),
              closeDetachedWindows: async () => ({
                ok: true,
                closed: 1,
                tabsByKind: { chat: ["chat-here", "chat-made-there"] },
              }),
            },
          },
        };
        const store = new AppStore();
        (store.layout as any).syncPanelBindings = () => {};
        store.chat.ensureSession("chat-here", "Here");
        store.suppressTabs("chat", ["chat-here"]);
        assertEqual(await store.prepareForLayoutSwitch(), true, "the switch goes on");
        await new Promise((resolve) => setTimeout(resolve, 0));
        assertEqual(
          ["chat-here", "chat-made-there"]
            .map((id) => store.chat.getSessionById(id)?.draft.body.text)
            .join(),
          "draft here,draft there",
          "both chats have their drafts",
        );
        assertEqual(left.size, 0, "nothing is left behind");
      } finally {
        (globalThis as any).window = originalWindow;
      }
    },
  );

  await runCase(
    "collectAssignedTabsByKind reflects live layout bindings after detach",
    async () => {
      const store = new AppStore();
      (store.layout as any).tree = {
        schemaVersion: 2,
        root: {
          type: "split",
          id: "root",
          direction: "horizontal",
          children: [
            {
              type: "panel",
              id: "node-chat",
              panel: { id: "panel-chat", kind: "chat" },
            },
            {
              type: "panel",
              id: "node-terminal",
              panel: { id: "panel-terminal", kind: "terminal" },
            },
          ],
          sizes: [50, 50],
        },
        focusedPanelId: "panel-terminal",
        panelTabs: {
          "panel-chat": {
            tabIds: ["chat-a"],
            activeTabId: "chat-a",
          },
          "panel-terminal": {
            tabIds: ["term-a", "term-b"],
            activeTabId: "term-a",
          },
        },
      } as LayoutTree;

      assertEqual(
        JSON.stringify(store.collectAssignedTabsByKind()),
        JSON.stringify({
          chat: ["chat-a"],
          terminal: ["term-a", "term-b"],
          filesystem: [],
          monitor: [],
        }),
        "assigned tabs should include currently bound ids",
      );

      store.layout.detachTabFromLayout("terminal", "term-a");
      assertEqual(
        JSON.stringify(store.collectAssignedTabsByKind()),
        JSON.stringify({
          chat: ["chat-a"],
          terminal: ["term-b"],
          filesystem: [],
          monitor: [],
        }),
        "a detached tab should not remain in the reported tab ownership",
      );
    },
  );

  await runCase(
    "setWsGatewayCustomCidrs commits custom mode only after a non-empty draft",
    async () => {
      const calls: Array<{
        access: string;
        port: number;
        allowedCidrs?: string[];
      }> = [];
      (globalThis as unknown as { window: unknown }).window = {
        gyshell: {
          settings: {
            set: async () => {},
            setWsGatewayConfig: async (ws: {
              access: string;
              port: number;
              allowedCidrs?: string[];
            }) => {
              calls.push(ws);
              return ws;
            },
          },
        },
      };

      const store = new AppStore();
      (store as any).settings = {
        gateway: {
          ws: {
            access: "localhost",
            port: 17888,
            allowedCidrs: [],
          },
        },
      };

      const emptyApplied = await store.setWsGatewayCustomCidrs(" \n ");
      assertEqual(
        emptyApplied,
        false,
        "empty custom draft should not be applied",
      );
      assertEqual(
        calls.length,
        0,
        "empty custom draft should not call the IPC setter",
      );

      const applied = await store.setWsGatewayCustomCidrs(
        "192.168.1.0/24\n10.0.0.0/8",
      );
      assertEqual(applied, true, "non-empty custom draft should be applied");
      assertEqual(
        calls.length,
        1,
        "non-empty custom draft should call the IPC setter once",
      );
      assertEqual(
        calls[0].access,
        "custom",
        "custom draft should switch gateway access mode",
      );
      assertEqual(
        JSON.stringify(calls[0].allowedCidrs),
        JSON.stringify(["192.168.1.0/24", "10.0.0.0/8"]),
        "custom draft should preserve parsed CIDR entries",
      );
    },
  );

  await runCase(
    "setWsGatewayCidrs refuses to clear an active custom filter",
    async () => {
      const calls: Array<{
        access: string;
        port: number;
        allowedCidrs?: string[];
      }> = [];
      (globalThis as unknown as { window: unknown }).window = {
        gyshell: {
          settings: {
            set: async () => {},
            setWsGatewayConfig: async (ws: {
              access: string;
              port: number;
              allowedCidrs?: string[];
            }) => {
              calls.push(ws);
              return ws;
            },
          },
        },
      };

      const store = new AppStore();
      (store as any).settings = {
        gateway: {
          ws: {
            access: "custom",
            port: 17888,
            allowedCidrs: ["192.168.1.0/24"],
          },
        },
      };

      const applied = await store.setWsGatewayCidrs("   ");
      assertEqual(
        applied,
        false,
        "clearing the active custom filter should be rejected",
      );
      assertEqual(
        calls.length,
        0,
        "rejected custom CIDR clear should not call the IPC setter",
      );
    },
  );

  await runCase(
    "monitor sessions follow assigned monitor tabs and stop after the last one closes",
    async () => {
      const startCalls: Array<{ terminalId: string; intervalMs?: number }> = [];
      const stopCalls: string[] = [];
      const subscribeCalls: string[] = [];
      const unsubscribeCalls: string[] = [];
      (globalThis as unknown as { window: unknown }).window = {
        gyshell: {
          settings: {
            set: async () => {},
          },
          monitor: {
            start: async (terminalId: string, intervalMs?: number) => {
              startCalls.push({ terminalId, intervalMs });
              return { ok: true };
            },
            stop: async (terminalId: string) => {
              stopCalls.push(terminalId);
              return { ok: true };
            },
            subscribe: async (terminalId: string) => {
              subscribeCalls.push(terminalId);
              return { ok: true };
            },
            unsubscribe: async (terminalId: string) => {
              unsubscribeCalls.push(terminalId);
              return { ok: true };
            },
            onSnapshot: () => () => {},
          },
        },
      };

      const store = new AppStore();
      (store as any).isBootstrapped = true;
      (store.layout as any).syncPanelBindings = () => {};
      let assignedMonitorTabIds = ["term-a", "term-b"];
      (store as any).collectAssignedTabsByKind = () => ({
        chat: [],
        terminal: [],
        filesystem: [],
        monitor: assignedMonitorTabIds,
      });

      // Pre-enable the monitor sources so sessions will start
      // (new connections default to disabled; restored connections restore their state)
      (store as any).monitorEnabledSources = ["local://default", "term-b"];

      store.reconcileTerminalTabs({
        terminals: [
          {
            id: "term-a",
            title: "Linux A",
            type: "local",
            cols: 80,
            rows: 24,
            runtimeState: "ready",
          },
          {
            id: "term-b",
            title: "SSH B",
            type: "ssh",
            cols: 80,
            rows: 24,
            runtimeState: "ready",
          },
          {
            id: "term-c",
            title: "SSH C",
            type: "ssh",
            cols: 80,
            rows: 24,
            runtimeState: "ready",
          },
        ],
      } as any);
      await Promise.resolve();

      assertEqual(
        JSON.stringify(startCalls),
        JSON.stringify([
          { terminalId: "term-a", intervalMs: 3500 },
          { terminalId: "term-b", intervalMs: 3500 },
        ]),
        "only ready terminals with assigned monitor tabs should retain backend monitor sessions",
      );
      assertEqual(
        JSON.stringify(subscribeCalls),
        JSON.stringify(["term-a", "term-b"]),
        "only assigned monitor tabs should subscribe for snapshot delivery",
      );

      assignedMonitorTabIds = ["term-b"];
      await (store as any).syncMonitorSessions();
      await Promise.resolve();

      assertEqual(
        JSON.stringify(stopCalls),
        JSON.stringify(["term-a"]),
        "closing one monitor tab should release only that tab's backend monitor retention",
      );
      assertEqual(
        JSON.stringify(unsubscribeCalls),
        JSON.stringify(["term-a"]),
        "closing one monitor tab should unsubscribe only that tab",
      );

      assignedMonitorTabIds = [];
      await (store as any).syncMonitorSessions();
      await Promise.resolve();

      assertEqual(
        JSON.stringify(stopCalls),
        JSON.stringify(["term-a", "term-b"]),
        "closing the last monitor tab for a terminal should stop its backend retention",
      );
      assertEqual(
        JSON.stringify(unsubscribeCalls),
        JSON.stringify(["term-a", "term-b"]),
        "closing the last monitor tab should also unsubscribe that terminal snapshot stream",
      );
    },
  );

  await runCase(
    "applyMonitorSnapshot ignores terminals that the current window is not subscribed to",
    async () => {
      const store = new AppStore();
      (store as any).monitorSubscribedTabIds = new Set(["term-a"]);

      (store as any).applyMonitorSnapshot({
        terminalId: "term-b",
        timestamp: 1,
        cpu: { usagePercent: 90 },
      });
      (store as any).applyMonitorSnapshot({
        terminalId: "term-a",
        timestamp: 2,
        cpu: { usagePercent: 30 },
      });

      assertCondition(
        store.getMonitorTerminalState("term-b") === null,
        "unsubscribed monitor snapshots should not allocate window-local state",
      );
      assertEqual(
        store.getMonitorTerminalState("term-a")?.snapshot?.cpu?.usagePercent,
        30,
        "subscribed monitor snapshots should still populate window-local state",
      );
    },
  );

  await runCase(
    "suppressing a monitor tab releases monitor retention even before layout bindings update",
    async () => {
      const originalWindow = (globalThis as unknown as { window?: unknown })
        .window;
      const startCalls: Array<{ terminalId: string; intervalMs?: number }> = [];
      const stopCalls: string[] = [];
      const subscribeCalls: string[] = [];
      const unsubscribeCalls: string[] = [];

      try {
        (globalThis as unknown as { window: unknown }).window = {
          gyshell: {
            settings: {
              set: async () => {},
            },
            monitor: {
              start: async (terminalId: string, intervalMs?: number) => {
                startCalls.push({ terminalId, intervalMs });
                return { ok: true };
              },
              stop: async (terminalId: string) => {
                stopCalls.push(terminalId);
                return { ok: true };
              },
              subscribe: async (terminalId: string) => {
                subscribeCalls.push(terminalId);
                return { ok: true };
              },
              unsubscribe: async (terminalId: string) => {
                unsubscribeCalls.push(terminalId);
                return { ok: true };
              },
              onSnapshot: () => () => {},
            },
          },
        };

        const store = new AppStore();
        (store as any).isBootstrapped = true;
        (store.layout as any).syncPanelBindings = () => {};
        (store as any).collectAssignedTabsByKind = () => ({
          chat: [],
          terminal: [],
          filesystem: [],
          monitor: ["term-a"],
        });
        (store as any).monitorEnabledSources = ["local://default"];

        store.reconcileTerminalTabs({
          terminals: [
            {
              id: "term-a",
              title: "Local A",
              type: "local",
              cols: 80,
              rows: 24,
              runtimeState: "ready",
            },
          ],
        } as any);
        await Promise.resolve();

        assertEqual(
          JSON.stringify(startCalls),
          JSON.stringify([{ terminalId: "term-a", intervalMs: 3500 }]),
          "assigned ready monitor tabs should start a retained backend session",
        );
        assertEqual(
          JSON.stringify(subscribeCalls),
          JSON.stringify(["term-a"]),
          "assigned ready monitor tabs should subscribe before suppression",
        );

        store.suppressTabs("monitor", ["term-a"], { syncLayout: false });
        await Promise.resolve();

        assertEqual(
          JSON.stringify(stopCalls),
          JSON.stringify(["term-a"]),
          "suppressed monitor tabs should stop backend retention immediately even before layout mutation",
        );
        assertEqual(
          JSON.stringify(unsubscribeCalls),
          JSON.stringify(["term-a"]),
          "suppressed monitor tabs should unsubscribe immediately even before layout mutation",
        );
      } finally {
        (globalThis as unknown as { window?: unknown }).window = originalWindow;
      }
    },
  );

  await runCase(
    "applyMonitorSnapshot keeps bounded histories per terminal",
    async () => {
      const store = new AppStore();
      (store as any).monitorSubscribedTabIds = new Set(["term-a"]);
      for (let index = 0; index < 80; index += 1) {
        (store as any).applyMonitorSnapshot({
          terminalId: "term-a",
          timestamp: index,
          cpu: { usagePercent: index },
          memory: {
            usagePercent: index,
            totalBytes: 100,
            usedBytes: 50,
            availableBytes: 50,
          },
          network: [
            {
              interface: "eth0",
              rxBytesPerSec: index * 10,
              txBytesPerSec: index * 5,
            },
          ],
        });
      }

      const state = store.getMonitorTerminalState("term-a");
      assertCondition(
        state !== null,
        "monitor state should exist after applying snapshots",
      );
      assertEqual(
        state!.cpuHistory.length,
        64,
        "cpu history should be bounded",
      );
      assertEqual(
        state!.memoryHistory.length,
        64,
        "memory history should be bounded",
      );
      assertEqual(state!.rxHistory.length, 64, "rx history should be bounded");
      assertEqual(state!.txHistory.length, 64, "tx history should be bounded");
      assertEqual(
        state!.cpuHistory[0],
        16,
        "history should retain the most recent values",
      );
      assertEqual(
        state!.cpuHistory[63],
        79,
        "history tail should match the latest snapshot",
      );
    },
  );

  await runCase(
    "setPanelTabDisplayMode updates local settings and persists through uiSettings IPC",
    async () => {
      const originalWindow = (globalThis as any).window;
      const uiSettingsSetCalls: any[] = [];

      try {
        (globalThis as any).window = {
          gyshell: {
            uiSettings: {
              set: async (payload: any) => {
                uiSettingsSetCalls.push(payload);
              },
            },
          },
        };

        const store = new AppStore();
        (store as any).settings = {
          panelTabs: {
            displayMode: "auto",
          },
        };

        await store.setPanelTabDisplayMode("select");

        assertEqual(
          store.panelTabDisplayMode,
          "select",
          "panel tab display mode getter should reflect the latest UI preference",
        );
        assertEqual(
          JSON.stringify(uiSettingsSetCalls),
          JSON.stringify([
            {
              panelTabs: {
                displayMode: "select",
              },
            },
          ]),
          "panel tab display mode should persist through the uiSettings IPC channel",
        );
      } finally {
        (globalThis as any).window = originalWindow;
      }
    },
  );

  await runCase(
    "openDetachedFileEditorForPath hands a loading editor snapshot to the new window",
    async () => {
      const originalWindow = (globalThis as any).window;
      const localStorageState = new Map<string, string>();
      const sessionStorageState = new Map<string, string>();
      const openDetachedCalls: Array<{
        token: string;
        sourceClientId: string;
        initialState: string;
      }> = [];

      try {
        (globalThis as any).window = {
          localStorage: createStorage(localStorageState),
          sessionStorage: createStorage(sessionStorageState),
          gyshell: {
            windowing: {
              ...noChatDrafts,
              openDetached: async (
                token: string,
                sourceClientId: string,
                initialState: string,
              ) => {
                openDetachedCalls.push({ token, sourceClientId, initialState });
                return { ok: true };
              },
            },
          },
        };

        const store = new AppStore();
        const opened = await store.openDetachedFileEditorForPath(
          "term-a",
          "/tmp/demo.txt",
        );

        assertEqual(
          opened,
          true,
          "detached file editor open should succeed when IPC open succeeds",
        );
        assertEqual(
          openDetachedCalls.length,
          1,
          "detached file editor should request exactly one window",
        );
        assertEqual(
          openDetachedCalls[0].sourceClientId,
          store.windowClientId,
          "detached file editor should forward the current renderer client id",
        );

        const detachedState = parseDetachedWindowState(
          openDetachedCalls[0].initialState,
        );
        assertCondition(
          detachedState !== null,
          "detached file editor should send a detached window state with the open request",
        );
        assertEqual(
          localStorageState.size + sessionStorageState.size,
          0,
          "the handoff must not go through web storage",
        );
        assertEqual(
          detachedState!.sourceClientId,
          store.windowClientId,
          "detached file editor state should preserve the source client id",
        );
        assertCondition(
          detachedState!.layoutTree.root.type === "panel",
          "detached file editor should use a single-panel layout",
        );
        if (detachedState!.layoutTree.root.type !== "panel") {
          throw new Error("detached file editor layout root should be a panel");
        }
        assertEqual(
          detachedState!.layoutTree.root.panel.kind,
          "fileEditor",
          "detached file editor layout should target the fileEditor panel kind",
        );
        assertEqual(
          JSON.stringify(detachedState!.fileEditorSnapshot),
          JSON.stringify({
            terminalId: "term-a",
            filePath: "/tmp/demo.txt",
            mode: "loading",
            content: "",
            dirty: false,
            errorMessage: null,
            statusMessage: null,
          }),
          "detached file editor should seed the loading snapshot for the requested path",
        );

        // opened at a line (a chat file link): the line reaches the new window
        assertEqual(
          await store.openDetachedFileEditorForPath("term-a", "/tmp/demo.txt", {
            line: 42,
          }),
          true,
          "a detached editor opened at a line should open",
        );
        const atLine = parseDetachedWindowState(openDetachedCalls[1].initialState);
        assertEqual(
          atLine?.fileEditorSnapshot?.revealLine,
          42,
          "the line to show survives the detached window state round-trip",
        );
        await store.openDetachedFileEditorForPath("term-a", "/tmp/demo.txt", {
          line: 0,
        });
        const badLine = parseDetachedWindowState(openDetachedCalls[2].initialState);
        assertCondition(
          badLine !== null && badLine.fileEditorSnapshot?.revealLine === undefined,
          "an invalid line is left out rather than spoiling the whole detached state",
        );
      } finally {
        (globalThis as any).window = originalWindow;
      }
    },
  );

  await runCase(
    "openFileTarget routes files to the OS, asks before large remote downloads, and words failures",
    async () => {
      const originalWindow = (globalThis as any).window;
      const openCalls: Array<[string, string]> = [];
      const confirms: string[] = [];
      let confirmAnswer = false;
      let openResult: any = { ok: true };
      try {
        (globalThis as any).window = {
          localStorage: createStorage(new Map()),
          sessionStorage: createStorage(new Map()),
          confirm: (message: string) => {
            confirms.push(message);
            return confirmAnswer;
          },
          gyshell: {
            filesystem: {
              openWithSystem: async (terminalId: string, filePath: string) => {
                openCalls.push([terminalId, filePath]);
                return openResult;
              },
            },
          },
        };
        const store = new AppStore();
        const tab = (id: string, type: "local" | "ssh") => ({
          id,
          title: id,
          config: { type, id, title: id, cols: 80, rows: 24 },
          capabilities: { supportsFilesystem: true, supportsMonitor: false },
          connectionRef: { type },
          runtimeState: "ready",
        });
        store.terminalTabs = [tab("local-a", "local"), tab("ssh-a", "ssh")] as any;
        const t = store.i18n.t;
        const MB = 1024 * 1024;

        const huge = await store.openFileTarget({ terminalId: "ssh-a", path: "/srv/huge.tar", size: 600 * MB });
        assertEqual(JSON.stringify(huge), JSON.stringify({ ok: false, message: t.fileOpen.errors.tooLarge(512) }), "over 512 MB is refused here");
        assertEqual(openCalls.length + confirms.length, 0, "without asking or downloading");

        const large = { terminalId: "ssh-a", path: "/srv/logs.tar", size: 100 * MB };
        assertEqual(JSON.stringify(await store.openFileTarget(large)), JSON.stringify({ ok: true }), "declining the download is no error");
        assertEqual(confirms.length, 1, "a 100 MB remote file asks first");
        assertEqual(openCalls.length, 0, "and is not opened when declined");
        confirmAnswer = true;
        await store.openFileTarget(large);
        assertEqual(JSON.stringify(openCalls), JSON.stringify([["ssh-a", "/srv/logs.tar"]]), "accepted: opened with the OS");

        await store.openFileTarget({ terminalId: "local-a", path: "/tmp/big.tar", size: 100 * MB });
        assertEqual(confirms.length, 2, "a local file never asks");

        const beforeNoApp = openCalls.length;
        assertEqual(
          JSON.stringify(await store.openFileTarget({ terminalId: "ssh-a", path: "/var/log/syslog.1", size: 500_000 })),
          JSON.stringify({ ok: false, notice: true, message: t.filesystem.previewUnsupportedType("syslog.1") }),
          "a file no common app opens is not downloaded just to fail",
        );
        assertEqual(openCalls.length, beforeNoApp, "nothing reached the OS for it");
        openResult = { ok: false, error: "Remote folders cannot be opened with a local app.", code: "remoteFolder" };
        assertEqual(
          JSON.stringify(await store.openFileTarget({ terminalId: "ssh-a", path: "/srv/report.pdf", size: 10 }, { mode: "system" })),
          JSON.stringify({ ok: false, message: t.fileOpen.errors.remoteFolder }),
          "a coded failure is worded in the UI language",
        );
        openResult = { ok: false, error: "boom" };
        assertEqual(
          JSON.stringify(await store.openFileTarget({ terminalId: "local-a", path: "/tmp/a.zip", size: 10 })),
          JSON.stringify({ ok: false, message: t.fileOpen.failed("boom") }),
          "an uncoded OS failure keeps its detail",
        );

        const callsBefore = openCalls.length;
        assertEqual(
          JSON.stringify(await store.openFileTarget({ terminalId: "local-a", path: "/tmp/a.zip", size: 10 }, { mode: "internal" })),
          JSON.stringify({ ok: false, notice: true, message: t.filesystem.previewUnsupportedType("a.zip") }),
          "the editor asked for a file it cannot show says so",
        );
        assertEqual(
          JSON.stringify(await store.openFileTarget({ terminalId: "gone", path: "/tmp/a.txt", size: 1 })),
          JSON.stringify({ ok: false, message: t.fileOpen.terminalUnavailable }),
          "a closed tab is reported",
        );
        assertEqual(openCalls.length, callsBefore, "neither reaches the OS");
      } finally {
        (globalThis as any).window = originalWindow;
      }
    },
  );

  await runCase(
    "the chat image lightbox keeps its image's URL valid until it closes",
    async () => {
      const store = new AppStore();
      const revoked: string[] = [];
      let created = 0;
      // a 15-byte budget: a second 10-byte image would evict the first
      (store as any).chatMedia = new ChatMediaStore(
        15,
        () => `blob:${++created}`,
        (url) => revoked.push(url),
      );
      const payload = { contentBase64: Buffer.alloc(10).toString("base64"), mimeType: "image/png" };
      const first = await store.chatMedia.load("a", async () => payload);
      store.openChatImageLightbox({
        mediaKey: "a",
        url: first.url,
        alt: "",
        caption: "a.png",
        fileName: "a.png",
      });
      await store.chatMedia.load("b", async () => payload);
      assertEqual(revoked.length, 0, "the image the lightbox shows is not revoked while it is open");
      assertEqual(store.chatImageLightbox?.url, first.url, "the lightbox shows it");

      store.closeChatImageLightbox();
      assertEqual(store.chatImageLightbox, null, "closed");
      assertEqual(JSON.stringify(revoked), JSON.stringify([first.url]), "closed and over budget: it goes");
    },
  );

  await runCase(
    "resolveMonitorSourceKey groups local terminals under the same key",
    async () => {
      const store = new AppStore();
      const localA = {
        id: "local-a",
        title: "Local A",
        config: { type: "local" },
        capabilities: { supportsMonitor: true },
      } as any;
      const localB = {
        id: "local-b",
        title: "Local B",
        config: { type: "local" },
        capabilities: { supportsMonitor: true },
      } as any;

      const keyA = store.resolveMonitorSourceKey(localA);
      const keyB = store.resolveMonitorSourceKey(localB);
      assertEqual(
        keyA,
        "local://default",
        "local terminals should resolve to the shared local monitor identity",
      );
      assertEqual(
        keyA,
        keyB,
        "all local terminals should share the same source key",
      );
    },
  );

  await runCase(
    "resolveMonitorSourceKey groups ssh terminals by monitorIdentity",
    async () => {
      const store = new AppStore();
      const sshA = {
        id: "ssh-1",
        title: "SSH A",
        config: { type: "ssh" },
        capabilities: { supportsMonitor: true },
        monitorIdentity: "ssh://admin@10.0.0.1:22",
      } as any;
      const sshB = {
        id: "ssh-2",
        title: "SSH B",
        config: { type: "ssh" },
        capabilities: { supportsMonitor: true },
        monitorIdentity: "ssh://admin@10.0.0.1:22",
      } as any;
      const sshC = {
        id: "ssh-3",
        title: "SSH C",
        config: { type: "ssh" },
        capabilities: { supportsMonitor: true },
        monitorIdentity: "ssh://root@10.0.0.2:22",
      } as any;

      const keyA = store.resolveMonitorSourceKey(sshA);
      const keyB = store.resolveMonitorSourceKey(sshB);
      const keyC = store.resolveMonitorSourceKey(sshC);
      assertEqual(
        keyA,
        "ssh://admin@10.0.0.1:22",
        "ssh source key should be the monitorIdentity",
      );
      assertEqual(
        keyA,
        keyB,
        "same monitorIdentity should produce the same source key",
      );
      assertCondition(
        keyA !== keyC,
        "different monitorIdentities should produce different source keys",
      );
    },
  );

  await runCase(
    "a server is told apart by account and by the way there",
    async () => {
      const store = new AppStore();
      const jump = (host: string) => ({ type: "ssh", host, port: 22, username: "ops" });
      const tab = (id: string, username: string, jumpHost?: unknown) => ({
        id,
        title: id,
        config: { type: "ssh", host: "10.0.0.5", port: 22, username, jumpHost },
        capabilities: { supportsMonitor: true },
      });
      store.terminalTabs = [
        tab("one", "app", jump("east")),
        tab("same", "app", jump("east")),
        tab("other-network", "app", jump("west")),
        tab("other-account", "root", jump("east")),
        tab("direct", "app"),
      ] as any;
      const keys = store.terminalTabs.map((entry) => store.getTerminalServerKey(entry.id));
      assertEqual(keys[0], keys[1], "two tabs of one server");
      assertEqual(new Set(keys).size, 4, "all others differ");
      assertEqual(store.getTerminalServerKey("gone"), null, "a closed tab");
      // a tab of an earlier run has only what the backend reports, in the same words
      store.terminalTabs = [
        { ...tab("one", "app", jump("east")) },
        {
          ...tab("restored", "app"),
          config: { type: "ssh" },
          monitorIdentity: "ssh://app@10.0.0.5:22 via ssh://ops@east:22",
        },
      ] as any;
      assertEqual(
        store.getTerminalServerKey("one"),
        store.getTerminalServerKey("restored"),
        "opened now and restored",
      );
      assertEqual(
        describeTerminalAddress(store.terminalTabs[1]),
        "app@10.0.0.5",
        "the address shown is the server's",
      );
    },
  );

  await runCase(
    "after a restart and after a detached window closes, the tab worked in is the one in front",
    async () => {
      const list = (...ids: string[]) =>
        ({
          terminals: ids.map((id) => ({ id, title: id, type: "ssh", cols: 80, rows: 24, runtimeState: "ready", monitorIdentity: `ssh://a@${id}:22` })),
        }) as any;
      const store = new AppStore();
      const { layout } = store;
      layout.isReady = true;
      layout.setViewport(1600, 900);
      const panelId = layout.ensurePrimaryPanelForKind("terminal")!;
      // as a restored layout has it, before the terminals are known
      layout.tree = { ...layout.tree, panelTabs: { ...layout.tree.panelTabs, [panelId]: { tabIds: ["a", "b", "c", "d"], activeTabId: "c" } } };
      store.reconcileTerminalTabs(list("a", "b", "c", "d"));
      assertEqual(layout.getPanelActiveTabId(panelId), "c", "the restored tab");
      assertEqual(store.activeTerminalId, "c", "and it is the active one");
      const files = layout.ensurePrimaryPanelForKind("filesystem")!;
      layout.syncPanelBindings();
      assertEqual(layout.getPanelActiveTabId(files), "c", "a file panel opens on it");

      store.suppressTabs("terminal", ["c"], { syncLayout: false });
      layout.detachTabFromLayout("terminal", "c");
      assertEqual(layout.getPanelActiveTabId(panelId), "d", "handed to another window, as LayoutWorkspace does");
      store.reclaimDetachedTabs(store.windowClientId, { terminal: ["c"] });
      assertEqual(layout.getPanelActiveTabId(panelId), "c", "and back in front");

      const chatPanelId = layout.ensurePrimaryPanelForKind("chat")!;
      for (const id of ["one", "two"]) store.chat.ensureSession(id, id);
      store.chat.sessionInventoryHydrated = true;
      layout.syncPanelBindings();
      layout.setPanelActiveTab(chatPanelId, "two");
      store.suppressTabs("chat", ["two"]);
      store.reclaimDetachedTabs(store.windowClientId, { chat: ["two"] });
      assertEqual(layout.getPanelActiveTabId(chatPanelId), "two", "a chat as well");
    },
  );

  // -- which tab is the active one -----------------------------------------------------------------------------

  const listOf = (...ids: string[]) =>
    ({
      terminals: ids.map((id) => ({
        id,
        title: id,
        type: "ssh",
        cols: 80,
        rows: 24,
        runtimeState: "ready",
        monitorIdentity: `ssh://a@${id}:22`,
      })),
    }) as any;
  /** Panels side by side, each with its tabs; "*" marks the shown one. */
  const treeOf = (
    focusedPanelId: string,
    panels: Record<string, [kind: "terminal" | "chat" | "filesystem", ...tabs: string[]]>,
  ): LayoutTree => ({
    schemaVersion: 2,
    root: {
      type: "split",
      id: "root",
      direction: "horizontal",
      children: Object.entries(panels).map(([id, [kind]]) => ({
        type: "panel" as const,
        id: `node-${id}`,
        panel: { id, kind },
      })),
      sizes: Object.keys(panels).map(() => 100 / Object.keys(panels).length),
    },
    focusedPanelId,
    panelTabs: Object.fromEntries(
      Object.entries(panels).map(([id, [, ...tabs]]) => [
        id,
        {
          tabIds: tabs.map((tab) => tab.replace("*", "")),
          activeTabId: tabs.find((tab) => tab.endsWith("*"))!.replace("*", ""),
        },
      ]),
    ),
  });
  const openStore = (tree: LayoutTree, ...terminalIds: string[]): AppStore => {
    const store = new AppStore();
    store.layout.isReady = true;
    store.layout.setViewport(1600, 900);
    store.reconcileTerminalTabs(listOf(...terminalIds));
    store.layout.tree = tree;
    store.layout.syncPanelBindings();
    return store;
  };

  await runCase(
    "a closed terminal hands over to the tab its panel shows then, whoever closed it",
    async () => {
      for (const [who, close] of [
        ["here", (store: AppStore, id: string) => store.closeTab(id)],
        [
          "another client",
          async (store: AppStore, id: string) =>
            store.reconcileTerminalTabs(
              listOf(...store.terminalTabs.map((tab) => tab.id).filter((tabId) => tabId !== id)),
            ),
        ],
      ] as const) {
        const shown = (store: AppStore, panelId: string) => store.layout.getPanelActiveTabId(panelId);
        // opened in another order than they stand in the panel
        const ordered = openStore(treeOf("p1", { p1: ["terminal", "a", "b*", "c", "d"] }), "d", "b", "a", "c");
        ordered.layout.setPanelActiveTab("p1", "b");
        await close(ordered, "b");
        assertEqual(`${shown(ordered, "p1")} ${ordered.activeTerminalId}`, "c c", `${who}: the next tab of the bar`);

        const split = openStore(treeOf("p1", { p1: ["terminal", "a*", "b"], p2: ["terminal", "c*"] }), "a", "c", "b");
        split.layout.setPanelActiveTab("p1", "a");
        await close(split, "a");
        assertEqual(`${shown(split, "p1")} ${split.activeTerminalId}`, "b b", `${who}: not what another panel shows`);

        const lastOfPanel = openStore(treeOf("p1", { p1: ["terminal", "a", "b*"], p2: ["terminal", "c*"] }), "c", "a", "b");
        lastOfPanel.layout.setPanelActiveTab("p2", "c");
        await close(lastOfPanel, "c");
        assertEqual(lastOfPanel.activeTerminalId, "b", `${who}: its panel is gone, the other one is looked at`);

        const files = openStore(
          treeOf("p1", { p1: ["terminal", "a*", "b", "c"], f: ["filesystem", "a*", "b", "c"] }),
          "a",
          "b",
          "c",
        );
        files.layout.setPanelActiveTab("f", "c");
        await close(files, "a");
        assertEqual(files.activeTerminalId, "c", `${who}: the tab chosen in a file panel stays the active one`);
      }
    },
  );

  await runCase(
    "a closed or deleted chat hands over to the one its panel shows then",
    async () => {
      const originalWindow = (globalThis as any).window;
      installBootstrapWindowMock(buildPersistedTree());
      const open = (): AppStore => {
        const store = new AppStore();
        const ids = ["one", "two", "three", "four", "five"];
        for (const id of ids) store.chat.ensureSession(id, id);
        store.chat.sessions
          .filter((session) => !ids.includes(session.id))
          .forEach((session) => store.chat.closeSession(session.id));
        store.chat.sessionInventoryHydrated = true;
        store.layout.isReady = true;
        store.layout.setViewport(1600, 900);
        store.layout.tree = treeOf("p1", { p1: ["chat", "one", "two*", "three"], p2: ["chat", "four*", "five"] });
        store.layout.syncPanelBindings();
        store.layout.setPanelActiveTab("p1", "two");
        return store;
      };
      const state = (store: AppStore) => `${store.layout.getPanelActiveTabId("p1")} ${store.chat.activeSessionId}`;
      const closed = open();
      closed.chat.closeSession("two");
      assertEqual(state(closed), "three three", "closed");
      closed.chat.closeSession("three");
      assertEqual(state(closed), "one one", "the last of the bar: the one before it");

      const inSecondPanel = open();
      inSecondPanel.layout.setPanelActiveTab("p2", "four");
      inSecondPanel.chat.closeSession("four");
      assertEqual(inSecondPanel.chat.activeSessionId, "five", "of the panel that had it, not of the first one");

      const deleted = open();
      (globalThis as any).window.gyshell.agent.deleteChatSessions = async () => {};
      await deleted.chat.deleteChatSessions(["two", "four"]);
      assertEqual(state(deleted), "three three", "several deleted at once");
      (globalThis as any).window = originalWindow;
    },
  );

  await runCase(
    "a saved layout whose front tabs were closed since makes the ones active that it shows instead",
    async () => {
      const originalWindow = (globalThis as any).window;
      installBootstrapWindowMock(buildPersistedTree());
      const store = openStore(treeOf("p1", { p1: ["terminal", "x*", "y", "a"] }), "x", "y", "a");
      store.isBootstrapped = true;
      const first = await store.layout.saveCurrentLayoutSlot();
      const second = await store.layout.saveCurrentLayoutSlot();
      assertCondition(!!first && !!second && first.id !== second.id, "two layouts are saved");
      store.layout.setPanelActiveTab("p1", "a");
      await store.closeTab("x");
      assertEqual(await store.layout.applySavedLayoutSlot(first!.id), true, "the first one is back");
      const [panelId] = store.layout.getPanelIdsByKind("terminal");
      assertEqual(store.layout.getPanelActiveTabId(panelId), "y", "the neighbor of the closed tab");
      assertEqual(store.activeTerminalId, "y", "is the active one");
      (globalThis as any).window = originalWindow;
    },
  );

  await runCase(
    "after a restart with a chat in front that was never sent to, the chat shown instead is the active one",
    async () => {
      const originalWindow = (globalThis as any).window;
      const loaded: string[] = [];
      installBootstrapWindowMock(treeOf("p1", { p1: ["chat", "one", "two", "unsent*"] }), {
        allChatHistory: [{ id: "one", title: "one" }, { id: "two", title: "two" }],
        getUiMessages: async (id) => {
          loaded.push(id);
          return [];
        },
      });
      const store = new AppStore();
      store.layout.setViewport(1600, 900);
      for (const name of ["loadTools", "loadSkills", "loadMemory", "loadCommandPolicyLists", "loadAccessTokens", "loadVersionState", "loadMobileWebStatus", "checkVersion"]) {
        (store as any)[name] = async () => {};
      }
      await store.bootstrap();
      assertEqual(store.layout.getPanelActiveTabId("p1"), "two", "shown");
      assertEqual(store.chat.activeSessionId, "two", "active");
      assertEqual(loaded.join(), "two", "and no other one is loaded");
      (globalThis as any).window = originalWindow;
    },
  );

  await runCase(
    "after a restart the terminal panel that had the focus decides, in the main window and in a detached one",
    async () => {
      const tree = treeOf("p2", { p1: ["terminal", "a*", "b"], p2: ["terminal", "c", "d*"] });
      const originalWindow = (globalThis as any).window;
      const { role, detachedStateToken, sourceClientId } = WINDOW_CONTEXT as any;
      try {
        for (const where of ["main", "detached"]) {
          installBootstrapWindowMock(tree, { terminalListPayload: listOf("a", "b", "c", "d") });
          (globalThis as any).window.localStorage = createStorage(new Map());
          (globalThis as any).window.sessionStorage = createStorage(new Map());
          if (where === "detached") {
            installDetachedWindowHandoff("restart", { sourceClientId: "win-main", layoutTree: tree, createdAt: 1 });
            Object.assign(WINDOW_CONTEXT, { role: "detached", detachedStateToken: "restart", sourceClientId: "win-main" });
          }
          const store = new AppStore();
          store.layout.setViewport(1600, 900);
          for (const name of ["loadTools", "loadSkills", "loadMemory", "loadCommandPolicyLists", "loadAccessTokens", "loadVersionState", "loadMobileWebStatus", "checkVersion"]) {
            (store as any)[name] = async () => {};
          }
          await store.bootstrap();
          assertEqual(
            ["p1", "p2"].map((id) => store.layout.getPanelActiveTabId(id)).join(),
            "a,d",
            `${where}: both panels show what they showed`,
          );
          assertEqual(store.activeTerminalId, "d", `${where}: the one in focus is the active one`);
        }
      } finally {
        Object.assign(WINDOW_CONTEXT, { role, detachedStateToken, sourceClientId });
        (globalThis as any).window = originalWindow;
      }
    },
  );

  await runCase(
    "resolveMonitorSourceKey derives ssh identity before monitorIdentity hydration",
    async () => {
      const store = new AppStore();
      const sshPending = {
        id: "ssh-pending",
        title: "SSH Pending",
        config: {
          type: "ssh",
          host: "Example.COM",
          port: 22,
          username: "Admin",
        },
        capabilities: { supportsMonitor: true },
        connectionRef: { type: "ssh", entryId: "conn-abc" },
      } as any;

      const key = store.resolveMonitorSourceKey(sshPending);
      assertEqual(
        key,
        "ssh://admin@example.com:22",
        "ssh placeholders should derive the canonical monitor identity before hydration",
      );
    },
  );

  await runCase(
    "resolveMonitorSourceKey prefers monitorIdentity over connectionRef.entryId",
    async () => {
      const store = new AppStore();
      const sshWithBoth = {
        id: "ssh-1",
        title: "SSH Both",
        config: { type: "ssh" },
        capabilities: { supportsMonitor: true },
        connectionRef: { type: "ssh", entryId: "conn-abc" },
        monitorIdentity: "ssh://admin@10.0.0.1:22",
      } as any;

      const key = store.resolveMonitorSourceKey(sshWithBoth);
      assertEqual(
        key,
        "ssh://admin@10.0.0.1:22",
        "monitorIdentity should take priority over connectionRef.entryId",
      );
    },
  );

  await runCase(
    "resolveMonitorSourceKey falls back to terminal id when ssh has no identity",
    async () => {
      const store = new AppStore();
      const sshNoEntry = {
        id: "ssh-orphan",
        title: "SSH Orphan",
        config: { type: "ssh" },
        capabilities: { supportsMonitor: true },
      } as any;

      const key = store.resolveMonitorSourceKey(sshNoEntry);
      assertEqual(
        key,
        "ssh-orphan",
        "ssh without monitorIdentity or entryId should fall back to terminal id",
      );
    },
  );

  await runCase(
    "setMonitorEnabled toggles the source key in monitorEnabledSources",
    async () => {
      const originalWindow = (globalThis as any).window;
      (globalThis as any).window = {
        gyshell: {
          uiSettings: { set: async () => {} },
          monitor: {
            start: async () => ({ ok: true }),
            stop: async () => ({ ok: true }),
            subscribe: async () => ({ ok: true }),
            unsubscribe: async () => ({ ok: true }),
            onSnapshot: () => () => {},
          },
        },
      };
      try {
        const store = new AppStore();
        (store as any).terminalTabs = [
          {
            id: "local-a",
            title: "Local A",
            config: { type: "local" },
            capabilities: { supportsMonitor: true },
            connectionRef: { type: "local" },
            runtimeState: "ready",
          },
          {
            id: "ssh-1",
            title: "SSH Win",
            config: { type: "ssh" },
            capabilities: { supportsMonitor: true },
            connectionRef: { type: "ssh", entryId: "conn-win" },
            runtimeState: "ready",
          },
        ];

        assertEqual(
          store.isMonitorSourceEnabled("local-a"),
          false,
          "new terminals should default to disabled",
        );

        store.setMonitorEnabled("local-a", true);
        assertEqual(
          store.isMonitorSourceEnabled("local-a"),
          true,
          "enabling should update the source state",
        );
        assertEqual(
          store.monitorEnabledSources.includes("local://default"),
          true,
          "local source key should be in enabled list",
        );

        store.setMonitorEnabled("local-a", false);
        assertEqual(
          store.isMonitorSourceEnabled("local-a"),
          false,
          "disabling should remove the source from enabled list",
        );

        store.setMonitorEnabled("ssh-1", true);
        assertEqual(
          store.isMonitorSourceEnabled("ssh-1"),
          true,
          "ssh source should be independently toggleable",
        );
        assertEqual(
          store.isMonitorSourceEnabled("local-a"),
          false,
          "local should remain disabled when ssh is enabled",
        );
      } finally {
        (globalThis as any).window = originalWindow;
      }
    },
  );

  await runCase(
    "monitorEnabledSources stay enabled when monitorIdentity arrives after hydration",
    async () => {
      const originalWindow = (globalThis as any).window;
      (globalThis as any).window = {
        gyshell: {
          uiSettings: { set: async () => {} },
          monitor: {
            start: async () => ({ ok: true }),
            stop: async () => ({ ok: true }),
            subscribe: async () => ({ ok: true }),
            unsubscribe: async () => ({ ok: true }),
            onSnapshot: () => () => {},
          },
        },
      };
      try {
        const store = new AppStore();
        (store as any).isBootstrapped = true;
        (store.layout as any).syncPanelBindings = () => {};
        (store as any).collectAssignedTabsByKind = () => ({
          chat: [],
          terminal: [],
          filesystem: [],
          monitor: ["ssh-pending"],
        });
        (store as any).terminalTabs = [
          {
            id: "ssh-pending",
            title: "SSH Pending",
            config: {
              type: "ssh",
              host: "Example.COM",
              port: 22,
              username: "Admin",
            },
            capabilities: { supportsMonitor: true },
            connectionRef: { type: "ssh", entryId: "conn-abc" },
            runtimeState: "initializing",
          },
        ];

        store.setMonitorEnabled("ssh-pending", true);
        assertEqual(
          JSON.stringify(store.monitorEnabledSources),
          JSON.stringify(["ssh://admin@example.com:22"]),
          "pre-hydration monitor state should be stored under the canonical source key",
        );

        store.reconcileTerminalTabs({
          terminals: [
            {
              id: "ssh-pending",
              title: "SSH Pending",
              type: "ssh",
              cols: 80,
              rows: 24,
              runtimeState: "ready",
              monitorIdentity: "ssh://admin@example.com:22",
            },
          ],
        } as any);

        assertEqual(
          store.isMonitorSourceEnabled("ssh-pending"),
          true,
          "hydration should not pause a source that was already enabled",
        );
      } finally {
        (globalThis as any).window = originalWindow;
      }
    },
  );

  await runCase(
    "monitor sessions retain a ready sibling for an enabled initializing source tab",
    async () => {
      const originalWindow = (globalThis as unknown as { window?: unknown })
        .window;
      const startCalls: Array<{ terminalId: string; intervalMs?: number }> = [];
      const subscribeCalls: string[] = [];

      try {
        (globalThis as unknown as { window: unknown }).window = {
          gyshell: {
            settings: {
              set: async () => {},
            },
            uiSettings: {
              set: async () => {},
            },
            monitor: {
              start: async (terminalId: string, intervalMs?: number) => {
                startCalls.push({ terminalId, intervalMs });
                return { ok: true };
              },
              stop: async () => ({ ok: true }),
              subscribe: async (terminalId: string) => {
                subscribeCalls.push(terminalId);
                return { ok: true };
              },
              unsubscribe: async () => ({ ok: true }),
              onSnapshot: () => () => {},
            },
          },
        };

        const store = new AppStore();
        (store as any).isBootstrapped = true;
        (store.layout as any).syncPanelBindings = () => {};
        (store as any).collectAssignedTabsByKind = () => ({
          chat: [],
          terminal: [],
          filesystem: [],
          monitor: ["local-b"],
        });
        (store as any).monitorEnabledSources = ["local://default"];

        store.reconcileTerminalTabs({
          terminals: [
            {
              id: "local-a",
              title: "Local A",
              type: "local",
              cols: 80,
              rows: 24,
              runtimeState: "ready",
              monitorIdentity: "local://default",
            },
            {
              id: "local-b",
              title: "Local B",
              type: "local",
              cols: 80,
              rows: 24,
              runtimeState: "initializing",
              monitorIdentity: "local://default",
            },
          ],
        } as any);
        await Promise.resolve();

        assertEqual(
          JSON.stringify(startCalls),
          JSON.stringify([
            { terminalId: "local-a", intervalMs: 3500 },
            { terminalId: "local-b", intervalMs: 3500 },
          ]),
          "an enabled source should retain a ready sibling first, then the assigned owner tab",
        );
        assertEqual(
          JSON.stringify(subscribeCalls),
          JSON.stringify(["local-b"]),
          "only the assigned monitor tab should subscribe for snapshot delivery",
        );
      } finally {
        (globalThis as unknown as { window?: unknown }).window = originalWindow;
      }
    },
  );

  await runCase(
    "setMonitorEnabled links all terminals sharing the same source key",
    async () => {
      const originalWindow = (globalThis as any).window;
      (globalThis as any).window = {
        gyshell: {
          uiSettings: { set: async () => {} },
          monitor: {
            start: async () => ({ ok: true }),
            stop: async () => ({ ok: true }),
            subscribe: async () => ({ ok: true }),
            unsubscribe: async () => ({ ok: true }),
            onSnapshot: () => () => {},
          },
        },
      };
      try {
        const store = new AppStore();
        (store as any).terminalTabs = [
          {
            id: "ssh-a",
            title: "SSH A",
            config: { type: "ssh" },
            capabilities: { supportsMonitor: true },
            monitorIdentity: "ssh://admin@10.0.0.1:22",
            runtimeState: "ready",
          },
          {
            id: "ssh-b",
            title: "SSH B",
            config: { type: "ssh" },
            capabilities: { supportsMonitor: true },
            monitorIdentity: "ssh://admin@10.0.0.1:22",
            runtimeState: "ready",
          },
          {
            id: "ssh-c",
            title: "SSH C",
            config: { type: "ssh" },
            capabilities: { supportsMonitor: true },
            monitorIdentity: "ssh://root@10.0.0.2:22",
            runtimeState: "ready",
          },
        ];

        store.setMonitorEnabled("ssh-a", true);
        assertEqual(
          store.isMonitorSourceEnabled("ssh-b"),
          true,
          "ssh-b should be linked to ssh-a via shared monitorIdentity",
        );
        assertEqual(
          store.isMonitorSourceEnabled("ssh-c"),
          false,
          "ssh-c should remain independent (different monitorIdentity)",
        );

        store.setMonitorEnabled("ssh-b", false);
        assertEqual(
          store.isMonitorSourceEnabled("ssh-a"),
          false,
          "disabling via ssh-b should also disable ssh-a (same source)",
        );
      } finally {
        (globalThis as any).window = originalWindow;
      }
    },
  );

  await runCase(
    "monitorEnabledSources restores from persisted settings array",
    async () => {
      const store = new AppStore();
      const persisted = ["local://default", "ssh://admin@win-server:22"];
      (store as any).monitorEnabledSources = persisted;
      (store as any).terminalTabs = [
        {
          id: "local-a",
          title: "Local A",
          config: { type: "local" },
          capabilities: { supportsMonitor: true },
          monitorIdentity: "local://default",
          runtimeState: "ready",
        },
        {
          id: "ssh-1",
          title: "SSH Win",
          config: { type: "ssh" },
          capabilities: { supportsMonitor: true },
          monitorIdentity: "ssh://admin@win-server:22",
          runtimeState: "ready",
        },
        {
          id: "ssh-2",
          title: "SSH LA",
          config: { type: "ssh" },
          capabilities: { supportsMonitor: true },
          monitorIdentity: "ssh://user@la-server:22",
          runtimeState: "ready",
        },
      ];

      assertEqual(
        store.isMonitorSourceEnabled("local-a"),
        true,
        "restored local source should be enabled",
      );
      assertEqual(
        store.isMonitorSourceEnabled("ssh-1"),
        true,
        "restored ssh source should be enabled",
      );
      assertEqual(
        store.isMonitorSourceEnabled("ssh-2"),
        false,
        "non-restored ssh source should remain disabled",
      );
    },
  );
};

// an operation that never settles (e.g. a write this spec holds) lets the event loop drain and the process exit 0 in the
// middle of a case: that is a failure, not a pass
let finished = false;
process.on("exit", (code) => {
  if (code === 0 && !finished) {
    console.error("The AppStore spec stopped before its last case: an operation never settled.");
    process.exitCode = 1;
  }
});

void run()
  .then(() => {
    finished = true;
    console.log("All AppStore extreme tests passed.");
  })
  .catch((error) => {
    console.error(error);
    throw error;
  });
