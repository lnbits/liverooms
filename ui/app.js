import {connectBrowser} from '/ext-assets/liverooms/_lnbits/browser-sdk.mjs'
import {RoomRuntime} from './runtime.js'
import {DEFAULT_RELAYS, relay} from '../src/domain.js'

const {h, reactive, createApp} = window.Vue,
  Q = window.Quasar
const state = reactive({
  loading: true,
  busy: false,
  error: '',
  notice: '',
  public: false,
  rooms: [],
  wallets: [],
  room: null,
  session: null,
  auth: null,
  name: '',
  connected: false,
  connecting: false,
  participants: [],
  messages: [],
  reactions: [],
  relayStatus: [],
  relayInput: '',
  relays: [...DEFAULT_RELAYS],
  camera: false,
  microphone: false,
  screen: false,
  chat: '',
  tip: 21,
  recipient: 'host',
  question: '',
  terms: false,
  purchase: null,
  history: [],
  overview: null,
  destinations: [],
  speakerName: '',
  speakerWallet: '',
  support: null,
  form: {
    title: '',
    description: '',
    wallet: '',
    price_sat: 0,
    highlight_sat: 100,
    broadcaster_id: '',
    broadcaster_relay: DEFAULT_RELAYS[2],
    audience_limit: 2
  }
})
let browser, runtime, poll, identityKey
let refreshing = false,
  sessionSyncedAt = 0,
  overviewSyncedAt = 0
const secret = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(32)), v =>
    v.toString(16).padStart(2, '0')
  ).join('')
const uid = () => crypto.randomUUID().replaceAll('-', '')
async function api(path, body = null, method = body ? 'POST' : 'GET') {
  const result = await browser.request('api', {
    path: '/api/v1/ext/liverooms' + path,
    method,
    body: body === null ? null : JSON.parse(JSON.stringify(body))
  })
  if (result?.ok !== true)
    throw Error(result?.error || 'LNbits could not complete the request.')
  return result.data
}
const roomApi = (route, extra = {}) =>
  api(`/room/${state.room.id}/${route}`, {...state.auth, ...extra})
