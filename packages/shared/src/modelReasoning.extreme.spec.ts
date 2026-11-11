import assert from 'node:assert/strict'
import * as shared from './index'
import { MODEL_ROLES } from './modelRoles'
import {
  FALLBACK_REASONING_EFFORT,
  MODEL_PROFILE_KINDS,
  REASONING_EFFORTS,
  REASONING_LEVEL_NAME_MAX_LENGTH,
  clampReasoningEffort,
  effectiveReasoningEffort,
  isModelProfileKind,
  isReasoningEffort,
  isReasoningLevelName,
  normalizeModelReasoning,
  normalizeReasoningLevelNames,
  modelReasoningRequestKeys,
  normalizeProfileEfforts,
  offeredReasoningEfforts,
  ownedReasoningRequestKeys,
  reasoningLevelLabel,
  validateModelReasoning,
  type ModelReasoning,
  type ReasoningEffort
} from './modelReasoning'
import { MODEL_API_TYPES, MODEL_DIALECT_IDS } from './modelEndpoints'

const runCase = (name: string, fn: () => void): void => {
  fn()
  console.log(`PASS ${name}`)
}

// Seeded PRNG (mulberry32) so property failures are reproducible from the printed seed.
const prng = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

const json = (value: unknown) => JSON.stringify(value)
const levels: readonly ReasoningEffort[] = REASONING_EFFORTS
const codes = (input: unknown, apiType?: (typeof MODEL_API_TYPES)[number]) =>
  validateModelReasoning(input, apiType).issues.map((issue) => (issue.level ? `${issue.code}:${issue.level}` : issue.code))

/** Every non-empty set of offered levels, in canonical order. */
const offeredSets = (): ReasoningEffort[][] => {
  const sets: ReasoningEffort[][] = []
  for (let mask = 1; mask < 1 << levels.length; mask += 1) sets.push(levels.filter((_, index) => mask & (1 << index)))
  return sets
}
const sectionOf = (offered: readonly ReasoningEffort[], defaultEffort = offered[0]): ModelReasoning => ({
  efforts: Object.fromEntries(offered.map((level) => [level, level === 'off' ? null : level])),
  defaultEffort
})

/**
 * pi's clampThinkingLevel (pi-mono a1f955e9f, packages/ai/src/models.ts l.913-932), transcribed over a set of available
 * levels. The lab differential (exp/model-flow/clamp-diff.mts) runs pi's own function against this module over the
 * same 889 pairs.
 */
const piClamp = (available: readonly ReasoningEffort[], level: ReasoningEffort): ReasoningEffort => {
  if (available.includes(level)) return level
  const requestedIndex = levels.indexOf(level)
  if (requestedIndex === -1) return available[0] ?? 'off'
  for (let i = requestedIndex; i < levels.length; i++) if (available.includes(levels[i])) return levels[i]
  for (let i = requestedIndex - 1; i >= 0; i--) if (available.includes(levels[i])) return levels[i]
  return available[0] ?? 'off'
}

