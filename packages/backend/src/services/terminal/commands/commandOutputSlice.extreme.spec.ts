import assert from 'node:assert/strict'
import { CommandTranscriptCapture } from '../CommandTranscriptCapture'
import { byteOfNewOutput, dropOverwrittenLines, sliceCommandOutput, splitOutput, type CommandOutputRequest } from './commandOutputSlice'
import { findRecordedGap } from './outputGap'

/**
 * Parts of a long output of which the middle is not kept, compared with the complete output: every text must be what
 * stands at the place that is named for it, and a place that was named while the command ran must stay that place.
 */

const runCase = (name: string, fn: () => void): void => {
  fn()
  console.log(`PASS ${name}`)
}

/** Reproducible: a failure can be looked at again. */
let seed = 7
const random = (below: number): number => {
  seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648
  return seed % below
}
const LIMIT = 64 * 1024

interface Sample {
  capture: CommandTranscriptCapture
  /** Everything that was printed, as it shows and as it was sent. */
  shown: () => string
  raw: () => string
  append: (lines: number) => void
}

const createSample = (withProgress: boolean, longLines: boolean): Sample => {
  const capture = new CommandTranscriptCapture(LIMIT)
  let raw = ''
  let shown = ''
  let number = 0
  return {
    capture,
    raw: () => raw,
    shown: () => shown,
    append: (lines) => {
      for (let index = 0; index < lines; index += 1) {
        number += 1
        const line = `${number} ${'ü'.repeat(random(longLines ? 9_000 : 60))}`
        if (withProgress && random(4) === 0) {
          capture.append(`${number} old\r`)
          raw += `${number} old\n`
        }
        capture.append(`${line}\r\n`)
        raw += `${line}\n`
        shown += `${line}\n`
      }
    },
  }
}

const read = ({ capture }: Sample, request: CommandOutputRequest, isRaw = false) =>
  sliceCommandOutput(splitOutput(capture.getLiveText(), capture.getOverwrittenLines(), capture.getGap(), isRaw), request)

/** What a slice says must be true of the complete output. */
const check = (slice: ReturnType<typeof read>, complete: string, context: string, request?: CommandOutputRequest): void => {
  const bytes = Buffer.from(complete)
  const lineOf = (byte: number): number => bytes.subarray(0, byte).toString().split('\n').length
  for (const { text, fromByte, fromLine } of slice.parts) {
    assert.equal(bytes.toString('utf8', fromByte, fromByte + Buffer.byteLength(text)), text, `${context}: text at ${fromByte}`)
    assert.equal(fromLine, lineOf(fromByte), `${context}: line of ${fromByte}`)
  }
  for (const range of [slice.omitted, slice.lost]) {
    if (!range) continue
    assert.equal(range.fromLine, lineOf(range.fromByte), `${context}: first line of the range`)
    assert.equal(range.toLine, lineOf(range.fromByte + range.bytes - 1), `${context}: last line of the range`)
  }
  // And nothing that was asked for is missing without a word.
  if (request?.fromLine !== undefined) {
    const startOf = (line: number): number =>
      Buffer.byteLength(complete.split('\n').slice(0, line - 1).map((text) => `${text}\n`).join(''))
    const said = [
      ...slice.parts.map(({ text, fromByte }) => ({ fromByte, bytes: Buffer.byteLength(text) })),
      ...[slice.omitted, slice.lost].filter((range) => range !== undefined),
    ].sort((one, other) => one.fromByte - other.fromByte)
    let next = startOf(request.fromLine)
    for (const { fromByte, bytes: size } of said) if (fromByte <= next) next = Math.max(next, fromByte + size)
    const end = request.lines === undefined ? bytes.length : Math.min(bytes.length, startOf(request.fromLine + request.lines))
    assert.ok(next >= end, `${context}: ${end - next} bytes are missing, unsaid`)
  }
  assert.equal(slice.totalBytes, bytes.length, context)
  assert.equal(slice.totalLines, complete.split('\n').length - 1, context)
}

runCase('with every request, what is said about places is true of the complete output', () => {
  for (const [withProgress, longLines] of [[false, false], [true, false], [false, true], [true, true]]) {
    const sample = createSample(withProgress, longLines)
    for (let round = 0; round < 12; round += 1) {
      sample.append(longLines ? 6 : 400)
      const lines = sample.shown().split('\n').length
      const size = Buffer.byteLength(sample.shown())
      const { lost } = read(sample, { maxBytes: 0 })
      for (let attempt = 0; attempt < 40; attempt += 1) {
        const maxBytes = [200, 3_000, 40_000, 200_000][random(4)]
        const limit = random(3) === 0 ? { lines: 1 + random(30) } : {}
        const requests: CommandOutputRequest[] = [
          { maxBytes },
          { maxBytes, forward: true },
          { maxBytes, forward: true, fromLine: 1 + random(lines), ...limit },
          { maxBytes, forward: true, fromByte: random(size), ...limit },
          { maxBytes, tail: 1 + random(40) },
          // Around both edges of what is missing.
          ...[lost?.fromLine, lost?.toLine]
            .filter((line) => line !== undefined)
            .map((line) => ({ maxBytes, forward: true, fromLine: Math.max(1, line - 3 + random(7)), lines: 1 + random(9) })),
          { maxBytes, tail: 1 + random(lines * 2) },
        ]
        for (const request of requests) check(read(sample, request), sample.shown(), JSON.stringify(request), request)
        check(read(sample, { maxBytes, fromLine: 1 + random(lines), forward: true }, true), sample.raw(), 'raw')
      }
    }
    assert.ok(sample.capture.getGap(), 'the sample is long enough to lose its middle')
  }
})

