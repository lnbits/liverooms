import {encodeFrame, decodeFrame} from '../src/protocol.js'
import {Timeline, concat} from '../src/webm.js'
import {installIrohBridge} from './iroh-bridge.js'

export class RoomRuntime {
  constructor(browser, changed) {
    this.browser = browser
    this.changed = changed
    this.playbacks = new Map()
    this.captures = new Map()
    this.active = false
    this.queue = Promise.resolve()
    this.mediaBytes = 0
    this.generation = 0
    this.camera = false
    this.microphone = false
  }
  async connect(room, auth, relays) {
    if (this.active) await this.leave()
    const generation = ++this.generation
    this.auth = auth
    this.room = room
    this.active = true
    try {
      this.support = await this.browser.capabilities()
      const selected = [...new Set([...relays, room.broadcaster_relay])]
      await this.browser.approve([
        {capability: 'ui.media.playback'},
        ...selected.flatMap(url => [
          {capability: 'ui.network.https', destination: url},
          {
            capability: 'ui.network.websocket',
            destination: url.replace('https:', 'wss:')
          }
        ])
      ])
      this.restore = installIrohBridge(
        this.browser,
        new URL('/ext-assets/liverooms/', document.baseURI).href,
        e => this.changed({type: 'relay', ...e})
      )
      const module =
        await import('/ext-assets/liverooms/iroh/liverooms_transport.js')
      await module.default({
        module_or_path: new URL(
          '/ext-assets/liverooms/iroh/liverooms_transport_bg.wasm',
          document.baseURI
        )
      })
      this.endpoint = await module.RoomEndpoint.create(selected)
      if (!this.active || generation !== this.generation) {
        await this.endpoint.close()
        this.endpoint = null
        return
      }
      // The broadcaster supplies an explicit EndpointAddr and relay. Dial it
      // directly: a browser need not discover its own home relay first.
      this.connection = await this.endpoint.connect(
        room.broadcaster_id,
        room.broadcaster_relay
      )
      if (!this.active || generation !== this.generation) {
        await this.leave()
        return
      }
      await this.send({type: 'hello', ...auth})
      this.heartbeat = setInterval(() => this.ping(), 2000)
      void this.receive(generation)
    } catch (error) {
      await this.leave()
      throw error
    }
  }
  ping() {
    if (this.pinging || !this.active) return
    this.pinging = true
    const generation = this.generation
    this.send({type: 'ping'})
      .catch(() => {
        if (generation !== this.generation) return
        this.changed({
          type: 'connection-error',
          message: 'Connection lost. Reconnect to retain your admission.'
        })
        return this.leave()
      })
      .finally(() => {
        if (generation === this.generation) this.pinging = false
      })
  }
  async send(header, payload) {
    if (!this.active || !this.connection)
      throw Error('Connect to the room first.')
    const bytes = encodeFrame(header, payload)
    if (this.mediaBytes + bytes.length > 2 * 1024 * 1024)
      throw Error('Connection is too slow.')
    this.mediaBytes += bytes.length
    const connection = this.connection,
      generation = this.generation
    const task = this.queue.then(() => {
      if (!this.active || generation !== this.generation)
        throw Error('Session ended.')
      return connection.send(bytes)
    })
    this.queue = task.catch(() => {})
    try {
      await task
    } finally {
      if (generation === this.generation) this.mediaBytes -= bytes.length
    }
  }
  async receive(generation) {
    try {
      while (this.active && generation === this.generation) {
        const data = await this.connection.receive()
        if (!this.active) break
        const {header: h, payload} = decodeFrame(data)
        if (h.type === 'stream') await this.startPlayback(h, payload)
        else if (h.type === 'block') {
          this.queuePlayback(h, payload)
        } else if (h.type === 'stream-stop')
          await this.stopPlayback(h.publisher + ':' + h.channel)
        else if (h.type === 'rights') {
          this.session = h.session
          if (h.session.role === 'viewer' || h.session.muted) {
            this.microphone = false
            this.camera = false
            await this.stopCapture('av')
            await this.stopCapture('screen')
          }
          this.changed(h)
        } else if (h.type === 'welcome') {
          this.session = h.session
          this.changed(h)
          const preview = this.captures.get('av')
          if (preview)
            await this.publish(
              'av',
              preview,
              this.camera
                ? this.microphone
                  ? 'video/webm;codecs=vp8,opus'
                  : 'video/webm;codecs=vp8'
                : 'audio/webm;codecs=opus'
            )
        } else if (h.type === 'closed') {
          this.changed(h)
          await this.leave()
          break
        } else this.changed(h)
      }
    } catch (error) {
      if (this.active) {
        this.changed({
          type: 'connection-error',
          message:
            'Connection closed. Reconnect with this session to keep your admission.'
        })
        await this.leave()
      }
    }
  }
  async startPlayback(h, init) {
    const generation = this.generation
    const key = h.publisher + ':' + h.channel
    await this.stopPlayback(key)
    if (this.playbacks.size >= 5) throw Error('Playback limit exceeded.')
    const resource = await this.browser.playback(h.mime)
    if (!this.active || generation !== this.generation) {
      await resource.close().catch(() => {})
      return
    }
    resource.onEvent = e => {
      if (
        e.event === 'close' &&
        this.playbacks.get(key)?.resource === resource
      ) {
        void this.stopPlayback(key)
        this.changed({type: 'playback-ended', reason: e.reason, name: h.name})
      }
    }
    const p = {
      resource,
      name: h.name,
      generation: h.generation,
      timeline: new Timeline(),
      pending: [],
      bytes: 0,
      writing: false,
      timer: null
    }
    this.playbacks.set(key, p)
    await resource.append(init.slice().buffer)
    this.changed({type: 'playback', name: h.name, channel: h.channel})
  }
  async stopPlayback(key) {
    const p = this.playbacks.get(key)
    this.playbacks.delete(key)
    if (p) {
      clearTimeout(p.timer)
      p.pending = []
      p.bytes = 0
    }
    if (p && !p.resource.closed) await p.resource.close().catch(() => {})
  }
  async preview(camera, microphone) {
    const generation = this.generation
    this.support ||= await this.browser.capabilities()
    if (!this.support.capture)
      throw Error(
        'Camera and microphone capture are unavailable in this browser.'
      )
    const mime = camera
      ? microphone
        ? 'video/webm;codecs=vp8,opus'
        : 'video/webm;codecs=vp8'
      : 'audio/webm;codecs=opus'
    if (
      (camera || microphone) &&
      this.support.recordMimeTypes &&
      !this.support.recordMimeTypes.includes(mime)
    )
      throw Error(
        'This browser cannot record the required VP8/Opus format. Try a Chromium browser.'
      )
    if (this.session?.role === 'viewer')
      throw Error('Wait for the host to approve speaking.')
    if (this.session?.muted && microphone)
      throw Error('The host has muted your microphone.')
    await this.stopCapture('av')
    this.camera = false
    this.microphone = false
    if (!camera && !microphone) {
      this.changed({type: 'capture', camera: false, microphone: false})
      return
    }
    const resource = await this.browser.capture({camera, microphone})
    if (generation !== this.generation) {
      await resource.close().catch(() => {})
      return
    }
    this.camera = camera
    this.microphone = microphone
    this.captures.set('av', resource)
    resource.onEvent = e => {
      if (e.event === 'close' && this.captures.get('av') === resource) {
        this.captures.delete('av')
        this.camera = false
        this.microphone = false
        if (this.active)
          this.send({type: 'media-stop', channel: 'av'}).catch(() => {})
        this.changed({
          type: 'capture',
          camera: false,
          microphone: false,
          reason: e.reason
        })
      }
    }
    this.changed({type: 'capture', camera, microphone})
    if (this.active && this.session) await this.publish('av', resource, mime)
  }
  async publish(channel, resource, mime) {
    resource.onData = buffer => {
      // send() copies into our bounded two-MiB queue before its first await.
      // Return capture credit then, so short relay stalls do not exhaust core's
      // sixteen-packet recorder allowance while this queue still has capacity.
      void this.send({type: 'media', channel}, new Uint8Array(buffer)).catch(
        async () => {
          if (this.captures.get(channel) !== resource) return
          this.changed({
            type: 'connection-error',
            message:
              'Media upload is too slow. Sharing stopped; reconnect or try a nearer relay.'
          })
          await this.leave()
        }
      )
    }
    await resource.record(mime)
  }
  async screen() {
    const generation = this.generation
    if (this.captures.has('screen')) {
      await this.stopCapture('screen')
      return
    }
    if (this.session?.role !== 'host')
      throw Error('Only the host can share a screen.')
    if (!this.support.screen)
      throw Error('Screen sharing is unavailable on this browser or device.')
    const resource = await this.browser.capture({
      screen: true,
      screenAudio: false
    })
    if (!this.active || generation !== this.generation) {
      await resource.close().catch(() => {})
      return
    }
    this.captures.set('screen', resource)
    resource.onEvent = e => {
      if (e.event === 'close' && this.captures.get('screen') === resource) {
        this.captures.delete('screen')
        this.send({type: 'media-stop', channel: 'screen'}).catch(() => {})
        this.changed({type: 'screen', active: false, reason: e.reason})
      }
    }
    await this.publish('screen', resource, 'video/webm;codecs=vp8')
    this.changed({type: 'screen', active: true})
  }
  async stopCapture(channel) {
    const resource = this.captures.get(channel)
    this.captures.delete(channel)
    if (resource && !resource.closed) await resource.close().catch(() => {})
    if (channel === 'av') {
      this.camera = false
      this.microphone = false
      this.changed({type: 'capture', camera: false, microphone: false})
    }
    if (this.active && this.connection)
      await this.send({type: 'media-stop', channel}).catch(() => {})
    if (channel === 'screen') this.changed({type: 'screen', active: false})
  }
  async leave() {
    this.active = false
    this.generation++
    clearInterval(this.heartbeat)
    this.pinging = false
    this.queue = Promise.resolve()
    this.mediaBytes = 0
    const connection = this.connection
    this.connection = null
    connection?.close()
    for (const key of [...this.captures.keys()]) await this.stopCapture(key)
    for (const key of [...this.playbacks.keys()]) await this.stopPlayback(key)
    const endpoint = this.endpoint
    this.endpoint = null
    await endpoint?.close().catch(() => {})
    this.restore?.()
    this.restore = null
    this.camera = false
    this.microphone = false
    this.changed({type: 'disconnected'})
  }
  queuePlayback(h, payload) {
    const key = h.publisher + ':' + h.channel,
      p = this.playbacks.get(key)
    if (!p || p.generation !== h.generation) return
    const bytes = p.timeline.block({timestamp: h.timestamp, bytes: payload})
    if (bytes.length > 1024 * 1024 || p.bytes + bytes.length > 2 * 1024 * 1024)
      throw Error('Playback queue is full.')
    p.pending.push(bytes)
    p.bytes += bytes.length
    if (!p.timer && !p.writing)
      p.timer = setTimeout(() => this.flushPlayback(key, p), 40)
  }
  async flushPlayback(key, p) {
    p.timer = null
    if (
      !this.active ||
      this.playbacks.get(key) !== p ||
      p.writing ||
      !p.pending.length
    )
      return
    p.writing = true
    // One bridge/MSE append per short batch, rather than per audio/video block.
    // The network receiver keeps draining into a separately bounded queue.
    const batch = []
    let size = 0
    while (p.pending.length && size + p.pending[0].length <= 1024 * 1024) {
      const bytes = p.pending.shift()
      batch.push(bytes)
      size += bytes.length
    }
    try {
      await p.resource.append(concat(...batch).buffer)
    } catch (error) {
      if (this.playbacks.get(key) === p) {
        await this.stopPlayback(key)
        this.changed({
          type: 'playback-ended',
          name: p.name,
          reason: error.code || 'media_error'
        })
      }
    } finally {
      p.bytes = Math.max(0, p.bytes - size)
      p.writing = false
      if (this.playbacks.get(key) === p && p.pending.length)
        p.timer = setTimeout(() => this.flushPlayback(key, p), 0)
    }
  }
}
