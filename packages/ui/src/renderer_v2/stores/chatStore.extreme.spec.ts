import { encodeChatCiteMentionToken } from '@gyshell/shared'
import { ChatStore, type ChatMessage } from './ChatStore'

const assertEqual = <T>(actual: T, expected: T, message: string): void => {
  if (actual !== expected) {
    throw new Error(
      `${message}. expected=${String(expected)} actual=${String(actual)}`,
    )
  }
}

const assertCondition = (condition: unknown, message: string): void => {
  if (!condition) {
    throw new Error(message)
  }
}

const runCase = (name: string, fn: () => void): void => {
  fn()
  console.log(`PASS ${name}`)
}

const createAssistantMessage = (
  id: string,
  overrides?: Partial<ChatMessage>,
): ChatMessage => ({
  id,
  role: 'assistant',
  type: 'text',
  content: '',
  timestamp: 1,
  streaming: true,
  ...overrides,
})

const getActiveSessionOrThrow = (store: ChatStore) => {
  const session = store.activeSession
  assertCondition(session, 'expected an active session to exist')
  return session!
}

runCase('a pruned user message keeps a readable placeholder around its cites', () => {
  const store = new ChatStore()
  const token = encodeChatCiteMentionToken({
    source: 'activity',
    text: Array.from({ length: 30 }, () => 'npm ERR! code ELIFECYCLE').join('\n'),
  })
  assertCondition(!!token && token.length > 600, 'the cite token outgrows the preview limit')
  const user: ChatMessage = {
    id: 'cited-user',
    role: 'user',
    type: 'text',
    content: `Why does ${token} keep failing?`,
    timestamp: 1,
  }
  const placeholder = (store as any).createGeometryPlaceholder(user) as ChatMessage
  assertEqual(placeholder.content, 'Why does “…” keep failing?', 'the cut cite reads as an elision')
  assertCondition(placeholder.deferredPayload?.fields.includes('content'), 'the full content stays deferred')
  const assistant = (store as any).createGeometryPlaceholder({ ...user, id: 'a', role: 'assistant' }) as ChatMessage
  assertCondition(assistant.content.includes('MENTION_CITE'), 'other roles keep the plain head and tail')
})

runCase('a window knows by itself what became of a question it answered', () => {
  const open = () => {
    const store = new ChatStore()
    const { id } = getActiveSessionOrThrow(store)
    const add = (message: Partial<ChatMessage>) =>
      store.handleUiUpdate({
        type: 'ADD_MESSAGE',
        sessionId: id,
        message: createAssistantMessage(message.id!, message),
      } as any)
    add({ id: 'q', type: 'ask', role: 'system', backendMessageId: 'call-1', streaming: false })
    const rows = () =>
      [...getActiveSessionOrThrow(store).messagesById.values()].map(
        ({ type, metadata }) => `${type}:${metadata?.decision ?? '-'}`,
      ).join()
    return { store, id, add, rows }
  }
  const answered = open()
  answered.store.settleQuestion('q', answered.id, 'allow')
  assertEqual(answered.rows(), 'ask:allow', 'the answer is shown without word from the backend')
  answered.store.settleQuestion('q', answered.id, 'unanswered')
  assertEqual(answered.rows(), 'ask:allow', 'and stands')
  answered.add({ id: 'c', type: 'command', backendMessageId: 'call-1' })
  assertEqual(answered.rows(), 'command:-', 'the row of the command takes its place')

  const started = open()
  started.add({ id: 'other', type: 'command', backendMessageId: 'call-2' })
  assertEqual(started.rows(), 'ask:-,command:-', "another command's row leaves the question alone")
  // a question that came back beside the row of its command
  const session = getActiveSessionOrThrow(started.store)
  session.messagesById.set('c', createAssistantMessage('c', { type: 'command', backendMessageId: 'call-1' }))
  session.messageIds.push('c')
  started.store.settleQuestion('q', started.id, 'unanswered')
  assertEqual(started.rows(), 'command:-,command:-', 'never says of a started command that it did not run')
})

