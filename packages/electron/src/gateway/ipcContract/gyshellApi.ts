import type { ChatDraftParcel } from "./desktopIpc";
import type { IpcEvents, IpcMessages, IpcRequests } from "./index";
import type { AgentEvent, SessionMetadata, SessionSnapshot } from "./agentIpc";
import type { Acknowledgement, AssertNone } from "./ipcShape";
import type { SyncSettingsPatch } from "./settingsIpc";

/**
 * window.gyshell, derived from the IPC contract: a channel `terminal:kill` is the method `terminal.kill`, and an event
 * `terminal:exit` is subscribed to with `terminal.onExit`. Whatever does not follow that rule is named here.
 */

/** The channels without a method of their own name: what the window has instead is in GyShellAPI, below. */
type IrregularChannel =
  // answered in an envelope that window.gyshell.agent opens
  | "session:list"
  | "session:metadata"
  | "session:get"
  // nothing calls them
  | "memory:list"
  | "memory:setRule"
  // events subscribed to under another name
  | "agent:ui-update"
  | "terminal:tabs"
  | "historyMigration:state";

/** The sections of window.gyshell, each with the prefix of its channels. */
interface SectionPrefixes {
  system: "system";
  gateway: "gateway";
  historyMigration: "historyMigration";
  windowing: "windowing";
  settings: "settings";
  accessTokens: "access-tokens";
  uiSettings: "ui-settings";
  terminal: "terminal";
  filesystem: "filesystem";
  agent: "agent";
  tools: "tools";
  themes: "themes";
  skills: "skills";
  memory: "memory";
  agentSettings: "agentSettings";
  version: "version";
  gyllSkill: "gyllSkill";
  mobileWeb: "mobileWeb";
  monitor: "monitor";
  windowControls: "window";
}

type IsAny<T> = 0 extends 1 & T ? true : false;

/** What the window's method for a request resolves to: the answer, or nothing for an acknowledgement. */
export type RendererAnswer<Channel extends keyof IpcRequests> =
  IsAny<ReturnType<IpcRequests[Channel]>> extends true
    ? any
    : [ReturnType<IpcRequests[Channel]>] extends [Acknowledgement]
      ? void
      : ReturnType<IpcRequests[Channel]>;

/** Returns the function that ends the subscription. */
type Subscribe<Channel extends keyof IpcEvents> = (
  callback: (payload: IpcEvents[Channel]) => void,
) => () => void;

type MethodName<
  Channel,
  Prefix extends string,
> = Channel extends IrregularChannel
  ? never
  : Channel extends `${Prefix}:${infer Name}`
    ? Name
    : never;

type RequestMethods<Prefix extends string> = {
  [Channel in keyof IpcRequests as MethodName<Channel, Prefix>]: (
    ...args: Parameters<IpcRequests[Channel]>
  ) => Promise<RendererAnswer<Channel>>;
};
type MessageMethods<Prefix extends string> = {
  [Channel in keyof IpcMessages as MethodName<Channel, Prefix>]: (
    ...args: Parameters<IpcMessages[Channel]>
  ) => void;
};
type EventMethods<Prefix extends string> = {
  [Channel in keyof IpcEvents as `on${Capitalize<
    MethodName<Channel, Prefix>
  >}`]: Subscribe<Channel>;
};

type ChannelSections = {
  [Section in keyof SectionPrefixes]: RequestMethods<SectionPrefixes[Section]> &
    MessageMethods<SectionPrefixes[Section]> &
    EventMethods<SectionPrefixes[Section]>;
};

type PrefixOf<Channel> = Channel extends `${infer Prefix}:${string}`
  ? Prefix
  : never;

/** A channel whose prefix has no section would have no method without anyone noticing. */
export type EveryChannelHasASection = AssertNone<
  Exclude<
    PrefixOf<
      Exclude<
        keyof IpcRequests | keyof IpcMessages | keyof IpcEvents,
        IrregularChannel
      >
    >,
    SectionPrefixes[keyof SectionPrefixes]
  >
>;

export interface GyShellAPI extends ChannelSections {
  system: ChannelSections["system"] & {
    platform: NodeJS.Platform;
    getPathForFile: (file: File) => string;
  };
  settings: ChannelSections["settings"] & {
    /** Waits for the stored layout (settings:setSync) and throws when it could not be stored. */
    setSync: (settings: SyncSettingsPatch) => void;
  };
  windowing: ChannelSections["windowing"] & {
    /** Waits until the main process has them (windowing:leaveChatDraftsForClose). */
    leaveChatDraftsForClose: (parcels: ChatDraftParcel[]) => void;
  };
  historyMigration: ChannelSections["historyMigration"] & {
    onStateChanged: Subscribe<"historyMigration:state">;
  };
  terminal: ChannelSections["terminal"] & {
    onTabsUpdated: Subscribe<"terminal:tabs">;
  };
  agent: ChannelSections["agent"] & {
    listSessionSummaries: () => Promise<any[]>;
    getSessionMetadata: (sessionId: string) => Promise<SessionMetadata | null>;
    getSessionSnapshot: (sessionId: string) => Promise<SessionSnapshot | null>;
    /** The agent events of the gateway's event stream (electronGatewayEventAdmission.ts). */
    onEvent: (
      callback: (data: { sessionId: string; event: AgentEvent }) => void,
    ) => () => void;
    onUiUpdate: Subscribe<"agent:ui-update">;
  };
}
