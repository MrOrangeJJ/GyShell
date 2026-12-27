import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { FileCommandPolicyStore, stricterDecision, type CommandPolicyMode } from '../../../command-policy/FileCommandPolicyStore'
import { judgeTypedInput, resolveInputSequence } from './typed_input'

/** The policy judges the lines the shell gets; the items as they were written count where a stored rule is made for them. */

assert.deepEqual(resolveInputSequence(['ls', 'CR', 'xCR', 'CTRL_C']), ['ls', '\r', 'xCR', '\x03'])

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'gyshell-typed-input-'))
try {
  let count = 0
  const withRules = (lists: { allow?: string[]; ask?: string[]; deny?: string[] }) => {
    const filePath = path.join(directory, `${count++}.json`)
    fs.writeFileSync(filePath, JSON.stringify({ allowlist: lists.allow ?? [], asklist: lists.ask ?? [], denylist: lists.deny ?? [] }))
    // splits like a shell does, enough for rules
    return new FileCommandPolicyStore({
      filePath,
      resolveEntries: async (command) =>
        command.split(/\n|;|&&/).map((entry) => entry.trim()).filter(Boolean).map((entry) => ({ patterns: [entry] })),
    })
  }
  const git = { allow: ['git *', 'ls', 'yCR', 'q w*'] }
  for (const [name, rules, mode, sequence, decision, texts] of [
    ['a rule for the line is enough', git, 'standard', ['ls', 'CR'], 'allow'],
    ['in safe mode too', git, 'safe', ['ls', 'CR'], 'allow'],
    ['also typed in pieces', git, 'standard', ['l', 's', 'CR'], 'allow'],
    ['also pasted with its line end', git, 'standard', ['git log\r'], 'allow'],
    ['without a rule the mode decides, and names the line', git, 'standard', ['make', 'CR'], 'ask', ['make']],
    ['in safe mode as well', git, 'safe', ['make', 'CR'], 'deny', ['make']],
    ['smart allows it', git, 'smart', ['make', 'CR'], 'allow'],
    ['a rule for the first line does not cover the second', git, 'standard', ['git log', 'CR', 'q'], 'ask', ['q']],
    ['nor when it matches the items joined', { allow: ['git log*'] }, 'standard', ['git log', 'CR', 'rm x', 'CR'], 'ask', ['rm x']],
    ['nor in safe mode', { allow: ['*'], deny: ['rm *'] }, 'smart', ['ls', 'CR', 'rm x', 'CR'], 'deny', ['rm x']],
    ['a rule for the items as written goes on allowing one line', git, 'standard', ['y', 'CR'], 'allow'],
    ['but not against a rule that stops the line', { allow: ['yCR'], ask: ['y'] }, 'smart', ['y', 'CR'], 'ask', ['y']],
    ['a rule that stops the items as written goes on stopping', { deny: ['rm xCR'] }, 'smart', ['rm x', 'CR'], 'deny', ['rm xCR']],
    ['or asking', { ask: ['*CR'], allow: ['ls'] }, 'smart', ['ls', 'CR'], 'ask', ['lsCR']],
    ['what was taken back counts, and what is left', { ask: ['rm *'] }, 'smart', ['rm xx', 'BS', 'CR'], 'ask', ['rm xx', 'rm x']],
    ['a line cleared first does not hide the next', { ask: ['rm *'] }, 'smart', ['echo ', 'NAK', 'rm x', 'CR'], 'ask', ['rm x']],
    ['an older command brought back is not covered by a rule', git, 'standard', ['ls', '\x1b[A', 'CR'], 'ask', ['ls\x1b[ACR']],
    ['nor is one completed by the shell', { allow: ['*'], deny: [] }, 'standard', ['git ', 'HT', 'CR'], 'allow'],
    ['nor as a line of its own, which no rule can cover', { allow: ['ls*'] }, 'standard', ['ls', 'CR', '\x1b[A', 'CR'], 'ask', []],
    ['an empty line more changes nothing', { allow: ['yCR*'] }, 'standard', ['y', 'CR', 'CR'], 'allow'],
    ['a key alone can have a rule', { allow: ['CTRL_C'] }, 'standard', ['CTRL_C'], 'allow'],
    ['and asks without one', git, 'standard', ['CTRL_C'], 'ask', ['CTRL_C']],
    ['blocked in safe mode', git, 'safe', ['CTRL_C'], 'deny', ['CTRL_C']],
  ] as Array<[string, Parameters<typeof withRules>[0], CommandPolicyMode, string[], string, string[]?]>) {
    const verdict = await judgeTypedInput(withRules(rules), sequence, mode)
    assert.equal(verdict.decision, decision, `${name}: ${JSON.stringify(verdict)}`)
    if (texts) assert.deepEqual(verdict.texts, texts, name)
  }

  // Whatever is typed and whatever the rules are:
  const words = ['rm ', 'ls', 'x', 'CR', 'LF', 'BS', 'NAK', 'ESC', ' ', 'shutdown', '\r', 'CTRL_C', 'echo ', 'HT', '\x1b[A']
  const rules = ['rm *', 'ls', 'lsCR', 'x*', '*CR', 'shutdown', '*', 'rm xCR', 'echo *']
  let seed = 11
  const next = (n: number): number => (seed = (seed * 48271) % 2147483647) % n
  const some = (from: string[], most: number) => Array.from({ length: next(most + 1) }, () => from[next(from.length)])
  let named = 0
  for (let round = 0; round < 150; round += 1) {
    const lists = { allow: some(rules, 2), ask: some(rules, 2), deny: some(rules, 1) }
    const policy = withRules(lists)
    for (let typed = 0; typed < 8; typed += 1) {
      const sequence = ['ls', ...some(words, 5)]
      const told = JSON.stringify({ lists, sequence })
      const { strictest } = await policy.matchRules(sequence.join(''))
      for (const mode of ['safe', 'standard', 'smart'] as const) {
        const { decision, texts } = await judgeTypedInput(policy, sequence, mode)
        assert.equal(stricterDecision(decision, strictest), decision, `a rule that stopped it before still does: ${told}`)
        // a line without any rule never passes in a mode that wants one, unless it is the only one
        if (mode !== 'smart' && decision === 'allow') {
          const lines = resolveInputSequence(sequence).join('').split(/[\r\n]/).filter((line) => /^[a-z ]*[a-z][a-z ]*$/.test(line))
          for (const line of lines.length > 1 ? lines : []) {
            assert.equal((await policy.matchRules(line.trim())).covered, true, `${JSON.stringify(line)} passed unseen: ${told}`)
          }
        }
        // the texts named are the ones to write a rule for
        if (mode === 'standard' && decision === 'ask' && strictest === 'allow' && lists.ask.length + lists.deny.length === 0 && texts.length > 0) {
          const helped = await judgeTypedInput(withRules({ ...lists, allow: [...lists.allow, ...texts] }), sequence, mode)
          assert.ok(helped.decision === 'allow' || helped.texts.join() !== texts.join(), `a rule for what is named does not help: ${told}`)
          named += 1
        }
      }
    }
  }
  assert.ok(named > 20, `the hint was tried ${named} times`)
} finally {
  fs.rmSync(directory, { recursive: true, force: true })
}
console.log('PASS typed input: the lines decide, stored rules for the items as written keep their meaning')
