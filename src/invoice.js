// Read expiration from the trusted host-returned BOLT11. This is presentation
// metadata only: amount, destination and settlement always come from the host.
export function invoiceExpiry(invoice) {
  if (typeof invoice !== 'string' || invoice.length > 16000) return 0
  const lower = invoice.toLowerCase(),
    separator = lower.lastIndexOf('1')
  if (!/^ln(?:bc|tb|bcrt)[0-9]*[munp]?$/.test(lower.slice(0, separator)))
    return 0
  const alphabet = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l'
  const words = [...lower.slice(separator + 1)].map(c => alphabet.indexOf(c))
  if (words.length < 117 || words.some(w => w < 0)) return 0
  const number = values => values.reduce((n, v) => n * 32 + v, 0)
  const timestamp = number(words.slice(0, 7)),
    end = words.length - 110
  let pos = 7,
    expiry = 3600
  while (pos < end) {
    if (pos + 3 > end) return 0
    const tag = words[pos],
      size = words[pos + 1] * 32 + words[pos + 2]
    pos += 3
    if (pos + size > end) return 0
    if (tag === 6) expiry = number(words.slice(pos, pos + size))
    pos += size
  }
  return Number.isSafeInteger(timestamp + expiry) ? timestamp + expiry : 0
}
