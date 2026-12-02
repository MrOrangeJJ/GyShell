import { version } from '../../../../package.json'

/**
 * The User-Agent GyShell identifies itself with to model APIs, remote MCP servers and the update check: the product
 * token of this build, e.g. `GyShell/3.0.0`. The version is the app's, from the root package.json.
 */
export const GYSHELL_USER_AGENT = `GyShell/${version}`

const USER_AGENT_HEADER = 'user-agent'

/**
 * fetch that sends GYSHELL_USER_AGENT as the request's User-Agent, replacing the one the client library set
 * (LangChain `langchainjs-openai/...`, the OpenAI SDK `OpenAI/JS ...`, the Anthropic SDK `Anthropic/JS ...`). Every other
 * header, the body and the signal are passed on unchanged. Without a `delegate`, globalThis.fetch is looked up when
 * each request is sent.
 */
export function withGyShellUserAgent(delegate?: typeof globalThis.fetch): typeof globalThis.fetch {
  // async: a bad header fails the returned promise, as fetch itself would, instead of throwing
  return async (input, init) => {
    const send = delegate ?? globalThis.fetch
    // a Request (of any realm) carries headers of its own; a string or URL carries none
    const requestHeaders = typeof input === 'string' || input instanceof URL ? undefined : input.headers
    const headers = new Headers(init?.headers ?? requestHeaders)
    headers.set(USER_AGENT_HEADER, GYSHELL_USER_AGENT)
    return send(input, { ...init, headers })
  }
}

/**
 * Headers configured by the user for a server (e.g. an MCP server), with GYSHELL_USER_AGENT added unless they already
 * name a User-Agent (in any letter case): a server that needs a specific User-Agent keeps the configured one.
 */
export function withDefaultGyShellUserAgent(
  headers: Readonly<Record<string, string>> | undefined
): Record<string, string> {
  const configured = { ...(headers ?? {}) }
  const named = Object.keys(configured).some((name) => name.trim().toLowerCase() === USER_AGENT_HEADER)
  return named ? configured : { 'User-Agent': GYSHELL_USER_AGENT, ...configured }
}
