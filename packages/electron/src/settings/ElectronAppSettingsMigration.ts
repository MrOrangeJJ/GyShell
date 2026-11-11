import Store from 'electron-store'
import fs from 'node:fs'
import path from 'node:path'
import { app } from 'electron'
import type { BackendSettings } from '../../../backend/src/types'
import type { UiSettings } from './types'
import {
  BACKEND_SETTINGS_SCHEMA_VERSION,
  DEFAULT_BACKEND_SETTINGS,
  migrateBackendSettings
} from '../../../backend/src/services/settings/migrations'
import { backupSettingsFileBeforeUpgrade } from '../../../backend/src/services/settings/settingsFileSafety'
import { DEFAULT_UI_SETTINGS, migrateUiSettings } from './migrations'
import {
  BACKEND_SETTINGS_STORE_NAME,
  LEGACY_SETTINGS_STORE_NAME
} from '../../../backend/src/services/settings/storeNames'
import { UI_SETTINGS_STORE_NAME } from './storeNames'

/**
 * Runs Electron app settings migrations at startup.
 * This module is Electron-only and owns legacy-to-current store upgrades.
 */
export class ElectronAppSettingsMigration {
  /** The folder of the settings files: electron-store keeps them in userData, whatever GYSHELL_STORE_DIR says. */
  private getBaseDir(): string {
    return app.getPath('userData')
  }

  private getStoreFilePath(name: string): string {
    return path.join(this.getBaseDir(), `${name}.json`)
  }

  private getBackupPath(baseDir: string): string {
    const now = new Date()
    const pad = (n: number): string => String(n).padStart(2, '0')
    const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
    let candidate = path.join(baseDir, `${LEGACY_SETTINGS_STORE_NAME}.backup-${stamp}.json`)
    let suffix = 1
    while (fs.existsSync(candidate)) {
      candidate = path.join(baseDir, `${LEGACY_SETTINGS_STORE_NAME}.backup-${stamp}-${suffix}.json`)
      suffix += 1
    }
    return candidate
  }

  private readLegacyRaw(legacyStorePath: string): unknown | undefined {
    if (!fs.existsSync(legacyStorePath)) return undefined
    try {
      const text = fs.readFileSync(legacyStorePath, 'utf8').trim()
      if (!text) return undefined
      return JSON.parse(text)
    } catch (error) {
      // a JSON error message can quote the start of the file, which may be an API key
      const reason =
        error instanceof SyntaxError ? 'it is not valid JSON' : error instanceof Error ? error.message : String(error)
      console.warn(`[ElectronAppSettingsMigration] Failed to parse legacy settings file: ${reason}`)
      return undefined
    }
  }

  /**
   * The stored settings as parsed, or undefined when the file cannot be read or parsed.
   * Nothing is logged: a JSON error message can quote the start of the file, which may be an API key.
   */
  private readStoredSettings(storePath: string): unknown {
    try {
      return JSON.parse(fs.readFileSync(storePath, 'utf8'))
    } catch {
      return undefined
    }
  }

  private backupAndCleanupLegacy(legacyStorePath: string): void {
    if (!fs.existsSync(legacyStorePath)) return
    try {
      const backupPath = this.getBackupPath(path.dirname(legacyStorePath))
      fs.copyFileSync(legacyStorePath, backupPath)
      fs.unlinkSync(legacyStorePath)
      console.log(`[ElectronAppSettingsMigration] Legacy settings backed up to ${backupPath} and cleaned up.`)
    } catch (error) {
      console.warn('[ElectronAppSettingsMigration] Failed to backup/cleanup legacy settings file:', error)
    }
  }

  run(): void {
    // Detect whether target stores already existed before Store() applies defaults.
    // If a target file does not exist yet, we should migrate from legacy only.
    const backendStorePath = this.getStoreFilePath(BACKEND_SETTINGS_STORE_NAME)
    const uiStorePath = this.getStoreFilePath(UI_SETTINGS_STORE_NAME)
    const legacyStorePath = this.getStoreFilePath(LEGACY_SETTINGS_STORE_NAME)
    const hasBackendStore = fs.existsSync(backendStorePath)
    const hasUiStore = fs.existsSync(uiStorePath)
    const hadLegacyStore = fs.existsSync(legacyStorePath)
    const legacyRaw = this.readLegacyRaw(legacyStorePath)

    // Opened first: it throws on a UI settings file that does not parse, and a start that stops there must not have
    // copied the backend file (each later start would copy it again).
    const uiStore = new Store<UiSettings>({
      defaults: DEFAULT_UI_SETTINGS,
      name: UI_SETTINGS_STORE_NAME
    })

    // The store file is rewritten below in the current schema (and conf already rewrites it when it is constructed
    // with defaults): keep the file an older version wrote, once, byte for byte. A file that cannot be parsed is not
    // copied: constructing the store throws on it and leaves it as it is, and startup stops.
    if (hasBackendStore) {
      backupSettingsFileBeforeUpgrade(
        backendStorePath,
        this.readStoredSettings(backendStorePath),
        BACKEND_SETTINGS_SCHEMA_VERSION
      )
    }

    const backendStore = new Store<BackendSettings>({
      defaults: DEFAULT_BACKEND_SETTINGS,
      name: BACKEND_SETTINGS_STORE_NAME
    })

    const backendRaw = hasBackendStore ? (backendStore.store as unknown) : undefined
    const uiRaw = hasUiStore ? (uiStore.store as unknown) : undefined
    backendStore.store = migrateBackendSettings(backendRaw, legacyRaw) as any
    uiStore.store = migrateUiSettings(uiRaw, legacyRaw) as any

    if (hadLegacyStore) {
      this.backupAndCleanupLegacy(legacyStorePath)
    }
  }
}
