import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type {
  FileStatInfo,
  FileSystemEntry,
  TerminalBackend,
  TerminalCommandShellFamily,
  TerminalConfig,
  TerminalSystemInfo,
} from '../../types'
import { TerminalService } from '../TerminalService'
import { TerminalStateStore } from './TerminalStateStore'
import { TerminalPersistenceStore } from './TerminalPersistenceStore'
import { createAutoTerminalConfig } from './terminalConnectionSupport'

const assertCondition = (condition: unknown, message: string): void => {
  if (!condition) {
    throw new Error(message)
  }
}

const assertEqual = <T>(actual: T, expected: T, message: string): void => {
  if (actual !== expected) {
    throw new Error(`${message}. expected=${String(expected)} actual=${String(actual)}`)
  }
}

const assertRejects = async (
  action: Promise<unknown>,
  expectedMessage: RegExp,
  message: string,
): Promise<void> => {
  try {
    await action
    throw new Error(`${message}. expected promise rejection`)
  } catch (error) {
    const actualMessage =
      error instanceof Error ? error.message : String(error)
    if (!expectedMessage.test(actualMessage)) {
      throw new Error(
        `${message}. expected=${String(expectedMessage)} actual=${actualMessage}`
      )
    }
  }
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms)
  })

const waitUntil = async (
  predicate: () => boolean,
  message: string,
  timeoutMs = 2_000
): Promise<void> => {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    if (predicate()) return
    await sleep(0)
  }
  throw new Error(message)
}

type FakeSession = {
  id: string
  cwd: string
  dataCallbacks: Array<(data: string) => void>
  exitCallbacks: Array<(code: number) => void>
}

class FakeTerminalBackend implements TerminalBackend {
  private readonly sessions = new Map<string, FakeSession>()
  private readonly spawnFailures = new Set<string>()
  private readonly remoteOsByPtyId = new Map<string, 'unix' | 'windows' | undefined>()
  private readonly systemInfoByPtyId = new Map<string, TerminalSystemInfo | undefined>()
  private readonly delayedSystemInfoPtyIds = new Set<string>()
  private readonly delayedSystemInfoResolversByPtyId = new Map<
    string,
    Array<(info: TerminalSystemInfo | undefined) => void>
  >()
  private readonly initializationStateByPtyId = new Map<
    string,
    'initializing' | 'ready' | 'failed'
  >()
  private readonly homeDirByPtyId = new Map<string, string>()
  private readonly refreshCallbacksByPtyId = new Map<string, () => Promise<void> | void>()
  private readonly listDirectoryCalls: Array<{ ptyId: string; dirPath: string }> = []
  private readonly spawnConfigs: TerminalConfig[] = []
  private readonly resizeCalls: Array<{ ptyId: string; cols: number; rows: number }> = []
  private readonly writeCalls: Array<{ ptyId: string; data: string }> = []
  private readonly killCalls: string[] = []
  private readonly commandShellFamilyByPtyId = new Map<
    string,
    TerminalCommandShellFamily
  >()
  private readonly deferredSpawnResolvers: Array<() => void> = []
  private deferredSpawnCount = 0
  private spawnDelayMs = 0
  private emitExitOnKill = true
  private throwOnKill = false
  private synchronousExitCodeOnNextRegistration: number | undefined

  private getPtyIdForTerminalId(terminalId: string): string {
    return `pty-${terminalId}`
  }

  private createDefaultSystemInfo(
    remoteOs: 'unix' | 'windows',
    isRemote: boolean
  ): TerminalSystemInfo {
    if (remoteOs === 'windows') {
      return {
        os: 'Windows',
        platform: 'win32',
        release: '10.0.19045',
        arch: 'x64',
        hostname: 'test-win',
        isRemote,
        shell: 'powershell.exe'
      }
    }

    return {
      os: 'unix',
      platform: 'linux',
      release: 'test',
      arch: 'x64',
      hostname: 'test',
      isRemote
    }
  }

  setRemoteOsForTerminalId(terminalId: string, remoteOs: 'unix' | 'windows' | undefined): void {
    this.remoteOsByPtyId.set(this.getPtyIdForTerminalId(terminalId), remoteOs)
  }

  setSystemInfoForTerminalId(terminalId: string, systemInfo: TerminalSystemInfo | undefined): void {
    this.systemInfoByPtyId.set(this.getPtyIdForTerminalId(terminalId), systemInfo)
  }

  delaySystemInfoForTerminalId(terminalId: string): void {
    this.delayedSystemInfoPtyIds.add(this.getPtyIdForTerminalId(terminalId))
  }

  resolveNextSystemInfoForTerminalId(
    terminalId: string,
    systemInfo: TerminalSystemInfo | undefined
  ): void {
    const ptyId = this.getPtyIdForTerminalId(terminalId)
    const resolvers = this.delayedSystemInfoResolversByPtyId.get(ptyId)
    const resolve = resolvers?.shift()
    if (!resolve) {
      throw new Error(`No delayed system-info request for ${terminalId}`)
    }
    resolve(systemInfo)
  }

  setCwdForTerminalId(terminalId: string, cwd: string): void {
    const session = this.sessions.get(this.getPtyIdForTerminalId(terminalId))
    if (session) {
      session.cwd = cwd
    }
  }

  setHomeDirForTerminalId(terminalId: string, homeDir: string): void {
    this.homeDirByPtyId.set(this.getPtyIdForTerminalId(terminalId), homeDir)
  }

  setRefreshSessionStateForTerminalId(
    terminalId: string,
    callback: () => Promise<void> | void
  ): void {
    this.refreshCallbacksByPtyId.set(this.getPtyIdForTerminalId(terminalId), callback)
  }

  getLastListDirectoryCall(): { ptyId: string; dirPath: string } | undefined {
    return this.listDirectoryCalls[this.listDirectoryCalls.length - 1]
  }

  getLastSpawnConfig(): TerminalConfig | undefined {
    return this.spawnConfigs[this.spawnConfigs.length - 1]
  }

  getSpawnConfigs(): TerminalConfig[] {
    return this.spawnConfigs.slice()
  }

  getResizeCalls(): Array<{ ptyId: string; cols: number; rows: number }> {
    return this.resizeCalls.slice()
  }

  getWriteCalls(): Array<{ ptyId: string; data: string }> {
    return this.writeCalls.slice()
  }

  getKillCalls(): string[] {
    return this.killCalls.slice()
  }

  hasSessionForTerminalId(terminalId: string): boolean {
    return this.sessions.has(this.getPtyIdForTerminalId(terminalId))
  }

  captureExitCallbacksForTerminalId(
    terminalId: string
  ): Array<(code: number) => void> {
    return [
      ...(this.sessions.get(this.getPtyIdForTerminalId(terminalId))
        ?.exitCallbacks ?? [])
    ]
  }

  emitSynchronousExitOnNextRegistration(code: number): void {
    this.synchronousExitCodeOnNextRegistration = code
  }

  deferNextSpawn(): void {
    this.deferredSpawnCount += 1
  }

  getPendingSpawnCount(): number {
    return this.deferredSpawnResolvers.length
  }

  releaseNextSpawn(): void {
    const resolve = this.deferredSpawnResolvers.shift()
    if (!resolve) {
      throw new Error('No deferred terminal spawn is pending')
    }
    resolve()
  }

  failSpawnForTerminalId(terminalId: string): void {
    this.spawnFailures.add(terminalId)
  }

  setSpawnDelayMs(delayMs: number): void {
    this.spawnDelayMs = Math.max(0, Math.floor(delayMs))
  }

  setCommandShellFamilyForTerminalId(
    terminalId: string,
    family: TerminalCommandShellFamily
  ): void {
    this.commandShellFamilyByPtyId.set(
      this.getPtyIdForTerminalId(terminalId),
      family
    )
  }

  setEmitExitOnKill(value: boolean): void {
    this.emitExitOnKill = value
  }

  setThrowOnKill(value: boolean): void {
    this.throwOnKill = value
  }

  setInitializationStateForTerminalId(
    terminalId: string,
    state: 'initializing' | 'ready' | 'failed'
  ): void {
    this.initializationStateByPtyId.set(
      this.getPtyIdForTerminalId(terminalId),
      state
    )
  }

  emitDataForTerminalId(terminalId: string, data: string): void {
    const session = this.sessions.get(`pty-${terminalId}`)
    if (!session) return
    session.dataCallbacks.forEach((callback) => callback(data))
  }

  pseudoconsole = false
  readonly repaintRequests: string[] = []

  usesPseudoconsoleViewport(): boolean {
    return this.pseudoconsole
  }

  requestRepaint(ptyId: string): boolean {
    if (!this.pseudoconsole) return false
    this.repaintRequests.push(ptyId)
    return true
  }

  private readonly statusCallbacksByPtyId = new Map<
    string,
    Array<(event: { level: 'info' | 'success' | 'warning' | 'error'; text: string }) => void>
  >()

  onStatus(
    ptyId: string,
    callback: (event: { level: 'info' | 'success' | 'warning' | 'error'; text: string }) => void,
  ): void {
    const callbacks = this.statusCallbacksByPtyId.get(ptyId) ?? []
    callbacks.push(callback)
    this.statusCallbacksByPtyId.set(ptyId, callbacks)
  }

  emitStatusForTerminalId(
    terminalId: string,
    level: 'info' | 'success' | 'warning' | 'error',
    text: string,
  ): void {
    for (const callback of this.statusCallbacksByPtyId.get(
      this.getPtyIdForTerminalId(terminalId),
    ) ?? []) {
      callback({ level, text })
    }
  }

  emitExitForTerminalId(terminalId: string, code: number): void {
    const ptyId = this.getPtyIdForTerminalId(terminalId)
    const session = this.sessions.get(ptyId)
    if (!session) return
    // A shell that ends right after its start is not started again: this one has lived for a while.
    const realNow = Date.now
    Date.now = () => realNow() + 10_000
    try {
      session.exitCallbacks.forEach((callback) => callback(code))
    } finally {
      Date.now = realNow
    }
    this.sessions.delete(ptyId)
    this.initializationStateByPtyId.delete(ptyId)
  }

  async spawn(config: TerminalConfig): Promise<string> {
    if (this.spawnFailures.has(config.id)) {
      throw new Error(`intentional spawn failure for ${config.id}`)
    }
    this.spawnConfigs.push(JSON.parse(JSON.stringify(config)) as TerminalConfig)
    if (this.deferredSpawnCount > 0) {
      this.deferredSpawnCount -= 1
      await new Promise<void>((resolve) => {
        this.deferredSpawnResolvers.push(resolve)
      })
    }
    if (this.spawnDelayMs > 0) {
      await sleep(this.spawnDelayMs)
    }
    const id = this.getPtyIdForTerminalId(config.id)
    this.sessions.set(id, {
      id,
      cwd: '/tmp',
      dataCallbacks: [],
      exitCallbacks: []
    })
    this.initializationStateByPtyId.set(id, 'initializing')
    if (!this.remoteOsByPtyId.has(id)) {
      this.remoteOsByPtyId.set(id, 'unix')
    }
    if (!this.systemInfoByPtyId.has(id)) {
      const remoteOs = this.remoteOsByPtyId.get(id) === 'windows' ? 'windows' : 'unix'
      this.systemInfoByPtyId.set(
        id,
        this.createDefaultSystemInfo(remoteOs, config.type === 'ssh')
      )
    }
    return id
  }

  write(ptyId: string, data: string): void {
    this.writeCalls.push({ ptyId, data })
  }

  resize(ptyId: string, cols: number, rows: number): void {
    this.resizeCalls.push({ ptyId, cols, rows })
  }

  kill(ptyId: string): void {
    this.killCalls.push(ptyId)
    if (this.throwOnKill) {
      throw new Error('simulated backend kill failure')
    }
    const session = this.sessions.get(ptyId)
    if (!session) return
    if (this.emitExitOnKill) {
      session.exitCallbacks.forEach((callback) => callback(0))
    }
    this.sessions.delete(ptyId)
    this.initializationStateByPtyId.delete(ptyId)
    this.remoteOsByPtyId.delete(ptyId)
    this.systemInfoByPtyId.delete(ptyId)
    this.homeDirByPtyId.delete(ptyId)
    this.refreshCallbacksByPtyId.delete(ptyId)
  }

  onData(ptyId: string, callback: (data: string) => void): void {
    const session = this.sessions.get(ptyId)
    if (!session) return
    session.dataCallbacks.push(callback)
  }

  onExit(ptyId: string, callback: (code: number) => void): void {
    const session = this.sessions.get(ptyId)
    if (!session) return
    session.exitCallbacks.push(callback)
    const synchronousExitCode = this.synchronousExitCodeOnNextRegistration
    if (synchronousExitCode === undefined) return
    this.synchronousExitCodeOnNextRegistration = undefined
    this.sessions.delete(ptyId)
    this.initializationStateByPtyId.delete(ptyId)
    callback(synchronousExitCode)
  }

  async readFile(_ptyId: string, _filePath: string): Promise<Buffer> {
    return Buffer.alloc(0)
  }

  async writeFile(_ptyId: string, _filePath: string, _content: string): Promise<void> {}

  async readFileChunk(
    _ptyId: string,
    _filePath: string,
    offset: number,
    _chunkSize: number,
    options?: { totalSizeHint?: number }
  ): Promise<{ chunk: Buffer; bytesRead: number; totalSize: number; nextOffset: number; eof: boolean }> {
    const totalSize = Number.isFinite(options?.totalSizeHint) && (options?.totalSizeHint || 0) >= 0
      ? Math.floor(options!.totalSizeHint as number)
      : 0
    return {
      chunk: Buffer.alloc(0),
      bytesRead: 0,
      totalSize,
      nextOffset: offset,
      eof: true
    }
  }

