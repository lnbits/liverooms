// Small streaming Matroska subset for browser MediaRecorder VP8/Opus output.
// Parse element boundaries; never search compressed bytes for magic markers.
const IDs = {
  ebml: 0x1a45dfa3,
  segment: 0x18538067,
  info: 0x1549a966,
  tracks: 0x1654ae6b,
  track: 0xae,
  cluster: 0x1f43b675,
  time: 0xe7,
  block: 0xa3
}
const MAX_BUFFER = 2 * 1024 * 1024
export function concat(...arrays) {
  const out = new Uint8Array(arrays.reduce((n, a) => n + a.length, 0))
  let p = 0
  for (const a of arrays) {
    out.set(a, p)
    p += a.length
  }
  return out
}
function vint(bytes, start, keep = false) {
  if (start >= bytes.length) return null
  let width = 1,
    mask = 128
  while (width <= 8 && !(bytes[start] & mask)) {
    width++
    mask >>= 1
  }
  if (width > 8) throw Error('Invalid EBML integer.')
  if (start + width > bytes.length) return null
  let value = keep ? bytes[start] : bytes[start] & (mask - 1),
    unknown = !keep && value === mask - 1
  for (let i = 1; i < width; i++) {
    value = value * 256 + bytes[start + i]
    unknown = unknown && bytes[start + i] === 255
  }
  if (!unknown && !Number.isSafeInteger(value))
    throw Error('EBML integer too large.')
  return {width, value, unknown}
}
function header(bytes, start = 0) {
  const tag = vint(bytes, start, true)
  if (!tag) return null
  if (tag.width > 4) throw Error('Invalid EBML element ID.')
  const size = vint(bytes, start + tag.width)
  if (!size) return null
  return {
    id: tag.value,
    start,
    body: start + tag.width + size.width,
    size: size.unknown ? null : size.value
  }
}
function children(bytes) {
  const out = []
  let p = 0
  while (p < bytes.length) {
    const h = header(bytes, p)
    if (!h || h.size === null || h.body + h.size > bytes.length)
      throw Error('Incomplete EBML element.')
    out.push({
      ...h,
      data: bytes.subarray(h.body, h.body + h.size),
      raw: bytes.subarray(p, h.body + h.size)
    })
    p = h.body + h.size
  }
  return out
}
function number(bytes) {
  let n = 0
  for (const b of bytes) n = n * 256 + b
  if (!Number.isSafeInteger(n)) throw Error('Invalid media timestamp.')
  return n
}
function uint(n) {
  if (!Number.isSafeInteger(n) || n < 0) throw Error('Invalid media timestamp.')
  const a = []
  do {
    a.unshift(n % 256)
    n = Math.floor(n / 256)
  } while (n)
  return Uint8Array.from(a)
}
function tagBytes(tag) {
  return uint(tag)
}
function sizeBytes(n) {
  for (let width = 1; width <= 4; width++) {
    if (n < 2 ** (7 * width) - 1) {
      const a = new Uint8Array(width)
      let v = n
      for (let i = width - 1; i >= 0; i--) {
        a[i] = v % 256
        v = Math.floor(v / 256)
      }
      a[0] |= 1 << (8 - width)
      return a
    }
  }
  throw Error('Media element too large.')
}
export function element(tag, data) {
  return concat(tagBytes(tag), sizeBytes(data.length), data)
}
export function cluster(timestamp, block) {
  return element(
    IDs.cluster,
    concat(element(IDs.time, uint(timestamp)), element(IDs.block, block))
  )
}

