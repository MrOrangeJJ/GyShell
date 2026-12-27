import { v4 as uuidv4 } from "uuid";
import type {
  BackendSettings,
  SSHConnectionEntry,
  TerminalConfig,
  TerminalTab,
} from "../../types";
import type { TerminalService } from "../TerminalService";
import {
  buildSshConnectionConfig,
  getSavedSshConnectionDisplayName,
} from "../terminal/terminalConnectionSupport";
import { WebSocketRpcError } from "./webSocket/rpcErrors";

export interface OpenTerminalRequest {
  /** Id or name of a saved SSH connection; without one, a local tab. */
  connection?: string;
  title?: string;
  /** Only for a local tab. */
  cwd?: string;
  shell?: string;
}

const TAB_SIZE = { cols: 120, rows: 32 };

const findSavedConnection = (
  settings: BackendSettings,
  selector: string,
): SSHConnectionEntry => {
  const entries = settings.connections?.ssh ?? [];
  const matches = [
    (entry: SSHConnectionEntry) => entry.id === selector,
    (entry: SSHConnectionEntry) =>
      getSavedSshConnectionDisplayName(entry) === selector,
    (entry: SSHConnectionEntry) =>
      getSavedSshConnectionDisplayName(entry).toLowerCase() ===
      selector.toLowerCase(),
  ]
    .map((matcher) => entries.filter(matcher))
    .find((found) => found.length > 0);
  if (matches?.length === 1) return matches[0];
  throw new WebSocketRpcError(
    "NOT_FOUND",
    matches
      ? `${matches.length} saved connections are named ${selector}; use an id.`
      : `No saved connection is named ${selector}.`,
    {
      savedConnections: (matches ?? entries).map((entry) => ({
        id: entry.id,
        name: getSavedSshConnectionDisplayName(entry),
      })),
    },
  );
};

/**
 * Opens a tab for a client that names what it wants instead of sending a configuration, so that no credentials leave
 * the backend. The id is random: a client that still holds the id of a closed tab must not reach another one with it.
 */
export const openSavedTerminal = (
  terminalService: Pick<TerminalService, "createTerminal">,
  settings: BackendSettings,
  { connection, title, cwd, shell }: OpenTerminalRequest,
): Promise<TerminalTab> => {
  const suffix = uuidv4().slice(0, 8);
  if (connection !== undefined) {
    const entry = findSavedConnection(settings, connection);
    return terminalService.createTerminal({
      ...buildSshConnectionConfig(entry, settings),
      ...TAB_SIZE,
      id: `ssh-${suffix}`,
      savedConnectionId: entry.id,
      ...(title ? { title } : {}),
    } as TerminalConfig);
  }
  return terminalService.createTerminal({
    type: "local",
    ...TAB_SIZE,
    id: `local-${suffix}`,
    title: title || "Local",
    ...(cwd ? { cwd } : {}),
    ...(shell ? { shell } : {}),
  });
};
