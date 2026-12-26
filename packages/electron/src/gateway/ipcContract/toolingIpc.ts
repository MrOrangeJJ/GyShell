export interface McpToolSummary {
  name: string;
  enabled: boolean;
  status: "disabled" | "connecting" | "connected" | "error";
  error?: string;
  toolCount?: number;
}

export interface BuiltInToolSummary {
  name: string;
  description: string;
  enabled: boolean;
  experimental?: boolean;
}

export interface SkillSummary {
  name: string;
  description: string;
  fileName: string;
  filePath: string;
  baseDir: string;
  scanRoot: string;
  isNested: boolean;
}

export interface SkillStatusSummary {
  name: string;
  description?: string;
  enabled: boolean;
}

export interface MemorySnapshot {
  filePath: string;
  content: string;
}

export interface ExperimentalToolConfirmationRequired {
  kind: "experimental_tool_confirmation_required";
  experimentalToolNames: string[];
}

export interface ToolIpcRequests {
  "tools:openMcpConfig": () => void;
  "tools:reloadMcp": () => McpToolSummary[];
  "tools:getMcp": () => McpToolSummary[];
  "tools:setMcpEnabled": (name: string, enabled: boolean) => McpToolSummary[];
  "tools:getBuiltIn": () => BuiltInToolSummary[];
  "tools:setBuiltInEnabled": (
    name: string,
    enabled: boolean,
    acknowledgedExperimentalToolNames?: string[],
  ) => BuiltInToolSummary[] | ExperimentalToolConfirmationRequired;
}

export interface ToolIpcEvents {
  "tools:mcpUpdated": McpToolSummary[];
  "tools:builtInUpdated": BuiltInToolSummary[];
}

export interface SkillIpcRequests {
  "skills:openFolder": () => void;
  "skills:reload": () => SkillSummary[];
  "skills:getAll": () => SkillSummary[];
  "skills:getEnabled": () => SkillSummary[];
  "skills:create": () => SkillSummary;
  "skills:openFile": (fileName: string) => void;
  "skills:delete": (fileName: string) => SkillSummary[];
  "skills:setEnabled": (name: string, enabled: boolean) => SkillStatusSummary[];
}

export interface SkillIpcEvents {
  "skills:updated": SkillStatusSummary[];
}

export interface MemoryIpcRequests {
  "memory:get": () => MemorySnapshot;
  "memory:setContent": (content: string) => MemorySnapshot;
  "memory:openFile": () => void;
  /** From before the memory was one file per Agent Setting profile; no window.gyshell method calls these two. */
  "memory:list": () => MemorySnapshot[];
  "memory:setRule": (content: string) => string;
}

export interface MemoryIpcEvents {
  "memory:updated": MemorySnapshot;
}