runCase('SESSION_RENAMED updates only an already-open session', () => {
  const store = new ChatStore()
  const session = getActiveSessionOrThrow(store)
  const sessionCount = store.sessions.length

  store.handleUiUpdate({
    type: 'SESSION_RENAMED',
    sessionId: session.id,
    title: 'Renamed Chat',
  })
  store.handleUiUpdate({
    type: 'SESSION_RENAMED',
    sessionId: 'closed-session',
    title: 'Must Stay Closed',
  })
  store.addMessage(
    {
      role: 'user',
      type: 'text',
      content: 'optimistic first prompt',
    },
    session.id,
  )

  assertEqual(
    session.title,
    'Renamed Chat',
    'optimistic first messages must preserve a manually renamed title',
  )
  assertEqual(
    store.sessions.length,
    sessionCount,
    'rename broadcasts must not materialize a closed session',
  )

  const broadcastStore = new ChatStore()
  const broadcastSession = getActiveSessionOrThrow(broadcastStore)
  broadcastStore.handleUiUpdate({
    type: 'SESSION_RENAMED',
    sessionId: broadcastSession.id,
    title: 'Broadcast Rename',
  })
  broadcastStore.handleUiUpdate({
    type: 'ADD_MESSAGE',
    sessionId: broadcastSession.id,
    message: {
      id: 'first-user-message',
      role: 'user',
      type: 'text',
      content: 'backend first prompt',
      timestamp: 1,
    },
  })
  assertEqual(
    broadcastSession.title,
    'Broadcast Rename',
    'backend first-message updates must preserve a manually renamed title',
  )
})

runCase('stale UI updates cannot change chat-directory recency', () => {
  const store = new ChatStore()
  const session = getActiveSessionOrThrow(store)
  session.updatedAt = 100
  session.uiRevision = 5

  store.handleUiUpdate({
    type: 'SESSION_RENAMED',
    sessionId: session.id,
    title: 'Stale title',
    uiRevision: 4,
  })

  assertEqual(
    session.title,
    'New Chat',
    'a stale update must not change session metadata',
  )
  assertEqual(
    session.updatedAt,
    100,
    'a stale update must not change chat-directory ordering',
  )
})

runCase('chat-directory recency follows only user messages and rollbacks', () => {
  const store = new ChatStore()
  const session = getActiveSessionOrThrow(store)
  session.updatedAt = 100

  const assistantUpdates = [
    {
      type: 'ADD_MESSAGE',
      message: createAssistantMessage('assistant-1', {
        content: 'a',
        timestamp: 5_000,
      }),
    },
    { type: 'APPEND_CONTENT', messageId: 'assistant-1', content: 'bc' },
    {
      type: 'UPDATE_MESSAGE',
      messageId: 'assistant-1',
      patch: { streaming: false },
    },
    {
      type: 'INSERT_MESSAGE',
      message: {
        id: 'boundary-1',
        role: 'system',
        type: 'compaction_boundary',
        content: '',
        timestamp: 6_000,
      },
      anchorMessageId: 'assistant-1',
      placement: 'after',
    },
    { type: 'REMOVE_MESSAGE', messageId: 'boundary-1' },
    { type: 'SESSION_RENAMED', title: 'Renamed' },
    { type: 'DONE' },
    { type: 'SESSION_READY' },
  ]
  for (const update of assistantUpdates) {
    store.handleUiUpdate({ ...update, sessionId: session.id })
  }
  assertEqual(
    session.updatedAt,
    100,
    'assistant output, renames and run lifecycle updates must not reorder chats',
  )

  store.handleUiUpdate({
    type: 'ADD_MESSAGE',
    sessionId: session.id,
    message: {
      id: 'user-1',
      role: 'user',
      type: 'text',
      content: 'next question',
      timestamp: 7_000,
      backendMessageId: 'backend-user-1',
    },
  })
  assertEqual(session.updatedAt, 7_000, 'a user message is chat activity')

  // The backend sends ROLLBACK only once it cut the conversation.
  const beforeRollback = Date.now()
  store.handleUiUpdate({
    type: 'ROLLBACK',
    sessionId: session.id,
    messageId: 'backend-user-1',
  })
  assertEqual(
    session.messageIds.includes('user-1'),
    false,
    'the rollback cut the user message',
  )
  assertCondition(
    (session.updatedAt || 0) >= beforeRollback,
    'a rollback is chat activity',
  )
})

runCase('ADD_MESSAGE increments renderListVersion for the active session', () => {
  const store = new ChatStore()
  const session = getActiveSessionOrThrow(store)
  const previousVersion = session.renderListVersion

  store.handleUiUpdate({
    type: 'ADD_MESSAGE',
    sessionId: session.id,
    message: createAssistantMessage('assistant-1', { content: 'hello' }),
  })

  assertEqual(
    session.renderListVersion,
    previousVersion + 1,
    'adding a visible row should invalidate the render list memo',
  )
})

