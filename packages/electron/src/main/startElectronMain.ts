import {
  app,
  BrowserWindow,
  powerSaveBlocker,
  powerMonitor,
  screen,
  shell,
} from "electron";
import { join, resolve } from "path";
import { readOpaqueNonBlankWellFormedString } from "@gyshell/shared";
import { SettingsService } from "../../../backend/src/services/SettingsService";
import { UiSettingsStore } from "../settings/UiSettingsStore";
import { SSH_KNOWN_HOSTS_FILE_NAME } from "../../../backend/src/services/ssh/SshHostKeys";
import { TerminalService } from "../../../backend/src/services/TerminalService";
import { FileSystemService } from "../../../backend/src/services/FileSystemService";
import { FileTransferService } from "../../../backend/src/services/FileTransferService";
import { AgentService_v2 } from "../../../backend/src/services/AgentService_v2";
import { CommandPolicyService } from "../../../backend/src/services/CommandPolicy/CommandPolicyService";
import { McpToolService } from "../../../backend/src/services/McpToolService";
import { ThemeConfigStore } from "../theme/ThemeConfigStore";
import {
  applyPlatformWindowTweaks,
  getPlatformBrowserWindowOptions,
} from "./platform/windowChrome";
import { SkillService } from "../../../backend/src/services/SkillService";
import { MemoryService } from "../../../backend/src/services/MemoryService";
import { UIHistoryService } from "../../../backend/src/services/UIHistoryService";
import { ChatHistoryService } from "../../../backend/src/services/ChatHistoryService";
import { GatewayService } from "../../../backend/src/services/Gateway/GatewayService";
import { ElectronGatewayIpcAdapter } from "../gateway/ElectronGatewayIpcAdapter";
import { ElectronWindowTransport } from "../gateway/ElectronWindowTransport";
import { WebSocketGatewayAdapter } from "../../../backend/src/services/Gateway/WebSocketGatewayAdapter";
import { createWebSocketGatewayBridges } from "../../../backend/src/services/Gateway/webSocketBridges";
import {
  WebSocketGatewayControlService,
  resolveWsGatewayPolicyFromEnv,
} from "../../../backend/src/services/Gateway/WebSocketGatewayControlService";
import { ImageAttachmentService } from "../../../backend/src/services/ImageAttachmentService";
import { VersionService } from "../../../backend/src/services/VersionService";
import { AccessTokenService } from "../../../backend/src/services/AccessToken/AccessTokenService";
import { TerminalCommandDraftService } from "../../../backend/src/services/TerminalCommandDraftService";
import { ElectronAppSettingsMigration } from "../settings/ElectronAppSettingsMigration";
import { cleanupDeprecatedCliLaunchers } from "./DeprecatedCliCleanupService";
import {
  configurePackagedCliEnvironment,
  startPackagedCliIntegration,
} from "./CliIntegrationService";
import { TerminalStateStore } from "../../../backend/src/services/terminal/TerminalStateStore";
import {
  openTerminalPersistenceStore,
} from "../../../backend/src/services/terminal/TerminalPersistenceStore";
import { MobileWebServerService } from "../services/MobileWebServerService";
import { ResourceMonitorService } from "../../../backend/src/services/ResourceMonitorService";
import { MonitorWindowRegistry } from "./MonitorWindowRegistry";
import { ChatDraftExchange } from "./ChatDraftExchange";
import {
  DetachedWindowRegistry,
  normalizeDetachedWindowInitialState,
  normalizeDetachedWindowOpenOptions,
  normalizeDetachedWindowTabOwnership,
  normalizeDetachedWindowTabTarget,
} from "./DetachedWindowRegistry";
import {
  normalizeAppWindowCreationOptions,
  type AppWindowCreationOptions,
  type AppWindowRole,
} from "./windowCreationAdmission";
import {
  broadcastTerminalRecoveryHint,
  isDisplayMetricsRecoveryRelevant,
} from "./terminalRecovery";
import { HistoryMigrationCoordinator } from "./HistoryMigrationCoordinator";
import { HistorySqliteStore } from "../../../backend/src/services/history/HistorySqliteStore";
import {
  HistoryStorageMigration,
  runHistoryUpgradeInThisThread,
} from "../../../backend/src/services/history/HistoryStorageMigration";
import {
  resolveHistoryStorageDir,
  resolveHistoryStoragePaths,
} from "../../../backend/src/services/history/historyStoragePaths";
import { acquireDataFolderLock, isSameFolder } from "../../../backend/src/services/dataFolderLock";
import { createWorkerHistoryUpgradeRunner } from "../../../backend/src/services/history/historyUpgradeWorkerClient";
// electron-vite builds this module as its own worker chunk and returns a function that starts it
import createHistoryUpgradeWorker from "../../../backend/src/services/history/historyUpgradeWorker?nodeWorker";
import createChatSearchWorker from "../../../backend/src/services/history/chatSearchWorker?nodeWorker";
import { SleepBlockerService } from "./SleepBlockerService";
import { AgentSettingProfileService } from "../../../backend/src/services/AgentSettingProfileService";
import { MacOSPermissionService } from "../services/MacOSPermissionService";
import { GyllSkillService } from "../services/GyllSkillService";
import { skillFiles } from "../../../cli/src/skill/skillFiles";
import {
  decideRendererRecovery,
  shouldRecoverWindowsForChildProcess,
  type RendererRecoveryReason,
} from "./rendererRecovery";
import { createQuitShutdown } from "./quitShutdown";
import { isExternallyOpenableUrl } from "./externalUrl";
import type { SessionOwnershipIpcRequests } from "../gateway/ipcContract/agentIpc";
import type {
  MacOSPermissionIpcRequests,
  MonitorIpcRequests,
  WindowControlIpcRequests,
  WindowingIpcRequests,
  WindowingIpcSyncRequests,
} from "../gateway/ipcContract/desktopIpc";
import {
  registerIpcRequests,
  registerIpcSyncRequests,
  sendIpcEvent,
} from "../gateway/ipcRegistration";
import { RendererSessionRegistrationGate } from "../gateway/rendererSessionRegistrationGate";
import type { IpcMainInvokeEvent } from "electron";