runCase('vocabulary: pi\'s seven levels in order, two profile kinds, four roles, exported from the package root', () => {
  assert.deepEqual([...REASONING_EFFORTS], ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
  assert.deepEqual([...MODEL_PROFILE_KINDS], ['global', 'composable'])
  assert.deepEqual([...MODEL_ROLES], ['main', 'action', 'thinking', 'compaction'])
  assert.equal(FALLBACK_REASONING_EFFORT, 'medium')
  for (const level of levels) assert.equal(isReasoningEffort(level), true, level)
  for (const other of ['none', 'Off', 'HIGH', ' high', 'high ', '', 'ultra', 0, null, undefined, ['high'], { high: 1 }]) {
    assert.equal(isReasoningEffort(other), false, json(other))
  }
  for (const kind of MODEL_PROFILE_KINDS) assert.equal(isModelProfileKind(kind), true)
  for (const other of ['Global', 'mixed', '', null, undefined, 1]) assert.equal(isModelProfileKind(other), false, json(other))
  assert.equal(shared.clampReasoningEffort, clampReasoningEffort)
  assert.equal(shared.validateModelReasoning, validateModelReasoning)
  assert.equal(shared.normalizeProfileEfforts, normalizeProfileEfforts)
  assert.equal(shared.REASONING_EFFORTS, REASONING_EFFORTS)
})

runCase('clamping follows pi\'s rule for every offered set and every requested level', () => {
  let compared = 0
  for (const offered of offeredSets()) {
    for (const requested of levels) {
      compared += 1
      assert.equal(
        clampReasoningEffort(sectionOf(offered), requested),
        piClamp(offered, requested),
        `offered=${offered.join(',')} requested=${requested}`
      )
    }
  }
  assert.equal(compared, 127 * 7)
})

runCase('clamping: worked examples (offered level kept, next higher first, then next lower)', () => {
  const table: Array<[ReasoningEffort[], ReasoningEffort, ReasoningEffort]> = [
    [['low', 'high'], 'medium', 'high'],
    [['low', 'high'], 'max', 'high'],
    [['low', 'high'], 'off', 'low'],
    [['low', 'high'], 'low', 'low'],
    [['off'], 'high', 'off'],
    [['high'], 'minimal', 'high'],
    [['off', 'max'], 'medium', 'max'],
    [['off', 'minimal'], 'xhigh', 'minimal'],
    [['off', 'low', 'medium', 'high'], 'xhigh', 'high'],
    [['off', 'low', 'medium', 'high'], 'minimal', 'low']
  ]
  for (const [offered, requested, expected] of table) {
    assert.equal(clampReasoningEffort(sectionOf(offered), requested), expected, `${offered.join(',')} ${requested}`)
  }
})

runCase('clamping depends only on which levels are offered (not on values, key order or the default)', () => {
  const random = prng(8101)
  for (const offered of offeredSets()) {
    const shuffled = [...offered].sort(() => random() - 0.5)
    const values = [null, 'x', 'ultra', 'HIGH', 4096] as const
    const other: ModelReasoning = {
      efforts: Object.fromEntries(shuffled.map((level) => [level, values[Math.floor(random() * values.length)]])),
      defaultEffort: offered[offered.length - 1]
    }
    for (const requested of levels) {
      assert.equal(clampReasoningEffort(other, requested), clampReasoningEffort(sectionOf(offered), requested))
    }
    assert.deepEqual(offeredReasoningEfforts(other), offered, 'offered levels are listed in canonical order')
  }
})

runCase('a valid section is stored unchanged, without issues', () => {
  const sections: Array<[unknown, (typeof MODEL_API_TYPES)[number]]> = [
    [{ efforts: { off: null, low: 'low', high: 'high' }, defaultEffort: 'high' }, 'openai-chat'],
    [{ efforts: { max: 'ultra' }, defaultEffort: 'max' }, 'openai-responses'],
    [{ efforts: { off: null, high: 32000 }, defaultEffort: 'off' }, 'anthropic-messages'],
    [{ efforts: { off: 'disabled', minimal: ' minimal ' }, defaultEffort: 'minimal' }, 'openai-chat'],
    [{ efforts: { off: null, high: 'high', max: 'max' }, defaultEffort: 'high', names: { max: 'Ultra', off: 'Instant' } }, 'openai-chat'],
    [{ efforts: { off: null, high: 'adaptive' }, defaultEffort: 'high', names: { high: '自适应 Adaptive' } }, 'anthropic-messages']
  ]
  for (const [section, apiType] of sections) {
    const result = validateModelReasoning(section, apiType)
    assert.deepEqual(result, { valid: true, value: section, issues: [] }, json(section))
    assert.notEqual(result.value, section, 'the stored form is a copy')
  }
  // absent input: not a reasoning model
  for (const absent of [undefined, null]) {
    assert.deepEqual(validateModelReasoning(absent, 'openai-chat'), { valid: true, value: undefined, issues: [] })
  }
})

runCase('shape rules: each invalid part is reported and dropped, the rest is kept', () => {
  // not a plain object
  for (const input of ['high', 3, true, [], [{ efforts: {} }], new Map(), new Date(0), Object.create({ efforts: { high: 'high' } })]) {
    assert.deepEqual(validateModelReasoning(input, 'openai-chat'), { valid: false, value: undefined, issues: [{ code: 'not_object' }] })
  }
  for (const efforts of [undefined, null, 'high', ['high'], Object.create({ high: 'high' })]) {
    assert.deepEqual(codes({ efforts, defaultEffort: 'high' }, 'openai-chat'), ['efforts_not_object'])
  }
  // unknown level names (pi's names only; `none` is OpenAI's value for off, not a level)
  const unknown = validateModelReasoning({ efforts: { none: 'none', High: 'high', high: 'high' }, defaultEffort: 'high' }, 'openai-chat')
  assert.deepEqual(unknown.issues, [{ code: 'unknown_level', level: 'none' }, { code: 'unknown_level', level: 'High' }])
  assert.deepEqual(unknown.value, { efforts: { high: 'high' }, defaultEffort: 'high' })
  // values
  assert.deepEqual(codes({ efforts: { low: '', medium: '  \t\n', high: 'high' }, defaultEffort: 'high' }), ['invalid_value:low', 'invalid_value:medium'])
  assert.deepEqual(codes({ efforts: { off: null, high: null }, defaultEffort: 'off' }), ['null_not_off:high'])
  for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53, true, false, {}, [], ['high']]) {
    assert.deepEqual(codes({ efforts: { off: null, high: bad }, defaultEffort: 'off' }, 'anthropic-messages'), ['invalid_value:high'], json(bad))
  }
  // a token budget is an Anthropic value only
  for (const apiType of [undefined, 'openai-chat', 'openai-responses'] as const) {
    assert.deepEqual(codes({ efforts: { off: null, high: 4096 }, defaultEffort: 'off' }, apiType), ['number_not_anthropic:high'], String(apiType))
  }
  assert.deepEqual(codes({ efforts: { off: null, high: 4096 }, defaultEffort: 'off' }, 'anthropic-messages'), [])
  // nothing usable left: no reasoning section
  for (const efforts of [{}, { none: 'none' }, { high: '' }, { low: null }]) {
    const result = validateModelReasoning({ efforts, defaultEffort: 'high' }, 'openai-chat')
    assert.equal(result.valid, false)
    assert.equal(result.value, undefined)
    assert.equal(result.issues[result.issues.length - 1]?.code, 'no_levels', json(efforts))
  }
  // members other than efforts and the default are not stored
  assert.deepEqual(
    normalizeModelReasoning({ efforts: { high: 'high' }, defaultEffort: 'high', enabled: true, budget: 4 }, 'openai-chat'),
    { efforts: { high: 'high' }, defaultEffort: 'high' }
  )
})

