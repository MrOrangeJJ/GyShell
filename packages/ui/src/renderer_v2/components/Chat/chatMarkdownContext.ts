import React from "react";
import type { ChatFileTargetResolution, ChatLinkTarget } from "@gyshell/shared";
import type { AppStore } from "../../stores/AppStore";
import type { FileOpenMode } from "../../lib/fileOpenAction";

export type ChatFileLinkTarget = Extract<ChatLinkTarget, { kind: "file" }>;

/** What the Markdown components of one assistant reply share. */
export interface ChatMarkdownActions {
  store: AppStore;
  /** The reply is still being written: file links and images wait for the full text. */
  streaming: boolean;
  copyCodeLabel: string;
  /** Resolves a file link to a terminal tab and absolute path, at the moment it is used. */
  resolveFileLink: (link: ChatFileLinkTarget) => Promise<ChatFileTargetResolution>;
  /** Text for a resolution that found no terminal tab. */
  describeResolutionFailure: (
    resolution: Extract<ChatFileTargetResolution, { ok: false }>,
    link: ChatFileLinkTarget,
  ) => string;
  openFileLink: (
    link: ChatFileLinkTarget,
    options?: { invert?: boolean; mode?: FileOpenMode },
  ) => Promise<void>;
  showLinkMenu: (event: React.MouseEvent, target: ChatLinkTarget) => void;
}

export const ChatMarkdownContext =
  React.createContext<ChatMarkdownActions | null>(null);

/** True inside a reply link: its images are the link's content and do not open a lightbox. */
export const ChatLinkNestingContext = React.createContext(false);

export const useChatMarkdownActions = (): ChatMarkdownActions => {
  const actions = React.useContext(ChatMarkdownContext);
  if (!actions) {
    throw new Error("Chat Markdown components must render inside ChatMarkdown.");
  }
  return actions;
};
