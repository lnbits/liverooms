// Install in the opaque extension frame only. All external I/O remains subject
// to LNbits installation policy and the core-owned browser permission dialog.
export function installIrohBridge(browser, assetBase, report = () => {}) {
  const originalFetch = globalThis.fetch,
    OriginalSocket = globalThis.WebSocket
  const assets = new URL(assetBase),
    sockets = new Set()
  // Iroh probes relays concurrently. Reserve bridge slots for capture,
  // playback and cleanup instead of consuming core's eight-request allowance.
  const probes = new OperationQueue(2, 32)
  const transport = new OperationQueue(2, 64)
  let stopped = false
  const normalize = value => {
    const url = new URL(String(value))
    url.hostname = url.hostname.replace(/\.$/, '')
    return url
  }
  class ApprovedSocket extends EventTarget {
    static CONNECTING = 0
    static OPEN = 1
    static CLOSING = 2
    static CLOSED = 3
    CONNECTING = 0
    OPEN = 1
    CLOSING = 2
    CLOSED = 3
    constructor(value, protocols = []) {
      super()
      this.url = normalize(value).href
      this.readyState = 0
      this.binaryType = 'blob'
      this.protocol = ''
      this.extensions = ''
      this.bufferedAmount = 0
      this.queue = []
      this.busy = false
      if (stopped) throw Error('Transport stopped.')
      sockets.add(this)
      transport
        .run(() =>
          browser.websocket(
            this.url,
            typeof protocols === 'string' ? [protocols] : protocols
          )
        )
        .then(resource => {
          this.resource = resource
          if (this.readyState !== 0) {
            transport.run(() => resource.close()).catch(() => {})
            return
          }
          resource.onData = buffer => {
            // iroh-relay v1.5, relay-protocol-v2: Status(13), RateLimited(2).
            // Observe the documented status while forwarding it unchanged to Iroh.
            const bytes = new Uint8Array(buffer)
            if (bytes.length === 2 && bytes[0] === 13 && bytes[1] === 2)
              report({
                state: 'failed',
                url: this.url,
                reason:
                  'Relay bandwidth limit reached. Use a relay with sufficient capacity.'
              })
            this.emit(
              new MessageEvent('message', {
                data:
                  this.binaryType === 'arraybuffer'
                    ? buffer
                    : new Blob([buffer])
              })
            )
          }
          resource.onEvent = e => {
            if (e.event === 'open') {
              this.protocol = e.protocol || ''
              this.readyState = 1
              this.emit(new Event('open'))
              report({state: 'connected', url: this.url})
            }
            if (e.event === 'close') {
              if (!['closed', 'revoked'].includes(e.reason))
                this.emit(new Event('error'))
              this.finish(e.closeCode || 1006)
              report({state: 'failed', url: this.url, reason: e.reason})
            }
          }
        })
        .catch(error => {
          report({
            state: 'failed',
            url: this.url,
            reason: error.code || 'network_error'
          })
          this.emit(new Event('error'))
          this.finish(1006)
        })
    }
    emit(event) {
      this.dispatchEvent(event)
      this['on' + event.type]?.(event)
    }
    send(value) {
      if (this.readyState !== 1)
        throw new DOMException('Connection is not open.', 'InvalidStateError')
      let bytes
      if (value instanceof ArrayBuffer) bytes = new Uint8Array(value).slice()
      else if (ArrayBuffer.isView(value))
        bytes = new Uint8Array(
          value.buffer,
          value.byteOffset,
          value.byteLength
        ).slice()
      else throw new TypeError('Iroh requires binary frames.')
      if (
        bytes.length > 1024 * 1024 ||
        this.queue.length >= 128 ||
        this.bufferedAmount + bytes.length > 2 * 1024 * 1024
      ) {
        this.close()
        throw Error('Relay send queue is full.')
      }
      this.bufferedAmount += bytes.length
      this.queue.push(bytes)
      void this.flush()
    }
    async flush() {
      if (this.busy) return
      this.busy = true
      try {
        while (this.readyState === 1 && this.queue.length) {
          const next = this.queue.shift(),
            length = next.byteLength
          await transport.run(() => this.resource.send(next.buffer))
          this.bufferedAmount = Math.max(0, this.bufferedAmount - length)
        }
      } catch (_) {
        this.emit(new Event('error'))
        this.close()
      } finally {
        this.busy = false
      }
    }
    close() {
      if (this.readyState >= 2) return
      this.readyState = 2
      if (this.resource)
        transport.run(() => this.resource.close()).catch(() => {})
      this.finish(1000)
    }
    finish(code) {
      if (this.readyState === 3) return
      this.readyState = 3
      this.queue = []
      this.bufferedAmount = 0
      sockets.delete(this)
      this.emit(new CloseEvent('close', {code, wasClean: code === 1000}))
    }
  }
  globalThis.WebSocket = ApprovedSocket
  globalThis.fetch = async (input, options) => {
    if (stopped) throw Error('Transport stopped.')
    const request = new Request(input, options),
      url = normalize(request.url)
    if (
      url.origin === assets.origin &&
      url.pathname.startsWith(assets.pathname)
    )
      return originalFetch(request, {credentials: 'omit'})
    if (request.signal.aborted)
      throw new DOMException('Cancelled.', 'AbortError')
    const body = ['GET', 'HEAD'].includes(request.method)
      ? undefined
      : await request.arrayBuffer()
    const result = await probes.run(() => {
      if (stopped || request.signal.aborted)
        throw new DOMException('Cancelled.', 'AbortError')
      return browser.https({
        url: url.href,
        method: request.method,
        headers: Object.fromEntries(request.headers),
        ...(body ? {body} : {})
      })
    })
    if (request.signal.aborted || stopped)
      throw new DOMException('Cancelled.', 'AbortError')
    const response = new Response(
      [204, 205, 304].includes(result.status) || request.method === 'HEAD'
        ? null
        : result.buffer,
      {status: result.status, headers: result.headers}
    )
    Object.defineProperty(response, 'url', {value: url.href})
    return response
  }
  return () => {
    stopped = true
    for (const socket of [...sockets]) socket.close()
    globalThis.fetch = originalFetch
    globalThis.WebSocket = OriginalSocket
  }
}

export class OperationQueue {
  constructor(limit, capacity) {
    this.limit = limit
    this.capacity = capacity
    this.active = 0
    this.waiting = []
  }
  run(task) {
    if (this.waiting.length >= this.capacity)
      return Promise.reject(Error('Transport operation queue is full.'))
    return new Promise((resolve, reject) => {
      this.waiting.push({task, resolve, reject})
      this.drain()
    })
  }
  drain() {
    while (this.active < this.limit && this.waiting.length) {
      const next = this.waiting.shift()
      this.active++
      Promise.resolve()
        .then(next.task)
        .then(next.resolve, next.reject)
        .finally(() => {
          this.active--
          this.drain()
        })
    }
  }
}