runCase('the default: an unreadable one clamps from medium, one that is not offered clamps from itself', () => {
  for (const offered of offeredSets()) {
    for (const stored of [undefined, null, 'none', 'HIGH', 3, ['high']]) {
      const result = validateModelReasoning({ efforts: sectionOf(offered).efforts, defaultEffort: stored }, 'openai-chat')
      assert.deepEqual(result.issues, [{ code: 'invalid_default' }])
      assert.equal(result.value?.defaultEffort, piClamp(offered, FALLBACK_REASONING_EFFORT), `${offered.join(',')} ${json(stored)}`)
    }
    for (const stored of levels) {
      const result = validateModelReasoning({ efforts: sectionOf(offered).efforts, defaultEffort: stored }, 'openai-chat')
      if (offered.includes(stored)) {
        assert.equal(result.valid, true)
        assert.equal(result.value?.defaultEffort, stored)
      } else {
        assert.deepEqual(result.issues, [{ code: 'default_not_offered', level: stored }])
        assert.equal(result.value?.defaultEffort, piClamp(offered, stored))
      }
      assert.ok(offeredReasoningEfforts(result.value as ModelReasoning).includes(result.value!.defaultEffort))
    }
  }
  // a default that names a level whose value was invalid clamps among the valid ones
  assert.deepEqual(normalizeModelReasoning({ efforts: { low: 'low', high: '' }, defaultEffort: 'high' }, 'openai-chat'), {
    efforts: { low: 'low' },
    defaultEffort: 'low'
  })
})

