import assert from 'node:assert/strict'
import type { CommandResult, TerminalConfig } from '../../types'
import { TerminalService } from '../TerminalService'

/**
 * Every piece of per-terminal state must have a declared lifetime.
 *
 * The spec does not trust the owners' own cleanup methods: it walks everything
 * reachable from the service and reports each Map or Set that still knows a
 * terminal or command id. The lists below are the complete declaration. When a
 * case fails after a change, decide which list the new state belongs to and make
 * its owner drop it there; do not just add it to a list.
 */

/** Kept while the tab is open, whatever happens to its backend process. */
const TAB_LIFETIME = [
  'CommandTaskStore.captures',
  'CommandTaskStore.liveTasks',
  'TerminalActivityStore.activitiesByTerminal',
  'TerminalActivityStore.activityById',
  'TerminalLifecycleCoordinator.records',
  'TerminalRegistry.records',
  'TerminalScreenStore.screens',
  'TerminalScreenStore.selections',
]

/** Kept after the tab is closed, on purpose. */
const SURVIVES_CLOSE = [
  // Chat messages still read the output of closed tabs; bounded by retention.
  'CommandTaskStore.captures',
  'CommandTaskStore.detachedTasks',
  // An id must never name a second command in this process.
  'CommandTaskStore.issuedTaskIds',
  // The visible xterm outlives the backend and may attach to a reused id.
  'TerminalOutputPipeline.rendererConsumers',
]

/**
 * A close whose backend exits synchronously interrupts the drain of that exit.
 * Its promise settles by itself, a few microtasks later.
 */
const SETTLES_AFTER_CLOSE = ['TerminalOutputPipeline.retiringDrains']

/** Modules with keyed state that release it themselves instead of being driven. */
const SELF_RELEASING_MODULES = [
  'PromptFileIoQueue',
  'TerminalLifecycleCoordinator',
]

/** Keyed state that is not about one terminal. */
const NOT_PER_TERMINAL = [
  'CommandTaskStore.issuedTaskIds',
  'TerminalBackendRegistry.backends',
  'TerminalRuntimeRetirement.closedListeners',
  'TerminalRuntimeRetirement.stoppingTerminalIds',
]

const TOKEN = 'abcdef0123456789abcdef0123456789'

const marker = (
  kind: 'preexec' | 'preend' | 'precmd' | 'inputidle',
  fields: Record<string, string | number>
): string =>
  `\x1b]1337;gyshell_${TOKEN}_${kind};${Object.entries(fields)
    .map(([key, value]) => `${key}=${value}`)
    .join(';')}\x07`

interface FakeSession {
  terminalId: string
  onData: (data: string) => void
  onExit: (code: number) => void
}

/** A backend whose shell only says what the case tells it to say. */
class ScriptedBackend {
  readonly writes: string[] = []
  readonly files = new Map<string, string>()
  spawnGate: Promise<void> | undefined
  prepareGate: Promise<void> | undefined
  fileGate: Promise<void> | undefined
  exitsOnKill = true
  private spawnCount = 0
  private readonly sessions = new Map<string, FakeSession>()

  constructor(private readonly shell: 'unix' | 'powershell-sidecar') {}

  async spawn(config: TerminalConfig): Promise<string> {
    await this.spawnGate
    this.spawnCount += 1
    const ptyId = `${config.id}#pty${this.spawnCount}`
    this.sessions.set(ptyId, {
      terminalId: config.id,
      onData: () => {},
      onExit: () => {},
    })
    return ptyId
  }

  write(_ptyId: string, data: string): void {
    this.writes.push(data)
  }

  resize(): void {}

  requestRepaint(): void {}

  usesPseudoconsoleViewport(): boolean {
    return this.shell === 'powershell-sidecar'
  }

  kill(ptyId: string): void {
    if (this.exitsOnKill) this.exit(ptyId, 0)
  }

  onData(ptyId: string, callback: (data: string) => void): void {
    this.sessions.get(ptyId)!.onData = callback
  }

  onExit(ptyId: string, callback: (code: number) => void): void {
    this.sessions.get(ptyId)!.onExit = callback
  }

