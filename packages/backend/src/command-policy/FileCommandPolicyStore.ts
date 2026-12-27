import fs from 'node:fs/promises'
import path from 'node:path'

export type CommandPolicyMode = 'safe' | 'standard' | 'smart'

export type CommandPolicyDecision = 'allow' | 'ask' | 'deny'

const DECISION_WITHOUT_RULE: Record<CommandPolicyMode, CommandPolicyDecision> = {
  smart: 'allow',
  standard: 'ask',
  safe: 'deny',
}

const STRICTNESS: Record<CommandPolicyDecision, number> = { allow: 0, ask: 1, deny: 2 }

export const stricterDecision = (
  left: CommandPolicyDecision,
  right: CommandPolicyDecision,
): CommandPolicyDecision => (STRICTNESS[left] >= STRICTNESS[right] ? left : right)

export interface CommandRuleMatch {
  /** The strictest answer of the rules that match a part of the command. */
  strictest: CommandPolicyDecision
  /** Every part of the command is matched by a rule. */
  covered: boolean
}

export interface CommandPolicyLists {
  allowlist: string[]
  denylist: string[]
  asklist: string[]
}

export type CommandPolicyListName = keyof CommandPolicyLists

export interface CommandPatternEntry {
  patterns: string[]
}

export type CommandPatternResolver = (
  command: string,
) => Promise<CommandPatternEntry[]>

/** `expired`: nobody answered in time. */
export type CommandApprovalOutcome = 'allow' | 'deny' | 'expired'

/** Resolves to the answer, or to null when none came in time or `signal` ended the wait. */
export type FeedbackWaiter = (
  messageId: string,
  timeoutMs?: number,
  signal?: AbortSignal,
) => Promise<any | null>

/** A command waiting for the user's decision, with where it would run and what the model says it is for. */
export interface CommandApprovalRequest {
  sessionId: string
  messageId: string
  command: string
  toolName: string
  target: CommandApprovalTarget
  sendEvent: (sessionId: string, event: any) => void
  signal?: AbortSignal
}

export interface CommandApprovalTarget {
  terminalId?: string
  tabName?: string
  intent?: string
}

export interface FileCommandPolicyStoreOptions {
  filePath: string
  defaultFileContent?: Record<string, unknown>
  resolveEntries?: CommandPatternResolver
}

const DEFAULT_LISTS: CommandPolicyLists = {
  allowlist: [],
  denylist: [],
  asklist: [],
}

function normalizeLists(raw: unknown): CommandPolicyLists {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_LISTS }
  const value = raw as Record<string, unknown>
  return {
    allowlist: Array.isArray(value.allowlist)
      ? value.allowlist.map(String)
      : [],
    denylist: Array.isArray(value.denylist) ? value.denylist.map(String) : [],
    asklist: Array.isArray(value.asklist) ? value.asklist.map(String) : [],
  }
}

export class FileCommandPolicyStore {
  private feedbackWaiter: FeedbackWaiter | null = null

  constructor(private readonly options: FileCommandPolicyStoreOptions) {}

  setFeedbackWaiter(waiter: FeedbackWaiter): void {
    this.feedbackWaiter = waiter
  }

  getPolicyFilePath(): string {
    return this.options.filePath
  }

  async ensurePolicyFile(): Promise<void> {
    await fs.mkdir(path.dirname(this.options.filePath), { recursive: true })
    const exists = await fs
      .access(this.options.filePath)
      .then(() => true)
      .catch(() => false)
    if (exists) return

    const defaultFile = {
      ...this.options.defaultFileContent,
      ...DEFAULT_LISTS,
    }
    await fs.writeFile(
      this.options.filePath,
      JSON.stringify(defaultFile, null, 2),
      'utf8',
    )
  }

  async getLists(): Promise<CommandPolicyLists> {
    return this.loadLists()
  }

  async addRule(
    listName: CommandPolicyListName,
    rule: string,
  ): Promise<CommandPolicyLists> {
    const trimmed = String(rule || '').trim()
    if (!trimmed) return this.loadLists()

    await this.ensurePolicyFile()
    const existingRaw = await this.readRawObject()
    const lists = normalizeLists(existingRaw)
    const target = new Set(lists[listName])
    target.add(trimmed)
    lists[listName] = Array.from(target).sort((a, b) => a.localeCompare(b))

    await this.writeRawObject({
      ...this.options.defaultFileContent,
      ...existingRaw,
      ...lists,
    })

    return lists
  }

  async deleteRule(
    listName: CommandPolicyListName,
    rule: string,
  ): Promise<CommandPolicyLists> {
    const trimmed = String(rule || '').trim()
    if (!trimmed) return this.loadLists()

    await this.ensurePolicyFile()
    const existingRaw = await this.readRawObject()
    const lists = normalizeLists(existingRaw)
    lists[listName] = lists[listName].filter((item) => item !== trimmed)

    await this.writeRawObject({
      ...this.options.defaultFileContent,
      ...existingRaw,
      ...lists,
    })

    return lists
  }

