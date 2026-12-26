import assert from 'node:assert/strict'
import {
  describeTerminalConnectionStatus,
  type TerminalConnectionStatus,
  type TerminalConnectionStatusLine,
} from '@gyshell/shared'
import {
  MAX_CONNECTION_STATUS_LINES,
  reduceConnectionStatus,
  settleConnectionStatus,
} from './connectionStatus'

const runCase = (name: string, fn: () => void): void => {
  fn()
  console.log(`PASS ${name}`)
}

const line = (
  text: string,
  extra: Partial<TerminalConnectionStatusLine> = {},
): TerminalConnectionStatusLine => ({ level: 'info', text, at: 1, ...extra })
const collect = (lines: TerminalConnectionStatusLine[]) =>
  lines.reduce<TerminalConnectionStatus | undefined>(
    (status, next) => reduceConnectionStatus(status, next, false),
    undefined,
  )
const texts = (status?: TerminalConnectionStatus) =>
  status?.lines.map(({ text }) => text)

const HOST_KEY = line('host key', { keep: true })

runCase('progress goes once the shell is ready, and what is to be kept stays', () => {
  assert.equal(settleConnectionStatus(collect([line('a')]), 'ready', 2), undefined)

  const notice = settleConnectionStatus(collect([line('a'), HOST_KEY, line('b')]), 'ready', 2)
  assert.equal(notice?.phase, 'notice')
  assert.deepEqual(texts(notice), ['host key'])
  // An agent asking about the tab is not told that it is still connecting.
  assert.equal(describeTerminalConnectionStatus(notice), undefined)
})

runCase('many steps after it do not push a kept line out', () => {
  const steps = Array.from({ length: 30 }, (_, index) => line(`step ${index}`))
  const status = collect([HOST_KEY, ...steps])
  assert.equal(status?.lines.length, MAX_CONNECTION_STATUS_LINES + 1)
  assert.deepEqual(texts(settleConnectionStatus(status, 'ready', 2)), ['host key'])
})

runCase('a notice outlives the shell and a later error', () => {
  const notice = settleConnectionStatus(collect([HOST_KEY]), 'ready', 2)
  assert.equal(settleConnectionStatus(notice, 'failed', 3), notice)
  assert.equal(reduceConnectionStatus(notice, line('late'), true), notice)
  const failed = reduceConnectionStatus(notice, line('broken', { level: 'error' }), true)
  assert.equal(failed?.phase, 'failed')
  assert.deepEqual(texts(failed), ['host key', 'broken'])
})

runCase('an error during setup does not take the kept line away', () => {
  const error = (text: string) => line(text, { level: 'error' })
  for (const lines of [
    [line('a'), HOST_KEY, error('forward failed'), line('b')],
    // The key of a later hop, after the error.
    [line('a'), error('forward failed'), HOST_KEY],
  ]) {
    const status = collect(lines)
    assert.equal(status?.phase, 'failed')
    // The shell came up all the same.
    assert.deepEqual(texts(settleConnectionStatus(status, 'ready', 2)), ['host key'])
    // Or the login was refused: the only time this server is introduced.
    assert.deepEqual(texts(settleConnectionStatus(status, 'failed', 2))?.sort(), [
      'forward failed',
      'host key',
    ])
    assert.equal(
      describeTerminalConnectionStatus(status),
      'Connection failed: forward failed',
    )
  }
})

runCase('an agent is not handed what only the user may do', () => {
  const status = collect([
    line('key changed', { level: 'error' }),
    line('run ssh-keygen -R', { level: 'error', userOnly: true }),
    line('denied', { level: 'error' }),
  ])
  assert.deepEqual(texts(status), ['key changed', 'run ssh-keygen -R', 'denied'])
  const told = describeTerminalConnectionStatus(status)
  assert.match(told ?? '', /^Connection failed: key changed; denied\. Only the user may decide/)
  assert.ok(!told?.includes('ssh-keygen'))
})

runCase('a failure shows its reasons only', () => {
  const failed = collect([line('a'), line('x', { level: 'error' }), line('y', { level: 'error' }), line('b')])
  assert.deepEqual(texts(settleConnectionStatus(failed, 'failed', 2)), ['x', 'y'])
  const closed = settleConnectionStatus(collect([line('a'), HOST_KEY]), 'failed', 2)
  assert.deepEqual(texts(closed), ['host key', 'Connection closed before the shell became ready.'])
})