  getInitializationState(): 'ready' {
    return 'ready'
  }

  getCwd(): string {
    return '/work'
  }

  async getHomeDir(): Promise<string> {
    return '/home/me'
  }

  getRemoteOs(): 'unix' | 'windows' {
    return this.shell === 'unix' ? 'unix' : 'windows'
  }

  async getSystemInfo(): Promise<undefined> {
    return undefined
  }

  getCommandProtocolAvailability(): boolean {
    return true
  }

  getCommandProtocolToken(): string {
    return TOKEN
  }

  getCommandShellFamily(): 'unix' | 'powershell' {
    return this.shell === 'unix' ? 'unix' : 'powershell'
  }

  getCommandTrackingMode(): 'windows-powershell-sidecar' | undefined {
    return this.shell === 'unix' ? undefined : 'windows-powershell-sidecar'
  }

  getInitialCommandTrackingToken(): unknown {
    return this.shell === 'unix'
      ? undefined
      : { mode: 'windows-powershell-sidecar', baselineSequence: 1 }
  }

  async commitPowerShellInputRevision(): Promise<void> {}

  async prepareCommandTracking(ptyId: string): Promise<unknown> {
    await this.prepareGate
    if (this.shell === 'unix') return undefined
    return {
      mode: 'windows-powershell-sidecar',
      baselineSequence: 1,
      dispatchMode: 'prompt-file',
      dispatchInput: '. $global:__fake_dispatch',
      displayMode: 'synthetic-transcript',
      commandRequestPath: `${ptyId}/request`,
      commandOutputPath: `${ptyId}/output`,
    }
  }

  async pollCommandTracking(): Promise<undefined> {
    return undefined
  }

  async readFile(_ptyId: string, filePath: string): Promise<Buffer> {
    return Buffer.from(this.files.get(filePath) ?? '')
  }

  async writeFile(_ptyId: string, filePath: string): Promise<void> {
    await this.fileGate
    // The scripted shell takes every request at once.
    this.files.set(filePath, '')
  }

  // Present only so that the backend qualifies as a filesystem backend.
  async readFileChunk(): Promise<void> {}
  async writeFileChunk(): Promise<void> {}
  async writeFileBytes(): Promise<void> {}
  async statFile(): Promise<void> {}
  async listDirectory(): Promise<void> {}
  async createDirectory(): Promise<void> {}
  async createFile(): Promise<void> {}
  async deletePath(): Promise<void> {}
  async renamePath(): Promise<void> {}

  getPtyId(terminalId: string): string {
    const ptyId = Array.from(this.sessions)
      .filter(([, session]) => session.terminalId === terminalId)
      .map(([id]) => id)
      .at(-1)
    assert.ok(ptyId, `no session for ${terminalId}`)
    return ptyId
  }

  emit(terminalId: string, data: string): void {
    this.sessions.get(this.getPtyId(terminalId))!.onData(data)
  }

  exit(ptyId: string, code: number): void {
    const session = this.sessions.get(ptyId)
    this.sessions.delete(ptyId)
    // A shell that ends right after its start is not started again: this one has lived for a while.
    const realNow = Date.now
    Date.now = () => realNow() + 10_000
    try {
      session?.onExit(code)
    } finally {
      Date.now = realNow
    }
  }
}

type KeyedState = { name: string; module: string; value: Map<unknown, unknown> | Set<unknown> }

/** All Maps and Sets that are fields of a module reachable from the service. */
const collectKeyedState = (service: TerminalService): KeyedState[] => {
  const found: KeyedState[] = []
  const seen = new Set<unknown>()
  const visit = (value: unknown): void => {
    if (typeof value !== 'object' || value === null || seen.has(value)) return
    seen.add(value)
    if (value instanceof ScriptedBackend) return
    if (value instanceof Map || value instanceof Set) {
      for (const entry of value.values()) visit(entry)
      return
    }
    const module = value.constructor?.name ?? 'Object'
    // xterm's own object graph holds no terminal ids.
    if (module === 'Terminal') return
    for (const [field, child] of Object.entries(value)) {
      if (child instanceof Map || child instanceof Set) {
        found.push({ name: `${module}.${field}`, module, value: child })
      }
      visit(child)
    }
  }
  visit(service)
  return found
}

