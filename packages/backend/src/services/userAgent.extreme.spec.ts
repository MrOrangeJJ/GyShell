import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { HumanMessage } from '@langchain/core/messages'
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { version } from '../../../../package.json'
import type { ModelDefinition } from '../types'
import { createAnthropicClient } from './model/adapters/anthropicMessages'
import { createOpenAIChatTransport } from './model/adapters/openaiChat'
import { createOpenAIResponsesTransport } from './model/adapters/openaiResponses'
import { GYSHELL_USER_AGENT, withDefaultGyShellUserAgent, withGyShellUserAgent } from './userAgent'

const runCase = async (name: string, fn: () => Promise<void> | void): Promise<void> => {
  await fn()
  console.log(`PASS ${name}`)
}

interface CapturedRequest {
  readonly method: string
  readonly path: string
  readonly headers: http.IncomingHttpHeaders
  readonly body: string
}

/** A local server that records every request and answers each with a 500 (no retries: one request per call). */
const withCaptureServer = async (
  fn: (baseUrl: string, requests: CapturedRequest[]) => Promise<void>
): Promise<void> => {
  const requests: CapturedRequest[] = []
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => (body += chunk))
    req.on('end', () => {
      requests.push({ method: req.method ?? '', path: req.url ?? '', headers: req.headers, body })
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'captured', type: 'server_error' } }))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  try {
    await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

const definition = (baseUrl: string, overrides: Partial<ModelDefinition> = {}): ModelDefinition =>
  ({
    id: 'model-1',
    name: 'Model',
    model: 'provider-model',
    apiKey: 'sk-test',
    baseUrl,
    maxTokens: 128000,
    apiType: 'openai-chat',
    ...overrides
  }) as ModelDefinition

const drain = async (stream: AsyncIterable<unknown>): Promise<void> => {
  for await (const _chunk of stream) {
    // drained
  }
}

const assertGyShellOnly = (request: CapturedRequest | undefined, label: string): void => {
  assert.ok(request, `${label}: a request was sent`)
  assert.equal(request.headers['user-agent'], GYSHELL_USER_AGENT, `${label}: the User-Agent is GyShell's`)
}

const main = async () => {
  await runCase('the product token carries the app version of the root package.json', () => {
    assert.equal(GYSHELL_USER_AGENT, `GyShell/${version}`)
    assert.match(GYSHELL_USER_AGENT, /^GyShell\/\d+\.\d+\.\d+/)
  })

  await runCase('withGyShellUserAgent replaces a library User-Agent and keeps every other part of the request', async () => {
    const seen: Array<{ input: unknown; init: RequestInit | undefined }> = []
    const delegate: typeof globalThis.fetch = async (input, init) => {
      seen.push({ input, init })
      return new Response('{}')
    }
    const send = withGyShellUserAgent(delegate)
    const controller = new AbortController()
    const inits: RequestInit[] = [
      { method: 'POST', body: '{"a":1}', signal: controller.signal, headers: { 'User-Agent': 'langchainjs-openai/1.0.0', 'X-Keep': 'k' } },
      { method: 'POST', body: 'x', headers: new Headers({ 'user-agent': 'OpenAI/JS 7.39.0', 'x-keep': 'k' }) },
      { method: 'GET', headers: [['USER-AGENT', 'Anthropic/JS 0.122.0'], ['X-Keep', 'k']] }
    ]
    for (const init of inits) await send('https://provider.test/v1/chat/completions', init)
    assert.equal(seen.length, inits.length)
    seen.forEach(({ input, init }, index) => {
      const original = inits[index]
      const headers = new Headers(init?.headers)
      assert.equal(input, 'https://provider.test/v1/chat/completions', `${index}: input passed on`)
      assert.equal(headers.get('user-agent'), GYSHELL_USER_AGENT, `${index}: one User-Agent, GyShell's`)
      assert.equal(headers.get('x-keep'), 'k', `${index}: other headers kept`)
      assert.equal(init?.method, original.method, `${index}: method kept`)
      assert.equal(init?.body, original.body, `${index}: body kept`)
      assert.equal(init?.signal, original.signal, `${index}: signal kept`)
    })
    assert.equal(new Headers(inits[1].headers).get('user-agent'), 'OpenAI/JS 7.39.0', 'the caller headers are not mutated')
  })

  await runCase('withGyShellUserAgent keeps the headers of a Request input sent without init headers', async () => {
    let captured: RequestInit | undefined
    const send = withGyShellUserAgent(async (_input, init) => {
      captured = init
      return new Response('{}')
    })
    await send(new Request('https://provider.test/v1/messages', { headers: { authorization: 'Bearer t', 'user-agent': 'x' } }))
    const headers = new Headers(captured?.headers)
    assert.equal(headers.get('authorization'), 'Bearer t')
    assert.equal(headers.get('user-agent'), GYSHELL_USER_AGENT)
  })

  await runCase('withGyShellUserAgent without a delegate looks up globalThis.fetch per request', async () => {
    const original = globalThis.fetch
    const send = withGyShellUserAgent()
    let calls = 0
    globalThis.fetch = async (_input, init) => {
      calls += 1
      assert.equal(new Headers(init?.headers).get('user-agent'), GYSHELL_USER_AGENT)
      return new Response('{}')
    }
    try {
      await send('https://provider.test/x')
    } finally {
      globalThis.fetch = original
    }
    assert.equal(calls, 1, 'the fetch installed after creation was used')
  })

  await runCase('withDefaultGyShellUserAgent adds GyShell only when the configured headers name no User-Agent', () => {
    assert.deepEqual(withDefaultGyShellUserAgent(undefined), { 'User-Agent': GYSHELL_USER_AGENT })
    const configured = { Authorization: 'Bearer t' }
    assert.deepEqual(withDefaultGyShellUserAgent(configured), { 'User-Agent': GYSHELL_USER_AGENT, Authorization: 'Bearer t' })
    assert.deepEqual(configured, { Authorization: 'Bearer t' }, 'the configured headers are not mutated')
    for (const name of ['User-Agent', 'user-agent', 'USER-AGENT', ' User-Agent ']) {
      assert.deepEqual(withDefaultGyShellUserAgent({ [name]: 'custom/1' }), { [name]: 'custom/1' }, name)
    }
  })

  await runCase('real openai-chat (LangChain ChatOpenAICompletions): every request sends only GyShell as User-Agent', async () => {
    await withCaptureServer(async (root, requests) => {
      const transport = createOpenAIChatTransport(definition(`${root}/v1`))
      await assert.rejects(async () => drain(await transport.stream([new HumanMessage('q')])))
      const withParameters = createOpenAIChatTransport(definition(`${root}/v1`, { requestParameters: { seed: 7 } }))
      await assert.rejects(async () => drain(await withParameters.stream([new HumanMessage('q')])))
      assert.equal(requests.length, 2)
      requests.forEach((request, index) => {
        assert.equal(request.path, '/v1/chat/completions')
        assertGyShellOnly(request, `openai-chat #${index}`)
      })
      assert.equal(JSON.parse(requests[1].body).seed, 7, 'the configured parameters still reach the body')
    })
  })

  await runCase('real openai-responses (LangChain ChatOpenAIResponses): the request sends only GyShell as User-Agent', async () => {
    await withCaptureServer(async (root, requests) => {
      const transport = createOpenAIResponsesTransport(definition(`${root}/v1`, { apiType: 'openai-responses' }))
      await assert.rejects(transport.invoke([new HumanMessage('q')]))
      assert.equal(requests.length, 1)
      assert.equal(requests[0].path, '/v1/responses')
      assertGyShellOnly(requests[0], 'openai-responses')
    })
  })

  await runCase('real anthropic-messages (Anthropic SDK): the request sends only GyShell as User-Agent', async () => {
    await withCaptureServer(async (root, requests) => {
      const client = createAnthropicClient(
        definition(root, { apiType: 'anthropic-messages', requestParameters: { top_k: 5 } })
      )
      await assert.rejects(
        client.messages.create({ model: 'claude-test', max_tokens: 16, messages: [{ role: 'user', content: 'q' }] })
      )
      assert.equal(requests.length, 1)
      assert.equal(requests[0].path, '/v1/messages')
      assertGyShellOnly(requests[0], 'anthropic-messages')
      assert.equal(requests[0].headers['x-api-key'], 'sk-test', 'the credential header is untouched')
      assert.equal(JSON.parse(requests[0].body).top_k, 5, 'the configured parameters still reach the body')
    })
  })

  await runCase('real MCP Streamable HTTP transport: configured headers with the default User-Agent reach the server', async () => {
    await withCaptureServer(async (root, requests) => {
      const transport = new StreamableHTTPClientTransport(new URL(`${root}/mcp`), {
        requestInit: { headers: withDefaultGyShellUserAgent({ Authorization: 'Bearer t' }) }
      })
      await transport.start()
      await assert.rejects(transport.send({ jsonrpc: '2.0', id: 1, method: 'ping' }))
      await transport.close()
      assert.equal(requests.length, 1)
      assertGyShellOnly(requests[0], 'mcp')
      assert.equal(requests[0].headers.authorization, 'Bearer t')
    })
  })

  await runCase('real MCP SSE transport: the event stream request carries the default User-Agent too', async () => {
    await withCaptureServer(async (root, requests) => {
      const transport = new SSEClientTransport(new URL(`${root}/sse`), {
        requestInit: { headers: withDefaultGyShellUserAgent({ Authorization: 'Bearer t' }) }
      })
      await assert.rejects(transport.start())
      await transport.close()
      assert.equal(requests.length, 1)
      assert.equal(requests[0].method, 'GET')
      assertGyShellOnly(requests[0], 'mcp sse')
      assert.equal(requests[0].headers.authorization, 'Bearer t')
    })
  })
}

void main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
