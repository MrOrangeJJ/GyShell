import type { BackendSettings } from "../../types";
import {
  getEnabledBuiltInTools,
  isBuiltInToolEnabled,
} from "../AgentHelper/utils/model_config";

/**
 * The settings the agent works with, replaced whole by AgentService_v2.updateSettings. Readers ask at the time of use,
 * so a change applies to the next step of a run already going on.
 */
export class AgentSettingsState {
  /** null until the first updateSettings */
  current: BackendSettings | null = null;
  private builtInToolEnabled: Record<string, boolean> = {};

  update(settings: BackendSettings): void {
    this.current = settings;
    this.builtInToolEnabled = settings.tools?.builtIn ?? {};
  }

  isBuiltInToolEnabled(toolName: string): boolean {
    return isBuiltInToolEnabled(toolName, this.builtInToolEnabled);
  }

  /** The enabled ones of a model's built-in tools. */
  getEnabledBuiltInTools(allTools: any[]): any[] {
    return getEnabledBuiltInTools(allTools, this.builtInToolEnabled);
  }

  getActiveMemoryProfileId(): string | null {
    return this.current?.agentSettings?.activeProfileId || null;
  }

  /** Whether stored and outbound messages keep the raw provider response (debug mode). */
  shouldKeepDebugPayloadInPersistence(): boolean {
    return this.current?.debugMode === true;
  }
}