const mentions = (key: unknown, ids: readonly string[]): boolean =>
  typeof key === 'string' &&
  ids.some((id) => key === id || key.startsWith(`${id}:`))

/** Names of all keyed state that still knows one of the ids. */
const findHolders = (service: TerminalService, ids: readonly string[]): string[] =>
  collectKeyedState(service)
    .filter(({ value }) => Array.from(value.keys()).some((key) => mentions(key, ids)))
    .map(({ name }) => name)
    .sort()

/** Every field that held an id at some point, over all cases. */
const observedHolders = new Set<string>()

const observe = (service: TerminalService, ids: readonly string[]): string[] => {
  const holders = findHolders(service, ids)
  holders.forEach((name) => observedHolders.add(name))
  return holders
}

const assertHeld = (
  service: TerminalService,
  ids: readonly string[],
  expected: readonly string[]
): void => {
  const holders = observe(service, ids)
  for (const name of expected) {
    assert.ok(
      holders.includes(name),
      `the case must exercise ${name}; held: ${holders.join(', ')}`
    )
  }
}

const assertOnlyDeclared = (
  service: TerminalService,
  ids: readonly string[],
  declared: readonly string[],
  moment: string
): void => {
  const undeclared = observe(service, ids).filter((name) => !declared.includes(name))
  assert.deepEqual(undeclared, [], `undeclared state left ${moment}`)
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms))

