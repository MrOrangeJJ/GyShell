import assert from 'node:assert/strict'
import {
  findRecentChatCommandTerminalId,
  resolveChatFileTarget,
  type ChatFileTargetEnvironment,
  type ChatFileTargetStat,
} from './chatFileTarget'

const runCase = async (name: string, fn: () => Promise<void> | void): Promise<void> => {
  await fn()
  console.log(`PASS ${name}`)
}

/** Files that exist per terminal; relative paths resolve against each terminal's cwd. */
const createEnvironment = (options: {
  files: Record<string, string[]>
  cwd?: Record<string, string>
  local?: string | null
  recent?: string | null
  terminals?: Array<{ id: string; supportsFilesystem?: boolean }>
  failing?: string[]
}): { environment: ChatFileTargetEnvironment; statCalls: Array<[string, string]> } => {
  const statCalls: Array<[string, string]> = []
  const terminals =
    options.terminals ??
    Object.keys(options.files).map((id) => ({ id, supportsFilesystem: true }))
  return {
    statCalls,
    environment: {
      terminals: terminals.map((terminal) => ({
        id: terminal.id,
        supportsFilesystem: terminal.supportsFilesystem !== false,
      })),
      preferredLocalTerminalId: options.local ?? null,
      recentChatTerminalId: options.recent ?? null,
      stat: async (terminalId, path): Promise<ChatFileTargetStat> => {
        statCalls.push([terminalId, path])
        if (options.failing?.includes(terminalId)) throw new Error('disconnected')
        const absolute = path.startsWith('/') ? path : `${options.cwd?.[terminalId] ?? '/'}/${path}`
        const exists = options.files[terminalId]?.includes(absolute) ?? false
        return {
          path: absolute,
          exists,
          isDirectory: exists && absolute.endsWith('/dir'),
          ...(exists ? { size: 10 } : {}),
        }
      },
    },
  }
}

const main = async (): Promise<void> => {
  await runCase('an unscoped absolute path means this computer first', async () => {
    const { environment, statCalls } = createEnvironment({
      files: { local: ['/etc/hosts'], ssh: ['/etc/hosts'] },
      local: 'local',
      recent: 'ssh',
    })
    assert.deepEqual(await resolveChatFileTarget(environment, { path: '/etc/hosts' }), {
      ok: true,
      terminalId: 'local',
      path: '/etc/hosts',
      exists: true,
      isDirectory: false,
      size: 10,
    })
    assert.deepEqual(statCalls, [['local', '/etc/hosts']], 'the agent scopes remote files; an unscoped one is local')
  })

  await runCase('a file only on the chat terminal resolves there (a scope the agent left out)', async () => {
    const { environment, statCalls } = createEnvironment({
      files: { local: [], ssh: ['/srv/app.ts'] },
      local: 'local',
      recent: 'ssh',
    })
    const resolution = await resolveChatFileTarget(environment, { path: '/srv/app.ts' })
    assert.equal(resolution.ok && resolution.terminalId, 'ssh')
    assert.equal(resolution.ok && resolution.exists, true)
    assert.deepEqual(statCalls, [['local', '/srv/app.ts'], ['ssh', '/srv/app.ts']])
  })

  await runCase('a cwd-relative path tries the chat terminal first', async () => {
    const { environment, statCalls } = createEnvironment({
      files: { local: ['/home/me/src/a.ts'], ssh: ['/srv/src/a.ts'] },
      cwd: { local: '/home/me', ssh: '/srv' },
      local: 'local',
      recent: 'ssh',
    })
    const resolution = await resolveChatFileTarget(environment, { path: 'src/a.ts' })
    assert.equal(resolution.ok && resolution.path, '/srv/src/a.ts')
    assert.deepEqual(statCalls, [['ssh', 'src/a.ts']])
  })

  await runCase('a scoped link uses only its terminal', async () => {
    const { environment, statCalls } = createEnvironment({
      files: { local: ['/etc/nginx.conf'], ssh: ['/etc/nginx.conf'] },
      local: 'local',
    })
    const resolution = await resolveChatFileTarget(environment, { terminalId: 'ssh', path: '/etc/nginx.conf' })
    assert.equal(resolution.ok && resolution.terminalId, 'ssh')
    assert.deepEqual(statCalls, [['ssh', '/etc/nginx.conf']])
  })

  await runCase('a scoped link to a closed or file-less terminal is refused', async () => {
    const { environment } = createEnvironment({
      files: { local: [] },
      terminals: [{ id: 'local' }, { id: 'serial', supportsFilesystem: false }],
      local: 'local',
    })
    assert.deepEqual(await resolveChatFileTarget(environment, { terminalId: 'gone', path: '/a' }), {
      ok: false,
      reason: 'terminalClosed',
    })
    assert.deepEqual(await resolveChatFileTarget(environment, { terminalId: 'serial', path: '/a' }), {
      ok: false,
      reason: 'terminalClosed',
    })
  })

  await runCase('no usable terminal at all', async () => {
    const { environment } = createEnvironment({ files: {}, local: null, recent: 'gone' })
    assert.deepEqual(await resolveChatFileTarget(environment, { path: '/a' }), {
      ok: false,
      reason: 'noTerminal',
    })
  })

  await runCase('a missing file falls back to the first candidate, not found', async () => {
    const { environment } = createEnvironment({
      files: { local: [], ssh: [] },
      local: 'local',
      recent: 'ssh',
    })
    assert.deepEqual(await resolveChatFileTarget(environment, { path: '/nope' }), {
      ok: true,
      terminalId: 'local',
      path: '/nope',
      exists: false,
      isDirectory: false,
    })
  })

  await runCase('when no terminal can answer, the error is reported, not "not found"', async () => {
    const { environment } = createEnvironment({
      files: { ssh: ['/etc/nginx.conf'] },
      failing: ['ssh'],
    })
    assert.deepEqual(await resolveChatFileTarget(environment, { terminalId: 'ssh', path: '/etc/nginx.conf' }), {
      ok: false,
      reason: 'statFailed',
      error: 'disconnected',
    })
  })

  await runCase('a failing stat moves on to the next candidate', async () => {
    const { environment, statCalls } = createEnvironment({
      files: { local: [], ssh: ['/srv/a'] },
      local: 'local',
      recent: 'ssh',
      failing: ['local'],
    })
    const resolution = await resolveChatFileTarget(environment, { path: '/srv/a' })
    assert.equal(resolution.ok && resolution.terminalId, 'ssh')
    assert.deepEqual(statCalls, [['local', '/srv/a'], ['ssh', '/srv/a']], 'the failing local terminal was tried first')
  })

  await runCase('the same terminal is not tried twice', async () => {
    const { environment, statCalls } = createEnvironment({
      files: { local: [] },
      local: 'local',
      recent: 'local',
    })
    await resolveChatFileTarget(environment, { path: '/a' })
    assert.equal(statCalls.length, 1)
  })

  await runCase('the most recent command terminal of a chat', () => {
    assert.equal(findRecentChatCommandTerminalId(null), null)
    assert.equal(
      findRecentChatCommandTerminalId([
        { type: 'command', metadata: { commandOutput: { terminalId: 'a' } } },
        { type: 'text' },
        undefined,
        { type: 'command', metadata: { commandOutput: { terminalId: 'b' } } },
        { type: 'command', metadata: {} },
        { type: 'tool_call', metadata: { commandOutput: { terminalId: 'c' } } },
      ]),
      'b',
    )
  })
}

void main().catch((error) => {
  console.error(error)
  process.exit(1)
})
