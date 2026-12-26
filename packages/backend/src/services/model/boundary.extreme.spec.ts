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
 * client for structured output: every decision is one plain tool call. The model layer imports nothing from
 * AgentHelper: the code both use lives in `services/llmCore/`, which imports only node built-ins, `@langchain/core`
 * and its own files. Specs are exempt (they drive fakes).
 */

const runCase = (name: string, fn: () => void): void => {
  fn()
  console.log(`PASS ${name}`)
}

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../..')
const MODEL_DIR = path.join(repoRoot, 'packages/backend/src/services/model') + path.sep
const LLM_CORE_DIR = path.join(repoRoot, 'packages/backend/src/services/llmCore') + path.sep
const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.mjs', '.cjs'])
const SKIPPED_DIRECTORIES = new Set(['node_modules', 'dist', 'out', 'build', '.vite'])

interface Rule {
  readonly rule: string
  /** matched over the whole source (global) */
  readonly pattern?: RegExp
  /** tested on the specifier of every import the source makes (MODULE_SPECIFIER) */
  readonly specifier?: (specifier: string, file: string) => boolean
  /** the rule holds in the model layer too */
  readonly everywhere?: boolean
}

/**
 * The specifier of every import a source makes: static, type and side-effect imports and re-exports (in quotes), and
 * `import()` and `require()` (in quotes or backticks, the specifier on the keyword's line or a later one): group 2 or
 * group 4. A keyword right after a quote (`'import'`) starts none, and neither does prose like "from `x`" (a static
 * specifier is never a template literal).
 */
