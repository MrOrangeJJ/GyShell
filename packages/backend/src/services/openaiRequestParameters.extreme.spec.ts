import {
  normalizeModelRequestParameters,
  validateModelRequestParameters,
} from '@gyshell/shared'
import {
  createModelRequestFetch,
  createOpenAIClientConfiguration,
  mergeModelRequestBody,
  reasoningOwnedRequestKeys,
} from './openaiRequestParameters'
import { createBuiltinProviderRegistry } from './model/adapters'

const assertEqual = <T>(actual: T, expected: T, message: string): void => {
  if (actual !== expected) {
    throw new Error(`${message}. expected=${String(expected)} actual=${String(actual)}`)
  }
}

const assertDeepEqual = (actual: unknown, expected: unknown, message: string): void => {
  const actualJson = JSON.stringify(actual)
  const expectedJson = JSON.stringify(expected)
  if (actualJson !== expectedJson) {
    throw new Error(`${message}. expected=${expectedJson} actual=${actualJson}`)
  }
}

const runCase = async (name: string, fn: () => Promise<void> | void): Promise<void> => {
  await fn()
  console.log(`PASS ${name}`)
}

const run = async (): Promise<void> => {
  await runCase('model parameters override generated defaults while runtime fields stay protected', () => {
    const body = mergeModelRequestBody(
      {
        model: 'provider-model',
        messages: [{ role: 'user', content: 'hello' }],
        tools: [{ type: 'function' }],
        stream: true,
        top_p: 1,
      },
      {
        model: 'malicious-model',
        messages: [],
        stream: false,
        temperature: 0.75,
        top_p: 0.9,
        max_completion_tokens: 4096,
        reasoning_effort: 'high',
      },
    )

    assertEqual(body.model, 'provider-model', 'runtime model should win')
    assertEqual(body.stream, true, 'runtime streaming mode should win')
    assertEqual(body.temperature, 0.75, 'configured temperature should be sent')
    assertEqual(body.top_p, 0.9, 'configured top_p should override SDK default')
    assertEqual(body.max_completion_tokens, 4096, 'custom numeric fields should be forwarded')
    assertEqual(body.reasoning_effort, 'high', 'custom string fields should be forwarded')
    assertEqual((body.messages as unknown[]).length, 1, 'runtime messages should stay intact')
    assertEqual((body.tools as unknown[]).length, 1, 'runtime tools should stay intact')
  })

  await runCase('runtime fields the parameters do not set are kept, and no temperature is added', () => {
    const body = mergeModelRequestBody(
      { model: 'model', messages: [], stream: true, max_tokens: 1024 },
      { seed: 42 },
    )
    assertEqual(body.max_tokens, 1024, 'an unprotected runtime field the parameters do not set should be kept')
    assertEqual(Object.prototype.hasOwnProperty.call(body, 'temperature'), false, 'no temperature should be added')
    assertEqual(body.seed, 42, 'unrelated custom fields should still be forwarded')
  })

  await runCase('validation removes protected and unsafe fields but preserves valid JSON', () => {
    const input = JSON.parse(
      '{"temperature":0.6,"tools":[],"metadata":{"safe":true,"__proto__":{"polluted":true}}}',
    )
    const validation = validateModelRequestParameters(input)
    assertEqual(validation.valid, false, 'protected and unsafe fields should be rejected')
    assertDeepEqual(
      normalizeModelRequestParameters(input),
      { temperature: 0.6 },
      'normalization should retain only safe fields',
    )
    assertEqual(
      ({} as { polluted?: boolean }).polluted,
      undefined,
      'normalization should not pollute object prototypes',
    )
  })

  await runCase('custom fetch changes only OpenAI-compatible POST request bodies', async () => {
    const captures: Array<{ input: string | URL | Request; init?: RequestInit }> = []
    const delegate: typeof globalThis.fetch = async (input, init) => {
      captures.push({ input, init })
      return new Response('{}', { status: 200 })
    }
    const requestFetch = createModelRequestFetch(
      {
        temperature: 0.8,
        custom_router: { route: 'fast', fallbacks: ['safe'] },
      },
      delegate,
    )

    await requestFetch('https://provider.test/v1/chat/completions', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': '1',
      },
      body: JSON.stringify({
        model: 'model',
        messages: [],
        stream: true,
      }),
    })
    await requestFetch('https://provider.test/v1/models', { method: 'GET' })

    const first = captures[0]
    const firstBody = JSON.parse(String(first.init?.body)) as Record<string, unknown>
    const firstHeaders = new Headers(first.init?.headers)
    assertEqual(firstBody.temperature, 0.8, 'POST body should receive configured parameters')
    assertDeepEqual(
      firstBody.custom_router,
      { route: 'fast', fallbacks: ['safe'] },
      'nested custom JSON should be preserved',
    )
    assertEqual(firstHeaders.has('content-length'), false, 'stale content length should be removed')
    assertEqual(captures[1].init?.body, undefined, 'GET requests should pass through unchanged')
  })

  await runCase('responses API requests use the same merge contract', async () => {
    let capturedBody: Record<string, unknown> | undefined
    const delegate: typeof globalThis.fetch = async (_input, init) => {
      capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>
      return new Response('{}', { status: 200 })
    }
    const requestFetch = createModelRequestFetch(
      { temperature: 0.4, service_tier: 'flex', input: 'blocked' },
      delegate,
    )
    await requestFetch('https://provider.test/v1/responses', {
      method: 'POST',
      body: JSON.stringify({ model: 'model', input: 'runtime-input', stream: true }),
    })

    assertEqual(capturedBody?.input, 'runtime-input', 'Responses input should stay protected')
    assertEqual(capturedBody?.temperature, 0.4, 'Responses custom temperature should be applied')
    assertEqual(capturedBody?.service_tier, 'flex', 'Responses custom fields should be applied')
  })

  await runCase('responses requests protect server state; chat keeps store configurable', async () => {
    const captured: Array<{ url: string; body: Record<string, unknown> }> = []
    const delegate: typeof globalThis.fetch = async (input, init) => {
      captured.push({ url: String(input), body: JSON.parse(String(init?.body)) as Record<string, unknown> })
      return new Response('{}', { status: 200 })
    }
    const configured = {
      store: true,
      include: ['message.output_text.logprobs'],
      previous_response_id: 'resp_1',
      conversation: 'conv_1',
      background: true,
      reasoning: { effort: 'high' },
      seed: 3,
    }
    const requestFetch = createModelRequestFetch(configured, delegate)
    await requestFetch('https://provider.test/v1/responses/', {
      method: 'POST',
      body: JSON.stringify({
        model: 'model',
        input: [],
        stream: true,
        store: false,
        include: ['reasoning.encrypted_content'],
        reasoning: { summary: 'auto' },
      }),
    })
    await requestFetch('https://provider.test/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ model: 'model', messages: [], stream: true }),
    })
    const responses = captured[0].body
    assertEqual(responses.store, false, 'Responses store stays the runtime value')
    assertDeepEqual(responses.include, ['reasoning.encrypted_content'], 'Responses include stays the runtime value')
    for (const key of ['previous_response_id', 'conversation', 'background']) {
      assertEqual(Object.prototype.hasOwnProperty.call(responses, key), false, `Responses ${key} stays absent`)
    }
    assertDeepEqual(responses.reasoning, { summary: 'auto', effort: 'high' }, 'object values merge one level')
    assertEqual(responses.seed, 3, 'other Responses fields still apply')
    const chat = captured[1].body
    assertEqual(chat.store, true, 'Chat store is configurable')
    assertEqual(chat.previous_response_id, 'resp_1', 'Responses-only keys are plain fields on Chat')
    assertDeepEqual(chat.reasoning, { effort: 'high' }, 'a configured object is forwarded when the runtime has none')
  })

  await runCase('one-level merge: configured members win, non-objects replace, arrays never merge', () => {
    const body = mergeModelRequestBody(
      { model: 'm', reasoning: { summary: 'auto', effort: 'low' }, metadata: { a: 1, nested: { x: 1 } }, tags: ['a'], text_limit: { a: 1 } },
      { reasoning: { effort: 'high' }, metadata: { nested: { y: 2 } }, tags: ['b'], text_limit: 5 },
      'responses',
    )
    assertDeepEqual(body.reasoning, { summary: 'auto', effort: 'high' }, 'configured member wins')
    assertDeepEqual(body.metadata, { a: 1, nested: { y: 2 } }, 'only one level merges')
    assertDeepEqual(body.tags, ['b'], 'arrays are replaced')
    assertEqual(body.text_limit, 5, 'a non-object replaces an object')
  })

  await runCase('validation scope: Responses-only keys are protected only for openai-responses', () => {
    for (const key of ['store', 'include', 'previous_response_id', 'conversation', 'background']) {
      assertEqual(validateModelRequestParameters({ [key]: true }).valid, true, `${key} is fine without a scope`)
      assertEqual(validateModelRequestParameters({ [key]: true }, { apiType: 'openai-chat' }).valid, true, `${key} on chat`)
      const responses = validateModelRequestParameters({ [key]: true, seed: 1 }, { apiType: 'openai-responses' })
      assertEqual(responses.valid, false, `${key} is protected on responses`)
      assertEqual(responses.issues[0]?.code, 'protected_key', `${key} issue code`)
      assertDeepEqual(responses.value, { seed: 1 }, `${key} is dropped from the value`)
    }
  })

  await runCase('messages requests protect system and output_config.format; the rest stays configurable', async () => {
    const captured: Array<{ url: string; body?: Record<string, unknown> }> = []
    const delegate: typeof globalThis.fetch = async (input, init) => {
      captured.push({ url: String(input), body: init?.body === undefined ? undefined : JSON.parse(String(init.body)) })
      return new Response('{}', { status: 200 })
    }
    const configured = {
      system: 'replaced prompt',
      messages: [],
      tool_choice: { type: 'any' },
      output_config: { effort: 'high', format: { type: 'json_schema', schema: {} } },
      thinking: { type: 'enabled', budget_tokens: 2048 },
      cache_control: { type: 'ephemeral', ttl: '1h' },
      max_tokens: 9000,
      metadata: { user_id: 'u' },
    }
    const requestFetch = createModelRequestFetch(configured, delegate)
    const runtime = {
      model: 'claude',
      max_tokens: 4096,
      system: [{ type: 'text', text: 'GyShell prompt' }],
      messages: [{ role: 'user', content: 'hi' }],
      tool_choice: { type: 'tool', name: 'extract' },
      output_config: { format: { type: 'json_schema', schema: { type: 'object' } } },
      thinking: { type: 'disabled' },
      stream: true,
    }
    for (const url of ['https://provider.test/v1/messages', 'https://provider.test/api/v1/messages/']) {
      await requestFetch(url, { method: 'POST', body: JSON.stringify(runtime) })
    }
    // the SDK's other Messages routes are not the endpoint GyShell sends
    await requestFetch('https://provider.test/v1/messages/count_tokens', { method: 'POST', body: JSON.stringify(runtime) })
    await requestFetch('https://provider.test/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ model: 'm', messages: [], stream: true }),
    })
    for (const { url, body } of captured.slice(0, 2)) {
      assertDeepEqual(body?.system, runtime.system, `${url}: system stays the runtime value`)
      assertDeepEqual(body?.messages, runtime.messages, `${url}: messages stay`)
      assertDeepEqual(body?.tool_choice, runtime.tool_choice, `${url}: tool_choice stays`)
      assertDeepEqual(body?.output_config, { format: runtime.output_config.format, effort: 'high' }, `${url}: format stays, effort applies`)
      assertDeepEqual(body?.thinking, { type: 'enabled', budget_tokens: 2048 }, `${url}: thinking is configurable`)
      assertDeepEqual(body?.cache_control, configured.cache_control, `${url}: cache_control is configurable`)
      assertEqual(body?.max_tokens, 9000, `${url}: max_tokens is configurable`)
      assertDeepEqual(body?.metadata, configured.metadata, `${url}: other fields apply`)
    }
    assertDeepEqual(captured[2].body, runtime, 'count_tokens is passed through unchanged')
    const chat = captured[3].body
    assertEqual(chat?.system, 'replaced prompt', 'system is a plain field on Chat')
    assertDeepEqual(chat?.output_config, configured.output_config, 'output_config is a plain field on Chat')
  })

  await runCase('output_config.format is always the runtime value (or absent) on messages, whatever is configured', () => {
    const format = { type: 'json_schema', schema: { type: 'object', properties: {} } }
    const runtimes: Array<Record<string, unknown> | undefined> = [undefined, { format }, { format, effort: 'low' }, { effort: 'low' }]
    const configuredValues: unknown[] = [
      undefined,
      { effort: 'high' },
      { format: { type: 'json_schema', schema: {} } },
      { format: { type: 'json_schema', schema: {} }, effort: 'high' },
      {},
      'text',
      null,
      5,
      ['format'],
    ]
    let checked = 0
    for (const runtimeConfig of runtimes) {
      for (const configuredConfig of configuredValues) {
        const runtimeBody: Record<string, unknown> = { model: 'm', messages: [], ...(runtimeConfig ? { output_config: runtimeConfig } : {}) }
        const configured = configuredConfig === undefined ? { seed: 1 } : { output_config: configuredConfig }
        const label = `runtime=${JSON.stringify(runtimeConfig)} configured=${JSON.stringify(configuredConfig)}`
        const body = mergeModelRequestBody(runtimeBody, configured, 'messages')
        const merged = body.output_config as Record<string, unknown> | undefined
        const runtimeHasFormat = !!runtimeConfig && 'format' in runtimeConfig
        const mergedIsObject = !!merged && typeof merged === 'object' && !Array.isArray(merged)
        // invariant: the format member is the runtime's, or absent when the runtime sends none
        if (runtimeHasFormat) {
          assertEqual(mergedIsObject, true, `${label}: output_config stays an object`)
          assertDeepEqual(merged?.format, format, `${label}: runtime format kept`)
        } else if (mergedIsObject) {
          assertEqual('format' in (merged as object), false, `${label}: no configured format`)
        }
        const configuredIsObject = !!configuredConfig && typeof configuredConfig === 'object' && !Array.isArray(configuredConfig)
        if (configuredIsObject) {
          // every other configured member applies (configured wins), the runtime's other members stay
          const expected: Record<string, unknown> = { ...(runtimeConfig ?? {}), ...(configuredConfig as object) }
          delete expected.format
          if (runtimeHasFormat) expected.format = format
          if (Object.keys(expected).length === 0 && !runtimeConfig) {
            assertEqual('output_config' in body, false, `${label}: nothing left to send`)
          } else {
            assertDeepEqual(
              Object.keys(merged ?? {}).sort().map((key) => [key, (merged as Record<string, unknown>)[key]]),
              Object.keys(expected).sort().map((key) => [key, expected[key]]),
              `${label}: members`,
            )
          }
        } else if (configuredConfig !== undefined && !runtimeHasFormat) {
          // a non-object replaces an object without an owned member, as on every endpoint
          assertDeepEqual(body.output_config, configuredConfig, `${label}: non-object replaces`)
        } else if (configuredConfig === undefined) {
          assertDeepEqual(body.output_config, runtimeConfig, `${label}: untouched when not configured`)
        }
        // the same parameters on chat and responses: output_config is a plain field
        const chat = mergeModelRequestBody(runtimeBody, configured, 'chat')
        if (configuredIsObject && runtimeConfig) {
          assertDeepEqual(chat.output_config, { ...runtimeConfig, ...(configuredConfig as object) }, `${label}: chat merges plainly`)
        }
        checked += 1
      }
    }
    assertEqual(checked, runtimes.length * configuredValues.length, 'every combination checked')
  })

  await runCase('validation scope: system and output_config.format are protected only for anthropic-messages', () => {
    for (const scope of [undefined, { apiType: 'openai-chat' }, { apiType: 'openai-responses' }]) {
      const plain = validateModelRequestParameters({ system: 'x', output_config: { format: {}, effort: 'high' } }, scope)
      assertEqual(plain.valid, true, `${JSON.stringify(scope)}: plain fields`)
      assertDeepEqual(plain.value, { system: 'x', output_config: { format: {}, effort: 'high' } }, `${JSON.stringify(scope)}: kept`)
    }
    const scope = { apiType: 'anthropic-messages' }
    const system = validateModelRequestParameters({ system: 'x', seed: 1 }, scope)
    assertEqual(system.valid, false, 'system is protected')
    assertDeepEqual(system.issues, [{ code: 'protected_key', path: '$.system', key: 'system' }], 'system issue')
    assertDeepEqual(system.value, { seed: 1 }, 'system is dropped')
    const mixed = validateModelRequestParameters({ output_config: { format: { type: 'json_schema' }, effort: 'high' } }, scope)
    assertEqual(mixed.valid, false, 'output_config.format is protected')
    assertDeepEqual(
      mixed.issues,
      [{ code: 'protected_key', path: '$.output_config.format', key: 'output_config.format' }],
      'format issue names the member',
    )
    assertDeepEqual(mixed.value, { output_config: { effort: 'high' } }, 'only the member is dropped')
    const only = validateModelRequestParameters({ output_config: { format: {} }, seed: 2 }, scope)
    assertDeepEqual(only.value, { seed: 2 }, 'a field holding only owned members is dropped')
    for (const value of [{ effort: 'low' }, {}, 'text', null, ['format']]) {
      const fine = validateModelRequestParameters({ output_config: value, thinking: { type: 'adaptive' }, cache_control: { type: 'ephemeral' } }, scope)
      assertEqual(fine.valid, true, `${JSON.stringify(value)} is configurable`)
    }
    for (const key of ['store', 'include', 'previous_response_id']) {
      assertEqual(validateModelRequestParameters({ [key]: true }, scope).valid, true, `${key} is not a Messages key`)
    }
    assertEqual(validateModelRequestParameters({ tools: [] }, scope).valid, false, 'common keys stay protected')
  })

  await runCase('the openai-chat adapter transport sets no temperature and installs the final-body transport', async () => {
    const originalFetch = globalThis.fetch
    let capturedBody: Record<string, unknown> | undefined
    globalThis.fetch = async (_input, init) => {
      capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>
      return new Response('{}', { status: 200 })
    }

    try {
      const registration = createBuiltinProviderRegistry().get('openai-chat')
      if (!registration) throw new Error('openai-chat adapter should be registered')
      const model = registration.createTransport({
        id: 'model-1',
        name: 'Model',
        model: 'provider-model',
        apiKey: 'test-key',
        baseUrl: 'https://provider.test/v1',
        maxTokens: 128000,
        apiType: 'openai-chat',
        requestParameters: { temperature: 0.55, seed: 9 },
      }) as { temperature?: number; clientConfig: { fetch?: typeof globalThis.fetch } }
      const configuredFetch = model.clientConfig.fetch

      assertEqual(model.temperature, undefined, 'factory should set no temperature of its own on the model')
      assertEqual(typeof configuredFetch, 'function', 'factory should install the request transport')
      await configuredFetch?.('https://provider.test/v1/chat/completions', {
        method: 'POST',
        body: JSON.stringify({
          model: 'provider-model',
          messages: [],
          stream: true,
        }),
      })
      assertEqual(capturedBody?.temperature, 0.55, 'transport should send the configured temperature')
      assertEqual(capturedBody?.seed, 9, 'transport should forward custom model fields')
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  const SECTION = { efforts: { off: null, low: 'low', high: 'high' }, defaultEffort: 'high' }

  await runCase('owned reasoning keys: the controls of the API and dialect when the model has a usable reasoning section', () => {
    const cases: Array<[Record<string, unknown>, string[]]> = [
      [{ apiType: 'openai-chat', baseUrl: 'https://proxy.test/v1' }, ['reasoning_effort']],
      [{ apiType: 'openai-chat', baseUrl: 'https://api.deepseek.com' }, ['thinking', 'reasoning_effort']],
      [{ apiType: 'openai-chat', baseUrl: 'https://proxy.test/v1', dialect: 'kimi' }, ['thinking']],
      [{ apiType: 'openai-chat', baseUrl: 'https://proxy.test/v1', dialect: 'glm' }, ['thinking']],
      [{ apiType: 'openai-chat', baseUrl: 'https://openrouter.ai/api/v1' }, ['reasoning.effort']],
      [{ apiType: 'openai-responses', baseUrl: 'https://api.openai.com/v1' }, ['reasoning.effort']],
      [{ apiType: 'anthropic-messages', baseUrl: 'https://api.anthropic.com' }, ['thinking', 'output_config.effort']],
    ]
    for (const [endpoint, owned] of cases) {
      const label = JSON.stringify(endpoint)
      assertDeepEqual(reasoningOwnedRequestKeys({ ...endpoint, reasoning: SECTION } as any), owned, `${label} with a section`)
      // without a usable section GyShell sends no reasoning field, so every raw field stays the user's
      assertDeepEqual(reasoningOwnedRequestKeys(endpoint as any), [], `${label} without a section`)
      assertDeepEqual(reasoningOwnedRequestKeys({ ...endpoint, reasoning: { efforts: {}, defaultEffort: 'high' } } as any), [], `${label} unusable section`)
      assertDeepEqual(reasoningOwnedRequestKeys({ ...endpoint, reasoning: 'high' } as any), [], `${label} not a section`)
    }
  })

  await runCase('owned keys and members keep the runtime value or its absence; the rest of the configured fields still apply', () => {
    type Row = [string, 'chat' | 'responses' | 'messages', string[], Record<string, unknown>, Record<string, unknown>, Record<string, unknown>]
    const rows: Row[] = [
      // DeepSeek at a level: GyShell's thinking and effort win; another raw field is kept
      ['deepseek level', 'chat', ['thinking', 'reasoning_effort'],
        { thinking: { type: 'enabled' }, reasoning_effort: 'high' },
        { thinking: { type: 'disabled', extra: 1 }, reasoning_effort: 'low', top_p: 0.5 },
        { thinking: { type: 'enabled' }, reasoning_effort: 'high', top_p: 0.5 }],
      // a call that sends no effort (off without a value): the raw effort is not sent either
      ['none off-null', 'chat', ['reasoning_effort'], {}, { reasoning_effort: 'low', top_p: 0.5 }, { top_p: 0.5 }],
      // no section: nothing is owned and the configured values win as before
      ['no section', 'chat', [], { thinking: { type: 'enabled' } }, { thinking: { type: 'disabled', extra: 1 }, reasoning_effort: 'low' },
        { thinking: { type: 'disabled', extra: 1 }, reasoning_effort: 'low' }],
      // OpenRouter owns one member: GyShell's effort, the other configured members kept
      ['openrouter member', 'chat', ['reasoning.effort'], { reasoning: { effort: 'high' } }, { reasoning: { effort: 'low', exclude: true } },
        { reasoning: { effort: 'high', exclude: true } }],
      ['openrouter member, none sent', 'chat', ['reasoning.effort'], {}, { reasoning: { effort: 'low', exclude: true } }, { reasoning: { exclude: true } }],
      ['openrouter member only', 'chat', ['reasoning.effort'], {}, { reasoning: { effort: 'low' } }, {}],
      ['openrouter non-object', 'chat', ['reasoning.effort'], { reasoning: { effort: 'high' } }, { reasoning: 'low' }, { reasoning: { effort: 'high' } }],
      // Responses: the effort is GyShell's; `reasoning.summary` is free, so a configured one is sent instead of
      // GyShell's, null included, and on a call that asks for none (a decision, off) as well. The deprecated
      // `generate_summary` is free too but replaces nothing: it is sent as configured, beside GyShell's summary
      ['responses free-form', 'responses', ['reasoning.effort'], { reasoning: { effort: 'medium', summary: 'auto' } },
        { reasoning: { effort: 'high', summary: 'detailed', generate_summary: 'detailed', other: 'x' } },
        { reasoning: { effort: 'medium', summary: 'detailed', generate_summary: 'detailed', other: 'x' } }],
      ['responses null summary', 'responses', ['reasoning.effort'], { reasoning: { effort: 'medium', summary: 'auto' } },
        { reasoning: { summary: null } }, { reasoning: { effort: 'medium', summary: null } }],
      ['responses generate_summary alone', 'responses', ['reasoning.effort'], { reasoning: { effort: 'medium', summary: 'auto' } },
        { reasoning: { generate_summary: null } }, { reasoning: { effort: 'medium', summary: 'auto', generate_summary: null } }],
      ['responses decision', 'responses', ['reasoning.effort'], { reasoning: { effort: 'medium' } },
        { reasoning: { summary: 'detailed' } }, { reasoning: { effort: 'medium', summary: 'detailed' } }],
      ['responses off-null', 'responses', ['reasoning.effort'], {}, { reasoning: { effort: 'low', summary: 'concise' } }, { reasoning: { summary: 'concise' } }],
      // Messages: thinking whole, output_config.effort as a member next to the protected format
      ['messages adaptive', 'messages', ['thinking', 'output_config.effort'],
        { thinking: { type: 'adaptive', display: 'summarized' }, output_config: { effort: 'high' } },
        { thinking: { type: 'enabled', budget_tokens: 2000 }, output_config: { effort: 'low' }, top_k: 5 },
        { thinking: { type: 'adaptive', display: 'summarized' }, output_config: { effort: 'high' }, top_k: 5 }],
      ['messages off', 'messages', ['thinking', 'output_config.effort'], { thinking: { type: 'disabled' } },
        { thinking: { type: 'enabled', budget_tokens: 2000 }, output_config: { effort: 'low' } }, { thinking: { type: 'disabled' } }],
    ]
    for (const [label, endpoint, owned, runtime, configured, expected] of rows) {
      const base = { model: 'm', messages: [] }
      const body = mergeModelRequestBody({ ...base, ...runtime }, configured, endpoint, owned)
      assertDeepEqual(body, { ...base, ...expected }, label)
    }
  })

  await runCase('the editor rejects the reasoning fields it owns: a top-level field is refused, an owned member is removed from its object', () => {
    const chat = { apiType: 'openai-chat', reasoningKeys: ['thinking', 'reasoning_effort'] }
    const top = validateModelRequestParameters({ reasoning_effort: 'low', thinking: { type: 'disabled' }, top_p: 0.5 }, chat)
    assertEqual(top.valid, false, 'owned fields are refused')
    assertDeepEqual(top.issues, [
      { code: 'reasoning_key', path: '$.reasoning_effort', key: 'reasoning_effort' },
      { code: 'reasoning_key', path: '$.thinking', key: 'thinking' },
    ], 'one issue per owned field')
    assertDeepEqual(top.value, { top_p: 0.5 }, 'the rest is kept')
    // a padded key is the same field; the owned check runs before the duplicate check
    assertDeepEqual(
      validateModelRequestParameters({ ' thinking ': 1, thinking: 2 }, chat).issues.map((issue) => issue.code),
      ['reasoning_key', 'reasoning_key'],
      'padded and plain owned keys',
    )
    const responses = { apiType: 'openai-responses', reasoningKeys: ['reasoning.effort'] }
    const member = validateModelRequestParameters({ reasoning: { effort: 'high', generate_summary: 'auto' } }, responses)
    assertDeepEqual(member.issues, [{ code: 'reasoning_key', path: '$.reasoning.effort', key: 'reasoning.effort' }], 'owned member')
    assertDeepEqual(member.value, { reasoning: { generate_summary: 'auto' } }, 'the other members are kept')
    const only = validateModelRequestParameters({ reasoning: { effort: 'high' }, seed: 1 }, responses)
    assertDeepEqual(only.value, { seed: 1 }, 'a field of only owned members configures nothing')
    assertEqual(only.issues.length, 1, 'the owned member reported')
    // the summary keys are free, as null too (a configured `reasoning.summary` is sent instead of GyShell's; the
    // deprecated `generate_summary` is sent as configured)
    const summary = validateModelRequestParameters({ reasoning: { summary: null, generate_summary: 'concise' } }, responses)
    assertDeepEqual(summary, { valid: true, value: { reasoning: { summary: null, generate_summary: 'concise' } }, issues: [] }, 'summary keys are free')
    // a non-object value has no member to own: kept (the merge keeps the runtime object when it sends one)
    assertDeepEqual(validateModelRequestParameters({ reasoning: 'low' }, responses), { valid: true, value: { reasoning: 'low' }, issues: [] }, 'non-object')
    // Messages: the owned effort next to the protected format
    const messages = { apiType: 'anthropic-messages', reasoningKeys: ['thinking', 'output_config.effort'] }
    const both = validateModelRequestParameters({ output_config: { effort: 'low', format: { type: 'json' }, keep: 1 } }, messages)
    assertDeepEqual(both.issues.map((issue) => `${issue.code}:${issue.key}`), ['protected_key:output_config.format', 'reasoning_key:output_config.effort'], 'both members')
    assertDeepEqual(both.value, { output_config: { keep: 1 } }, 'the free member is kept')
    // without reasoning keys (no section, or stored settings) nothing is owned
    for (const scope of [undefined, { apiType: 'openai-chat' }, { apiType: 'openai-chat', reasoningKeys: [] }]) {
      assertDeepEqual(validateModelRequestParameters({ reasoning_effort: 'low', thinking: { type: 'x' } }, scope).issues, [], JSON.stringify(scope))
    }
  })

  await runCase('property: what the editor removes never changed what is sent, and what it accepts is sent as configured (6000 sets)', () => {
    const seed = 0x0e_d17
    let state = seed
    const rand = () => {
      state = (state + 0x6d2b79f5) | 0
      let t = Math.imul(state ^ (state >>> 15), 1 | state)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
    const pick = <T>(values: readonly T[]): T => values[Math.floor(rand() * values.length)]
    const SECTION_MODEL = { efforts: { off: null, low: 'low', high: 'high' }, defaultEffort: 'high' }
    const endpoints = [
      { apiType: 'openai-chat', baseUrl: 'https://proxy.test/v1', kind: 'chat' },
      { apiType: 'openai-chat', baseUrl: 'https://api.deepseek.com', kind: 'chat' },
      { apiType: 'openai-chat', baseUrl: 'https://proxy.test/v1', dialect: 'kimi', kind: 'chat' },
      { apiType: 'openai-chat', baseUrl: 'https://openrouter.ai/api/v1', kind: 'chat' },
      { apiType: 'openai-responses', baseUrl: 'https://api.openai.com/v1', kind: 'responses' },
      { apiType: 'anthropic-messages', baseUrl: 'https://api.anthropic.com', kind: 'messages' },
    ] as const
    const values = ['low', 1, true, null, { type: 'enabled' }, { effort: 'low' }, { effort: 'low', exclude: true }, { summary: 'auto', other: 2 }, { other: 3 }, [1]]
    const fields = ['reasoning_effort', 'thinking', 'reasoning', 'output_config', 'top_p', 'seed', 'top_k', 'extra_body']
    const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
    let accepted = 0
    let refused = 0
    for (let i = 0; i < 6000; i += 1) {
      const endpoint = pick(endpoints)
      const owned = reasoningOwnedRequestKeys({ ...endpoint, reasoning: SECTION_MODEL } as any)
      const configured: Record<string, unknown> = {}
      for (const field of fields) if (rand() < 0.35) configured[field] = pick(values)
      // the runtime body of one call: GyShell's reasoning fields present or not (an off level sends none)
      const runtime: Record<string, unknown> = { model: 'm', messages: [] }
      if (rand() < 0.6) {
        for (const key of owned) {
          const [field, member] = key.split('.')
          if (member) runtime[field] = { ...(isRecord(runtime[field]) ? runtime[field] : {}), [member]: 'runtime' }
          else runtime[field] = { runtime: true }
        }
        if (rand() < 0.3) runtime.reasoning = { ...(isRecord(runtime.reasoning) ? runtime.reasoning : {}), extra: 'runtime' }
      }
      const label = `seed=${seed} i=${i} ${JSON.stringify({ endpoint, configured, runtime })}`
      const result = validateModelRequestParameters(configured, { apiType: endpoint.apiType, reasoningKeys: owned })
      const sentAsConfigured = mergeModelRequestBody(runtime, configured, endpoint.kind, owned)
      const sentAsSaved = mergeModelRequestBody(runtime, result.value, endpoint.kind, owned)
      assertDeepEqual(sentAsSaved, sentAsConfigured, `${label}: saving the editor's value sends the same body`)
      const reasoningIssues = result.issues.filter((issue) => issue.code === 'reasoning_key').map((issue) => issue.key).sort()
      // exactly the owned keys the set names are reported
      const named = owned.filter((key) => {
        const [field, member] = key.split('.')
        return member ? isRecord(configured[field]) && Object.prototype.hasOwnProperty.call(configured[field], member) : field in configured
      }).sort()
      assertDeepEqual(reasoningIssues, named, `${label}: reported keys`)
      if (result.valid) {
        accepted += 1
        // accepted: every configured field is sent as configured (merged one level with a runtime object), except a
        // non-object value where GyShell sends an object with an owned member
        for (const [key, value] of Object.entries(configured)) {
          const runtimeValue = runtime[key]
          const ownsMember = owned.some((ownedKey) => ownedKey.startsWith(`${key}.`))
          if (ownsMember && !isRecord(value) && isRecord(runtimeValue)) {
            assertDeepEqual(sentAsConfigured[key], runtimeValue, `${label}: ${key} keeps the runtime object`)
            continue
          }
          const expected = isRecord(runtimeValue) && isRecord(value) ? { ...runtimeValue, ...value } : value
          assertDeepEqual(sentAsConfigured[key], expected, `${label}: ${key} is sent as configured`)
        }
      } else if (reasoningIssues.length > 0) {
        refused += 1
      }
    }
    assertEqual(accepted > 500 && refused > 1500, true, `both outcomes were exercised: accepted=${accepted} refused=${refused}`)
  })

  await runCase('the client fetch of a model with a reasoning section protects its owned keys', async () => {
    const originalFetch = globalThis.fetch
    const captured: Array<Record<string, unknown>> = []
    globalThis.fetch = async (_input, init) => {
      captured.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
      return new Response('{}', { status: 200 })
    }
    try {
      const send = async (reasoning: unknown) => {
        const configuration = createOpenAIClientConfiguration({
          baseUrl: 'https://api.deepseek.com',
          apiType: 'openai-chat',
          requestParameters: { thinking: { type: 'disabled' }, reasoning_effort: 'low', top_p: 0.3 },
          ...(reasoning ? { reasoning } : {}),
        } as any)
        await configuration.fetch?.('https://api.deepseek.com/chat/completions', {
          method: 'POST',
          body: JSON.stringify({ model: 'm', messages: [], thinking: { type: 'enabled' }, reasoning_effort: 'high' }),
        })
      }
      await send(SECTION)
      assertDeepEqual(captured[0], { model: 'm', messages: [], thinking: { type: 'enabled' }, reasoning_effort: 'high', top_p: 0.3 }, 'owned')
      await send(undefined)
      assertDeepEqual(captured[1], { model: 'm', messages: [], thinking: { type: 'disabled' }, reasoning_effort: 'low', top_p: 0.3 }, 'raw fields win without a section')
    } finally {
      globalThis.fetch = originalFetch
    }
  })
}

void run().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
