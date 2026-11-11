import fs from 'node:fs'
import path from 'node:path'
import { isObject } from './objectMerge'

/**
 * Keeping the user's settings file when a settings store upgrades or cannot read it. Used by the headless settings
 * store (NodeSettingsService) and by the desktop startup migration (ElectronAppSettingsMigration), which both write
 * the upgraded settings back over the file they read.
 */

/**
 * A free backup name next to `filePath`: `<name>.backup-YYYYMMDD-HHMMSS[-n]<ext>`, local time, the naming the
 * history store uses for its backups.
 */
export function buildSettingsBackupPath(filePath: string, now: Date = new Date()): string {
  const ext = path.extname(filePath)
  const base = filePath.slice(0, filePath.length - ext.length)
  const pad = (value: number): string => String(value).padStart(2, '0')
  const day = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`
  const time = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  const stamp = `${day}-${time}`
  let candidate = `${base}.backup-${stamp}${ext}`
  let suffix = 1
  while (fs.existsSync(candidate)) {
    candidate = `${base}.backup-${stamp}-${suffix}${ext}`
    suffix += 1
  }
  return candidate
}

/**
 * The schema version stored settings declare; 0 when they declare none (settings from before versioning, or not
 * settings).
 */
export function storedSettingsSchemaVersion(raw: unknown): number {
  return isObject(raw) && typeof raw.schemaVersion === 'number' ? raw.schemaVersion : 0
}

/**
 * Copies the settings file next to itself before it is first written in schema `targetVersion`, so the user can go
 * back to the file an older version wrote. Only when the stored settings (`storedRaw`, as parsed from the file) have
 * a lower schema version: once the upgraded file is written this never copies again. `storedRaw` undefined (a file
 * that could not be parsed) is never copied: no store writes over such a file (the headless store moves it aside,
 * the desktop store refuses it), and a copy on every start that keeps failing would only pile up. Returns the backup
 * path, or undefined when no copy was needed or the copy failed. A failed copy is only logged: the upgrade itself
 * keeps every setting, so it goes ahead.
 */
export function backupSettingsFileBeforeUpgrade(
  filePath: string,
  storedRaw: unknown,
  targetVersion: number
): string | undefined {
  if (storedRaw === undefined || storedSettingsSchemaVersion(storedRaw) >= targetVersion) return undefined
  try {
    if (!fs.existsSync(filePath)) return undefined
    const backupPath = buildSettingsBackupPath(filePath)
    fs.copyFileSync(filePath, backupPath, fs.constants.COPYFILE_EXCL)
    console.log(
      `[settings] Saved a copy of the settings before upgrading them to schema ${targetVersion}: ${backupPath}`
    )
    return backupPath
  } catch (error) {
    console.warn(
      '[settings] Could not save a copy of the settings before upgrading them; upgrading anyway:',
      error instanceof Error ? error.message : String(error)
    )
    return undefined
  }
}

/**
 * Moves a settings file that cannot be read or upgraded to a backup name, so that the defaults written next never
 * replace it. Returns the backup path. Throws when the file cannot be moved: the caller must then not write over it.
 */
export function moveUnreadableSettingsFile(filePath: string): string {
  const backupPath = buildSettingsBackupPath(filePath)
  try {
    fs.renameSync(filePath, backupPath)
  } catch (error) {
    const failure: Error & { cause?: unknown } = new Error(
      `The settings file ${filePath} cannot be read, and it could not be moved aside to ${backupPath}; ` +
        'it is left as it is and nothing is written over it.'
    )
    failure.cause = error
    throw failure
  }
  return backupPath
}
