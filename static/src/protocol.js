export const MAX_FRAME = 1024 * 1024
export const ALPN = 'lnbits/liverooms/1'
const encoder = new TextEncoder(),
  decoder = new TextDecoder('utf-8', {fatal: true})
export function encodeFrame(header, payload = new Uint8Array()) {
  const json = encoder.encode(JSON.stringify(header))
  if (json.length > 8192 || payload.length + json.length + 4 > MAX_FRAME)
    throw Error('Frame too large.')
  const out = new Uint8Array(4 + json.length + payload.length)
  new DataView(out.buffer).setUint32(0, json.length)
  out.set(json, 4)
  out.set(payload, 4 + json.length)
  return out
}
export function decodeFrame(bytes) {
  if (
    !(bytes instanceof Uint8Array) ||
    bytes.length < 6 ||
    bytes.length > MAX_FRAME
  )
    throw Error('Invalid frame.')
  const size = new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0)
  if (size > 8192 || size + 4 > bytes.length)
    throw Error('Invalid frame header.')
  const header = JSON.parse(decoder.decode(bytes.subarray(4, size + 4)))
  if (!header || typeof header !== 'object' || Array.isArray(header))
    throw Error('Invalid frame header.')
  return {header, payload: bytes.subarray(size + 4)}
}
export function credentials(room, session, token) {
  return {room_id: room, session_id: session, token}
}

export class RateLimit {
  constructor(count, periodMs, now = () => Date.now()) {
    this.count = count
    this.periodMs = periodMs
    this.now = now
    this.times = []
  }
  take() {
    const now = this.now()
    this.times = this.times.filter(t => now - t < this.periodMs)
    if (this.times.length >= this.count) return false
    this.times.push(now)
    return true
  }
}