export class WebMReader {
  constructor(onInit, onBlock) {
    this.onInit = onInit
    this.onBlock = onBlock
    this.pending = new Uint8Array()
    this.prefix = []
    this.tracks = new Map()
    this.inCluster = false
    this.clusterRemaining = null
    this.timestamp = 0
    this.segment = false
    this.initialized = false
  }
  feed(bytes) {
    if (bytes.length + this.pending.length > MAX_BUFFER)
      throw Error('Media parser buffer full.')
    this.pending = concat(this.pending, bytes)
    let pos = 0
    while (pos < this.pending.length) {
      const h = header(this.pending, pos)
      if (!h) break
      if (h.id === IDs.segment) {
        if (this.segment) throw Error('Unexpected media restart.')
        this.segment = true
        this.prefix.push(
          concat(
            tagBytes(IDs.segment),
            Uint8Array.of(1, 255, 255, 255, 255, 255, 255, 255)
          )
        )
        pos = h.body
        continue
      }
      if (h.id === IDs.cluster) {
        if (!this.initialized) throw Error('Missing media initialization.')
        this.inCluster = true
        this.clusterRemaining = h.size
        this.timestamp = 0
        pos = h.body
        continue
      }
      if (h.size === null || h.size > MAX_BUFFER)
        throw Error('Unsupported media element size.')
      if (h.body + h.size > this.pending.length) break
      const data = this.pending.subarray(h.body, h.body + h.size),
        raw = this.pending.subarray(pos, h.body + h.size)
      if (this.inCluster) {
        if (h.id === IDs.time) this.timestamp = number(data)
        else if (h.id === IDs.block) this.readBlock(data)
        else if (![0xec, 0xa7, 0xab].includes(h.id))
          throw Error('Unsupported WebM cluster element.')
        if (this.clusterRemaining !== null) {
          this.clusterRemaining -= raw.length
          if (this.clusterRemaining < 0) throw Error('Invalid cluster length.')
          if (this.clusterRemaining === 0) this.inCluster = false
        }
      } else if ([IDs.ebml, IDs.info, IDs.tracks].includes(h.id)) {
        if (this.initialized) throw Error('Unexpected media header.')
        if (h.id === IDs.info) {
          for (const c of children(data)) {
            if (c.id === 0x2ad7b1 && number(c.data) !== 1000000)
              throw Error('Only millisecond WebM timestamps are supported.')
          }
        }
        if (h.id === IDs.tracks) {
          this.readTracks(data)
          this.trackBytes = raw.slice()
          this.initialized = true
          this.onInit(this.init(false), [...this.tracks.values()])
        } else this.prefix.push(raw.slice())
      } else if (![0xec, 0x114d9b74].includes(h.id))
        throw Error('Unsupported WebM element.')
      pos = h.body + h.size
    }
    this.pending = this.pending.slice(pos)
  }
  init(muted = false) {
    if (!this.trackBytes) return null
    if (!muted) return concat(...this.prefix, this.trackBytes)
    const h = header(this.trackBytes),
      entries = children(this.trackBytes.subarray(h.body))
    const video = entries.filter(
      e =>
        e.id === IDs.track &&
        children(e.data).some(c => c.id === 0x83 && number(c.data) === 1)
    )
    return video.length
      ? concat(
          ...this.prefix,
          element(IDs.tracks, concat(...video.map(e => e.raw)))
        )
      : null
  }
  readTracks(bytes) {
    for (const entry of children(bytes)) {
      if (entry.id !== IDs.track) throw Error('Invalid WebM tracks.')
      const fields = children(entry.data),
        get = id => fields.find(f => f.id === id)?.data
      const track = number(get(0xd7) || []),
        type = number(get(0x83) || []),
        codec = new TextDecoder().decode(get(0x86))
      if (
        track < 1 ||
        track > 126 ||
        this.tracks.has(track) ||
        !(
          (type === 1 && codec === 'V_VP8') ||
          (type === 2 && codec === 'A_OPUS')
        )
      )
        throw Error('Only VP8 video and Opus audio are supported.')
      if ([...this.tracks.values()].some(t => t.type === type))
        throw Error('Duplicate media track type.')
      this.tracks.set(track, {track, type, codec})
    }
    if (!this.tracks.size || this.tracks.size > 2)
      throw Error('Invalid media track count.')
  }
  readBlock(bytes) {
    const track = vint(bytes, 0)
    if (!track || bytes.length < track.width + 3)
      throw Error('Invalid media block.')
    const definition = this.tracks.get(track.value)
    if (!definition) throw Error('Unknown media track.')
    const offset = new DataView(
      bytes.buffer,
      bytes.byteOffset + track.width,
      2
    ).getInt16(0)
    const flags = bytes[track.width + 2]
    if (flags & 6) throw Error('Laced blocks are unsupported.')
    if (this.timestamp + offset < 0) throw Error('Invalid media time.')
    this.onBlock({
      bytes: bytes.slice(),
      timestamp: this.timestamp,
      absolute: this.timestamp + offset,
      type: definition.type,
      keyframe: definition.type === 2 || Boolean(flags & 128)
    })
  }
}

// Normalize the first block's absolute time, including its signed offset inside
// a cluster. Late subscribers may begin at a keyframe halfway through a cluster.
export class Timeline {
  constructor() {
    this.base = null
  }
  block({timestamp, bytes}) {
    const track = vint(bytes, 0)
    if (!track || bytes.length < track.width + 3)
      throw Error('Invalid media block.')
    const absolute =
      timestamp +
      new DataView(bytes.buffer, bytes.byteOffset + track.width, 2).getInt16(0)
    if (this.base === null) this.base = absolute
    const normalized = bytes.slice()
    normalized[track.width] = 0
    normalized[track.width + 1] = 0
    return cluster(Math.max(0, absolute - this.base), normalized)
  }
}