  async setLists(nextLists: CommandPolicyLists): Promise<CommandPolicyLists> {
    await this.ensurePolicyFile()
    const existingRaw = await this.readRawObject()
    const normalizedLists = normalizeLists(nextLists)

    await this.writeRawObject({
      ...this.options.defaultFileContent,
      ...existingRaw,
      ...normalizedLists,
    })

    return normalizedLists
  }

  /** What the stored rules alone say about a command; `evaluate` adds what the mode does without a rule. */
  async matchRules(command: string): Promise<CommandRuleMatch> {
    const lists = await this.loadLists()
    const entries = await this.resolveEntries(command)
    let strictest: CommandPolicyDecision = 'allow'
    let covered = entries.length > 0
    for (const { patterns } of entries) {
      if (this.matchesList(patterns, lists.denylist)) {
        strictest = 'deny'
      } else if (this.matchesList(patterns, lists.asklist)) {
        strictest = stricterDecision(strictest, 'ask')
      } else if (!this.matchesList(patterns, lists.allowlist)) {
        covered = false
      }
    }
    return { strictest, covered }
  }

  async evaluate(
    command: string,
    mode: CommandPolicyMode,
  ): Promise<CommandPolicyDecision> {
    const { strictest, covered } = await this.matchRules(command)
    return covered
      ? strictest
      : stricterDecision(strictest, DECISION_WITHOUT_RULE[mode])
  }

  async requestApproval(
    params: CommandApprovalRequest,
  ): Promise<CommandApprovalOutcome> {
    if (!this.feedbackWaiter) {
      throw new Error('Feedback waiter is not initialized')
    }
    const feedbackWaiter = this.feedbackWaiter

    return new Promise<CommandApprovalOutcome>((resolve, reject) => {
      const onAbort = () => reject(new Error('AbortError'))

      if (params.signal) {
        if (params.signal.aborted) {
          onAbort()
          return
        }
        params.signal.addEventListener('abort', onAbort, { once: true })
      }

      // waited for before it is asked: an answer nobody waits for is refused
      const answer = feedbackWaiter(params.messageId, undefined, params.signal)

      params.sendEvent(params.sessionId, {
        type: 'command_ask',
        approvalId: params.messageId,
        command: params.command,
        toolName: params.toolName,
        terminalId: params.target.terminalId,
        tabName: params.target.tabName,
        intent: params.target.intent,
        messageId: params.messageId,
        decision: undefined,
      })

      answer
        .then((feedback) => {
          if (params.signal) {
            params.signal.removeEventListener('abort', onAbort)
          }
          if (!feedback) resolve('expired')
          else resolve(feedback.decision === 'allow' ? 'allow' : 'deny')
        })
        .catch(reject)
    })
  }

  private async resolveEntries(
    command: string,
  ): Promise<CommandPatternEntry[]> {
    const resolver = this.options.resolveEntries
    if (resolver) {
      try {
        const entries = await resolver(command)
        return Array.isArray(entries)
          ? entries.filter((entry) => entry.patterns.length > 0)
          : []
      } catch {
        return this.defaultResolveEntries(command)
      }
    }
    return this.defaultResolveEntries(command)
  }

  private defaultResolveEntries(command: string): CommandPatternEntry[] {
    const chunks = String(command || '')
      .split(/&&|\|\||;|\n/g)
      .map((entry) => entry.trim())
      .filter(Boolean)

    return chunks.map((entry) => {
      const first = entry.split(/\s+/)[0] || ''
      const patterns = new Set<string>()
      patterns.add(entry)
      if (first) {
        patterns.add(first)
      }
      return { patterns: Array.from(patterns) }
    })
  }

  private async loadLists(): Promise<CommandPolicyLists> {
    await this.ensurePolicyFile()
    return normalizeLists(await this.readRawObject())
  }

  private async readRawObject(): Promise<Record<string, unknown>> {
    await this.ensurePolicyFile()
    try {
      const raw = await fs.readFile(this.options.filePath, 'utf8')
      const parsed = JSON.parse(raw)
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {}
    } catch {
      return {}
    }
  }

  private async writeRawObject(value: Record<string, unknown>): Promise<void> {
    await this.ensurePolicyFile()
    await fs.writeFile(
      this.options.filePath,
      JSON.stringify(value, null, 2),
      'utf8',
    )
  }

  private matchesList(patterns: string[], rules: string[]): boolean {
    if (!patterns.length || !rules.length) return false
    for (const pattern of patterns) {
      for (const rule of rules) {
        if (this.matchWildcard(pattern, rule)) return true
      }
    }
    return false
  }

  private matchWildcard(text: string, pattern: string): boolean {
    let escaped = String(pattern || '')
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*/g, '.*')
      .replace(/\?/g, '.')

    // Keep compatibility with old "cmd *" semantics: match both "cmd" and "cmd ..."
    if (escaped.endsWith(' .*')) {
      escaped = escaped.slice(0, -3) + '( .*)?'
    }

    return new RegExp(`^${escaped}$`, 's').test(text)
  }
}

export { DEFAULT_LISTS }