let mainWindow: BrowserWindow | null = null;
/**
 * Set once GyShell starts to quit (its last window closed, or a quit was asked for): it opens no window after. Never
 * cleared: GyShell does not cancel a quit once one starts.
 */
let quitting = false;
let relaunchRequested = false;
let settingsService: SettingsService;
let uiSettingsStore: UiSettingsStore;
let terminalService: TerminalService;
let fileSystemService: FileSystemService;
let fileTransferService: FileTransferService;
let agentService: AgentService_v2;
let commandPolicyService: CommandPolicyService;
let mcpToolService: McpToolService;
let themeStore: ThemeConfigStore;
let skillService: SkillService;
let memoryService: MemoryService;
let uiHistoryService: UIHistoryService;
let imageAttachmentService: ImageAttachmentService;
let versionService: VersionService;
let gyllSkillService: GyllSkillService;
let accessTokenService: AccessTokenService;
let terminalCommandDraftService: TerminalCommandDraftService;
let webSocketGatewayControlService: WebSocketGatewayControlService | null =
  null;
let mobileWebServerService: MobileWebServerService | null = null;
let resourceMonitorService: ResourceMonitorService;
let monitorWindowRegistry: MonitorWindowRegistry;
const detachedWindowRegistry = new DetachedWindowRegistry<BrowserWindow>();
const chatDraftExchange = new ChatDraftExchange();
let historyStore: HistorySqliteStore | null = null;
let sleepBlockerService: SleepBlockerService | null = null;
let agentSettingProfileService: AgentSettingProfileService;
let macOSPermissionService: MacOSPermissionService;

const DETACHED_WINDOW_DEFAULT_WIDTH_SCALE = 0.5;
const DETACHED_WINDOW_DEFAULT_HEIGHT_SCALE = 0.75;

interface RendererRecoveryInstallOptions {
  role: AppWindowRole;
  detachedStateToken?: string;
  sourceClientId?: string;
}

interface RendererRecoveryRuntimeState {
  attempts: number;
  lastFailureAt?: number;
  safeMode: boolean;
  handlingFailure: boolean;
  stableResetTimer?: ReturnType<typeof setTimeout>;
  unresponsiveTimer?: ReturnType<typeof setTimeout>;
}

const rendererRecoveryStateByWindow = new WeakMap<
  BrowserWindow,
  RendererRecoveryRuntimeState
>();
const rendererRecoveryRequestByWindow = new WeakMap<
  BrowserWindow,
  (reason: RendererRecoveryReason) => void
>();

const loadRendererDocumentForRecovery = (
  windowInstance: BrowserWindow,
  options: RendererRecoveryInstallOptions,
  safeMode: boolean,
): void => {
  if (windowInstance.isDestroyed()) return;
  const query = new URLSearchParams();
  if (safeMode) query.set("safeMode", "1");
  if (options.role === "detached") {
    query.set("windowRole", "detached");
    if (options.detachedStateToken?.trim()) {
      query.set("detachedStateToken", options.detachedStateToken.trim());
    }
    if (options.sourceClientId?.trim()) {
      query.set("sourceClientId", options.sourceClientId.trim());
    }
  }
  const queryString = query.toString();
  const suffix = queryString ? `?${queryString}` : "";
  if (!app.isPackaged) {
    const devUrl = process.env.ELECTRON_RENDERER_URL;
    if (!devUrl) return;
    void windowInstance
      .loadURL(`${devUrl}/index.html${suffix}`)
      .catch(() => undefined);
    return;
  }
  const queryPayload: Record<string, string> = {};
  query.forEach((value, key) => {
    queryPayload[key] = value;
  });
  void windowInstance
    .loadFile(join(__dirname, "../renderer/index.html"), {
      ...(Object.keys(queryPayload).length > 0 ? { query: queryPayload } : {}),
    })
    .catch(() => undefined);
};

const installRendererRecoveryHandlers = (
  windowInstance: BrowserWindow,
  options: RendererRecoveryInstallOptions,
): void => {
  if (rendererRecoveryStateByWindow.has(windowInstance)) return;
  const state: RendererRecoveryRuntimeState = {
    attempts: 0,
    safeMode: false,
    handlingFailure: false,
  };
  rendererRecoveryStateByWindow.set(windowInstance, state);

  const clearTimers = (): void => {
    if (state.stableResetTimer) clearTimeout(state.stableResetTimer);
    if (state.unresponsiveTimer) clearTimeout(state.unresponsiveTimer);
    state.stableResetTimer = undefined;
    state.unresponsiveTimer = undefined;
  };

  const noteStableLoad = (): void => {
    state.handlingFailure = false;
    if (state.stableResetTimer) clearTimeout(state.stableResetTimer);
    state.stableResetTimer = setTimeout(() => {
      state.attempts = 0;
      state.lastFailureAt = undefined;
      state.safeMode = false;
      state.stableResetTimer = undefined;
    }, 15_000);
  };

  const recover = (reason: RendererRecoveryReason): void => {
    if (windowInstance.isDestroyed() || state.handlingFailure) return;
    state.handlingFailure = true;
    const decision = decideRendererRecovery(reason, {
      attempts: state.attempts,
      lastFailureAt: state.lastFailureAt,
    });
    state.attempts = decision.attempt;
    state.lastFailureAt = Date.now();
    state.safeMode = decision.safeMode || state.safeMode;
    console.error(
      `[RendererRecovery] renderer failure reason=${reason} action=${decision.action} attempt=${decision.attempt}`,
    );

    if (decision.action === "reload" && !state.safeMode) {
      windowInstance.webContents.reload();
      return;
    }

    // Safe mode keeps the same BrowserWindow, settings, and backend ownership.
    // Only internal hydration limits are reduced, so recovery does not alter
    // the workspace's visible mode or interaction contract.
    loadRendererDocumentForRecovery(windowInstance, options, true);
  };

  rendererRecoveryRequestByWindow.set(windowInstance, recover);
  windowInstance.webContents.on("did-finish-load", noteStableLoad);
  windowInstance.webContents.on("render-process-gone", (_event, details) => {
    const rawReason = String((details as any)?.reason || "crashed").toLowerCase();
    recover(
      rawReason === "killed"
        ? "killed"
        : rawReason === "oom"
          ? "oom"
          : rawReason === "launch-failed"
            ? "child-process-gone"
            : "crashed",
    );
  });
  windowInstance.on("unresponsive", () => {
    if (state.unresponsiveTimer) return;
    state.unresponsiveTimer = setTimeout(() => {
      state.unresponsiveTimer = undefined;
      recover("unresponsive");
    }, 3_000);
  });
  windowInstance.on("responsive", () => {
    if (state.unresponsiveTimer) clearTimeout(state.unresponsiveTimer);
    state.unresponsiveTimer = undefined;
  });
  windowInstance.webContents.on(
    "did-fail-load",
    (_event, errorCode, _errorDescription, _validatedURL, isMainFrame) => {
      if (!isMainFrame || errorCode === -3) return;
      // A failed reload does not emit did-finish-load, so clear the in-flight
      // guard before attempting the next bounded recovery step.
      state.handlingFailure = false;
      recover("load-failure");
    },
  );
  windowInstance.once("closed", () => {
    clearTimers();
    rendererRecoveryStateByWindow.delete(windowInstance);
    rendererRecoveryRequestByWindow.delete(windowInstance);
  });
};

