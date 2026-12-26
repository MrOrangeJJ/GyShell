import type { ConnectionType, TerminalTab } from '../../../types'
import { resolveMonitorIdentity } from './terminalIdentity'
import type { TerminalRegistry } from './TerminalRegistry'

export type RawEventPublisher = (channel: string, data: unknown) => void

type TerminalTabSnapshot = {
  id: string
  title: string
  type: ConnectionType
  cols: number
  rows: number
  runtimeState?: 'initializing' | 'ready' | 'exited'
  lastExitCode?: number
  remoteOs?: 'unix' | 'windows'
  systemInfo?: TerminalTab['systemInfo']
  connectionStatus?: TerminalTab['connectionStatus']
  monitorIdentity?: string
}

/** The one way terminal events reach renderers and gateway clients. */
export class TerminalEventPublisher {
  private rawEventPublisher: RawEventPublisher | null = null

  constructor(private readonly terminals: TerminalRegistry) {}

  setRawEventPublisher(publisher: RawEventPublisher): void {
    this.rawEventPublisher = publisher
  }

  /** Returns false when the event could not be handed over. Never throws. */
  send(channel: string, data: unknown): boolean {
    if (!this.rawEventPublisher) {
      console.warn(`[TerminalService] Missing rawEventPublisher, dropped event: ${channel}`)
      return false
    }
    try {
      this.rawEventPublisher(channel, data)
      return true
    } catch (error) {
      console.warn(
        `[TerminalService] raw event publisher failed for ${channel}:`,
        error
      )
      return false
    }
  }

  publishTabsChanged(): void {
    this.send('terminal:tabs', {
      terminals: this.listTabSnapshots()
    })
  }

  private listTabSnapshots(): TerminalTabSnapshot[] {
    return this.terminals.list().map((terminal) => ({
      id: terminal.id,
      title: terminal.title,
      type: terminal.type,
      cols: terminal.cols,
      rows: terminal.rows,
      runtimeState: terminal.runtimeState,
      lastExitCode: terminal.lastExitCode,
      remoteOs: terminal.remoteOs,
      systemInfo: terminal.systemInfo,
      ...(terminal.connectionStatus
        ? { connectionStatus: terminal.connectionStatus }
        : {}),
      monitorIdentity:
        resolveMonitorIdentity(terminal, this.terminals.getConfig(terminal.id)) ??
        undefined
    }))
  }
}