runCase('stored JSON cannot reach prototypes or inherited levels', () => {
  const parsed = JSON.parse('{"efforts":{"__proto__":{"high":"x"},"constructor":"y","low":"low"},"defaultEffort":"low"}')
  const result = validateModelReasoning(parsed, 'openai-chat')
  assert.deepEqual(result.value, { efforts: { low: 'low' }, defaultEffort: 'low' })
  assert.deepEqual(
    result.issues.map((issue) => issue.level),
    ['__proto__', 'constructor']
  )
  assert.equal(Object.getPrototypeOf(result.value!.efforts), Object.prototype)
  assert.equal(({} as Record<string, unknown>).high, undefined, 'Object.prototype is untouched')
  // a null-prototype record (what a safe parser produces) is accepted
  const bare = Object.assign(Object.create(null), { efforts: Object.assign(Object.create(null), { max: 'max' }), defaultEffort: 'max' })
  assert.deepEqual(normalizeModelReasoning(bare, 'openai-chat'), { efforts: { max: 'max' }, defaultEffort: 'max' })
})

runCase('display names: valid names of offered levels are kept in canonical order, every other part is reported and dropped', () => {
  const max = REASONING_LEVEL_NAME_MAX_LENGTH
  assert.equal(max, 24)
  assert.equal(shared.isReasoningLevelName, isReasoningLevelName)
  assert.equal(shared.reasoningLevelLabel, reasoningLevelLabel)
  assert.equal(shared.normalizeReasoningLevelNames, normalizeReasoningLevelNames)
  // text in any script, emoji (with their joiners: a ZWJ is a format character, so a ZWJ sequence is not a name),
  // marks that combine with a letter, inner spaces of any kind
  // private-use and unassigned code points show a glyph or a box, and whether one is unassigned depends on the engine
  for (const good of ['Ultra', 'A', 'x'.repeat(max), 'Extra High', '思考', 'mid  space', 'Ultra (beta)', 'Ultra 🚀', 'e\u0301', '\u0301e', 'Ultr\u00e1', 'ultra\u00a0pro', 'Глубокий', 'عميق', '\u0e01\u0e34', '\u0915\u093f', '🇯🇵', '👍🏽', '\ue000', 'a\u0378']) {
    assert.equal(isReasoningLevelName(good), true, json(good))
  }
  const invisible = [
    '\u200b', 'Ultra\u200b', '\u200bUltra', 'Ul\u200btra', // zero-width space (trim keeps it)
    'Ul\u200ctra', 'Ul\u200dtra', 'Ul\u2060tra', '\ufeffUltra', 'Ul\u00adtra', // joiners, word joiner, BOM, soft hyphen
    'Ultra\u200e', 'Ultra\u200f', '\u202eartlU', 'a\u202ab', 'a\u2066b\u2069', 'a\u061cb', // direction marks, overrides, isolates
    'a\u2028b', 'a\u2029b', // line and paragraph separators (trim removes them only at the ends)
    'a\ufff9b', 'a\ufffbb', // interlinear annotation marks: format characters that are not default-ignorable
    '\u3164', 'a\u3164b', '\uffa0', 'a\u115fb', 'a\u1160b', '\u2800', 'a\u2800b', '\u{1d159}', 'a\u{1d159}b', // letters and symbols drawn blank
    // default-ignorable marks: variation selectors (so "Ultra\ufe0f" cannot pass for "Ultra"), the combining grapheme
    // joiner, the Mongolian variation selectors, the Khmer inherent vowels, a tag character
    '\ufe0f', 'Ultra\ufe0f', 'Ultra\ufe0e', 'Ultra\u034f', '\u034f', '\u180b', 'a\u180bb', '\u17b4', 'a\u17b5b', 'a\u{e0041}b', 'a\u{e0100}b',
    '\u0301', '\u0301\u0302', '\u0301 \u0301', '\u20e3', // only combining marks: nothing they draw on
    '\udc00', '\ud800', 'Ultra\ud83d', '\udc00Ultra', 'a\ud800b', // half of a surrogate pair: broken text
  ]
  for (const bad of ['', ' ', ' Ultra', 'Ultra ', '\tUltra', 'x'.repeat(max + 1), 'a\nb', 'a\u0000b', 'a\u007fb', 'a\u0085b', ...invisible, 3, null, undefined, ['Ultra'], { name: 'Ultra' }]) {
    assert.equal(isReasoningLevelName(bad), false, json(bad))
  }
  // every C0, DEL and C1 character, alone and inside a name
  for (let code = 0; code <= 0x9f; code += 1) {
    if (code > 0x1f && code < 0x7f) continue
    const char = String.fromCharCode(code)
    assert.equal(isReasoningLevelName(`a${char}b`), false, `U+${code.toString(16)}`)
  }
  // a name of the longest length in code units passes; one more unit fails (a pair counts as two)
  assert.equal(isReasoningLevelName('😀'.repeat(max / 2)), true)
  assert.equal(isReasoningLevelName(`${'😀'.repeat(max / 2)}a`), false)

  const efforts = { off: null, low: 'low', high: 'high', max: 'ultra' }
  const result = validateModelReasoning(
    { efforts, defaultEffort: 'high', names: { max: 'Ultra', medium: 'Mid', bogus: 'B', low: ' Low', high: '', off: 'Instant' } },
    'openai-chat'
  )
  assert.deepEqual(result.issues, [
    { code: 'name_not_offered', level: 'medium' },
    { code: 'name_not_offered', level: 'bogus' },
    { code: 'invalid_name', level: 'low' },
    { code: 'invalid_name', level: 'high' }
  ])
  assert.equal(json(result.value?.names), json({ off: 'Instant', max: 'Ultra' }), 'canonical order, valid names only')
  assert.deepEqual(result.value?.efforts, efforts, 'the levels are not touched by names')
  // a name for a level whose value is invalid is not offered either
  assert.deepEqual(codes({ efforts: { low: '', high: 'high' }, defaultEffort: 'high', names: { low: 'Low' } }, 'openai-chat'), [
    'invalid_value:low',
    'name_not_offered:low'
  ])
  // no name left: no names member
  for (const names of [{}, { high: '' }, { medium: 'Mid' }, { high: 7 }]) {
    const value = normalizeModelReasoning({ efforts: { high: 'high' }, defaultEffort: 'high', names }, 'openai-chat')
    assert.deepEqual(value, { efforts: { high: 'high' }, defaultEffort: 'high' }, json(names))
    assert.equal(Object.prototype.hasOwnProperty.call(value, 'names'), false, json(names))
  }
  for (const names of [null, 'Ultra', ['Ultra'], 3, Object.create({ high: 'H' })]) {
    assert.deepEqual(codes({ efforts: { high: 'high' }, defaultEffort: 'high', names }, 'openai-chat'), ['names_not_object'], json(names))
  }
  // prototypes are not reached through names
  const parsed = JSON.parse('{"efforts":{"high":"high"},"defaultEffort":"high","names":{"__proto__":{"high":"x"},"high":"H"}}')
  const fromJson = validateModelReasoning(parsed, 'openai-chat')
  assert.deepEqual(fromJson.value?.names, { high: 'H' })
  assert.deepEqual(fromJson.issues, [{ code: 'name_not_offered', level: '__proto__' }])
  assert.equal(Object.getPrototypeOf(fromJson.value!.names), Object.prototype)

  // a client's read of gateway names: the same rule, against the levels it shows
  assert.deepEqual(normalizeReasoningLevelNames({ max: 'Ultra', low: 'L', high: ' x' }, ['low', 'max']), { low: 'L', max: 'Ultra' })
  for (const input of [undefined, null, 'Ultra', [], { high: 'H' }, { max: '' }]) {
    assert.equal(normalizeReasoningLevelNames(input, ['low', 'max']), undefined, json(input))
  }
  // the label: the display name, else the client's standard name
  const standard = Object.fromEntries(levels.map((level) => [level, `std-${level}`])) as Record<ReasoningEffort, string>
  for (const level of levels) {
    assert.equal(reasoningLevelLabel(undefined, level, standard), `std-${level}`)
    assert.equal(reasoningLevelLabel({}, level, standard), `std-${level}`)
    assert.equal(reasoningLevelLabel({ [level]: 'Named' }, level, standard), 'Named')
    assert.equal(reasoningLevelLabel({ [level === 'max' ? 'off' : 'max']: 'Other' }, level, standard), `std-${level}`)
  }
  assert.equal(reasoningLevelLabel(Object.create({ high: 'Inherited' }), 'high', standard), 'std-high', 'own names only')
})