  async writeFileChunk(
    _ptyId: string,
    _filePath: string,
    offset: number,
    content: Buffer
  ): Promise<{ writtenBytes: number; nextOffset: number }> {
    return {
      writtenBytes: content.length,
      nextOffset: offset + content.length
    }
  }

  async writeFileBytes(_ptyId: string, _filePath: string, _content: Buffer): Promise<void> {}

  async listDirectory(ptyId: string, dirPath: string): Promise<FileSystemEntry[]> {
    this.listDirectoryCalls.push({ ptyId, dirPath })
    return []
  }

  async createDirectory(_ptyId: string, _dirPath: string): Promise<void> {}

  async createFile(_ptyId: string, _filePath: string): Promise<void> {}

  async deletePath(_ptyId: string, _targetPath: string, _options?: { recursive?: boolean }): Promise<void> {}

  async renamePath(_ptyId: string, _sourcePath: string, _targetPath: string): Promise<void> {}

  getCwd(ptyId: string): string | undefined {
    return this.sessions.get(ptyId)?.cwd || '/tmp'
  }

  async getHomeDir(ptyId: string): Promise<string | undefined> {
    return this.homeDirByPtyId.get(ptyId) || '/tmp'
  }

  getRemoteOs(_ptyId: string): 'unix' | 'windows' | undefined {
    return this.remoteOsByPtyId.get(_ptyId)
  }

  async getSystemInfo(_ptyId: string): Promise<TerminalSystemInfo | undefined> {
    if (this.delayedSystemInfoPtyIds.has(_ptyId)) {
      return await new Promise<TerminalSystemInfo | undefined>((resolve) => {
        const resolvers = this.delayedSystemInfoResolversByPtyId.get(_ptyId) ?? []
        resolvers.push(resolve)
        this.delayedSystemInfoResolversByPtyId.set(_ptyId, resolvers)
      })
    }
    return this.systemInfoByPtyId.get(_ptyId)
  }

  getInitializationState(
    ptyId: string
  ): 'initializing' | 'ready' | 'failed' | undefined {
    return this.initializationStateByPtyId.get(ptyId)
  }

  getCommandShellFamily(
    ptyId: string
  ): TerminalCommandShellFamily | undefined {
    return this.commandShellFamilyByPtyId.get(ptyId)
  }

  async refreshSessionState(ptyId: string): Promise<void> {
    const callback = this.refreshCallbacksByPtyId.get(ptyId)
    if (!callback) {
      return
    }
    await callback()
  }

  async statFile(_ptyId: string, _filePath: string): Promise<FileStatInfo> {
    return { exists: false, isDirectory: false }
  }
}

class FakeTerminalOnlyBackend implements TerminalBackend {
  private readonly sessions = new Map<string, FakeSession>()

  async spawn(config: TerminalConfig): Promise<string> {
    const id = `pty-${config.id}`
    this.sessions.set(id, {
      id,
      cwd: '/tmp',
      dataCallbacks: [],
      exitCallbacks: []
    })
    return id
  }

  write(_ptyId: string, _data: string): void {}

  resize(_ptyId: string, _cols: number, _rows: number): void {}

  kill(ptyId: string): void {
    const session = this.sessions.get(ptyId)
    if (!session) return
    session.exitCallbacks.forEach((callback) => callback(0))
    this.sessions.delete(ptyId)
  }

  onData(ptyId: string, callback: (data: string) => void): void {
    const session = this.sessions.get(ptyId)
    if (!session) return
    session.dataCallbacks.push(callback)
  }

  onExit(ptyId: string, callback: (code: number) => void): void {
    const session = this.sessions.get(ptyId)
    if (!session) return
    session.exitCallbacks.push(callback)
  }

  getCwd(_ptyId: string): string | undefined {
    return '/tmp'
  }

  async getHomeDir(_ptyId: string): Promise<string | undefined> {
    return '/tmp'
  }

  getRemoteOs(_ptyId: string): 'unix' | 'windows' | undefined {
    return 'unix'
  }

  async getSystemInfo(_ptyId: string): Promise<TerminalSystemInfo | undefined> {
    return {
      os: 'unix',
      platform: 'linux',
      release: 'test',
      arch: 'x64',
      hostname: 'test',
      isRemote: true
    }
  }
}

const createService = (
  stateFilePath: string,
  backend: FakeTerminalBackend,
  persistenceFilePath?: string,
): TerminalService => {
  const service = new TerminalService({
    terminalStateStore: new TerminalStateStore(stateFilePath),
    terminalPersistenceStore: persistenceFilePath
      ? new TerminalPersistenceStore(persistenceFilePath)
      : undefined,
  })
  ;(service as any).backends.set('local', backend)
  ;(service as any).backends.set('ssh', backend)
  service.setRawEventPublisher(() => {})
  return service
}

const countPendingCompletionCallbacks = (service: TerminalService): number =>
  Array.from((service as any).commandTasks.activeRuns.values() as Iterable<{ onFinished?: unknown }>)
    .filter((run) => run.onFinished !== undefined).length

const runCase = async (name: string, fn: () => Promise<void> | void): Promise<void> => {
  await fn()
  console.log(`PASS ${name}`)
}

