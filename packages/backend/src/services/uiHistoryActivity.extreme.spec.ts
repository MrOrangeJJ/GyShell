import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { AgentService_v2 } from './AgentService_v2'
import { HistorySqliteStore } from './history/HistorySqliteStore'
import { buildUiSessionSummary } from './history/uiHistoryHelpers'
import { UIHistoryService } from './UIHistoryService'

const assertEqual = <T>(actual: T, expected: T, message: string): void => {
  if (actual !== expected) {
    throw new Error(
      `${message}. expected=${String(expected)} actual=${String(actual)}`,
    )
  }
}

const assertDeepEqual = (
  actual: unknown,
  expected: unknown,
  message: string,
): void => {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(
      `${message}. expected=${JSON.stringify(expected)} actual=${JSON.stringify(actual)}`,
    )
  }
}

const runCase = (name: string, fn: () => void): void => {
  fn()
  console.log(`PASS ${name}`)
}

const createHistory = (seed: any[] = []) => {
  const sessions = new Map<string, any>(
    seed.map((session) => [session.id, session] as const),
  )
  return new UIHistoryService({
    store: {
      listUiSessionSummaries: () => [],
      listUiSessions: () => [...sessions.values()],
      loadUiSession: (sessionId: string) => sessions.get(sessionId) || null,
      saveUiSessions: (
        entries: Array<{ session: { id: string }; summary: unknown }>,
      ) => {
        entries.forEach((entry) =>
          sessions.set(entry.session.id, JSON.parse(JSON.stringify(entry.session))),
        )
      },
      deleteUiSessions: () => {},
    } as any,
  })
}

/** Date.now() under the test's control, so recency changes are exact. */
const withClock = (fn: (setNow: (value: number) => void) => void): void => {
  const realNow = Date.now
  let now = 1_000
  Date.now = () => now
  try {
    fn((value) => {
      now = value
    })
  } finally {
    Date.now = realNow
  }
}

/** The activity time chat lists sort by (the session summaries). */
const updatedAtOf = (history: UIHistoryService, sessionId: string): number =>
  history
    .getAllSessionSummaries()
    .find((summary) => summary.id === sessionId)?.updatedAt ?? -1

runCase('done tells clients about every row it settles', () => {
  // Rows persisted while a run was writing them (the app then quit or
  // crashed) load still flagged as streaming; a later run streams its own row.
  const history = createHistory([
    {
      id: 'session-1',
      title: 'Recovered',
      updatedAt: 1,
      messages: [
        { id: 'u1', role: 'user', type: 'text', content: 'first', timestamp: 1, backendMessageId: 'user-1' },
        { id: 'r1', role: 'assistant', type: 'text', content: 'partial', timestamp: 1, streaming: true, backendMessageId: 'reply-1' },
        { id: 's1', role: 'assistant', type: 'sub_tool', content: '', timestamp: 1, streaming: true, backendMessageId: 'tool-1', metadata: { subToolTitle: 'Read', output: '' } },
      ],
    },
  ])
  history.recordEvent('session-1', {
    type: 'user_input',
    messageId: 'user-2',
    content: 'continue',
  })
  history.recordEvent('session-1', {
    type: 'say',
    messageId: 'reply-2',
    content: 'new reply',
  })
  const streamingIds = (history.getSession('session-1')?.messages || [])
    .filter((message) => message.streaming)
    .map((message) => message.id)
  assertEqual(streamingIds.length, 2, 'an older row is left streaming next to the live one')

  const actions = history.recordEvent('session-1', { type: 'done' })
  assertDeepEqual(
    actions.map((action) =>
      action.type === 'UPDATE_MESSAGE'
        ? `${action.type}:${action.messageId}:${String(action.patch.streaming)}`
        : action.type,
    ),
    [
      ...streamingIds.map((id) => `UPDATE_MESSAGE:${id}:false`),
      'DONE',
    ],
    'each settled row gets an update before DONE',
  )
  assertEqual(
    (history.getSession('session-1')?.messages || []).some(
      (message) => message.streaming,
    ),
    false,
    'no row stays streaming after done',
  )
})

runCase('chat recency moves only with user messages and rollbacks', () => {
  withClock((setNow) => {
    const history = createHistory()
    history.recordEvent('session-1', {
      type: 'user_input',
      messageId: 'user-1',
      content: 'hello',
    })
    assertEqual(updatedAtOf(history, 'session-1'), 1_000, 'a user message is activity')

    setNow(2_000)
    history.recordEvent('session-1', {
      type: 'say',
      messageId: 'reply-1',
      content: 'streamed text',
    })
    history.recordEvent('session-1', {
      type: 'command_started',
      messageId: 'cmd-1',
      commandId: 'cmd-1',
      command: 'ls',
    } as any)
    history.recordEvent('session-1', {
      type: 'command_finished',
      messageId: 'cmd-1',
      commandId: 'cmd-1',
      exitCode: 0,
      outputDelta: 'a\nb',
    } as any)
    history.recordEvent('session-1', {
      type: 'command_ask',
      messageId: 'ask-1',
      approvalId: 'ask-1',
      command: 'rm -rf build',
    } as any)
    history.recordFeedbackDecision('ask-1', 'allow')
    history.recordEvent('session-1', {
      type: 'tokens_count',
      modelName: 'model',
      totalTokens: 10,
      maxTokens: 100,
    } as any)
    history.recordEvent('session-1', { type: 'done' })
    history.renameSession('session-1', 'Renamed chat')
    assertEqual(
      updatedAtOf(history, 'session-1'),
      1_000,
      'output, tools, approvals, renames and run ends keep the chat in place',
    )
    history.flush('session-1')
    assertEqual(
      history.getSession('session-1')?.updatedAt,
      1_000,
      'the stored session keeps the same activity time',
    )

    setNow(3_000)
    history.recordEvent('session-1', {
      type: 'user_input',
      messageId: 'user-2',
      content: 'follow-up',
    })
    assertEqual(updatedAtOf(history, 'session-1'), 3_000, 'a new user message moves the chat')

    setNow(4_000)
    const rollbackActions = history.recordEvent('session-1', {
      type: 'rollback',
      messageId: 'user-2',
    } as any) as any[]
    assertEqual(updatedAtOf(history, 'session-1'), 4_000, 'a rollback moves the chat')
    assertEqual(
      rollbackActions.find((action) => action.type === 'ROLLBACK')?.timestamp,
      4_000,
      'clients receive the backend time of the rollback to date it alike',
    )

    setNow(5_000)
    history.recordEvent('session-1', {
      type: 'rollback',
      messageId: 'unknown-message',
    } as any)
    assertEqual(
      updatedAtOf(history, 'session-1'),
      4_000,
      'a rollback that cut nothing is not activity',
    )
  })
})