/** Tells the windows that drafts of these chats can be collected; `from` left them itself. */
const announceChatDrafts = (
  sessionIds: string[],
  from?: BrowserWindow,
): void => {
  if (sessionIds.length === 0) return;
  BrowserWindow.getAllWindows().forEach((win) => {
    if (win === from || win.isDestroyed() || win.webContents.isDestroyed()) {
      return;
    }
    sendIpcEvent(win.webContents, "windowing:chatDraftsLeft", { sessionIds });
  });
};

function createWindow(options?: AppWindowCreationOptions): BrowserWindow {
  const normalizedOptions = normalizeAppWindowCreationOptions(options);
  if (!normalizedOptions) {
    throw new Error("Invalid native window creation options.");
  }
  const role = normalizedOptions.role;
  const isMainWindow = role === "main";
  const settings = settingsService.getSettings();
  const uiSettings = uiSettingsStore.getSettings();
  const savedWindow = isMainWindow ? settings.layout?.window : undefined;

  let width = isMainWindow ? 800 : 980;
  let height = isMainWindow ? 500 : 720;
  let x: number | undefined;
  let y: number | undefined;

  if (savedWindow) {
    width = savedWindow.width;
    height = savedWindow.height;
    x = savedWindow.x;
    y = savedWindow.y;
  } else {
    // Match WaveTerm-like default sizing: fill most of the work area, but capped.
    // (Wave uses: width/height = workArea - 200, caps 2000x1200, mins 800x500)
    const { width: workAreaW, height: workAreaH } =
      screen.getPrimaryDisplay().workAreaSize;
    if (isMainWindow) {
      width = Math.min(Math.max(workAreaW - 200, 800), 2000);
      height = Math.min(Math.max(workAreaH - 200, 500), 1200);
    } else {
      const defaultDetachedWidth = Math.min(
        Math.max(workAreaW - 280, 760),
        1800,
      );
      const defaultDetachedHeight = Math.min(
        Math.max(workAreaH - 220, 420),
        1200,
      );
      width = Math.max(
        Math.round(defaultDetachedWidth * DETACHED_WINDOW_DEFAULT_WIDTH_SCALE),
        520,
      );
      height = Math.max(
        Math.round(
          defaultDetachedHeight * DETACHED_WINDOW_DEFAULT_HEIGHT_SCALE,
        ),
        340,
      );
    }
  }

  const platformWindowOptions = getPlatformBrowserWindowOptions(
    uiSettings.themeId,
    themeStore.getCustomThemes(),
  );

  const takesFocus =
    normalizedOptions.role === "main" || normalizedOptions.focus;
  const windowInstance = new BrowserWindow({
    show: takesFocus,
    width,
    height,
    x,
    y,
    minWidth: isMainWindow ? 800 : 520,
    minHeight: isMainWindow ? 500 : 340,
    ...platformWindowOptions,
    webPreferences: {
      preload: join(__dirname, "../preload/index.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      // Chromium's built-in PDF viewer is exposed as a plugin in Electron.
      plugins: true,
      // Prevent Electron from using the sandboxed renderer bundle in dev.
      // This avoids a known class of startup console errors where the sandbox bundle fails early.
      sandbox: false,
    },
  });
  if (isMainWindow) {
    mainWindow = windowInstance;
  } else if (
    !detachedWindowRegistry.register(
      windowInstance,
      normalizedOptions.tabOwnership,
      normalizedOptions.sourceClientId,
    )
  ) {
    windowInstance.destroy();
    throw new Error("Failed to register detached window ownership.");
  }

  const query = new URLSearchParams();
  if (normalizedOptions.safeMode) {
    query.set("safeMode", "1");
  }
  if (!isMainWindow) {
    query.set("windowRole", "detached");
    query.set("detachedStateToken", normalizedOptions.detachedStateToken);
    query.set("sourceClientId", normalizedOptions.sourceClientId);
  }
  const queryString = query.toString();
  const urlSuffix = queryString.length > 0 ? `?${queryString}` : "";

  installRendererRecoveryHandlers(windowInstance, {
    role,
    ...(role === "detached"
      ? {
          detachedStateToken: normalizedOptions.detachedStateToken,
          sourceClientId: normalizedOptions.sourceClientId,
        }
      : {}),
  });

  // Load the app
  if (!app.isPackaged) {
    const devUrl = process.env.ELECTRON_RENDERER_URL;
    if (!devUrl) {
      throw new Error(
        "Missing ELECTRON_RENDERER_URL (electron-vite dev server URL)",
      );
    }
    windowInstance.loadURL(`${devUrl}/index.html${urlSuffix}`);
    if (isMainWindow) {
      windowInstance.webContents.openDevTools();
    }
  } else {
    if (queryString.length > 0) {
      const queryPayload: Record<string, string> = {};
      query.forEach((value, key) => {
        queryPayload[key] = value;
      });
      windowInstance.loadFile(join(__dirname, "../renderer/index.html"), {
        query: queryPayload,
      });
    } else {
      windowInstance.loadFile(join(__dirname, "../renderer/index.html"));
    }
  }

  applyPlatformWindowTweaks(windowInstance);
  if (!takesFocus) windowInstance.showInactive();

  if (isMainWindow) {
    windowInstance.on("close", () => {
      // Detached workspaces are intentionally subordinate to the main workspace.
      // Closing the main window is treated as shutting down the whole app UI,
      // not as a request to preserve child windows independently or to retarget
      // their rollback routing to some future main renderer.
      const detachedWindows = BrowserWindow.getAllWindows().filter(
        (win) => win !== windowInstance && !win.isDestroyed(),
      );
      // A cascade shutdown: nothing is handed back into the closing main
      // workspace.
      detachedWindows.forEach((win) => {
        detachedWindowRegistry.markOwnershipReclaimed(win);
      });
      detachedWindows.forEach((win) => {
        setTimeout(() => {
          if (win !== windowInstance && !win.isDestroyed()) {
            win.close();
          }
        }, 0);
      });
    });
  }

  const windowId = windowInstance.id;
  windowInstance.on("closed", () => {
    // before the tabs go back: the window that gets a chat finds its draft
    announceChatDrafts(chatDraftExchange.releaseClosedWindow(windowId));
    if (isMainWindow) {
      mainWindow = null;
      return;
    }
    // A detached window's tabs go back to the window that handed them over
    // (which hid them meanwhile) when it really closes, never on a reload:
    // the ones it was handed, or the ones its renderer last reported. This
    // holds however it closed, booted or not, crashed or not.
    const handback =
      detachedWindowRegistry.takeOwnershipToReturn(windowInstance);
    detachedWindowRegistry.unregister(windowInstance);
    if (!handback || quitting) return;
    BrowserWindow.getAllWindows().forEach((win) => {
      if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
        sendIpcEvent(
          win.webContents,
          "windowing:reclaimDetachedTabs",
          handback,
        );
      }
    });
  });

  // Open external links in the default browser
  windowInstance.webContents.setWindowOpenHandler(({ url }) => {
    if (isExternallyOpenableUrl(url)) {
      shell.openExternal(url);
    }
    return { action: "deny" };
  });

  windowInstance.webContents.on("will-navigate", (event, url) => {
    if (url === windowInstance.webContents.getURL()) return;
    // GyShell never navigates its windows: a link or file dropped on one would
    // replace the app. Web links open in the default browser instead.
    event.preventDefault();
    if (isExternallyOpenableUrl(url)) {
      shell.openExternal(url);
    }
  });

  if (!isMainWindow) {
    return windowInstance;
  }

  // Save window bounds on resize or move
  const saveBounds = () => {
    if (!mainWindow) return;
    const bounds = mainWindow.getBounds();
    settingsService.setSettings({
      layout: {
        window: bounds,
      },
    });
  };
  windowInstance.on("resize", saveBounds);
  windowInstance.on("move", saveBounds);
  return windowInstance;
}