runCase('APPEND_CONTENT keeps renderListVersion stable during streaming', () => {
  const store = new ChatStore()
  const session = getActiveSessionOrThrow(store)

  store.handleUiUpdate({
    type: 'ADD_MESSAGE',
    sessionId: session.id,
    message: createAssistantMessage('assistant-1', { content: 'a' }),
  })
  const versionAfterAdd = session.renderListVersion
  const updatedAtAfterAdd = session.updatedAt

  for (let index = 0; index < 32; index += 1) {
    store.handleUiUpdate({
      type: 'APPEND_CONTENT',
      sessionId: session.id,
      messageId: 'assistant-1',
      content: String(index),
    })
  }

  assertEqual(
    session.renderListVersion,
    versionAfterAdd,
    'stream deltas should not invalidate the structural render model',
  )
  assertEqual(
    session.updatedAt,
    updatedAtAfterAdd,
    'stream deltas should not churn chat-directory recency on every token',
  )
})

runCase('UPDATE_MESSAGE invalidates renderListVersion when streaming status changes', () => {
  const store = new ChatStore()
  const session = getActiveSessionOrThrow(store)

  store.handleUiUpdate({
    type: 'ADD_MESSAGE',
    sessionId: session.id,
    message: createAssistantMessage('assistant-1', { content: 'hello' }),
  })
  const versionAfterAdd = session.renderListVersion

  store.handleUiUpdate({
    type: 'UPDATE_MESSAGE',
    sessionId: session.id,
    messageId: 'assistant-1',
    patch: { streaming: false },
  })

  assertEqual(
    session.renderListVersion,
    versionAfterAdd + 1,
    'message update patches should invalidate the render model when row state changes',
  )
})

runCase('REMOVE_MESSAGE invalidates renderListVersion after deleting a visible row', () => {
  const store = new ChatStore()
  const session = getActiveSessionOrThrow(store)

  store.handleUiUpdate({
    type: 'ADD_MESSAGE',
    sessionId: session.id,
    message: createAssistantMessage('assistant-1', { content: 'hello' }),
  })
  const versionAfterAdd = session.renderListVersion

  store.handleUiUpdate({
    type: 'REMOVE_MESSAGE',
    sessionId: session.id,
    messageId: 'assistant-1',
  })

  assertEqual(
    session.renderListVersion,
    versionAfterAdd + 1,
    'removing a row should invalidate render-driven memoized state',
  )
  assertEqual(
    session.messageIds.length,
    0,
    'removing a row should drop it from the visible message id list',
  )
})

runCase('ROLLBACK invalidates renderListVersion after pruning trailing messages', () => {
  const store = new ChatStore()
  const session = getActiveSessionOrThrow(store)

  store.handleUiUpdate({
    type: 'ADD_MESSAGE',
    sessionId: session.id,
    message: createAssistantMessage('assistant-1', {
      content: 'first',
      backendMessageId: 'backend-1',
      streaming: false,
    }),
  })
  store.handleUiUpdate({
    type: 'ADD_MESSAGE',
    sessionId: session.id,
    message: createAssistantMessage('assistant-2', {
      content: 'second',
      backendMessageId: 'backend-2',
      streaming: false,
    }),
  })
  const versionBeforeRollback = session.renderListVersion

  store.handleUiUpdate({
    type: 'ROLLBACK',
    sessionId: session.id,
    messageId: 'backend-2',
  })

  assertEqual(
    session.renderListVersion,
    versionBeforeRollback + 1,
    'rollback should invalidate the render model after dropping rows',
  )
  assertEqual(
    session.messageIds.length,
    1,
    'rollback should prune messages from the rollback target onward',
  )
})

