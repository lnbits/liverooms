import test from 'node:test'
import assert from 'node:assert/strict'
import {RoomRuntime} from '../ui/runtime.js'
import {block, initialization} from './media-fixture.mjs'
import {WebMReader} from '../src/webm.js'

test('a slow connection cannot accumulate heartbeat bursts', async () => {
  let release,
    sent = 0
  const runtime = new RoomRuntime({}, () => {})
  runtime.active = true
  runtime.connection = {
    send: () => {
      sent++
      return new Promise(resolve => {
        release = resolve
      })
    },
    close: () => {}
  }
  for (let i = 0; i < 50; i++) runtime.ping()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(sent, 1)
  release()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(runtime.pinging, false)
  await runtime.leave()
})

test('queued media cannot cross into a reconnected session', async () => {
  let release,
    oldSent = 0,
    newSent = 0
  const runtime = new RoomRuntime({}, () => {})
  runtime.active = true
  runtime.connection = {
    send: () => {
      oldSent++
      return new Promise(resolve => {
        release = resolve
      })
    },
    close: () => {}
  }
  const first = runtime.send({type: 'ping'}),
    queued = runtime.send({type: 'ping'})
  const rejected = assert.rejects(queued, /Session ended/)
  await new Promise(resolve => setImmediate(resolve))
  await runtime.leave()
  runtime.active = true
  runtime.connection = {
    send: async () => {
      newSent++
    },
    close: () => {}
  }
  await runtime.send({type: 'ping'})
  release()
  await first
  await rejected
  assert.equal(oldSent, 1)
  assert.equal(newSent, 1)
  assert.equal(runtime.mediaBytes, 0)
  await runtime.leave()
})

test('permission denial leaves no active capture and does not start recording', async () => {
  const runtime = new RoomRuntime(
    {
      capabilities: async () => ({capture: true}),
      capture: async () => {
        throw Object.assign(Error('Denied'), {code: 'browser_denied'})
      }
    },
    () => {}
  )
  await assert.rejects(runtime.preview(true, true), /Denied/)
  assert.equal(runtime.captures.size, 0)
  assert.equal(runtime.camera, false)
  assert.equal(runtime.microphone, false)
})

test('leaving releases every capture, playback, endpoint and adapter', async () => {
  const closed = []
  const runtime = new RoomRuntime({}, () => {})
  runtime.active = true
  runtime.connection = {close: () => closed.push('connection')}
  runtime.endpoint = {close: async () => closed.push('endpoint')}
  runtime.restore = () => closed.push('adapter')
  runtime.captures.set('av', {close: async () => closed.push('capture')})
  runtime.captures.set('screen', {close: async () => closed.push('screen')})
  runtime.playbacks.set('speaker:av', {
    resource: {close: async () => closed.push('playback')}
  })
  await runtime.leave()
  assert.deepEqual(
    new Set(closed),
    new Set([
      'connection',
      'endpoint',
      'adapter',
      'capture',
      'screen',
      'playback'
    ])
  )
  assert.equal(runtime.active, false)
  assert.equal(runtime.playbacks.size, 0)
  assert.equal(runtime.captures.size, 0)
})

test('speaker approval does not capture and muted microphone cannot be started', async () => {
  let captures = 0
  const runtime = new RoomRuntime(
    {
      capabilities: async () => ({capture: true}),
      capture: async () => {
        captures++
        return {}
      }
    },
    () => {}
  )
  runtime.session = {role: 'speaker', muted: true}
  assert.equal(captures, 0)
  await assert.rejects(runtime.preview(false, true), /muted/)
  assert.equal(captures, 0)
  runtime.session = {role: 'viewer'}
  await assert.rejects(runtime.preview(true, false), /approve/)
  assert.equal(captures, 0)
})

test('stopped devices clear their active indicators', async () => {
  const events = [],
    runtime = new RoomRuntime({}, event => events.push(event))
  runtime.camera = true
  runtime.microphone = true
  runtime.captures.set('av', {close: async () => {}})
  await runtime.stopCapture('av')
  assert.equal(runtime.camera, false)
  assert.equal(runtime.microphone, false)
  assert.deepEqual(events.at(-1), {
    type: 'capture',
    camera: false,
    microphone: false
  })
})