/**
 * A window asked for while GyShell is quitting (a second launch, or a click on the macOS Dock icon): this copy opens
 * none, and a second launch quits at once while this copy holds the locks, so GyShell starts again once it exits.
 */
function relaunchAfterQuit(): void {
  if (relaunchRequested) return;
  relaunchRequested = true;
  // An AppImage, or a Windows portable build, runs from a folder unpacked for this run that is gone once it exits:
  // start again the file that was launched.
  const launchedFile = process.env.APPIMAGE || process.env.PORTABLE_EXECUTABLE_FILE;
  app.relaunch(launchedFile ? { execPath: launchedFile, args: process.argv.slice(1) } : undefined);
}

/** Brings the main window to the front: a second launch of GyShell asks for it. */
function showMainWindow(): void {
  if (quitting) {
    relaunchAfterQuit();
    return;
  }
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

export async function startElectronMain(): Promise<void> {
  // One GyShell per data folder. A second launch (from a terminal, or any launch on Windows and Linux) shows the
  // running window and quits before it reads or writes anything.
  if (!app.requestSingleInstanceLock()) {
    app.quit();
    return;
  }
  app.on("second-instance", showMainWindow);
  await app.whenReady();

  const userDataDir = app.getPath("userData");
  if (!(process.env.GYSHELL_STORE_DIR || "").trim()) {
    process.env.GYSHELL_STORE_DIR = userDataDir;
  }
  // The folders of GyShell's data: the store folder (history, memory and the other stores: GYSHELL_STORE_DIR, by
  // default userData) and userData (settings, terminal state, image attachments). Electron's lock above only stops a
  // copy with the same userData: these also stop a headless backend, or a copy with another userData, on either
  // folder. Held until exit (quit handlers still write them). A folder in use ends the start here: the app's entry
  // says why and exits. One folder is locked once: a second lock on it from this process would find it in use.
  const storeDir = resolveHistoryStorageDir();
  acquireDataFolderLock(storeDir);
  if (!isSameFolder(storeDir, userDataDir)) {
    acquireDataFolderLock(userDataDir);
  }

  configurePackagedCliEnvironment();

  try {
    cleanupDeprecatedCliLaunchers();
  } catch (error) {
    console.warn("[Main] Failed to clean up deprecated gyll launchers:", error);
  }

  const projectRoot = resolve(__dirname, "../..");

  const historyMigrationCoordinator = new HistoryMigrationCoordinator();
  historyMigrationCoordinator.registerHandlers();

  // Install the session ownership IPC contract before creating the renderer.
  // The backend gateway is intentionally initialized later, after history
  // migration and terminal restore; requests are queued by this gate instead
  // of surfacing a transient "No handler registered" error to the renderer.
  const rendererSessionRegistrationGate =
    new RendererSessionRegistrationGate<IpcMainInvokeEvent>();
  registerIpcRequests<SessionOwnershipIpcRequests>({
    "agent:registerSession": (event, sessionId) =>
      rendererSessionRegistrationGate.dispatch(event, "register", sessionId),
    "agent:unregisterSession": (event, sessionId) =>
      rendererSessionRegistrationGate.dispatch(event, "unregister", sessionId),
  });

  // Run Electron-only data migrations before services consume persisted state.
  const settingsMigration = new ElectronAppSettingsMigration();
  settingsMigration.run();

  settingsService = new SettingsService();
  uiSettingsStore = new UiSettingsStore();
  macOSPermissionService = new MacOSPermissionService(
    uiSettingsStore,
    process.platform,
    app.getVersion(),
    undefined,
    [app.getPath("exe"), app.getAppPath()],
  );
  registerIpcRequests<MacOSPermissionIpcRequests>({
    "system:getMacOSFullDiskAccessState": () =>
      macOSPermissionService.getFullDiskAccessState(),
    "system:openMacOSFullDiskAccessSettings": async () => {
      if (process.platform !== "darwin") return;
      const urls = [
        "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles",
        "x-apple.systempreferences:com.apple.preference.security",
      ];
      for (const url of urls) {
        try {
          await shell.openExternal(url);
          return;
        } catch {
          // Try the generic Privacy & Security pane on older/newer macOS builds.
        }
      }
    },
  });
  // Window controls — used by the Linux custom title bar in TopBar (Linux windows have no system frame). Registered
  // before the history upgrade, which runs while the window is up and says the user can quit, and before any startup
  // failure, whose error screen must close as well.
  registerIpcRequests<WindowControlIpcRequests>({
    "window:minimize": (event) => {
      const win = BrowserWindow.fromWebContents(event.sender);
      if (win && !win.isDestroyed()) win.minimize();
    },
    "window:maximize": (event) => {
      const win = BrowserWindow.fromWebContents(event.sender);
      if (win && !win.isDestroyed()) {
        if (win.isMaximized()) win.unmaximize();
        else win.maximize();
      }
    },
    "window:close": (event) => {
      const win = BrowserWindow.fromWebContents(event.sender);
      if (win && !win.isDestroyed()) win.close();
    },
  });
  themeStore = new ThemeConfigStore();
  await themeStore.loadCustomThemes();
  const primaryWindow = createWindow();
  const cliIntegration = startPackagedCliIntegration(primaryWindow, () => {
    for (const { webContents } of BrowserWindow.getAllWindows()) {
      sendIpcEvent(webContents, "gyllSkill:commandChanged", undefined);
    }
  });

  const startRuntimeInitialization = () => {
    historyMigrationCoordinator.run(async () => {
      try {
        const historyMigration = new HistoryStorageMigration({
          baseDir: storeDir,
          onStateChange: (state) =>
            historyMigrationCoordinator.updateProgressState(state),
          // the upgrade of a large history takes tens of seconds: in a worker, the windows and the progress
          // overlay stay responsive meanwhile (the user can also quit; the next start resumes the upgrade)
          upgradeDatabase: createWorkerHistoryUpgradeRunner(
            createHistoryUpgradeWorker,
            runHistoryUpgradeInThisThread,
          ),
        });
        await historyMigration.run();
        const terminalStateStore = new TerminalStateStore(
          join(userDataDir, "terminal-tabs-state.json"),
        );
        const terminalPersistenceStore = openTerminalPersistenceStore(
          join(userDataDir, "terminal-persistence.sqlite"),
        );
        terminalService = new TerminalService({
          terminalStateStore,
          terminalPersistenceStore,
          terminalHistoryEnabled:
            uiSettingsStore.getSettings().terminal.saveHistory,
          sshKnownHostsPath: join(userDataDir, SSH_KNOWN_HOSTS_FILE_NAME),
        });
        const unsubscribeTerminalHistorySettings = uiSettingsStore.onChange(
          (settings) => {
            terminalService?.setTerminalHistoryEnabled(
              settings.terminal.saveHistory,
            );
          },
        );
        fileSystemService = new FileSystemService(terminalService);
        fileTransferService = new FileTransferService(
          fileSystemService,
          terminalService,
        );
        resourceMonitorService = new ResourceMonitorService(terminalService);
        commandPolicyService = new CommandPolicyService();
        mcpToolService = new McpToolService();
        // the database the upgrade above brought to the current schema
        historyStore = new HistorySqliteStore({
          filePath: resolveHistoryStoragePaths(storeDir).sqliteDbPath,
          createChatSearchWorker,
        });
        uiHistoryService = new UIHistoryService({ store: historyStore });
        imageAttachmentService = new ImageAttachmentService(userDataDir);
        versionService = new VersionService();
        gyllSkillService = new GyllSkillService(
          uiSettingsStore,
          app.getVersion(),
          skillFiles,
          cliIntegration,
        );
        accessTokenService = new AccessTokenService();
        terminalCommandDraftService = new TerminalCommandDraftService(
          terminalService,
          settingsService,
        );

        skillService = new SkillService(settingsService);
        memoryService = new MemoryService();
        void memoryService.ensureMemoryFile();
        agentSettingProfileService = new AgentSettingProfileService({
          settingsService,
          commandPolicyService,
          mcpToolService,
          skillService,
          memoryService,
          onSettingsChanged: (settings) =>
            agentService.updateSettings(settings),
          onActiveProfileSnapshotChanged: (settings) =>
            gatewayService.broadcastRaw("settings:updated", settings),
          onModelSettingsChanged: (settings) =>
            gatewayService.broadcastRaw("settings:updated", settings),
        });

        const chatHistoryService = new ChatHistoryService({
          store: historyStore,
        });
        agentService = new AgentService_v2(
          terminalService,
          commandPolicyService,
          mcpToolService,
          skillService,
          memoryService,
          uiHistoryService,
          chatHistoryService,
          imageAttachmentService,
          fileTransferService,
        );
        const gatewayService = new GatewayService(
          terminalService,
          agentService,
          uiHistoryService,
          commandPolicyService,
          settingsService,
          mcpToolService,
        );
        fileTransferService.setRawEventPublisher((channel, data) =>
          gatewayService.broadcastRaw(channel, data),
        );
        sleepBlockerService = new SleepBlockerService(powerSaveBlocker);
        const syncSleepBlockerSetting = (
          settings = uiSettingsStore.getSettings(),
        ) => {
          sleepBlockerService?.setEnabled(
            settings.runtime?.preventSleepWhileRunning !== false,
          );
        };
        syncSleepBlockerSetting();
        const unsubscribeSleepBlockerSettings = uiSettingsStore.onChange(
          syncSleepBlockerSetting,
        );
        const unsubscribeRunState = gatewayService.onRunStateChanged(
          (snapshot) => {
            sleepBlockerService?.setReasonActive(
              "agent-running",
              snapshot.activeCount > 0,
            );
          },
        );
        app.once("before-quit", () => {
          terminalService?.closePersistedState();
          unsubscribeRunState();
          unsubscribeSleepBlockerSettings();
          unsubscribeTerminalHistorySettings();
          sleepBlockerService?.dispose();
          sleepBlockerService = null;
        });
        const terminalRestoreResult =
          await terminalService.restorePersistedTerminals();
        if (
          terminalRestoreResult.restored.length > 0 ||
          terminalRestoreResult.failed.length > 0
        ) {
          console.log(
            `[Main] Terminal restore completed. restored=${terminalRestoreResult.restored.length} failed=${terminalRestoreResult.failed.length}`,
          );
          if (terminalRestoreResult.failed.length > 0) {
            terminalRestoreResult.failed.forEach((item) => {
              console.warn(
                `[Main] Terminal restore failed for ${item.id}: ${item.reason}`,
              );
            });
          }
        }
        gatewayService.registerTransport(new ElectronWindowTransport());
        const webSocketBridges = createWebSocketGatewayBridges({
          dataDir: storeDir,
          gatewayService,
          terminalService,
          terminalCommandDraftService,
          fileSystemService,
          fileTransferService,
          agentService,
          uiHistoryService,
          settingsService,
          agentSettingProfileService,
          commandPolicyService,
          mcpToolService,
          skillService,
          memoryService,
          imageAttachmentService,
        });
        webSocketGatewayControlService = new WebSocketGatewayControlService({
          createAdapter: (host, port, ipFilter) =>
            new WebSocketGatewayAdapter(gatewayService, {
              host,
              port,
              accessTokenAuth: {
                verifyToken: (token: string) =>
                  accessTokenService.verifyToken(token),
                allowLocalhostWithoutToken: true,
              },
              ipFilter,
              ...webSocketBridges,
            }),
        });
        // Initialize mobile web server
        // Packaged: bundled into app resources via electron-builder extraResources
        // Dev: point directly to the mobile-web build output (no copy needed)
        const mobileWebRuntimePath = app.isPackaged
          ? join(process.resourcesPath, "mobile-web")
          : join(projectRoot, "apps", "mobile-web", "dist");
        mobileWebServerService = new MobileWebServerService(
          mobileWebRuntimePath,
          () => {
            const gatewayState = webSocketGatewayControlService?.getState();
            if (!gatewayState?.running) {
              return null;
            }
            return {
              port: gatewayState.port,
            };
          },
        );

        const ipcAdapter = new ElectronGatewayIpcAdapter({
          gateway: gatewayService,
          terminalService,
          terminalCommandDraftService,
          agentService,
          uiHistoryService,
          commandPolicyService,
          imageAttachmentService,
          skillService,
          memoryService,
          settingsService,
          uiSettingsStore,
          mcpToolService,
          themeStore,
          versionService,
          gyllSkillService,
          wsGatewayControlService: webSocketGatewayControlService,
          agentSettingProfileService,
          accessTokenService,
          fileSystemService,
          fileTransferService,
          mobileWebServerService,
          rendererSessionRegistrationGate,
        });
        ipcAdapter.registerHandlers();

        // Resource monitor IPC handlers
        monitorWindowRegistry = new MonitorWindowRegistry(
          resourceMonitorService,
        );
        resourceMonitorService.setPublisher((channel, data) => {
          monitorWindowRegistry.publish(channel, data);
        });

        registerIpcRequests<MonitorIpcRequests>({
          "monitor:start": async (event, terminalId, intervalMs) => {
            monitorWindowRegistry.retain(event.sender, terminalId, intervalMs);
            return { ok: true };
          },
          "monitor:stop": async (event, terminalId) => {
            monitorWindowRegistry.release(event.sender, terminalId);
            return { ok: true };
          },
          "monitor:subscribe": async (event, terminalId) => {
            monitorWindowRegistry.subscribe(event.sender, terminalId);
            return { ok: true };
          },
          "monitor:unsubscribe": async (event, terminalId) => {
            monitorWindowRegistry.unsubscribe(event.sender, terminalId);
            return { ok: true };
          },
          "monitor:snapshot": async (_event, terminalId) => {
            return await resourceMonitorService.collectSnapshot(terminalId);
          },
          "monitor:isMonitoring": async (_event, terminalId) => {
            return {
              monitoring: resourceMonitorService.isMonitoring(terminalId),
            };
          },
        });

        registerIpcSyncRequests<WindowingIpcSyncRequests>({
          "windowing:leaveChatDraftsForClose": (event, parcels) => {
            const senderWindow = BrowserWindow.fromWebContents(event.sender);
            if (senderWindow) {
              chatDraftExchange.leaveForClose(senderWindow.id, parcels);
            }
          },
        });

        registerIpcRequests<WindowingIpcRequests>({
          "windowing:openDetached": async (
            event,
            detachedStateToken,
            sourceClientId,
            initialState,
            options,
          ) => {
            const token =
              typeof detachedStateToken === "string"
                ? readOpaqueNonBlankWellFormedString(
                    detachedStateToken.trim(),
                  )
                : undefined;
            if (!token) {
              throw new Error("Missing detached state token.");
            }
            const normalizedSourceClientId =
              typeof sourceClientId === "string"
                ? readOpaqueNonBlankWellFormedString(sourceClientId.trim())
                : undefined;
            if (!normalizedSourceClientId) {
              throw new Error("Missing detached source client id.");
            }
            const normalizedOptions = normalizeDetachedWindowOpenOptions(options);
            if (!normalizedOptions) {
              throw new Error("Invalid detached window options.");
            }
            const focusTarget = normalizedOptions.focusTarget;
            if (
              focusTarget &&
              !normalizedOptions.tabOwnership[focusTarget.kind].includes(
                focusTarget.tabId,
              )
            ) {
              throw new Error(
                "Detached focus target must be present in tab ownership.",
              );
            }
            const senderWindow = BrowserWindow.fromWebContents(event.sender);
            if (!senderWindow || senderWindow.isDestroyed()) {
              throw new Error("Failed to resolve source window.");
            }
            if (focusTarget) {
              const existingWindow =
                detachedWindowRegistry.raiseWindowHostingTab(
                  focusTarget,
                  senderWindow,
                );
              if (existingWindow) {
                if (!existingWindow.webContents.isDestroyed()) {
                  sendIpcEvent(
                    existingWindow.webContents,
                    "windowing:activateTab",
                    focusTarget,
                  );
                }
                return { ok: true, reused: true };
              }
            }
            if (quitting) {
              throw new Error("GyShell is quitting.");
            }
            // Only a new window boots from the state: a reused one keeps its own.
            const normalizedInitialState =
              normalizeDetachedWindowInitialState(initialState);
            if (!normalizedInitialState) {
              throw new Error("Invalid detached window state.");
            }
            const detachedWindow = createWindow({
              role: "detached",
              detachedStateToken: token,
              sourceClientId: normalizedSourceClientId,
              tabOwnership: normalizedOptions.tabOwnership,
              ...(focusTarget?.focus !== undefined
                ? { focus: focusTarget.focus }
                : {}),
            });
            // Same turn as the creation: the new renderer cannot ask for its
            // state before it is attached.
            if (
              !detachedWindowRegistry.attachInitialState(
                detachedWindow,
                token,
                normalizedInitialState,
              )
            ) {
              detachedWindow.destroy();
              throw new Error("Failed to hand off the detached window state.");
            }
            return { ok: true, reused: false };
          },
          "windowing:replaceStoredState": async (
            event,
            detachedStateToken,
            state,
          ) => {
            const senderWindow = BrowserWindow.fromWebContents(event.sender);
            if (!senderWindow || senderWindow.isDestroyed()) {
              return { ok: false };
            }
            return {
              ok: detachedWindowRegistry.replaceStoredState(
                senderWindow,
                typeof detachedStateToken === "string"
                  ? detachedStateToken.trim()
                  : "",
                state,
              ),
            };
          },
          "windowing:getInitialState": async (event, detachedStateToken) => {
            const senderWindow = BrowserWindow.fromWebContents(event.sender);
            if (!senderWindow || senderWindow.isDestroyed()) {
              return null;
            }
            return detachedWindowRegistry.getInitialState(
              senderWindow,
              typeof detachedStateToken === "string"
                ? detachedStateToken.trim()
                : "",
            );
          },
          "windowing:updateTabOwnership": async (event, ownership) => {
            const normalizedOwnership =
              normalizeDetachedWindowTabOwnership(ownership);
            if (!normalizedOwnership) {
              throw new Error("Invalid detached tab ownership.");
            }
            const senderWindow = BrowserWindow.fromWebContents(event.sender);
            if (!senderWindow || senderWindow.isDestroyed()) {
              throw new Error("Failed to resolve source window.");
            }
            return {
              ok: true,
              registered:
                senderWindow === mainWindow
                  ? detachedWindowRegistry.updateMainWindowTabs(
                      senderWindow,
                      normalizedOwnership,
                    )
                  : detachedWindowRegistry.updateOwnership(
                      senderWindow,
                      normalizedOwnership,
                    ),
            };
          },
          "windowing:showTab": async (event, target) => {
            const normalizedTarget = normalizeDetachedWindowTabTarget(target);
            if (!normalizedTarget) {
              throw new Error("Invalid tab target.");
            }
            const senderWindow = BrowserWindow.fromWebContents(event.sender);
            if (!senderWindow || senderWindow.isDestroyed()) {
              throw new Error("Failed to resolve source window.");
            }
            const hostWindow =
              detachedWindowRegistry.raiseOtherWindowHostingTab(
                normalizedTarget,
                senderWindow,
              );
            if (!hostWindow || hostWindow.webContents.isDestroyed()) {
              return { ok: false };
            }
            sendIpcEvent(
              hostWindow.webContents,
              "windowing:activateTab",
              normalizedTarget,
            );
            return { ok: true };
          },
          "windowing:leaveChatDrafts": async (event, parcels) => {
            const senderWindow = BrowserWindow.fromWebContents(event.sender);
            if (!senderWindow || senderWindow.isDestroyed()) {
              throw new Error("Failed to resolve source window.");
            }
            chatDraftExchange.leave(parcels);
            announceChatDrafts(
              parcels.map((parcel) => parcel.sessionId),
              senderWindow,
            );
          },
          "windowing:collectChatDrafts": async (event, sessionIds) => {
            const senderWindow = BrowserWindow.fromWebContents(event.sender);
            return senderWindow && !senderWindow.isDestroyed()
              ? chatDraftExchange.collect(senderWindow.id, sessionIds)
              : [];
          },
          "windowing:closeDetachedWindows": async (event) => {
            const senderWindow = BrowserWindow.fromWebContents(event.sender);
            if (
              !senderWindow ||
              senderWindow.isDestroyed() ||
              senderWindow !== mainWindow
            ) {
              throw new Error(
                "Only the main window can close detached workspaces.",
              );
            }

            const detachedWindows = detachedWindowRegistry.getWindows();
            const tabsByKind = detachedWindowRegistry.collectOwnership();
            detachedWindows.forEach((window) => {
              // reclaimed centrally: the caller adopts tabsByKind
              detachedWindowRegistry.markOwnershipReclaimed(window);
            });
            await Promise.all(
              detachedWindows.map(
                (window) =>
                  new Promise<void>((resolveClose) => {
                    if (window.isDestroyed()) {
                      resolveClose();
                      return;
                    }
                    let settled = false;
                    const finish = () => {
                      if (settled) return;
                      settled = true;
                      clearTimeout(timeout);
                      resolveClose();
                    };
                    const timeout = setTimeout(finish, 1500);
                    window.once("closed", finish);
                    setTimeout(() => {
                      if (!window.isDestroyed()) {
                        window.close();
                      }
                    }, 0);
                }),
              ),
            );
            const remainingDetachedWindows =
              detachedWindowRegistry.getWindows();
            return {
              ok: remainingDetachedWindows.length === 0,
              closed:
                detachedWindows.length - remainingDetachedWindows.length,
              tabsByKind,
            };
          },
        });

        const settingsSnapshot = settingsService.getSettings();
        const startupPolicy = resolveWsGatewayPolicyFromEnv({
          env: process.env,
          defaultPolicy: {
            access: settingsSnapshot.gateway.ws.access,
            port: settingsSnapshot.gateway.ws.port,
            allowedCidrs: settingsSnapshot.gateway.ws.allowedCidrs,
          },
          enableVarName: "GYSHELL_WS_ENABLE",
          hostVarName: "GYSHELL_WS_HOST",
          portVarName: "GYSHELL_WS_PORT",
        });
        try {
          await webSocketGatewayControlService.applyPolicy(startupPolicy);
        } catch (error) {
          console.error(
            "[Main] Failed to apply websocket gateway startup policy:",
            error,
          );
        }

        // Load skills and MCP tools (best-effort)
        void agentSettingProfileService.reloadSkills().catch((error) => {
          console.warn("[Main] Failed to reload skills:", error);
        });
        void agentSettingProfileService.reloadMcpTools().catch((error) => {
          console.warn("[Main] Failed to reload MCP tools:", error);
        });

        // Update agent with current settings
        const settings = settingsService.getSettings();
        agentService.updateSettings(settings);

        historyMigrationCoordinator.markReady();
      } catch (error) {
        rendererSessionRegistrationGate.fail(error);
        if (historyMigrationCoordinator.getState().status !== "error") {
          historyMigrationCoordinator.markError(error, {
            title: "Application startup failed",
            message: historyMigrationCoordinator.getState().detectedLegacy
              ? "Conversation history migration finished, but GyShell could not finish startup."
              : historyMigrationCoordinator.getState().upgrading
                ? "Conversation history upgrade finished, but GyShell could not finish startup."
                : "GyShell could not finish startup after preparing history storage.",
          });
        }
        console.error("[Main] Failed to finish Electron startup:", error);
      }
    });
  };

  if (primaryWindow.webContents.isLoadingMainFrame()) {
    primaryWindow.webContents.once("did-finish-load", () => {
      startRuntimeInitialization();
    });
    primaryWindow.webContents.once("did-fail-load", () => {
      startRuntimeInitialization();
    });
  } else {
    startRuntimeInitialization();
  }

  const broadcastRecoveryHint = (
    reason: "resume" | "unlock-screen" | "display-metrics-changed",
  ) => {
    broadcastTerminalRecoveryHint(BrowserWindow.getAllWindows(), reason);
  };

  powerMonitor.on("resume", () => {
    broadcastRecoveryHint("resume");
  });

  powerMonitor.on("unlock-screen", () => {
    broadcastRecoveryHint("unlock-screen");
  });

  screen.on("display-metrics-changed", (_event, _display, changedMetrics) => {
    if (!isDisplayMetricsRecoveryRelevant(changedMetrics)) {
      return;
    }
    broadcastRecoveryHint("display-metrics-changed");
  });

  app.on("activate", () => {
    if (quitting) {
      relaunchAfterQuit();
    } else if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
}

app.on("child-process-gone", (_event, details) => {
  if (!shouldRecoverWindowsForChildProcess(details)) return;
  console.error(
    `[RendererRecovery] GPU child process failure reason=${details.reason}`,
  );
  BrowserWindow.getAllWindows().forEach((windowInstance) => {
    rendererRecoveryRequestByWindow
      .get(windowInstance)?.("child-process-gone");
  });
});

app.on("before-quit", () => {
  quitting = true;
});

/**
 * Saves GyShell's state and closes its stores, SSH sessions and servers before it exits. Those last are waited on for
 * 3 s at most each; the first three steps are synchronous and run to their end.
 */
const quitShutdown = createQuitShutdown(
  () => [
    {
      name: "close terminal state",
      run: () => {
        if (terminalService) terminalService.closePersistedState();
      },
    },
    {
      name: "flush UI history state",
      run: () => {
        if (uiHistoryService) uiHistoryService.flush();
      },
    },
    {
      name: "close history store",
      run: () => {
        const store = historyStore;
        historyStore = null;
        store?.close();
      },
    },
    {
      name: "clean up on SSH hosts",
      run: async () => {
        if (terminalService) await terminalService.closeBackends();
      },
    },
    {
      name: "stop websocket gateway server",
      run: async () => {
        const service = webSocketGatewayControlService;
        webSocketGatewayControlService = null;
        await service?.stop();
      },
    },
    {
      name: "stop mobile web server",
      run: async () => {
        const service = mobileWebServerService;
        mobileWebServerService = null;
        await service?.stop();
      },
    },
  ],
  { limitMs: 3_000 },
);

app.on("window-all-closed", async () => {
  quitting = true;
  await quitShutdown.run();
  app.quit();
});

// A quit asked for while windows are open (Cmd+Q, the app menu, a macOS logout, SIGTERM, SIGINT or SIGHUP) closes
// them without "window-all-closed": GyShell does the same work here, then exits (app.quit() does nothing once this
// event was held). A Windows logout or shutdown ends GyShell without either event, so none of this runs there.
app.on("will-quit", (event) => {
  if (quitShutdown.finished) return;
  event.preventDefault();
  void quitShutdown.run().then(() => app.exit(0));
});
