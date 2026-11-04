import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { HumanMessage } from '@langchain/core/messages'
import { z } from 'zod'
import type { ModelReasoning, ProfileEfforts } from '@gyshell/shared'
import type { ModelDefinition, ModelProfile } from '../../types'
import { isTerminalEvent, type CallSite, type ModelRole, type NormalizedEvent } from './contracts'
import { createProfileModelGate } from './profileGate'

/**
 * Reasoning on the wire, end to end: a profile gate built from stored definitions sends each call through the real
 * adapter, client and request hook to a local server, which records the body and refuses the call (one request, no
 * retry). Every expected body is written out from the reasoning table of the model-flow plan (3.3), not computed
 * from the code under test: the API and dialect fields at a level, at off with and without a value, without a
 * reasoning section, at the calling role's effort clamped to the model, and over raw request parameters. No body
 * carries a temperature unless the request parameters set one.
 */

const runCase = async (name: string, fn: () => Promise<void>): Promise<void> => {
  await fn()
  console.log(`PASS ${name}`)
}

interface Captured {
  readonly path: string
  readonly body: Record<string, unknown>
}

const captureServer = async () => {
  const seen: Captured[] = []
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => {
      seen.push({ path: String(request.url), body: JSON.parse(Buffer.concat(chunks).toString('utf8')) })
      response.writeHead(401, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: { message: 'unauthorized', type: 'invalid_request_error' } }))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  return { seen, url: `http://127.0.0.1:${port}/v1`, close: () => new Promise<void>((resolve) => server.close(() => resolve())) }
}

const RUN = { sessionId: 's', turnId: 't', physicalRunId: '', attemptId: '1' }

const drain = async (events: AsyncIterable<NormalizedEvent>): Promise<string | undefined> => {
  let terminal: NormalizedEvent | undefined
  for await (const event of events) if (isTerminalEvent(event)) terminal = event
  return terminal?.type
}

// reasoning sections as the model editor stores them
const NONE: ModelReasoning = { efforts: { off: 'none', low: 'low', high: 'high' }, defaultEffort: 'high' }
const NONE_NULL: ModelReasoning = { efforts: { off: null, low: 'low', high: 'high' }, defaultEffort: 'high' }
const DEEPSEEK: ModelReasoning = { efforts: { off: null, high: 'high', max: 'max' }, defaultEffort: 'high' }
const ON_OFF: ModelReasoning = { efforts: { off: null, high: 'high' }, defaultEffort: 'high' }
const RESPONSES: ModelReasoning = { efforts: { off: 'none', low: 'low', medium: 'medium', high: 'high' }, defaultEffort: 'medium' }
const RESPONSES_NULL: ModelReasoning = { efforts: { off: null, low: 'low', medium: 'medium', high: 'high' }, defaultEffort: 'medium' }
const ADAPTIVE: ModelReasoning = { efforts: { off: null, low: 'low', high: 'high' }, defaultEffort: 'high' }
const BUDGET: ModelReasoning = { efforts: { off: null, high: 8000 }, defaultEffort: 'high' }

type Api = 'chat' | 'responses' | 'messages'
const API_TYPE: Record<Api, ModelDefinition['apiType']> = {
  chat: 'openai-chat',
  responses: 'openai-responses',
  messages: 'anthropic-messages'
}
const PATH: Record<Api, string> = { chat: '/v1/chat/completions', responses: '/v1/responses', messages: '/v1/messages' }
/** body keys that carry reasoning or sampling on each API */
const KEYS: Record<Api, readonly string[]> = {
  chat: ['thinking', 'reasoning_effort', 'reasoning', 'temperature', 'top_p'],
  responses: ['reasoning', 'include', 'temperature', 'top_p'],
  messages: ['thinking', 'output_config', 'temperature', 'top_k']
}

interface Row {
  readonly label: string
  readonly api: Api
  readonly model?: Partial<ModelDefinition>
  readonly efforts?: ProfileEfforts
  /** the calling role and site; default main / main_turn */
  readonly role?: ModelRole
  readonly callSite?: CallSite
  readonly expected: Record<string, unknown>
}

const RESPONSES_SWITCHES = { nativeReasoningReplay: 'allowed' } as const
const ENCRYPTED = { include: ['reasoning.encrypted_content'] }

