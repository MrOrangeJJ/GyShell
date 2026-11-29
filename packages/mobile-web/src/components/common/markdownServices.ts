import React from "react";
import type { ChatFileTargetResolution } from "@gyshell/shared";

/** Gateway access the Markdown of agent replies needs for file links and images. */
export interface MobileMarkdownServices {
  resolveFileLink: (link: {
    terminalId?: string;
    path: string;
  }) => Promise<ChatFileTargetResolution>;
  readFileBase64: (
    terminalId: string,
    filePath: string,
    maxBytes: number,
  ) => Promise<{ contentBase64: string; mimeType: string; size: number }>;
  /** Shows a short message to the user; `error` when what they asked for did not happen. */
  notify: (message: string, tone?: "success" | "error") => void;
}

export const MobileMarkdownServicesContext =
  React.createContext<MobileMarkdownServices | null>(null);
