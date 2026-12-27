import {
  getTerminalConnectionCapabilities,
  getTerminalConnectionTypeDefinition,
  type TerminalConnectionCapabilities,
  type TerminalConnectionIconKind,
  withoutRoute,
} from '@gyshell/shared'
import type { TerminalConfig } from './ipcTypes'

export interface TerminalConnectionRef {
  type: string
  entryId?: string
}

export const resolveTerminalConnectionCapabilities = (
  config: Pick<TerminalConfig, 'type'> | { type: string },
): TerminalConnectionCapabilities =>
  getTerminalConnectionCapabilities(config.type)

export const supportsFilesystemForTerminalConfig = (
  config: Pick<TerminalConfig, 'type'> | { type: string },
): boolean => resolveTerminalConnectionCapabilities(config).supportsFilesystem

export const getTerminalConnectionIconKind = (
  type: string,
): TerminalConnectionIconKind =>
  getTerminalConnectionTypeDefinition(type).iconKind

export const canReconnectTerminalRuntime = (
  config: Pick<TerminalConfig, 'type'> | { type: string },
  runtimeState: unknown,
): boolean => config.type === 'ssh' && runtimeState === 'exited'

export const resolveTerminalRuntimeIndicatorState = (
  type: string,
  runtimeState: 'initializing' | 'ready' | 'exited',
): 'initializing' | 'ready' | 'exited' | 'inactive' => {
  const iconKind = getTerminalConnectionIconKind(type)
  if (iconKind === 'remote') {
    return runtimeState === 'ready' ? 'ready' : 'inactive'
  }
  return runtimeState
}

const DEFAULT_SSH_PORT = 22

/**
 * Where an SSH tab connects to, as `user@host`, with the port when it is not the usual one. A tab this window opened
 * has it in its config; one restored from an earlier run, or opened elsewhere, only in the identity the backend
 * reports (resolveSshServerIdentity).
 */
export const describeTerminalAddress = (tab: {
  config: Pick<TerminalConfig, 'type'>
  monitorIdentity?: string
}): string | null => {
  const config = tab.config as { type: string; host?: unknown; username?: unknown; port?: unknown }
  if (config.type !== 'ssh') return null
  const reported = /^ssh:\/\/(.*)@(.+):(\d+)$/.exec(withoutRoute(tab.monitorIdentity ?? ''))
  const host = String(config.host || reported?.[2] || '').trim()
  if (!host) return null
  const username = String(config.username || reported?.[1] || '').trim()
  const port = Number(config.host ? config.port : reported?.[3]) || DEFAULT_SSH_PORT
  return `${username ? `${username}@` : ''}${host}${port === DEFAULT_SSH_PORT ? '' : `:${port}`}`
}
