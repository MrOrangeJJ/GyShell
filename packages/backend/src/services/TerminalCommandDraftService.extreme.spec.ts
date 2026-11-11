import assert from 'node:assert/strict'
import { AIMessageChunk, type BaseMessage } from '@langchain/core/messages'
import { createBuiltinProviderRegistry } from './model/adapters'
import { createModelCallGate } from './model/callGate'
import { secretRef } from './model/canonical'
import { resolveTargetIdentity } from './model/registry'
import { TerminalCommandDraftService } from './TerminalCommandDraftService'

/*
 * The command-draft request reaches the model with the terminal's visible context only. The terminal id is a local
 * routing handle (it addresses a tab of this app instance): it never reaches the model input. The draft is one plain
 * tool call (the only decision method), through the real gate and OpenAI Chat adapter.
 */

const runCase = async (name: string, fn: () => Promise<void> | void): Promise<void> => {
  await fn()
  console.log(`PASS ${name}`)
}

// the service logs every draft; keep the spec output to PASS lines
for (const method of ['log', 'warn'] as const) {
  console[method] = ((log) => (...args: unknown[]) => {
    if (typeof args[0] === 'string' && args[0].startsWith('[TerminalCommandDraftService]')) return
    log(...args)
  })(console[method])
}

const TERMINAL_ID = 'tab-7Qz3vKp9'
const TERMINAL = {
  id: TERMINAL_ID,
  ptyId: 'pty-41',
  title: 'build shell',
  cols: 100,
  rows: 30,
  type: 'local',
  capabilities: {},
  runtimeState: 'ready',
  remoteOs: 'unix',
  systemInfo: { os: 'darwin', platform: 'darwin', release: '26.4', arch: 'arm64', hostname: 'lab', isRemote: false, shell: '/bin/zsh' }
}
const RECENT_OUTPUT = 'git status\nOn branch main\nnothing to commit'

const terminalService = {
  getTerminalById: (id: string) => (id === TERMINAL_ID ? TERMINAL : undefined),
  getRecentOutput: (id: string) => (id === TERMINAL_ID ? RECENT_OUTPUT : '')
}

/**
 * A draft service whose profile model is a fake Chat transport behind the real gate; records every model input. With
 * `failure`, every model call throws it.
 */
const draftService = (failure?: Error) => {
  const inputs: string[][] = []
  /** the arguments of every bindTools call */
  const bound: unknown[][] = []
  const definition: any = {
    id: 'draft',
    name: 'draft',
    model: 'fake-draft',
    apiKey: 'fake-key',
    maxTokens: 100000,
    apiType: 'openai-chat'
  }
  const registry = createBuiltinProviderRegistry()
  const target = resolveTargetIdentity(definition, registry, 'main')
  const record = (messages: BaseMessage[]) => inputs.push(messages.map((message) => JSON.stringify(message.content)))
  const transport: any = {
    bindTools: (...args: any[]) => {
      bound.push(args)
      const tools: any[] = args[0]
      return {
        stream: async function* (messages: BaseMessage[]) {
          record(messages)
          if (failure) throw failure
          const name = tools[0]?.function?.name ?? tools[0]?.name
          yield new AIMessageChunk({ content: '', tool_calls: [{ id: 'call-1', name, args: { command: 'git log -1' } }] })
        }
      }
    }
  }
  const gate = createModelCallGate({ roles: { main: { target, transportFactory: () => transport } }, registry } as any)
  const service = new TerminalCommandDraftService(terminalService as any, { getSettings: () => ({}) } as any)
  ;(service as any).resolveCommandDraftModelBinding = () => ({
    gate,
    profileId: 'profile-1',
    profileName: 'profile',
    globalModelId: definition.id,
    globalModelName: definition.model,
    resolvedModelId: definition.id,
    resolvedModelName: definition.model,
    source: 'profile_global_model'
  })
  return { service, inputs, bound }
}

await runCase('the draft prompt carries the visible terminal context and no terminal id', () => {
  const { service } = draftService()
  const bundle = (service as any).buildDraftMessages(TERMINAL, 'show the last commit')
  const text = bundle.messages.map((message: BaseMessage) => String(message.content)).join('\n')
  assert.equal(text.includes(TERMINAL_ID), false, 'terminal id is not model input')
  assert.doesNotMatch(text, /^ID:/m)
  // controls: the context the model needs is all there
  for (const expected of ['Title: build shell', 'Type: local', 'Runtime State: ready', 'Remote OS: unix', RECENT_OUTPUT, 'show the last commit']) {
    assert.ok(text.includes(expected), expected)
  }
  // the pty id is not model input either
  assert.equal(text.includes(TERMINAL.ptyId), false)
})

await runCase('the draft is one plain tool call, sent without the terminal id through the real gate', async () => {
  const { service, inputs, bound } = draftService()
  const result = await service.generateCommandDraft({ terminalId: TERMINAL_ID, prompt: 'show the last commit', profileId: 'profile-1' })
  assert.deepEqual(result, { command: 'git log -1' })
  assert.equal(inputs.length, 1, 'the model was called once')
  for (const input of inputs) {
    const text = input.join('\n')
    assert.ok(text.includes('show the last commit') && text.includes('nothing to commit'), 'request and context sent')
    assert.equal(text.includes(TERMINAL_ID), false, 'terminal id not sent')
  }
  // one tool, bound without options (no tool_choice): the decision is the plain exec_command tool
  assert.equal(bound.length, 1)
  assert.equal(bound[0].length, 1, 'bindTools gets the tools only')
  const tools = bound[0][0] as any[]
  assert.deepEqual(tools.map((tool) => tool?.function?.name ?? tool?.name), ['exec_command'])
  // the wire text: the tool description and the instruction that ends the request
  assert.equal(
    tools[0].function.description,
    'Return the command draft to paste into the current terminal tab. The schema has only one field: command.'
  )
  assert.equal(
    JSON.parse(inputs[0][inputs[0].length - 1]),
    'You must return the answer by calling tool "exec_command".\nDo not return plain text.\nDo not include waitMode or terminalId.\nReturn only one tool call.'
  )
})