const ROWS: Row[] = [
  // ---- Chat, no dialect: reasoning_effort
  { label: 'none: the model default', api: 'chat', model: { reasoning: NONE }, expected: { reasoning_effort: 'high' } },
  { label: 'none: the role effort', api: 'chat', model: { reasoning: NONE }, efforts: { main: 'low' }, expected: { reasoning_effort: 'low' } },
  { label: 'none: clamped up', api: 'chat', model: { reasoning: NONE }, efforts: { main: 'medium' }, expected: { reasoning_effort: 'high' } },
  { label: 'none: clamped down', api: 'chat', model: { reasoning: NONE }, efforts: { main: 'max' }, expected: { reasoning_effort: 'high' } },
  { label: 'none: off with a value', api: 'chat', model: { reasoning: NONE }, efforts: { main: 'off' }, expected: { reasoning_effort: 'none' } },
  { label: 'none: off without a value', api: 'chat', model: { reasoning: NONE_NULL }, efforts: { main: 'off' }, expected: {} },
  { label: 'none: no section', api: 'chat', efforts: { main: 'high' }, expected: {} },
  {
    label: 'none: a guard decision at the thinking effort',
    api: 'chat',
    model: { reasoning: NONE },
    efforts: { main: 'high', thinking: 'low' },
    role: 'thinking',
    callSite: 'guard_task_completion',
    expected: { reasoning_effort: 'low' }
  },
  {
    label: 'none: an action decision on main at the action effort',
    api: 'chat',
    model: { reasoning: NONE },
    efforts: { main: 'high', action: 'off' },
    role: 'action',
    callSite: 'action_write_stdin',
    expected: { reasoning_effort: 'none' }
  },
  // ---- Chat dialects
  {
    label: 'deepseek: level',
    api: 'chat',
    model: { dialect: 'deepseek', reasoning: DEEPSEEK },
    expected: { thinking: { type: 'enabled' }, reasoning_effort: 'high' }
  },
  {
    label: 'deepseek: xhigh clamped up to max',
    api: 'chat',
    model: { dialect: 'deepseek', reasoning: DEEPSEEK },
    efforts: { main: 'xhigh' },
    expected: { thinking: { type: 'enabled' }, reasoning_effort: 'max' }
  },
  { label: 'deepseek: off', api: 'chat', model: { dialect: 'deepseek', reasoning: DEEPSEEK }, efforts: { main: 'off' }, expected: { thinking: { type: 'disabled' } } },
  { label: 'deepseek: no section', api: 'chat', model: { dialect: 'deepseek' }, expected: {} },
  { label: 'kimi: level', api: 'chat', model: { dialect: 'kimi', reasoning: ON_OFF }, expected: { thinking: { type: 'enabled' } } },
  { label: 'kimi: off', api: 'chat', model: { dialect: 'kimi', reasoning: ON_OFF }, efforts: { main: 'off' }, expected: { thinking: { type: 'disabled' } } },
  { label: 'glm: level', api: 'chat', model: { dialect: 'glm', reasoning: ON_OFF }, expected: { thinking: { type: 'enabled' } } },
  { label: 'glm: off', api: 'chat', model: { dialect: 'glm', reasoning: ON_OFF }, efforts: { main: 'off' }, expected: { thinking: { type: 'disabled' } } },
  {
    label: 'openrouter: level',
    api: 'chat',
    model: { dialect: 'openrouter', reasoning: NONE },
    efforts: { main: 'low' },
    expected: { reasoning: { effort: 'low' } }
  },
  {
    label: 'openrouter: off with a value',
    api: 'chat',
    model: { dialect: 'openrouter', reasoning: NONE },
    efforts: { main: 'off' },
    expected: { reasoning: { effort: 'none' } }
  },
  { label: 'openrouter: off without a value', api: 'chat', model: { dialect: 'openrouter', reasoning: NONE_NULL }, efforts: { main: 'off' }, expected: {} },
  // ---- Chat: GyShell's fields over raw request parameters; without a section the raw fields are the user's
  {
    label: 'deepseek: owned keys over raw parameters',
    api: 'chat',
    model: { dialect: 'deepseek', reasoning: DEEPSEEK, requestParameters: { thinking: { type: 'disabled' }, reasoning_effort: 'low', top_p: 0.3 } },
    expected: { thinking: { type: 'enabled' }, reasoning_effort: 'high', top_p: 0.3 }
  },
  {
    label: 'deepseek: raw parameters without a section',
    api: 'chat',
    model: { dialect: 'deepseek', requestParameters: { thinking: { type: 'disabled' }, reasoning_effort: 'low', top_p: 0.3 } },
    expected: { thinking: { type: 'disabled' }, reasoning_effort: 'low', top_p: 0.3 }
  },
  {
    label: 'none: off without a value drops a raw effort',
    api: 'chat',
    model: { reasoning: NONE_NULL, requestParameters: { reasoning_effort: 'low' } },
    efforts: { main: 'off' },
    expected: {}
  },
  {
    label: 'openrouter: the owned member over a raw object, other members kept',
    api: 'chat',
    model: { dialect: 'openrouter', reasoning: NONE, requestParameters: { reasoning: { effort: 'low', exclude: true } } },
    expected: { reasoning: { effort: 'high', exclude: true } }
  },
  {
    label: 'none: a temperature in the request parameters is sent',
    api: 'chat',
    model: { reasoning: NONE, requestParameters: { temperature: 0.4 } },
    expected: { reasoning_effort: 'high', temperature: 0.4 }
  },
  // ---- Responses
  {
    label: 'responses: free-form at the default, with summary and encrypted reasoning',
    api: 'responses',
    model: { reasoning: RESPONSES, capabilities: RESPONSES_SWITCHES },
    expected: { reasoning: { effort: 'medium', summary: 'auto' }, ...ENCRYPTED }
  },
  {
    // summaries have no switch: a stored one (settings normalization drops it) changes nothing
    label: 'responses: a stored summary switch off is ignored',
    api: 'responses',
    model: {
      reasoning: RESPONSES,
      capabilities: { ...RESPONSES_SWITCHES, reasoningSummary: 'forbidden' } as ModelDefinition['capabilities']
    },
    efforts: { main: 'high' },
    expected: { reasoning: { effort: 'high', summary: 'auto' }, ...ENCRYPTED }
  },
  {
    label: 'responses: the thinking pass asks for a summary too',
    api: 'responses',
    model: { reasoning: RESPONSES },
    efforts: { thinking: 'low' },
    role: 'thinking',
    expected: { reasoning: { effort: 'low', summary: 'auto' } }
  },
  {
    label: 'responses: replay switch off',
    api: 'responses',
    model: { reasoning: RESPONSES, capabilities: { ...RESPONSES_SWITCHES, nativeReasoningReplay: 'forbidden' } },
    expected: { reasoning: { effort: 'medium', summary: 'auto' } }
  },
  {
    label: 'responses: off with a value',
    api: 'responses',
    model: { reasoning: RESPONSES, capabilities: RESPONSES_SWITCHES },
    efforts: { main: 'off' },
    expected: { reasoning: { effort: 'none' } }
  },
  { label: 'responses: off without a value', api: 'responses', model: { reasoning: RESPONSES_NULL, capabilities: RESPONSES_SWITCHES }, efforts: { main: 'off' }, expected: {} },
  { label: 'responses: no section', api: 'responses', model: { capabilities: RESPONSES_SWITCHES }, efforts: { main: 'high' }, expected: {} },
  {
    label: 'responses: a decision sends the effort only',
    api: 'responses',
    model: { reasoning: RESPONSES, capabilities: RESPONSES_SWITCHES },
    efforts: { thinking: 'high' },
    role: 'thinking',
    callSite: 'guard_task_completion',
    expected: { reasoning: { effort: 'high' } }
  },
  {
    // the effort is owned; the summary is free: a raw one is sent instead of GyShell's
    label: 'responses: the owned effort over raw parameters, a raw summary sent instead',
    api: 'responses',
    model: { reasoning: RESPONSES, capabilities: RESPONSES_SWITCHES, requestParameters: { reasoning: { effort: 'low', summary: 'detailed' }, top_p: 0.4 } },
    expected: { reasoning: { effort: 'medium', summary: 'detailed' }, ...ENCRYPTED, top_p: 0.4 }
  },
  {
    label: 'responses: a raw null summary asks for none',
    api: 'responses',
    model: { reasoning: RESPONSES, capabilities: RESPONSES_SWITCHES, requestParameters: { reasoning: { summary: null } } },
    expected: { reasoning: { effort: 'medium', summary: null }, ...ENCRYPTED }
  },
  {
    label: 'responses: a raw summary goes on a decision too',
    api: 'responses',
    model: { reasoning: RESPONSES, capabilities: RESPONSES_SWITCHES, requestParameters: { reasoning: { summary: 'detailed' } } },
    efforts: { thinking: 'high' },
    role: 'thinking',
    callSite: 'guard_task_completion',
    expected: { reasoning: { effort: 'high', summary: 'detailed' } }
  },
  {
    label: 'responses: a temperature in the request parameters is sent',
    api: 'responses',
    model: { reasoning: RESPONSES, capabilities: RESPONSES_SWITCHES, requestParameters: { temperature: 0.4 } },
    expected: { reasoning: { effort: 'medium', summary: 'auto' }, ...ENCRYPTED, temperature: 0.4 }
  },
  // ---- Anthropic Messages
  {
    label: 'messages: adaptive at a level',
    api: 'messages',
    model: { reasoning: ADAPTIVE },
    expected: { thinking: { type: 'adaptive', display: 'summarized' }, output_config: { effort: 'high' } }
  },
  {
    label: 'messages: off disables thinking',
    api: 'messages',
    model: { reasoning: ADAPTIVE },
    efforts: { main: 'off' },
    expected: { thinking: { type: 'disabled' } }
  },
  {
    label: 'messages: an action decision at off',
    api: 'messages',
    model: { reasoning: ADAPTIVE },
    efforts: { action: 'off' },
    role: 'action',
    callSite: 'action_write_stdin',
    expected: { thinking: { type: 'disabled' } }
  },
  {
    label: 'messages: a budget clamped below max_tokens',
    api: 'messages',
    model: { reasoning: BUDGET },
    expected: { thinking: { type: 'enabled', budget_tokens: 2976, display: 'summarized' } }
  },
  { label: 'messages: no section', api: 'messages', efforts: { main: 'high' }, expected: {} },
  {
    label: 'messages: owned keys over raw parameters',
    api: 'messages',
    model: { reasoning: ADAPTIVE, requestParameters: { thinking: { type: 'enabled', budget_tokens: 1024 }, output_config: { effort: 'low' }, top_k: 5 } },
    expected: { thinking: { type: 'adaptive', display: 'summarized' }, output_config: { effort: 'high' }, top_k: 5 }
  },
  {
    label: 'messages: off drops a raw output_config effort',
    api: 'messages',
    model: { reasoning: ADAPTIVE, requestParameters: { output_config: { effort: 'low' } } },
    efforts: { main: 'off' },
    expected: { thinking: { type: 'disabled' } }
  },
  {
    label: 'messages: raw thinking without a section is sent as configured',
    api: 'messages',
    model: { requestParameters: { thinking: { type: 'enabled', budget_tokens: 1024 } } },
    expected: { thinking: { type: 'enabled', budget_tokens: 1024 } }
  },
  {
    label: 'messages: off sends a temperature in the request parameters',
    api: 'messages',
    model: { reasoning: ADAPTIVE, requestParameters: { temperature: 0.4 } },
    efforts: { main: 'off' },
    expected: { thinking: { type: 'disabled' }, temperature: 0.4 }
  }
]