runCase(
  'INSERT_MESSAGE places a compaction boundary before its backend anchor',
  () => {
    const store = new ChatStore()
    const session = getActiveSessionOrThrow(store)

    store.handleUiUpdate({
      type: 'ADD_MESSAGE',
      sessionId: session.id,
      message: createAssistantMessage('assistant-1', {
        content: 'first',
        backendMessageId: 'backend-assistant-1',
        streaming: false,
      }),
    })
    store.handleUiUpdate({
      type: 'ADD_MESSAGE',
      sessionId: session.id,
      message: createAssistantMessage('user-2', {
        role: 'user',
        type: 'text',
        content: 'second user',
        backendMessageId: 'backend-user-2',
        streaming: false,
      }),
    })

    store.handleUiUpdate({
      type: 'INSERT_MESSAGE',
      sessionId: session.id,
      message: createAssistantMessage('boundary-1', {
        role: 'system',
        type: 'compaction_boundary',
        content: '',
        backendMessageId: 'ui-boundary-1',
        streaming: false,
        metadata: {
          compactionBoundaryTargetBackendMessageId: 'backend-user-2',
          compactionBoundarySummaryBackendMessageId: 'backend-summary-1',
        },
      }),
      anchorBackendMessageId: 'backend-user-2',
      placement: 'before',
    })

    assertEqual(
      session.messageIds.join(','),
      'assistant-1,boundary-1,user-2',
      'insert action should place the boundary before its protected tail anchor',
    )
  },
)

runCase(
  'ROLLBACK removes compaction boundaries whose target anchor is cut',
  () => {
    const store = new ChatStore()
    const session = getActiveSessionOrThrow(store)

    store.handleUiUpdate({
      type: 'ADD_MESSAGE',
      sessionId: session.id,
      message: createAssistantMessage('assistant-1', {
        content: 'first',
        backendMessageId: 'backend-assistant-1',
        streaming: false,
      }),
    })
    store.handleUiUpdate({
      type: 'ADD_MESSAGE',
      sessionId: session.id,
      message: createAssistantMessage('user-2', {
        role: 'user',
        type: 'text',
        content: 'second user',
        backendMessageId: 'backend-user-2',
        streaming: false,
      }),
    })
    store.handleUiUpdate({
      type: 'INSERT_MESSAGE',
      sessionId: session.id,
      message: createAssistantMessage('boundary-1', {
        role: 'system',
        type: 'compaction_boundary',
        content: '',
        backendMessageId: 'ui-boundary-1',
        streaming: false,
        metadata: {
          compactionBoundaryTargetBackendMessageId: 'backend-user-2',
        },
      }),
      anchorBackendMessageId: 'backend-user-2',
      placement: 'before',
    })
    const versionBeforeRollback = session.renderListVersion

    store.handleUiUpdate({
      type: 'ROLLBACK',
      sessionId: session.id,
      messageId: 'backend-user-2',
    })

    assertEqual(
      session.messageIds.join(','),
      'assistant-1',
      'rollback should drop the boundary after its target is removed',
    )
    assertEqual(
      session.renderListVersion,
      versionBeforeRollback + 1,
      'rollback cleanup should invalidate the render model once',
    )
  },
)

runCase(
  'INSERT_MESSAGE places a zero-retention boundary after the final old message',
  () => {
    const store = new ChatStore()
    const session = getActiveSessionOrThrow(store)
    store.handleUiUpdate({
      type: 'ADD_MESSAGE',
      sessionId: session.id,
      message: createAssistantMessage('user-last', {
        role: 'user',
        type: 'text',
        content: 'unfinished request',
        backendMessageId: 'backend-user-last',
        streaming: false,
      }),
    })
    store.handleUiUpdate({
      type: 'ADD_MESSAGE',
      sessionId: session.id,
      message: createAssistantMessage('progress', {
        type: 'compaction',
        content: 'Compaction...',
        streaming: false,
      }),
    })
    store.handleUiUpdate({
      type: 'INSERT_MESSAGE',
      sessionId: session.id,
      message: createAssistantMessage('zero-boundary', {
        role: 'system',
        type: 'compaction_boundary',
        content: '',
        backendMessageId: 'ui-zero-boundary',
        streaming: false,
        metadata: {
          compactionBoundaryPreviousBackendMessageId: 'backend-user-last',
          compactionBoundaryProtectedNormalRounds: 0,
        },
      }),
      anchorBackendMessageId: 'backend-user-last',
      placement: 'after',
    })

    assertEqual(
      session.messageIds.join(','),
      'user-last,zero-boundary,progress',
      'zero-retention marker should follow the complete old timeline and precede compaction progress',
    )
  },
)