test('cancelled screen consent preserves camera; browser-ended sharing clears the screen', async () => {
  let denied = true
  const events = [],
    screen = {record: async () => {}, close: async () => {}}
  const runtime = new RoomRuntime(
    {
      capture: async () => {
        if (denied)
          throw Object.assign(Error('Picker cancelled'), {
            code: 'browser_denied'
          })
        return screen
      }
    },
    event => events.push(event)
  )
  runtime.active = true
  runtime.support = {screen: true}
  runtime.session = {role: 'host'}
  const camera = {close: async () => {}}
  runtime.captures.set('av', camera)
  await assert.rejects(runtime.screen(), /cancelled/)
  assert.equal(runtime.captures.get('av'), camera)
  assert.equal(runtime.captures.has('screen'), false)
  denied = false
  await runtime.screen()
  screen.onEvent({event: 'close', reason: 'ended'})
  assert.equal(runtime.captures.has('screen'), false)
  assert.deepEqual(events.at(-1), {
    type: 'screen',
    active: false,
    reason: 'ended'
  })
  await runtime.leave()
})

test('a capture permission resolving after leave is closed instead of published', async () => {
  let consent,
    closed = 0
  const runtime = new RoomRuntime(
    {
      capabilities: async () => ({capture: true}),
      capture: () =>
        new Promise(resolve => {
          consent = resolve
        })
    },
    () => {}
  )
  const preview = runtime.preview(true, false)
  while (!consent) await new Promise(resolve => setImmediate(resolve))
  await runtime.leave()
  consent({
    close: async () => {
      closed++
    }
  })
  await preview
  assert.equal(closed, 1)
  assert.equal(runtime.captures.size, 0)
})

test('late close events from replaced media do not remove new resources', async () => {
  const resources = []
  const make = () => {
    const r = {close: async () => {}, append: async () => {}}
    resources.push(r)
    return r
  }
  const runtime = new RoomRuntime(
    {
      capabilities: async () => ({capture: true}),
      capture: async () => make(),
      playback: async () => make()
    },
    () => {}
  )
  await runtime.preview(true, false)
  const oldCapture = resources[0]
  await runtime.preview(true, true)
  oldCapture.onEvent({event: 'close', reason: 'closed'})
  assert.equal(runtime.captures.get('av'), resources[1])
  assert.equal(runtime.microphone, true)
  runtime.active = true
  const stream = {
    publisher: 'speaker',
    channel: 'av',
    mime: 'video/webm;codecs=vp8',
    generation: 'one'
  }
  await runtime.startPlayback(stream, new Uint8Array())
  const oldPlayback = resources[2]
  await runtime.startPlayback({...stream, generation: 'two'}, new Uint8Array())
  oldPlayback.onEvent({event: 'close', reason: 'closed'})
  assert.equal(runtime.playbacks.get('speaker:av').resource, resources[3])
})

test('playback batches preserve frames and queued work is released on leave', async () => {
  const appended = [],
    resource = {
      append: async bytes => appended.push(new Uint8Array(bytes)),
      close: async () => {}
    }
  const runtime = new RoomRuntime({playback: async () => resource}, () => {})
  runtime.active = true
  const header = {
    publisher: 'host',
    channel: 'av',
    generation: 'one',
    name: 'Host',
    mime: 'video/webm;codecs=vp8,opus'
  }
  await runtime.startPlayback(header, initialization())
  for (let i = 0; i < 30; i++)
    runtime.queuePlayback({...header, timestamp: 1000 + i * 20}, block(1))
  const p = runtime.playbacks.get('host:av')
  clearTimeout(p.timer)
  await runtime.flushPlayback('host:av', p)
  const frames = [],
    reader = new WebMReader(
      () => {},
      b => frames.push(b)
    )
  for (const chunk of appended) reader.feed(chunk)
  assert.equal(appended.length, 2)
  assert.equal(frames.length, 30)
  assert.equal(frames.at(-1).absolute, 580)
  runtime.queuePlayback({...header, timestamp: 1700}, block(1))
  await runtime.leave()
  assert.equal(p.bytes, 0)
  assert.equal(p.pending.length, 0)
  assert.equal(runtime.playbacks.size, 0)
})
