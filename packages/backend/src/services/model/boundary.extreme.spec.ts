import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { MODEL_API_TYPES } from '@gyshell/shared'
import { BUILTIN_PROVIDER_REGISTRATIONS } from './adapters'

/**
 * Model-layer boundary (call sites receive a ModelCallGate, never a raw client). Outside
 * `packages/backend/src/services/model/`, no production source may import a provider client package, name a provider
 * client class, or bind tools on a client itself. No production source at all, the model layer included, asks a
 * client for structured output: every decision is one plain tool call. Specs are exempt (they drive fakes).
 */

const runCase = (name: string, fn: () => void): void => {
  fn()
  console.log(`PASS ${name}`)
}

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../..')
const MODEL_DIR = path.join(repoRoot, 'packages/backend/src/services/model') + path.sep
const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.mjs', '.cjs'])
const SKIPPED_DIRECTORIES = new Set(['node_modules', 'dist', 'out', 'build', '.vite'])

/** `everywhere`: the rule holds in the model layer too */
const FORBIDDEN: ReadonlyArray<{ readonly rule: string; readonly pattern: RegExp; readonly everywhere?: boolean }> = [
  { rule: 'provider client package import', pattern: /from\s+['"](?:@langchain\/(?:openai|anthropic)|@anthropic-ai\/sdk)(?:\/[^'"]*)?['"]/ },
  {
    rule: 'provider client package import',
    pattern: /(?:import|require)\s*\(\s*['"](?:@langchain\/(?:openai|anthropic)|@anthropic-ai\/sdk)(?:\/[^'"]*)?['"]/
  },
  { rule: 'raw ChatOpenAI client', pattern: /\bnew\s+ChatOpenAI\b/ },
  { rule: 'raw Chat Completions client', pattern: /\bChatOpenAICompletions\b/ },
  { rule: 'raw Responses client', pattern: /\bChatOpenAIResponses\b/ },
  { rule: 'raw Anthropic client', pattern: /\bChatAnthropic\b/ },
  { rule: 'raw Anthropic SDK client', pattern: /\bnew\s+Anthropic\b/ },
  { rule: 'client tool binding', pattern: /\.bindTools\s*\(/ },
  { rule: 'client structured output', pattern: /\.withStructuredOutput\s*\(/, everywhere: true }
]

interface Violation {
  readonly file: string
  readonly line: number
  readonly rule: string
  readonly text: string
}

const isSpec = (file: string) => /\.spec\.[cm]?[jt]sx?$/.test(file)

function walk(directory: string, out: string[]): void {
  if (!fs.existsSync(directory)) return
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name)
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRECTORIES.has(entry.name)) walk(full, out)
    } else if (entry.isFile() && SOURCE_EXTENSIONS.has(path.extname(entry.name))) {
      out.push(full)
    }
  }
}

function violationsIn(file: string, source: string, rules = FORBIDDEN): Violation[] {
  const found: Violation[] = []
  const lines = source.split('\n')
  for (let index = 0; index < lines.length; index += 1) {
    for (const { rule, pattern } of rules) {
      if (pattern.test(lines[index])) {
        found.push({ file: path.relative(repoRoot, file), line: index + 1, rule, text: lines[index].trim() })
      }
    }
  }
  return found
}

/** production sources: every package/app `src`, plus the local evaluator harness when it is checked out */
function productionSources(): string[] {
  const files: string[] = []
  for (const group of ['packages', 'apps']) {
    const groupDir = path.join(repoRoot, group)
    if (!fs.existsSync(groupDir)) continue
    for (const entry of fs.readdirSync(groupDir, { withFileTypes: true })) {
      if (entry.isDirectory()) walk(path.join(groupDir, entry.name, 'src'), files)
    }
  }
  walk(path.join(repoRoot, 'packages/backend/evals'), files)
  return files.filter((file) => !isSpec(file))
}