runCase('INSERT_MESSAGE ignores missing anchors instead of appending', () => {
  const store = new ChatStore()
  const session = getActiveSessionOrThrow(store)
  const previousVersion = session.renderListVersion

  store.handleUiUpdate({
    type: 'INSERT_MESSAGE',
    sessionId: session.id,
    message: createAssistantMessage('boundary-1', {
      role: 'system',
      type: 'compaction_boundary',
      content: '',
      backendMessageId: 'ui-boundary-1',
      streaming: false,
      metadata: {
        compactionBoundaryTargetBackendMessageId: 'missing-backend-user',
      },
    }),
    anchorBackendMessageId: 'missing-backend-user',
    placement: 'before',
  })

  assertEqual(
    session.messageIds.length,
    0,
    'missing insert anchor should not add a misplaced boundary',
  )
  assertEqual(
    session.renderListVersion,
    previousVersion,
    'missing insert anchor should not invalidate rendering',
  )
})

const runBranchHydrationCases = async (): Promise<void> => {
  const previousWindow = (globalThis as any).window
  try {
    for (const withGeometry of [false, true]) {
      const branchSessionId = withGeometry ? 'branch-geometry' : 'branch-page'
      const branchMessages = Array.from({ length: 4 }, (_, position) =>
        createAssistantMessage(`branch-message-${position}`, {
          backendMessageId: `backend-${position}`,
          role: position % 2 === 0 ? 'user' : 'assistant',
          content: `Branched message ${position}`,
          streaming: false,
        }),
      )
      const metadata = {
        id: branchSessionId,
        title: 'Source_branch',
        updatedAt: 123,
        messagesCount: branchMessages.length,
        isBusy: false,
        lockedProfileId: null,
        uiRevision: 0,
      }
      const runtimeLoads: string[] = []
      const branchRequests: string[][] = []
      const pageStart = withGeometry ? 2 : 0
      ;(globalThis as any).window = {
        gyshell: {
          agent: {
            registerSession: async () => undefined,
            branchFromMessage: async (sessionId: string, messageId: string) => {
              branchRequests.push([sessionId, messageId])
              return { ok: true, sessionId: branchSessionId }
            },
            getSessionMetadata: async () => metadata,
            getUiMessagePage: async () => ({
              sessionId: branchSessionId,
              entries: branchMessages.slice(pageStart).map((message, offset) => ({
                position: pageStart + offset,
                message,
              })),
              totalCount: branchMessages.length,
              startPosition: pageStart,
              endPosition: branchMessages.length - 1,
              hasOlder: pageStart > 0,
              hasNewer: false,
              uiRevision: 0,
              metadata,
            }),
            ...(withGeometry
              ? {
                  getUiMessageGeometry: async () => ({
                    sessionId: branchSessionId,
                    totalCount: branchMessages.length,
                    uiRevision: 0,
                    entries: branchMessages.map((message, position) => ({
                      ...message,
                      position,
                      geometry: {
                        contentShape: { lineBuckets: [20, 1], blankLineCount: 0 },
                      },
                      projection: { content: message.content },
                    })),
                  }),
                }
              : {}),
            loadChatRuntimeSession: async (sessionId: string) => {
              runtimeLoads.push(sessionId)
              return null
            },
          },
        },
      }

      const store = new ChatStore()
      const source = getActiveSessionOrThrow(store)
      store.handleUiUpdate({
        type: 'ADD_MESSAGE',
        sessionId: source.id,
        message: createAssistantMessage('source-message', {
          backendMessageId: 'backend-3',
          content: 'Source answer',
          streaming: false,
        }),
      })
      const result = await store.branchFromMessage(source.id, 'backend-3')
      const branch = getActiveSessionOrThrow(store)

      assertEqual(
        result.sessionId,
        branchSessionId,
        'branch should return the new session',
      )
      assertEqual(branch.id, branchSessionId, 'branch should activate the new session')
      assertEqual(
        branchRequests[0]?.join(','),
        `${source.id},backend-3`,
        'branch should use the selected backend message',
      )
      assertEqual(
        branch.messageIds.join(','),
        branchMessages.map((message) => message.id).join(','),
        'new branch must expose its complete ordered history to the renderer',
      )
      assertEqual(branch.totalMessageCount, 4, 'new branch must retain its history count')
      assertEqual(
        branch.hasLoadedMessagePage,
        true,
        'new branch must finish initial page hydration',
      )
      assertEqual(
        branch.isLoadingInitialHistory,
        false,
        'new branch must leave the loading state',
      )
      assertEqual(branch.geometryLoaded, withGeometry, 'new branch must retain its geometry mode')
      assertEqual(branch.updatedAt, 123, 'new branch must retain durable metadata')
      assertEqual(
        branch.messagesById.get('branch-message-3')?.content,
        'Branched message 3',
        'selected assistant content must be visible',
      )
      if (withGeometry) {
        assertEqual(
          branch.messagePositionById?.get('branch-message-0'),
          0,
          'geometry-only history must retain its position',
        )
        assertCondition(
          branch.loadedPayloadPositions?.has(3),
          'hydrated page positions must be available for rendering',
        )
      }
      assertEqual(runtimeLoads.join(','), branchSessionId, 'branch should load its model context once')
      assertEqual(
        source.messageIds.join(','),
        'source-message',
        'branch must preserve the source timeline',
      )
      assertEqual(
        source.messagesById.get('source-message')?.content,
        'Source answer',
        'branch must preserve source content',
      )
      console.log(`PASS new branch hydrates visible history ${withGeometry ? 'with geometry' : 'from a page'}`)
    }
  } finally {
    ;(globalThis as any).window = previousWindow
  }
}

