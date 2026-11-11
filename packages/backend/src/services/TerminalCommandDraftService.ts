import { randomUUID } from 'node:crypto'
import { HumanMessage, SystemMessage, type BaseMessage } from '@langchain/core/messages'
import { z } from 'zod'
import { isValidTerminalRuntimeId } from '@gyshell/shared'
import { AgentHelpers } from './AgentHelper/helpers'
import { invokeDecisionWithRetry } from './AgentHelper/utils/model_decision'
import type { ModelCallGate } from './model/callGate'
import { createSingleModelGate, resolveProfileGate } from './model/profileGate'
import type { TerminalTab } from '../types'
import type { TerminalService } from './TerminalService'
import type { ISettingsRuntime } from './runtimeContracts'

const COMMAND_DRAFT_CONTEXT_LINES = 100
const COMMAND_DRAFT_RETRY_MAX = 4
const COMMAND_DRAFT_RETRY_DELAYS_MS = [1000, 1000, 1000, 1000]

const COMMAND_DRAFT_SCHEMA = z.object({
  command: z
    .string()
    .min(1)
    .describe(
      'The shell command or shell snippet to paste into the current terminal tab. Do not include a trailing newline, tab id, or wait mode.'
    )
})

/** Decision tool of the draft (one plain tool call, no tool_choice) and the text it is sent with. */
const COMMAND_DRAFT_TOOL_NAME = 'exec_command'
const COMMAND_DRAFT_TOOL_DESCRIPTION =
  'Return the command draft to paste into the current terminal tab. The schema has only one field: command.'
const COMMAND_DRAFT_TOOL_INSTRUCTION = [
  'You must return the answer by calling tool "exec_command".',
  'Do not return plain text.',
  'Do not include waitMode or terminalId.',
  'Return only one tool call.'
].join('\n')

type CommandDraftModelBinding = {
  /** profile main model; every draft request goes through it */
  gate: ModelCallGate
  profileId: string
  profileName: string
  globalModelId: string
  globalModelName: string
  resolvedModelId: string
  resolvedModelName: string
  source: 'profile_global_model'
}

export interface TerminalCommandDraftRequest {
  terminalId: string
  prompt: string
  profileId: string
}

export interface TerminalCommandDraftResult {
  command: string
}

type DraftMessageBundle = {
  messages: BaseMessage[]
  recentOutputChars: number
  recentOutputLines: number
}

export class TerminalCommandDraftService {
  private readonly helpers = new AgentHelpers()

  constructor(
    private readonly terminalService: TerminalService,
    private readonly settingsService: ISettingsRuntime
  ) {}

  async generateCommandDraft(
    request: TerminalCommandDraftRequest,
    signal?: AbortSignal
  ): Promise<TerminalCommandDraftResult> {
    const startedAt = Date.now()
    const terminalId = request.terminalId
    const prompt = String(request.prompt || '').trim()
    const profileId = String(request.profileId || '').trim()
    if (!isValidTerminalRuntimeId(terminalId)) {
      throw new Error('Missing or invalid terminalId.')
    }
    if (!prompt) {
      throw new Error('Missing prompt.')
    }
    if (!profileId) {
      throw new Error('Missing profileId.')
    }

    const terminal = this.terminalService.getTerminalById(terminalId)
    if (!terminal) {
      throw new Error(`Terminal not found: ${terminalId}`)
    }

    const binding = this.resolveCommandDraftModelBinding(profileId)
    const draftBundle = this.buildDraftMessages(terminal, prompt)
    const messages = draftBundle.messages
    console.log('[TerminalCommandDraftService] Start', {
      terminalId,
      terminalTitle: terminal.title,
      profileId: binding.profileId,
      profileName: binding.profileName,
      globalModelId: binding.globalModelId,
      globalModelName: binding.globalModelName,
      resolvedModelId: binding.resolvedModelId,
      resolvedModelName: binding.resolvedModelName,
      source: binding.source,
      recentOutputLines: draftBundle.recentOutputLines,
      recentOutputChars: draftBundle.recentOutputChars,
      promptChars: prompt.length,
      messageCount: messages.length
    })

    try {
      const result = await this.invokeDecision(
        binding,
        messages,
        COMMAND_DRAFT_SCHEMA,
        signal,
        'terminal_command_draft',
        terminalId
      )
      const command = normalizeDraftCommand(result.command)
      if (!command) {
        throw new Error('Model returned an empty command draft.')
      }

      console.log('[TerminalCommandDraftService] Finished', {
        terminalId,
        resolvedModelName: binding.resolvedModelName,
        source: binding.source,
        elapsedMs: Date.now() - startedAt,
        commandChars: command.length,
        commandPreview: command.slice(0, 160)
      })
      return { command }
    } catch (error) {
      console.error('[TerminalCommandDraftService] Failed', {
        terminalId,
        resolvedModelName: binding.resolvedModelName,
        source: binding.source,
        elapsedMs: Date.now() - startedAt,
        error: error instanceof Error ? error.message : String(error)
      })
      throw error
    }
  }

