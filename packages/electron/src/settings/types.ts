import type { PanelTabDisplayModePreference } from '@gyshell/shared'

export type AppLanguage = 'en' | 'zh-CN'

/** How terminal tabs are shown: the native terminal, or command blocks. */
export type TerminalViewMode = 'classic' | 'block'

export interface TerminalUiSettings {
  fontSize: number
  lineHeight: number
  scrollback: number
  saveHistory: boolean
  viewMode: TerminalViewMode
  cursorStyle: 'block' | 'underline' | 'bar'
  cursorBlink: boolean
  copyOnSelect: boolean
  rightClickToPaste: boolean
  commandDraftShortcut: string
}

export interface PanelTabsUiSettings {
  displayMode: PanelTabDisplayModePreference
}

export interface CommandDraftUiSettings {
  profileId: string
}

export type ChatDisplayMode = 'classic' | 'seamless'

/** Whether http(s) images embedded in chat replies load: on click, always, or never. */
export type ChatRemoteImagesPolicy = 'ask' | 'always' | 'never'

export interface ChatUiSettings {
  displayMode: ChatDisplayMode
  remoteImages: ChatRemoteImagesPolicy
}

/**
 * How a plain open (file panel double-click, chat file link click) opens a file:
 * GyShell's editor when it can show the file, otherwise the OS default app;
 * always the OS default app; or always GyShell's editor.
 */
export type FileOpenAction = 'preferInternal' | 'system' | 'internal'

export interface FilesUiSettings {
  openAction: FileOpenAction
}

export interface RuntimeUiSettings {
  preventSleepWhileRunning?: boolean
}

/** The versions the user was asked about, and answered "not now". */
export interface GyllSkillOffer {
  appVersion: string
  skillVersion: string
}

export interface UiSettings {
  uiSchemaVersion: 1
  language: AppLanguage
  themeId: string
  terminal: TerminalUiSettings
  panelTabs: PanelTabsUiSettings
  commandDraft: CommandDraftUiSettings
  chat: ChatUiSettings
  files: FilesUiSettings
  runtime?: RuntimeUiSettings
  monitorEnabledSources?: string[]
  macosFullDiskAccessPromptedVersion?: string
  macosFullDiskAccessCheckedInstallation?: string
  gyllSkillOffer?: GyllSkillOffer
}
