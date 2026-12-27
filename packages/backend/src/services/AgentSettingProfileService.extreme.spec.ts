import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve as resolvePath } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ModelSettingsChangeRefusedError } from '@gyshell/shared'
import type { BackendSettings } from '../types'
import { NodeSettingsService } from '../adapters/node/NodeSettingsService'
import {
  AgentSettingProfileService,
  SETTINGS_PATCH_MODELS_REFUSED,
} from './AgentSettingProfileService'
import { migrateBackendSettings } from './settings/migrations'
import { createModelProfileBridge } from './settings/modelProfileBridge'
import { deepMerge } from './settings/objectMerge'
import {
  AGENT_RECURSION_LIMIT,
  getAgentSettingProfileId,
} from './settings/agentSettings'
import {
  assertSettingsPatchDoesNotEnableExperimentalTools,
  isExperimentalToolConfirmationRequired,
} from './settings/experimentalToolConsent'

const assertEqual = <T>(actual: T, expected: T, message: string): void => {
  if (actual !== expected) {
    throw new Error(
      `${message}. expected=${String(expected)} actual=${String(actual)}`,
    )
  }
}

const assertCondition = (condition: unknown, message: string): void => {
  if (!condition) {
    throw new Error(message)
  }
}

const assertDeepEqual = (
  actual: unknown,
  expected: unknown,
  message: string,
): void => {
  const actualJson = JSON.stringify(actual)
  const expectedJson = JSON.stringify(expected)
  if (actualJson !== expectedJson) {
    throw new Error(`${message}. expected=${expectedJson} actual=${actualJson}`)
  }
}

const assertRejects = async (
  fn: () => Promise<unknown>,
  pattern: RegExp,
  message: string,
): Promise<void> => {
  let rejection: { error: unknown } | undefined
  try {
    await fn()
  } catch (error) {
    rejection = { error }
  }
  if (!rejection) {
    throw new Error(`${message}. expected=rejection actual=resolved`)
  }
  const actualMessage =
    rejection.error instanceof Error ? rejection.error.message : String(rejection.error)
  if (!pattern.test(actualMessage)) {
    throw new Error(`${message}. expected=${String(pattern)} actual=${JSON.stringify(actualMessage)}`)
  }
}

const runCase = async (
  name: string,
  fn: () => Promise<void> | void,
): Promise<void> => {
  await fn()
  console.log(`PASS ${name}`)
}

class MockSettingsService {
  settings: BackendSettings

  constructor(initial?: Partial<BackendSettings>) {
    this.settings = migrateBackendSettings(
      deepMerge(
        {
          // Explicit, so cases that switch modes don't depend on the
          // fresh-install default.
          commandPolicyMode: 'standard',
          models: {
            items: [
              {
                id: 'model-fast',
                name: 'Fast',
                model: 'fast',
                apiKey: 'key',
                maxTokens: 200000,
                apiType: 'openai-chat',
              },
              {
                id: 'model-deep',
                name: 'Deep',
                model: 'deep',
                apiKey: 'key',
                maxTokens: 200000,
                apiType: 'openai-chat',
              },
            ],
            profiles: [
              { id: 'profile-fast', name: 'Fast', kind: 'global', globalModelId: 'model-fast' },
              { id: 'profile-deep', name: 'Deep', kind: 'global', globalModelId: 'model-deep' },
            ],
            activeProfileId: 'profile-fast',
          },
          tools: {
            builtIn: {
              exec_command: true,
              read_file: true,
              write_stdin: false,
            },
            skills: {
              docs: true,
              deploy: false,
            },
          },
          recursionLimit: 300,
          experimental: {
            runtimeThinkingCorrectionEnabled: true,
            loopGuardEnabled: true,
            taskFinishGuardEnabled: true,
            firstTurnThinkingModelEnabled: false,
            execCommandActionModelEnabled: true,
            writeStdinActionModelEnabled: false,
          },
        } as Partial<BackendSettings>,
        initial ?? {},
      ),
    )
  }

  getSettings(): BackendSettings {
    return this.settings
  }

  setSettings(settings: Partial<BackendSettings>): void {
    this.settings = migrateBackendSettings(deepMerge(this.settings, settings))
  }
}

class MockCommandPolicyService {
  lists = {
    allowlist: ['ls *'],
    denylist: ['rm -rf /'],
    asklist: ['git push'],
  }

  setFeedbackWaiter(): void {}
  getPolicyFilePath(): string {
    return '/tmp/command-policy.json'
  }
  async getLists() {
    return {
      allowlist: [...this.lists.allowlist],
      denylist: [...this.lists.denylist],
      asklist: [...this.lists.asklist],
    }
  }
  async addRule(listName: keyof typeof this.lists, rule: string) {
    this.lists[listName] = Array.from(new Set([...this.lists[listName], rule]))
    return this.getLists()
  }
  async deleteRule(listName: keyof typeof this.lists, rule: string) {
    this.lists[listName] = this.lists[listName].filter((item) => item !== rule)
    return this.getLists()
  }
  async setLists(lists: typeof this.lists) {
    this.lists = {
      allowlist: [...lists.allowlist],
      denylist: [...lists.denylist],
      asklist: [...lists.asklist],
    }
    return this.getLists()
  }
  async matchRules() {
    return { strictest: 'allow' as const, covered: true }
  }
  async evaluate(): Promise<'allow'> {
    return 'allow'
  }
  async requestApproval(): Promise<'allow'> {
    return 'allow'
  }
}

class MockMcpToolService {
  tools = [
    { name: 'search', enabled: true, status: 'connected' as const },
    { name: 'files', enabled: false, status: 'disabled' as const },
  ]

  on(): this {
    return this
  }
  getConfigPath(): string {
    return '/tmp/mcp.json'
  }
  async reloadAll() {
    return this.getSummaries()
  }
  getSummaries() {
    return this.tools.map((tool) => ({ ...tool }))
  }
  async setServerEnabled(name: string, enabled: boolean) {
    this.tools = this.tools.map((tool) =>
      tool.name === name
        ? { ...tool, enabled, status: enabled ? 'connected' : 'disabled' }
        : tool,
    )
    return this.getSummaries()
  }
  async setServerEnabledBatch(enabledByName: Record<string, boolean>) {
    for (const [name, enabled] of Object.entries(enabledByName)) {
      await this.setServerEnabled(name, enabled)
    }
    return this.getSummaries()
  }
  isMcpToolName(): boolean {
    return false
  }
  getActiveTools(): any[] {
    return []
  }
  async invokeTool(): Promise<unknown> {
    return null
  }
}

class MockSkillService {
  skills = [
    { name: 'docs', description: 'Docs' },
    { name: 'deploy', description: 'Deploy' },
  ]