const DECISION_SITES: readonly CallSite[] = ['guard_task_completion', 'action_write_stdin']

const pick = (body: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> =>
  Object.fromEntries(keys.filter((key) => Object.prototype.hasOwnProperty.call(body, key)).map((key) => [key, body[key]]))

await runCase(`every API and dialect sends the reasoning table, a temperature only from the request parameters (${ROWS.length} rows)`, async () => {
  const server = await captureServer()
  try {
    for (const row of ROWS) {
      const definition: ModelDefinition = {
        id: 'm',
        name: 'M',
        model: 'wire-model',
        apiKey: 'key-wire',
        baseUrl: server.url,
        maxTokens: 128000,
        maxOutputTokens: 4000,
        apiType: API_TYPE[row.api],
        ...row.model
      }
      const profile: ModelProfile = {
        id: 'p',
        name: 'P',
        kind: 'composable',
        globalModelId: 'm',
        ...(row.efforts ? { efforts: row.efforts } : {})
      }
      const { gate } = createProfileModelGate(profile, [definition])
      const role = row.role ?? 'main'
      const callSite = row.callSite ?? 'main_turn'
      server.seen.length = 0
      if (DECISION_SITES.includes(callSite)) {
        await assert.rejects(
          gate.invokeDecision({
            role,
            callSite,
            decisionName: 'task_completion',
            schema: z.object({ done: z.boolean() }),
            messages: [new HumanMessage('x')],
            run: RUN
          }),
          (error: unknown) => error instanceof Error,
          row.label
        )
      } else {
        assert.equal(await drain(gate.stream({ role, callSite, messages: [new HumanMessage('x')], run: RUN })), 'failed', row.label)
      }
      assert.equal(server.seen.length, 1, `${row.label}: one request`)
      const [request] = server.seen
      assert.equal(request.path, PATH[row.api], row.label)
      assert.deepEqual(pick(request.body, KEYS[row.api]), row.expected, row.label)
    }
  } finally {
    await server.close()
  }
})

console.log('All reasoning wire extreme tests passed.')