  private resolveCommandDraftModelBinding(profileId: string): CommandDraftModelBinding {
    const settings = this.settingsService.getSettings()
    // the draft runs on the profile's main model, at the main role's effort
    const resolved = resolveProfileGate(
      settings.models,
      profileId,
      (profile, globalItem) => createSingleModelGate(globalItem, { effort: profile.efforts?.main }).gate
    )
    if (resolved.kind === 'profile_not_found') {
      throw new Error(`Command draft profile not found: ${profileId}`)
    }
    if (resolved.kind === 'global_model_unusable') {
      throw new Error(`Command draft global model is invalid for profile: ${profileId}`)
    }
    if (resolved.kind === 'target_refused') {
      const failure: Error & { cause?: unknown } = new Error(
        `Command draft global model is invalid for profile: ${profileId}`
      )
      failure.cause = resolved.error
      throw failure
    }

    const { profile, globalItem, gate } = resolved
    return {
      gate,
      profileId,
      profileName: String(profile.name || '').trim() || profileId,
      globalModelId: globalItem.id,
      globalModelName: String(globalItem.model || globalItem.name || globalItem.id),
      resolvedModelId: globalItem.id,
      resolvedModelName: String(globalItem.model || globalItem.name || globalItem.id),
      source: 'profile_global_model'
    }
  }

  private buildDraftMessages(terminal: TerminalTab, prompt: string): DraftMessageBundle {
    const recentOutput =
      this.terminalService.getRecentOutput(terminal.id, COMMAND_DRAFT_CONTEXT_LINES) || 'No recent terminal output available.'
    const systemPrompt = [
      'You are GyShell Terminal Command Draft.',
      'Translate the user request into a shell command or shell snippet that will be pasted into the current terminal tab.',
      'You must infer the user intent by combining the user request with the recent terminal content.',
      'The recent terminal content is critical context. Use it to resolve omitted paths, filenames, commands, tools, next-step actions, and workflow state.',
      'If the user request is ambiguous or underspecified, continue the workflow that best matches the recent terminal content.',
      'You must return the answer only through the exec_command schema or tool.',
      'The schema has exactly one field: command.',
      'Do not include terminalId, waitMode, explanations, markdown fences, or a trailing newline.',
      'Do not ignore the recent terminal content when deciding what command to output.',
      'Use only the current terminal tab system info and recent visible output provided in the request.'
    ].join('\n')

    // The internal terminal id stays out of model input: it is a local routing handle the provider does not need.
    const userPrompt = [
      'CURRENT_TERMINAL_TAB:',
      `Title: ${terminal.title}`,
      `Type: ${terminal.type}`,
      `Runtime State: ${terminal.runtimeState || 'unknown'}`,
      `Remote OS: ${terminal.remoteOs || 'unknown'}`,
      `System Info: ${formatSystemInfo(terminal)}`,
      '',
      `RECENT_VISIBLE_OUTPUT_LAST_${COMMAND_DRAFT_CONTEXT_LINES}_LINES:`,
      '<terminal_content>',
      recentOutput,
      '</terminal_content>',
      '',
      'USER_REQUEST:',
      prompt
    ].join('\n')

    return {
      messages: [new SystemMessage(systemPrompt), new HumanMessage(userPrompt)],
      recentOutputChars: recentOutput.length,
      recentOutputLines: recentOutput.split(/\r?\n/).length
    }
  }

  /**
   * One draft decision through the gate: the plain `exec_command` tool call on the profile's main model, each attempt
   * on a freshly sanitized request (invokeDecisionWithRetry). A failure is rethrown as the original provider/transport
   * error.
   */
  private async invokeDecision<T extends z.ZodTypeAny>(
    binding: CommandDraftModelBinding,
    messages: BaseMessage[],
    schema: T,
    signal: AbortSignal | undefined,
    decisionName: string,
    terminalId: string
  ): Promise<z.infer<T>> {
    return await invokeDecisionWithRetry({
      gate: binding.gate,
      role: 'main',
      callSite: 'terminal_command_draft',
      decisionName,
      schema,
      messages,
      run: { sessionId: `command-draft:${terminalId}`, turnId: randomUUID() },
      signal,
      plainTool: {
        name: COMMAND_DRAFT_TOOL_NAME,
        description: COMMAND_DRAFT_TOOL_DESCRIPTION,
        instruction: COMMAND_DRAFT_TOOL_INSTRUCTION
      },
      helpers: this.helpers,
      maxRetries: COMMAND_DRAFT_RETRY_MAX,
      delaysMs: COMMAND_DRAFT_RETRY_DELAYS_MS,
      onRetry: (attempt) => {
        console.warn('[TerminalCommandDraftService] Retrying plain_tool_call decision', {
          decisionName,
          attempt: attempt + 1
        })
      }
    })
  }
}

function formatSystemInfo(terminal: TerminalTab): string {
  const info = terminal.systemInfo
  if (!info) {
    return 'Unavailable'
  }

  return [
    `os=${info.os}`,
    `platform=${info.platform}`,
    `release=${info.release}`,
    `arch=${info.arch}`,
    `hostname=${info.hostname}`,
    `remote=${info.isRemote ? 'yes' : 'no'}`,
    `shell=${info.shell || 'unknown'}`
  ].join(', ')
}

function normalizeDraftCommand(raw: string): string {
  let next = String(raw || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim()
  const fenced = next.match(/^```(?:[a-zA-Z0-9_-]+)?\n([\s\S]*?)\n```$/)
  if (fenced) {
    next = fenced[1].trim()
  }
  return next.replace(/[\n\r]+$/, '')
}
