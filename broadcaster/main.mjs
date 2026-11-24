import {spawn} from 'node:child_process'
import {mkdir} from 'node:fs/promises'
import {fileURLToPath} from 'node:url'
import path from 'node:path'
import {Hub} from './hub.mjs'
import {BackendQueue} from './backend.mjs'
import {setTimeout as delay} from 'node:timers/promises'
import {DEFAULT_RELAYS} from '../src/domain.js'

if (Number(process.versions.node.split('.')[0]) < 22)
  throw Error('Node 22 or later is required.')
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const base = new URL(
  process.env.LIVEROOMS_LNBITS_URL || 'http://127.0.0.1:5000'
)
if (
  base.protocol !== 'https:' &&
  !['localhost', '127.0.0.1', '[::1]'].includes(base.hostname)
)
  throw Error('Use HTTPS for remote LNbits.')
if (base.username || base.password || base.search || base.hash)
  throw Error('Use an LNbits origin without credentials.')
const audienceLimit = Number(process.env.LIVEROOMS_AUDIENCE_LIMIT || 2)
if (!Number.isInteger(audienceLimit) || audienceLimit < 1 || audienceLimit > 64)
  throw Error('Audience limit must be 1–64.')
const relays = process.env.LIVEROOMS_RELAYS
  ? JSON.parse(process.env.LIVEROOMS_RELAYS)
  : DEFAULT_RELAYS
await mkdir(path.join(root, '.runtime'), {recursive: true, mode: 0o700})
const binary =
  process.env.LIVEROOMS_TRANSPORT ||
  path.join(root, 'transport/target/release/liverooms-transport')
const key =
  process.env.LIVEROOMS_KEY_FILE || path.join(root, '.runtime/endpoint.key')
const native = spawn(binary, [key, ...relays], {
  stdio: ['pipe', 'pipe', 'inherit']
})
let hub,
  buffer = Buffer.alloc(0),
  stopped = false,
  refreshing = false
const chains = new Map(),
  pendingBytes = new Map(),
  open = new Set()
const backend = new BackendQueue()
function ipc(header, payload = Buffer.alloc(0)) {
  const json = Buffer.from(JSON.stringify(header)),
    out = Buffer.alloc(8 + json.length + payload.length)
  out.writeUInt32BE(out.length - 4, 0)
  out.writeUInt32BE(json.length, 4)
  out.set(json, 8)
  out.set(payload, 8 + json.length)
  if (
    native.stdin.destroyed ||
    native.stdin.writableLength + out.length > 8 * 1024 * 1024
  )
    return false
  native.stdin.write(out)
  return true
}
async function api(auth, route, extra) {
  return backend.run(() => verify(auth, route, extra), route === 'policy')
}
async function verify(auth, route, extra) {
  const signal = AbortSignal.timeout(3000)
  for (let attempt = 0; attempt < 3; attempt++) {
    const response = await fetch(
      new URL(
        `/api/v1/ext/liverooms/room/${encodeURIComponent(auth.room_id)}/${route}`,
        base
      ),
      {
        method: 'POST',
        headers: {'content-type': 'application/json'},
        body: JSON.stringify({...auth, ...extra}),
        signal,
        redirect: 'error'
      }
    )
    const body = await response.json()
    if (
      response.status === 400 &&
      attempt < 2 &&
      body.detail ===
        "WASM extension 'liverooms' has too many active invocations."
    ) {
      // Core rejected before execution. Never retry an uncertain mutation.
      await delay(100, undefined, {signal})
      continue
    }
    if (!response.ok)
      throw Error(`LNbits ${route} returned HTTP ${response.status}.`)
    if (body.ok !== true) throw Error(`Room operation rejected (${route}).`)
    return body.data
  }
  throw Error('LNbits verification unavailable.')
}
native.stdout.on('data', chunk => {
  buffer = Buffer.concat([buffer, chunk])
  if (buffer.length > 4 * 1024 * 1024) {
    stop()
    return
  }
  while (buffer.length >= 4) {
    const size = buffer.readUInt32BE(0)
    if (size > 1024 * 1024 + 8192 || size < 6) {
      stop()
      return
    }
    if (buffer.length < size + 4) break
    const packet = buffer.subarray(4, 4 + size)
    buffer = buffer.subarray(4 + size)
    const length = packet.readUInt32BE(0)
    if (length > 8192 || length + 4 > packet.length) {
      stop()
      return
    }
    let h
    try {
      h = JSON.parse(packet.subarray(4, 4 + length).toString())
    } catch (_) {
      stop()
      return
    }
    if (h.event === 'ready') {
      hub = new Hub({
        endpoint: h.endpoint,
        api,
        send: (id, bytes) => ipc({event: 'send', connection: id}, bytes),
        close: id => ipc({event: 'close', connection: id}),
        audienceLimit,
        report: message => {
          if (process.env.LIVEROOMS_DEBUG === '1')
            console.warn('Room:', message)
        }
      })
      console.log(
        JSON.stringify({
          endpoint: h.endpoint,
          relay: h.relay,
          audience_limit: audienceLimit,
          lnbits: base.origin
        })
      )
      continue
    }
    if (h.event === 'open') {
      open.add(h.connection)
      continue
    }
    if (h.event === 'metrics') {
      if (process.env.LIVEROOMS_DEBUG === '1')
        console.log('Iroh:', JSON.stringify(h))
      continue
    }
    if (h.event === 'closed') {
      if (process.env.LIVEROOMS_DEBUG === '1')
        console.warn('Transport:', h.reason || 'closed')
      open.delete(h.connection)
      hub?.disconnect(h.connection)
      chains.delete(h.connection)
      pendingBytes.delete(h.connection)
      continue
    }
    if (h.event !== 'frame' || !hub || !open.has(h.connection)) continue
    const bytes = Uint8Array.from(packet.subarray(4 + length)),
      pending = (pendingBytes.get(h.connection) || 0) + bytes.length
    if (pending > 2 * 1024 * 1024) {
      hub.disconnect(h.connection)
      continue
    }
    pendingBytes.set(h.connection, pending)
    const previous = chains.get(h.connection) || Promise.resolve()
    const next = previous
      .then(() =>
        open.has(h.connection) ? hub.receive(h.connection, bytes) : undefined
      )
      .finally(() => {
        if (open.has(h.connection))
          pendingBytes.set(
            h.connection,
            Math.max(0, (pendingBytes.get(h.connection) || 0) - bytes.length)
          )
      })
    chains.set(
      h.connection,
      next.catch(() => hub.disconnect(h.connection))
    )
  }
})
const poll = setInterval(async () => {
  if (!hub || refreshing || stopped) return
  refreshing = true
  try {
    await hub.refresh()
  } finally {
    refreshing = false
  }
}, 1500)
native.on('error', () => {
  console.error('Iroh transport could not start. Run make build-transport.')
  stop()
  process.exitCode = 1
})
native.on('exit', code => {
  stop()
  process.exitCode = code || 0
})
process.on('SIGINT', stop)
process.on('SIGTERM', stop)
function stop() {
  if (stopped) return
  stopped = true
  clearInterval(poll)
  backend.close()
  hub?.stop()
  native.stdin.end()
  native.kill('SIGTERM')
}
