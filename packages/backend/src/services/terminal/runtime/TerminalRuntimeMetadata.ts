import type { TerminalSystemInfo, TerminalTab } from '../../../types'
import type { TerminalFilesystemAccess } from '../filesystem/TerminalFilesystemAccess'
import type { TerminalBackendRegistry } from './TerminalBackendRegistry'
import type { TerminalEventPublisher } from './TerminalEventPublisher'
import { inferRemoteOsFromSystemInfo } from './terminalIdentity'
import type { TerminalRegistry } from './TerminalRegistry'
import type {
  TerminalMetadataAccessOptions,
  TerminalRuntimeGuard,
} from './terminalRuntimeTypes'

type RemoteOs = 'unix' | 'windows'

/** Where one hydration reads from, and how it proves it may still write. */
interface MetadataSource {
  readonly terminal: TerminalTab
  readonly ptyId: string
  readRemoteOs: (operation: string) => RemoteOs | undefined
  readSystemInfo: () => Promise<TerminalSystemInfo | undefined>
  assertCurrent: (operation: string) => void
}

/** Working directory, home, OS, and system information of a terminal's host. */
export class TerminalRuntimeMetadata {
  constructor(
    private readonly terminals: TerminalRegistry,
    private readonly backends: TerminalBackendRegistry,
    private readonly filesystem: TerminalFilesystemAccess,
    private readonly events: TerminalEventPublisher
  ) {}

  /**
   * Copy what the backend has learned onto the tab, and look up the system
   * information once. Returns true when the tab changed and must be published.
   */
  hydrate(terminalId: string): boolean {
    const terminal = this.terminals.get(terminalId)
    if (!terminal) return false
    const backend = this.backends.get(terminal.type)
    const { ptyId } = terminal
    return this.hydrateFrom({
      terminal,
      ptyId,
      readRemoteOs: () => backend.getRemoteOs(ptyId),
      readSystemInfo: async () => await backend.getSystemInfo(ptyId),
      assertCurrent: () => {},
    })
  }

  /** The same for a filesystem operation, which fails when its lease is lost. */
  hydrateLeased(terminalId: string, guard: TerminalRuntimeGuard): boolean {
    const runtime = this.filesystem.acquire(
      terminalId,
      guard,
      'filesystem runtime metadata hydration'
    )
    const { terminal, backend, runtimeGuard } = runtime
    const ptyId = runtimeGuard.expectedPtyId
    return this.hydrateFrom({
      terminal,
      ptyId,
      readRemoteOs: (operation) =>
        this.filesystem.readMetadata(
          runtime,
          `filesystem ${operation}`,
          () => backend.getRemoteOs(ptyId)
        ),
      readSystemInfo: () =>
        this.filesystem.dispatch({
          guard: runtimeGuard,
          operation: 'filesystem system-information read',
          mutation: false,
          dispatch: () => backend.getSystemInfo(ptyId)
        }),
      assertCurrent: (operation) => {
        this.filesystem.assertRuntimeGuard(
          runtimeGuard,
          `filesystem ${operation}`
        )
      },
    })
  }

  getCwd(
    terminalId: string,
    guard?: TerminalRuntimeGuard,
    options?: TerminalMetadataAccessOptions
  ): string | undefined {
    if (options?.filesystem) {
      const runtime = this.filesystem.acquire(
        terminalId,
        guard,
        'filesystem working-directory read'
      )
      return this.filesystem.readMetadata(
        runtime,
        'filesystem working-directory read',
        () => runtime.backend.getCwd(runtime.runtimeGuard.expectedPtyId)
      )
    }

    const terminal = this.findTerminal(terminalId, guard)
    if (!terminal) return undefined
    if (guard) this.terminals.assertRuntimeGuard(guard, 'working-directory read')
    const backend = this.backends.get(terminal.type)
    const cwd = backend.getCwd(guard?.expectedPtyId ?? terminal.ptyId)
    if (guard) this.terminals.assertRuntimeGuard(guard, 'working-directory read')
    return cwd
  }