  async reload() {
    return this.getAll()
  }
  async getAll() {
    return this.skills.map((skill) => ({ ...skill })) as any[]
  }
  async getEnabledSkills() {
    return this.getAll()
  }
  async readSkillContentByName(): Promise<any> {
    throw new Error('not implemented')
  }
  async createSkill(): Promise<any> {
    throw new Error('not implemented')
  }
}

class MockMemoryService {
  files = new Map<string, string>([['default', 'default memory']])

  key(profileId?: string | null): string {
    return profileId || 'default'
  }
  async ensureMemoryFile(profileId?: string | null): Promise<string> {
    const key = this.key(profileId)
    if (!this.files.has(key)) {
      this.files.set(key, '# Memory\n')
    }
    return `/tmp/${key}/memory.md`
  }
  async getMemoryFilePath(profileId?: string | null): Promise<string> {
    return this.ensureMemoryFile(profileId)
  }
  async getMemorySnapshot(profileId?: string | null) {
    const filePath = await this.ensureMemoryFile(profileId)
    return { filePath, content: this.files.get(this.key(profileId)) || '' }
  }
  async readMemory(profileId?: string | null): Promise<string> {
    await this.ensureMemoryFile(profileId)
    return this.files.get(this.key(profileId)) || ''
  }
  async writeMemory(content: string, profileId?: string | null) {
    await this.ensureMemoryFile(profileId)
    this.files.set(this.key(profileId), content)
    return this.getMemorySnapshot(profileId)
  }
  async copyMemory(
    sourceProfileId?: string | null,
    targetProfileId?: string | null,
  ) {
    return this.writeMemory(
      await this.readMemory(sourceProfileId),
      targetProfileId,
    )
  }
}

const createHarness = () => {
  const settingsService = new MockSettingsService()
  const commandPolicyService = new MockCommandPolicyService()
  const mcpToolService = new MockMcpToolService()
  const skillService = new MockSkillService()
  const memoryService = new MockMemoryService()
  let settingsChangedCount = 0
  let activeProfileSnapshotChangedCount = 0
  // each model settings announcement: the models it carries and the models stored when it is made
  const modelSettingsAnnouncements: Array<{ announced: string; storedThen: string }> = []
  const service = new AgentSettingProfileService({
    settingsService,
    commandPolicyService,
    mcpToolService,
    skillService,
    memoryService,
    onSettingsChanged: () => {
      settingsChangedCount += 1
    },
    onActiveProfileSnapshotChanged: () => {
      activeProfileSnapshotChangedCount += 1
    },
    onModelSettingsChanged: (settings) => {
      modelSettingsAnnouncements.push({
        announced: JSON.stringify(settings.models),
        storedThen: JSON.stringify(settingsService.getSettings().models),
      })
    },
  })
  return {
    service,
    settingsService,
    commandPolicyService,
    mcpToolService,
    skillService,
    memoryService,
    modelSettingsAnnouncements,
    get settingsChangedCount() {
      return settingsChangedCount
    },
    get activeProfileSnapshotChangedCount() {
      return activeProfileSnapshotChangedCount
    },
  }
}