runCase('the detector flags every forbidden form and nothing else', () => {
  const flagged = [
    `import { ChatOpenAI } from '@langchain/openai'`,
    `import type { ChatOpenAICompletions } from "@langchain/openai"`,
    `import { ChatAnthropic } from '@langchain/anthropic'`,
    `export { x } from '@langchain/openai/dist/thing'`,
    `const m = await import('@langchain/anthropic')`,
    `const m = require("@langchain/openai")`,
    `const client = new ChatOpenAI({ model })`,
    `const client = new ChatOpenAICompletions({ model })`,
    `type R = ChatOpenAIResponses`,
    `const a = new ChatAnthropic({})`,
    `import { Anthropic } from '@anthropic-ai/sdk'`,
    `import type { MessageParam } from "@anthropic-ai/sdk/resources/messages"`,
    `const sdk = require('@anthropic-ai/sdk')`,
    `const sdk = await import("@anthropic-ai/sdk/client")`,
    `const raw = new Anthropic({ apiKey })`,
    `const bound = client.bindTools(tools)`,
    `client\n  .bindTools ([tool])`.split('\n')[1],
    `const s = model.withStructuredOutput(schema, { method: 'jsonSchema' })`
  ]
  for (const line of flagged) assert.ok(violationsIn('/x.ts', line).length > 0, line)
  const clean = [
    `import { HumanMessage } from '@langchain/core/messages'`,
    `import { convertToOpenAITool } from '@langchain/core/utils/function_calling'`,
    `const gate = createProfileModelGate(profile, items)`,
    `await gate.invokeDecision({ role, callSite, decisionName, schema, messages, run })`,
    `const ChatOpenAIish = 1`,
    `const bindToolsLater = true`,
    `import { x } from '@langchain/openai-compat-shim'`,
    `import { x } from '@anthropic-ai/sdk-shim'`,
    `const AnthropicLike = new AnthropicLikeThing()`,
    `const label = 'Anthropic Messages'`
  ]
  for (const line of clean) assert.deepEqual(violationsIn('/x.ts', line), [], line)
})

runCase('the scan covers the call-site sources, and the model layer is where clients live', () => {
  const files = productionSources()
  const relative = new Set(files.map((file) => path.relative(repoRoot, file)))
  for (const required of [
    'packages/backend/src/services/AgentService_v2.ts',
    'packages/backend/src/services/TerminalCommandDraftService.ts',
    'packages/backend/src/services/AgentHelper/helpers.ts',
    'packages/backend/src/services/AgentHelper/utils/model_config.ts',
    'packages/backend/src/services/model/callGate.ts',
    'packages/backend/src/services/model/adapters/openaiChat.ts'
  ]) {
    assert.ok(relative.has(required), `scan must include ${required}`)
  }
  // the model probe (its own raw client) is gone, not merely moved out of the scan
  assert.equal(fs.existsSync(path.join(repoRoot, 'packages/backend/src/services/ModelCapabilityService.ts')), false)
  assert.equal([...relative].some((file) => /ModelCapabilityService/.test(file)), false)
  assert.ok(files.length > 100, `expected a full source scan, got ${files.length} files`)
  assert.ok(!files.some(isSpec), 'specs are exempt')

  // positive control: the allowed zone does contain the forbidden forms, so the patterns match real code
  const inModel = files.filter((file) => file.startsWith(MODEL_DIR))
  const modelRules = new Set(inModel.flatMap((file) => violationsIn(file, fs.readFileSync(file, 'utf8')).map((v) => v.rule)))
  for (const rule of [
    'provider client package import',
    'raw Chat Completions client',
    'raw Anthropic client',
    'raw Anthropic SDK client',
    'client tool binding'
  ]) {
    assert.ok(modelRules.has(rule), `model layer should exercise rule: ${rule}`)
  }
})

runCase('no production source outside the model layer holds a raw provider client', () => {
  const violations = productionSources()
    .filter((file) => !file.startsWith(MODEL_DIR))
    .flatMap((file) => violationsIn(file, fs.readFileSync(file, 'utf8')))
  assert.deepEqual(
    violations,
    [],
    violations.map((v) => `${v.file}:${v.line} [${v.rule}] ${v.text}`).join('\n')
  )
})

runCase('no production source, the model layer included, asks a client for structured output', () => {
  const everywhere = FORBIDDEN.filter((rule) => rule.everywhere)
  assert.deepEqual(everywhere.map((rule) => rule.rule), ['client structured output'])
  const files = productionSources()
  assert.ok(files.some((file) => file.startsWith(MODEL_DIR)), 'the model layer is scanned')
  const violations = files.flatMap((file) => violationsIn(file, fs.readFileSync(file, 'utf8'), everywhere))
  assert.deepEqual(
    violations,
    [],
    violations.map((v) => `${v.file}:${v.line} [${v.rule}] ${v.text}`).join('\n')
  )
  // the restricted rule set still matches the forbidden form
  assert.equal(violationsIn('/x.ts', 'const s = model.withStructuredOutput(schema)', everywhere).length, 1)
})

runCase('every API type the settings UI offers has exactly one adapter in this build', () => {
  const registered = BUILTIN_PROVIDER_REGISTRATIONS.map((registration) => registration.apiType)
  assert.equal(new Set(registered).size, registered.length, 'one adapter per API type')
  assert.deepEqual([...registered].sort(), [...MODEL_API_TYPES].sort())
})
