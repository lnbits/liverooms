import test from 'node:test'
import assert from 'node:assert/strict'
import {Hub} from '../broadcaster/hub.mjs'
import {encodeFrame, decodeFrame, RateLimit} from '../src/protocol.js'
import {concat, cluster} from '../src/webm.js'
import {initialization, block} from './media-fixture.mjs'

function fixture() {
  let time = 10000,
    fail = false
  const sent = [],
    closed = []
  const room = {
    id: 'room_00001',
    status: 'live',
    broadcaster_id: 'a'.repeat(64),
    audience_limit: 8
  }
  const sessions = new Map([
    [
      'host_00001',
      {
        id: 'host_00001',
        name: 'Host',
        role: 'host',
        admitted: true,
        revision: 1
      }
    ],
    [
      'speaker_00001',
      {
        id: 'speaker_00001',
        name: 'Speaker',
        role: 'speaker',
        admitted: true,
        revision: 1
      }
    ],
    [
      'viewer_00001',
      {
        id: 'viewer_00001',
        name: 'Viewer',
        role: 'viewer',
        admitted: true,
        revision: 1
      }
    ]
  ])
  const hub = new Hub({
    audienceLimit: 8,
    endpoint: room.broadcaster_id,
    now: () => time,
    api: async (auth, route, input) => {
      if (
        fail ||
        auth.token !== 'b'.repeat(64) ||
        !sessions.has(auth.session_id)
      )
        throw Error('unauthorized')
      const s = sessions.get(auth.session_id)
      if (s.revoked || !s.admitted) throw Error('unauthorized')
      if (route === 'authorize') return {room, session: {...s}}
      if (route === 'policy')
        return {
          room,
          sessions: input.session_ids
            .map(id => sessions.get(id))
            .filter(Boolean)
            .map(s => ({...s}))
        }
      if (route === 'highlights') return []
      if (route === 'moderate') {
        if (s.role !== 'host') throw Error('not host')
        if (input.action === 'end') {
          room.status = 'ended'
          return {room}
        }
        const target = sessions.get(input.target)
        target.revision++
        if (input.action === 'kick') {
          target.revoked = true
          target.admitted = false
        }
        if (input.action === 'mute') target.muted = true
        if (input.action === 'revoke') target.role = 'viewer'
        return {session: {...target}}
      }
      throw Error('unknown api')
    },
    send: (id, data) => {
      sent.push({id, ...decodeFrame(data)})
      return true
    },
    close: id => closed.push(id)
  })
  const join = (id, sid) =>
    hub.receive(
      id,
      encodeFrame({
        type: 'hello',
        room_id: room.id,
        session_id: sid,
        token: 'b'.repeat(64)
      })
    )
  const send = (id, header, payload) =>
    hub.receive(id, encodeFrame(header, payload))
  return {
    hub,
    sessions,
    sent,
    closed,
    join,
    send,
    advance: n => (time += n),
    fail: () => (fail = true)
  }
}

test('actual broadcaster policy rejects unadmitted connections and viewer publishing', async () => {
  const f = fixture()
  f.sessions.get('viewer_00001').admitted = false
  await f.join(1, 'viewer_00001')
  assert.ok(f.closed.includes(1))
  assert.equal(f.hub.clients.size, 0)
  f.sessions.get('viewer_00001').admitted = true
  await f.join(2, 'viewer_00001')
  await f.send(2, {type: 'media', channel: 'av'}, initialization())
  assert.ok(f.closed.includes(2))
})

test('host and speaker media fan out to viewers and late viewers get cached initialization', async () => {
  const f = fixture()
  await f.join(1, 'host_00001')
  await f.join(2, 'speaker_00001')
  await f.join(3, 'viewer_00001')
  await f.send(
    2,
    {type: 'media', channel: 'av'},
    concat(initialization(), cluster(0, block(1)), cluster(20, block(2)))
  )
  assert.ok(f.sent.some(e => e.id === 3 && e.header.type === 'stream'))
  assert.equal(
    f.sent.filter(e => e.id === 3 && e.header.type === 'block').length,
    2
  )
  await f.join(4, 'viewer_00001')
  assert.ok(f.closed.includes(3))
  assert.equal(f.hub.clients.size, 3)
  assert.equal(
    f.sent.filter(e => e.id === 4 && e.header.type === 'block').length,
    2
  )
})

