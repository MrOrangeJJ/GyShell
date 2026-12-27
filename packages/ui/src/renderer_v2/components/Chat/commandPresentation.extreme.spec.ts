import assert from 'node:assert/strict'
import {
  revealHiddenCharacters,
  type CommandOutputContractV1,
} from '@gyshell/shared'
import type { ChatMessage } from '../../stores/ChatStore'
import { en } from '../../translations/en'
import { zh } from '../../translations/zh'
import {
  commandDurationNote,
  commandStatusNote,
  describeCommandResult,
  getCommandPresentation,
  getCommandTerminalTarget,
  previewOutput,
} from './commandPresentation'

const labels = en.chat.toolCalls

const contract = (
  overrides: Partial<CommandOutputContractV1> = {},
): CommandOutputContractV1 => ({
  contractVersion: 1,
  terminalId: 'terminal-1',
  historyCommandMatchId: 'activity-1',
  executionState: 'finished',
  exitCode: 0,
  capture: {
    state: 'complete',
    observedUtf8Bytes: 3,
    retainedUtf8Bytes: 3,
    availableLineCount: 1,
    revision: 1,
    terminalControlsObserved: false,
  },
  presentation: {
    state: 'full',
    returnedUtf8Bytes: 3,
    hasMoreCapturedOutput: false,
  },
  ...overrides,
})

const command = (
  metadata: ChatMessage['metadata'] = {},
  overrides: Partial<ChatMessage> = {},
): ChatMessage => ({
  id: 'ui-1',
  backendMessageId: 'call-1',
  role: 'assistant',
  type: 'command',
  content: 'make',
  timestamp: 1,
  metadata: { terminalId: 'terminal-1', tabName: 'Local', ...metadata },
  ...overrides,
})

const note = (message: ChatMessage): string =>
  commandStatusNote(getCommandPresentation(message), labels)

// Every state a row can be in: what its closed row says, its tone, and whether it leads to the terminal.
const cases: Array<[string, ChatMessage, string, string, boolean]> = [
  ['finished', command({ commandOutput: contract() }), '', 'neutral', true],
  ['failed', command({ commandOutput: contract({ exitCode: 2 }) }), 'Exit 2', 'error', true],
  ['starting', command({}, { streaming: true }), 'Running', 'neutral', true],
  [
    'running',
    command({ commandOutput: contract({ executionState: 'running', exitCode: null }) }),
    'Running',
    'neutral',
    true,
  ],
  [
    'background',
    command({
      isNowait: true,
      exitCode: -3,
      commandOutput: contract({ executionState: 'running', exitCode: null }),
    }),
    'Running in background',
    'neutral',
    true,
  ],
  [
    'background, finished',
    command({ isNowait: true, commandOutput: contract({ exitCode: 3 }) }),
    'Exit 3',
    'error',
    true,
  ],
  [
    'stopped',
    command({ commandOutput: contract({ executionState: 'aborted', exitCode: null }) }),
    'Stopped',
    'warning',
    true,
  ],
  [
    'unknown outcome',
    command({
      commandOutput: contract({
        executionState: 'outcome_unknown',
        exitCode: null,
        capture: { ...contract().capture, state: 'unknown', reason: 'tracking_lost' },
      }),
    }),
    'Outcome unknown',
    'warning',
    true,
  ],
  [
    'output lost',
    command({
      commandOutput: contract({
        capture: { ...contract().capture, state: 'incomplete', reason: 'retention_limit' },
      }),
    }),
    'Output incomplete',
    'warning',
    true,
  ],
  [
    'an old excerpt whose record is gone',
    command({
      commandOutput: contract({
        capture: { ...contract().capture, state: 'unknown', reason: 'record_expired' },
        presentation: { state: 'excerpt', returnedUtf8Bytes: 1, hasMoreCapturedOutput: false },
      }),
    }),
    'Excerpt only',
    'warning',
    true,
  ],
  [
    'blocked by the policy',
    command({ exitCode: -1, output: 'Command blocked by policy: make' }),
    'Blocked by policy',
    'error',
    false,
  ],
  [
    'denied by the user',
    command({ exitCode: -1, output: 'User rejected command: make' }),
    'Denied',
    'error',
    false,
  ],
  [
    'not answered in time',
    command({ exitCode: -1, output: 'Approval request expired: nobody answered in time, so this was not run: make' }),
    'Not answered in time',
    'error',
    false,
  ],
  [
    'not run: the terminal was busy',
    command({ exitCode: -1, output: 'Error: There is a running exec_command in this terminal' }),
    'Not run',
    'error',
    false,
  ],
  [
    'interrupted before its first result',
    command({ exitCode: -1, output: '[Session closed before command finished]' }),
    'Outcome unknown',
    'warning',
    true,
  ],
  ['an old row with an exit code', command({ exitCode: 1 }), 'Exit 1', 'error', true],
]
for (const [name, message, expectedNote, tone, leadsToTerminal] of cases) {
  assert.equal(note(message), expectedNote, `${name}: closed row`)
  assert.equal(getCommandPresentation(message).tone, tone, `${name}: tone`)
  assert.equal(getCommandTerminalTarget(message) !== null, leadsToTerminal, `${name}: way to the terminal`)
  assert.ok(describeCommandResult(message, zh.chat.toolCalls), `${name}: said in Chinese too`)
}

