import React from "react";
import type { ChatCite } from "@gyshell/shared";

/** What a chat panel offers its transcript for citing selected text. */
export interface ChatCiteActions {
  /** Puts the cite into the panel's composer, where its caret last was. */
  cite: (cite: ChatCite) => void;
}

/** Provided by a chat panel around its transcript; null where nothing can be cited (no composer). */
export const ChatCiteContext = React.createContext<ChatCiteActions | null>(
  null,
);
