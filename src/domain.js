export class InputError extends Error {}
export const fail = message => {
  throw new InputError(message)
}
export function text(value, label, max, empty = false) {
  if (
    typeof value !== 'string' ||
    value.length > max ||
    (!empty && !value.trim()) ||
    /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value)
  )
    fail(`Invalid ${label}.`)
  return value.trim()
}
export function id(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{8,160}$/.test(value))
    fail('Invalid identifier.')
  return value
}
export function integer(value, label, min, max) {
  if (!Number.isSafeInteger(value) || value < min || value > max)
    fail(`Invalid ${label}.`)
  return value
}
export const DEFAULT_RELAYS = Object.freeze([
  'https://use1-1.relay.n0.iroh.link/',
  'https://usw1-1.relay.n0.iroh.link/',
  'https://euc1-1.relay.n0.iroh.link/',
  'https://aps1-1.relay.n0.iroh.link/'
])
export function relay(value) {
  // URL is not provided by every component JS engine. Only DNS HTTPS origins.
  if (
    typeof value !== 'string' ||
    !/^https:\/\/[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::[1-9][0-9]{0,4})?\/$/.test(
      value
    ) ||
    value.length > 256
  )
    fail('Use an HTTPS relay origin ending in /.')
  const host = value.slice(8, -1).split(':')[0]
  if (
    !host.includes('.') ||
    /(?:^|\.)(localhost|local|internal)$/.test(host) ||
    /^[0-9.]+$/.test(host) ||
    host.includes('..')
  )
    fail('Use a public relay hostname.')
  const port = value.slice(8, -1).split(':')[1]
  if (port && Number(port) > 65535) fail('Invalid relay port.')
  return value
}
export function relays(value) {
  if (!Array.isArray(value) || !value.length || value.length > 8)
    fail('Choose between one and eight relays.')
  return [...new Set(value.map(relay))]
}
export function endpoint(value) {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value))
    fail('Enter the broadcaster endpoint ID.')
  return value
}
export function publicRoom(row) {
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    price_sat: row.price_sat,
    highlight_sat: row.highlight_sat,
    status: row.status,
    broadcaster_id: row.broadcaster_id,
    broadcaster_relay: row.broadcaster_relay,
    relays: JSON.parse(row.relays_json),
    audience_limit: row.audience_limit
  }
}
export function sessionView(s) {
  return {
    id: s.id,
    name: s.name,
    role: s.role,
    admitted: s.admitted,
    revoked: s.revoked,
    muted: s.muted,
    requested: s.requested,
    revision: s.revision
  }
}
export function purchaseView(p) {
  return {
    id: p.id,
    kind: p.kind,
    status: p.status,
    amount_sat: p.amount_sat,
    payment_hash: p.payment_hash,
    payment_request: p.payment_request,
    created_at: p.created_at,
    expires_at: p.expires_at,
    text: p.text,
    recipient: p.recipient
  }
}