test('muting strips audio at broadcaster; kick terminates viewing and reconnect', async () => {
  const f = fixture()
  await f.join(1, 'host_00001')
  await f.join(2, 'speaker_00001')
  await f.join(3, 'viewer_00001')
  await f.send(1, {type: 'moderate', action: 'mute', target: 'speaker_00001'})
  const before = f.sent.filter(
    e => e.id === 3 && e.header.type === 'block'
  ).length
  await f.send(
    2,
    {type: 'media', channel: 'av'},
    concat(initialization(), cluster(0, block(1)), cluster(20, block(2)))
  )
  assert.equal(
    f.sent.filter(e => e.id === 3 && e.header.type === 'block').length - before,
    1
  )
  await f.send(1, {type: 'moderate', action: 'kick', target: 'viewer_00001'})
  assert.ok(f.closed.includes(3))
  await f.join(4, 'viewer_00001')
  assert.ok(f.closed.includes(4))
})

test('viewer cannot moderate, leases fail closed, and backend outages disconnect', async () => {
  const f = fixture()
  await f.join(1, 'host_00001')
  await f.join(2, 'viewer_00001')
  await f.send(2, {type: 'moderate', action: 'kick', target: 'host_00001'})
  assert.ok(f.closed.includes(2))
  f.advance(5000)
  const count = f.sent.length
  await f.send(1, {type: 'media', channel: 'av'}, initialization())
  assert.ok(f.closed.includes(1))
  assert.ok(f.sent.length <= count + 1)
  const g = fixture()
  await g.join(1, 'host_00001')
  g.fail()
  await g.hub.refresh()
  assert.equal(g.hub.clients.size, 0)
})

test('chat is bounded, duplicate IDs are ignored, reactions are transient, and host deletes', async () => {
  const f = fixture()
  await f.join(1, 'host_00001')
  await f.join(2, 'viewer_00001')
  await f.send(2, {
    type: 'chat',
    id: 'message_00001',
    text: '<script>alert(1)</script>'
  })
  await f.send(2, {type: 'chat', id: 'message_00001', text: 'duplicate'})
  const room = f.hub.clients.get(1).room
  assert.equal(room.messages.length, 1)
  assert.equal(room.messages[0].text, '<script>alert(1)</script>')
  await f.send(2, {type: 'reaction', emoji: '⚡'})
  assert.equal(room.messages.length, 1)
  await f.send(1, {type: 'delete', id: room.messages[0].id})
  assert.equal(room.messages.length, 0)
  await f.send(2, {type: 'chat', id: 'message_00002', text: 'x'.repeat(501)})
  assert.ok(f.closed.includes(2))
  const rate = new RateLimit(2, 1000, () => 1000)
  assert.equal(rate.take(), true)
  assert.equal(rate.take(), true)
  assert.equal(rate.take(), false)
})

test('end room closes every connection and slow consumers are dropped', async () => {
  const f = fixture()
  await f.join(1, 'host_00001')
  await f.join(2, 'viewer_00001')
  await f.send(1, {type: 'moderate', action: 'end'})
  assert.equal(f.hub.clients.size, 0)
  const g = fixture()
  await g.join(1, 'host_00001')
  g.hub.send = () => false
  await g.send(1, {type: 'ping'})
  assert.equal(g.hub.clients.size, 0)
})

test('policy refresh renews active leases and disconnects externally revoked sessions', async () => {
  const f = fixture()
  await f.join(1, 'host_00001')
  await f.join(2, 'viewer_00001')
  f.advance(3000)
  await f.hub.refresh()
  f.advance(3000)
  await f.send(2, {type: 'ping'})
  assert.equal(f.hub.clients.size, 2)
  const viewer = f.sessions.get('viewer_00001')
  viewer.revoked = true
  viewer.admitted = false
  viewer.revision++
  await f.hub.refresh()
  assert.ok(f.closed.includes(2))
  assert.equal(f.hub.clients.size, 1)
})

test('audience capacity counts non-host connections and preserves paid admission', async () => {
  const f = fixture()
  f.hub.audienceLimit = 1
  await f.join(1, 'host_00001')
  await f.join(2, 'speaker_00001')
  await f.join(3, 'viewer_00001')
  assert.ok(f.closed.includes(3))
  assert.equal(f.sessions.get('viewer_00001').admitted, true)
  f.hub.disconnect(2)
  await f.join(4, 'viewer_00001')
  assert.equal(f.hub.clients.get(4).session.id, 'viewer_00001')
})