  async getHomeDir(
    terminalId: string,
    guard?: TerminalRuntimeGuard,
    options?: TerminalMetadataAccessOptions
  ): Promise<string | undefined> {
    if (options?.filesystem) {
      const runtime = this.filesystem.acquire(
        terminalId,
        guard,
        'filesystem home-directory read'
      )
      return await this.filesystem.dispatch({
        guard: runtime.runtimeGuard,
        operation: 'filesystem home-directory read',
        mutation: false,
        dispatch: () =>
          runtime.backend.getHomeDir(runtime.runtimeGuard.expectedPtyId)
      })
    }

    const terminal = this.findTerminal(terminalId, guard)
    if (!terminal) return undefined
    if (guard) this.terminals.assertRuntimeGuard(guard, 'home-directory read')
    const backend = this.backends.get(terminal.type)
    const homeDir = await backend.getHomeDir(
      guard?.expectedPtyId ?? terminal.ptyId
    )
    if (guard) this.terminals.assertRuntimeGuard(guard, 'home-directory read')
    return homeDir
  }

  getRemoteOs(
    terminalId: string,
    guard?: TerminalRuntimeGuard,
    options?: TerminalMetadataAccessOptions
  ): RemoteOs | undefined {
    if (options?.filesystem) {
      const runtime = this.filesystem.acquire(
        terminalId,
        guard,
        'filesystem remote OS read'
      )
      const osType = runtime.terminal.remoteOs
        ?? this.filesystem.readMetadata(
          runtime,
          'filesystem remote OS read',
          () => runtime.backend.getRemoteOs(runtime.runtimeGuard.expectedPtyId)
        )
      if (osType) {
        this.filesystem.assertRuntimeGuard(
          runtime.runtimeGuard,
          'filesystem remote OS metadata commit'
        )
        runtime.terminal.remoteOs = osType
      }
      return osType
    }

    const terminal = this.findTerminal(terminalId, guard)
    if (!terminal) return undefined
    if (guard) this.terminals.assertRuntimeGuard(guard, 'remote OS read')
    if (terminal.remoteOs) return terminal.remoteOs
    const backend = this.backends.get(terminal.type)
    const osType = backend.getRemoteOs(guard?.expectedPtyId ?? terminal.ptyId)
    if (guard) this.terminals.assertRuntimeGuard(guard, 'remote OS read')
    if (osType) {
      terminal.remoteOs = osType
    }
    return osType
  }

  /** Hand a directory that the shell itself reported to the backend. */
  applyShellDirectories(
    terminal: TerminalTab,
    directories: { cwd?: string; homeDir?: string }
  ): void {
    const { cwd, homeDir } = directories
    this.backends.get(terminal.type).applyCommandProtocolMetadata?.(
      terminal.ptyId,
      {
        ...(cwd !== undefined ? { cwd } : {}),
        ...(homeDir !== undefined ? { homeDir } : {}),
      }
    )
  }

  private findTerminal(
    terminalId: string,
    guard: TerminalRuntimeGuard | undefined
  ): TerminalTab | undefined {
    return guard
      ? this.terminals.getOrThrow(terminalId, guard)
      : this.terminals.get(terminalId)
  }

  private hydrateFrom(source: MetadataSource): boolean {
    const { terminal } = source
    let changed = false
    const remoteOs =
      source.readRemoteOs('runtime OS metadata read') ??
      inferRemoteOsFromSystemInfo(terminal.systemInfo)
    if (remoteOs && terminal.remoteOs !== remoteOs) {
      source.assertCurrent('runtime OS metadata commit')
      terminal.remoteOs = remoteOs
      changed = true
    }

    if (!terminal.systemInfo) {
      this.discoverSystemInfo(source)
    }
    return changed
  }

  private discoverSystemInfo(source: MetadataSource): void {
    const { terminal } = source
    const runtimeGeneration =
      this.terminals.getRuntimeGeneration(terminal.id) ?? 0
    void source.readSystemInfo().then((info) => {
      if (!info) return

      source.assertCurrent('system-information metadata commit')
      const latest = this.terminals.get(terminal.id)
      if (
        !latest ||
        latest !== terminal ||
        latest.ptyId !== source.ptyId ||
        this.terminals.getRuntimeGeneration(terminal.id) !== runtimeGeneration
      ) return

      const backendRemoteOs = source.readRemoteOs('runtime OS metadata refresh')
      const remoteOs =
        latest.remoteOs ??
        backendRemoteOs ??
        inferRemoteOsFromSystemInfo(info)
      source.assertCurrent('runtime metadata commit')

      let changed = false
      if (!latest.systemInfo) {
        latest.systemInfo = info
        changed = true
      }
      if (remoteOs && latest.remoteOs !== remoteOs) {
        latest.remoteOs = remoteOs
        changed = true
      }

      if (changed) {
        this.events.publishTabsChanged()
      }
    }).catch(() => {
      // Runtime metadata discovery is best-effort; guarded commits above
      // prevent a stale read from mutating a replacement runtime.
    })
  }
}