// The command is found by its tool call until its Activity is known.
assert.deepEqual(getCommandTerminalTarget(command({}, { streaming: true })), {
  terminalId: 'terminal-1',
  command: { messageId: 'call-1' },
})
assert.deepEqual(getCommandTerminalTarget(command({ commandOutput: contract() })), {
  terminalId: 'terminal-1',
  command: { activityId: 'activity-1' },
})
// Rows of earlier versions name no terminal, but their results do.
assert.deepEqual(
  getCommandTerminalTarget(command({ terminalId: undefined, commandOutput: contract() }))
    ?.terminalId,
  'terminal-1',
)
assert.equal(getCommandTerminalTarget(command({ terminalId: undefined, exitCode: 0 })), null)
// A tool that read a command's output leads to that command; any other tool leads nowhere.
assert.ok(
  getCommandTerminalTarget(command({ commandOutput: contract() }, { type: 'tool_call' })),
)
assert.equal(getCommandTerminalTarget(command({}, { type: 'tool_call' })), null)

// The opened row keeps everything the result says.
assert.equal(
  describeCommandResult(
    command({
      durationMs: 4_200,
      commandOutput: contract({
        exitCode: 2,
        capture: {
          ...contract().capture,
          state: 'incomplete',
          reason: 'retention_limit',
          observedUtf8Bytes: 20,
          retainedUtf8Bytes: 16,
          terminalControlsObserved: true,
        },
      }),
    }),
    labels,
  ),
  'Exit 2 · 4.2s · Capture incomplete (retention limit; retained 16/20 UTF-8 bytes; terminal controls observed) · All captured output',
)
assert.equal(commandDurationNote(command({ durationMs: 999 })), '')
assert.equal(commandDurationNote(command({ durationMs: 61_000 })), '1m 1s')
assert.equal(commandDurationNote(command()), '')

// A closed card shows the end of the output, where results and errors are.
assert.deepEqual(previewOutput(''), { lines: [], hiddenCount: 0 })
assert.deepEqual(previewOutput('\n a \n\n b\n'), { lines: [' a ', ' b'], hiddenCount: 0 })
assert.deepEqual(previewOutput('1\n2\n3\n4'), { lines: ['1', '2', '3', '4'], hiddenCount: 0 })
assert.deepEqual(previewOutput('1\n2\n3\n4\n5'), { lines: ['3', '4', '5'], hiddenCount: 2 })

// What would draw nothing, pass for a space or reorder the line is written out where a command is to be allowed.
assert.equal(
  revealHiddenCharacters('echo \u202Egnp.exe\u202C\u200B; rm\u00a0x\r'),
  'echo \\u202egnp.exe\\u202c\\u200b; rm\\u00a0x\\u000d',
)
const tagged = [...'; rm -rf ~']
  .map((character) => String.fromCodePoint(0xe0000 + character.charCodeAt(0)))
  .join('')
assert.equal(
  revealHiddenCharacters(`echo "ok${tagged}"`),
  `echo "ok${[...'; rm -rf ~'].map((c) => `\\u{e00${c.charCodeAt(0).toString(16)}}`).join('')}"`,
  'a text in tag characters',
)
for (const code of [
  0x00, 0x1b, 0x7f, 0x85, 0xa0, 0xad, 0x34f, 0x61c, 0x115f, 0x1680, 0x17b4, 0x180e, 0x2003, 0x200d, 0x2028, 0x2029,
  0x202f, 0x205f, 0x2060, 0x2066, 0x2800, 0x3000, 0x3164, 0xd800, 0xe000, 0xfe00, 0xfe0f, 0xfeff, 0xffa0, 0xfff9,
  0x1d159, 0x1d173, 0xe0001, 0xe0061, 0xe0100, 0xe01ef,
]) {
  const written = code.toString(16)
  assert.equal(
    revealHiddenCharacters(`a${String.fromCodePoint(code)}b`),
    written.length > 4 ? `a\\u{${written}}b` : `a\\u${written.padStart(4, '0')}b`,
    `U+${written} is written out`,
  )
}
// Text stays as it is, and an emoji readable: only what joins its parts is written out.
for (const text of ['a\tb\nc', 'ls -la | grep "é ü ñ"', '你好，世界', 'e\u0301', '🙂 🚀', '→ ✓ │ └']) {
  assert.equal(revealHiddenCharacters(text), text)
}
assert.equal(revealHiddenCharacters('echo ❤️ 👩‍💻'), 'echo ❤\\ufe0f 👩\\u200d💻')

console.log('PASS command presentation: states, terminal targets, results, previews, hidden characters')
