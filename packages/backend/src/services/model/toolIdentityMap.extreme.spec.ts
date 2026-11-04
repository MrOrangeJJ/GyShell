import assert from 'node:assert/strict'
import {
  ToolIdentityCollisionError,
  ToolIdentityMap,
  WIRE_IDENTIFIER_MAX,
  isWireSafeIdentifier,
  type ToolIdentityMapSnapshot
} from './toolIdentityMap'

const runCase = (name: string, fn: () => void): void => {
  fn()
  console.log(`PASS ${name}`)
}

const prng = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

const WIRE_RE = /^[a-zA-Z0-9_-]{1,64}$/
const scope = { targetFingerprint: 'fp-1', attemptId: 'a1' }

const ALPHABET = ['a', 'Z', '0', '_', '-', '.', '/', ':', ' ', '工', 'é', '🙂', '$']
const randomName = (rand: () => number): string => {
  const length = 1 + Math.floor(rand() * (rand() < 0.2 ? 120 : 20))
  let out = ''
  for (let i = 0; i < length; i += 1) out += ALPHABET[Math.floor(rand() * ALPHABET.length)]
  return out
}

runCase('wire-safe names and ids map to themselves (today\'s wire bytes are unchanged)', () => {
  const map = new ToolIdentityMap(scope)
  const names = ['exec_command', 'write_stdin', 'read-file', 'A', 'x'.repeat(64)]
  map.registerToolNames(names)
  for (const name of names) {
    assert.equal(map.wireToolName(name), name)
    assert.equal(map.appToolName(name), name)
  }
  for (const id of ['call_abc123', 'toolu_01A', 'fc-1']) assert.equal(map.wireCallId(id), id)
  assert.equal(map.hasRewrites(), false)
})

runCase('unsafe identifiers map to a wire-safe <prefix>_<8hex> form and back', () => {
  const map = new ToolIdentityMap(scope)
  const cases: Array<[string, RegExp]> = [
    ['mcp.github.create_issue', /^mcp_github_create_issue_[0-9a-f]{8}$/],
    ['server/tool:name', /^server_tool_name_[0-9a-f]{8}$/],
    ['工具', /^tool_[0-9a-f]{8}$/],
    ['..', /^tool_[0-9a-f]{8}$/],
    ['x'.repeat(65), /^x{55}_[0-9a-f]{8}$/]
  ]
  for (const [name, pattern] of cases) {
    const wire = map.wireToolName(name)
    assert.match(wire, pattern, name)
    assert.ok(wire.length <= WIRE_IDENTIFIER_MAX)
    assert.equal(map.appToolName(wire), name)
  }
  const id = 'call|weird id with spaces'
  const wireId = map.wireCallId(id)
  assert.match(wireId, /^call_weird_id_with_spaces_[0-9a-f]{8}$/)
  assert.equal(map.appCallId(wireId), id)
  assert.match(map.wireCallId('🙂'), /^call_[0-9a-f]{8}$/)
  assert.equal(map.hasRewrites(), true)
})

runCase('random names: bijective, wire-safe, reversible, stable per name (2,000 seeded names)', () => {
  const seed = 424242
  const rand = prng(seed)
  const names = Array.from(new Set(Array.from({ length: 2000 }, () => randomName(rand))))
  const map = new ToolIdentityMap(scope)
  map.registerToolNames(names)
  const wires = new Set<string>()
  for (const name of names) {
    const wire = map.wireToolName(name)
    assert.ok(WIRE_RE.test(wire), `seed=${seed} ${JSON.stringify(name)} -> ${wire}`)
    assert.equal(map.appToolName(wire), name, `seed=${seed}`)
    assert.equal(map.wireToolName(name), wire, 'stable on repeated lookup')
    wires.add(wire)
  }
  assert.equal(wires.size, names.length, 'distinct app names must get distinct wire names')
})

runCase('bulk registration is order independent (deterministic snapshot)', () => {
  const rand = prng(99)
  const names = Array.from(new Set(Array.from({ length: 300 }, () => randomName(rand))))
  const forward = new ToolIdentityMap(scope)
  forward.registerToolNames(names)
  const reversed = new ToolIdentityMap(scope)
  reversed.registerToolNames(names.slice().reverse())
  assert.deepEqual(reversed.snapshot(), forward.snapshot())
  // independent map instances agree
  const again = new ToolIdentityMap(scope)
  again.registerToolNames(names)
  assert.deepEqual(again.snapshot(), forward.snapshot())
})

