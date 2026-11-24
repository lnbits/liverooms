import test from 'node:test'
import assert from 'node:assert/strict'
import {createRooms} from '../src/rooms.js'
import {DEFAULT_RELAYS} from '../src/domain.js'

function fixture() {
  let next = 0,
    time = 1000
  const tables = new Map(),
    invoices = new Map()
  const clone = v => (v ? structuredClone(v) : v)
  const db = {
    get: (t, id) => clone(tables.get(t)?.get(id)),
    set: (t, row) => {
      if (!tables.has(t)) tables.set(t, new Map())
      tables.get(t).set(row.id, clone(row))
    },
    list: (t, f, limit = 1000, offset = 0) => {
      const rows = [...(tables.get(t)?.values() || [])].filter(r =>
        Object.entries(f).every(([k, v]) => r[k] === v)
      )
      return {
        total: rows.length,
        rows: clone(rows.slice(offset, offset + limit))
      }
    }
  }
  const host = {
    db,
    id: p => p + '_' + String(++next).padStart(10, '0'),
    now: () => time,
    wallets: () => [
      {
        id: 'wallet_00001',
        name: 'Host',
        wallet_type: 'lightning',
        receiving_ready: true
      },
      {
        id: 'wallet_00002',
        name: 'Speaker',
        wallet_type: 'lightning',
        receiving_ready: true
      }
    ],
    invoice: (sourceId, amount) => {
      const hash = 'hash_' + sourceId
      invoices.set(hash, {
        sourceId,
        paid: false,
        pending: true,
        failed: false,
        amountMsat: amount * 1000
      })
      return {paymentHash: hash, paymentRequest: 'lnbc-test'}
    },
    invoiceStatus: (hash, sourceId) => {
      const p = invoices.get(hash)
      if (!p || p.sourceId !== sourceId) throw Error('Unbound invoice')
      return p
    }
  }
  const app = createRooms(host),
    room = app.createRoom({
      title: 'Test room',
      description: 'Hello',
      wallet: 'wallet_00001',
      price_sat: 100,
      highlight_sat: 10,
      broadcaster_id: 'a'.repeat(64),
      broadcaster_relay: DEFAULT_RELAYS[0],
      audience_limit: 8
    })
  const auth = {
    room_id: room.id,
    session_id: 'session_00001',
    token: 'b'.repeat(64)
  }
  app.join({...auth, name: 'Viewer'})
  const hs = app.hostSession({room_id: room.id})
  const owner = {room_id: room.id, session_id: hs.session.id, token: hs.token}
  const pay = (kind = 'admission', extra = {}) =>
    app.createPurchase({...auth, kind, action_id: 'action_00001', ...extra})
  const settle = p => {
    const inv = invoices.get(p.payment_hash)
    inv.paid = true
    inv.pending = false
    return app.purchaseStatus({...auth, purchase_id: p.id})
  }
  return {
    app,
    db,
    host,
    room,
    auth,
    owner,
    pay,
    settle,
    invoices,
    tick: () => (time += 20)
  }
}

test('guest identity cannot become host, spoof a credential, or view before admission', () => {
  const f = fixture()
  assert.throws(() => f.app.authorize(f.auth), /Admission/)
  assert.throws(
    () => f.app.join({...f.auth, token: 'c'.repeat(64), name: 'Host'}),
    /Session/
  )
  assert.throws(
    () =>
      f.app.moderate({...f.auth, target: f.owner.session_id, action: 'kick'}),
    /organizer/
  )
  assert.equal(
    f.app.join({...f.auth, name: 'Host', role: 'host'}).role,
    'viewer'
  )
})

test('free admission and reconnect retain one application identity', () => {
  const f = fixture(),
    r = f.db.get('rooms', f.room.id)
  r.price_sat = 0
  f.db.set('rooms', r)
  const guest = {
    ...f.auth,
    session_id: 'session_00002',
    token: 'c'.repeat(64),
    name: 'Free guest'
  }
  assert.equal(f.app.join(guest).admitted, true)
  f.app.startRoom(f.auth)
  assert.equal(f.app.authorize(guest).session.id, guest.session_id)
  f.app.join(guest)
  assert.equal(f.db.list('sessions', {room_id: r.id}, 0).total, 3)
})

test('paid admission is bound to its purchase, survives retries, and fulfils once', () => {
  const f = fixture(),
    p = f.pay()
  assert.equal(f.pay().id, p.id)
  assert.equal(f.invoices.size, 1)
  assert.equal(
    f.app.purchaseStatus({...f.auth, purchase_id: p.id}).status,
    'pending'
  )
  assert.equal(f.settle(p).status, 'paid')
  assert.equal(f.app.sessionStatus(f.auth).session.admitted, true)
  f.settle(p)
  assert.equal(f.app.overview(f.auth).admission_sat, 100)
  f.app.startRoom(f.auth)
  assert.equal(f.app.authorize(f.auth).session.role, 'viewer')
  assert.throws(
    () =>
      f.app.purchaseStatus({
        ...f.auth,
        token: 'd'.repeat(64),
        purchase_id: p.id
      }),
    /Session/
  )
})

test('mismatched amounts and forged settlement events never admit', () => {
  const f = fixture(),
    p = f.pay(),
    inv = f.invoices.get(p.payment_hash)
  inv.amountMsat = 99000
  inv.paid = true
  inv.pending = false
  assert.throws(
    () => f.app.purchaseStatus({...f.auth, purchase_id: p.id}),
    /amount/
  )
  assert.equal(f.app.sessionStatus(f.auth).session.admitted, false)
  assert.deepEqual(
    f.app.recordPayment({
      extension: 'liverooms',
      status: 'success',
      pending: false,
      paymentHash: p.payment_hash
    }),
    {ignored: true}
  )
})

