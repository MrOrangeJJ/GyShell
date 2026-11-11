import fs from 'node:fs'
import path from 'node:path'
import { DEFAULT_MODEL_MAX_TOKENS } from '@gyshell/shared'
import type { BackendSettings } from '../../types'
import { BACKEND_SETTINGS_SCHEMA_VERSION, migrateBackendSettings } from '../../services/settings/migrations'
import { deepMerge } from '../../services/settings/objectMerge'
import {
  backupSettingsFileBeforeUpgrade,
  moveUnreadableSettingsFile
} from '../../services/settings/settingsFileSafety'

function bootstrapPatchFromEnv(): Partial<BackendSettings> {
  const modelName = (process.env.GYBACKEND_MODEL || '').trim()
  const apiKey = (process.env.GYBACKEND_API_KEY || '').trim()
  const baseUrl = (process.env.GYBACKEND_BASE_URL || '').trim()

  if (!modelName) {
    return {}
  }

  const modelId = 'default-model'
  const profileId = 'default-profile'

  return {
    model: modelName,
    apiKey,
    baseUrl,
    models: {
      items: [
        {
          id: modelId,
          name: modelName,
          model: modelName,
          apiKey,
          baseUrl,
          maxTokens: DEFAULT_MODEL_MAX_TOKENS,
          apiType: 'openai-chat'
        }
      ],
      profiles: [
        {
          id: profileId,
          name: 'Default Profile',
          kind: 'global',
          globalModelId: modelId
        }
      ],
      activeProfileId: profileId
    }
  }
}

/**
 * Why settings.json could not be read, for the log. A JSON syntax error message can quote the start of the file
 * text, which may be an API key, so only its kind is logged.
 */
function describeReadError(error: unknown): string {
  if (error instanceof SyntaxError) return 'it is not valid JSON'
  return error instanceof Error ? error.message : String(error)
}

export class NodeSettingsService {
  private readonly settingsPath: string
  private settings: BackendSettings

  constructor(private readonly dataDir: string) {
    this.settingsPath = path.join(this.dataDir, 'settings.json')
    this.settings = this.normalize(undefined)
    this.loadFromDisk()
  }

  getSettingsPath(): string {
    return this.settingsPath
  }

  getSettings(): BackendSettings {
    return this.settings
  }

  setSettings(settingsPatch: Partial<BackendSettings>): void {
    this.settings = this.normalize(deepMerge(this.settings, settingsPatch))
    this.persist()
  }

  private ensureDir(): void {
    fs.mkdirSync(this.dataDir, { recursive: true })
  }

  private normalize(raw: unknown): BackendSettings {
    const mergedRaw = deepMerge(bootstrapPatchFromEnv(), (raw as Partial<BackendSettings>) ?? {})
    return migrateBackendSettings(mergedRaw)
  }

  private loadFromDisk(): void {
    this.ensureDir()

    if (!fs.existsSync(this.settingsPath)) {
      this.persist()
      return
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(fs.readFileSync(this.settingsPath, 'utf8'))
      this.settings = this.normalize(parsed)
    } catch (error) {
      // never write the defaults over a file that could not be read: it is moved aside first (this throws, and the
      // backend does not start, when it cannot be moved)
      const movedTo = moveUnreadableSettingsFile(this.settingsPath)
      console.warn(
        `[NodeSettingsService] settings.json could not be read (${describeReadError(error)}); ` +
          `it was moved to ${movedTo} and the defaults are used.`
      )
      this.settings = this.normalize(undefined)
      this.persist()
      return
    }
    // the first write of a newer schema replaces the file an older version wrote: keep a copy of it once
    backupSettingsFileBeforeUpgrade(this.settingsPath, parsed, BACKEND_SETTINGS_SCHEMA_VERSION)
    this.persist()
  }

  private persist(): void {
    this.ensureDir()
    fs.writeFileSync(this.settingsPath, JSON.stringify(this.settings, null, 2), 'utf8')
  }
}