const run = async (): Promise<void> => {
  await runCase(
    'saveCurrent creates a stable slot and copies active memory',
    async () => {
      const harness = createHarness()
      await harness.service.saveCurrent()
      const state = harness.settingsService.getSettings().agentSettings!
      assertEqual(state.profiles.length, 1, 'one profile should be saved')
      assertEqual(
        state.profiles[0].id,
        getAgentSettingProfileId(1),
        'slot 1 id should be used',
      )
      assertEqual(
        state.activeProfileId,
        getAgentSettingProfileId(1),
        'new slot should become active',
      )
      assertEqual(
        await harness.memoryService.readMemory(getAgentSettingProfileId(1)),
        'default memory',
        'slot memory should be copied from default',
      )
      assertEqual(
        state.profiles[0].snapshot.model.activeProfileId,
        'profile-fast',
        'active model profile should be captured',
      )
    },
  )

  await runCase(
    'saveCurrent caps at five slots and delete reuses the freed slot',
    async () => {
      const harness = createHarness()
      await harness.service.saveCurrent()
      await harness.service.saveCurrent()
      await harness.service.saveCurrent()
      await harness.service.saveCurrent()
      await harness.service.saveCurrent()
      await assertRejects(
        () => harness.service.saveCurrent(),
        /already saved/,
        'sixth save should fail',
      )
      await harness.service.delete(getAgentSettingProfileId(4))
      await harness.service.saveCurrent()
      const slots = harness.settingsService
        .getSettings()
        .agentSettings!.profiles.map((profile) => profile.slotNumber)
        .join(',')
      assertEqual(slots, '1,2,3,4,5', 'deleted slot number should be reused')
    },
  )

  await runCase(
    'saveCurrent refreshes the outgoing active profile before switching slots',
    async () => {
      const harness = createHarness()
      await harness.service.saveCurrent()
      const sourceSlotId = getAgentSettingProfileId(1)

      await harness.mcpToolService.setServerEnabled('search', false)
      await harness.commandPolicyService.addRule('allowlist', 'pwd')
      await harness.service.saveCurrent()

      await harness.service.setMcpToolEnabled('search', true)
      await harness.service.deleteCommandPolicyRule('allowlist', 'pwd')
      const result = await harness.service.apply(sourceSlotId)
      if (isExperimentalToolConfirmationRequired(result)) {
        throw new Error('source profile apply unexpectedly required confirmation')
      }

      assertEqual(
        harness.mcpToolService
          .getSummaries()
          .find((tool) => tool.name === 'search')?.enabled,
        false,
        'new-slot creation should save outgoing MCP state before switching',
      )
      assertDeepEqual(
        await harness.commandPolicyService.getLists(),
        {
          allowlist: ['ls *', 'pwd'],
          denylist: ['rm -rf /'],
          asklist: ['git push'],
        },
        'new-slot creation should save outgoing policy state before switching',
      )
    },
  )

  await runCase(
    'overwrite refreshes the outgoing active profile before switching slots',
    async () => {
      const harness = createHarness()
      await harness.service.saveCurrent()
      const overwriteTargetId = getAgentSettingProfileId(1)
      await harness.service.saveCurrent()
      const sourceSlotId = getAgentSettingProfileId(2)

      await harness.mcpToolService.setServerEnabled('search', false)
      await harness.service.overwrite(overwriteTargetId)
      await harness.service.setMcpToolEnabled('search', true)

      const result = await harness.service.apply(sourceSlotId)
      if (isExperimentalToolConfirmationRequired(result)) {
        throw new Error('source profile apply unexpectedly required confirmation')
      }
      assertEqual(
        harness.mcpToolService
          .getSummaries()
          .find((tool) => tool.name === 'search')?.enabled,
        false,
        'overwrite should save the outgoing slot before activating its target',
      )
    },
  )

  await runCase(
    'MCP reload refreshes and publishes the active profile snapshot',
    async () => {
      const harness = createHarness()
      await harness.service.saveCurrent()
      harness.mcpToolService.reloadAll = async () => {
        return await harness.mcpToolService.setServerEnabled('search', false)
      }

      await harness.service.reloadMcpTools()
      const profile = harness.settingsService
        .getSettings()
        .agentSettings!.profiles.find(
          (entry) => entry.id === getAgentSettingProfileId(1),
        )
      assertEqual(
        profile!.snapshot.tools.mcp.search,
        false,
        'MCP config reload should auto-save the loaded enabled state',
      )
      assertEqual(
        harness.activeProfileSnapshotChangedCount,
        1,
        'MCP config reload should publish the refreshed snapshot',
      )
    },
  )

  await runCase(
    'skill reload refreshes and publishes the active profile snapshot',
    async () => {
      const harness = createHarness()
      await harness.service.saveCurrent()
      harness.skillService.skills.push({
        name: 'new-skill',
        description: 'New skill',
      })

      await harness.service.reloadSkills()
      const profile = harness.settingsService
        .getSettings()
        .agentSettings!.profiles.find(
          (entry) => entry.id === getAgentSettingProfileId(1),
        )
      assertEqual(
        profile!.snapshot.skills['new-skill'],
        true,
        'skill reload should auto-save newly discovered skills',
      )
      assertEqual(
        harness.activeProfileSnapshotChangedCount,
        1,
        'skill reload should publish the refreshed snapshot',
      )
    },
  )

  await runCase(
    'apply restores saved subsets without creating missing tools or skills',
    async () => {
      const harness = createHarness()
      await harness.service.saveCurrent()
      const slotId = getAgentSettingProfileId(1)
      await harness.service.saveCurrent()
      const sourceSlotId = getAgentSettingProfileId(2)

      harness.settingsService.setSettings({
        commandPolicyMode: 'safe',
        tools: {
          builtIn: {
            exec_command: false,
            read_file: true,
            write_stdin: true,
            newly_added_builtin: true,
          },
          skills: {
            docs: false,
            deploy: true,
            newly_added_skill: false,
          },
        },
        models: {
          ...harness.settingsService.getSettings().models,
          activeProfileId: 'profile-deep',
        },
        recursionLimit: 900,
        experimental: {
          runtimeThinkingCorrectionEnabled: false,
          loopGuardEnabled: false,
          taskFinishGuardEnabled: false,
          firstTurnThinkingModelEnabled: true,
          execCommandActionModelEnabled: false,
          writeStdinActionModelEnabled: true,
        },
      })
      harness.commandPolicyService.lists = {
        allowlist: ['pwd'],
        denylist: [],
        asklist: [],
      }
      await harness.mcpToolService.setServerEnabled('search', false)
      await harness.mcpToolService.setServerEnabled('files', true)
      harness.skillService.skills = [{ name: 'docs', description: 'Docs' }]
      await harness.memoryService.writeMemory('changed default', null)
      await harness.memoryService.writeMemory('slot memory', slotId)

      const applyResult = await harness.service.apply(slotId)
      if (isExperimentalToolConfirmationRequired(applyResult)) {
        throw new Error('ordinary profile apply unexpectedly required confirmation')
      }
      const result = applyResult
      const settings = harness.settingsService.getSettings()
      assertEqual(
        settings.commandPolicyMode,
        'standard',
        'saved policy mode should be restored',
      )
      assertDeepEqual(
        await harness.commandPolicyService.getLists(),
        {
          allowlist: ['ls *'],
          denylist: ['rm -rf /'],
          asklist: ['git push'],
        },
        'command policy lists should be restored',
      )
      assertEqual(
        settings.tools.builtIn.exec_command,
        true,
        'saved built-in state should apply',
      )
      assertEqual(
        settings.tools.builtIn.newly_added_builtin,
        true,
        'new built-in absent from snapshot should remain unchanged',
      )
      assertEqual(
        settings.tools.skills?.docs,
        true,
        'existing skill should apply',
      )
      assertEqual(
        settings.tools.skills?.deploy,
        true,
        'missing current skill should remain unchanged',
      )
      assertEqual(
        settings.models.activeProfileId,
        'profile-fast',
        'saved active model profile should apply',
      )
      assertEqual(
        settings.recursionLimit,
        AGENT_RECURSION_LIMIT,
        'applying a profile must keep the fixed INF recursion limit',
      )
      assertEqual(
        settings.experimental?.writeStdinActionModelEnabled,
        false,
        'workflow experimental flag should apply',
      )
      assertEqual(
        result.memory.content,
        'slot memory',
        'active memory should come from the applied slot',
      )
      assertEqual(
        harness.mcpToolService
          .getSummaries()
          .find((tool) => tool.name === 'search')?.enabled,
        true,
        'saved MCP state should apply',
      )

      const sourceApplyResult = await harness.service.apply(sourceSlotId)
      if (isExperimentalToolConfirmationRequired(sourceApplyResult)) {
        throw new Error(
          'source profile apply unexpectedly required confirmation',
        )
      }
      const restoredSourceSettings = harness.settingsService.getSettings()
      assertEqual(
        restoredSourceSettings.commandPolicyMode,
        'safe',
        'switching back should restore the source slot state saved before leaving',
      )
      assertEqual(
        restoredSourceSettings.models.activeProfileId,
        'profile-deep',
        'source slot should preserve the last active model profile',
      )
      assertEqual(
        harness.mcpToolService
          .getSummaries()
          .find((tool) => tool.name === 'search')?.enabled,
        false,
        'source slot should preserve the last MCP state',
      )
    },
  )

  await runCase(
    'apply preserves current model when saved model profile is missing',
    async () => {
      const harness = createHarness()
      await harness.service.saveCurrent()
      await harness.service.saveCurrent()
      harness.settingsService.setSettings({
        models: {
          items: harness.settingsService.getSettings().models.items,
          profiles: [
            {
              id: 'profile-deep',
              name: 'Deep',
              kind: 'global',
              globalModelId: 'model-deep',
            },
          ],
          activeProfileId: 'profile-deep',
        },
      })
      const applyResult = await harness.service.apply(
        getAgentSettingProfileId(1),
      )
      if (isExperimentalToolConfirmationRequired(applyResult)) {
        throw new Error('ordinary profile apply unexpectedly required confirmation')
      }
      const result = applyResult
      assertEqual(
        harness.settingsService.getSettings().models.activeProfileId,
        'profile-deep',
        'current model profile should be preserved',
      )
      assertCondition(
        result.warnings.length === 1,
        'missing model should produce warning',
      )
    },
  )

  await runCase(
    'active profile snapshots update after every supported settings mutation',
    async () => {
      const harness = createHarness()
      await harness.service.saveCurrent()
      const slotId = getAgentSettingProfileId(1)

      await harness.service.applySettingsPatch({
        commandPolicyMode: 'smart',
        // Older clients may still send a finite limit; it must be pinned.
        recursionLimit: 720,
        experimental: {
          ...harness.settingsService.getSettings().experimental!,
          firstTurnThinkingModelEnabled: true,
        },
      })
      await harness.service.changeModelSettings({
        type: 'setActiveProfile',
        id: 'profile-deep',
      })
      await harness.service.setBuiltInToolEnabled('exec_command', false)
      await harness.service.setMcpToolEnabled('search', false)
      await harness.service.setSkillEnabled('docs', false)
      await harness.service.addCommandPolicyRule('allowlist', 'pwd')
      await harness.service.deleteCommandPolicyRule('denylist', 'rm -rf /')

      const profile = harness.settingsService
        .getSettings()
        .agentSettings!.profiles.find((entry) => entry.id === slotId)
      assertCondition(Boolean(profile), 'active profile should remain saved')
      assertEqual(
        profile!.snapshot.security.commandPolicyMode,
        'smart',
        'policy mode should auto-save into the active profile',
      )
      assertDeepEqual(
        profile!.snapshot.security.commandPolicyLists,
        {
          allowlist: ['ls *', 'pwd'],
          denylist: [],
          asklist: ['git push'],
        },
        'command policy list edits should auto-save into the active profile',
      )
      assertEqual(
        profile!.snapshot.tools.builtIn.exec_command,
        false,
        'built-in tool changes should auto-save into the active profile',
      )
      assertEqual(
        profile!.snapshot.tools.mcp.search,
        false,
        'MCP changes should auto-save into the active profile',
      )
      assertEqual(
        profile!.snapshot.skills.docs,
        false,
        'skill changes should auto-save into the active profile',
      )
      assertEqual(
        profile!.snapshot.workflow.experimental.firstTurnThinkingModelEnabled,
        true,
        'workflow changes should auto-save into the active profile',
      )
      assertEqual(
        profile!.snapshot.workflow.recursionLimit,
        AGENT_RECURSION_LIMIT,
        'a patched recursion limit must not reach the profile snapshot',
      )
      assertEqual(
        harness.settingsService.getSettings().recursionLimit,
        AGENT_RECURSION_LIMIT,
        'a patched recursion limit must not reach settings',
      )
      assertEqual(
        profile!.snapshot.model.activeProfileId,
        'profile-deep',
        'model selection should auto-save into the active profile',
      )
      assertEqual(
        harness.activeProfileSnapshotChangedCount,
        7,
        'each supported mutation should publish the refreshed profile snapshot',
      )
    },
  )

  await runCase(
    'auto-saved active profile snapshot survives settings service restart',
    async () => {
      const dataDir = mkdtempSync(join(tmpdir(), 'gyshell-agent-settings-'))
      try {
        const settingsService = new NodeSettingsService(dataDir)
        settingsService.setSettings(new MockSettingsService().getSettings())
        const commandPolicyService = new MockCommandPolicyService()
        const mcpToolService = new MockMcpToolService()
        const skillService = new MockSkillService()
        const memoryService = new MockMemoryService()
        const service = new AgentSettingProfileService({
          settingsService,
          commandPolicyService,
          mcpToolService,
          skillService,
          memoryService,
        })

        await service.saveCurrent()
        await service.applySettingsPatch({
          experimental: {
            ...settingsService.getSettings().experimental!,
            firstTurnThinkingModelEnabled: true,
          },
        })
        await service.setMcpToolEnabled('search', false)

        const reloadedSettings = new NodeSettingsService(dataDir).getSettings()
        const reloadedProfile = reloadedSettings.agentSettings!.profiles.find(
          (profile) => profile.id === getAgentSettingProfileId(1),
        )
        assertCondition(
          Boolean(reloadedProfile),
          'saved profile should reload from disk',
        )
        assertEqual(
          reloadedProfile!.snapshot.workflow.experimental
            .firstTurnThinkingModelEnabled,
          true,
          'reloaded profile should keep the last workflow edit',
        )
        assertEqual(
          reloadedProfile!.snapshot.tools.mcp.search,
          false,
          'reloaded profile should keep the last MCP edit',
        )
      } finally {
        rmSync(dataDir, { recursive: true, force: true })
      }
    },
  )

  await runCase(
    'concurrent saves are serialized into unique slots',
    async () => {
      const harness = createHarness()
      await Promise.all([
        harness.service.saveCurrent(),
        harness.service.saveCurrent(),
      ])
      const slots = harness.settingsService
        .getSettings()
        .agentSettings!.profiles.map((profile) => profile.slotNumber)
        .join(',')
      assertEqual(slots, '1,2', 'concurrent saves should not collide')
      assertEqual(harness.settingsChangedCount, 2, 'both saves should persist')
    },
  )

  await runCase(
    'experimental tool enable requires acknowledgement at the serialized mutation boundary',
    async () => {
      const harness = createHarness()
      const firstAttempt = await harness.service.setBuiltInToolEnabled(
        'create_terminal_tab',
        true,
      )
      assertCondition(
        isExperimentalToolConfirmationRequired(firstAttempt),
        'unacknowledged experimental enable should return a challenge',
      )
      if (!isExperimentalToolConfirmationRequired(firstAttempt)) return
      assertDeepEqual(
        firstAttempt.experimentalToolNames,
        ['create_terminal_tab'],
        'challenge should identify the exact experimental tool',
      )
      assertEqual(
        harness.settingsService.getSettings().tools.builtIn.create_terminal_tab,
        false,
        'challenge must not mutate settings',
      )

      const enabled = await harness.service.setBuiltInToolEnabled(
        'create_terminal_tab',
        true,
        ['create_terminal_tab'],
      )
      assertCondition(
        !isExperimentalToolConfirmationRequired(enabled),
        'acknowledged experimental enable should apply',
      )
      assertEqual(
        harness.settingsService.getSettings().tools.builtIn.create_terminal_tab,
        true,
        'acknowledged enable should persist',
      )

      const [disabled, racedEnable] = await Promise.all([
        harness.service.setBuiltInToolEnabled('create_terminal_tab', false),
        harness.service.setBuiltInToolEnabled('create_terminal_tab', true),
      ])
      assertCondition(
        !isExperimentalToolConfirmationRequired(disabled),
        'disable should never require confirmation',
      )
      assertCondition(
        isExperimentalToolConfirmationRequired(racedEnable),
        'queued re-enable must re-check the latest committed state',
      )
      assertEqual(
        harness.settingsService.getSettings().tools.builtIn.create_terminal_tab,
        false,
        'unacknowledged raced re-enable must remain disabled',
      )

      harness.settingsService.setSettings({
        tools: {
          ...harness.settingsService.getSettings().tools,
          builtIn: {
            ...harness.settingsService.getSettings().tools.builtIn,
            create_terminal_tab: 'yes' as any,
          },
        },
      })
      const malformedStateAttempt =
        await harness.service.setBuiltInToolEnabled(
          'create_terminal_tab',
          true,
        )
      assertCondition(
        isExperimentalToolConfirmationRequired(malformedStateAttempt),
        'truthy non-boolean settings must be treated as the fail-closed default',
      )
    },
  )

  await runCase(
    'generic settings writes share the profile mutation boundary',
    async () => {
      const harness = createHarness()
      await harness.service.setBuiltInToolEnabled(
        'create_terminal_tab',
        true,
        ['create_terminal_tab'],
      )
      await harness.service.saveCurrent()
      const slotId = getAgentSettingProfileId(1)

      let signalMcpStarted: () => void = () => undefined
      const mcpStarted = new Promise<void>((resolve) => {
        signalMcpStarted = resolve
      })
      let releaseMcp: () => void = () => undefined
      const mcpRelease = new Promise<void>((resolve) => {
        releaseMcp = resolve
      })
      const applyBatch =
        harness.mcpToolService.setServerEnabledBatch.bind(
          harness.mcpToolService,
        )
      harness.mcpToolService.setServerEnabledBatch = async (enabledByName) => {
        signalMcpStarted()
        await mcpRelease
        return await applyBatch(enabledByName)
      }

      const applyPromise = harness.service.apply(slotId)
      await mcpStarted
      const current = harness.settingsService.getSettings()
      let patchSettled = false
      const patchPromise = harness.service
        .applySettingsPatch({
          tools: {
            builtIn: {
              ...current.tools.builtIn,
              create_terminal_tab: false,
            },
            skills: current.tools.skills,
          },
        })
        .then(() => {
          patchSettled = true
        })
      await Promise.resolve()
      assertEqual(
        patchSettled,
        false,
        'generic settings write should wait for the active profile mutation',
      )

      releaseMcp()
      const applyResult = await applyPromise
      assertCondition(
        !isExperimentalToolConfirmationRequired(applyResult),
        'an already-enabled profile should apply without a new challenge',
      )
      await patchPromise
      assertEqual(
        harness.settingsService.getSettings().tools.builtIn
          .create_terminal_tab,
        false,
        'the queued disable must commit after profile apply without being re-enabled',
      )
    },
  )

  await runCase(
    'profile apply challenges before any experimental enable side effects',
    async () => {
      const harness = createHarness()
      harness.settingsService.setSettings({
        tools: {
          ...harness.settingsService.getSettings().tools,
          builtIn: {
            ...harness.settingsService.getSettings().tools.builtIn,
            close_terminal_tab: true,
          },
        },
      })
      await harness.service.saveCurrent()
      const slotId = getAgentSettingProfileId(1)
      await harness.service.saveCurrent()
      await harness.service.setBuiltInToolEnabled('close_terminal_tab', false)

      const challenge = await harness.service.apply(slotId)
      assertCondition(
        isExperimentalToolConfirmationRequired(challenge),
        'profile apply should return an experimental confirmation challenge',
      )
      if (!isExperimentalToolConfirmationRequired(challenge)) return
      assertDeepEqual(
        challenge.experimentalToolNames,
        ['close_terminal_tab'],
        'profile challenge should list every newly enabled experimental tool',
      )
      assertEqual(
        harness.settingsService.getSettings().tools.builtIn.close_terminal_tab,
        false,
        'unconfirmed profile apply must not change built-in settings',
      )

      const applied = await harness.service.apply(
        slotId,
        challenge.experimentalToolNames,
      )
      assertCondition(
        !isExperimentalToolConfirmationRequired(applied),
        'confirmed profile apply should complete',
      )
      assertEqual(
        harness.settingsService.getSettings().tools.builtIn.close_terminal_tab,
        true,
        'confirmed profile apply should enable the saved experimental tool',
      )
    },
  )

  await runCase(
    'generic settings patches cannot bypass experimental confirmation',
    () => {
      const harness = createHarness()
      let errorMessage = ''
      try {
        assertSettingsPatchDoesNotEnableExperimentalTools(
          harness.settingsService.getSettings().tools.builtIn,
          {
            tools: {
              builtIn: { create_terminal_tab: true },
            },
          },
        )
      } catch (error) {
        errorMessage = error instanceof Error ? error.message : String(error)
      }
      assertCondition(
        /tools:setBuiltInEnabled/.test(errorMessage),
        'generic settings patch should be directed to the consent-aware endpoint',
      )

      assertCondition(
        (() => {
          try {
            assertSettingsPatchDoesNotEnableExperimentalTools(
              harness.settingsService.getSettings().tools.builtIn,
              {
                tools: {
                  builtIn: { create_terminal_tab: 'yes' },
                },
              },
            )
            return false
          } catch (error) {
            return /boolean value/.test(
              error instanceof Error ? error.message : String(error),
            )
          }
        })(),
        'generic settings patches should reject malformed known-tool values',
      )

      assertSettingsPatchDoesNotEnableExperimentalTools(
        harness.settingsService.getSettings().tools.builtIn,
        {
          tools: {
            builtIn: { create_terminal_tab: false },
          },
        },
      )
    },
  )

  await runCase(
    'a settings patch naming the model settings is refused before anything runs or is written: they change only one named change at a time',
    async () => {
      const harness = createHarness()
      const before = JSON.stringify(harness.settingsService.getSettings())
      const changes = harness.settingsChangedCount
      let beforeCommitRan = false
      const patches: Array<Record<string, unknown>> = [
        { models: { ...harness.settingsService.getSettings().models, activeProfileId: 'profile-deep' } },
        { commandPolicyMode: 'safe', models: { activeProfileId: 'profile-deep' } },
        { models: undefined },
        { models: null },
        { models: {} },
      ]
      for (const patch of patches) {
        const refusal = await harness.service
          .applySettingsPatch(patch as never, async () => {
            beforeCommitRan = true
          })
          .then(
            () => 'applied',
            // a refusal, as the gateway reports it to a client (a bad request)
            (error: unknown) => (error instanceof ModelSettingsChangeRefusedError ? error.message : String(error)),
          )
        assertEqual(refusal, SETTINGS_PATCH_MODELS_REFUSED, `refused: ${JSON.stringify(patch)}`)
      }
      assertEqual(/settings:changeModels/.test(SETTINGS_PATCH_MODELS_REFUSED), true, 'the refusal names the method to use')
      assertEqual(beforeCommitRan, false, 'nothing of the patch runs (the gateway policy of a desktop patch applies there)')
      assertEqual(JSON.stringify(harness.settingsService.getSettings()), before, 'nothing is written, not even the other keys')
      assertEqual(harness.settingsChangedCount, changes, 'nothing reaches the running agent')
      // a patch without the key is applied as before, and the queue goes on
      await harness.service.applySettingsPatch({ commandPolicyMode: 'safe' })
      assertEqual(harness.settingsService.getSettings().commandPolicyMode, 'safe', 'other patches still apply')
    },
  )

  await runCase(
    'a model settings change applies to what is stored when it runs, in the settings queue; the profile bridge chooses a profile the same way',
    async () => {
      const harness = createHarness()
      const bridge = createModelProfileBridge({
        settingsService: harness.settingsService,
        agentSettingProfileService: harness.service,
      })
      const stored = () => harness.settingsService.getSettings().models
      const model = (id: string, name: string) => ({
        id,
        name,
        model: `${name}-model`,
        apiKey: 'key',
        maxTokens: 1000,
        apiType: 'openai-chat' as const,
      })

      // a mutation already in the queue holds it; a model save and a profile choice wait behind it
      let release: () => void = () => {}
      const held = harness.service.applySettingsPatch(
        { commandPolicyMode: 'safe' },
        () => new Promise<void>((resolve) => (release = resolve)),
      )
      const save = harness.service.changeModelSettings({
        type: 'upsertModel',
        model: model('model-new', 'New'),
      })
      const choose = bridge.setActiveProfile('profile-deep')
      await new Promise((resolve) => setTimeout(resolve, 0))
      assertEqual(stored().items.length, 2, 'nothing is applied while the queue is held')
      release()
      const [, , summary] = await Promise.all([held, save, choose])
      assertDeepEqual(
        stored().items.map((item) => item.id),
        ['model-fast', 'model-deep', 'model-new'],
        'the save queued before the profile choice is kept',
      )
      assertEqual(stored().activeProfileId, 'profile-deep', 'the profile choice is applied')
      assertEqual(harness.settingsService.getSettings().commandPolicyMode, 'safe', 'the held mutation is kept')
      assertEqual(summary.activeProfileId, 'profile-deep', 'the bridge reports the new active profile')
      assertDeepEqual(
        summary.profiles.map((profile) => [profile.id, profile.modelName]),
        [
          ['profile-fast', 'fast'],
          ['profile-deep', 'deep'],
        ],
        'with the model name of each profile',
      )
      assertDeepEqual(bridge.getProfiles(), summary, 'listing shows the same')
      assertEqual(harness.settingsChangedCount, 3, 'every change reaches the running agent')

      // every kind, in call order; each from what the one before it stored
      const before = harness.settingsChangedCount
      await Promise.all([
        harness.service.changeModelSettings({ type: 'upsertModel', model: model('model-new', 'New-v1') }),
        harness.service.changeModelSettings({ type: 'upsertModel', model: model('model-new', 'New-v2') }),
        harness.service.changeModelSettings({
          type: 'upsertProfile',
          profile: { id: 'profile-new', name: 'New', kind: 'global', globalModelId: 'model-new' },
        }),
        harness.service.changeModelSettings({ type: 'removeModel', id: 'model-fast' }),
        harness.service.changeModelSettings({ type: 'setActiveProfile', id: 'profile-new' }),
        harness.service.changeModelSettings({ type: 'removeProfile', id: 'profile-new' }),
      ])
      assertDeepEqual(
        stored().items.map((item) => [item.id, item.name]),
        [
          ['model-deep', 'Deep'],
          ['model-new', 'New-v2'],
        ],
        'the later save of a model wins; the delete is applied',
      )
      assertDeepEqual(
        stored().profiles.map((profile) => profile.id),
        ['profile-fast', 'profile-deep'],
        'the new profile is added, then deleted',
      )
      assertEqual(stored().activeProfileId, 'profile-fast', 'deleting the active profile makes the first one left active')
      assertEqual(harness.settingsChangedCount - before, 6, 'one change each')
      // the saved item is normalized like any settings write
      assertEqual(
        stored().items.find((item) => item.id === 'model-new')?.apiType,
        'openai-chat',
        'normalized on write',
      )

      // a change that fails rejects alone; the queue goes on
      await assertRejects(
        () => harness.service.changeModelSettings({ type: 'bogus' } as never),
        /Unknown model settings change/,
        'an unknown change is refused',
      )
      await harness.service.changeModelSettings({ type: 'setActiveProfile', id: 'profile-deep' })
      assertEqual(stored().activeProfileId, 'profile-deep', 'the next change still runs')
      await assertRejects(
        () => bridge.setActiveProfile('profile-missing'),
        /^Unknown model profile: profile-missing$/,
        'the bridge refuses a profile that does not exist (the change itself refuses it)',
      )
      assertEqual(stored().activeProfileId, 'profile-deep', 'and changes nothing')
    },
  )

  await runCase(
    "the profile bridge shows each profile's kind and chat effort, and sets an effort in the settings queue as the window does",
    async () => {
      const harness = createHarness()
      const bridge = createModelProfileBridge({
        settingsService: harness.settingsService,
        agentSettingProfileService: harness.service,
      })
      const stored = () => harness.settingsService.getSettings().models
      const storedProfile = (id: string) => stored().profiles.find((profile) => profile.id === id)
      await harness.service.changeModelSettings({
        type: 'upsertModel',
        model: {
          id: 'model-think',
          name: 'Think',
          model: 'think',
          apiKey: 'key',
          maxTokens: 1000,
          apiType: 'openai-chat',
          reasoning: { efforts: { off: 'none', low: 'low', high: 'high' }, defaultEffort: 'low' },
        },
      })
      await harness.service.changeModelSettings({
        type: 'upsertProfile',
        profile: { id: 'profile-think', name: 'Think', kind: 'global', globalModelId: 'model-think' },
      })
      await harness.service.changeModelSettings({
        type: 'upsertProfile',
        profile: {
          id: 'profile-mix',
          name: 'Mix',
          kind: 'composable',
          globalModelId: 'model-fast',
          actionModelId: 'model-think',
        },
      })

      const listed = bridge.getProfiles()
      assertDeepEqual(
        listed.profiles.map((profile) => [profile.id, profile.kind, profile.effort, profile.effortOptions]),
        [
          ['profile-fast', 'global', undefined, undefined],
          ['profile-deep', 'global', undefined, undefined],
          ['profile-think', 'global', 'low', ['off', 'low', 'high']],
          ['profile-mix', 'composable', undefined, undefined],
        ],
        'every profile has its kind; the effort (the model default here) only where the main model has levels',
      )
      assertDeepEqual(
        Object.keys(listed.profiles[0]),
        ['id', 'name', 'globalModelId', 'modelName', 'kind'],
        'no effort fields at all without levels',
      )

      // in the queue: behind a held mutation, after a rename queued before it, both kept
      let release: () => void = () => {}
      const held = harness.service.applySettingsPatch(
        { commandPolicyMode: 'safe' },
        () => new Promise<void>((resolve) => (release = resolve)),
      )
      const rename = harness.service.changeModelSettings({
        type: 'upsertProfile',
        profile: { id: 'profile-think', name: 'Think renamed', kind: 'global', globalModelId: 'model-think' },
      })
      const set = bridge.setProfileEffort('profile-think', 'main', 'xhigh')
      await new Promise((resolve) => setTimeout(resolve, 0))
      assertEqual(storedProfile('profile-think')?.efforts, undefined, 'nothing is applied while the queue is held')
      const changesBefore = harness.settingsChangedCount
      release()
      const [, , summary] = await Promise.all([held, rename, set])
      assertEqual(storedProfile('profile-think')?.name, 'Think renamed', 'the rename queued before is kept')
      assertDeepEqual(storedProfile('profile-think')?.efforts, { main: 'xhigh' }, 'the level is stored as chosen')
      assertEqual(harness.settingsChangedCount - changesBefore, 3, 'one settings change each')
      assertDeepEqual(
        summary.profiles.find((profile) => profile.id === 'profile-think'),
        {
          id: 'profile-think',
          name: 'Think renamed',
          globalModelId: 'model-think',
          modelName: 'think',
          kind: 'global',
          effort: 'high',
          effortOptions: ['off', 'low', 'high'],
        },
        'the reply shows the level calls run at (xhigh is not offered: high)',
      )
      assertDeepEqual(bridge.getProfiles(), summary, 'listing shows the same')

      // a composable profile: a role whose model has levels
      await bridge.setProfileEffort('profile-mix', 'action', 'off')
      assertDeepEqual(storedProfile('profile-mix')?.efforts, { action: 'off' }, 'the action role of a composable profile')

      // refused, and nothing changes
      const before = JSON.stringify(stored())
      const count = harness.settingsChangedCount
      await assertRejects(
        () => bridge.setProfileEffort('profile-missing', 'main', 'low'),
        /^Unknown model profile: profile-missing$/,
        'an unknown profile',
      )
      await assertRejects(
        () => bridge.setProfileEffort('profile-fast', 'main', 'low'),
        /^Profile profile-fast: the main model has no effort levels$/,
        'a main model without levels',
      )
      await assertRejects(
        () => bridge.setProfileEffort('profile-mix', 'main', 'high'),
        /^Profile profile-mix: the main model has no effort levels$/,
        'a composable profile whose main model has no levels',
      )
      await assertRejects(
        () => bridge.setProfileEffort('profile-think', 'action', 'low'),
        /is global: it has one effort, for role main/,
        'a global profile has one effort',
      )
      await assertRejects(
        () => bridge.setProfileEffort('profile-think', 'main', 'bogus' as never),
        /Unknown reasoning effort: bogus/,
        'an unknown level (the change refuses it)',
      )
      assertEqual(JSON.stringify(stored()), before, 'nothing changed')
      assertEqual(harness.settingsChangedCount, count, 'no settings change reached the running agent')
    },
  )

  await runCase(
    "a model's display names of its levels are stored in normalized form and reach the profile summary of remote clients",
    async () => {
      const harness = createHarness()
      const bridge = createModelProfileBridge({
        settingsService: harness.settingsService,
        agentSettingProfileService: harness.service,
      })
      const storedModel = () =>
        harness.settingsService.getSettings().models.items.find((item) => item.id === 'model-named')
      const save = (names: unknown) =>
        harness.service.changeModelSettings({
          type: 'upsertModel',
          model: {
            id: 'model-named',
            name: 'Named',
            model: 'named',
            apiKey: 'key',
            maxTokens: 1000,
            apiType: 'openai-chat',
            reasoning: {
              efforts: { off: 'none', high: 'high', max: 'ultra' },
              defaultEffort: 'high',
              names,
            } as never,
          },
        })
      await save({ max: 'Ultra', medium: 'Mid', high: ' padded', off: 'Instant' })
      await harness.service.changeModelSettings({
        type: 'upsertProfile',
        profile: { id: 'profile-named', name: 'Named', kind: 'global', globalModelId: 'model-named' },
      })
      await bridge.setProfileEffort('profile-named', 'main', 'max')
      assertEqual(
        JSON.stringify(storedModel()?.reasoning),
        JSON.stringify({ efforts: { off: 'none', high: 'high', max: 'ultra' }, defaultEffort: 'high', names: { off: 'Instant', max: 'Ultra' } }),
        'only valid names of offered levels are stored, in canonical order',
      )
      const summary = () => bridge.getProfiles().profiles.find((profile) => profile.id === 'profile-named')
      assertDeepEqual(
        summary(),
        {
          id: 'profile-named',
          name: 'Named',
          globalModelId: 'model-named',
          modelName: 'named',
          kind: 'global',
          effort: 'max',
          effortOptions: ['off', 'high', 'max'],
          effortNames: { off: 'Instant', max: 'Ultra' },
        },
        'the summary carries the names with the levels',
      )
      await save({ max: 'Deep' })
      assertDeepEqual(summary()?.effortNames, { max: 'Deep' }, 'a rename shows at once')
      await save(undefined)
      assertEqual(storedModel()?.reasoning && 'names' in storedModel()!.reasoning!, false, 'no names: no names member')
      assertEqual(summary() && 'effortNames' in summary()!, false, 'and no names in the summary')
    },
  )

  await runCase(
    'every stored model settings change calls onModelSettingsChanged once (which sends the stored settings to every window and client), also with no Agent Setting profile active; a refused one calls nothing',
    async () => {
      const harness = createHarness()
      const bridge = createModelProfileBridge({
        settingsService: harness.settingsService,
        agentSettingProfileService: harness.service,
      })
      const said = harness.modelSettingsAnnouncements
      const stored = () => harness.settingsService.getSettings().models
      assertEqual(harness.settingsService.getSettings().agentSettings?.activeProfileId ?? null, null, 'no Agent Setting profile is active')

      await harness.service.changeModelSettings({
        type: 'upsertModel',
        model: {
          id: 'model-think',
          name: 'Think',
          model: 'think',
          apiKey: 'key',
          maxTokens: 1000,
          apiType: 'openai-chat',
          reasoning: { efforts: { off: 'none', low: 'low', high: 'high' }, defaultEffort: 'low' },
        },
      })
      assertEqual(said.length, 1, 'a window change: one announcement')
      assertEqual(said[0].announced, JSON.stringify(stored()), 'it carries the stored models')
      assertEqual(said[0].storedThen, said[0].announced, 'made after they are stored')
      assertEqual(JSON.parse(said[0].announced).items.some((item: { id: string }) => item.id === 'model-think'), true, 'the change is in it')
      assertEqual(harness.activeProfileSnapshotChangedCount, 0, 'the snapshot path announces nothing here (what hid the change before)')

      await harness.service.changeModelSettings({
        type: 'upsertProfile',
        profile: { id: 'profile-think', name: 'Think', kind: 'global', globalModelId: 'model-think' },
      })
      await bridge.setActiveProfile('profile-think')
      assertEqual(said.length, 3, 'a remote profile choice: one more')
      assertEqual(JSON.parse(said[2].announced).activeProfileId, 'profile-think', 'carrying the new active profile')
      await bridge.setProfileEffort('profile-think', 'main', 'high')
      assertEqual(said.length, 4, 'a remote effort: one more')
      assertDeepEqual(
        JSON.parse(said[3].announced).profiles.find((profile: { id: string }) => profile.id === 'profile-think').efforts,
        { main: 'high' },
        'carrying the new effort',
      )
      assertEqual(said[3].storedThen, said[3].announced, 'made after it is stored')

      const count = said.length
      await assertRejects(() => bridge.setProfileEffort('profile-missing', 'main', 'low'), /Unknown model profile/, 'unknown profile')
      await assertRejects(() => bridge.setProfileEffort('profile-fast', 'main', 'low'), /has no effort levels/, 'no levels')
      await assertRejects(() => bridge.setProfileEffort('profile-think', 'action', 'low'), /is global/, 'global, not main')
      await assertRejects(() => bridge.setProfileEffort('profile-think', 'main', 'bogus' as never), /Unknown reasoning effort/, 'unknown level')
      await assertRejects(() => bridge.setActiveProfile('profile-missing'), /Unknown model profile/, 'unknown active profile')
      assertEqual(said.length, count, 'a refused change announces nothing')

      // with an Agent Setting profile active the snapshot callback runs too; both runtimes send the stored settings for
      // each, so windows and clients get the same settings twice
      await harness.service.saveCurrent()
      const snapshots = harness.activeProfileSnapshotChangedCount
      await bridge.setProfileEffort('profile-think', 'main', 'off')
      assertEqual(said.length, count + 1, 'still one model announcement')
      assertEqual(harness.activeProfileSnapshotChangedCount, snapshots + 1, 'and one snapshot announcement')
    },
  )

  await runCase(
    'a model settings change from a window or a remote client reaches changeModelSettings',
    () => {
      // the window IPC handler, the preload and the two runtimes need Electron or a whole backend to run: their
      // wiring is read from the source
      const here = dirname(fileURLToPath(import.meta.url))
      const source = (relative: string) => readFileSync(resolvePath(here, relative), 'utf8')
      const section = (text: string, start: string, end: string, label: string): string => {
        const from = text.indexOf(start)
        assertEqual(from >= 0, true, `${label}: found`)
        assertEqual(text.indexOf(start, from + 1), -1, `${label}: only one`)
        const to = text.indexOf(end, from + start.length)
        assertEqual(to > from, true, `${label}: end found`)
        return text.slice(from, to)
      }

      const ipc = section(
        source('../../../electron/src/gateway/ipcHandlers/settingsIpcHandlers.ts'),
        '"settings:changeModels": async',
        '\n      },',
        'window IPC handler',
      )
      for (const expected of [
        'const change = parseModelSettingsChange(value);',
        'if (!change) throw new Error("Invalid model settings change");',
        'await agentSettingProfileService.changeModelSettings(',
      ]) {
        assertEqual(ipc.includes(expected), true, `window IPC handler: ${expected}`)
      }
      const preload = section(
        source('../../../../apps/electron/src/preload/index.ts'),
        'changeModels: (change) =>',
        ',\n',
        'preload',
      )
      assertEqual(
        preload.includes('invoke("settings:changeModels", change)'),
        true,
        'the preload sends a change on that channel',
      )

      // both runtimes use one set of WebSocket bridges
      const bridges = source('./Gateway/webSocketBridges.ts')
      const bridge = section(bridges, 'profileBridge: ', 'agentBridge: ', 'shared profile bridge')
      assertEqual(/^profileBridge: createModelProfileBridge\(\{/.test(bridge), true, 'the shared profile bridge, as it is')
      for (const forbidden of ['setActiveProfile', 'getSettings', 'setSettings', 'applySettingsPatch', 'probeModel']) {
        assertEqual(bridge.includes(forbidden), false, `no ${forbidden} of its own`)
      }
      // a remote client changes the model settings with the same named change (WebSocket settings:changeModels)
      const settingsBridge = section(bridges, 'function createSettingsBridge(', 'function createCommandPolicyBridge(', 'settings bridge')
      assertEqual(
        /\bchangeModels: \(change\) =>\s+agentSettingProfileService\.changeModelSettings\(change\),/.test(settingsBridge),
        true,
        'settings:changeModels reaches changeModelSettings',
      )

      for (const [relative, label] of [
        ['../runtimes/gybackend/startGyBackend.ts', 'headless backend'],
        ['../../../electron/src/main/startElectronMain.ts', 'desktop app'],
      ]) {
        assertEqual(source(relative).includes('createWebSocketGatewayBridges({'), true, `${label}: uses the shared bridges`)
        assertEqual(/\b(?:profile|settings)Bridge\b/.test(source(relative)), false, `${label}: no bridge of its own`)
        // a stored model change goes to every window and client as the settings they already apply
        const options = section(source(relative), 'new AgentSettingProfileService({', '});', `${label} settings service`)
        assertEqual(
          /\bonModelSettingsChanged: \(settings\) =>\s+gatewayService\.broadcastRaw\("settings:updated", settings\),/.test(options),
          true,
          `${label}: model settings changes are broadcast as settings:updated`,
        )
      }
    },
  )
}

run()
  .then(() => {
    console.log('All agent setting profile service extreme tests passed.')
  })
  .catch((error) => {
    console.error(error)
    process.exit(1)
  })
