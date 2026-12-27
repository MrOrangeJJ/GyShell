import os from "node:os";
import type {
  GatewayInstanceDescription,
  TerminalTabDescription,
} from "@gyshell/shared";
import { version } from "../../../../../package.json";
import { editTextFileExactly } from "./exactTextEdit";
import { openSavedTerminal } from "./openSavedTerminal";
import type { WebSocketGatewayBridgeServices } from "./webSocketBridges";
import type { CompleteWebSocketGatewayBridges } from "./webSocket/bridges";
import {
  answerApproval,
  runAgentTask,
  waitForAgentRun,
} from "./remoteAgentRuns";
import {
  describeTab,
  describeTabs,
  interruptCommand,
  listCommands,
  readScreen,
  reportCommand,
  runCommand,
  sendInput,
  waitForCommand,
  waitForTabReady,
} from "./remoteTerminals";

/** The operations for clients that act on their own, bound to the services of this runtime. */
export function createRemoteControlBridge({
  dataDir,
  gatewayService,
  terminalService,
  fileSystemService,
  settingsService,
  uiHistoryService,
}: WebSocketGatewayBridgeServices): CompleteWebSocketGatewayBridges["remoteControlBridge"] {
  const withConnection = (
    tab: TerminalTabDescription,
  ): TerminalTabDescription => {
    const connection = terminalService.findSavedConnection(
      tab.id,
      settingsService.getSettings(),
    );
    return connection ? { ...tab, connection } : tab;
  };
  return {
    describeInstance: (): GatewayInstanceDescription => ({
      version,
      hostname: os.hostname(),
      platform: process.platform,
      dataDir,
    }),

    describeTabs: () => ({
      tabs: describeTabs(terminalService).map(withConnection),
      savedConnections: (
        settingsService.getSettings().connections?.ssh ?? []
      ).map(({ id, name, username, host, port }) => ({
        id,
        name: name || host,
        host: `${username}@${host}:${port}`,
      })),
    }),
    openTab: async (request) => {
      const tab = await openSavedTerminal(
        terminalService,
        settingsService.getSettings(),
        request,
      );
      return withConnection(describeTab(terminalService, tab.id));
    },
    waitForTabReady: async (terminalId, waitMs, signal) =>
      withConnection(
        await waitForTabReady(terminalService, terminalId, waitMs, signal),
      ),
    runCommand: (terminalId, text, wait, signal) =>
      runCommand(terminalService, terminalId, text, wait, signal),
    waitForCommand: (commandId, wait, signal) =>
      waitForCommand(terminalService, commandId, wait, signal),
    readCommandOutput: (commandId, request) =>
      reportCommand(terminalService, commandId, request),
    interruptCommand: (terminalId, commandId, maxBytes, signal) =>
      interruptCommand(
        terminalService,
        terminalId,
        commandId,
        maxBytes,
        signal,
      ),
    listCommands: (terminalId, limit) => ({
      commands: listCommands(terminalService, terminalId, limit),
    }),
    sendInput: (terminalId, input, follow, signal) =>
      sendInput(terminalService, terminalId, input, follow, signal),
    readScreen: (terminalId, request, signal) =>
      readScreen(terminalService, terminalId, request, signal),

    editTextFile: (terminalId, filePath, edits, signal) =>
      editTextFileExactly(terminalService, terminalId, filePath, edits, signal),
    readFileChunk: (terminalId, filePath, offset, length) =>
      fileSystemService.readFileChunk(terminalId, filePath, offset, length),
    writeFileChunk: (terminalId, filePath, offset, content, last, sourceMode) =>
      fileSystemService.writeFileChunk(
        terminalId,
        filePath,
        offset,
        content,
        last,
        sourceMode,
      ),

    runAgentTask: (request, signal) =>
      runAgentTask(
        gatewayService,
        uiHistoryService,
        request,
        signal,
        (sessionId, error) =>
          console.error(
            `[RemoteControlBridge] Agent task failed (session=${sessionId}).`,
            error,
          ),
      ),
    waitForAgentRun: (sessionId, waitMs, signal) =>
      waitForAgentRun(
        gatewayService,
        uiHistoryService,
        sessionId,
        waitMs,
        signal,
      ),
    listApprovals: () => ({ approvals: gatewayService.listPendingApprovals() }),
    answerApproval: (approvalId, decision) =>
      answerApproval(gatewayService, approvalId, decision),
  };
}