test('duplicate paid events and interrupted fulfilment recover without recrediting', () => {
  const f = fixture(),
    p = f.pay()
  const inv = f.invoices.get(p.payment_hash)
  inv.paid = true
  inv.pending = false
  const event = {
    extension: 'liverooms',
    status: 'success',
    pending: false,
    paymentHash: p.payment_hash,
    walletId: 'wallet_00001',
    payment: {
      extension_context: {
        extension_id: 'liverooms',
        source_id: p.id,
        wallet_id: 'wallet_00001'
      }
    }
  }
  assert.equal(f.app.recordPayment(event).recorded, true)
  assert.equal(f.app.recordPayment(event).recorded, true)
  const s = f.db.get('sessions', f.auth.session_id)
  s.admitted = false
  f.db.set('sessions', s)
  f.app.recordPayment(event)
  assert.equal(f.app.sessionStatus(f.auth).session.admitted, true)
  assert.equal(f.app.overview(f.auth).admission_sat, 100)
})

test('kick invalidates reconnect and late payment cannot revive admission', () => {
  const f = fixture(),
    p = f.pay()
  f.settle(p)
  f.app.startRoom(f.auth)
  f.app.moderate({...f.owner, target: f.auth.session_id, action: 'kick'})
  assert.throws(() => f.app.authorize(f.auth), /revoked/)
  assert.throws(() => f.app.join({...f.auth, name: 'Again'}), /revoked/)
  const stored = f.db.get('purchases', p.id)
  stored.status = 'pending'
  f.db.set('purchases', stored)
  const event = {
    extension: 'liverooms',
    status: 'success',
    pending: false,
    paymentHash: p.payment_hash,
    walletId: 'wallet_00001',
    payment: {
      extension_context: {
        extension_id: 'liverooms',
        source_id: p.id,
        wallet_id: 'wallet_00001'
      }
    }
  }
  f.app.recordPayment(event)
  assert.equal(f.app.sessionStatus(f.auth).session.admitted, false)
})

test('speaker approval, mute, revoke, and three-speaker limit are durable', () => {
  const f = fixture()
  f.settle(f.pay())
  f.app.startRoom(f.auth)
  f.app.requestSpeak(f.auth)
  f.app.moderate({...f.owner, target: f.auth.session_id, action: 'approve'})
  assert.equal(f.app.authorize(f.auth).session.role, 'speaker')
  f.app.moderate({...f.owner, target: f.auth.session_id, action: 'mute'})
  assert.equal(f.app.authorize(f.auth).session.muted, true)
  f.app.moderate({...f.owner, target: f.auth.session_id, action: 'revoke'})
  assert.equal(f.app.authorize(f.auth).session.role, 'viewer')
  for (let n = 0; n < 3; n++)
    f.db.set('sessions', {
      ...f.db.get('sessions', f.auth.session_id),
      id: 'speaker_0000' + n,
      role: 'speaker'
    })
  f.tick()
  f.app.requestSpeak(f.auth)
  assert.throws(
    () =>
      f.app.moderate({
        ...f.owner,
        target: f.auth.session_id,
        action: 'approve'
      }),
    /Three/
  )
})

test('highlight terms, settlement, deletion, destination and immutable retry are checked', () => {
  const f = fixture()
  f.settle(f.pay())
  f.app.startRoom(f.auth)
  f.tick()
  assert.throws(
    () => f.pay('highlight', {action_id: 'action_00002', text: 'Question?'}),
    /guarantee/
  )
  const p = f.pay('highlight', {
    action_id: 'action_00002',
    text: '<img src=x onerror=alert(1)>',
    acknowledge_no_answer: true
  })
  assert.throws(
    () => f.app.highlight({...f.auth, purchase_id: p.id}),
    /unavailable/
  )
  f.settle(p)
  assert.equal(
    f.app.highlight({...f.auth, purchase_id: p.id}).text,
    '<img src=x onerror=alert(1)>'
  )
  assert.throws(
    () =>
      f.pay('highlight', {
        action_id: 'action_00002',
        text: 'Changed',
        acknowledge_no_answer: true
      }),
    /Retry/
  )
  f.app.deleteHighlight({...f.owner, purchase_id: p.id})
  assert.throws(
    () => f.app.highlight({...f.auth, purchase_id: p.id}),
    /unavailable/
  )
  assert.throws(
    () =>
      f.app.destinations({
        ...f.owner,
        destinations: [
          {id: 'speaker_00001', name: 'X', wallet: 'foreign_wallet'}
        ]
      }),
    /receiving wallets/
  )
})

test('uncertain invoice creation does not create a second invoice on retry', () => {
  const f = fixture()
  let calls = 0
  f.host.invoice = () => {
    calls++
    throw Error('timeout')
  }
  assert.throws(() => f.pay(), /timeout/)
  assert.equal(f.pay().status, 'creating')
  assert.equal(calls, 1)
})

test('expired and failed states do not fulfil and later trusted settlement recovers', () => {
  const f = fixture(),
    p = f.pay(),
    row = f.db.get('purchases', p.id)
  row.expires_at = 1
  f.db.set('purchases', row)
  assert.equal(
    f.app.purchaseStatus({...f.auth, purchase_id: p.id}).status,
    'expired'
  )
  row.expires_at = 100000
  f.db.set('purchases', row)
  f.invoices.get(p.payment_hash).failed = true
  assert.equal(
    f.app.purchaseStatus({...f.auth, purchase_id: p.id}).status,
    'failed'
  )
  f.invoices.get(p.payment_hash).failed = false
  f.settle(p)
  assert.equal(f.app.sessionStatus(f.auth).session.admitted, true)
})
