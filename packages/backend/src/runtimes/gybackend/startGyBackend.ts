import path from "node:path";
import { Worker } from "node:worker_threads";
import process from "node:process";
import { SSH_KNOWN_HOSTS_FILE_NAME } from "../../services/ssh/SshHostKeys";
import { TerminalService } from "../../services/TerminalService";
import { FileSystemService } from "../../services/FileSystemService";
import { FileTransferService } from "../../services/FileTransferService";
import { AgentService_v2 } from "../../services/AgentService_v2";
import { UIHistoryService } from "../../services/UIHistoryService";
import { ChatHistoryService } from "../../services/ChatHistoryService";
import { GatewayService } from "../../services/Gateway/GatewayService";
import { WebSocketGatewayAdapter } from "../../services/Gateway/WebSocketGatewayAdapter";
import { createWebSocketGatewayBridges } from "../../services/Gateway/webSocketBridges";
import {
  WebSocketGatewayControlService,
  resolveWsGatewayAccessFromHost,
  resolveWsGatewayPolicyFromEnv,
} from "../../services/Gateway/WebSocketGatewayControlService";
import { NodeSettingsService } from "../../adapters/node/NodeSettingsService";
import { NodeCommandPolicyService } from "../../adapters/node/NodeCommandPolicyService";
import { NodeMcpToolService } from "../../adapters/node/NodeMcpToolService";
import { NodeSkillService } from "../../adapters/node/NodeSkillService";
import { NodeMemoryService } from "../../adapters/node/NodeMemoryService";
import { NodeAccessTokenService } from "../../adapters/node/NodeAccessTokenService";
import { ImageAttachmentService } from "../../services/ImageAttachmentService";
import { TerminalStateStore } from "../../services/terminal/TerminalStateStore";
import {
  openTerminalPersistenceStore,
} from "../../services/terminal/TerminalPersistenceStore";
import { TerminalCommandDraftService } from "../../services/TerminalCommandDraftService";
import { HistoryStorageMigration } from "../../services/history/HistoryStorageMigration";
import { HistorySqliteStore } from "../../services/history/HistorySqliteStore";
import { acquireDataFolderLock } from "../../services/dataFolderLock";
import { AgentSettingProfileService } from "../../services/AgentSettingProfileService";

function boolFromEnv(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (!raw) return fallback;
  return /^(1|true|yes|on)$/i.test(raw);
}

function numberFromEnv(name: string, fallback: number): number {
  const raw = Number(process.env[name] || "");
  if (!Number.isInteger(raw) || raw <= 0 || raw >= 65536) {
    return fallback;
  }
  return raw;
}

function resolveDataDir(): string {
  const custom = (process.env.GYBACKEND_DATA_DIR || "").trim();
  if (custom) {
    return path.resolve(custom);
  }
  return path.join(process.cwd(), ".gybackend-data");
}

