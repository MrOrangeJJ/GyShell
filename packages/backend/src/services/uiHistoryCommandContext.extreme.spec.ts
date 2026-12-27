import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { AgentEvent } from '../types'
import { HistorySqliteStore } from './history/HistorySqliteStore'
import { UIHistoryService } from './UIHistoryService'

/**
 * What a command is for, the terminal it ran in and how long it took reach every form a chat row is read in: live
 * updates, pages after a restart, the geometry of rows not loaded yet, and exports.
 */

const contract = (executionState: 'running' | 'finished') => ({
  contractVersion: 1,
  terminalId: 'terminal-1',
  historyCommandMatchId: 'activity-1',
  executionState,
  exitCode: executionState === 'finished' ? 0 : null,
  capture: {
    state: executionState === 'finished' ? 'complete' : 'in_progress',
    observedUtf8Bytes: 2,
    retainedUtf8Bytes: 2,
    availableLineCount: 1,
    revision: 1,
    terminalControlsObserved: false,
  },
  presentation: { state: 'full', returnedUtf8Bytes: 2, hasMoreCapturedOutput: false },
})

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'gyshell-command-context-'))
try {
  const filePath = path.join(directory, 'history.sqlite')
  const store = new HistorySqliteStore({ filePath })
  const history = new UIHistoryService({ store })
  const record = (event: Record<string, unknown>) =>
    history.recordEvent('chat', event as unknown as AgentEvent)
  const described = {
    command: 'make all',
    commandId: 'call-1',
    intent: 'Build it',
    terminalId: 'terminal-1',
    tabName: 'Build host',
  }

  record({ type: 'user_input', messageId: 'user-1', content: 'go' })
  const asked = record({ type: 'command_ask', messageId: 'call-1', approvalId: 'ask-1', toolName: 'run_command', ...described })
  const question = asked.find((action) => action.type === 'ADD_MESSAGE') as any
  assert.equal(question.message.content, 'make all', 'the user is asked about the command, not its intent')
  assert.equal(question.message.metadata.intent, 'Build it')
  assert.equal(question.message.metadata.tabName, 'Build host')

  record({ type: 'command_started', messageId: 'call-1', ...described })
  const row = () =>
    history.getMessages('chat').find((message) => message.type === 'command')!
  assert.equal(row().metadata?.intent, 'Build it', 'while it runs')
  assert.equal(row().metadata?.terminalId, 'terminal-1')
  record({ type: 'command_finished', messageId: 'call-1', isNowait: true, exitCode: -3, commandOutput: contract('running'), ...described })
  assert.equal(row().metadata?.durationMs, undefined, 'a command that goes on has no duration yet')
  record({ type: 'command_finished', messageId: 'call-1', exitCode: 0, outputDelta: 'ok', commandOutput: contract('finished'), durationMs: 5_000, ...described })
  assert.equal(row().metadata?.durationMs, 5_000)
  record({ type: 'done' })

  const exported = history.toReadableMarkdown(history.getMessages('chat'), 'Chat')
  assert.match(exported, /Intent: Build it/)
  assert.match(exported, /make all/)
  history.flush('chat')

  const reopened = new HistorySqliteStore({ filePath })
  const page = reopened.loadUiMessagePage('chat', { limit: 50 } as any) as any
  const stored = (page.entries ?? page.messages)
    .map((entry: any) => entry.message ?? entry)
    .find((message: any) => message.type === 'command')
  const geometry = reopened
    .loadUiMessageGeometryIndex('chat')
    ?.entries.find((entry) => entry.type === 'command')
  for (const [where, metadata] of [
    ['a stored page', stored?.metadata],
    ['the geometry of a row', geometry?.metadata],
  ] as const) {
    assert.equal(metadata?.intent, 'Build it', `${where} has the intent`)
    assert.equal(metadata?.terminalId, 'terminal-1', `${where} has the terminal`)
    assert.equal(metadata?.durationMs, 5_000, `${where} has the duration`)
  }
} finally {
  fs.rmSync(directory, { recursive: true, force: true })
}
console.log('PASS command context: live, stored, geometry and export')