/** Arbitrary JSON, biased towards reasoning-like shapes so that the interesting branches are reached. */
const arbitrary = (random: () => number, depth = 0): unknown => {
  const pick = <T>(values: readonly T[]): T => values[Math.floor(random() * values.length)]
  const roll = random()
  if (depth > 3 || roll < 0.25) {
    return pick([null, true, false, 0, -1, 1.5, 4096, 2 ** 53, '', ' ', 'high', 'none', 'ultra', 'Off', '__proto__'])
  }
  if (roll < 0.35) return Array.from({ length: Math.floor(random() * 3) }, () => arbitrary(random, depth + 1))
  const keys = [...levels, 'none', 'High', 'efforts', 'defaultEffort', 'names', 'main', 'action', 'thinking', 'compaction', 'x']
  const out: Record<string, unknown> = {}
  const count = Math.floor(random() * 6)
  for (let i = 0; i < count; i += 1) out[pick(keys)] = arbitrary(random, depth + 1)
  if (depth === 0 && random() < 0.7) {
    const efforts: Record<string, unknown> = {}
    for (const level of [...levels, 'none']) {
      if (random() < 0.4) efforts[level] = random() < 0.6 ? pick(['high', 'x', null, 4096, 'none', '']) : arbitrary(random, 3)
    }
    out.efforts = efforts
    out.defaultEffort = random() < 0.8 ? pick([...levels, 'none', 7]) : undefined
    if (random() < 0.5) {
      const names: Record<string, unknown> = {}
      for (const level of [...levels, 'none']) {
        if (random() < 0.4) names[level] = random() < 0.7 ? pick(['Ultra', ' Ultra', '', 'x'.repeat(25), 'a\tb', 4]) : arbitrary(random, 3)
      }
      out.names = random() < 0.9 ? names : arbitrary(random, 3)
    }
  }
  return out
}