runCase('a valid name equal to a hashed candidate keeps itself; the unsafe name is re-salted', () => {
  const probe = new ToolIdentityMap(scope)
  const hashed = probe.wireToolName('a.b')
  const map = new ToolIdentityMap(scope)
  assert.doesNotThrow(
    () => map.registerToolNames(['a.b', hashed]),
    'a valid name equal to the first hashed candidate must push the unsafe name to the next salt, never collide'
  )
  assert.equal(map.wireToolName(hashed), hashed)
  const salted = map.wireToolName('a.b')
  assert.notEqual(salted, hashed)
  assert.match(salted, /^a_b_[0-9a-f]{8}$/)
  assert.equal(map.appToolName(hashed), hashed)
  assert.equal(map.appToolName(salted), 'a.b')
})

runCase('incremental registration still stays bijective when a valid name arrives after its hash was taken', () => {
  const map = new ToolIdentityMap(scope)
  const hashed = map.wireToolName('a.b')
  let late = ''
  assert.doesNotThrow(() => {
    late = map.wireToolName(hashed)
  }, 'a valid name whose identity is already taken must get a salted wire name, not collide')
  assert.notEqual(late, hashed)
  assert.ok(WIRE_RE.test(late))
  assert.equal(map.appToolName(hashed), 'a.b')
  assert.equal(map.appToolName(late), hashed)
})

runCase('unknown wire identifiers from the provider are returned unchanged', () => {
  const map = new ToolIdentityMap(scope)
  map.registerToolNames(['mcp.x'])
  assert.equal(map.appToolName('hallucinated_tool'), 'hallucinated_tool')
  assert.equal(map.appCallId('call_new_from_provider'), 'call_new_from_provider')
})

runCase('empty or non-string identifiers are rejected', () => {
  const map = new ToolIdentityMap(scope)
  assert.throws(() => map.wireToolName(''), ToolIdentityCollisionError)
  assert.throws(() => map.wireCallId(undefined as unknown as string), ToolIdentityCollisionError)
  assert.throws(() => map.registerToolNames(['ok', '']), ToolIdentityCollisionError)
})

runCase('snapshot round-trips through JSON and restores reverse lookups', () => {
  const map = new ToolIdentityMap(scope)
  map.registerToolNames(['exec_command', 'mcp.fs.read', '工具'])
  map.registerCallIds(['call_1', 'call 2'])
  const snapshot = JSON.parse(JSON.stringify(map.snapshot())) as ToolIdentityMapSnapshot
  const restored = ToolIdentityMap.fromSnapshot(snapshot)
  assert.deepEqual(restored.snapshot(), map.snapshot())
  for (const [app, wire] of snapshot.names) {
    assert.equal(restored.wireToolName(app), wire)
    assert.equal(restored.appToolName(wire), app)
  }
  for (const [app, wire] of snapshot.ids) assert.equal(restored.appCallId(wire), app)
  // the snapshot does not alias the map's scope
  const live = map.snapshot()
  ;(live.scope as any).targetFingerprint = 'changed'
  assert.equal(map.scope.targetFingerprint, 'fp-1')
})

runCase('corrupt snapshots are rejected (conflicting or unsafe entries, wrong version)', () => {
  const base: ToolIdentityMapSnapshot = { v: 1, scope, names: [['a.b', 'a_b_00000000']], ids: [] }
  assert.ok(ToolIdentityMap.fromSnapshot(base))
  const bad: Array<[string, unknown]> = [
    ['two apps one wire', { ...base, names: [['a.b', 'same'], ['c.d', 'same']] }],
    ['one app two wires', { ...base, names: [['a.b', 'w1'], ['a.b', 'w2']] }],
    ['unsafe wire', { ...base, names: [['a.b', 'not safe']] }],
    ['too long wire', { ...base, ids: [['x', 'y'.repeat(65)]] }],
    ['version', { ...base, v: 2 }],
    ['scope', { ...base, scope: {} }],
    ['null', null]
  ]
  for (const [label, snapshot] of bad) {
    assert.throws(() => ToolIdentityMap.fromSnapshot(snapshot as ToolIdentityMapSnapshot), ToolIdentityCollisionError, label)
  }
})

runCase('isWireSafeIdentifier matches the provider-wide rule', () => {
  for (const ok of ['a', 'A-z_0', 'x'.repeat(64)]) assert.equal(isWireSafeIdentifier(ok), true, ok)
  for (const bad of ['', 'x'.repeat(65), 'a.b', 'a b', 'é', 'a\n', 5, null]) assert.equal(isWireSafeIdentifier(bad), false, String(bad))
})