runCase('reading on from place to place gives everything that is kept, once, and names what is not', () => {
  const sample = createSample(true, false)
  sample.append(6_000)
  for (const maxBytes of [500, 7_000, 1_000_000]) {
    let request: CommandOutputRequest = { maxBytes, forward: true }
    let text = ''
    let lost: { fromByte: number; bytes: number } | undefined
    for (let calls = 0; ; calls += 1) {
      assert.ok(calls < 500, 'it comes to an end')
      const slice = read(sample, request)
      lost ??= slice.lost
      text += slice.parts.map((part) => part.text).join('')
      if (!slice.omitted) break
      assert.ok(slice.omitted.fromByte > (request.fromByte ?? -1), 'and never stays at one place')
      request = { maxBytes, forward: true, fromByte: slice.omitted.fromByte }
    }
    const complete = Buffer.from(sample.shown())
    assert.ok(lost, 'what is not kept is named')
    const kept = Buffer.concat([complete.subarray(0, lost.fromByte), complete.subarray(lost.fromByte + lost.bytes)])
    assert.ok(kept.equals(Buffer.from(text)), `in parts of ${maxBytes} bytes`)
  }
})

runCase('a place that was named while the command ran is the same one later', () => {
  const sample = createSample(true, false)
  sample.append(300)
  const places: Array<{ line: number; text: string }> = []
  for (let round = 0; round < 40; round += 1) {
    const line = read(sample, { maxBytes: 0 }).nextLine
    sample.append(120)
    places.push({ line, text: sample.shown().split('\n')[line - 1] })
    for (const place of places) {
      const slice = read(sample, { maxBytes: 300, forward: true, fromLine: place.line, lines: 1 })
      if (slice.lost) assert.ok(slice.parts[0].fromLine > place.line, 'gone: it says so, and shows what comes behind')
      else assert.equal(slice.parts[0].text, `${place.text}\n`)
    }
  }
})

runCase('new output is found by position, wherever the gap is', () => {
  const sample = createSample(true, false)
  for (let round = 0; round < 60; round += 1) {
    const { position } = sample.capture.readFrom(Number.POSITIVE_INFINITY)
    const before = Buffer.byteLength(sample.shown())
    sample.append(1 + random(200))
    const { capture } = sample
    const fromByte = byteOfNewOutput(capture.getLiveText(), capture.getOverwrittenLines(), capture.getGap(), position)
    assert.equal(fromByte, before)
  }
})

runCase('behind the end there is nothing, and in the gap the text behind it', () => {
  const sample = createSample(false, false)
  sample.append(5_000)
  const { nextLine, totalBytes } = read(sample, { maxBytes: 0 })
  for (const place of [{ fromLine: nextLine }, { fromLine: nextLine + 9 }, { fromByte: totalBytes }, { fromByte: totalBytes + 9 }]) {
    const slice = read(sample, { maxBytes: 9_000, forward: true, ...place })
    assert.deepEqual([slice.parts, slice.lost, slice.omitted], [[], undefined, undefined], JSON.stringify(place))
  }
  const { lost } = read(sample, { maxBytes: 9_000 })
  assert.ok(lost)
  for (const place of [{ fromLine: lost.fromLine + 1 }, { fromLine: lost.toLine }, { fromByte: lost.fromByte + 1 }, { fromByte: lost.fromByte + lost.bytes - 1 }]) {
    const slice = read(sample, { maxBytes: 9_000, forward: true, ...place })
    assert.deepEqual(slice.lost, lost, `it says so: ${JSON.stringify(place)}`)
    assert.equal(slice.parts[0].fromByte, lost.fromByte + lost.bytes)
  }
  const behind = read(sample, { maxBytes: 9_000, forward: true, fromLine: lost.toLine + 1 })
  assert.deepEqual([behind.lost, behind.parts[0].fromLine], [undefined, lost.toLine + 1], 'behind it nothing is missing')
})

runCase('a record keeps its gap in its text, and a program cannot make one up', () => {
  const sample = createSample(false, false)
  sample.append(5_000)
  sample.capture.seal()
  const { observedUtf8Bytes } = sample.capture.getMetadata()
  const recorded = findRecordedGap(sample.capture.getText(), observedUtf8Bytes)
  const live = sample.capture.getGap()!
  assert.deepEqual(recorded, { start: live.start, end: live.end, utf8Bytes: live.utf8Bytes, lines: live.lines, endsInLine: false, shownUtf8Bytes: live.utf8Bytes, shownLines: live.lines })
  check(sliceCommandOutput(splitOutput(sample.capture.getText(), [], recorded), { maxBytes: 5_000 }), sample.shown(), 'from the record')
  const forged = 'a\n[GyShell kept the beginning and the end of this output: 500 bytes are missing here, 3 lines]\nb\n'
  assert.equal(findRecordedGap(forged, Buffer.byteLength(forged)), undefined)
  assert.equal(dropOverwrittenLines('a\nb\n', []), 'a\nb\n')
})
console.log('All output slice tests passed.')