runCase('arbitrary stored values never throw, never mutate the input, and repair to a fixed point', () => {
  const seed = 0x6d66_0001
  const random = prng(seed)
  let usable = 0
  let named = 0
  for (let i = 0; i < 4000; i += 1) {
    const input = arbitrary(random)
    const before = json(input)
    for (const apiType of [undefined, ...MODEL_API_TYPES]) {
      const result = validateModelReasoning(input, apiType)
      assert.equal(json(input), before, `seed ${seed} #${i}: input mutated`)
      assert.equal(result.valid, result.issues.length === 0, `seed ${seed} #${i}: valid iff no issues`)
      if (result.value === undefined) continue
      usable += 1
      const offered = offeredReasoningEfforts(result.value)
      assert.ok(offered.length > 0)
      assert.ok(offered.includes(result.value.defaultEffort), `seed ${seed} #${i}: default offered`)
      const names = result.value.names
      assert.deepEqual(Object.keys(result.value), names ? ['efforts', 'defaultEffort', 'names'] : ['efforts', 'defaultEffort'])
      assert.deepEqual(Object.keys(result.value.efforts), offered, 'canonical order')
      if (names) {
        named += 1
        const nameLevels = Object.keys(names)
        assert.ok(nameLevels.length > 0, `seed ${seed} #${i}: no empty names member`)
        assert.deepEqual(nameLevels, offered.filter((level) => nameLevels.includes(level)), `seed ${seed} #${i}: names of offered levels, canonical order`)
        for (const name of Object.values(names)) assert.ok(isReasoningLevelName(name), `seed ${seed} #${i}: ${json(name)}`)
      }
      // repair is a fixed point: the stored form is valid and stores again unchanged
      const again = validateModelReasoning(JSON.parse(json(result.value)), apiType)
      assert.deepEqual(again, { valid: true, value: result.value, issues: [] }, `seed ${seed} #${i}: fixed point`)
    }
    for (const kind of MODEL_PROFILE_KINDS) {
      const efforts = normalizeProfileEfforts(input, kind)
      assert.equal(json(input), before)
      if (efforts === undefined) continue
      assert.equal(json(normalizeProfileEfforts(JSON.parse(json(efforts)), kind)), json(efforts))
    }
  }
  assert.ok(usable > 1000, `the generator reaches usable sections (${usable})`)
  assert.ok(named > 150, `the generator reaches sections with names (${named})`)
})

