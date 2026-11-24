import {concat, element} from '../src/webm.js'
const str = s => new TextEncoder().encode(s)
export const track = (n, type, codec) =>
  element(
    0xae,
    concat(
      element(0xd7, Uint8Array.of(n)),
      element(0x83, Uint8Array.of(type)),
      element(0x86, str(codec))
    )
  )
export const initialization = () =>
  concat(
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
    element(0x1549a966, element(0x2ad7b1, Uint8Array.of(15, 66, 64))),
    element(0x1654ae6b, concat(track(1, 1, 'V_VP8'), track(2, 2, 'A_OPUS')))
  )
export const block = (track, key = true) =>
  Uint8Array.of(128 + track, 0, 0, key ? 128 : 0, 1, 2, 3, 4)
