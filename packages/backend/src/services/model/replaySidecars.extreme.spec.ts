import assert from 'node:assert/strict'
import { AIMessage, HumanMessage, type BaseMessage } from '@langchain/core/messages'
import type { NativeSidecarRecord } from './nativeSidecar'
import { collectReplaySidecars, referencedSidecarIds } from './replaySidecars'
import { GY_TURN_META_KEY, type GyTurnMetaV2 } from './turnMeta'

const runCase = async (name: string, fn: () => Promise<void> | void): Promise<void> => {
  await fn()
  console.log(`PASS ${name}`)
}

const meta = (messageId: string, sidecarIds: string[], extra: Partial<GyTurnMetaV2> = {}): GyTurnMetaV2 => ({
  v: 2,
  turnId: messageId,
  messageId,
  provenance: { api: 'openai-responses', provider: 'openai', model: 'gpt-5-nano' },
  nativeRefs: sidecarIds.map((sidecarId) => ({
    sidecarId,
    kind: 'openai-responses.items' as const,
    contentHash: 'h',
    replayKey: 'k',
    redaction: 'opaque' as const
  })),
  ...extra
})

/** An assistant message as history stores it: its persisted id and its gyshell_turn metadata. */
const assistant = (id: string | undefined, turn: unknown): AIMessage =>
  new AIMessage({
    content: 'a',
    additional_kwargs: { ...(id !== undefined ? { _gyshellMessageId: id } : {}), ...(turn !== undefined ? { [GY_TURN_META_KEY]: turn } : {}) }
  })

const record = (sidecarId: string, messageId: string): NativeSidecarRecord =>
  ({ sidecarId, messageId, kind: 'openai-responses.items', sessionId: 's', turnId: messageId }) as unknown as NativeSidecarRecord

const ids = (records: readonly NativeSidecarRecord[]) => records.map((item) => item.sidecarId)

const main = async () => {
  await runCase('references: only assistant messages whose metadata names the same persisted message', () => {
    const messages: BaseMessage[] = [
      new HumanMessage({ content: 'q', additional_kwargs: { _gyshellMessageId: 'u1', [GY_TURN_META_KEY]: meta('u1', ['x']) } }),
      assistant('a1', meta('a1', ['sc1', 'sc2'])),
      assistant('a2', meta('other', ['sc3'])),
      assistant('a3', meta('a3', ['sc4'], { replayable: false })),
      assistant(undefined, meta('a4', ['sc5'])),
      assistant('a5', { v: 2, messageId: 'a5' }),
      assistant('a6', meta('a6', [])),
      assistant('a7', undefined),
      assistant('a8', meta('a8', ['sc8'], { replayable: true }))
    ]
    const referenced = referencedSidecarIds(messages)
    assert.deepEqual(
      [...referenced].map(([messageId, set]) => [messageId, [...set]]),
      [
        ['a1', ['sc1', 'sc2']],
        ['a8', ['sc8']]
      ]
    )
  })

  await runCase('collection: pending first, stored only for what is still missing, each record once, own message only', () => {
    const messages = [assistant('a1', meta('a1', ['sc1', 'sc2'])), assistant('a2', meta('a2', ['sc3'])), assistant('a3', meta('a3', ['sc4']))]
    const pending = new Map([
      ['a1', { sidecars: [record('sc1', 'a1'), record('sc1', 'a1'), record('sc9', 'a1')] }],
      ['a2', { sidecars: [record('sc3', 'a2')] }],
      ['zz', { sidecars: [record('sc4', 'a3')] }]
    ])
    const asked: string[][] = []
    const stored = [record('sc2', 'a1'), record('sc3', 'a2'), record('sc4', 'a2'), record('sc4', 'a3'), record('sc1', 'a1')]
    const found = collectReplaySidecars(messages, {
      pending,
      loadStored: (messageIds) => {
        asked.push(messageIds)
        return stored
      }
    })
    assert.deepEqual(ids(found), ['sc1', 'sc3', 'sc2', 'sc4'])
    assert.equal(found[0], pending.get('a1')!.sidecars[0], 'the pending record wins over its stored copy')
    assert.equal(found[3], stored[3], 'a record stored under another message is never offered')
    assert.deepEqual(asked, [['a1', 'a3']], 'only messages with missing references are loaded')
  })

  await runCase('collection: nothing referenced loads nothing; no store and no pending are fine', () => {
    let loads = 0
    const loadStored = () => {
      loads += 1
      return [record('sc1', 'a1')]
    }
    assert.deepEqual(collectReplaySidecars([new HumanMessage('q'), assistant('a1', undefined)], { loadStored }), [])
    assert.equal(loads, 0)
    const messages = [assistant('a1', meta('a1', ['sc1']))]
    assert.deepEqual(collectReplaySidecars(messages, {}), [])
    const pendingOnly = new Map([['a1', { sidecars: [record('sc1', 'a1')] }]])
    assert.deepEqual(ids(collectReplaySidecars(messages, { pending: pendingOnly, loadStored })), ['sc1'])
    assert.equal(loads, 0, 'everything was pending')
    const garbage = [null, undefined] as unknown as NativeSidecarRecord[]
    assert.deepEqual(collectReplaySidecars(messages, { loadStored: () => garbage }), [])
  })
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