async function run(action) {
  if (state.busy) return
  state.busy = true
  state.error = ''
  try {
    await action()
  } catch (e) {
    state.error = e.message || 'The operation failed.'
  } finally {
    state.busy = false
  }
}
function event(e) {
  if (e.type === 'welcome') {
    state.connected = true
    state.connecting = false
    state.session = e.session
    state.messages = e.messages
    state.notice =
      'Connected through Iroh. Playback appears in the LNbits media panel above; press Play if needed.'
  } else if (e.type === 'presence') state.participants = e.participants
  else if (e.type === 'chat') {
    if (!state.messages.some(m => m.id === e.message.id))
      state.messages.push(e.message)
    state.messages = state.messages.slice(-200)
  } else if (e.type === 'delete')
    state.messages = state.messages.filter(m => m.id !== e.id)
  else if (e.type === 'reaction') {
    state.reactions.push({id: uid(), emoji: e.emoji, name: e.name})
    state.reactions = state.reactions.slice(-8)
    setTimeout(() => state.reactions.shift(), 3000)
  } else if (e.type === 'rights') {
    state.session = e.session
    state.notice =
      e.session.role === 'speaker'
        ? 'You may speak. Choose camera or microphone to share your devices.'
        : 'Your speaking permissions changed.'
  } else if (e.type === 'capture') {
    state.camera = e.camera
    state.microphone = e.microphone
    if (e.reason) state.notice = 'Device sharing ended: ' + e.reason
  } else if (e.type === 'screen') state.screen = e.active
  else if (e.type === 'relay') {
    state.relayStatus = state.relayStatus.filter(r => r.url !== e.url)
    state.relayStatus.push(e)
  } else if (['closed', 'connection-error'].includes(e.type))
    state.error = e.reason || e.message
  else if (e.type === 'disconnected') {
    state.notice = ''
    state.connected = false
    state.connecting = false
    state.camera = false
    state.microphone = false
    state.screen = false
    state.participants = []
  } else if (e.type === 'playback-ended')
    state.notice = `${e.name}'s playback stopped (${e.reason}). Reconnect if it does not recover.`
}
async function init() {
  try {
    browser = await connectBrowser()
    const context = await browser.request('context')
    state.public = context.public
    Q.Dark.set(context.theme?.dark === true)
    for (const [name, value] of Object.entries(context.theme?.colors || {}))
      if (
        [
          'primary',
          'secondary',
          'accent',
          'positive',
          'negative',
          'info',
          'warning',
          'dark',
          'dark-page'
        ].includes(name) &&
        CSS.supports('color', value)
      )
        document.body.style.setProperty('--q-' + name, value)
    runtime = new RoomRuntime(browser, event)
    state.support = await browser.capabilities()
    if (context.public) {
      const roomId = context.routeParams.room_id
      state.room = await api(`/room/${encodeURIComponent(roomId)}`)
      state.relays = state.room.relays
      identityKey = 'identity.' + roomId
      let saved
      try {
        saved = JSON.parse(
          (await browser.request('storage.local.get', {key: identityKey}))
            .value || 'null'
        )
      } catch (_) {
        state.notice =
          'Persistent browser storage is unavailable. Keep this tab open to retain admission.'
      }
      if (saved) {
        state.auth = saved
        const status = await roomApi('session')
        state.session = status.session
        state.name = status.session.name
        state.destinations = status.destinations
        await history()
      }
    } else {
      const meta = await api('/metadata')
      state.wallets = meta.wallets
      state.form.wallet = meta.wallets[0]?.id || ''
      state.speakerWallet = meta.wallets[0]?.id || ''
      state.rooms = await api('/rooms')
    }
    poll = setInterval(() => refresh(false).catch(() => {}), 5000)
  } catch (e) {
    state.error = e.message
  } finally {
    state.loading = false
  }
}
async function join() {
  state.auth ||= {room_id: state.room.id, session_id: uid(), token: secret()}
  try {
    await browser.request('storage.local.set', {
      key: identityKey,
      value: JSON.stringify(state.auth)
    })
  } catch (_) {
    state.notice =
      'This session is only saved in this tab. Keep it open until the room ends.'
  }
  state.session = await roomApi('join', {name: state.name})
  const status = await roomApi('session')
  state.destinations = status.destinations
}
async function openStudio(room) {
  await runtime.leave()
  const data = await api('/host/session', {room_id: room.id})
  state.room = data.room
  state.session = data.session
  state.auth = {
    room_id: room.id,
    session_id: data.session.id,
    token: data.token
  }
  state.relays = room.relays
  state.destinations = data.destinations
  state.overview = await api('/host/overview', {room_id: room.id})
}
async function createRoom() {
  const room = await api('/rooms', {
    ...state.form,
    price_sat: Number(state.form.price_sat),
    highlight_sat: Number(state.form.highlight_sat),
    audience_limit: Number(state.form.audience_limit),
    relays: state.relays
  })
  state.rooms = await api('/rooms')
  await openStudio(room)
}
async function connect() {
  state.connecting = true
  state.error = ''
  try {
    await runtime.connect(state.room, state.auth, state.relays)
  } catch (e) {
    state.connecting = false
    throw e
  }
}
async function start() {
  state.room = await api('/host/start', {room_id: state.room.id})
  await connect()
}
async function end() {
  if (state.connected) await runtime.send({type: 'moderate', action: 'end'})
  else state.room = await api('/host/end', {room_id: state.room.id})
  await runtime.leave()
  await refresh()
}
async function refresh(force = true) {
  if (!state.auth || state.busy || refreshing || state.connecting) return
  refreshing = true
  try {
    // Connected clients receive authoritative rights and presence over Iroh.
    // Refresh configuration occasionally, without one backend poll per viewer
    // every few seconds competing with the broadcaster's admission checks.
    if (force || !state.connected || Date.now() - sessionSyncedAt >= 30000) {
      const current = await roomApi('session')
      sessionSyncedAt = Date.now()
      state.session = current.session
      state.room = current.room
      if (state.public) state.destinations = current.destinations
      if (current.session.revoked || current.room.status === 'ended')
        await runtime.leave()
    }
    if (!state.public && (force || Date.now() - overviewSyncedAt >= 10000)) {
      state.overview = await api('/host/overview', {room_id: state.room.id})
      overviewSyncedAt = Date.now()
    }
    if (state.purchase && state.purchase.status !== 'paid')
      state.purchase = await roomApi('purchase/status', {
        purchase_id: state.purchase.id
      })
  } finally {
    refreshing = false
  }
}
async function history() {
  state.history = await roomApi('purchases')
  state.purchase =
    state.history.find(p => p.kind === 'admission' && p.status !== 'paid') ||
    null
}
async function buy(kind) {
  const attempt = {
    kind,
    action_id: uid(),
    recipient: state.recipient,
    amount_sat: Number(state.tip),
    text: state.question,
    acknowledge_no_answer: state.terms
  }
  // Persist request identity before calling the invoice API. The same attempt
  // can be recovered after navigation, timeout, or an uncertain response.
  const key = 'purchase.' + state.room.id
  let saved
  try {
    saved = JSON.parse(
      (await browser.request('storage.local.get', {key})).value || 'null'
    )
  } catch (_) {}
  const request = saved || attempt
  try {
    await browser.request('storage.local.set', {
      key,
      value: JSON.stringify(request)
    })
  } catch (_) {}
  state.purchase = await roomApi('purchase', request)
  await browser.request('storage.local.remove', {key}).catch(() => {})
  await historyPreservingPurchase()
}
async function historyPreservingPurchase() {
  state.history = await roomApi('purchases')
}
async function highlight() {
  await runtime.send({type: 'highlight', purchase_id: state.purchase.id})
  state.notice = 'Highlighted question delivered. An answer is not guaranteed.'
}
async function sendChat() {
  const text = state.chat
  await runtime.send({type: 'chat', id: uid(), text})
  state.chat = ''
}
async function moderation(action, target) {
  await runtime.send({type: 'moderate', action, target})
}
function addRelay() {
  const value = relay(state.relayInput.trim().replace(/\/?$/, '/'))
  if (!state.relays.includes(value)) state.relays.push(value)
  state.relayInput = ''
  state.notice =
    'New relay origins must also be declared and approved by the administrator. LNbits will ask for device permission when connecting.'
}
async function destination() {
  const ds = [
    ...state.destinations,
    {id: uid(), name: state.speakerName, wallet: state.speakerWallet}
  ]
  state.destinations = await api('/host/destinations', {
    room_id: state.room.id,
    destinations: ds
  })
  state.speakerName = ''
}

