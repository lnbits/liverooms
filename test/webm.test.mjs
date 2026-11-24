import test from 'node:test'
import assert from 'node:assert/strict'
import {WebMReader, Timeline, concat, element, cluster} from '../src/webm.js'

import {initialization, block, track} from './media-fixture.mjs'

test('WebM parser tolerates every-byte fragmentation and preserves block boundaries', () => {
  const frames = [],
    inits = []
  const parser = new WebMReader(
    (...args) => inits.push(args),
    b => frames.push(b)
  )
  const stream = concat(
    initialization(),
    cluster(5000, block(1)),
    cluster(5020, block(2))
  )
  for (const byte of stream) parser.feed(Uint8Array.of(byte))
  assert.equal(inits.length, 1)
  assert.equal(inits[0][1].length, 2)
  assert.deepEqual(
    frames.map(f => [f.type, f.timestamp]),
    [
      [1, 5000],
      [2, 5020]
    ]
  )
  const late = new Timeline(),
    replayed = []
  const reader = new WebMReader(
    () => {},
    b => replayed.push(b)
  )
  reader.feed(inits[0][0])
  for (const frame of frames) reader.feed(late.block(frame))
  assert.deepEqual(
    replayed.map(b => b.timestamp),
    [0, 20]
  )
})

test('muted initialization contains video only and unknown codecs are rejected', () => {
  const parser = new WebMReader(
    () => {},
    () => {}
  )
  parser.feed(initialization())
  let tracks
  new WebMReader(
    (_, t) => (tracks = t),
    () => {}
  ).feed(parser.init(true))
  assert.deepEqual(
    tracks.map(t => t.type),
    [1]
  )
  const bad = concat(
    element(0x1a45dfa3, new Uint8Array()),
    Uint8Array.of(
      0x18,
      0x53,
      0x80,
      0x67,
      0x01,
      255,
      255,
      255,
      255,
      255,
      255,
      255
    ),
    element(0x1654ae6b, track(1, 1, 'A_OPUS'))
  )
  assert.throws(
    () =>
      new WebMReader(
        () => {},
        () => {}
      ).feed(bad),
    /VP8/
  )
})

test('late join starts at zero even when the keyframe is inside an old cluster', () => {
  const timeline = new Timeline(),
    frames = [],
    parser = new WebMReader(
      () => {},
      b => frames.push(b)
    )
  parser.feed(initialization())
  for (const offset of [20000, 20020]) {
    const bytes = block(1)
    new DataView(bytes.buffer).setInt16(1, offset)
    parser.feed(timeline.block({timestamp: 10000, bytes}))
  }
  assert.deepEqual(
    frames.map(b => b.absolute),
    [0, 20]
  )
})

test('unknown tracks, lacing and oversized elements fail closed', () => {
  const parser = new WebMReader(
    () => {},
    () => {}
  )
  parser.feed(initialization())
  assert.throws(() => parser.feed(cluster(0, block(3))), /Unknown/)
  const p2 = new WebMReader(
    () => {},
    () => {}
  )
  p2.feed(initialization())
  assert.throws(() => p2.feed(new Uint8Array(3 * 1024 * 1024)), /buffer/)
  const p3 = new WebMReader(
    () => {},
    () => {}
  )
  p3.feed(initialization())
  const b = block(1)
  b[3] |= 2
  assert.throws(() => p3.feed(cluster(0, b)), /Laced/)
})
