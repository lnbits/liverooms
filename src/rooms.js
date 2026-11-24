import {
  InputError,
  fail,
  id,
  text,
  integer,
  endpoint,
  relay,
  relays,
  DEFAULT_RELAYS,
  publicRoom,
  sessionView,
  purchaseView
} from './domain.js'
import {invoiceExpiry} from './invoice.js'

// Every export is serialized by LNbits for this owner. Deploy one core worker.
// Side effects are recoverable from durable purchase/session rows, not JS globals.
export function createRooms(host) {
  const {db} = host
  const save = (table, row) => {
    db.set(table, row)
    return row
  }
  const room = key => {
    const r = db.get('rooms', id(key))
    if (!r) fail('Room unavailable.')
    return r
  }
  const session = (r, input, allowRevoked = false) => {
    const s = db.get('sessions', id(input.session_id))
    if (
      !s ||
      s.room_id !== r.id ||
      typeof input.token !== 'string' ||
      s.token !== input.token ||
      (!allowRevoked && s.revoked)
    )
      fail('Session unavailable or revoked.')
    return s
  }
  const hostSession = (r, input) => {
    const s = session(r, input)
    if (s.role !== 'host') fail('Only the organizer can do this.')
    return s
  }
  const purchase = (r, s, key) => {
    const p = db.get('purchases', id(key))
    if (!p || p.room_id !== r.id || p.session_id !== s.id)
      fail('Purchase unavailable.')
    return p
  }
  const fulfil = p => {
    if (p.status !== 'paid' || p.kind !== 'admission') return
    const s = db.get('sessions', p.session_id)
    // Settlement never revives a kicked identity or grants a speaker role.
    if (s && s.room_id === p.room_id && !s.revoked && !s.admitted)
      save('sessions', {...s, admitted: true, revision: s.revision + 1})
  }
  const settle = p => {
    if (!p.payment_hash) return p
    const status = host.invoiceStatus(p.payment_hash, p.id)
    if (Number(status.amountMsat) !== p.amount_sat * 1000)
      fail('Invoice amount mismatch.')
    if (status.paid && !status.pending && !status.failed) {
      if (p.status !== 'paid') {
        p.status = 'paid'
        save('purchases', p)
      }
      fulfil(p) // Also repairs a crash between receipt and admission writes.
    } else if (p.status !== 'paid') {
      const expired = p.expires_at > 0 && host.now() >= p.expires_at
      const next = expired ? 'expired' : status.failed ? 'failed' : 'pending'
      if (next !== p.status) {
        p.status = next
        save('purchases', p)
      }
    }
    return p
  }
  const allowed = (r, s) => {
    if (
      s.revoked ||
      !s.admitted ||
      r.status === 'ended' ||
      (s.role !== 'host' && r.status !== 'live')
    )
      fail('Admission is not active.')
  }
  return {
    metadata() {
      return {
        wallets: host
          .wallets()
          .filter(
            w =>
              w.receiving_ready &&
              ['lightning', 'lightning-shared'].includes(w.wallet_type)
          ),
        default_relays: DEFAULT_RELAYS
      }
    },
    listRooms() {
      return db
        .list('rooms', {}, 50, 0)
        .rows.map(r => ({...publicRoom(r), wallet: r.wallet}))
    },
    createRoom(input) {
      if (db.list('rooms', {}, 0, 0).total >= 50) fail('Room limit reached.')
      const wallet = id(input.wallet)
      if (
        !host
          .wallets()
          .some(
            w =>
              w.id === wallet &&
              w.receiving_ready &&
              ['lightning', 'lightning-shared'].includes(w.wallet_type)
          )
      )
        fail('Choose an available receiving wallet.')
      const rs = relays(input.relays || DEFAULT_RELAYS),
        br = relay(input.broadcaster_relay)
      if (!rs.includes(br)) rs.push(br)
      const r = {
        id: host.id('room'),
        title: text(input.title, 'title', 100),
        description: text(input.description || '', 'description', 1000, true),
        wallet,
        price_sat: integer(input.price_sat, 'admission price', 0, 1000000),
        highlight_sat: integer(
          input.highlight_sat,
          'highlight price',
          1,
          1000000
        ),
        status: 'draft',
        broadcaster_id: endpoint(input.broadcaster_id),
        broadcaster_relay: br,
        relays_json: JSON.stringify(rs),
        audience_limit: integer(
          input.audience_limit || 2,
          'audience limit',
          1,
          64
        ),
        created_at: host.now(),
        destinations_json: '[]'
      }
      save('rooms', r)
      return {...publicRoom(r), wallet}
    },
    getRoom(input) {
      return publicRoom(room(input.room_id))
    },
    hostSession(input) {
      const r = room(input.room_id)
      let s = db.list('sessions', {room_id: r.id, role: 'host'}, 1, 0).rows[0]
      if (!s)
        s = save('sessions', {
          id: host.id('host'),
          room_id: r.id,
          token: host.id('secret') + host.id('secret'),
          name: 'Host',
          role: 'host',
          admitted: true,
          revoked: false,
          muted: false,
          requested: false,
          revision: 1,
          created_at: host.now(),
          last_purchase: 0,
          last_request: 0
        })
      return {
        session: sessionView(s),
        token: s.token,
        room: publicRoom(r),
        wallet: r.wallet,
        destinations: JSON.parse(r.destinations_json)
      }
    },
    startRoom(input) {
      const r = room(input.room_id)
      if (r.status === 'ended')
        fail('This session has ended. Create a new room.')
      r.status = 'live'
      save('rooms', r)
      return publicRoom(r)
    },
    endRoom(input) {
      const r = room(input.room_id)
      r.status = 'ended'
      save('rooms', r)
      return publicRoom(r)
    },
    destinations(input) {
      const r = room(input.room_id)
      if (!Array.isArray(input.destinations) || input.destinations.length > 3)
        fail('Configure at most three speaker destinations.')
      const wallets = host.wallets()
      const ds = input.destinations.map(d => {
        const wallet = id(d.wallet)
        if (
          !wallets.some(
            w =>
              w.id === wallet &&
              w.receiving_ready &&
              ['lightning', 'lightning-shared'].includes(w.wallet_type)
          )
        )
          fail('Speaker destinations must be receiving wallets you can manage.')
        return {
          id: id(d.id),
          name: text(d.name, 'speaker destination name', 40),
          wallet
        }
      })
      if (new Set(ds.map(d => d.id)).size !== ds.length)
        fail('Duplicate destination.')
      r.destinations_json = JSON.stringify(ds)
      save('rooms', r)
      return ds
    },
    join(input) {
      const r = room(input.room_id)
      if (r.status === 'ended') fail('This room has ended.')
      const sid = id(input.session_id),
        token = text(input.token, 'session credential', 128)
      if (!/^[a-f0-9]{64}$/.test(token)) fail('Invalid session credential.')
      const previous = db.get('sessions', sid)
      if (previous) {
        const s = session(r, input)
        return sessionView(s)
      }
      if (db.list('sessions', {room_id: r.id}, 0, 0).total >= 5000)
        fail('Room session limit reached.')
      const s = {
        id: sid,
        room_id: r.id,
        token,
        name: text(input.name, 'display name', 40),
        role: 'viewer',
        admitted: r.price_sat === 0,
        revoked: false,
        muted: false,
        requested: false,
        revision: 1,
        created_at: host.now(),
        last_purchase: 0,
        last_request: 0
      }
      save('sessions', s)
      return sessionView(s)
    },
    sessionStatus(input) {
      const r = room(input.room_id),
        s = session(r, input, true)
      return {
        room: publicRoom(r),
        session: sessionView(s),
        destinations: [
          {id: 'host', name: 'Host'},
          ...JSON.parse(r.destinations_json).map(({id, name}) => ({id, name}))
        ]
      }
    },
    authorize(input) {
      const r = room(input.room_id),
        s = session(r, input)
      allowed(r, s)
      return {room: publicRoom(r), session: sessionView(s)}
    },
    policy(input) {
      const r = room(input.room_id),
        caller = session(r, input)
      allowed(r, caller)
      if (!Array.isArray(input.session_ids) || input.session_ids.length > 65)
        fail('Invalid participant list.')
      return {
        room: publicRoom(r),
        sessions: input.session_ids
          .map(key => db.get('sessions', id(key)))
          .filter(s => s && s.room_id === r.id)
          .map(sessionView)
      }
    },
    requestSpeak(input) {
      const r = room(input.room_id),
        s = session(r, input)
      allowed(r, s)
      if (s.role === 'host' || s.role === 'speaker')
        fail('You already have speaking rights.')
      if (host.now() - s.last_request < 10)
        fail('Wait before requesting again.')
      s.requested = true
      s.last_request = host.now()
      save('sessions', s)
      return sessionView(s)
    },
    moderate(input) {
      const r = room(input.room_id)
      hostSession(r, input)
      if (r.status === 'ended') fail('Room ended.')
      if (input.action === 'end') {
        r.status = 'ended'
        save('rooms', r)
        return {room: publicRoom(r)}
      }
      const s = db.get('sessions', id(input.target))
      if (!s || s.room_id !== r.id || s.role === 'host')
        fail('Participant unavailable.')
      if (s.revoked) fail('Participant revoked.')
      if (input.action === 'approve') {
        if (!s.requested || !s.admitted) fail('No active speaker request.')
        if (
          db.list(
            'sessions',
            {room_id: r.id, role: 'speaker', revoked: false},
            0,
            0
          ).total >= 3
        )
          fail('Three guest speakers are already approved.')
        s.role = 'speaker'
        s.requested = false
        s.muted = false
      } else if (input.action === 'reject') s.requested = false
      else if (input.action === 'revoke') {
        s.role = 'viewer'
        s.requested = false
        s.muted = true
      } else if (input.action === 'mute') s.muted = true
      else if (input.action === 'allow-unmute') s.muted = false
      else if (input.action === 'kick') {
        s.revoked = true
        s.admitted = false
        s.requested = false
        s.role = 'viewer'
        s.muted = true
      } else fail('Unknown moderation action.')
      s.revision++
      save('sessions', s)
      return {session: sessionView(s)}
    },
    createPurchase(input) {
      const r = room(input.room_id),
        s = session(r, input)
      if (r.status === 'ended') fail('Room ended.')
      const kind = input.kind,
        action = id(input.action_id)
      if (!['admission', 'tip', 'highlight'].includes(kind))
        fail('Invalid purchase kind.')
      if (kind !== 'admission' && !s.admitted) fail('Join before purchasing.')
      const recipient =
        kind === 'tip'
          ? text(input.recipient || 'host', 'recipient', 100)
          : 'host'
      const destination =
        recipient === 'host'
          ? {wallet: r.wallet}
          : JSON.parse(r.destinations_json).find(d => d.id === recipient)
      if (!destination) fail('Tip destination unavailable.')
      const amount =
        kind === 'admission'
          ? r.price_sat
          : kind === 'highlight'
            ? r.highlight_sat
            : integer(input.amount_sat, 'tip', 1, 1000000)
      if (!amount) fail('This room is free.')
      const message =
        kind === 'highlight'
          ? text(input.text, 'highlighted question', 500)
          : ''
      if (kind === 'highlight' && input.acknowledge_no_answer !== true)
        fail('A highlight does not guarantee an answer. Confirm before paying.')
      const prior = db.list(
        'purchases',
        {room_id: r.id, session_id: s.id, action_id: action},
        1,
        0
      ).rows[0]
      if (prior) {
        if (
          prior.kind !== kind ||
          prior.recipient !== recipient ||
          prior.amount_sat !== amount ||
          prior.text !== message
        )
          fail('Retry does not match this purchase.')
        return purchaseView(settle(prior))
      }
      if (kind === 'admission') {
        const admission = db.list(
          'purchases',
          {room_id: r.id, session_id: s.id, kind},
          1,
          0
        ).rows[0]
        if (admission) return purchaseView(settle(admission))
        if (s.admitted) fail('This session is already admitted.')
      }
      if (host.now() - s.last_purchase < 3)
        fail('Wait before creating another invoice.')
      if (db.list('purchases', {room_id: r.id}, 0, 0).total >= 1000)
        fail('Room purchase limit reached.')
      const p = {
        id: host.id('purchase'),
        room_id: r.id,
        session_id: s.id,
        name: s.name,
        action_id: action,
        kind,
        recipient,
        wallet: destination.wallet,
        amount_sat: amount,
        text: message,
        status: 'creating',
        payment_hash: '',
        payment_request: '',
        created_at: host.now(),
        expires_at: 0,
        deleted: false
      }
      save('purchases', p)
      s.last_purchase = host.now()
      save('sessions', s)
      // An uncertain call must never be retried as a second invoice. A trusted
      // event can still fill the original receipt after a host timeout/crash.
      const invoice = host.invoice(p.id, amount, `${r.title}: ${kind}`)
      p.payment_hash = invoice.paymentHash
      p.payment_request = invoice.paymentRequest
      p.expires_at = invoiceExpiry(invoice.paymentRequest)
      p.status = 'pending'
      save('purchases', p)
      return purchaseView(p)
    },
    purchaseStatus(input) {
      const r = room(input.room_id),
        s = session(r, input)
      return purchaseView(settle(purchase(r, s, input.purchase_id)))
    },
    purchaseHistory(input) {
      const r = room(input.room_id),
        s = session(r, input)
      return db
        .list('purchases', {room_id: r.id, session_id: s.id}, 50, 0)
        .rows.map(purchaseView)
    },
    highlight(input) {
      const r = room(input.room_id),
        s = session(r, input)
      allowed(r, s)
      const p = settle(purchase(r, s, input.purchase_id))
      if (p.kind !== 'highlight' || p.status !== 'paid' || p.deleted)
        fail('Paid highlight unavailable.')
      return {
        id: p.id,
        name: s.name,
        text: p.text,
        timestamp: p.created_at,
        highlighted: true,
        amount_sat: p.amount_sat
      }
    },
    highlights(input) {
      const r = room(input.room_id),
        s = session(r, input)
      allowed(r, s)
      // The paid purchase itself is the canonical highlighted message. Restarts
      // recover these IDs; replay is an upsert, never a second fulfilment.
      return db
        .list(
          'purchases',
          {room_id: r.id, kind: 'highlight', status: 'paid', deleted: false},
          100,
          0
        )
        .rows.map(p => ({
          id: p.id,
          name: p.name,
          text: p.text,
          timestamp: p.created_at,
          highlighted: true,
          amount_sat: p.amount_sat
        }))
    },
    deleteHighlight(input) {
      const r = room(input.room_id)
      hostSession(r, input)
      const p = db.get('purchases', id(input.purchase_id))
      if (!p || p.room_id !== r.id || p.kind !== 'highlight')
        fail('Highlight unavailable.')
      p.deleted = true
      save('purchases', p)
      return {deleted: true}
    },
    overview(input) {
      const r = room(input.room_id),
        rows = db.list('purchases', {room_id: r.id}, 1000, 0).rows
      const settled = rows.filter(p => p.status === 'paid')
      return {
        room: publicRoom(r),
        cumulative_joins:
          db.list('sessions', {room_id: r.id, role: 'viewer'}, 0, 0).total +
          db.list('sessions', {room_id: r.id, role: 'speaker'}, 0, 0).total,
        admission_sat: settled
          .filter(p => p.kind === 'admission')
          .reduce((a, p) => a + p.amount_sat, 0),
        tip_sat: settled
          .filter(p => p.kind === 'tip')
          .reduce((a, p) => a + p.amount_sat, 0),
        highlight_sat: settled
          .filter(p => p.kind === 'highlight')
          .reduce((a, p) => a + p.amount_sat, 0),
        pending_purchases: rows.filter(p =>
          ['creating', 'pending'].includes(p.status)
        ).length
      }
    },
    recordPayment(event) {
      const b = event.payment?.extension_context
      if (
        event.extension !== 'liverooms' ||
        b?.extension_id !== 'liverooms' ||
        event.pending ||
        event.status !== 'success'
      )
        return {ignored: true}
      const p = db.get('purchases', b.source_id)
      if (
        !p ||
        b.wallet_id !== event.walletId ||
        (p.payment_hash && p.payment_hash !== event.paymentHash)
      )
        return {ignored: true}
      // Core binds the immutable payment destination to this saved purchase's
      // wallet, resolving shared-wallet aliases to their source wallet ID.
      const result = host.invoiceStatus(event.paymentHash, p.id)
      if (
        !result.paid ||
        result.pending ||
        result.failed ||
        Number(result.amountMsat) !== p.amount_sat * 1000
      )
        return {ignored: true}
      p.payment_hash = event.paymentHash
      p.status = 'paid'
      save('purchases', p)
      fulfil(p)
      return {recorded: true}
    }
  }
}

export function invoke(app, method, raw) {
  try {
    const data = JSON.parse(raw)
    if (!data || typeof data !== 'object' || Array.isArray(data))
      fail('Expected an object.')
    return JSON.stringify({ok: true, data: app[method](data)})
  } catch (error) {
    return JSON.stringify({
      ok: false,
      error:
        error instanceof InputError
          ? error.message
          : 'Operation could not be completed. Keep the session and check its status before retrying.'
    })
  }
}
