import test from 'node:test'
import assert from 'node:assert/strict'
import {invoiceExpiry} from '../src/invoice.js'

test('uses the actual BOLT11 expiry rather than assuming the core default', () => {
  const alphabet = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l'
  const words = (n, size) => {
    const a = []
    do {
      a.unshift(n % 32)
      n = Math.floor(n / 32)
    } while (n)
    while (a.length < size) a.unshift(0)
    return a
  }
  const duration = words(86400, 1)
  const data = [
    ...words(1790000000, 7),
    6,
    0,
    duration.length,
    ...duration,
    ...Array(110).fill(0)
  ]
  assert.equal(
    invoiceExpiry('lnbc10n1' + data.map(w => alphabet[w]).join('')),
    1790086400
  )
  assert.equal(invoiceExpiry('invalid'), 0)
})
