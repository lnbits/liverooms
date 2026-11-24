import {randomUUID} from 'node:crypto'
import {encodeFrame, decodeFrame, RateLimit} from '../src/protocol.js'
import {WebMReader} from '../src/webm.js'

const EMOJI = new Set(['❤️', '⚡', '👏', '🔥', '😂', '👍'])
const cleanText = (v, max) =>
  typeof v === 'string' &&
  v.trim() &&
  v.length <= max &&
  !/[\u0000-\u001f]/.test(v)

// Application broadcaster. The native transport only moves authenticated Iroh
// connections; all admission, moderation and fanout decisions happen here.
export class Hub {
  constructor({
    endpoint,
    api,
    send,
    close,
    now = () => Date.now(),
    audienceLimit = 2,
    report = () => {}
  }) {
    this.endpoint = endpoint
    this.api = api
    this.send = send
    this.closeTransport = close
    this.now = now
    this.audienceLimit = audienceLimit
    this.report = report
    this.clients = new Map()
    this.rooms = new Map()
    this.pending = new Set()
    this.running = true
  }
  async receive(connection, bytes) {
    try {
      const {header: h, payload} = decodeFrame(bytes)
      let c = this.clients.get(connection)
      if (!c) {
        if (
          h.type !== 'hello' ||
          payload.length ||
          this.pending.has(connection)
        )
          throw Error('Authenticate first.')
        this.pending.add(connection)
        try {
          await this.join(connection, h)
        } finally {
          this.pending.delete(connection)
        }
        return
      }
      // Freeze fanout while a host decision is being committed. Ordinary media
      // arriving during that short interval is dropped, not treated as abuse.
      if (c.room.suspended) return
      if (h.type === 'media') {
        if (
          !this.live(c) ||
          !['host', 'speaker'].includes(c.session.role) ||
          !['av', 'screen'].includes(h.channel) ||
          !c.mediaRate.take()
        )
          throw Error('Publishing is not authorized.')
        if (h.channel === 'screen' && c.session.role !== 'host')
          throw Error('Only the host can share a screen.')
        if (!payload.length) throw Error('Empty media.')
        c.bytes += payload.length
        if (this.now() - c.bytesAt >= 1000) {
          c.bytesAt = this.now()
          c.bytes = payload.length
        }
        if (c.bytes > 1024 * 1024) throw Error('Publishing rate exceeded.')
        let stream = c.streams.get(h.channel)
        if (!stream) {
          stream = this.createStream(c, h.channel)
          c.streams.set(h.channel, stream)
        }
        stream.reader.feed(payload)
        return
      }
      if (payload.length || !c.controlRate.take())
        throw Error('Control rate exceeded.')
      if (h.type === 'ping') {
        this.deliver(c, {type: 'pong'})
        return
      }
      if (h.type === 'leave') {
        this.disconnect(connection)
        return
      }
      if (!this.live(c)) throw Error('Room is not live.')
      if (h.type === 'media-stop') {
        this.stopStream(c, h.channel)
        return
      }
      if (h.type === 'chat') {
        if (!cleanText(h.text, 500) || !c.chatRate.take())
          throw Error('Chat limit exceeded.')
        if (typeof h.id !== 'string' || !/^[\w-]{8,80}$/.test(h.id))
          throw Error('Invalid message ID.')
        const key = c.session.id + ':' + h.id
        if (c.room.messages.some(m => m.id === key)) return
        this.addMessage(c.room, {
          id: key,
          name: c.session.name,
          session_id: c.session.id,
          text: h.text.trim(),
          timestamp: Math.floor(this.now() / 1000),
          highlighted: false
        })
        return
      }
      if (h.type === 'reaction') {
        if (!EMOJI.has(h.emoji) || !c.reactionRate.take())
          throw Error('Reaction limit exceeded.')
        this.broadcast(c.room, {
          type: 'reaction',
          name: c.session.name,
          emoji: h.emoji
        })
        return
      }
      if (h.type === 'speak') {
        const s = await this.api(c.auth, 'request-speak', {})
        if (!this.clients.has(connection)) return
        c.session = s
        this.presence(c.room)
        return
      }
      if (h.type === 'highlight') {
        const m = await this.api(c.auth, 'highlight', {
          purchase_id: h.purchase_id
        })
        if (!this.clients.has(connection)) return
        this.addMessage(c.room, m)
        return
      }
      if (h.type === 'moderate') {
        if (c.session.role !== 'host' || c.room.suspended)
          throw Error('Host command denied.')
        c.room.suspended = true
        try {
          const result = await this.api(c.auth, 'moderate', {
            action: h.action,
            target: h.target
          })
          if (result.room?.status === 'ended') {
            for (const other of [...c.room.clients.values()])
              this.disconnect(other.id, 'Room ended.')
            return
          }
          const target = c.room.clients.get(h.target)
          if (target) {
            target.session = result.session
            for (const channel of [...target.streams.keys()])
              this.stopStream(target, channel)
            if (target.session.revoked)
              this.disconnect(target.id, 'Removed by the host.')
            else this.deliver(target, {type: 'rights', session: target.session})
          }
          this.deliver(c, {
            type: 'command-result',
            action: h.action,
            target: h.target
          })
        } finally {
          c.room.suspended = false
          this.presence(c.room)
        }
        return
      }
      if (h.type === 'delete') {
        if (c.session.role !== 'host') throw Error('Host command denied.')
        const message = c.room.messages.find(m => m.id === h.id)
        if (!message) return
        if (message.highlighted)
          await this.api(c.auth, 'highlight/delete', {purchase_id: h.id})
        c.room.messages = c.room.messages.filter(m => m.id !== h.id)
        this.broadcast(c.room, {type: 'delete', id: h.id})
        return
      }
      throw Error('Unknown command.')
    } catch (error) {
      this.report(
        error instanceof SyntaxError ? 'Malformed frame.' : error.message
      )
      // Do not echo backend errors or credentials. Publishing violations close
      // the actual transport, including its receive access.
      this.disconnect(
        connection,
        'Request rejected. Check admission, rights or rate limits.'
      )
    }
  }
  async join(connection, h) {
    if (this.clients.size + this.pending.size > 256)
      throw Error('Broadcaster full.')
    const auth = {room_id: h.room_id, session_id: h.session_id, token: h.token}
    if (
      !Object.values(auth).every(
        v => typeof v === 'string' && /^[A-Za-z0-9_-]{8,160}$/.test(v)
      )
    )
      throw Error('Invalid identity.')
    const result = await this.api(auth, 'authorize', {})
    if (
      !this.running ||
      !this.pending.has(connection) ||
      result.room.broadcaster_id !== this.endpoint ||
      result.session.revoked ||
      !result.session.admitted
    )
      throw Error('Not admitted.')
    let room = this.rooms.get(result.room.id)
    if (!room) {
      const messages = await this.api(auth, 'highlights', {})
      if (!this.pending.has(connection)) throw Error('Connection closed.')
      room = this.rooms.get(result.room.id)
      if (!room) {
        room = {
          config: result.room,
          clients: new Map(),
          messages: messages.slice(-100),
          suspended: false
        }
        this.rooms.set(result.room.id, room)
      }
    }
    if (room.clients.has(result.session.id))
      this.disconnect(
        room.clients.get(result.session.id).id,
        'Reconnected in another tab.'
      )
    if (
      result.session.role !== 'host' &&
      [...room.clients.values()].filter(c => c.session.role !== 'host')
        .length >= Math.min(result.room.audience_limit, this.audienceLimit)
    )
      throw Error('Audience full.')
    const c = {
      id: connection,
      auth,
      room,
      session: result.session,
      lease: this.now() + 4000,
      streams: new Map(),
      bytes: 0,
      bytesAt: this.now(),
      controlRate: new RateLimit(30, 10000, this.now),
      chatRate: new RateLimit(5, 10000, this.now),
      reactionRate: new RateLimit(10, 10000, this.now),
      mediaRate: new RateLimit(100, 1000, this.now)
    }
    room.clients.set(c.session.id, c)
    this.clients.set(connection, c)
    this.deliver(c, {
      type: 'welcome',
      session: c.session,
      room: result.room,
      messages: room.messages
    })
    for (const publisher of room.clients.values())
      for (const [channel, stream] of publisher.streams)
        if (publisher.id !== c.id)
          this.startPlayback(c, publisher, channel, stream)
    this.presence(room)
  }
  async refresh() {
    // One bounded policy read per room avoids exceeding core's per-owner
    // concurrent invocation limit and keeps authorization leases short.
    for (const room of [...this.rooms.values()]) {
      const clients = [...room.clients.values()]
      if (!clients.length) continue
      const caller = clients.find(c => c.session.role === 'host') || clients[0]
      try {
        const result = await this.api(caller.auth, 'policy', {
          session_ids: clients.map(c => c.session.id)
        })
        if (
          result.room.broadcaster_id !== this.endpoint ||
          result.room.status === 'ended'
        )
          throw Error('Room unavailable.')
        const states = new Map(result.sessions.map(s => [s.id, s]))
        for (const c of clients) {
          if (!this.clients.has(c.id)) continue
          const next = states.get(c.session.id)
          if (!next || next.revoked || !next.admitted) {
            this.disconnect(c.id, 'Admission revoked.')
            continue
          }
          if (next.revision < c.session.revision) continue
          if (c.session.revision !== next.revision) {
            for (const channel of [...c.streams.keys()])
              this.stopStream(c, channel)
            c.session = next
            this.deliver(c, {type: 'rights', session: c.session})
          }
          c.lease = this.now() + 4000
        }
        room.config = result.room
        this.presence(room)
      } catch (error) {
        this.report(`Admission refresh failed: ${error.name}: ${error.message}`)
        for (const c of clients)
          this.disconnect(
            c.id,
            'Admission verification unavailable. Reconnect when it is restored.'
          )
      }
    }
  }
  live(c) {
    return (
      this.running &&
      this.clients.has(c.id) &&
      !c.room.suspended &&
      c.room.config.status === 'live' &&
      !c.session.revoked &&
      c.session.admitted &&
      c.lease > this.now()
    )
  }
  deliver(c, header, bytes) {
    if (!this.clients.has(c.id)) return
    if (!this.send(c.id, encodeFrame(header, bytes)))
      this.disconnect(c.id, 'Connection is too slow.')
  }
  broadcast(room, header, bytes, except = null) {
    for (const c of [...room.clients.values()])
      if (c.id !== except && this.live(c)) this.deliver(c, header, bytes)
  }
  presence(room) {
    this.broadcast(room, {
      type: 'presence',
      participants: [...room.clients.values()].map(c => c.session),
      viewer_count: [...room.clients.values()].filter(
        c => c.session.role === 'viewer'
      ).length
    })
  }
  addMessage(room, message) {
    if (room.messages.some(m => m.id === message.id)) return
    room.messages.push(message)
    if (room.messages.length > 200) room.messages.shift()
    this.broadcast(room, {type: 'chat', message})
  }
  createStream(c, channel) {
    const stream = {
      generation: randomUUID(),
      init: null,
      cache: [],
      bytes: 0,
      video: false,
      ready: false,
      lastTime: 0
    }
    stream.reader = new WebMReader(
      (init, tracks) => {
        stream.video = tracks.some(t => t.type === 1)
        stream.init = stream.reader.init(
          c.session.muted || channel === 'screen'
        )
        if (!stream.init) return
        for (const viewer of c.room.clients.values())
          if (viewer.id !== c.id) this.startPlayback(viewer, c, channel, stream)
      },
      block => {
        if (!this.live(c)) return
        if ((c.session.muted || channel === 'screen') && block.type === 2)
          return
        if (
          block.absolute < stream.lastTime - 100 ||
          block.absolute > 24 * 60 * 60 * 1000
        )
          throw Error('Invalid media clock.')
        stream.lastTime = Math.max(stream.lastTime, block.absolute)
        if (
          (stream.video && block.type === 1 && block.keyframe) ||
          (!stream.video &&
            (stream.cache.length === 0 ||
              block.absolute - stream.cache[0].absolute > 2000))
        ) {
          stream.cache = []
          stream.bytes = 0
          stream.ready = true
        }
        if (!stream.ready) return
        stream.bytes += block.bytes.length
        if (stream.bytes > 4 * 1024 * 1024 || stream.cache.length >= 1000)
          throw Error('No recent media keyframe.')
        stream.cache.push(block)
        this.broadcast(
          c.room,
          {
            type: 'block',
            publisher: c.session.id,
            channel,
            generation: stream.generation,
            timestamp: block.timestamp
          },
          block.bytes,
          c.id
        )
      }
    )
    return stream
  }
  startPlayback(viewer, publisher, channel, stream) {
    if (!stream.init || !this.live(viewer)) return
    this.deliver(
      viewer,
      {
        type: 'stream',
        publisher: publisher.session.id,
        name: publisher.session.name,
        channel,
        generation: stream.generation,
        mime: stream.video
          ? 'video/webm;codecs=vp8' +
            (!publisher.session.muted &&
            channel !== 'screen' &&
            [...stream.reader.tracks.values()].some(t => t.type === 2)
              ? ',opus'
              : '')
          : 'audio/webm;codecs=opus'
      },
      stream.init
    )
    for (const block of stream.cache)
      this.deliver(
        viewer,
        {
          type: 'block',
          publisher: publisher.session.id,
          channel,
          generation: stream.generation,
          timestamp: block.timestamp
        },
        block.bytes
      )
  }
  stopStream(c, channel) {
    if (c.streams.delete(channel))
      this.broadcast(c.room, {
        type: 'stream-stop',
        publisher: c.session.id,
        channel
      })
  }
  disconnect(connection, reason = 'Left the room.') {
    this.pending.delete(connection)
    const c = this.clients.get(connection)
    if (c) {
      this.clients.delete(connection)
      c.room.clients.delete(c.session.id)
      for (const channel of [...c.streams.keys()]) this.stopStream(c, channel)
      this.send(c.id, encodeFrame({type: 'closed', reason}))
      this.presence(c.room)
      if (!c.room.clients.size) this.rooms.delete(c.room.config.id)
    }
    this.closeTransport(connection)
  }
  stop() {
    this.running = false
    for (const id of [...this.clients.keys()])
      this.disconnect(id, 'Broadcaster stopped.')
  }
}