export async function startGyBackend(): Promise<void> {
  const dataDir = resolveDataDir();
  // one GyShell process per data folder, taken before anything in it is read or written; held until exit
  acquireDataFolderLock(dataDir);
  process.env.GYSHELL_STORE_DIR = dataDir;
  const historyMigration = new HistoryStorageMigration({ baseDir: dataDir });
  await historyMigration.run();
  const defaultHost =
    (process.env.GYBACKEND_WS_HOST || "0.0.0.0").trim() || "0.0.0.0";
  const defaultPort = numberFromEnv("GYBACKEND_WS_PORT", 17888);
  const startupPolicy = resolveWsGatewayPolicyFromEnv({
    env: process.env,
    defaultPolicy: {
      access: resolveWsGatewayAccessFromHost(defaultHost),
      port: defaultPort,
      hostOverride: defaultHost,
    },
    enableVarName: "GYBACKEND_WS_ENABLE",
    hostVarName: "GYBACKEND_WS_HOST",
    portVarName: "GYBACKEND_WS_PORT",
  });
  const bootstrapLocalTerminal = boolFromEnv(
    "GYBACKEND_BOOTSTRAP_LOCAL_TERMINAL",
    true,
  );

  const settingsService = new NodeSettingsService(dataDir);
  const commandPolicyService = new NodeCommandPolicyService(dataDir);
  const mcpToolService = new NodeMcpToolService(dataDir);
  const skillService = new NodeSkillService(dataDir, settingsService);
  const memoryService = new NodeMemoryService(dataDir);
  const accessTokenService = new NodeAccessTokenService(dataDir);
  const imageAttachmentService = new ImageAttachmentService(dataDir);

  const terminalStateStore = new TerminalStateStore(
    path.join(dataDir, "terminal-tabs-state.json"),
  );
  const terminalPersistenceStore = openTerminalPersistenceStore(
    path.join(dataDir, "terminal-persistence.sqlite"),
  );
  const terminalService = new TerminalService({
    terminalStateStore,
    terminalPersistenceStore,
    sshKnownHostsPath: path.join(dataDir, SSH_KNOWN_HOSTS_FILE_NAME),
  });
  const fileSystemService = new FileSystemService(terminalService);
  const fileTransferService = new FileTransferService(
    fileSystemService,
    terminalService,
  );
  // The standalone ESM build emits the search worker alongside its main entry.
  const historyStore = new HistorySqliteStore({
    createChatSearchWorker: (options) => new Worker(new URL('./chatSearchWorker.js', import.meta.url), options),
  });
  process.once("exit", () => {
    terminalService.closePersistedState();
    historyStore.close();
  });
  const uiHistoryService = new UIHistoryService({ store: historyStore });
  const chatHistoryService = new ChatHistoryService({ store: historyStore });
  const agentService = new AgentService_v2(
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
  const agentSettingProfileService = new AgentSettingProfileService({
    settingsService,
    commandPolicyService,
    mcpToolService,
    skillService,
    memoryService,
    onSettingsChanged: (settings) => agentService.updateSettings(settings),
    onActiveProfileSnapshotChanged: (settings) =>
      gatewayService.broadcastRaw("settings:updated", settings),
    onModelSettingsChanged: (settings) =>
      gatewayService.broadcastRaw("settings:updated", settings),
  });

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
  const terminalCommandDraftService = new TerminalCommandDraftService(
    terminalService,
    settingsService,
  );

  const terminalRestoreResult =
    await terminalService.restorePersistedTerminals();
  if (
    terminalRestoreResult.restored.length > 0 ||
    terminalRestoreResult.failed.length > 0
  ) {
    console.log(
      `[gybackend] Terminal restore completed. restored=${terminalRestoreResult.restored.length} failed=${terminalRestoreResult.failed.length}`,
    );
    if (terminalRestoreResult.failed.length > 0) {
      terminalRestoreResult.failed.forEach((item) => {
        console.warn(
          `[gybackend] Terminal restore failed for ${item.id}: ${item.reason}`,
        );
      });
    }
  }

  agentService.updateSettings(settingsService.getSettings());
  await agentSettingProfileService.reloadSkills();
  await agentSettingProfileService.reloadMcpTools();

  if (
    bootstrapLocalTerminal &&
    terminalService.getDisplayTerminals().length === 0
  ) {
    const terminalId = process.env.GYBACKEND_TERMINAL_ID || "local-main";
    const terminalTitle = process.env.GYBACKEND_TERMINAL_TITLE || "Local";
    const terminalCwd = process.env.GYBACKEND_TERMINAL_CWD;
    const terminalShell = process.env.GYBACKEND_TERMINAL_SHELL;

    try {
      await terminalService.createTerminal({
        type: "local",
        id: terminalId,
        title: terminalTitle,
        cols: 120,
        rows: 32,
        cwd: terminalCwd,
        shell: terminalShell,
      });
      console.log(`[gybackend] Bootstrapped terminal: ${terminalId}`);
    } catch (error) {
      console.warn("[gybackend] Failed to bootstrap default terminal:", error);
    }
  }

  const wsBridges = createWebSocketGatewayBridges({
    dataDir,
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
  const wsGatewayControlService = new WebSocketGatewayControlService({
    createAdapter: (host, port, ipFilter) =>
      new WebSocketGatewayAdapter(gatewayService, {
        host,
        port,
        accessTokenAuth: {
          verifyToken: (token: string) => accessTokenService.verifyToken(token),
          allowLocalhostWithoutToken: true,
        },
        ipFilter,
        ...wsBridges,
      }),
  });
  await wsGatewayControlService.applyPolicy(startupPolicy);

  const shutdown = async (signal: string): Promise<void> => {
    console.log(`[gybackend] Received ${signal}, shutting down...`);
    try {
      await wsGatewayControlService.stop();
    } catch (error) {
      console.warn(
        "[gybackend] Failed to stop websocket adapter cleanly:",
        error,
      );
    }

    for (const terminal of terminalService.getDisplayTerminals()) {
      terminalService.kill(terminal.id);
    }
    await terminalService.closeBackends();

    process.exit(0);
  };

  process.on("SIGINT", () => {
    void shutdown("SIGINT");
  });
  process.on("SIGTERM", () => {
    void shutdown("SIGTERM");
  });

  console.log("[gybackend] Started.");
  const wsState = wsGatewayControlService.getState();
  if (wsState.running && wsState.host) {
    console.log(
      `[gybackend] WebSocket RPC endpoint: ws://${wsState.host}:${wsState.port}`,
    );
  } else {
    console.log("[gybackend] WebSocket RPC endpoint: disabled");
  }
  console.log(`[gybackend] Data directory: ${dataDir}`);
  console.log(
    `[gybackend] Settings file: ${settingsService.getSettingsPath()}`,
  );
  console.log(
    `[gybackend] Memory file: ${await memoryService.getMemoryFilePath()}`,
  );
  console.log(
    `[gybackend] Access token file: ${accessTokenService.getStorageFilePath()}`,
  );
}
