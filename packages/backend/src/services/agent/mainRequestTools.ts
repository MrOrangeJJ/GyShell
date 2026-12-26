import {
  buildCreateTerminalTabDescription,
  buildSkillToolDescription,
} from "../AgentHelper/tools";
import type { IMcpRuntime, ISkillRuntime } from "../runtimeContracts";
import type { AgentSettingsState } from "./agentSettingsState";
import type { SessionModelBinding } from "./modelBindings";

export interface MainRequestToolsPorts {
  settings: Pick<AgentSettingsState, "current" | "getEnabledBuiltInTools">;
  skillService: Pick<ISkillRuntime, "reload" | "getEnabledSkills">;
  mcpToolService: Pick<IMcpRuntime, "getActiveTools">;
}

/** The tools a main request offers the model. */
export class MainRequestTools {
  constructor(private readonly ports: MainRequestToolsPorts) {}

  /**
   * Tools of a main request: the built-in tools enabled now (with the current skill and terminal descriptions) and
   * the active MCP tools. `reloadSkills` re-reads the skills from disk first (the request does; an estimate uses
   * the list that request read).
   */
  async buildMainRequestTools(
    binding: SessionModelBinding,
    reloadSkills: boolean,
  ): Promise<any[]> {
    if (reloadSkills) await this.ports.skillService.reload();
    const skills = await this.ports.skillService.getEnabledSkills();

    // Filter built-in tools based on the latest enabled status
    const builtInTools = this.ports.settings.getEnabledBuiltInTools(
      binding.toolsForModel,
    );

    // Update skill tool description with latest skills
    const skillToolIndex = builtInTools.findIndex(
      (t) => t.function.name === "skill",
    );
    if (skillToolIndex !== -1) {
      builtInTools[skillToolIndex].function.description =
        buildSkillToolDescription(skills);
    }

    const createTerminalToolIndex = builtInTools.findIndex(
      (tool) => tool.function.name === "create_terminal_tab",
    );
    if (createTerminalToolIndex !== -1) {
      builtInTools[createTerminalToolIndex].function.description =
        buildCreateTerminalTabDescription(this.ports.settings.current);
    }

    return [...builtInTools, ...this.ports.mcpToolService.getActiveTools()];
  }
}
