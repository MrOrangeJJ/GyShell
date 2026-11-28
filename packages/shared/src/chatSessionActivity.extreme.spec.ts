import assert from 'node:assert/strict'
import {
  isChatSessionActivityUpdate,
  resolveChatSessionActivityTime,
} from './chatSessionActivity'

const runCase = (name: string, fn: () => void): void => {
  fn()
  console.log(`PASS ${name}`)
}

runCase('only user messages and rollbacks are chat activity', () => {
  const activity = [
    { type: 'ADD_MESSAGE', message: { role: 'user' } },
    { type: 'INSERT_MESSAGE', message: { role: 'user' } },
    { type: 'ROLLBACK' },
  ]
  const notActivity = [
    { type: 'ADD_MESSAGE', message: { role: 'assistant' } },
    { type: 'ADD_MESSAGE', message: { role: 'system' } },
    { type: 'INSERT_MESSAGE', message: { role: 'system' } },
    { type: 'ADD_MESSAGE' },
    { type: 'APPEND_CONTENT' },
    { type: 'APPEND_OUTPUT' },
    { type: 'UPDATE_MESSAGE' },
    { type: 'REMOVE_MESSAGE' },
    { type: 'SESSION_RENAMED' },
    { type: 'SESSION_PROFILE_LOCKED' },
    { type: 'SESSION_READY' },
    { type: 'DONE' },
    {},
  ]
  activity.forEach((update) =>
    assert.equal(isChatSessionActivityUpdate(update), true, JSON.stringify(update)),
  )
  notActivity.forEach((update) =>
    assert.equal(isChatSessionActivityUpdate(update), false, JSON.stringify(update)),
  )
  assert.equal(isChatSessionActivityUpdate(null), false)
  assert.equal(isChatSessionActivityUpdate(undefined), false)
})

runCase('activity time follows the backend timestamp and never moves backwards', () => {
  const userMessage = (timestamp?: unknown) => ({
    type: 'ADD_MESSAGE',
    message: { role: 'user', timestamp },
  })
  assert.equal(
    resolveChatSessionActivityTime(userMessage(500), 100, 9_000),
    500,
    'a user message is dated by its own timestamp, not the client clock',
  )
  assert.equal(
    resolveChatSessionActivityTime(userMessage(50), 100, 9_000),
    100,
    'an older timestamp never moves the chat back',
  )
  assert.equal(
    resolveChatSessionActivityTime(userMessage(undefined), 100, 9_000),
    9_000,
    'without a timestamp the activity is dated now',
  )
  for (const invalid of [null, '', false, '500', Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(
      resolveChatSessionActivityTime(userMessage(invalid), 100, 9_000),
      9_000,
      `an invalid timestamp (${String(invalid)}) is dated now, never 0`,
    )
  }
  assert.equal(
    resolveChatSessionActivityTime({ type: 'ROLLBACK' }, 100, 9_000),
    9_000,
    'a rollback without a time is dated now',
  )
  assert.equal(
    resolveChatSessionActivityTime({ type: 'ROLLBACK', timestamp: 700 }, 100, 9_000),
    700,
    'a rollback is dated by the backend time it carries, not the client clock',
  )
  assert.equal(
    resolveChatSessionActivityTime({ type: 'ROLLBACK', timestamp: 'x' }, 100, 9_000),
    9_000,
    'an invalid rollback time is dated now',
  )
  assert.equal(
    resolveChatSessionActivityTime({ type: 'APPEND_CONTENT' }, 100, 9_000),
    100,
    'other updates keep the recency',
  )
  assert.equal(
    resolveChatSessionActivityTime({ type: 'APPEND_CONTENT' }, undefined, 9_000),
    undefined,
    'other updates keep an unknown recency unknown',
  )
  assert.equal(
    resolveChatSessionActivityTime(userMessage(500), undefined, 9_000),
    500,
    'a first activity sets the recency',
  )
})

console.log('All chat session activity extreme tests passed.')