const waitUntil = async (predicate: () => boolean, what: string): Promise<void> => {
  const deadline = Date.now() + 5_000
  while (!predicate()) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${what}`)
    await sleep(2)
  }
}

const createGate = (): { promise: Promise<void>; open: () => void } => {
  let open: () => void = () => {}
  const promise = new Promise<void>((resolve) => {
    open = resolve
  })
  return { promise, open }
}

const createService = (
  backend: ScriptedBackend,
  options?: ConstructorParameters<typeof TerminalService>[0]
): TerminalService => {
  const service = new TerminalService(options)
  ;(service as any).backends.set('local', backend)
  ;(service as any).backends.set('ssh', backend)
  service.setRawEventPublisher((channel, payload) => {
    if (channel !== 'terminal:data') return
    // A real renderer confirms what it has drawn; without that the exited
    // runtime would keep its output for the full drain timeout.
    const { terminalId, runtimeGeneration, outputSequence } = payload as {
      terminalId: string
      runtimeGeneration: number
      outputSequence: number
    }
    queueMicrotask(() => {
      service.acknowledgeOutput(terminalId, 'renderer', runtimeGeneration, outputSequence)
    })
  })
  return service
}

const sshConfig = (id: string): TerminalConfig => ({
  type: 'ssh',
  id,
  title: id,
  host: '192.0.2.1',
  port: 22,
  username: 'me',
  authMethod: 'password',
  password: 'secret',
  cols: 80,
  rows: 24,
})

const localConfig = (id: string): TerminalConfig => ({
  type: 'local',
  id,
  title: id,
  cols: 80,
  rows: 24,
})

const prompt = (sequence: number, nonce = 'prompt_nonce'): string =>
  `${marker('precmd', { seq: sequence, nonce, ec: 0 })}$ `

const nonceOf = (taskId: string): string => taskId.replace(/-/g, '')

/** Close a tab and let the promises settle that the close itself interrupted. */
const closeAndSettle = async (service: TerminalService, id: string): Promise<void> => {
  service.kill(id)
  await sleep(0)
}

const settleOutput = async (service: TerminalService, id: string): Promise<void> => {
  await (service as any).output.waitForDrain(id, 1_000)
  await waitUntil(
    () => (service as any).output.getRetiringDrain(id) === undefined,
    'the exited runtime to drain'
  )
}

const runCase = async (name: string, fn: () => Promise<void> | void): Promise<void> => {
  await fn()
  console.log(`PASS ${name}`)
}

const run = async (): Promise<void> => {
  await runCase('exit keeps only tab state and close keeps only declared survivors', async () => {
    const backend = new ScriptedBackend('unix')
    const service = createService(backend)
    const id = 'ssh-lifetime'
    const results: CommandResult[] = []

    // Geometry and a renderer may arrive before the tab exists.
    service.resize(id, 100, 30)
    service.attachOutputConsumer(id, 'renderer')
    const spawn = createGate()
    backend.spawnGate = spawn.promise
    assertHeld(service, [id], ['TerminalRegistry.pendingResizes'])
    const creating = service.createTerminal(sshConfig(id))
    await sleep(0)
    assertHeld(service, [id], ['TerminalRegistry.reservedTitles'])
    spawn.open()
    backend.spawnGate = undefined
    await creating

    backend.emit(id, prompt(0))
    service.setSelection(id, 'selected text')
    service.write(id, '\x1b[200~draft')
    service.write(id, ' more\x1b[201~\r')
    backend.emit(id, `${marker('preexec', { seq: 1, nonce: 'manual_nonce' })}manual output\r\n`)
    assertHeld(service, [id], [
      'ShellSessionState.runtimes',
      'TerminalActivityTracker.manualCommands',
      'TerminalInputState.runtimes',
      'TerminalOutputPipeline.flowControllers',
      'TerminalOutputPipeline.writeProgress',
    ])
    backend.emit(id, prompt(1, 'manual_nonce'))

    const finishedTask = await service.runCommandNoWait(id, 'echo done')
    const nonce = nonceOf(finishedTask)
    backend.emit(
      id,
      `${marker('preexec', { seq: 2, nonce })}done\r\n${marker('precmd', { seq: 2, nonce, ec: 0 })}$ `
    )
    assert.equal(service.getCommandTask(id, finishedTask)?.status, 'finished')

    const runningTask = await service.runCommandNoWait(id, 'sleep 60', (result) => {
      results.push(result)
    })
    const ids = [id, finishedTask, runningTask]
    const queuedInput = service.writeInputSequence(id, ['queued', '\r'], { intervalMs: 20 })
    const queuedInputFailure = assert.rejects(queuedInput)
    assertHeld(service, ids, [
      'CommandTaskStore.activeRuns',
      'UnixDispatchEcho.pendingDispatches',
    ])

    backend.exit(backend.getPtyId(id), 7)
    assertHeld(service, ids, ['TerminalOutputPipeline.retiringDrains'])
    await settleOutput(service, id)
    await queuedInputFailure
    assertOnlyDeclared(
      service,
      ids,
      [...TAB_LIFETIME, 'CommandTaskStore.issuedTaskIds', 'TerminalOutputPipeline.rendererConsumers'],
      'after a runtime exit'
    )
    assert.equal(results.length, 1, 'the exit answers the waiting caller once')
    assert.equal(results[0].exitCode, 7)
    assert.equal(service.getSelection(id), 'selected text')

    // The replacement runtime starts clean and is retired by the close.
    await service.reconnectTerminal(id)
    assertHeld(service, [id], ['TerminalOutputPipeline.restoredClears'])
    backend.emit(id, prompt(0))
    // The service isolates itself from a throwing callback, so assert later.
    let heldDuringCallback: string[] = []
    const closingTask = await service.runCommandNoWait(id, 'sleep 60', (result) => {
      results.push(result)
      heldDuringCallback = observe(service, [...ids, result.history_command_match_id])
    })
    service.kill(id)
    assert.deepEqual(
      heldDuringCallback,
      [
        ...SURVIVES_CLOSE,
        ...SETTLES_AFTER_CLOSE,
        // The close itself is still running; it releases its fence last.
        'TerminalLifecycleCoordinator.records',
      ].sort(),
      'the completion callback must see a fully closed tab'
    )
    assertOnlyDeclared(
      service,
      [...ids, closingTask],
      [...SURVIVES_CLOSE, ...SETTLES_AFTER_CLOSE],
      'right after a close'
    )
    await sleep(0)
    assertOnlyDeclared(service, [...ids, closingTask], SURVIVES_CLOSE, 'one turn after a close')
    assert.equal(results.length, 2, 'a close whose backend exits synchronously answers once')
    assert.match(results[1].terminalStatus ?? '', /tab was closed/)
    assert.equal(service.getCommandRecordLocation(id, closingTask), 'detached')

    service.detachOutputConsumer(id, 'renderer')
    await sleep(0)
    assertOnlyDeclared(
      service,
      [id],
      ['CommandTaskStore.detachedTasks'],
      'after the renderer has detached too'
    )
  })

  await runCase('an exit during command preparation releases the start and its waiters', async () => {
    const backend = new ScriptedBackend('unix')
    const service = createService(backend)
    const id = 'ssh-starting'
    await service.createTerminal(sshConfig(id))
    backend.emit(id, prompt(0))

    const prepare = createGate()
    backend.prepareGate = prepare.promise
    const starting = assert.rejects(service.runCommandNoWait(id, 'echo never'))
    service.write(id, 'typed while starting')
    const waiting = assert.rejects(service.writeInputSequence(id, ['waits for the start']))
    assertHeld(service, [id], ['CommandStartGate.reservations'])

    backend.exit(backend.getPtyId(id), 1)
    await settleOutput(service, id)
    await waiting
    assertOnlyDeclared(service, [id], TAB_LIFETIME, 'while the start is still preparing')
    prepare.open()
    await starting
    assert.deepEqual(backend.writes, [], 'nothing may reach a replacement shell')
    await closeAndSettle(service, id)
    assertOnlyDeclared(service, [id], [], 'after closing a tab that ran no command')
  })

  await runCase('PowerShell prompt tracking, prompt files, and the ConPTY shadow end with the runtime', async () => {
    const backend = new ScriptedBackend('powershell-sidecar')
    const service = createService(backend)
    const { timings } = (service as any).executor.deps
    timings.trackingPollIntervalMs = 5
    const id = 'powershell-lifetime'
    await service.createTerminal(localConfig(id))
    backend.emit(id, 'PS C:\\> ')
    await service.writeInputSequence(id, ['Get-Date\r'])
    assertHeld(service, [id], [
      'PseudoconsoleAligner.shadows',
      'WindowsPromptTracker.runtimes',
    ])
    backend.emit(
      id,
      marker('precmd', { seq: 2, nonce: 'manual_prompt', ec: 0 }) +
        marker('inputidle', { seq: 2, rev: 1, nonce: 'manual_input_drained' })
    )
    const requestWrite = createGate()
    backend.fileGate = requestWrite.promise
    const starting = service.runCommandNoWait(id, 'Get-Item .')
    await sleep(0)
    assertHeld(service, [id], ['PromptFileIoQueue.tails'])
    requestWrite.open()
    const taskId = await starting
    const previousRuntime = (service as any).terminals.getRuntimeGeneration(id)

    // A local shell that ends by itself is replaced inside the same tab.
    const spawn = createGate()
    backend.spawnGate = spawn.promise
    backend.exit(backend.getPtyId(id), 0)
    await settleOutput(service, id)
    assertOnlyDeclared(
      service,
      [id, taskId],
      [...TAB_LIFETIME, 'CommandTaskStore.issuedTaskIds'],
      'between two local runtimes'
    )
    spawn.open()
    await waitUntil(
      () => (service as any).terminals.isRuntimeActive(id, service.getTerminalRuntimeGeneration(id)!),
      'the replacement runtime'
    )
    assert.notEqual(service.getTerminalRuntimeGeneration(id), previousRuntime)
    await closeAndSettle(service, id)
    assertOnlyDeclared(service, [id, taskId], SURVIVES_CLOSE, 'after closing the PowerShell tab')
  })

  await runCase('an output failure is remembered for the replacement and forgotten on close', async () => {
    const backend = new ScriptedBackend('unix')
    const service = createService(backend)
    const id = 'ssh-output-failure'
    service.attachOutputConsumer(id, 'renderer')
    await service.createTerminal(sshConfig(id))
    backend.emit(id, prompt(0))
    service.reportOutputConsumerFailure(
      id,
      'renderer',
      service.getTerminalRuntimeGeneration(id)!,
      'parser failed'
    )
    await settleOutput(service, id)
    assertHeld(service, [id], ['TerminalOutputPipeline.failureGenerations'])
    service.detachOutputConsumer(id, 'renderer')
    await closeAndSettle(service, id)
    assertOnlyDeclared(service, [id], [], 'after closing a tab with failed output')
  })

  await runCase('history holds end with the tab, and an owed purge outlives it', async () => {
    const backend = new ScriptedBackend('unix')
    let purgeFails = true
    const stores: any = {
      terminalStateStore: {
        load: () => [{ id: 'restored', config: sshConfig('restored') }],
        save: () => {},
      },
      terminalPersistenceStore: {
        restoreTerminal: () => {
          throw new Error('database is busy')
        },
        deleteTerminalVisibleHistory: () => {
          if (purgeFails) throw new Error('database is busy')
        },
        appendVisibleStream: () => {},
        saveActivity: () => {},
        readActivities: () => [],
        listSessionBoundaries: () => [],
        listAgentCommands: () => [],
        retainTerminals: () => {},
        getPendingUtf8Bytes: () => 0,
        hasPendingWrites: () => false,
        flush: () => {},
        close: () => {},
      },
    }
    const service = createService(backend, stores)
    const restoring = service.restorePersistedTerminals()
    assertHeld(service, ['restored'], ['TerminalPersistenceCoordinator.pendingRestoredRecords'])
    await restoring
    assertHeld(service, ['restored'], ['TerminalPersistenceCoordinator.suspendedTerminalIds'])
    await closeAndSettle(service, 'restored')
    assertOnlyDeclared(
      service,
      ['restored'],
      ['TerminalPersistenceCoordinator.pendingPurgeTerminalIds'],
      'while the purge of the closed tab is owed'
    )
    purgeFails = false
    await closeAndSettle(service, 'restored')
    assertOnlyDeclared(service, ['restored'], [], 'after the purge succeeded')
    service.closePersistedState()
  })

  await runCase('a failed close keeps the running command and its callback', async () => {
    const backend = new ScriptedBackend('unix')
    const service = createService(backend)
    const id = 'ssh-close-fails'
    let answers = 0
    await service.createTerminal(sshConfig(id))
    backend.emit(id, prompt(0))
    const taskId = await service.runCommandNoWait(id, 'sleep 60', () => {
      answers += 1
    })
    const kill = backend.kill.bind(backend)
    backend.kill = () => {
      throw new Error('backend refused')
    }
    assert.throws(() => service.kill(id), /backend refused/)
    assert.equal(service.getActiveTaskId(id), taskId)
    assert.equal(answers, 0)
    backend.kill = kill
    service.kill(id)
    assert.equal(answers, 1)
  })

  await runCase('every module with keyed state is a driven owner or releases itself', () => {
    const service = createService(new ScriptedBackend('unix'))
    const { stateOwners } = (service as any).retirement.deps
    const driven = new Set<unknown>(stateOwners)
    const covered = new Set<string>([
      ...SELF_RELEASING_MODULES,
      // Owned and cleared by TerminalActivityTracker.
      'TerminalActivityStore',
      ...stateOwners.map((owner: object) => owner.constructor.name),
    ])
    const keyedState = collectKeyedState(service)
    assert.ok(driven.size >= 12, 'the owner list must not be empty')
    assert.deepEqual(
      keyedState
        .filter(({ name, module }) => !covered.has(module) && !NOT_PER_TERMINAL.includes(name))
        .map(({ name }) => name),
      [],
      'a module keeps keyed state but is not in stateOwners'
    )
    assert.deepEqual(
      keyedState
        .map(({ name }) => name)
        .filter((name) => !NOT_PER_TERMINAL.includes(name) && !observedHolders.has(name)),
      [],
      'state that no case of this spec exercises; its cleanup is unproven'
    )
  })
}

void run()
  .then(() => {
    console.log('All terminal state lifetime extreme tests passed.')
  })
  .catch((error) => {
    console.error(error)
    process.exit(1)
  })