const run = async (): Promise<void> => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gyshell-terminal-persist-extreme-'))
  const stateFilePath = path.join(tempDir, 'terminal-tabs-state.json')

  try {
    await runCase('state store filters invalid records and de-duplicates by terminal id', async () => {
      fs.writeFileSync(
        stateFilePath,
        JSON.stringify(
          {
            schemaVersion: 1,
            terminals: [
              {
                id: 'local-a',
                config: {
                  type: 'local',
                  id: 'local-a',
                  title: 'Local A',
                  cols: 80,
                  rows: 24
                }
              },
              {
                id: 'local-a',
                config: {
                  type: 'local',
                  id: 'local-a',
                  title: 'Duplicate',
                  cols: 90,
                  rows: 30
                }
              },
              {
                id: 'ssh-bad',
                config: {
                  type: 'ssh',
                  id: 'ssh-bad',
                  title: 'Broken SSH'
                }
              }
            ]
          },
          null,
          2
        ),
        'utf8'
      )

      const store = new TerminalStateStore(stateFilePath)
      const loaded = store.load()
      assertEqual(loaded.length, 1, 'only valid unique records should be loaded')
      assertEqual(loaded[0].id, 'local-a', 'first valid record should be kept')
    })

    await runCase('a visible output consumer can register before its terminal runtime exists', async () => {
      const backend = new FakeTerminalBackend()
      const service = createService(stateFilePath, backend)
      service.attachOutputConsumer('pre-attached-terminal', 'visible-consumer')
      await service.createTerminal({
        type: 'local',
        id: 'pre-attached-terminal',
        title: 'Pre-attached',
        cols: 80,
        rows: 24
      })

      const controller = (service as any).output.flowControllers.get(
        'pre-attached-terminal'
      )
      assertCondition(
        controller?.activeRendererConsumers?.has('visible-consumer'),
        'runtime registration must attach consumers that arrived before createTab'
      )
      service.kill('pre-attached-terminal')
    })

    await runCase('a retained visible output consumer follows a reused terminal id into its new runtime', async () => {
      const backend = new FakeTerminalBackend()
      const service = createService(stateFilePath, backend)
      const terminalId = 'reused-output-consumer'
      const consumerId = 'visible-consumer'
      const visibleEvents: Array<{
        terminalId: string
        outputSequence: number
        runtimeGeneration: number
      }> = []
      service.setRawEventPublisher((channel, payload) => {
        if (channel === 'terminal:data') {
          visibleEvents.push(payload as (typeof visibleEvents)[number])
        }
      })
      const config: TerminalConfig = {
        type: 'local',
        id: terminalId,
        title: 'Reused Output Consumer',
        cols: 80,
        rows: 24
      }

      service.attachOutputConsumer(terminalId, consumerId)
      await service.createTerminal(config)
      const firstController = (service as any).output.flowControllers.get(
        terminalId
      )
      assertCondition(
        firstController?.activeRendererConsumers?.has(consumerId),
        'first runtime should attach the retained visible consumer'
      )

      service.kill(terminalId)
      await service.createTerminal(config)
      const replacementController = (service as any).output.flowControllers.get(
        terminalId
      )
      assertCondition(
        replacementController !== firstController,
        'same-id recreation should install a new output controller'
      )
      assertCondition(
        replacementController?.activeRendererConsumers?.has(consumerId),
        'same-id recreation must preserve visible parser backpressure registration'
      )

      backend.emitDataForTerminalId(terminalId, 'replacement output')
      const replacementEvent = visibleEvents.find(
        (event) => event.terminalId === terminalId
      )
      assertCondition(
        replacementEvent,
        'replacement output should publish a visible parser sequence'
      )
      service.acknowledgeOutput(
        terminalId,
        consumerId,
        replacementEvent!.runtimeGeneration,
        replacementEvent!.outputSequence
      )
      assertEqual(
        await replacementController.waitForDrain(2_000),
        true,
        'replacement visible acknowledgement should release source credit'
      )

      service.detachOutputConsumer(terminalId, consumerId)
      service.kill(terminalId)
    })

    await runCase('output consumer attachment returns an atomic bounded-buffer snapshot', async () => {
      const backend = new FakeTerminalBackend()
      const service = createService(stateFilePath, backend)
      const visibleEvents: Array<{
        terminalId: string
        data: string
        offset: number
        outputSequence: number
        runtimeGeneration: number
      }> = []
      service.setRawEventPublisher((channel, payload) => {
        if (channel === 'terminal:data') {
          visibleEvents.push(payload as (typeof visibleEvents)[number])
        }
      })
      await service.createTerminal({
        type: 'local',
        id: 'atomic-output-snapshot',
        title: 'Atomic Output Snapshot',
        cols: 80,
        rows: 24
      })

      const initial = service.attachOutputConsumer(
        'atomic-output-snapshot',
        'visible-consumer'
      )
      const fullOutput = `${'a'.repeat(50_000)}${'b'.repeat(200_000)}`
      backend.emitDataForTerminalId('atomic-output-snapshot', fullOutput)
      const snapshot = service.attachOutputConsumer(
        'atomic-output-snapshot',
        'snapshot-observer'
      )

      assertEqual(initial.offset, 0, 'initial attachment should capture its exact empty baseline')
      assertEqual(visibleEvents.length, 1, 'the registered consumer should receive one full live frame')
      assertEqual(
        visibleEvents[0].data,
        fullOutput,
        'live delivery must retain the prefix that the bounded buffer later trims'
      )
      assertEqual(snapshot.offset, fullOutput.length, 'snapshot offset should be absolute')
      assertEqual(snapshot.data.length, 200_000, 'snapshot should expose the bounded retained tail')
      assertEqual(
        snapshot.data,
        fullOutput.slice(-200_000),
        'atomic snapshot and live frame must form reconstructable offset intervals'
      )
      service.detachOutputConsumer('atomic-output-snapshot', 'visible-consumer')
      service.detachOutputConsumer('atomic-output-snapshot', 'snapshot-observer')
      const drained = await (service as any).output.flowControllers
        .get('atomic-output-snapshot')
        .waitForDrain(2_000)
      assertEqual(drained, true, 'headless parser should drain before test teardown')
      service.kill('atomic-output-snapshot')
    })

    await runCase('terminal service persists created tabs and restores them on next startup', async () => {
      const backend1 = new FakeTerminalBackend()
      const service1 = createService(stateFilePath, backend1)
      await service1.createTerminal({
        type: 'local',
        id: 'local-restore-a',
        title: 'Restore A',
        cols: 120,
        rows: 32
      })
      await sleep(220)

      const store = new TerminalStateStore(stateFilePath)
      const snapshot = store.load()
      assertCondition(
        snapshot.some((item) => item.id === 'local-restore-a'),
        'created terminal should be persisted to state store'
      )

      const backend2 = new FakeTerminalBackend()
      const service2 = createService(stateFilePath, backend2)
      const restore = await service2.restorePersistedTerminals()
      assertCondition(
        restore.restored.includes('local-restore-a'),
        'persisted terminal should be restored successfully'
      )
      assertCondition(
        service2.getDisplayTerminals().some((item) => item.id === 'local-restore-a'),
        'restored terminal must exist in display list'
      )
    })

    await runCase('terminal service restores durable visible output before registering the live runtime', async () => {
      const persistenceFilePath = path.join(tempDir, 'terminal-persistence.sqlite')
      const backend1 = new FakeTerminalBackend()
      const service1 = createService(stateFilePath, backend1, persistenceFilePath)
      const terminalId = 'durable-visible-restore'
      await service1.createTerminal({
        type: 'local',
        id: terminalId,
        title: 'Durable Visible Restore',
        cols: 80,
        rows: 24
      })
      backend1.emitDataForTerminalId(terminalId, 'persisted visible output\r\n')
      await sleep(180)
      service1.flushPersistedState()
      service1.closePersistedState()

      const backend2 = new FakeTerminalBackend()
      const service2 = createService(stateFilePath, backend2, persistenceFilePath)
      const restore = await service2.restorePersistedTerminals()
      assertCondition(
        restore.restored.includes(terminalId),
        'durable terminal should still be restored from the state store'
      )
      assertCondition(
        service2.getBufferDelta(terminalId, 0).includes('persisted visible output'),
        'visible output should be hydrated into the bounded backend buffer before live output'
      )
      const restoredHeadless = (service2 as any).screens.getHeadless(terminalId)
      assertCondition(
        restoredHeadless?.buffer.active.length > 0,
        'headless xterm should be replayed from the durable visible stream'
      )
      service2.kill(terminalId)
      service2.closePersistedState()
    })

    await runCase('a failed close purge cannot leak history into a reused terminal id', async () => {
      const persistenceFilePath = path.join(tempDir, 'terminal-reuse-purge.sqlite')
      const backend = new FakeTerminalBackend()
      const service = createService(stateFilePath, backend, persistenceFilePath)
      const terminalId = 'terminal-reuse-purge'
      const config: TerminalConfig = {
        type: 'local',
        id: terminalId,
        title: 'Terminal Reuse Purge',
        cols: 80,
        rows: 24
      }
      await service.createTerminal(config)

      const persistenceStore = (service as any).persistence.terminalPersistenceStore as TerminalPersistenceStore
      persistenceStore.appendVisibleStream(terminalId, 0, 'closed tab history\\r\\n')
      persistenceStore.flush()
      const originalDelete = persistenceStore.deleteTerminalVisibleHistory.bind(persistenceStore)
      let failDelete = true
      ;(persistenceStore as any).deleteTerminalVisibleHistory = (id: string): void => {
        if (failDelete) throw new Error('simulated close purge failure')
        originalDelete(id)
      }

      service.kill(terminalId)
      failDelete = false
      await service.createTerminal(config)
      assertCondition(
        !service.getBufferDelta(terminalId, 0).includes('closed tab history'),
        'a reused terminal must not restore history left by a failed close purge'
      )
      service.kill(terminalId)
      service.closePersistedState()
    })

    await runCase('terminal history can be disabled and cleared without deleting tab configuration', async () => {
      const persistenceFilePath = path.join(tempDir, 'terminal-history-toggle.sqlite')
      const backend = new FakeTerminalBackend()
      const service = createService(stateFilePath, backend, persistenceFilePath)
      const terminalId = 'terminal-history-toggle'
      await service.createTerminal({
        type: 'local',
        id: terminalId,
        title: 'History Toggle',
        cols: 80,
        rows: 24
      })
      backend.emitDataForTerminalId(terminalId, 'history before disable\r\n')
      await sleep(180)
      service.flushPersistedState()
      service.setTerminalHistoryEnabled(false)

      const stateStore = new TerminalStateStore(stateFilePath)
      assertCondition(
        stateStore.load().some((record) => record.id === terminalId),
        'disabling history must preserve the terminal tab configuration'
      )
      const clearedStore = new TerminalPersistenceStore(persistenceFilePath)
      const restored = clearedStore.restoreTerminal(terminalId)
      assertEqual(
        restored.visible.data,
        '',
        'disabling history must delete the durable visible stream'
      )
      assertEqual(
        restored.activities.length,
        0,
        'disabling history must delete durable Activity metadata'
      )
      assertEqual(
        clearedStore.listAgentCommands(terminalId).length,
        0,
        'disabling history must delete durable Agent command records'
      )
      clearedStore.close()
      service.kill(terminalId)
      service.closePersistedState()
    })

    await runCase('Windows ConPTY runtime is realigned below restored history and synthetic rows', async () => {
      const persistenceFilePath = path.join(tempDir, 'conpty-realign.sqlite')
      const terminalId = 'conpty-realign'
      const config = {
        type: 'local',
        id: terminalId,
        title: 'ConPTY',
        cols: 40,
        rows: 12
      } as TerminalConfig
      const backend1 = new FakeTerminalBackend()
      backend1.setCommandShellFamilyForTerminalId(terminalId, 'powershell')
      const service1 = createService(stateFilePath, backend1, persistenceFilePath)
      await service1.createTerminal(config)
      backend1.emitDataForTerminalId(terminalId, 'PS C:\\> old\r\nold output\r\nPS C:\\> ')
      await sleep(180)
      service1.flushPersistedState()
      service1.closePersistedState()

      const backend2 = new FakeTerminalBackend()
      backend2.pseudoconsole = true
      backend2.setCommandShellFamilyForTerminalId(terminalId, 'powershell')
      const service2 = createService(stateFilePath, backend2, persistenceFilePath)
      await service2.restorePersistedTerminals()
      const tab = (service2 as any).terminals.get(terminalId)
      tab.isInitializing = true
      // ConPTY after Clear-Host: absolute rows from the top of ITS viewport.
      backend2.emitDataForTerminalId(terminalId, '\x1b[1;1HPS C:\\> ')
      assertEqual(backend2.repaintRequests.length, 1, 'new runtime requests one ConPTY repaint')
      await sleep(250)
      backend2.emitDataForTerminalId(terminalId, 'dir\r\n\x1b[3;1HDirectory: C:\\\r\n\x1b[5;1HPS C:\\> ')
      await sleep(250)
      const headless = (service2 as any).screens.getHeadless(terminalId)
      const shadow = (service2 as any).launcher.deps.pseudoconsole.shadows.get(terminalId)?.screen
      assertCondition(shadow, 'ConPTY shadow screen should exist for the runtime')
      const rows = (): string[] => {
        const out: string[] = []
        for (let i = 0; i < headless.buffer.active.length; i += 1) {
          out.push(headless.buffer.active.getLine(i)?.translateToString(true) ?? '')
        }
        return out
      }
      const before = rows()
      assertCondition(
        before.includes('PS C:\\> old') &&
          before.includes('old output') &&
          before.includes('PS C:\\> dir') &&
          before.indexOf('PS C:\\> dir') > before.indexOf('old output'),
        `restored history survives absolute ConPTY rows: ${JSON.stringify(before)}`
      )
      assertEqual(
        headless.buffer.active.cursorY,
        shadow.buffer.active.cursorY,
        'renderer cursor row equals ConPTY row after restore'
      )

      // Renderer-only rows (agent transcript) followed by ConPTY's own prompt.
      ;(service2 as any).output.appendSyntheticDisplayData(
        terminalId,
        'agent transcript 1\r\nagent transcript 2\r\nagent transcript 3\r\n'
      )
      await sleep(400)
      assertEqual(
        headless.buffer.active.cursorY,
        shadow.buffer.active.cursorY,
        'renderer cursor row is realigned to ConPTY after synthetic rows'
      )
      backend2.emitDataForTerminalId(terminalId, '\x1b[5;9Hls')
      await sleep(250)
      const after = rows()
      for (const line of ['old output', 'agent transcript 1', 'agent transcript 3', 'Directory: C:\\']) {
        assertCondition(after.some((row) => row.includes(line)), `${line} must not be overwritten: ${JSON.stringify(after)}`)
      }
      assertCondition(
        after[headless.buffer.active.baseY + headless.buffer.active.cursorY].endsWith('ls'),
        'typed input lands on the live row'
      )
      service2.kill(terminalId)
      service2.closePersistedState()
    })

    await runCase('ssh connection status is transient tab metadata, never terminal content', async () => {
      const persistenceFilePath = path.join(tempDir, 'ssh-connection-status.sqlite')
      const sshConfig = (id: string): TerminalConfig => ({
        type: 'ssh',
        id,
        title: id,
        host: '10.0.0.9',
        port: 22,
        username: 'root',
        authMethod: 'password',
        password: 'secret',
        cols: 80,
        rows: 24
      } as TerminalConfig)
      const backend = new FakeTerminalBackend()
      const service = createService(stateFilePath, backend, persistenceFilePath)
      const statusOf = (id: string) => service.getTerminalConnectionStatus(id)

      // Success: progress is visible while connecting and cleared when ready.
      const okId = 'ssh-status-ok'
      backend.setInitializationStateForTerminalId(okId, 'initializing')
      await service.createTerminal(sshConfig(okId))
      backend.emitStatusForTerminalId(okId, 'info', 'Connecting to 10.0.0.9:22...')
      backend.emitStatusForTerminalId(okId, 'success', 'Connection established.')
      assertEqual(statusOf(okId)?.phase, 'connecting', 'progress phase while connecting')
      assertEqual(statusOf(okId)?.lines.length, 2, 'progress lines accumulate')
      backend.setInitializationStateForTerminalId(okId, 'ready')
      backend.emitDataForTerminalId(okId, 'remote prompt$ ')
      assertEqual(statusOf(okId), undefined, 'status clears once the shell is ready')
      backend.emitStatusForTerminalId(okId, 'info', 'late progress')
      assertEqual(statusOf(okId), undefined, 'late progress after ready is ignored')

      // Failure: only the failure reason remains; progress is dropped.
      const failId = 'ssh-status-fail'
      backend.setInitializationStateForTerminalId(failId, 'initializing')
      await service.createTerminal(sshConfig(failId))
      backend.emitStatusForTerminalId(failId, 'info', 'Connecting to 10.0.0.9:22...')
      backend.emitStatusForTerminalId(
        failId,
        'error',
        'SSH connection closed after a fatal transport error: Timed out while waiting for handshake',
      )
      backend.emitExitForTerminalId(failId, -1)
      await sleep(20)
      const failed = statusOf(failId)
      assertEqual(failed?.phase, 'failed', 'failed phase after exit')
      assertCondition(
        failed?.lines.every((line) => line.level === 'error') &&
          failed.lines[0].text.includes('Timed out'),
        'failed status keeps only the failure reason',
      )
      for (const id of [okId, failId]) {
        const visible = service.getBufferDelta(id, 0)
        assertCondition(
          !/Connecting to|Connection established|fatal transport/.test(visible),
          `status text must never enter the visible stream (${id})`,
        )
      }
      service.flushPersistedState()
      service.closePersistedState()

      // Restart: nothing about the old connection status is restored.
      const backend2 = new FakeTerminalBackend()
      const service2 = createService(stateFilePath, backend2, persistenceFilePath)
      await service2.restorePersistedTerminals()
      for (const id of [okId, failId]) {
        assertEqual(
          service2.getTerminalConnectionStatus(id),
          undefined,
          `connection status must not be restored after restart (${id})`,
        )
        assertCondition(
          !/Connecting to|fatal transport/.test(service2.getBufferDelta(id, 0)),
          `restored history must not contain status text (${id})`,
        )
        service2.kill(id)
      }
      service2.closePersistedState()
    })

    await runCase('a resume that printed nothing reuses the previous session divider', async () => {
      const persistenceFilePath = path.join(tempDir, 'empty-resume.sqlite')
      const terminalId = 'empty-resume'
      const config = {
        type: 'ssh' as const,
        id: terminalId,
        title: 'Empty Resume',
        host: '10.0.0.9',
        port: 22,
        username: 'root',
        authMethod: 'password' as const,
        password: 'secret',
        cols: 80,
        rows: 24,
      }
      const backend1 = new FakeTerminalBackend()
      const service1 = createService(stateFilePath, backend1, persistenceFilePath)
      await service1.createTerminal(config)
      backend1.emitDataForTerminalId(terminalId, 'history line\r\n')
      await sleep(180)
      service1.flushPersistedState()
      service1.closePersistedState()

      // Second launch: the connection never produces output.
      const service2 = createService(stateFilePath, new FakeTerminalBackend(), persistenceFilePath)
      await service2.restorePersistedTerminals()
      const first = service2.getTerminalSessionBoundaries(terminalId)
      const afterSecond = service2.getBufferDelta(terminalId, 0)
      assertEqual(first.length, 1, 'first resume records one boundary')
      service2.flushPersistedState()
      service2.closePersistedState()
      await sleep(5)

      // Third launch: still nothing printed since the previous divider.
      const service3 = createService(stateFilePath, new FakeTerminalBackend(), persistenceFilePath)
      await service3.restorePersistedTerminals()
      const second = service3.getTerminalSessionBoundaries(terminalId)
      assertEqual(second.length, 1, 'empty session must not stack another divider')
      assertEqual(second[0].id, first[0].id, 'the existing boundary is reused')
      assertCondition(second[0].resumedAt > first[0].resumedAt, 'reused boundary shows the newest resume time')
      assertEqual(
        service3.getBufferDelta(terminalId, 0),
        afterSecond,
        'no extra spacing rows are appended for an empty session',
      )
      service3.flushPersistedState()
      service3.closePersistedState()

      // A session with real output gets its own divider.
      const backend4 = new FakeTerminalBackend()
      const service4 = createService(stateFilePath, backend4, persistenceFilePath)
      await service4.restorePersistedTerminals()
      backend4.setInitializationStateForTerminalId(terminalId, 'ready')
      backend4.emitDataForTerminalId(terminalId, 'root@host:~# \r\n')
      await sleep(180)
      service4.flushPersistedState()
      service4.closePersistedState()
      const service5 = createService(stateFilePath, new FakeTerminalBackend(), persistenceFilePath)
      await service5.restorePersistedTerminals()
      assertEqual(
        service5.getTerminalSessionBoundaries(terminalId).length,
        2,
        'a session with output keeps its own divider',
      )
      service5.kill(terminalId)
      service5.closePersistedState()
    })

    await runCase('restored ssh history survives bootstrap clear and receives the session divider', async () => {
      const persistenceFilePath = path.join(tempDir, 'ssh-history-recovery.sqlite')
      const terminalId = 'ssh-history-recovery'
      const backend1 = new FakeTerminalBackend()
      const service1 = createService(stateFilePath, backend1, persistenceFilePath)
      await service1.createTerminal({
        type: 'ssh',
        id: terminalId,
        title: 'SSH History Recovery',
        host: '10.0.0.8',
        port: 22,
        username: 'root',
        authMethod: 'password',
        password: 'secret',
        cols: 80,
        rows: 24
      })
      backend1.emitDataForTerminalId(terminalId, 'ssh history before restart\r\n')
      await sleep(180)
      service1.flushPersistedState()
      service1.closePersistedState()

      const backend2 = new FakeTerminalBackend()
      const service2 = createService(stateFilePath, backend2, persistenceFilePath)
      const restore = await service2.restorePersistedTerminals()
      assertCondition(
        restore.restored.includes(terminalId),
        'SSH terminal should restore from the tab state store'
      )
      const restoredBeforeReady = service2.getBufferDelta(terminalId, 0)
      assertCondition(
        restoredBeforeReady.includes('ssh history before restart'),
        'SSH durable history should be present before initialization completes'
      )
      const boundaries = service2.getTerminalSessionBoundaries(terminalId)
      assertCondition(
        boundaries.length > 0,
        'restoration should record a structured session boundary'
      )
      assertCondition(
        boundaries[0].terminalId === terminalId,
        'session boundary should match restored terminal id'
      )
      assertCondition(
        !restoredBeforeReady.includes('Session Resumed'),
        'restoration should not pollute the raw stream with ASCII session divider text'
      )

      backend2.setInitializationStateForTerminalId(terminalId, 'ready')
      // The transport may split the bootstrap clear across chunks.
      backend2.emitDataForTerminalId(terminalId, '\x1b[2')
      backend2.emitDataForTerminalId(terminalId, 'J\x1b[H')
      backend2.emitDataForTerminalId(terminalId, 'ssh output after reconnect\r\n')
      await sleep(20)
      const restoredAfterReady = service2.getBufferDelta(terminalId, 0)
      assertCondition(
        restoredAfterReady.includes('ssh history before restart'),
        'SSH bootstrap clear must not erase restored history'
      )
      assertCondition(
        restoredAfterReady.includes('ssh output after reconnect'),
        'SSH runtime should continue streaming after restored history'
      )
      assertCondition(
        !restoredAfterReady.includes('\x1b[2J\x1b[H'),
        'SSH bootstrap clear should remain an internal initialization control sequence'
      )
      service2.kill(terminalId)
      service2.closePersistedState()
    })

    await runCase('restored idle windows terminals publish runtime metadata before any new output', async () => {
      const store = new TerminalStateStore(stateFilePath)
      store.save([
        {
          id: 'ssh-win-idle',
          config: {
            type: 'ssh',
            id: 'ssh-win-idle',
            title: 'Idle Windows',
            cols: 120,
            rows: 32,
            host: '10.0.0.10',
            port: 22,
            username: 'Administrator',
            authMethod: 'password',
            password: 'secret-password'
          }
        }
      ])

      const backend = new FakeTerminalBackend()
      backend.setRemoteOsForTerminalId('ssh-win-idle', 'windows')
      backend.setSystemInfoForTerminalId('ssh-win-idle', {
        os: 'Windows',
        platform: 'win32',
        release: '10.0.19045',
        arch: 'x64',
        hostname: 'test-win',
        isRemote: true,
        shell: 'powershell.exe'
      })

      const terminalTabEvents: Array<{
        terminals: Array<{
          id: string
          remoteOs?: 'unix' | 'windows'
          systemInfo?: TerminalSystemInfo
        }>
      }> = []
      const terminalDataEvents: Array<{
        terminalId: string
        data: string
        remoteOs?: 'unix' | 'windows'
        windowsRelease?: string
      }> = []

      const service = createService(stateFilePath, backend)
      service.setRawEventPublisher((channel, payload) => {
        if (channel === 'terminal:tabs') {
          terminalTabEvents.push(payload as {
            terminals: Array<{
              id: string
              remoteOs?: 'unix' | 'windows'
              systemInfo?: TerminalSystemInfo
            }>
          })
        }
        if (channel === 'terminal:data') {
          terminalDataEvents.push(payload as {
            terminalId: string
            data: string
            remoteOs?: 'unix' | 'windows'
            windowsRelease?: string
          })
        }
      })

      const restore = await service.restorePersistedTerminals()
      assertCondition(
        restore.restored.includes('ssh-win-idle'),
        'windows terminal should restore from persisted state'
      )

      await sleep(20)

      const restored = service.getDisplayTerminals().find((item) => item.id === 'ssh-win-idle')
      assertEqual(restored?.remoteOs, 'windows', 'restored terminal should learn windows PTY metadata without new output')
      assertEqual(
        restored?.systemInfo?.platform,
        'win32',
        'restored terminal should hydrate system info without waiting for handleData'
      )
      assertCondition(
        terminalTabEvents.some((event) =>
          event.terminals.some(
            (terminal) =>
              terminal.id === 'ssh-win-idle' &&
              terminal.remoteOs === 'windows' &&
              terminal.systemInfo?.platform === 'win32'
          )
        ),
        'renderer tab snapshots should be republished once restored windows metadata is available'
      )

      backend.emitDataForTerminalId('ssh-win-idle', 'PS C:\\Users\\test> ')
      await sleep(10)
      const renderedData = terminalDataEvents.find(
        (event) => event.terminalId === 'ssh-win-idle'
      )
      assertEqual(
        renderedData?.remoteOs,
        'windows',
        'every rendered data packet should carry its Windows parser mode'
      )
      assertEqual(
        renderedData?.windowsRelease,
        '10.0.19045',
        'rendered data should carry the exact Windows build before xterm parses it'
      )
      assertEqual(
        service.getRenderMetadata('ssh-win-idle').windowsRelease,
        '10.0.19045',
        'buffer replay metadata should match the live renderer stream'
      )
    })

    await runCase('failed restores remain durable until explicitly closed', async () => {
      const store = new TerminalStateStore(stateFilePath)
      store.save([
        {
          id: 'local-good',
          config: {
            type: 'local',
            id: 'local-good',
            title: 'Local Good',
            cols: 80,
            rows: 24
          }
        },
        {
          id: 'local-bad',
          config: {
            type: 'local',
            id: 'local-bad',
            title: 'Local Bad',
            cols: 80,
            rows: 24
          }
        }
      ])

      const backend = new FakeTerminalBackend()
      backend.failSpawnForTerminalId('local-bad')
      const service = createService(stateFilePath, backend)
      const restore = await service.restorePersistedTerminals()
      assertCondition(restore.restored.includes('local-good'), 'good record should still restore')
      assertCondition(
        restore.failed.some((item) => item.id === 'local-bad'),
        'failed record should be reported'
      )

      const nextSnapshot = store.load()
      assertCondition(
        nextSnapshot.some((item) => item.id === 'local-good'),
        'successful record should remain in state file'
      )
      assertCondition(
        nextSnapshot.some((item) => item.id === 'local-bad'),
        'failed record should remain available for a later retry'
      )

      // A later flush must retain the failed record as well; this mirrors the
      // app shutdown path after restore has completed.
      service.flushPersistedState()
      assertCondition(
        store.load().some((item) => item.id === 'local-bad'),
        'failed record should survive a later persistence flush'
      )

      service.kill('local-bad')
      service.flushPersistedState()
      assertCondition(
        !store.load().some((item) => item.id === 'local-bad'),
        'explicitly closing a failed restore should delete its persisted record'
      )
    })

    await runCase('successful recreation supersedes a retained failed restore record', async () => {
      const store = new TerminalStateStore(stateFilePath)
      store.save([
        {
          id: 'local-retry',
          config: {
            type: 'local',
            id: 'local-retry',
            title: 'Retry Local',
            cols: 80,
            rows: 24
          }
        }
      ])

      const failingBackend = new FakeTerminalBackend()
      failingBackend.failSpawnForTerminalId('local-retry')
      const failedService = createService(stateFilePath, failingBackend)
      const failedRestore = await failedService.restorePersistedTerminals()
      assertCondition(
        failedRestore.failed.some((item) => item.id === 'local-retry'),
        'initial restore should fail for retry scenario'
      )

      const retryService = createService(stateFilePath, new FakeTerminalBackend())
      await retryService.createTerminal({
        type: 'local',
        id: 'local-retry',
        title: 'Retry Local',
        cols: 80,
        rows: 24
      })
      retryService.flushPersistedState()
      const snapshot = store.load()
      assertEqual(
        snapshot.filter((item) => item.id === 'local-retry').length,
        1,
        'successful recreation should leave exactly one live record'
      )
    })

    await runCase('closing a pending restore record prevents it from being resurrected', async () => {
      const store = new TerminalStateStore(stateFilePath)
      store.save([
        {
          id: 'local-restore-first',
          config: {
            type: 'local',
            id: 'local-restore-first',
            title: 'First',
            cols: 80,
            rows: 24
          }
        },
        {
          id: 'local-restore-closed',
          config: {
            type: 'local',
            id: 'local-restore-closed',
            title: 'Closed During Restore',
            cols: 80,
            rows: 24
          }
        }
      ])

      const backend = new FakeTerminalBackend()
      backend.deferNextSpawn()
      const service = createService(stateFilePath, backend)
      const restorePromise = service.restorePersistedTerminals()
      await waitUntil(
        () => backend.getPendingSpawnCount() === 1,
        'first restore spawn should be pending before closing the second record'
      )
      service.kill('local-restore-closed')
      backend.releaseNextSpawn()
      const restore = await restorePromise
      assertCondition(
        restore.restored.includes('local-restore-first'),
        'first record should still restore successfully'
      )
      assertCondition(
        !restore.restored.includes('local-restore-closed'),
        'closed pending record must be skipped by the restore loop'
      )
      service.flushPersistedState()
      assertCondition(
        !store.load().some((item) => item.id === 'local-restore-closed'),
        'closed pending record must stay deleted after restore flush'
      )
    })

    await runCase('terminal service preserves ready-marker lookalikes after backend initialization', async () => {
      const backend = new FakeTerminalBackend()
      const service = createService(stateFilePath, backend)
      const terminalDataEvents: Array<{ terminalId: string; data: string; offset?: number }> = []
      service.setRawEventPublisher((channel, payload) => {
        if (channel !== 'terminal:data') return
        terminalDataEvents.push(payload as { terminalId: string; data: string; offset?: number })
      })

      await service.createTerminal({
        type: 'local',
        id: 'local-ready-marker-filter',
        title: 'Marker Filter',
        cols: 80,
        rows: 24
      })

      backend.emitDataForTerminalId(
        'local-ready-marker-filter',
        'before__GYSHELL_READY__after\r\nPS C:\\Users\\TUOTUO_Server> '
      )

      await sleep(20)

      const buffered = service.getBufferDelta('local-ready-marker-filter', 0)
      assertCondition(
        buffered.includes('before__GYSHELL_READY__after'),
        'ordinary terminal data must not be mistaken for an initialization control marker'
      )
      assertCondition(
        buffered.includes('PS C:\\Users\\TUOTUO_Server> '),
        'shell prompt after ready marker should be preserved'
      )
      assertCondition(
        terminalDataEvents.some((item) => item.data.includes('before__GYSHELL_READY__after')),
        'renderer output must preserve the same ordinary marker-like text'
      )
    })

    await runCase('idempotent terminal recreation must preserve full ssh restore config', async () => {
      const backend = new FakeTerminalBackend()
      const service = createService(stateFilePath, backend)

      await service.createTerminal({
        type: 'ssh',
        id: 'ssh-restore-a',
        title: 'SSH Restore A',
        cols: 100,
        rows: 30,
        host: '10.0.0.5',
        port: 22,
        username: 'root',
        authMethod: 'password',
        password: 'secret-password'
      })
      await service.createTerminal({
        type: 'ssh',
        id: 'ssh-restore-a',
        title: 'SSH Restore A',
        cols: 120,
        rows: 40
      } as any)
      service.flushPersistedState()

      const store = new TerminalStateStore(stateFilePath)
      const snapshot = store.load()
      const sshRecord = snapshot.find((item) => item.id === 'ssh-restore-a')
      assertCondition(!!sshRecord, 'ssh record should remain persistable after idempotent create')
      assertEqual(sshRecord?.config.type, 'ssh', 'ssh record should keep ssh type')
      assertEqual((sshRecord?.config as any).host, '10.0.0.5', 'ssh host should not be lost on idempotent updates')
      assertEqual((sshRecord?.config as any).username, 'root', 'ssh username should not be lost on idempotent updates')
      assertEqual(
        (sshRecord?.config as any).authMethod,
        'password',
        'ssh auth method should not be lost on idempotent updates'
      )
    })

    await runCase('terminal service rejects filesystem APIs for terminal-only connection types', async () => {
      const backend = new FakeTerminalBackend()
      const service = createService(stateFilePath, backend)
      ;(service as any).backends.set('serial', new FakeTerminalOnlyBackend())

      await service.createTerminal({
        type: 'serial',
        id: 'serial-a',
        title: 'Serial A',
        cols: 80,
        rows: 24
      } as any)

      const created = service
        .getDisplayTerminals()
        .find((terminal) => terminal.id === 'serial-a')
      assertCondition(!!created, 'serial terminal should be created successfully')
      assertEqual(
        created?.capabilities.supportsFilesystem,
        false,
        'terminal-only connection types should be marked as not file-capable'
      )
      assertEqual(
        service.getFileSystemIdentity('serial-a'),
        null,
        'terminal-only connection types should not expose filesystem identity'
      )
      await assertRejects(
        service.listDirectory('serial-a'),
        /does not support filesystem operations/i,
        'filesystem requests should fail with explicit capability error'
      )
    })

    await runCase('createAutoTerminalConfig preserves explicit id and type for terminal remounts', async () => {
      const backend = new FakeTerminalBackend()
      const service = createService(stateFilePath, backend)
      ;(service as any).backends.set('serial', new FakeTerminalOnlyBackend())

      await service.createTerminal({
        type: 'serial',
        id: 'serial-remount-a',
        title: 'Serial Remount A',
        cols: 80,
        rows: 24
      } as any)

      const snapshot = service.getDisplayTerminals().map((terminal) => ({
        id: terminal.id,
        title: terminal.title,
        type: terminal.type
      }))
      const normalized = createAutoTerminalConfig(snapshot, {
        type: 'serial',
        id: 'serial-remount-a',
        title: 'Serial Remount A',
        cols: 120,
        rows: 40
      })

      assertEqual(
        normalized.type,
        'serial',
        'explicit terminal-only type should survive auto-config normalization'
      )
      assertEqual(
        normalized.id,
        'serial-remount-a',
        'explicit terminal id should be preserved for idempotent remounts'
      )

      await service.createTerminal(normalized as any)

      const terminals = service.getDisplayTerminals()
      const remounted = terminals.find((terminal) => terminal.id === 'serial-remount-a')
      assertEqual(
        terminals.length,
        1,
        'idempotent remount should not create a duplicate terminal session'
      )
      assertEqual(
        remounted?.cols,
        120,
        'idempotent remount should still update terminal dimensions'
      )
    })

    await runCase('terminal service allocates unique titles for duplicate terminal names', async () => {
      const backend = new FakeTerminalBackend()
      const service = createService(stateFilePath, backend)

      await service.createTerminal({
        type: 'local',
        id: 'local-a',
        title: 'Local (1)',
        cols: 80,
        rows: 24
      })
      await service.createTerminal({
        type: 'local',
        id: 'local-b',
        title: 'Local (1)',
        cols: 80,
        rows: 24
      })
      await service.createTerminal({
        type: 'local',
        id: 'local-c',
        title: 'Local (3)',
        cols: 80,
        rows: 24
      })

      assertEqual(
        JSON.stringify(service.getDisplayTerminals().map((terminal) => terminal.title)),
        JSON.stringify(['Local (1)', 'Local (1) (1)', 'Local (3)']),
        'runtime terminal inventory should not expose duplicate titles'
      )

      await service.createTerminal({
        type: 'local',
        id: 'local-b',
        title: 'Local (1)',
        cols: 120,
        rows: 40
      })

      const remounted = service.getDisplayTerminals().find((terminal) => terminal.id === 'local-b')
      assertEqual(
        remounted?.title,
        'Local (1) (1)',
        'idempotent remount should keep a unique title for the existing terminal id'
      )
      assertEqual(
        remounted?.cols,
        120,
        'idempotent remount should still update dimensions after title normalization'
      )
    })

    await runCase('terminal service preserves numeric suffixes in user titles', async () => {
      const backend = new FakeTerminalBackend()
      const service = createService(stateFilePath, backend)

      await service.createTerminal({
        type: 'ssh',
        id: 'gpu-root',
        title: 'GPU',
        cols: 80,
        rows: 24,
        host: 'gpu.example.test',
        port: 22,
        username: 'gpu',
        authMethod: 'password'
      } as any)
      await service.createTerminal({
        type: 'ssh',
        id: 'gpu-a',
        title: 'GPU (8)',
        cols: 80,
        rows: 24,
        host: 'gpu.example.test',
        port: 22,
        username: 'gpu',
        authMethod: 'password'
      } as any)
      await service.createTerminal({
        type: 'ssh',
        id: 'gpu-b',
        title: 'GPU (8)',
        cols: 80,
        rows: 24,
        host: 'gpu.example.test',
        port: 22,
        username: 'gpu',
        authMethod: 'password'
      } as any)

      assertEqual(
        JSON.stringify(service.getDisplayTerminals().map((terminal) => terminal.title)),
        JSON.stringify(['GPU', 'GPU (8)', 'GPU (8) (1)']),
        'user-provided numeric title suffixes should be preserved when allocating duplicates'
      )
    })

    await runCase('terminal service reserves unique titles across parallel creates', async () => {
      const backend = new FakeTerminalBackend()
      backend.setSpawnDelayMs(20)
      const service = createService(stateFilePath, backend)

      await Promise.all([
        service.createTerminal({
          type: 'local',
          id: 'race-a',
          title: 'Race',
          cols: 80,
          rows: 24
        }),
        service.createTerminal({
          type: 'local',
          id: 'race-b',
          title: 'Race',
          cols: 80,
          rows: 24
        })
      ])

      const titlesById = new Map(
        service.getDisplayTerminals().map((terminal) => [terminal.id, terminal.title])
      )
      assertEqual(
        titlesById.get('race-a'),
        'Race',
        'first parallel create should reserve the requested title'
      )
      assertEqual(
        titlesById.get('race-b'),
        'Race (1)',
        'second parallel create should see the pending title reservation'
      )

      const spawnTitlesById = new Map(
        backend.getSpawnConfigs().map((config) => [config.id, config.title])
      )
      assertEqual(
        spawnTitlesById.get('race-a'),
        'Race',
        'backend spawn config should carry the reserved title for the first create'
      )
      assertEqual(
        spawnTitlesById.get('race-b'),
        'Race (1)',
        'backend spawn config should carry the reserved title for the second create'
      )
    })

    await runCase('terminal service releases reserved title after spawn failure', async () => {
      const backend = new FakeTerminalBackend()
      backend.failSpawnForTerminalId('race-fail')
      const service = createService(stateFilePath, backend)

      await assertRejects(
        service.createTerminal({
          type: 'local',
          id: 'race-fail',
          title: 'Race',
          cols: 80,
          rows: 24
        }),
        /intentional spawn failure/,
        'failed spawn should reject'
      )

      await service.createTerminal({
        type: 'local',
        id: 'race-ok',
        title: 'Race',
        cols: 80,
        rows: 24
      })

      assertEqual(
        service.getDisplayTerminals().find((terminal) => terminal.id === 'race-ok')?.title,
        'Race',
        'failed spawn should release its pending title reservation'
      )
    })

    await runCase('pending resize before terminal registration is used for backend spawn geometry', async () => {
      const backend = new FakeTerminalBackend()
      const service = createService(stateFilePath, backend)

      service.resize('ssh-race-size', 132, 43)
      await service.createTerminal({
        type: 'ssh',
        id: 'ssh-race-size',
        title: 'SSH Race Size',
        host: '10.0.0.5',
        port: 22,
        username: 'root',
        authMethod: 'password',
        password: 'secret',
        cols: 80,
        rows: 24
      })

      const spawned = backend.getLastSpawnConfig()
      const tab = service.getDisplayTerminals().find((terminal) => terminal.id === 'ssh-race-size')

      assertEqual(spawned?.cols, 132, 'pending renderer resize should override the initial spawn cols')
      assertEqual(spawned?.rows, 43, 'pending renderer resize should override the initial spawn rows')
      assertEqual(tab?.cols, 132, 'terminal inventory should expose the pending resize cols')
      assertEqual(tab?.rows, 43, 'terminal inventory should expose the pending resize rows')
    })

    await runCase('kill fences an in-flight create and stale cleanup precedes same-id recreation', async () => {
      const backend = new FakeTerminalBackend()
      const service = createService(stateFilePath, backend)
      const config = {
        type: 'local' as const,
        id: 'local-create-kill-race',
        title: 'Create Kill Race',
        cols: 80,
        rows: 24
      }

      backend.deferNextSpawn()
      const staleCreate = service.createTerminal(config)
      const staleCreateRejected = assertRejects(
        staleCreate,
        /changed before terminal creation binding could be dispatched/i,
        'a create invalidated while spawn is in flight should reject'
      )
      await waitUntil(
        () => backend.getPendingSpawnCount() === 1,
        'the first terminal spawn did not enter the deferred window'
      )

      service.kill(config.id)
      const replacementCreate = service.createTerminal({
        ...config,
        title: 'Create Kill Race Replacement'
      })
      await sleep(0)
      assertEqual(
        backend.getSpawnConfigs().filter((entry) => entry.id === config.id).length,
        1,
        'same-id recreation must remain queued until the stale spawn is cleaned'
      )

      backend.releaseNextSpawn()
      await staleCreateRejected
      const replacement = await replacementCreate

      assertEqual(
        backend.getSpawnConfigs().filter((entry) => entry.id === config.id).length,
        2,
        'same-id recreation should spawn exactly once after stale cleanup'
      )
      assertEqual(
        backend.getKillCalls().filter((ptyId) => ptyId === replacement.ptyId).length,
        1,
        'the stale unbound runtime must be stopped before the replacement spawn'
      )
      assertEqual(
        service.getTerminalById(config.id),
        replacement,
        'the replacement terminal object must remain authoritative'
      )

      service.kill(config.id)
      await sleep(0)
      assertEqual(
        (service as any).launcher.deps.lifecycle.records.has(config.id),
        false,
        'an idle closed terminal should release its lifecycle epoch without ABA risk'
      )
    })

    await runCase('failed stale-runtime cleanup blocks replacement until a later retry succeeds', async () => {
      const backend = new FakeTerminalBackend()
      const service = createService(stateFilePath, backend)
      const config = {
        type: 'local' as const,
        id: 'local-stale-cleanup-retry',
        title: 'Stale Cleanup Retry',
        cols: 80,
        rows: 24
      }

      backend.deferNextSpawn()
      const staleCreate = service.createTerminal(config)
      const staleCreateRejected = assertRejects(
        staleCreate,
        /changed before terminal creation binding could be dispatched/i,
        'the invalidated stale create should reject'
      )
      await waitUntil(
        () => backend.getPendingSpawnCount() === 1,
        'the stale cleanup test did not enter the deferred spawn window'
      )

      service.kill(config.id)
      backend.setThrowOnKill(true)
      const blockedReplacement = assertRejects(
        service.createTerminal(config),
        /cleanup of the previous unbound runtime failed/i,
        'replacement spawn must fail closed while stale cleanup is failing'
      )
      backend.releaseNextSpawn()
      await staleCreateRejected
      await blockedReplacement
      assertEqual(
        backend.getSpawnConfigs().filter((entry) => entry.id === config.id).length,
        1,
        'cleanup failure must prevent a second backend spawn'
      )
      assertEqual(
        (service as any).launcher.deps.lifecycle.records.get(config.id)?.unboundRuntime !== undefined,
        true,
        'failed stale cleanup should retain an explicit retry fence'
      )

      backend.setThrowOnKill(false)
      const replacement = await service.createTerminal(config)
      assertEqual(
        service.getTerminalById(config.id),
        replacement,
        'a later lifecycle operation should retry cleanup and then bind safely'
      )
      assertEqual(
        (service as any).launcher.deps.lifecycle.records.get(config.id)?.unboundRuntime !== undefined,
        false,
        'successful cleanup retry should release the stale-runtime fence'
      )
    })

    await runCase('a stale guarded close cannot erase replacement resize state or cancel its spawn', async () => {
      const backend = new FakeTerminalBackend()
      backend.setEmitExitOnKill(false)
      const service = createService(stateFilePath, backend)
      const config = {
        type: 'local' as const,
        id: 'local-stale-guarded-close',
        title: 'Stale Guarded Close',
        cols: 80,
        rows: 24
      }

      await service.createTerminal(config)
      const staleGuard = service.createTerminalRuntimeGuard(config.id)
      service.kill(config.id, staleGuard)

      backend.deferNextSpawn()
      const replacementCreate = service.createTerminal(config)
      await waitUntil(
        () => backend.getPendingSpawnCount() === 1,
        'replacement spawn did not enter its deferred window'
      )
      service.resize(config.id, 177, 55)

      let staleCloseMessage = ''
      try {
        service.kill(config.id, staleGuard)
      } catch (error) {
        staleCloseMessage = error instanceof Error ? error.message : String(error)
      }
      assertCondition(
        /changed before terminal operation could be dispatched/i.test(
          staleCloseMessage
        ),
        'the stale runtime lease should reject before close mutation'
      )

      backend.releaseNextSpawn()
      const replacement = await replacementCreate
      assertEqual(replacement.cols, 177, 'stale close must preserve replacement pending cols')
      assertEqual(replacement.rows, 55, 'stale close must preserve replacement pending rows')
      assertEqual(
        service.getTerminalById(config.id),
        replacement,
        'stale guarded close must not invalidate or remove the replacement'
      )
    })

    await runCase('idempotent terminal remount forwards changed dimensions to the live backend', async () => {
      const backend = new FakeTerminalBackend()
      const service = createService(stateFilePath, backend)

      await service.createTerminal({
        type: 'ssh',
        id: 'ssh-remount-resize',
        title: 'SSH Remount Resize',
        host: '10.0.0.5',
        port: 22,
        username: 'root',
        authMethod: 'password',
        password: 'secret',
        cols: 80,
        rows: 24
      })
      await service.createTerminal({
        type: 'ssh',
        id: 'ssh-remount-resize',
        title: 'SSH Remount Resize',
        host: '10.0.0.5',
        port: 22,
        username: 'root',
        authMethod: 'password',
        password: 'secret',
        cols: 120,
        rows: 40
      })

      const resizeCall = backend.getResizeCalls()[0]
      assertEqual(resizeCall?.ptyId, 'pty-ssh-remount-resize', 'remount resize should target the existing PTY')
      assertEqual(resizeCall?.cols, 120, 'remount resize should forward the changed cols')
      assertEqual(resizeCall?.rows, 40, 'remount resize should forward the changed rows')
    })

    await runCase('local PowerShell rejects input until its private bootstrap is ready', async () => {
      const backend = new FakeTerminalBackend()
      const service = createService(stateFilePath, backend)
      backend.setCommandShellFamilyForTerminalId(
        'local-powershell-initializing',
        'powershell'
      )

      await service.createTerminal({
        type: 'local',
        id: 'local-powershell-initializing',
        title: 'Local PowerShell Initializing',
        cols: 80,
        rows: 24
      })

      const runtimeSnapshot = service.getTerminalRuntimeSnapshot(
        'local-powershell-initializing'
      )
      assertEqual(
        runtimeSnapshot?.runtimeState,
        'initializing',
        'PowerShell family should control bootstrap state independently of the host OS'
      )
      assertEqual(
        runtimeSnapshot?.canWrite,
        false,
        'PowerShell bootstrap must not accept terminal input'
      )
      assertEqual(
        runtimeSnapshot?.canUseFilesystem,
        true,
        'initializing local terminal should still expose filesystem operations'
      )

      await service.listDirectory('local-powershell-initializing', '/tmp')
      assertEqual(
        backend.getLastListDirectoryCall()?.ptyId,
        'pty-local-powershell-initializing',
        'initializing local terminal filesystem calls should still target the backend pty'
      )

      service.write('local-powershell-initializing', 'echo blocked\r')
      assertEqual(
        backend.getWriteCalls().length,
        0,
        'input during PowerShell bootstrap must not reach the backend'
      )
      await assertRejects(
        service.runCommandNoWait(
          'local-powershell-initializing',
          'Write-Output blocked'
        ),
        /not ready/,
        'agent commands during PowerShell bootstrap must fail before task creation'
      )

      backend.emitDataForTerminalId(
        'local-powershell-initializing',
        'PS /tmp> '
      )
      service.write('local-powershell-initializing', 'echo allowed\r')
      assertEqual(
        backend.getWriteCalls()[0]?.data,
        'echo allowed\r',
        'input should resume after bootstrap reaches ready'
      )
    })

    await runCase('ssh terminals still reject writes until runtime is ready', async () => {
      const backend = new FakeTerminalBackend()
      const service = createService(stateFilePath, backend)

      await service.createTerminal({
        type: 'ssh',
        id: 'ssh-not-ready-write',
        title: 'SSH Not Ready Write',
        host: '10.0.0.5',
        port: 22,
        username: 'root',
        authMethod: 'password',
        password: 'secret',
        cols: 80,
        rows: 24
      })

      service.write('ssh-not-ready-write', 'echo blocked\n')
      const runtimeSnapshot = service.getTerminalRuntimeSnapshot('ssh-not-ready-write')

      assertEqual(
        backend.getWriteCalls().length,
        0,
        'initializing ssh terminal writes should remain blocked'
      )
      assertEqual(
        runtimeSnapshot?.canUseFilesystem,
        false,
        'initializing ssh terminal should not expose filesystem operations'
      )
    })

    await runCase('local terminals auto-restart after an unexpected backend exit', async () => {
      const backend = new FakeTerminalBackend()
      const service = createService(stateFilePath, backend)

      await service.createTerminal({
        type: 'local',
        id: 'local-auto-restart',
        title: 'Local Auto Restart',
        cols: 80,
        rows: 24
      })

      backend.emitExitForTerminalId('local-auto-restart', 129)
      await sleep(20)

      const tab = service
        .getDisplayTerminals()
        .find((terminal) => terminal.id === 'local-auto-restart')
      assertEqual(tab?.runtimeState, 'ready', 'local tab should stay ready after auto-restart')
      assertEqual(tab?.lastExitCode, undefined, 'local auto-restart should clear the old exit code')
      assertEqual(
        backend.getSpawnConfigs().filter((config) => config.id === 'local-auto-restart').length,
        2,
        'local auto-restart should respawn the backend runtime with the same tab id'
      )

      service.write('local-auto-restart', 'echo after-restart\n')
      const writeCall = backend.getWriteCalls().at(-1)
      assertEqual(
        writeCall?.ptyId,
        'pty-local-auto-restart',
        'writes after local auto-restart should target the respawned pty'
      )
    })

    await runCase('local output parser failure rebuilds headless state before auto-restart', async () => {
      const backend = new FakeTerminalBackend()
      const service = createService(stateFilePath, backend)
      const terminalId = 'local-headless-parser-rebuild'
      const runtimeBoundaries: Array<{
        terminalId: string
        data: string
        runtimeGeneration?: number
      }> = []
      service.setRawEventPublisher((channel, payload) => {
        if (channel === 'terminal:data') {
          const event = payload as (typeof runtimeBoundaries)[number]
          if (event.data === '') runtimeBoundaries.push(event)
        }
      })

      await service.createTerminal({
        type: 'local',
        id: terminalId,
        title: 'Local Headless Parser Rebuild',
        cols: 80,
        rows: 24
      })
      await (service as any).output.flowControllers
        .get(terminalId)
        .waitForDrain(2_000)
      backend.emitDataForTerminalId(terminalId, 'before-parser-failure\r\n')
      await (service as any).output.flowControllers
        .get(terminalId)
        .waitForDrain(2_000)

      const retiringHeadless = (service as any).screens.getHeadless(terminalId)
      const originalWrite = retiringHeadless.write.bind(retiringHeadless)
      retiringHeadless.write = (data: string, callback?: () => void): void => {
        if (data.includes('trigger-parser-failure')) {
          throw new Error('simulated headless parser failure')
        }
        originalWrite(data, callback)
      }
      backend.emitDataForTerminalId(terminalId, 'trigger-parser-failure\r\n')
      await sleep(100)

      const replacementHeadless = (service as any).screens.getHeadless(terminalId)
      assertCondition(
        replacementHeadless !== retiringHeadless,
        'output failure must replace the poisoned headless parser before restart'
      )
      assertEqual(
        backend.getSpawnConfigs().filter((config) => config.id === terminalId).length,
        2,
        'local restart must wait for headless reconstruction and then spawn once'
      )
      assertCondition(
        runtimeBoundaries.some(
          (event) =>
            event.terminalId === terminalId &&
            Number.isSafeInteger(event.runtimeGeneration)
        ),
        'replacement runtime must announce its generation even before producing output'
      )
      const rebuiltOutput = service.getRecentOutput(terminalId, 200)
      assertCondition(
        rebuiltOutput.includes('before-parser-failure') &&
          rebuiltOutput.includes('trigger-parser-failure') &&
          rebuiltOutput.includes('Terminal output parser failed'),
        'fresh headless state must replay the same retained display tail and failure diagnostic'
      )

      backend.emitDataForTerminalId(terminalId, 'after-parser-restart\r\n')
      await (service as any).output.flowControllers
        .get(terminalId)
        .waitForDrain(2_000)
      assertCondition(
        service.getRecentOutput(terminalId, 200).includes('after-parser-restart'),
        'replacement headless parser must continue consuming the new runtime output'
      )
    })

    await runCase('parser failure diagnostics survive durable terminal restore', async () => {
      const parserStatePath = path.join(tempDir, 'parser-terminal-tabs-state.json')
      const parserDatabasePath = path.join(tempDir, 'parser-terminal-persistence.sqlite')
      const terminalId = 'durable-parser-diagnostic'
      const backend1 = new FakeTerminalBackend()
      const service1 = createService(parserStatePath, backend1, parserDatabasePath)
      await service1.createTerminal({
        type: 'local',
        id: terminalId,
        title: 'Durable Parser Diagnostic',
        cols: 80,
        rows: 24
      })
      backend1.emitDataForTerminalId(terminalId, 'before-durable-parser-failure\r\n')
      await (service1 as any).output.flowControllers
        .get(terminalId)
        .waitForDrain(2_000)
      const retiringHeadless = (service1 as any).screens.getHeadless(terminalId)
      const originalWrite = retiringHeadless.write.bind(retiringHeadless)
      retiringHeadless.write = (data: string, callback?: () => void): void => {
        if (data.includes('durable-trigger-parser-failure')) {
          throw new Error('simulated durable headless parser failure')
        }
        originalWrite(data, callback)
      }
      backend1.emitDataForTerminalId(terminalId, 'durable-trigger-parser-failure\r\n')
      await sleep(180)
      service1.flushPersistedState()
      service1.closePersistedState()

      const backend2 = new FakeTerminalBackend()
      const service2 = createService(parserStatePath, backend2, parserDatabasePath)
      const restore = await service2.restorePersistedTerminals()
      assertCondition(
        restore.restored.includes(terminalId),
        'parser diagnostic terminal should restore from the tab state store'
      )
      assertCondition(
        service2.getRecentOutput(terminalId, 500).includes('Terminal output parser failed'),
        'parser failure diagnostic should be present after durable restore'
      )
      service1.kill(terminalId)
      service2.kill(terminalId)
      service2.closePersistedState()
    })

    await runCase('local auto-restart never publishes the dead runtime as command-ready', async () => {
      const backend = new FakeTerminalBackend()
      const service = createService(stateFilePath, backend)

      await service.createTerminal({
        type: 'local',
        id: 'local-auto-restart-spawn-window',
        title: 'Local Auto Restart Spawn Window',
        cols: 80,
        rows: 24
      })

      backend.setSpawnDelayMs(80)
      backend.emitExitForTerminalId('local-auto-restart-spawn-window', 129)

      const restartingSnapshot = service.getTerminalRuntimeSnapshot(
        'local-auto-restart-spawn-window'
      )
      assertEqual(
        restartingSnapshot?.runtimeState,
        'initializing',
        'the tab must remain initializing while replacement spawn is pending'
      )
      assertEqual(
        restartingSnapshot?.canRunCommand,
        false,
        'the dead PTY must not be exposed as command-ready during replacement spawn'
      )
      assertEqual(
        restartingSnapshot?.canWrite,
        false,
        'the dead PTY must not accept manual input during replacement spawn'
      )

      service.write('local-auto-restart-spawn-window', 'echo blocked\n')
      await assertRejects(
        service.runCommandNoWait(
          'local-auto-restart-spawn-window',
          'echo blocked'
        ),
        /not ready/,
        'a synchronous command attempt in the spawn window must fail closed'
      )
      assertEqual(
        backend.getWriteCalls().length,
        0,
        'neither manual nor agent input may be submitted to the exited PTY'
      )
      assertEqual(
        service.getActiveTaskId('local-auto-restart-spawn-window'),
        undefined,
        'a rejected spawn-window command must not create a permanently running task'
      )

      await sleep(100)
      const restartedSnapshot = service.getTerminalRuntimeSnapshot(
        'local-auto-restart-spawn-window'
      )
      assertEqual(
        restartedSnapshot?.runtimeState,
        'ready',
        'a Unix-family local runtime should become ready after replacement spawn'
      )
      service.write('local-auto-restart-spawn-window', 'echo allowed\n')
      assertEqual(
        backend.getWriteCalls()[0]?.data,
        'echo allowed\n',
        'input should target the replacement runtime after it becomes ready'
      )
    })

    await runCase('kill fences a deferred local auto-restart and preserves same-id recreation', async () => {
      const backend = new FakeTerminalBackend()
      backend.setEmitExitOnKill(false)
      const service = createService(stateFilePath, backend)
      const config = {
        type: 'local' as const,
        id: 'local-restart-kill-race',
        title: 'Restart Kill Race',
        cols: 80,
        rows: 24
      }

      await service.createTerminal(config)
      const liveRuntimeGuard = service.createTerminalRuntimeGuard(config.id)
      backend.deferNextSpawn()
      backend.emitExitForTerminalId(config.id, 129)
      await waitUntil(
        () => backend.getPendingSpawnCount() === 1,
        'local auto-restart did not enter the deferred spawn window'
      )

      let exitedGuardMessage = ''
      try {
        service.getRecentOutput(config.id, undefined, liveRuntimeGuard)
      } catch (error) {
        exitedGuardMessage = error instanceof Error ? error.message : String(error)
      }
      assertCondition(
        /changed before terminal operation could be dispatched/i.test(
          exitedGuardMessage
        ),
        'backend exit must invalidate every lease captured for the live runtime'
      )
      const retainedTabGuard = service.createTerminalRuntimeGuard(config.id)
      service.kill(config.id, retainedTabGuard)
      const replacementCreate = service.createTerminal({
        ...config,
        title: 'Restart Kill Race Replacement'
      })
      backend.releaseNextSpawn()
      const replacement = await replacementCreate

      assertEqual(
        backend.getSpawnConfigs().filter((entry) => entry.id === config.id).length,
        3,
        'initial, stale restart, and explicit replacement should each spawn once'
      )
      assertEqual(
        service.getTerminalById(config.id),
        replacement,
        'the stale auto-restart catch path must not roll back the replacement tab'
      )
      assertEqual(
        replacement.runtimeState,
        'ready',
        'the explicit replacement should remain command-ready'
      )
    })

    await runCase('a local shell that has ended while it is registered leaves an ended tab, and one start', async () => {
      const backend = new FakeTerminalBackend()
      const service = createService(stateFilePath, backend)
      const terminalId = 'local-sync-registration-exit'
      backend.emitSynchronousExitOnNextRegistration(130)

      await service.createTerminal({
        type: 'local',
        id: terminalId,
        title: 'Sync Registration Exit',
        cols: 80,
        rows: 24
      })
      await sleep(50)
      assertEqual(
        backend.getSpawnConfigs().filter((entry) => entry.id === terminalId).length,
        1,
        'a shell that ends at once should not be started again'
      )
      const tab = service.getTerminalById(terminalId)
      assertEqual(tab?.runtimeState, 'exited', 'nothing after the registration may make the tab ready again')
      assertEqual(tab?.lastExitCode, 130, 'the tab should keep the exit code')
      assertEqual(
        service.getTerminalRuntimeSnapshot(terminalId)?.canRunCommand,
        false,
        'an ended tab takes no command'
      )
    })

    await runCase('a delayed old exit callback cannot erase a same-pty-id replacement', async () => {
      const backend = new FakeTerminalBackend()
      backend.setEmitExitOnKill(false)
      const service = createService(stateFilePath, backend)
      const config = {
        type: 'local' as const,
        id: 'local-delayed-old-exit',
        title: 'Delayed Old Exit',
        cols: 80,
        rows: 24
      }

      await service.createTerminal(config)
      const oldExitCallbacks = backend.captureExitCallbacksForTerminalId(
        config.id
      )
      const oldGeneration = service.getTerminalRuntimeGeneration(config.id)
      service.kill(config.id)
      const replacement = await service.createTerminal(config)
      const replacementGeneration = service.getTerminalRuntimeGeneration(
        config.id
      )

      oldExitCallbacks.forEach((callback) => callback(137))
      await sleep(0)
      assertCondition(
        replacementGeneration !== oldGeneration,
        'same pty-id recreation must still receive a fresh runtime generation'
      )
      assertEqual(
        service.getTerminalById(config.id),
        replacement,
        'the old generation exit callback must not remove replacement state'
      )
      assertEqual(
        replacement.runtimeState,
        'ready',
        'the delayed old callback must not mark the replacement exited'
      )
      assertEqual(
        backend.getSpawnConfigs().filter((entry) => entry.id === config.id).length,
        2,
        'the stale callback must not schedule an extra auto-restart'
      )
    })

    await runCase('killed local terminals are removed instead of auto-restarted', async () => {
      const backend = new FakeTerminalBackend()
      const service = createService(stateFilePath, backend)

      await service.createTerminal({
        type: 'local',
        id: 'local-user-closed',
        title: 'Local User Closed',
        cols: 80,
        rows: 24
      })

      service.kill('local-user-closed')
      await sleep(20)

      assertCondition(
        !service.getDisplayTerminals().some((terminal) => terminal.id === 'local-user-closed'),
        'user-closed local tab should be removed from display inventory'
      )
      assertEqual(
        backend.getSpawnConfigs().filter((config) => config.id === 'local-user-closed').length,
        1,
        'user-closed local tab should not be respawned'
      )
    })

    await runCase('reconnectTerminal respawns an exited ssh tab with the same terminal id', async () => {
      const backend = new FakeTerminalBackend()
      backend.setRemoteOsForTerminalId('ssh-reconnect-same-id', 'windows')
      backend.setSystemInfoForTerminalId('ssh-reconnect-same-id', {
        os: 'Windows',
        platform: 'win32',
        release: '10.0.19045',
        arch: 'x64',
        hostname: 'old-windows-host',
        isRemote: true,
        shell: 'powershell.exe'
      })
      const service = createService(stateFilePath, backend)

      await service.createTerminal({
        type: 'ssh',
        id: 'ssh-reconnect-same-id',
        title: 'SSH Reconnect',
        host: '10.0.0.5',
        port: 22,
        username: 'root',
        authMethod: 'password',
        password: 'secret',
        cols: 80,
        rows: 24
      })

      backend.setInitializationStateForTerminalId(
        'ssh-reconnect-same-id',
        'ready'
      )
      backend.emitDataForTerminalId('ssh-reconnect-same-id', 'ready\r\n')
      await sleep(20)

      let tab = service
        .getDisplayTerminals()
        .find((terminal) => terminal.id === 'ssh-reconnect-same-id')
      assertEqual(tab?.runtimeState, 'ready', 'ssh tab should become ready before disconnect')

      backend.emitExitForTerminalId('ssh-reconnect-same-id', 255)
      tab = service
        .getDisplayTerminals()
        .find((terminal) => terminal.id === 'ssh-reconnect-same-id')
      assertEqual(tab?.runtimeState, 'exited', 'ssh tab should stay in the inventory after disconnect')
      assertEqual(tab?.lastExitCode, 255, 'disconnect exit code should be retained before reconnect')
      let runtimeSnapshot = service.getTerminalRuntimeSnapshot('ssh-reconnect-same-id')
      assertEqual(runtimeSnapshot?.runtimeState, 'exited', 'runtime snapshot should report disconnected ssh tab')
      assertEqual(runtimeSnapshot?.reconnectable, true, 'disconnected ssh tab with config should be reconnectable')
      assertEqual(runtimeSnapshot?.canRunCommand, false, 'disconnected ssh tab should not accept commands')
      assertEqual(runtimeSnapshot?.canUseFilesystem, false, 'disconnected ssh tab should not expose filesystem operations')

      backend.setRemoteOsForTerminalId('ssh-reconnect-same-id', 'unix')
      backend.setSystemInfoForTerminalId('ssh-reconnect-same-id', {
        os: 'Linux',
        platform: 'linux',
        release: '6.8.0',
        arch: 'x64',
        hostname: 'new-unix-host',
        isRemote: true,
        shell: '/bin/bash'
      })

      const reconnected = await service.reconnectTerminal(
        'ssh-reconnect-same-id'
      )
      assertEqual(
        reconnected.id,
        'ssh-reconnect-same-id',
        'reconnect should preserve the terminal tab id'
      )
      assertEqual(
        backend
          .getSpawnConfigs()
          .filter((config) => config.id === 'ssh-reconnect-same-id').length,
        2,
        'reconnect should spawn a new backend runtime for the same id'
      )

      tab = service
        .getDisplayTerminals()
        .find((terminal) => terminal.id === 'ssh-reconnect-same-id')
      assertEqual(tab?.runtimeState, 'initializing', 'reconnect should mark the existing tab as reconnecting')
      assertEqual(tab?.lastExitCode, undefined, 'successful reconnect attempt should clear the old exit code')
      runtimeSnapshot = service.getTerminalRuntimeSnapshot('ssh-reconnect-same-id')
      assertEqual(runtimeSnapshot?.runtimeState, 'initializing', 'runtime snapshot should report reconnect initialization')
      assertEqual(runtimeSnapshot?.reconnectable, false, 'initializing ssh tab should not start another reconnect')
      assertEqual(runtimeSnapshot?.canUseFilesystem, false, 'initializing ssh tab should not expose filesystem operations')

      backend.setInitializationStateForTerminalId(
        'ssh-reconnect-same-id',
        'ready'
      )
      backend.emitDataForTerminalId('ssh-reconnect-same-id', 'ready again\r\n')
      await sleep(20)

      tab = service
        .getDisplayTerminals()
        .find((terminal) => terminal.id === 'ssh-reconnect-same-id')
      assertEqual(
        tab?.runtimeState,
        'ready',
        'reconnected ssh tab should return to ready after backend initialization'
      )
      assertCondition(
        service.getBufferDelta('ssh-reconnect-same-id', 0).includes('ready again'),
        'reconnected runtime should continue streaming data to the same terminal buffer'
      )
      runtimeSnapshot = service.getTerminalRuntimeSnapshot('ssh-reconnect-same-id')
      assertEqual(runtimeSnapshot?.runtimeState, 'ready', 'runtime snapshot should report reconnected tab ready')
      assertEqual(runtimeSnapshot?.canRunCommand, true, 'ready ssh tab should accept commands')
      assertEqual(runtimeSnapshot?.canUseFilesystem, true, 'ready ssh tab should expose filesystem operations')
      assertEqual(
        service.getRenderMetadata('ssh-reconnect-same-id').remoteOs,
        'unix',
        'reconnect should hydrate metadata from the replacement PTY runtime'
      )
      assertEqual(
        service.getRenderMetadata('ssh-reconnect-same-id').windowsRelease,
        undefined,
        'reconnect should not leak the previous Windows build into a new runtime'
      )
    })

    await runCase('kill fences a deferred reconnect before same-id recreation binds', async () => {
      const backend = new FakeTerminalBackend()
      backend.setEmitExitOnKill(false)
      const service = createService(stateFilePath, backend)
      const config = {
        type: 'ssh' as const,
        id: 'ssh-reconnect-kill-race',
        title: 'Reconnect Kill Race',
        host: '10.0.0.15',
        port: 22,
        username: 'root',
        authMethod: 'password' as const,
        password: 'secret',
        cols: 80,
        rows: 24
      }

      await service.createTerminal(config)
      backend.emitExitForTerminalId(config.id, 255)
      const exitedGuard = service.createTerminalRuntimeGuard(config.id)
      backend.deferNextSpawn()
      const staleReconnect = service.reconnectTerminal(
        config.id,
        exitedGuard
      )
      const staleReconnectRejected = assertRejects(
        staleReconnect,
        /changed before terminal reconnect binding could be dispatched/i,
        'kill during reconnect spawn should reject the stale reconnect'
      )
      await waitUntil(
        () => backend.getPendingSpawnCount() === 1,
        'SSH reconnect did not enter the deferred spawn window'
      )

      service.kill(config.id, exitedGuard)
      const replacementCreate = service.createTerminal({
        ...config,
        title: 'Reconnect Kill Race Replacement'
      })
      backend.releaseNextSpawn()
      await staleReconnectRejected
      const replacement = await replacementCreate

      assertEqual(
        service.getTerminalById(config.id),
        replacement,
        'stale reconnect rollback must not overwrite the replacement tab'
      )
      assertEqual(
        replacement.runtimeState,
        'initializing',
        'the replacement SSH runtime should retain its own initialization state'
      )
      assertEqual(
        backend.getSpawnConfigs().filter((entry) => entry.id === config.id).length,
        3,
        'initial, stale reconnect, and explicit replacement should each spawn once'
      )
    })

    await runCase('ssh reconnect waits for failed headless parser reconstruction', async () => {
      const backend = new FakeTerminalBackend()
      const service = createService(stateFilePath, backend)
      const terminalId = 'ssh-headless-parser-rebuild'

      await service.createTerminal({
        type: 'ssh',
        id: terminalId,
        title: 'SSH Headless Parser Rebuild',
        host: '10.0.0.9',
        port: 22,
        username: 'root',
        authMethod: 'password',
        password: 'secret',
        cols: 80,
        rows: 24
      })
      backend.setInitializationStateForTerminalId(terminalId, 'ready')
      backend.emitDataForTerminalId(terminalId, 'ssh-before-parser-failure\r\n')
      await (service as any).output.flowControllers
        .get(terminalId)
        .waitForDrain(2_000)

      const retiringHeadless = (service as any).screens.getHeadless(terminalId)
      const originalWrite = retiringHeadless.write.bind(retiringHeadless)
      retiringHeadless.write = (data: string, callback?: () => void): void => {
        if (data.includes('ssh-trigger-parser-failure')) {
          throw new Error('simulated ssh headless parser failure')
        }
        originalWrite(data, callback)
      }
      backend.emitDataForTerminalId(
        terminalId,
        'ssh-trigger-parser-failure\r\n'
      )
      await sleep(50)
      assertEqual(
        service.getTerminalRuntimeSnapshot(terminalId)?.runtimeState,
        'exited',
        'SSH output failure must leave the tab disconnected until explicit reconnect'
      )

      await service.reconnectTerminal(terminalId)
      const replacementHeadless = (service as any).screens.getHeadless(terminalId)
      assertCondition(
        replacementHeadless !== retiringHeadless,
        'SSH reconnect must not bind a new runtime to the poisoned headless parser'
      )
      const rebuiltOutput = service.getRecentOutput(terminalId, 200)
      assertCondition(
        rebuiltOutput.includes('ssh-before-parser-failure') &&
          rebuiltOutput.includes('ssh-trigger-parser-failure') &&
          rebuiltOutput.includes('Terminal output parser failed'),
        'SSH headless reconstruction must retain the display-equivalent failure tail'
      )

      backend.setInitializationStateForTerminalId(terminalId, 'ready')
      backend.emitDataForTerminalId(terminalId, 'ssh-after-parser-reconnect\r\n')
      await (service as any).output.flowControllers
        .get(terminalId)
        .waitForDrain(2_000)
      assertCondition(
        service.getRecentOutput(terminalId, 200).includes(
          'ssh-after-parser-reconnect'
        ),
        'fresh SSH headless parser must continue after reconnect'
      )
    })

    await runCase('reconnect ignores delayed metadata from a reused ssh pty id', async () => {
      const backend = new FakeTerminalBackend()
      backend.setRemoteOsForTerminalId('ssh-reconnect-generation', undefined)
      backend.delaySystemInfoForTerminalId('ssh-reconnect-generation')
      const service = createService(stateFilePath, backend)

      await service.createTerminal({
        type: 'ssh',
        id: 'ssh-reconnect-generation',
        title: 'SSH Reconnect Generation',
        host: '10.0.0.6',
        port: 22,
        username: 'root',
        authMethod: 'password',
        password: 'secret',
        cols: 80,
        rows: 24
      })
      backend.emitExitForTerminalId('ssh-reconnect-generation', 255)
      await service.reconnectTerminal('ssh-reconnect-generation')

      backend.resolveNextSystemInfoForTerminalId('ssh-reconnect-generation', {
        os: 'Windows',
        platform: 'win32',
        release: '10.0.19045',
        arch: 'x64',
        hostname: 'stale-windows-runtime',
        isRemote: true,
        shell: 'powershell.exe'
      })
      await sleep(10)
      assertEqual(
        service.getDisplayTerminals().find(
          (terminal) => terminal.id === 'ssh-reconnect-generation'
        )?.systemInfo,
        undefined,
        'metadata from the previous runtime generation must be ignored'
      )

      backend.resolveNextSystemInfoForTerminalId('ssh-reconnect-generation', {
        os: 'Linux',
        platform: 'linux',
        release: '6.8.0',
        arch: 'x64',
        hostname: 'current-unix-runtime',
        isRemote: true,
        shell: '/bin/bash'
      })
      await sleep(10)
      assertEqual(
        service.getRenderMetadata('ssh-reconnect-generation').remoteOs,
        'unix',
        'metadata from the current runtime generation should be accepted'
      )
      assertEqual(
        service.getRenderMetadata('ssh-reconnect-generation').windowsRelease,
        undefined,
        'stale Windows build metadata must not leak across the reconnect'
      )
    })

    await runCase('recreated terminal id rejects metadata from the killed runtime', async () => {
      const backend = new FakeTerminalBackend()
      backend.setRemoteOsForTerminalId('ssh-recreate-generation', undefined)
      backend.delaySystemInfoForTerminalId('ssh-recreate-generation')
      const service = createService(stateFilePath, backend)
      const config = {
        type: 'ssh' as const,
        id: 'ssh-recreate-generation',
        title: 'SSH Recreate Generation',
        host: '10.0.0.7',
        port: 22,
        username: 'root',
        authMethod: 'password' as const,
        password: 'secret',
        cols: 80,
        rows: 24
      }

      await service.createTerminal(config)
      service.kill(config.id)
      backend.setRemoteOsForTerminalId(config.id, undefined)
      await service.createTerminal(config)

      backend.resolveNextSystemInfoForTerminalId(config.id, {
        os: 'Windows',
        platform: 'win32',
        release: '10.0.19045',
        arch: 'x64',
        hostname: 'killed-windows-runtime',
        isRemote: true,
        shell: 'powershell.exe'
      })
      await sleep(10)
      assertEqual(
        service.getDisplayTerminals().find(
          (terminal) => terminal.id === config.id
        )?.systemInfo,
        undefined,
        'a killed runtime token must never match a recreated terminal id'
      )

      backend.resolveNextSystemInfoForTerminalId(config.id, {
        os: 'Linux',
        platform: 'linux',
        release: '6.8.0',
        arch: 'x64',
        hostname: 'recreated-unix-runtime',
        isRemote: true,
        shell: '/bin/bash'
      })
      await sleep(10)
      assertEqual(
        service.getRenderMetadata(config.id).remoteOs,
        'unix',
        'the recreated runtime should accept only its own metadata result'
      )
    })

    await runCase('reconnectTerminal restores exited state when respawn fails synchronously', async () => {
      const backend = new FakeTerminalBackend()
      const service = createService(stateFilePath, backend)

      await service.createTerminal({
        type: 'ssh',
        id: 'ssh-reconnect-fail',
        title: 'SSH Reconnect Fail',
        host: '10.0.0.5',
        port: 22,
        username: 'root',
        authMethod: 'password',
        password: 'secret',
        cols: 80,
        rows: 24
      })
      backend.emitExitForTerminalId('ssh-reconnect-fail', 19)
      backend.failSpawnForTerminalId('ssh-reconnect-fail')

      await assertRejects(
        service.reconnectTerminal('ssh-reconnect-fail'),
        /intentional spawn failure/,
        'failed reconnect should reject with backend spawn error'
      )

      const tab = service
        .getDisplayTerminals()
        .find((terminal) => terminal.id === 'ssh-reconnect-fail')
      assertEqual(tab?.runtimeState, 'exited', 'failed reconnect should restore exited runtime state')
      assertEqual(tab?.lastExitCode, 19, 'failed reconnect should retain the previous exit code')
    })

    await runCase('monitor identity scopes ssh tabs by username on the same host', async () => {
      const backend = new FakeTerminalBackend()
      const service = createService(stateFilePath, backend)

      await service.createTerminal({
        type: 'ssh',
        id: 'ssh-root',
        title: 'Root',
        host: 'shared.example.com',
        port: 22,
        username: 'root',
        authMethod: 'password',
        password: 'secret',
        cols: 80,
        rows: 24,
      } as any)

      await service.createTerminal({
        type: 'ssh',
        id: 'ssh-app',
        title: 'App',
        host: 'shared.example.com',
        port: 22,
        username: 'app',
        authMethod: 'password',
        password: 'secret',
        cols: 80,
        rows: 24,
      } as any)

      assertEqual(
        service.getMonitorIdentity('ssh-root'),
        'ssh://root@shared.example.com:22',
        'monitor identity should include the ssh username for privileged session isolation'
      )
      assertEqual(
        service.getMonitorIdentity('ssh-app'),
        'ssh://app@shared.example.com:22',
        'monitor identity should distinguish different usernames on the same host'
      )
    })

    await runCase('terminal-only configs survive persistence and restore', async () => {
      const backend1 = new FakeTerminalBackend()
      const service1 = createService(stateFilePath, backend1)
      ;(service1 as any).backends.set('serial', new FakeTerminalOnlyBackend())

      await service1.createTerminal({
        type: 'serial',
        id: 'serial-restore-a',
        title: 'Serial Restore A',
        cols: 96,
        rows: 28,
        devicePath: '/dev/tty.usbserial-A',
        baudRate: 115200
      } as any)
      service1.flushPersistedState()

      const store = new TerminalStateStore(stateFilePath)
      const snapshot = store.load()
      const serialRecord = snapshot.find((item) => item.id === 'serial-restore-a')
      assertCondition(
        !!serialRecord,
        'terminal-only config should remain in persisted terminal state'
      )
      assertEqual(
        serialRecord?.config.type,
        'serial',
        'persisted terminal-only config should keep its original type'
      )
      assertEqual(
        (serialRecord?.config as any).devicePath,
        '/dev/tty.usbserial-A',
        'persisted terminal-only config should preserve backend-specific fields'
      )

      const backend2 = new FakeTerminalBackend()
      const service2 = createService(stateFilePath, backend2)
      ;(service2 as any).backends.set('serial', new FakeTerminalOnlyBackend())

      const restore = await service2.restorePersistedTerminals()
      assertCondition(
        restore.restored.includes('serial-restore-a'),
        'terminal-only config should restore when its backend is registered'
      )
      assertCondition(
        service2.getDisplayTerminals().some((terminal) => terminal.id === 'serial-restore-a'),
        'restored terminal-only tab should exist in display inventory after restart'
      )
    })

    await runCase('sidecar-backed windows file operations refresh cwd and home before resolving paths', async () => {
      const backend = new FakeTerminalBackend()
      backend.setRemoteOsForTerminalId('ssh-win-sidecar-fs', 'windows')
      backend.setSystemInfoForTerminalId('ssh-win-sidecar-fs', {
        os: 'Windows',
        platform: 'win32',
        release: '10.0.14393.0',
        arch: 'x64',
        hostname: 'ws2016',
        isRemote: true,
        shell: 'powershell.exe'
      })
      const service = createService(stateFilePath, backend)

      await service.createTerminal({
        type: 'ssh',
        id: 'ssh-win-sidecar-fs',
        title: 'Windows Sidecar FS',
        host: '192.168.64.11',
        port: 22,
        username: 'Administrator',
        authMethod: 'password',
        password: 'secret',
        cols: 120,
        rows: 32
      })
      backend.setInitializationStateForTerminalId(
        'ssh-win-sidecar-fs',
        'ready'
      )
      backend.emitDataForTerminalId(
        'ssh-win-sidecar-fs',
        'PowerShell ready\r\n'
      )
      await sleep(0)

      backend.setCwdForTerminalId('ssh-win-sidecar-fs', 'C:\\Users\\Administrator')
      backend.setHomeDirForTerminalId('ssh-win-sidecar-fs', 'C:\\Users\\Administrator')
      backend.setRefreshSessionStateForTerminalId('ssh-win-sidecar-fs', () => {
        backend.setCwdForTerminalId('ssh-win-sidecar-fs', 'C:\\Windows')
        backend.setHomeDirForTerminalId('ssh-win-sidecar-fs', 'C:\\Users\\Administrator')
      })

      const listed = await service.listDirectory('ssh-win-sidecar-fs')
      const resolvedRelative = await service.resolvePathForFileSystem('ssh-win-sidecar-fs', 'System32')
      const resolvedHome = await service.resolvePathForFileSystem('ssh-win-sidecar-fs', '~\\Desktop')

      assertEqual(
        listed.path,
        'C:\\Windows',
        'default directory listing should use the refreshed sidecar cwd after manual prompt changes'
      )
      assertEqual(
        backend.getLastListDirectoryCall()?.dirPath,
        'C:\\Windows',
        'filesystem backend should receive the refreshed cwd for implicit listings'
      )
      assertEqual(
        resolvedRelative,
        'C:\\Windows\\System32',
        'relative path resolution should use the refreshed sidecar cwd'
      )
      assertEqual(
        resolvedHome,
        'C:\\Users\\Administrator\\Desktop',
        'home expansion should use the refreshed sidecar home directory'
      )
    })

    await runCase('terminal tab broadcasts include monitor identity for agent-created SSH tabs', async () => {
      const backend = new FakeTerminalBackend()
      const service = createService(stateFilePath, backend)
      const tabEvents: Array<{
        terminals: Array<{ id: string; monitorIdentity?: string }>
      }> = []
      service.setRawEventPublisher((channel, payload) => {
        if (channel === 'terminal:tabs') {
          tabEvents.push(
            payload as {
              terminals: Array<{ id: string; monitorIdentity?: string }>
            }
          )
        }
      })

      await service.createTerminal({
        type: 'ssh',
        id: 'ssh-agent-created-monitor',
        title: 'Agent Created Monitor',
        host: '10.0.0.9',
        port: 2222,
        username: 'deploy',
        authMethod: 'password',
        password: 'secret',
        cols: 80,
        rows: 24
      })

      assertCondition(
        tabEvents.some((event) =>
          event.terminals.some(
            (terminal) =>
              terminal.id === 'ssh-agent-created-monitor' && terminal.monitorIdentity === 'ssh://deploy@10.0.0.9:2222'
          )
        ),
        'terminal:tabs should carry the same monitor identity as terminal:list'
      )
    })

    await runCase('closing a terminal completes and removes its active command callback', async () => {
      const backend = new FakeTerminalBackend()
      backend.setEmitExitOnKill(false)
      const service = createService(stateFilePath, backend)
      service.setRawEventPublisher(() => {})
      const terminal = await service.createTerminal({
        type: 'local',
        id: 'local-agent-close-active-task',
        title: 'Agent Close Active Task',
        cols: 80,
        rows: 24
      })
      terminal.runtimeState = 'ready'
      terminal.isInitializing = false

      let completionResult:
        | {
            exitCode?: number
            history_command_match_id: string
            runtimeBoundary?: boolean
          }
        | undefined
      let callbackObservedCleanState = false
      const taskId = await service.runCommandNoWait(terminal.id, 'sleep 60', (result) => {
        completionResult = result
        callbackObservedCleanState =
          !(service as any).commandTasks.hasActiveRun(terminal.id) && !(service as any).commandTasks.liveTasks.has(terminal.id)
      })

      service.kill(terminal.id)

      assertEqual(
        completionResult?.history_command_match_id,
        taskId,
        'terminal close should finish the registered command callback'
      )
      assertEqual(completionResult?.exitCode, -2, 'terminal close should report an aborted command exit code')
      assertEqual(
        completionResult?.runtimeBoundary,
        true,
        'terminal close should report that the active command did not reach a definitive completion boundary'
      )
      assertEqual(
        countPendingCompletionCallbacks(service),
        0,
        'terminal close should not leak command completion callbacks'
      )
      assertEqual(
        callbackObservedCleanState,
        true,
        'terminal close should detach task state before notifying completion listeners'
      )
      assertEqual(
        service.getCommandOutputSnapshot(terminal.id, taskId)?.executionState,
        'outcome_unknown',
        'terminal close should leave a read-only historical snapshot addressable by exact terminal id'
      )
      assertEqual(
        service.getCommandOutputSnapshot(terminal.id, taskId)?.capture.reason,
        'runtime_boundary',
        'the detached snapshot must preserve why capture ended without a trusted boundary'
      )
      assertEqual(
        (service as any).commandTasks.detachedTasks.has(terminal.id),
        true,
        'closed command history should use a detached namespace'
      )
    })

    await runCase('closing a terminal resolves an in-flight command wait as aborted', async () => {
      const backend = new FakeTerminalBackend()
      const service = createService(stateFilePath, backend)
      service.setRawEventPublisher(() => {})
      const terminal = await service.createTerminal({
        type: 'local',
        id: 'local-agent-close-waiting-task',
        title: 'Agent Close Waiting Task',
        cols: 80,
        rows: 24
      })
      terminal.runtimeState = 'ready'
      terminal.isInitializing = false

      const taskId = await service.runCommandNoWait(terminal.id, 'sleep 60')
      const waitingResult = service.waitForTask(terminal.id, taskId)

      service.kill(terminal.id)
      const result = await Promise.race([
        waitingResult,
        sleep(2_000).then(() => {
          throw new Error('command wait did not settle after its terminal was closed')
        })
      ])

      assertEqual(
        result.history_command_match_id,
        taskId,
        'terminal close should settle the same in-flight command task'
      )
      assertEqual(result.exitCode, -2, 'terminal close should resolve a waiting command with the aborted exit code')
      assertEqual(
        result.runtimeBoundary,
        true,
        'terminal close should preserve the unknown command outcome boundary for waiters'
      )
      assertCondition(
        /terminal tab was closed/i.test(result.terminalStatus || ''),
        'terminal close should explain why the waiting command was aborted without forging stdout'
      )
      assertEqual(result.stdoutDelta, '', 'terminal lifecycle status must not become captured command output')
      assertEqual(
        (service as any).commandTasks.liveTasks.has(terminal.id),
        false,
        'settling a closed command wait should remove the live execution namespace'
      )
      assertEqual(
        service.getCommandTask(terminal.id, taskId)?.id,
        taskId,
        'settling a closed command wait should retain bounded read-only history'
      )
      assertEqual(
        (service as any).commandTasks.hasActiveRun(terminal.id),
        false,
        'settling a closed command wait should clear the active task index'
      )
    })

    await runCase('failed backend kill restores the active command callback', async () => {
      const backend = new FakeTerminalBackend()
      const service = createService(stateFilePath, backend)
      service.setRawEventPublisher(() => {})
      const terminal = await service.createTerminal({
        type: 'local',
        id: 'local-agent-close-kill-failure',
        title: 'Agent Close Kill Failure',
        cols: 80,
        rows: 24
      })
      terminal.runtimeState = 'ready'
      terminal.isInitializing = false
      await service.runCommandNoWait(terminal.id, 'sleep 60', () => {})

      backend.setThrowOnKill(true)
      let failureMessage = ''
      try {
        service.kill(terminal.id)
      } catch (error) {
        failureMessage = error instanceof Error ? error.message : String(error)
      }

      assertCondition(
        /simulated backend kill failure/.test(failureMessage),
        'backend kill error should still be reported to the caller'
      )
      assertEqual(
        countPendingCompletionCallbacks(service),
        1,
        'failed close should restore the still-active command callback'
      )
      assertCondition(
        service.getTerminalRuntimeSnapshot(terminal.id) !== null,
        'failed close should keep the terminal tab available'
      )

      backend.setThrowOnKill(false)
      service.kill(terminal.id)
    })
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
}

void run()
  .then(() => {
    console.log('All terminal persistence extreme tests passed.')
  })
  .catch((error) => {
    console.error(error)
    throw error
  })