runCase('the stored chat list orders chats by their activity', () => {
  // Transcript times move with every agent save; the UI summary carries the
  // chat's activity time (user messages, rollbacks).
  const stored = [
    { id: 'busy-agent', title: 'Busy', updatedAt: 900, createdAt: 1 },
    { id: 'recent-user', title: 'Recent', updatedAt: 500, createdAt: 2 },
    { id: 'transcript-only', title: 'Legacy', updatedAt: 300, createdAt: 3 },
  ]
  const summaries = [
    { id: 'busy-agent', title: 'Busy chat', updatedAt: 100, messagesCount: 9, lastMessagePreview: 'tool output', uiRevision: 1 },
    { id: 'recent-user', title: 'Recent chat', updatedAt: 700, messagesCount: 2, lastMessagePreview: 'question', uiRevision: 1 },
  ]
  const list = AgentService_v2.prototype.getAllChatHistory.call({
    listStoredChatSessionSummaries: () => stored,
    uiHistoryService: { getAllSessionSummaries: () => summaries },
  } as any) as Array<{ id: string; updatedAt: number; title: string }>

  assertDeepEqual(
    list.map((entry) => [entry.id, entry.updatedAt]),
    [
      ['recent-user', 700],
      ['transcript-only', 300],
      ['busy-agent', 100],
    ],
    'agent saves must not move a chat ahead of more recent user activity'
  )
  assertEqual(list[0]?.title, 'Recent chat', 'UI titles still win')
})

runCase('renaming a transcript-only chat keeps its place in recency order', () => {
  withClock((setNow) => {
    const history = createHistory()
    const transcriptRenames: string[] = []
    const agent = {
      deletedSessionIds: new Set<string>(),
      uiHistoryService: history,
      chatHistoryService: {
        getSessionSummary: (sessionId: string) =>
          sessionId === 'legacy' ? { id: 'legacy', title: 'Old', updatedAt: 100 } : null,
        renameSession: (sessionId: string) => transcriptRenames.push(sessionId),
      },
    }

    setNow(10_000)
    AgentService_v2.prototype.renameChatSession.call(agent as any, 'legacy', 'Renamed legacy')
    assertDeepEqual(transcriptRenames, ['legacy'], 'the transcript is renamed too')
    assertEqual(
      updatedAtOf(history, 'legacy'),
      100,
      'the UI history a rename creates starts at the transcript time, not now'
    )
    assertEqual(
      history.getAllSessionSummaries().find((summary) => summary.id === 'legacy')?.title,
      'Renamed legacy',
      'the rename is stored'
    )

    AgentService_v2.prototype.renameChatSession.call(agent as any, 'brand-new', 'Named first')
    assertEqual(
      updatedAtOf(history, 'brand-new'),
      10_000,
      'a chat without any history starts when it is first named'
    )
  })
})

runCase('the history store keeps a chat\'s activity time across renames and message edits', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gyshell-ui-activity-'))
  const store = new HistorySqliteStore({ filePath: path.join(dir, 'history.sqlite') })
  try {
    const session = {
      id: 'stored-chat',
      title: 'Stored',
      updatedAt: 500,
      messages: [
        { id: 'u1', role: 'user', type: 'text', content: 'question', timestamp: 500, backendMessageId: 'user-1' },
        { id: 'a1', role: 'assistant', type: 'text', content: 'answer', timestamp: 510, backendMessageId: 'reply-1' },
      ],
    } as any
    store.saveUiSessions([{ session, summary: buildUiSessionSummary(session) }])
    assertEqual(store.getUiSessionSummary('stored-chat')?.updatedAt, 500, 'the stored activity time')

    store.renameUiSession('stored-chat', 'Renamed')
    assertEqual(store.getUiSessionSummary('stored-chat')?.title, 'Renamed', 'the rename is stored')
    assertEqual(store.getUiSessionSummary('stored-chat')?.updatedAt, 500, 'a rename keeps the activity time')

    assertEqual(
      store.updateUiMessage('stored-chat', { ...session.messages[1], content: 'edited answer' }),
      true,
      'the message is updated',
    )
    assertEqual(store.getUiSessionSummary('stored-chat')?.updatedAt, 500, 'a message edit keeps the activity time')

    // A service that has the summary but not the session cached renames through the store.
    withClock((setNow) => {
      setNow(9_000)
      const history = new UIHistoryService({ store })
      history.renameSession('stored-chat', 'Renamed again')
      assertEqual(updatedAtOf(history, 'stored-chat'), 500, 'an uncached rename keeps the activity time')
      assertEqual(store.getUiSessionSummary('stored-chat')?.updatedAt, 500, 'and stores none')
    })
  } finally {
    store.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

console.log('All UI history activity extreme tests passed.')