runCase('profile efforts: known roles with a level each, in canonical order; a global profile keeps main only', () => {
  const stored = { compaction: 'low', main: 'high', bogus: 'max', thinking: 'none', action: 'xhigh' }
  assert.equal(json(normalizeProfileEfforts(stored, 'composable')), json({ main: 'high', action: 'xhigh', compaction: 'low' }))
  assert.deepEqual(normalizeProfileEfforts(stored, 'global'), { main: 'high' })
  assert.equal(normalizeProfileEfforts({ action: 'high' }, 'global'), undefined, 'nothing left for a global profile')
  for (const input of [undefined, null, 'high', ['high'], {}, { main: 'HIGH' }, { main: 3 }, Object.create({ main: 'high' })]) {
    assert.equal(normalizeProfileEfforts(input, 'composable'), undefined, json(input))
  }
  const full = Object.fromEntries(MODEL_ROLES.map((role, index) => [role, levels[index]]))
  assert.deepEqual(normalizeProfileEfforts(full, 'composable'), full)
  assert.deepEqual(normalizeProfileEfforts(JSON.parse('{"__proto__":"high","main":"off"}'), 'composable'), { main: 'off' })
})

runCase('the effort a call runs at: none without a section; the request (else the model default) clamped to the offered levels', () => {
  for (const requested of [undefined, ...levels]) assert.equal(effectiveReasoningEffort(undefined, requested), undefined)
  for (const offered of offeredSets()) {
    for (const defaultEffort of offered) {
      const section: ModelReasoning = { efforts: Object.fromEntries(offered.map((level) => [level, level])), defaultEffort }
      assert.equal(effectiveReasoningEffort(section, undefined), defaultEffort, json(section))
      for (const requested of levels) {
        assert.equal(effectiveReasoningEffort(section, requested), clampReasoningEffort(section, requested), `${json(section)} ${requested}`)
        assert.ok(offered.includes(effectiveReasoningEffort(section, requested) as ReasoningEffort))
      }
    }
  }
})

runCase('owned request keys per API and dialect, frozen; a model without a usable section owns none', () => {
  const expected: Record<string, string[]> = {
    'openai-chat/none': ['reasoning_effort'],
    'openai-chat/deepseek': ['thinking', 'reasoning_effort'],
    'openai-chat/kimi': ['thinking'],
    'openai-chat/glm': ['thinking'],
    'openai-chat/openrouter': ['reasoning.effort'],
    // the summary stays free: a configured one is sent instead of GyShell's
    'openai-responses': ['reasoning.effort'],
    'anthropic-messages': ['thinking', 'output_config.effort']
  }
  for (const apiType of MODEL_API_TYPES) {
    for (const dialect of MODEL_DIALECT_IDS) {
      const key = apiType === 'openai-chat' ? `${apiType}/${dialect}` : apiType
      const owned = ownedReasoningRequestKeys(apiType, dialect)
      assert.deepEqual([...owned], expected[key], key)
      assert.ok(Object.isFrozen(owned), key)
      const model = { apiType, dialect }
      const section = { efforts: { off: null, high: 'high' }, defaultEffort: 'high' }
      assert.equal(modelReasoningRequestKeys({ ...model, reasoning: section }), owned, key)
      for (const unusable of [undefined, null, 'high', { efforts: {} }, { efforts: { high: '  ' }, defaultEffort: 'high' }]) {
        assert.deepEqual([...modelReasoningRequestKeys({ ...model, reasoning: unusable })], [], `${key} ${json(unusable)}`)
      }
    }
  }
  // the dialect the base URL infers counts; a budget is usable on Anthropic only
  assert.deepEqual([...modelReasoningRequestKeys({ apiType: 'openai-chat', baseUrl: 'https://api.deepseek.com', reasoning: { efforts: { high: 'high' }, defaultEffort: 'high' } })], ['thinking', 'reasoning_effort'])
  assert.deepEqual([...modelReasoningRequestKeys({ apiType: 'openai-chat', reasoning: { efforts: { high: 4096 }, defaultEffort: 'high' } })], [])
  assert.deepEqual([...modelReasoningRequestKeys({ apiType: 'anthropic-messages', reasoning: { efforts: { high: 4096 }, defaultEffort: 'high' } })], ['thinking', 'output_config.effort'])
})

console.log('All model reasoning extreme tests passed.')