const btn = (label, action, props = {}) =>
  h(Q.QBtn, {
    label,
    noCaps: true,
    unelevated: true,
    color: 'primary',
    onClick: () => run(action),
    ...props,
    disable: state.busy || props.disable === true
  })
const field = (label, value, set, props = {}) =>
  h(Q.QInput, {
    label,
    modelValue: value,
    'onUpdate:modelValue': set,
    outlined: true,
    dense: true,
    ...props
  })
const select = (label, value, set, options) =>
  h(Q.QSelect, {
    label,
    modelValue: value,
    'onUpdate:modelValue': set,
    options,
    optionValue: 'id',
    optionLabel: 'name',
    emitValue: true,
    mapOptions: true,
    outlined: true,
    dense: true
  })
const paragraph = (value, cls = 'lr-muted') => h('p', {class: cls}, value)
const card = (title, children) =>
  h('section', {class: 'lr-card'}, [h('h2', title), ...children])
const stat = (label, value) =>
  h('div', {class: 'lr-stat'}, [
    h('strong', String(value)),
    h('span', {class: 'lr-muted'}, label)
  ])
const badge = (text, live = false) =>
  h('span', {class: ['lr-badge', live ? 'live' : '']}, text)
function relayPanel() {
  return card('Relay settings', [
    paragraph(
      'Relays carry encrypted Iroh traffic. The room broadcaster controls admission and publishing.'
    ),
    ...state.relays.map(url =>
      h('div', {class: 'lr-row lr-spread lr-relay', key: url}, [
        h('span', url),
        btn(
          'Remove',
          () => {
            state.relays = state.relays.filter(r => r !== url)
          },
          {
            flat: true,
            size: 'sm',
            disable: state.connected || state.relays.length === 1
          }
        )
      ])
    ),
    field('Custom HTTPS relay', state.relayInput, v => (state.relayInput = v), {
      placeholder: 'https://relay.example.com/'
    }),
    h('div', {class: 'lr-row q-mt-sm'}, [
      btn('Add relay', addRelay, {outline: true, disable: state.connected}),
      btn(
        'Restore defaults',
        () => {
          state.relays = [...DEFAULT_RELAYS]
        },
        {flat: true, disable: state.connected}
      )
    ]),
    ...state.relayStatus.map(r =>
      paragraph(
        `${r.state === 'connected' ? 'Connected' : 'Connection failed'}: ${r.url}${r.reason ? ' · ' + r.reason : ''}`,
        'lr-relay'
      )
    )
  ])
}
function dashboard() {
  return h('div', {class: 'lr-grid'}, [
    card('Create a room', [
      h('div', {class: 'lr-stack'}, [
        field('Room title', state.form.title, v => (state.form.title = v), {
          maxlength: 100
        }),
        field(
          'Description',
          state.form.description,
          v => (state.form.description = v),
          {type: 'textarea', maxlength: 1000, rows: 3}
        ),
        select(
          'Receiving wallet',
          state.form.wallet,
          v => (state.form.wallet = v),
          state.wallets
        ),
        h('div', {class: 'lr-form-grid'}, [
          field(
            'Admission (sats, 0 = free)',
            state.form.price_sat,
            v => (state.form.price_sat = v),
            {type: 'number', min: 0}
          ),
          field(
            'Highlighted question (sats)',
            state.form.highlight_sat,
            v => (state.form.highlight_sat = v),
            {type: 'number', min: 1}
          )
        ]),
        field(
          'Broadcaster endpoint ID',
          state.form.broadcaster_id,
          v => (state.form.broadcaster_id = v),
          {maxlength: 64}
        ),
        field(
          'Broadcaster HTTPS relay',
          state.form.broadcaster_relay,
          v => (state.form.broadcaster_relay = v)
        ),
        field(
          'Audience limit',
          state.form.audience_limit,
          v => (state.form.audience_limit = v),
          {type: 'number', min: 1, max: 64}
        ),
        paragraph(
          'Run the companion broadcaster and paste its endpoint and relay. Start with 2 guests; increase only after measuring your server and network.'
        ),
        btn('Create room', createRoom)
      ])
    ]),
    h('div', [
      card('Your rooms', [
        state.rooms.length
          ? h(
              'div',
              {class: 'lr-room-list'},
              state.rooms.map(r =>
                h('div', {class: 'lr-room-tile', key: r.id}, [
                  h('h3', r.title),
                  h('div', {class: 'lr-row lr-spread'}, [
                    badge(r.status, r.status === 'live'),
                    btn('Open studio', () => openStudio(r), {outline: true})
                  ])
                ])
              )
            )
          : paragraph('Your rooms will appear here.')
      ]),
      relayPanel()
    ])
  ])
}
function mediaPanel() {
  const host = state.session?.role === 'host',
    speaker = ['host', 'speaker'].includes(state.session?.role)
  return card(host ? 'Host studio' : 'Live session', [
    h('div', {class: 'lr-stage'}, [
      h(
        'span',
        {class: 'material-icons', 'aria-hidden': 'true'},
        state.connected ? 'sensors' : 'video_camera_front'
      ),
      h(
        'strong',
        state.connected
          ? 'Connected through Iroh'
          : state.connecting
            ? 'Connecting to the broadcaster…'
            : state.room.status === 'live'
              ? 'The room is live'
              : 'Ready when you are'
      ),
      h(
        'span',
        state.connected
          ? 'Audio and video play in the trusted LNbits panel above this room.'
          : 'Device previews open in the trusted LNbits panel. You control what you share.'
      )
    ]),
    h('div', {class: 'lr-row q-mb-md'}, [
      badge(state.connected ? 'Connected' : 'Disconnected', state.connected),
      badge(state.camera ? 'Camera on' : 'Camera off', state.camera),
      badge(
        state.microphone ? 'Microphone on' : 'Microphone off',
        state.microphone
      ),
      state.screen ? badge('Screen sharing', true) : null
    ]),
    state.session?.revoked
      ? paragraph(
          'The host revoked this session. Its credential can no longer enter this room.'
        )
      : h('div', {class: 'lr-actions'}, [
          !state.session
            ? null
            : host && state.room.status === 'draft'
              ? btn('Go live', start)
              : state.room.status === 'live' && !state.connected
                ? btn(
                    state.connecting ? 'Connecting…' : 'Connect to room',
                    connect,
                    {disable: state.connecting || !state.session.admitted}
                  )
                : null,
          speaker
            ? btn(
                state.camera ? 'Turn camera off' : 'Preview / enable camera',
                () => runtime.preview(!state.camera, state.microphone),
                {outline: true, disable: !state.support?.capture}
              )
            : null,
          speaker
            ? btn(
                state.microphone ? 'Turn microphone off' : 'Enable microphone',
                () => runtime.preview(state.camera, !state.microphone),
                {
                  outline: true,
                  disable: !state.support?.capture || state.session?.muted
                }
              )
            : null,
          host && state.connected
            ? btn(
                state.screen ? 'Stop screen sharing' : 'Share screen',
                () => runtime.screen(),
                {outline: true, disable: !state.support?.screen}
              )
            : null,
          state.connected && !speaker
            ? btn('Request to speak', () => runtime.send({type: 'speak'}), {
                outline: true
              })
            : null,
          state.connected
            ? btn('Leave', () => runtime.leave(), {flat: true})
            : null,
          host && state.room.status !== 'ended'
            ? btn('End room', end, {color: 'negative', flat: true})
            : null
        ]),
    !state.support?.capture
      ? paragraph(
          'This browser cannot capture camera or microphone here. You can still join as a viewer if playback is supported.'
        )
      : null,
    speaker && state.session?.role !== 'host'
      ? paragraph(
          'Speaking approval does not start your devices. Use the camera or microphone controls when you are ready.'
        )
      : null,
    state.session?.requested
      ? paragraph('Your speaker request is waiting for the host.')
      : null,
    state.session?.muted
      ? paragraph(
          'The host muted you. They must allow unmuting before you can choose to enable your microphone.'
        )
      : null
  ])
}
function participants() {
  return card('People in the room', [
    paragraph('Live presence — disconnected participants are excluded.'),
    ...state.participants.map(p =>
      h('div', {class: 'lr-person', key: p.id}, [
        h('div', {class: 'lr-row lr-spread'}, [
          h('strong', p.name),
          badge(p.requested ? 'Requested to speak' : p.role)
        ]),
        state.session?.role === 'host' && p.role !== 'host'
          ? h('div', {class: 'lr-actions'}, [
              p.requested
                ? btn('Approve', () => moderation('approve', p.id), {
                    size: 'sm'
                  })
                : null,
              p.requested
                ? btn('Reject', () => moderation('reject', p.id), {
                    size: 'sm',
                    flat: true
                  })
                : null,
              p.role === 'speaker'
                ? btn(
                    p.muted ? 'Allow unmuting' : 'Mute',
                    () => moderation(p.muted ? 'allow-unmute' : 'mute', p.id),
                    {size: 'sm', outline: true}
                  )
                : null,
              p.role === 'speaker'
                ? btn('Revoke speaking', () => moderation('revoke', p.id), {
                    size: 'sm',
                    flat: true
                  })
                : null,
              btn('Kick', () => moderation('kick', p.id), {
                size: 'sm',
                flat: true,
                color: 'negative'
              })
            ])
          : null
      ])
    ),
    state.participants.length
      ? null
      : paragraph('Connect to see current viewers and speakers.')
  ])
}
function chat() {
  return card('Room chat', [
    h(
      'div',
      {class: 'lr-chat', 'aria-live': 'polite'},
      state.messages.map(m =>
        h(
          'article',
          {class: ['lr-message', m.highlighted ? 'highlight' : ''], key: m.id},
          [
            h('strong', m.name),
            h(
              'time',
              new Date(m.timestamp * 1000).toLocaleTimeString([], {
                hour: '2-digit',
                minute: '2-digit'
              })
            ),
            m.highlighted ? h('span', ' · ⚡ ' + m.amount_sat + ' sats') : null,
            h('p', m.text),
            state.session?.role === 'host'
              ? btn('Delete', () => runtime.send({type: 'delete', id: m.id}), {
                  flat: true,
                  size: 'sm',
                  color: 'negative'
                })
              : null
          ]
        )
      )
    ),
    h(
      'div',
      {class: 'lr-reactions', 'aria-live': 'polite'},
      state.reactions.map(r =>
        h('span', {key: r.id, title: r.name}, r.emoji + ' ')
      )
    ),
    field('Message', state.chat, v => (state.chat = v), {
      maxlength: 500,
      disable: !state.connected
    }),
    h('div', {class: 'lr-row q-mt-sm'}, [
      btn('Send', sendChat, {disable: !state.connected || !state.chat.trim()}),
      ...['❤️', '⚡', '👏', '🔥', '😂', '👍'].map(emoji =>
        btn(emoji, () => runtime.send({type: 'reaction', emoji}), {
          flat: true,
          size: 'sm',
          disable: !state.connected,
          'aria-label': 'React ' + emoji
        })
      )
    ])
  ])
}
function invoice() {
  const p = state.purchase
  if (!p) return null
  return card('Lightning payment', [
    h('div', {class: 'lr-row lr-spread'}, [
      h('strong', p.amount_sat + ' sats · ' + p.kind),
      badge(p.status, p.status === 'paid')
    ]),
    p.payment_request && ['pending', 'expired'].includes(p.status)
      ? h('div', {class: 'lr-qr q-mt-md'}, [
          h(window.QrcodeVue.QrcodeCanvas || window.QrcodeVue.default, {
            value: p.payment_request,
            size: 200,
            level: 'M'
          })
        ])
      : null,
    p.payment_request
      ? h('pre', {class: 'lr-invoice'}, p.payment_request)
      : null,
    p.status === 'creating'
      ? paragraph(
          'Invoice creation is unconfirmed. Keep this receipt. Do not create or pay a second invoice.'
        )
      : null,
    p.status === 'expired'
      ? paragraph(
          'This invoice has expired. Do not pay it. A late settlement will still be reconciled.'
        )
      : null,
    p.kind === 'highlight' && p.status === 'paid'
      ? btn('Show paid question in chat', highlight, {
          disable: !state.connected
        })
      : null,
    btn(
      'Check payment',
      async () => {
        state.purchase = await roomApi('purchase/status', {purchase_id: p.id})
        await refresh()
      },
      {outline: true}
    ),
    paragraph(
      'Settlement is checked by LNbits. No wallet keys or automatic spending are used.'
    )
  ])
}
function payments() {
  return card('Support the conversation', [
    select('Tip destination', state.recipient, v => (state.recipient = v), [
      {id: 'host', name: 'Host'},
      ...state.destinations.filter(d => d.id !== 'host')
    ]),
    h('div', {class: 'lr-row q-mt-md q-mb-lg'}, [
      field('Tip (sats)', state.tip, v => (state.tip = v), {
        type: 'number',
        min: 1
      }),
      btn('Create tip invoice', () => buy('tip'))
    ]),
    field('Highlighted question', state.question, v => (state.question = v), {
      maxlength: 500,
      type: 'textarea',
      rows: 2
    }),
    h(Q.QCheckbox, {
      modelValue: state.terms,
      'onUpdate:modelValue': v => (state.terms = v),
      label: 'I understand highlighting does not guarantee an answer.'
    }),
    btn(
      `Highlight · ${state.room.highlight_sat} sats`,
      () => buy('highlight'),
      {disable: !state.terms || !state.question.trim()}
    ),
    state.history.length
      ? h('details', {class: 'q-mt-md'}, [
          h('summary', 'Your purchases'),
          ...state.history.map(p =>
            h('div', {class: 'lr-row lr-spread q-mt-sm', key: p.id}, [
              h('span', `${p.kind} · ${p.amount_sat} sats · ${p.status}`),
              btn(
                'View',
                async () => {
                  state.purchase = await roomApi('purchase/status', {
                    purchase_id: p.id
                  })
                },
                {flat: true, size: 'sm'}
              )
            ])
          )
        ])
      : null
  ])
}
function roomView() {
  const host = !state.public,
    s = state.overview
  return h('div', [
    host
      ? h('div', {class: 'lr-stats'}, [
          stat(
            'Connected viewers',
            state.participants.filter(p => p.role === 'viewer').length
          ),
          stat(
            'Current speakers',
            state.participants.filter(p => ['host', 'speaker'].includes(p.role))
              .length
          ),
          stat(
            'Pending speaker requests',
            state.participants.filter(p => p.requested).length
          ),
          stat('Settled admission', `${s?.admission_sat || 0} sats`),
          stat('Settled tips', `${s?.tip_sat || 0} sats`),
          stat('Cumulative joins', s?.cumulative_joins || 0)
        ])
      : null,
    h('div', {class: 'lr-grid'}, [
      h('div', [
        card(state.room.title, [
          badge(state.room.status, state.room.status === 'live'),
          paragraph(state.room.description, 'lr-description'),
          host
            ? h('div', [
                paragraph('Share this guest link:'),
                h(
                  'code',
                  {class: 'lr-link'},
                  new URL(
                    '/ext/liverooms/room/' + state.room.id,
                    document.baseURI
                  ).href
                ),
                paragraph(
                  `${s?.pending_purchases || 0} pending purchases · ${s?.highlight_sat || 0} sats settled highlights`
                )
              ])
            : null
        ]),
        !state.session
          ? card('Join the room', [
              paragraph(
                state.room.price_sat
                  ? `Admission is ${state.room.price_sat} sats for this saved session.`
                  : 'Free entry — no LNbits account required.'
              ),
              field('Display name', state.name, v => (state.name = v), {
                maxlength: 40
              }),
              btn('Continue', join, {class: 'q-mt-md'})
            ])
          : null,
        state.session && !state.session.admitted && !state.session.revoked
          ? card('Admission', [
              paragraph(
                `Pay ${state.room.price_sat} sats once. Reconnect on this browser with the same session without paying again.`
              ),
              btn('Create admission invoice', () => buy('admission'))
            ])
          : null,
        state.session?.admitted ? mediaPanel() : null,
        invoice(),
        state.session?.admitted ? participants() : null,
        host
          ? card('Speaker tip destinations', [
              paragraph(
                'Choose receiving wallets you manage, including shared Lightning wallets. Tips are invoiced directly to the selected destination.'
              ),
              ...state.destinations.map(d => paragraph(d.name)),
              field(
                'Speaker / destination name',
                state.speakerName,
                v => (state.speakerName = v),
                {maxlength: 40}
              ),
              select(
                'Speaker receiving wallet',
                state.speakerWallet,
                v => (state.speakerWallet = v),
                state.wallets
              ),
              btn('Add destination', destination, {
                class: 'q-mt-md',
                disable:
                  state.destinations.length >= 3 || !state.speakerName.trim()
              })
            ])
          : null,
        relayPanel()
      ]),
      h('div', [
        state.session?.admitted ? chat() : null,
        state.session?.admitted ? payments() : null
      ])
    ])
  ])
}
createApp({
  render() {
    return h('main', {class: 'lr-app'}, [
      h('header', {class: 'lr-header'}, [
        h('div', [
          h('div', {class: 'lr-eyebrow'}, 'LNbits · live together'),
          h('h1', 'Live Rooms'),
          paragraph('Your room. Your audience. Powered by Lightning.')
        ]),
        !state.public && state.room
          ? btn(
              'All rooms',
              async () => {
                await runtime.leave()
                state.room = null
                state.session = null
                state.auth = null
                state.rooms = await api('/rooms')
              },
              {flat: true}
            )
          : badge('Iroh + Lightning')
      ]),
      state.error
        ? h('div', {class: 'lr-error', role: 'alert'}, state.error)
        : null,
      state.notice ? paragraph(state.notice) : null,
      state.loading
        ? paragraph('Connecting to LNbits…')
        : state.room
          ? roomView()
          : state.public
            ? paragraph('Room unavailable.')
            : dashboard(),
      h(
        'footer',
        {class: 'lr-bottom'},
        'No recordings. No automatic spending. Stop sharing or revoke browser access from the LNbits controls at any time.'
      )
    ])
  }
})
  .use(Q)
  .mount('#app')
globalThis.addEventListener(
  'pagehide',
  () => {
    clearInterval(poll)
    runtime?.leave()
  },
  {once: true}
)
void init()
