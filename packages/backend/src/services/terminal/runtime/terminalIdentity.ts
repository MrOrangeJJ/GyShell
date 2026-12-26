import {
  isLocalConnectionConfig,
  isSshConnectionConfig,
  type TerminalConfig,
  type TerminalTab,
} from '../../../types'
import type { TerminalRenderMetadata } from './terminalRuntimeTypes'

const LOCAL_MACHINE_IDENTITY = 'local://default'

const resolveSshAccountIdentity = (
  config: TerminalConfig | undefined
): string | null => {
  if (!config || !isSshConnectionConfig(config)) {
    return null
  }
  const host = String(config.host || '').trim().toLowerCase()
  if (!host) {
    return null
  }
  const port = Number.isFinite(config.port) && config.port > 0 ? Math.floor(config.port) : 22
  const username = String(config.username || '').trim().toLowerCase()
  return `ssh://${username}@${host}:${port}`
}

const isLoopbackHost = (host: string): boolean => {
  const normalized = host.replace(/^\[|\]$/g, '')
  return (
    normalized === 'localhost' ||
    normalized === '127.0.0.1' ||
    normalized === '::1'
  )
}

/** Two tabs with the same identity see the same files. */
export const resolveFileSystemIdentity = (
  terminal: TerminalTab,
  config: TerminalConfig | undefined
): string | null => {
  if (!terminal.capabilities.supportsFilesystem) return null
  if (terminal.type === 'local') return LOCAL_MACHINE_IDENTITY
  return resolveSshAccountIdentity(config)
}

/** Two tabs with the same identity share one resource monitor. */
export const resolveMonitorIdentity = (
  terminal: TerminalTab,
  config: TerminalConfig | undefined
): string | null => {
  if (!terminal.capabilities.supportsMonitor) return null
  if (terminal.type === 'local') return LOCAL_MACHINE_IDENTITY
  return resolveSshAccountIdentity(config)
}

/** Two tabs with the same identity are on one machine, whatever the account. */
export const resolveTransferMachineIdentity = (
  terminal: TerminalTab | undefined,
  config: TerminalConfig | undefined
): string | null => {
  if (!terminal || !config) {
    return null
  }
  if (!terminal.capabilities?.supportsFilesystem) {
    return null
  }
  if (isLocalConnectionConfig(config)) {
    return LOCAL_MACHINE_IDENTITY
  }
  if (isSshConnectionConfig(config)) {
    const host = config.host.trim().toLowerCase()
    if (isLoopbackHost(host)) {
      return LOCAL_MACHINE_IDENTITY
    }
    return `ssh://${host}:${config.port || 22}`
  }
  return `${config.type}:${terminal.id}`
}

export const inferRemoteOsFromSystemInfo = (
  systemInfo?: TerminalTab['systemInfo']
): 'unix' | 'windows' | undefined => {
  if (!systemInfo) return undefined

  const platform = String(systemInfo.platform || '').trim().toLowerCase()
  if (platform === 'win32' || platform === 'windows') {
    return 'windows'
  }
  if (platform === 'linux' || platform === 'darwin' || platform === 'unix') {
    return 'unix'
  }

  const osName = String(systemInfo.os || '').trim().toLowerCase()
  if (osName.includes('windows')) {
    return 'windows'
  }
  if (osName) {
    return 'unix'
  }

  return undefined
}

export const buildRenderMetadata = (
  terminal: TerminalTab | undefined
): TerminalRenderMetadata => {
  const remoteOs =
    terminal?.remoteOs ?? inferRemoteOsFromSystemInfo(terminal?.systemInfo)
  return {
    remoteOs,
    windowsRelease:
      remoteOs === 'windows' ? terminal?.systemInfo?.release : undefined
  }
}