const runAsyncCases = async (): Promise<void> => {
  const previousWindow = (globalThis as any).window
  const registeredSessionIds: string[] = []
  const unregisteredSessionIds: string[] = []
  const renamedSessionIds: string[] = []
  const backendOwnedSessionIds = new Set<string>()
  let registrationFailuresRemaining = 0
  let deferNextRegistration = false
  let rejectDeferredRegistration: ((error: Error) => void) | null = null
  ;(globalThis as any).window = {
    gyshell: {
      agent: {
        registerSession: async (sessionId: string) => {
          registeredSessionIds.push(sessionId)
          if (deferNextRegistration) {
            deferNextRegistration = false
            await new Promise<void>((_resolve, reject) => {
              rejectDeferredRegistration = reject
            })
          }
          if (registrationFailuresRemaining > 0) {
            registrationFailuresRemaining -= 1
            throw new Error('IPC handler not ready')
          }
          backendOwnedSessionIds.add(sessionId)
        },
        unregisterSession: async (sessionId: string) => {
          unregisteredSessionIds.push(sessionId)
          backendOwnedSessionIds.delete(sessionId)
        },
        renameSession: async (sessionId: string) => {
          if (!backendOwnedSessionIds.has(sessionId)) {
            throw new Error('backend owner missing')
          }
          renamedSessionIds.push(sessionId)
        },
        getAllChatHistory: async () => [],
        getUiMessages: async () => [],
        getSessionSnapshot: async () => null,
        loadChatSession: async () => null,
      },
    },
  }

  try {
    const store = new ChatStore()
    const initialSessionId = getActiveSessionOrThrow(store).id
    const transferredSessionId = 'transferred-empty-session'
    store.ensureSession(transferredSessionId)
    store.ensureSession(transferredSessionId)
    store.unregisterSessionOwnership(transferredSessionId)
    store.registerSessionOwnership(transferredSessionId)
    await store.renameChatSession(transferredSessionId, 'Transferred Chat')

    assertEqual(
      registeredSessionIds.filter((id) => id === transferredSessionId).length,
      2,
      'target materialization should acquire once and reacquire once after release',
    )
    assertEqual(
      unregisteredSessionIds.filter((id) => id === transferredSessionId).length,
      1,
      'source suppression should release only its renderer ownership',
    )
    assertCondition(
      renamedSessionIds.includes(transferredSessionId),
      'rename should wait for the latest ownership operation',
    )

    store.hydrateSessionInventoryFromLayout(['stale-layout-session'])
    await store.hydrateSessionsFromBackend(['stale-layout-session'])

    const fallbackSessionId = getActiveSessionOrThrow(store).id
    assertCondition(
      fallbackSessionId !== 'stale-layout-session',
      'stale persisted ids should be replaced with a fresh local session',
    )
    assertCondition(
      registeredSessionIds.includes(fallbackSessionId),
      'replacement New Chat should register before it can be renamed',
    )
    assertCondition(
      unregisteredSessionIds.includes(initialSessionId),
      'discarded constructor session should release its backend registration',
    )
    assertCondition(
      unregisteredSessionIds.includes('stale-layout-session'),
      'backend hydration should release invalid layout session registrations',
    )
    console.log('PASS hydration registers replacement empty chat sessions')

    registrationFailuresRemaining = 1
    const retryStore = new ChatStore()
    const retrySessionId = getActiveSessionOrThrow(retryStore).id
    await retryStore.renameChatSession(retrySessionId, 'Rename after startup')

    assertEqual(
      registeredSessionIds.filter((id) => id === retrySessionId).length,
      2,
      'rename should retry an in-flight constructor registration that fails before IPC is ready',
    )
    assertCondition(
      renamedSessionIds.includes(retrySessionId),
      'successful retry should allow the empty startup session to be renamed',
    )
    console.log('PASS failed startup session registration retries on rename')

    deferNextRegistration = true
    const churnStore = new ChatStore()
    const churnSessionId = getActiveSessionOrThrow(churnStore).id
    const churnRename = churnStore.renameChatSession(
      churnSessionId,
      'Rename during ownership churn',
    )
    churnStore.unregisterSessionOwnership(churnSessionId)
    churnStore.registerSessionOwnership(churnSessionId)
    await Promise.resolve()
    assertCondition(
      rejectDeferredRegistration,
      'first registration should remain pending while ownership changes',
    )
    rejectDeferredRegistration!(new Error('IPC handler restarted'))
    await churnRename

    assertEqual(
      registeredSessionIds.filter((id) => id === churnSessionId).length,
      2,
      'rename should wait for the newer registration queued during ownership churn',
    )
    assertCondition(
      renamedSessionIds.includes(churnSessionId),
      'rename should run only after the latest backend ownership is established',
    )
    console.log('PASS rename waits for stable ownership registration')

    const revisionSessionId = 'revision-race-session'
    let resolveInitialPage: ((value: any) => void) | null = null
    let resolveAroundPage: ((value: any) => void) | null = null
    let resolveFullMessages: ((value: any) => void) | null = null
    let notifyInitialPageRequested: (() => void) | null = null
    let notifyAroundPageRequested: (() => void) | null = null
    let notifyFullMessagesRequested: (() => void) | null = null
    const initialPageRequested = new Promise<void>((resolve) => {
      notifyInitialPageRequested = resolve
    })
    const aroundPageRequested = new Promise<void>((resolve) => {
      notifyAroundPageRequested = resolve
    })
    const fullMessagesRequested = new Promise<void>((resolve) => {
      notifyFullMessagesRequested = resolve
    })
    let pageRequestCount = 0
    const raceAgent = (globalThis as any).window.gyshell.agent
    raceAgent.listSessionSummaries = async () => [
      {
        id: revisionSessionId,
        title: 'Old snapshot title',
        updatedAt: 1,
        messagesCount: 1,
        isBusy: false,
        lockedProfileId: null,
        uiRevision: 5,
      },
    ]
    raceAgent.getSessionMetadata = async () => ({
      id: revisionSessionId,
      title: 'Old snapshot title',
      updatedAt: 1,
      messagesCount: 1,
      isBusy: false,
      lockedProfileId: null,
      uiRevision: 5,
    })
    raceAgent.getUiMessagePage = async () => {
      pageRequestCount += 1
      if (pageRequestCount === 1) {
        notifyInitialPageRequested?.()
        return await new Promise<any>((resolve) => {
          resolveInitialPage = resolve
        })
      }
      notifyAroundPageRequested?.()
      return await new Promise<any>((resolve) => {
        resolveAroundPage = resolve
      })
    }
    raceAgent.getFullUiMessages = async () => {
      notifyFullMessagesRequested?.()
      return await new Promise<any>((resolve) => {
        resolveFullMessages = resolve
      })
    }
    raceAgent.loadChatRuntimeSession = async () => null

    const raceStore = new ChatStore()
    raceStore.hydrateSessionInventoryFromLayout(
      [revisionSessionId],
      revisionSessionId,
    )
    const initialHydration = raceStore.hydrateSessionsFromBackend(
      [revisionSessionId],
      revisionSessionId,
    )
    await initialPageRequested
    const metadataOnlySession = raceStore.getSessionById(revisionSessionId)!
    assertEqual(
      metadataOnlySession.updatedAt,
      1,
      'inventory hydration should retain the durable session recency before loading messages',
    )
    assertEqual(
      metadataOnlySession.totalMessageCount,
      1,
      'inventory hydration should retain the durable total before loading messages',
    )
    raceStore.handleUiUpdate({
      type: 'SESSION_RENAMED',
      sessionId: revisionSessionId,
      title: 'Newest title',
      uiRevision: 6,
    })
    raceStore.handleUiUpdate({
      type: 'APPEND_CONTENT',
      sessionId: revisionSessionId,
      messageId: 'revision-message',
      content: '-through-7',
      uiRevision: 7,
    })
    ;(resolveInitialPage as ((value: any) => void) | null)?.({
      sessionId: revisionSessionId,
      entries: [
        {
          position: 0,
          message: createAssistantMessage('revision-message', {
            content: 'baseline',
            streaming: true,
          }),
        },
      ],
      totalCount: 1,
      startPosition: 0,
      endPosition: 0,
      hasOlder: false,
      hasNewer: false,
      uiRevision: 5,
      metadata: {
        id: revisionSessionId,
        title: 'Old snapshot title',
        updatedAt: 1,
        messagesCount: 1,
        isBusy: false,
        lockedProfileId: null,
        uiRevision: 5,
      },
    })
    await initialHydration
    const raceSession = raceStore.getSessionById(revisionSessionId)!
    raceSession.messagesById.get('revision-message')!.deferredPayload = {
      fields: ['content'],
    }
    assertEqual(
      raceSession.title,
      'Newest title',
      'a stale metadata/page snapshot must not overwrite a newer rename event',
    )
    assertEqual(
      raceSession.messagesById.get('revision-message')?.content,
      'baseline-through-7',
      'events already represented by neither snapshot nor page must replay exactly once',
    )
    assertEqual(
      raceSession.uiRevision,
      7,
      'hydration should finish at the newest replayed session revision',
    )

    const aroundLoad = raceStore.loadMessagesAroundPosition(
      revisionSessionId,
      0,
      300,
    )
    await aroundPageRequested
    raceStore.handleUiUpdate({
      type: 'APPEND_CONTENT',
      sessionId: revisionSessionId,
      messageId: 'revision-message',
      content: '-through-8',
      uiRevision: 8,
    })
    ;(resolveAroundPage as ((value: any) => void) | null)?.({
      sessionId: revisionSessionId,
      entries: [
        {
          position: 0,
          message: createAssistantMessage('revision-message', {
            content: 'projected-through-7',
            streaming: true,
            deferredPayload: { fields: ['content'] },
          }),
        },
      ],
      totalCount: 1,
      startPosition: 0,
      endPosition: 0,
      hasOlder: false,
      hasNewer: false,
      uiRevision: 7,
      metadata: {
        id: revisionSessionId,
        title: 'Old snapshot title',
        updatedAt: 1,
        messagesCount: 1,
        isBusy: false,
        lockedProfileId: null,
        uiRevision: 7,
      },
    })
    const aroundApplied = await aroundLoad
    assertEqual(
      aroundApplied,
      false,
      'a stale around-position page must be discarded instead of replacing newer state',
    )
    assertEqual(
      raceSession.title,
      'Newest title',
      'around-position navigation must not roll a newer title backward',
    )
    assertEqual(
      raceSession.messagesById.get('revision-message')?.content,
      'baseline-through-7-through-8',
      'a stale around-position page must not overwrite newer transcript updates',
    )

    const fullLoad = raceStore.loadFullMessages(revisionSessionId, [
      'revision-message',
    ])
    await fullMessagesRequested
    raceStore.handleUiUpdate({
      type: 'APPEND_CONTENT',
      sessionId: revisionSessionId,
      messageId: 'revision-message',
      content: '-through-9',
      uiRevision: 9,
    })
    ;(resolveFullMessages as ((value: any) => void) | null)?.({
      sessionId: revisionSessionId,
      messages: [
        createAssistantMessage('revision-message', {
          content: 'complete-through-8',
          streaming: true,
        }),
      ],
      uiRevision: 8,
    })
    await fullLoad
    assertEqual(
      raceSession.messagesById.get('revision-message')?.content,
      'complete-through-8-through-9',
      'a slow full-payload response must preserve newer streaming deltas',
    )
    raceStore.handleUiUpdate({
      type: 'APPEND_CONTENT',
      sessionId: revisionSessionId,
      messageId: 'revision-message',
      content: '-duplicate',
      uiRevision: 9,
    })
    assertEqual(
      raceSession.messagesById.get('revision-message')?.content,
      'complete-through-8-through-9',
      'duplicate or replayed revisions must be ignored',
    )
    console.log('PASS revision races cannot overwrite newer renderer state')
  } finally {
    ;(globalThis as any).window = previousWindow
  }
}

void runBranchHydrationCases()
  .then(runAsyncCases)
  .then(() => {
    console.log('All ChatStore extreme tests passed.')
  })
  .catch((error) => {
    console.error(error)
    process.exitCode = 1
  })
