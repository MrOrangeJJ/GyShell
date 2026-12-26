import {
  readTerminalBufferDelta,
  summarizeTerminal,
} from "../../../../backend/src/services/Gateway/sharedOperations";
import type { TerminalConfig } from "../../../../backend/src/types";
import type {
  TerminalIpcMessages,
  TerminalIpcRequests,
} from "../ipcContract/terminalIpc";
import type {
  IpcMessageHandlers,
  IpcRequestHandlers,
} from "../ipcRegistration";
import type { ElectronGatewayIpcServices } from "./services";
import { TerminalOutputConsumers } from "./terminalOutputConsumers";

export function createTerminalIpcHandlers({
  terminalService,
  terminalCommandDraftService,
}: Pick<
  ElectronGatewayIpcServices,
  "terminalService" | "terminalCommandDraftService"
>): {
  requests: IpcRequestHandlers<TerminalIpcRequests>;
  messages: IpcMessageHandlers<TerminalIpcMessages>;
} {
  const outputConsumers = new TerminalOutputConsumers(terminalService);
  return {
    requests: {
      "terminal:list": async () => {
        return {
          terminals: terminalService.getDisplayTerminals().map((terminal) => ({
            ...summarizeTerminal(terminalService, terminal),
            remoteOs: terminal.remoteOs,
            systemInfo: terminal.systemInfo,
          })),
        };
      },
      "terminal:createTab": async (_event, config) => {
        const tab = await terminalService.createTerminal(
          // the contract's copy names the tunnel types by their values, the backend's by its enum
          config as TerminalConfig,
        );
        return { id: tab.id };
      },
      "terminal:reconnect": async (_event, terminalId) => {
        const tab = await terminalService.reconnectTerminal(terminalId);
        return { id: tab.id };
      },
      "terminal:write": async (_event, terminalId, data) => {
        terminalService.write(terminalId, data);
      },
      "terminal:writePaths": async (_event, terminalId, paths) => {
        terminalService.writePaths(terminalId, paths);
      },
      "terminal:resize": async (_event, terminalId, cols, rows) => {
        terminalService.resize(terminalId, cols, rows);
      },
      "terminal:kill": async (_event, terminalId) => {
        terminalService.kill(terminalId);
      },
      "terminal:setSelection": async (_event, terminalId, selectionText) => {
        terminalService.setSelection(terminalId, selectionText);
      },
      "terminal:getBufferDelta": async (_event, terminalId, fromOffset) =>
        readTerminalBufferDelta(terminalService, terminalId, fromOffset),
      "terminal:getActivities": async (_event, terminalId) => ({
        activities: terminalService.getTerminalActivities(terminalId),
      }),
      "terminal:getSessionBoundaries": async (_event, terminalId) => ({
        boundaries: terminalService.getTerminalSessionBoundaries(terminalId),
      }),
      "terminal:attachOutputConsumer": async (
        event,
        terminalId,
        consumerId,
      ) => {
        const qualifiedConsumerId = outputConsumers.track(
          event,
          terminalId,
          consumerId,
        );
        return terminalService.attachOutputConsumer(
          terminalId,
          qualifiedConsumerId,
        );
      },
      "terminal:generateCommandDraft": async (
        _event,
        terminalId,
        prompt,
        profileId,
      ) => {
        return await terminalCommandDraftService.generateCommandDraft({
          terminalId,
          prompt,
          profileId,
        });
      },
    },
    messages: {
      "terminal:detachOutputConsumer": (event, _terminalId, consumerId) => {
        const tracked = outputConsumers.untrack(event.sender.id, consumerId);
        if (!tracked) return;
        terminalService.detachOutputConsumer(
          tracked.terminalId,
          tracked.qualifiedConsumerId,
        );
      },
      "terminal:acknowledgeOutput": (
        event,
        terminalId,
        consumerId,
        runtimeGeneration,
        outputSequence,
      ) => {
        const qualifiedConsumerId = outputConsumers.find(
          event.sender.id,
          terminalId,
          consumerId,
        );
        if (!qualifiedConsumerId) return;
        terminalService.acknowledgeOutput(
          terminalId,
          qualifiedConsumerId,
          runtimeGeneration,
          outputSequence,
        );
      },
      "terminal:reportOutputFailure": (
        event,
        terminalId,
        consumerId,
        runtimeGeneration,
        errorMessage,
      ) => {
        const qualifiedConsumerId = outputConsumers.find(
          event.sender.id,
          terminalId,
          consumerId,
        );
        if (!qualifiedConsumerId) return;
        terminalService.reportOutputConsumerFailure(
          terminalId,
          qualifiedConsumerId,
          runtimeGeneration,
          errorMessage,
        );
      },
    },
  };
}