await runCase('a failed draft call rejects with the provider error itself, not the gate error that wraps it', async () => {
  // a 401 is not retried
  const providerError = Object.assign(new Error('401 provider error'), { status: 401 })
  const { service } = draftService(providerError)
  const { warn, error } = console
  console.warn = console.error = () => {}
  try {
    await assert.rejects(
      service.generateCommandDraft({ terminalId: TERMINAL_ID, prompt: 'show the last commit', profileId: 'profile-1' }),
      (thrown: unknown) => thrown === providerError
    )
  } finally {
    console.warn = warn
    console.error = error
  }
})

await runCase('the draft model binding uses the key in its stored form: only whitespace is no key, a key that cannot be sent is refused', () => {
  const resolve = (apiKey: unknown) => {
    const settings = {
      models: {
        items: [{ id: 'm', name: 'M', model: 'fake-draft', apiKey, maxTokens: 100000, apiType: 'openai-chat' }],
        profiles: [{ id: 'p', name: 'P', globalModelId: 'm' }],
        activeProfileId: 'p'
      }
    }
    const service = new TerminalCommandDraftService(terminalService as any, { getSettings: () => settings } as any)
    return (service as any).resolveCommandDraftModelBinding('p')
  }
  // whitespace pasted around a key: it binds, to the same credential as the clean key
  const clean = resolve('sk-draft').gate.target('main').credentialRef
  assert.equal(clean, secretRef('sk-draft'))
  for (const apiKey of ['  sk-draft', 'sk-draft\n', '\t sk-draft \r\n']) {
    const binding = resolve(apiKey)
    assert.equal(binding.globalModelId, 'm', JSON.stringify(apiKey))
    assert.equal(binding.gate.target('main').credentialRef, clean, JSON.stringify(apiKey))
  }
  for (const apiKey of ['', ' \t\n\u00a0 ', undefined, 42]) {
    assert.throws(() => resolve(apiKey), /^Error: Command draft global model is invalid for profile: p$/, String(apiKey))
  }
  for (const apiKey of ['sk-a\nX-Injected: yes', 'sk-caf\u00e9', 'sk-\u0000x']) {
    assert.throws(
      () => resolve(apiKey),
      (error: any) => {
        assert.equal(error.message, 'Command draft global model is invalid for profile: p')
        assert.equal(error.cause?.code, 'invalid_credential', JSON.stringify(apiKey))
        assert.equal(JSON.stringify(error.cause?.details ?? {}).includes('sk-'), false, 'the key is not in the error')
        return true
      }
    )
  }
})

await runCase('the draft model binding refuses only model target errors: any other error reaches the caller unchanged', () => {
  const failure = new RangeError('the model name cannot be read')
  const settings = {
    models: {
      items: [
        {
          id: 'm',
          name: 'M',
          get model() {
            throw failure
          },
          apiKey: 'sk-draft',
          maxTokens: 100000,
          apiType: 'openai-chat'
        }
      ],
      profiles: [{ id: 'p', name: 'P', globalModelId: 'm' }],
      activeProfileId: 'p'
    }
  }
  const service = new TerminalCommandDraftService(terminalService as any, { getSettings: () => settings } as any)
  assert.throws(() => (service as any).resolveCommandDraftModelBinding('p'), (error: unknown) => error === failure)
})

await runCase('the draft runs at the main effort of its profile, clamped to the model (without one at the model default), with no temperature of its own', () => {
  const reasoning = { efforts: { off: null, low: 'low', high: 'high' }, defaultEffort: 'high' }
  const draftPolicy = (profile: Record<string, unknown>, item: Record<string, unknown> = {}) => {
    const settings = {
      models: {
        items: [{ id: 'm', name: 'M', model: 'fake-draft', apiKey: 'sk-draft', maxTokens: 100000, apiType: 'openai-chat', reasoning, ...item }],
        profiles: [{ id: 'p', name: 'P', globalModelId: 'm', ...profile }],
        activeProfileId: 'p'
      }
    }
    const service = new TerminalCommandDraftService(terminalService as any, { getSettings: () => settings } as any)
    return (service as any).resolveCommandDraftModelBinding('p').gate.policy('main', 'terminal_command_draft')
  }
  assert.deepEqual(draftPolicy({ kind: 'global', efforts: { main: 'low' } }).reasoning, { effort: 'low', value: 'low' })
  assert.deepEqual(draftPolicy({ kind: 'composable', efforts: { main: 'off', action: 'high' } }).reasoning, { effort: 'off', value: null })
  assert.deepEqual(draftPolicy({ kind: 'global', efforts: { main: 'medium' } }).reasoning, { effort: 'high', value: 'high' }, 'clamped')
  assert.deepEqual(draftPolicy({ kind: 'global' }).reasoning, { effort: 'high', value: 'high' }, 'the model default')
  assert.equal(draftPolicy({ kind: 'global', efforts: { main: 'low' } }, { reasoning: undefined }).reasoning, null, 'no section')
  // GyShell sends no temperature of its own (one comes only from the model's request parameters)
  assert.equal('temperature' in draftPolicy({ kind: 'global', efforts: { main: 'low' } }), false)
})
