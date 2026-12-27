import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ChatSessionCatalog } from './agent/sessions/chatSessionCatalog'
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

const streamingRows = (history: UIHistoryService, sessionId: string) =>
  (history.getSession(sessionId)?.messages || []).filter(
    (message) => message.streaming,
  )

runCase('a new run and done tell clients about every row they settle', () => {
  // Rows persisted while a run was writing them (the app then quit or
  // crashed) load still flagged as streaming; the next run ends them.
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
  assertDeepEqual(
    history
      .recordEvent('session-1', {
        type: 'user_input',
        messageId: 'user-2',
        content: 'continue',
      })
      .map((action) =>
        action.type === 'UPDATE_MESSAGE'
          ? `${action.messageId}:${String(action.patch.streaming)}`
          : action.type,
      ),
    ['r1:false', 's1:false', 'ADD_MESSAGE'],
    'what the last run left open ends when the next one starts',
  )
  for (const id of ['cmd-1', 'cmd-2']) {
    history.recordEvent('session-1', {
      type: 'command_started',
      messageId: id,
      commandId: id,
      command: 'make',
    } as any)
  }
  const streamingIds = streamingRows(history, 'session-1').map(({ id }) => id)
  assertEqual(streamingIds.length, 2, 'two commands run side by side')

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

runCase('commands that run side by side each end with their own result', () => {
  const ids = ['cmd-a', 'cmd-b']
  const result = (id: string, exitCode: number) =>
    ({
      type: 'command_finished',
      messageId: id,
      commandId: id,
      command: 'make',
      exitCode,
      outputDelta: id,
      outputMode: 'replace',
    }) as any
  for (const order of [ids, [...ids].reverse()]) {
    const history = createHistory()
    const record = (event: any) => history.recordEvent('chat', event)
    // what an open window has: the rows as the updates leave them
    const shown = new Map<string, any>()
    const apply = (event: any) => {
      for (const action of record(event) as any[]) {
        if (action.type === 'ADD_MESSAGE') {
          shown.set(action.message.id, structuredClone(action.message))
        } else if (action.type === 'UPDATE_MESSAGE') {
          Object.assign(shown.get(action.messageId), structuredClone(action.patch))
        }
      }
    }
    const rowOf = (id: string) =>
      [...shown.values()].find((message) => message.backendMessageId === id)
    const name = `finishing ${order.join(', ')}`

    apply({ type: 'user_input', messageId: 'user-1', content: 'go' })
    apply({ type: 'say', messageId: 'reply-1', content: 'I check both.' })
    for (const id of ids) {
      apply({ type: 'command_started', messageId: id, commandId: id, command: 'make' })
    }
    assertEqual(rowOf('reply-1').streaming, false, `${name}: the text before them is over`)
    assertDeepEqual(ids.map((id) => rowOf(id).streaming), [true, true], `${name}: both run`)
    assertEqual(
      history.validateBranchFromMessage('chat', 'cmd-a').ok,
      false,
      `${name}: no branch through a running command`,
    )
    // rows that other things add meanwhile
    apply({ type: 'command_ask', messageId: 'ask-1', approvalId: 'ask-1', command: 'rm x' })
    apply({ type: 'tool_call', messageId: 'tool-1', toolName: 'lookup', input: '{}', output: 'ok' })
    apply({ type: 'file_read', messageId: 'read-1', filePath: '/a', output: 'text' })
    apply({ type: 'file_edit', messageId: 'edit-1', filePath: '/a', output: 'ok' })
    apply({ type: 'sub_tool_started', messageId: 'sub-1', title: 'Wait' })
    apply({ type: 'alert', messageId: 'alert-1', message: 'Slow network' })
    assertDeepEqual(ids.map((id) => rowOf(id).streaming), [true, true], `${name}: nothing else ends them`)
    assertEqual(rowOf('sub-1').streaming, true, `${name}: nor another tool that goes on`)

    apply(result(order[0], 2))
    assertDeepEqual(
      order.map((id) => [rowOf(id).streaming, rowOf(id).metadata.exitCode]),
      [[false, 2], [true, undefined]],
      `${name}: the first one failed, the other still runs`,
    )
    apply(result(order[1], 0))
    assertDeepEqual(
      order.map((id) => [rowOf(id).streaming, rowOf(id).metadata.exitCode, rowOf(id).metadata.output]),
      [[false, 2, order[0]], [false, 0, order[1]]],
      `${name}: each has its own result`,
    )
    // the tool never sent its end: the model writes on, so it is over
    apply({ type: 'say', messageId: 'reply-2', content: 'Done.' })
    assertEqual(rowOf('sub-1').streaming, false, `${name}: a tool without an end does not run forever`)
  }
})

runCase('a command without a result ends with its run, not with what the model writes', () => {
  for (const end of [{ type: 'done' }, { type: 'user_input', messageId: 'user-2', content: 'stop that' }] as any[]) {
    const history = createHistory()
    history.recordEvent('chat', { type: 'command_started', messageId: 'c', commandId: 'c', command: 'make' } as any)
    history.recordEvent('chat', { type: 'sub_tool_started', messageId: 'r', title: 'Reasoning...' } as any)
    history.recordEvent('chat', { type: 'say', messageId: 'reply', content: 'text' })
    assertDeepEqual(
      streamingRows(history, 'chat').map(({ type }) => type),
      ['command', 'text'],
      'thinking ends with the text after it, the command does not',
    )
    history.recordEvent('chat', end)
    assertEqual(streamingRows(history, 'chat').length, 0, `${end.type} ends both`)
  }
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
  const list = new ChatSessionCatalog({
    chatHistoryService: { getAllSessionSummaries: () => stored },
    uiHistoryService: { getAllSessionSummaries: () => summaries },
  } as any).getAllChatHistory() as Array<{ id: string; updatedAt: number; title: string }>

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
    const sessions = new ChatSessionCatalog({
      uiHistoryService: history,
      chatHistoryService: {
        getSessionSummary: (sessionId: string) =>
          sessionId === 'legacy' ? { id: 'legacy', title: 'Old', updatedAt: 100 } : null,
        renameSession: (sessionId: string) => transcriptRenames.push(sessionId),
      },
    } as any)

    setNow(10_000)
    sessions.renameChatSession('legacy', 'Renamed legacy')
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

    sessions.renameChatSession('brand-new', 'Named first')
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