const MODULE_SPECIFIER = /(?<![\w$'"`])(?:(?:from|import)\s*(['"])([^'"\n]*)\1|(?:import|require)\s*\(\s*(['"`])([^'"`\n]*)\3)/g

const PROVIDER_CLIENT_PACKAGE = /^(?:@langchain\/(?:openai|anthropic)|@anthropic-ai\/sdk)(?:\/|$)/

const FORBIDDEN: readonly Rule[] = [
  { rule: 'provider client package import', specifier: (specifier) => PROVIDER_CLIENT_PACKAGE.test(specifier) },
  { rule: 'raw ChatOpenAI client', pattern: /\bnew\s+ChatOpenAI\b/g },
  { rule: 'raw Chat Completions client', pattern: /\bChatOpenAICompletions\b/g },
  { rule: 'raw Responses client', pattern: /\bChatOpenAIResponses\b/g },
  { rule: 'raw Anthropic SDK client', pattern: /\bnew\s+Anthropic\b/g },
  { rule: 'client tool binding', pattern: /\.bindTools\s*\(/g },
  { rule: 'client structured output', pattern: /\.withStructuredOutput\s*\(/g, everywhere: true }
]

/** in the model layer: an import of AgentHelper */
const MODEL_LAYER_FORBIDDEN: readonly Rule[] = [
  { rule: 'model layer imports AgentHelper', specifier: (specifier) => /\bAgentHelper\b/.test(specifier) }
]

const isInside = (directory: string, target: string) => (target + path.sep).startsWith(directory)

/** in llmCore: an import of anything but `node:*`, `@langchain/core` and llmCore's own files (where a path resolves) */
const LLM_CORE_FORBIDDEN: readonly Rule[] = [
  {
    rule: 'llmCore imports outside node, @langchain/core and llmCore',
    specifier: (specifier, file) =>
      !specifier.startsWith('node:') &&
      !/^@langchain\/core(?:\/|$)/.test(specifier) &&
      !(/^\.\.?(?:\/|$)/.test(specifier) && isInside(LLM_CORE_DIR, path.resolve(path.dirname(file), specifier)))
  }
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

/** the 1-based line of an offset in source */
function lineAt(source: string, offset: number): number {
  let line = 1
  for (let at = source.indexOf('\n'); at !== -1 && at < offset; at = source.indexOf('\n', at + 1)) line += 1
  return line
}

function violationsIn(file: string, source: string, rules = FORBIDDEN): Violation[] {
  const found: Violation[] = []
  const lines = source.split('\n')
  const report = (offset: number, rule: string) => {
    const line = lineAt(source, offset)
    found.push({ file: path.relative(repoRoot, file), line, rule, text: lines[line - 1].trim() })
  }
  for (const { rule, pattern, specifier } of rules) {
    if (pattern) for (const match of source.matchAll(pattern)) report(match.index, rule)
    if (!specifier) continue
    for (const match of source.matchAll(MODULE_SPECIFIER)) {
      const imported = match[2] ?? match[4]
      // at the specifier, which can be on a later line than its keyword
      if (specifier(imported, file)) report(match.index + match[0].length - 1 - imported.length, rule)
    }
  }
  return found
}

const format = (violations: Violation[]) => violations.map((v) => `${v.file}:${v.line} [${v.rule}] ${v.text}`).join('\n')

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
    `import '@langchain/openai'`,
    `import{x}from'@langchain/openai'`,
    `const m = await import('@langchain/anthropic')`,
    `const m = await import(\`@langchain/anthropic\`)`,
    `const m = await import(\n  '@langchain/openai/chat_models'\n)`,
    `const m = require("@langchain/openai")`,
    `const client = new ChatOpenAI({ model })`,
    `const client = new ChatOpenAICompletions({ model })`,
    `type R = ChatOpenAIResponses`,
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
    'packages/backend/src/services/agent/graph/nodes/mainModelStream.ts',
    'packages/backend/src/services/agent/modelDecisions.ts',
    'packages/backend/src/services/TerminalCommandDraftService.ts',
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

  // positive control: the allowed zone does contain the forbidden forms, so the rules match real code
  const inModel = files.filter((file) => file.startsWith(MODEL_DIR))
  const modelRules = new Set(inModel.flatMap((file) => violationsIn(file, fs.readFileSync(file, 'utf8')).map((v) => v.rule)))
  for (const rule of [
    'provider client package import',
    'raw Chat Completions client',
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
  assert.deepEqual(violations, [], format(violations))
})

runCase('no production source, the model layer included, asks a client for structured output', () => {
  const everywhere = FORBIDDEN.filter((rule) => rule.everywhere)
  assert.deepEqual(everywhere.map((rule) => rule.rule), ['client structured output'])
  const files = productionSources()
  assert.ok(files.some((file) => file.startsWith(MODEL_DIR)), 'the model layer is scanned')
  const violations = files.flatMap((file) => violationsIn(file, fs.readFileSync(file, 'utf8'), everywhere))
  assert.deepEqual(violations, [], format(violations))
  // the restricted rule set still matches the forbidden form
  assert.equal(violationsIn('/x.ts', 'const s = model.withStructuredOutput(schema)', everywhere).length, 1)
})

runCase('every API type the settings UI offers has exactly one adapter in this build', () => {
  const registered = BUILTIN_PROVIDER_REGISTRATIONS.map((registration) => registration.apiType)
  assert.equal(new Set(registered).size, registered.length, 'one adapter per API type')
  assert.deepEqual([...registered].sort(), [...MODEL_API_TYPES].sort())
})

runCase('no model-layer source imports AgentHelper', () => {
  for (const line of [
    `import { isAbortError, isContextWindowExceededError } from '../AgentHelper/utils/runtime'`,
    `} from '../../AgentHelper/utils/streamed_tool_call_integrity'`,
    `export * from "../AgentHelper/utils/common"`,
    `const m = await import('../../AgentHelper/utils/raw_response')`,
    `const m = await import(\`../AgentHelper/utils/raw_response\`)`,
    `const m = await import(\n  '../../AgentHelper/utils/raw_response'\n)`,
    `import{markEphemeral}from'../AgentHelper/utils/common'`,
    `const m = require('../AgentHelper/tool_batch_planner')`,
    `import '../AgentHelper/utils/message_clone'`
  ]) {
    assert.ok(violationsIn('/x.ts', line, MODEL_LAYER_FORBIDDEN).length > 0, line)
  }
  for (const line of [
    `import { cloneMessageWithPatch } from '../llmCore/message_clone'`,
    ` * This module has no runtime imports, so low-level helpers (AgentHelper/utils/runtime) can read it without an import`
  ]) {
    assert.deepEqual(violationsIn('/x.ts', line, MODEL_LAYER_FORBIDDEN), [], line)
  }
  // positive control: the agent does import AgentHelper, so the rule matches real code
  const agent = path.join(repoRoot, 'packages/backend/src/services/agent/graph/nodes/mainModelStream.ts')
  assert.ok(violationsIn(agent, fs.readFileSync(agent, 'utf8'), MODEL_LAYER_FORBIDDEN).length > 0)

  const inModel = productionSources().filter((file) => file.startsWith(MODEL_DIR))
  const scanned = new Set(inModel.map((file) => path.relative(repoRoot, file)))
  for (const file of ['errors.ts', 'turnMeta.ts', 'prepareForTarget.ts', 'adapters/openaiChat.ts']) {
    assert.ok(scanned.has(`packages/backend/src/services/model/${file}`), `scan must include model/${file}`)
  }
  const violations = inModel.flatMap((file) => violationsIn(file, fs.readFileSync(file, 'utf8'), MODEL_LAYER_FORBIDDEN))
  assert.deepEqual(violations, [], format(violations))
})

runCase('llmCore imports only node built-ins, @langchain/core and its own files', () => {
  const coreFile = path.join(LLM_CORE_DIR, 'example.ts')
  for (const line of [
    `import { rememberedErrorClassification } from '../model/classifiedErrors'`,
    `import { markEphemeral } from '../AgentHelper/utils/common'`,
    `} from '@langchain/openai'`,
    `export * from '@langchain/core-shim'`,
    `import { isDeepStrictEqual } from 'util'`,
    `const m = await import('../types')`,
    `const m = await import(\`../model/errors\`)`,
    `const m = require(\n  '../model/errors'\n)`,
    `import{x}from'../model/errors'`,
    `import { y } from './..'`,
    `const m = require("./nested/../../model/errors")`,
    `import '../history/historySchemaV2'`
  ]) {
    assert.ok(violationsIn(coreFile, line, LLM_CORE_FORBIDDEN).length > 0, line)
  }
  for (const line of [
    `import { AIMessageChunk } from "@langchain/core/messages";`,
    `import type { BaseMessage } from '@langchain/core'`,
    `import { isDeepStrictEqual } from "node:util";`,
    `import { extractText } from "./text";`,
    `import { extractText } from '../llmCore/text'`,
    `const kinds = ['import', 'export']`,
    ` * the calls (\`additional_kwargs.tool_calls\`) are derived from \`calls\`, so they cannot differ`
  ]) {
    assert.deepEqual(violationsIn(coreFile, line, LLM_CORE_FORBIDDEN), [], line)
  }
  // positive control: AgentHelper's runtime reads the model layer, so the rule matches real code
  const runtime = path.join(repoRoot, 'packages/backend/src/services/AgentHelper/utils/runtime.ts')
  assert.ok(
    violationsIn(runtime, fs.readFileSync(runtime, 'utf8'), LLM_CORE_FORBIDDEN).some((v) =>
      v.text.includes('model/classifiedErrors')
    )
  )

  const inCore = productionSources().filter((file) => file.startsWith(LLM_CORE_DIR))
  const scanned = new Set(inCore.map((file) => path.basename(file)))
  for (const file of [
    'error_predicates.ts',
    'message_clone.ts',
    'raw_response.ts',
    'streamed_model_response.ts',
    'streamed_tool_call_integrity.ts',
    'text.ts',
    'tool_call_history.ts',
    'tool_call_repair.ts'
  ]) {
    assert.ok(scanned.has(file), `scan must include llmCore/${file}`)
  }
  const violations = inCore.flatMap((file) => violationsIn(file, fs.readFileSync(file, 'utf8'), LLM_CORE_FORBIDDEN))
  assert.deepEqual(violations, [], format(violations))
})
