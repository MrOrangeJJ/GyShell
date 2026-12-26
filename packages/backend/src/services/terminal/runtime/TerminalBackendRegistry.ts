import os from 'os'
import {
  isTerminalFileSystemBackend,
  type ConnectionType,
  type TerminalBackend,
  type TerminalCommandShellFamily,
  type TerminalConfig,
  type TerminalFileSystemBackend,
  type TerminalTab,
} from '../../../types'

/** Backend lookup, and the questions only a backend can answer about a tab. */
export class TerminalBackendRegistry {
  private readonly backends = new Map<ConnectionType, TerminalBackend>()

  set(type: ConnectionType, backend: TerminalBackend): void {
    this.backends.set(type, backend)
  }

  find(type: ConnectionType): TerminalBackend | undefined {
    return this.backends.get(type)
  }

  get(type: ConnectionType): TerminalBackend {
    const backend = this.backends.get(type)
    if (!backend) {
      throw new Error(`No backend found for connection type: ${type}`)
    }
    return backend
  }

  /** Before the process exits. See `close` of the backend. */
  async closeAll(): Promise<void> {
    await Promise.all(
      [...this.backends.values()].map((backend) => backend.close?.()),
    )
  }

  getFileSystemBackend(
    terminal: TerminalTab,
  ): TerminalBackend & TerminalFileSystemBackend {
    if (terminal.capabilities?.supportsFilesystem !== true) {
      throw new Error(
        `Connection type ${terminal.type} does not support filesystem operations.`,
      )
    }
    const backend = this.get(terminal.type)
    if (!isTerminalFileSystemBackend(backend)) {
      throw new Error(
        `Connection type ${terminal.type} does not support filesystem operations.`,
      )
    }
    return backend
  }

  usesPowerShellSidecar(terminal: TerminalTab | undefined): boolean {
    if (!terminal) return false
    return (
      this.get(terminal.type).getCommandTrackingMode?.(
        terminal.ptyId
      ) === 'windows-powershell-sidecar'
    )
  }

  getCommandShellFamily(
    terminal: TerminalTab | undefined
  ): TerminalCommandShellFamily | undefined {
    if (!terminal) return undefined
    const declaredFamily = this.get(
      terminal.type
    ).getCommandShellFamily?.(terminal.ptyId)
    if (declaredFamily) return declaredFamily
    if (this.usesPowerShellSidecar(terminal)) return 'powershell'
    if (terminal.remoteOs === 'windows') return 'powershell'
    if (terminal.remoteOs === 'unix') return 'unix'
    return undefined
  }

  /**
   * Command lifecycle behavior follows the interactive shell protocol, not
   * the filesystem host. PowerShell Core on macOS/Linux keeps Unix path
   * semantics while using the same prompt-file sidecar as Windows.
   */
  usesPowerShellCommandLifecycle(terminal: TerminalTab | undefined): boolean {
    return this.getCommandShellFamily(terminal) === 'powershell'
  }

  needsInitializationSilence(config: TerminalConfig, ptyId: string): boolean {
    if (config.type === 'ssh') return true
    if (config.type !== 'local') return false
    const backend = this.get(config.type)
    const declaredFamily = backend.getCommandShellFamily?.(ptyId)
    if (declaredFamily) return declaredFamily === 'powershell'
    if (
      backend.getCommandTrackingMode?.(ptyId) ===
      'windows-powershell-sidecar'
    ) return true
    if (typeof backend.getCommandShellFamily === 'function') return false
    return (
      os.platform() === 'win32'
    )
  }

  /** True when the backend draws with absolute rows of its own viewport (ConPTY). */
  usesPseudoconsoleViewport(terminal: TerminalTab): boolean {
    if (terminal.type !== 'local') return false
    const backend = this.get(terminal.type)
    return (
      typeof backend.requestRepaint === 'function' &&
      backend.usesPseudoconsoleViewport?.(terminal.ptyId) === true
    )
  }
}
