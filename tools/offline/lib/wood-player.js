'use strict'

// Read just the three root fields needed for the probe. Bound expansion,
// recursion and work even for malformed lists, array lengths and nested tags.
const { gunzipSync } = require('node:zlib')

function savedPosition(raw, uuid) {
  const b = gunzipSync(raw, { maxOutputLength: 2 << 20 })
  let offset = 0, remaining = 100000
  function check(ok) { if (!ok) throw Error('invalid player data') }
  function take(n) {
    check(n >= 0 && offset + n <= b.length)
    offset += n
    return offset - n
  }
  const byte = () => b[take(1)]
  const length = () => {
    const n = b.readInt32BE(take(4))
    check(n >= 0)
    return n
  }
  function string() {
    const n = b.readUInt16BE(take(2))
    return b.toString('utf8', take(n), offset)
  }
  const fields = new Map()
  function compound(depth) {
    check(depth <= 48)
    for (let type; (type = byte());) {
      const key = string()
      if (!depth && ['Pos', 'UUID', 'Dimension'].includes(key)) {
        check(!fields.has(key))
        if (key === 'Pos') {
          check(type === 9 && byte() === 6 && length() === 3)
          fields.set(key, Array.from({ length: 3 }, () => b.readDoubleBE(take(8))))
        } else if (key === 'UUID') {
          check(type === 11 && length() === 4)
          fields.set(key, b.toString('hex', take(16), offset))
        } else {
          check(type === 8)
          fields.set(key, string())
        }
      } else skip(type, depth + 1)
    }
  }
  function skip(type, depth) {
    check(--remaining >= 0 && depth <= 48 && type >= 1 && type <= 12)
    if (type <= 6) take([0, 1, 2, 4, 8, 4, 8][type])
    else if (type === 8) take(b.readUInt16BE(take(2)))
    else if (type === 9) {
      const item = byte(), n = length()
      check(n <= remaining && item <= 12 && (item || !n))
      for (let i = 0; i < n; i++) skip(item, depth + 1)
    } else if (type === 10) compound(depth)
    else take(length() * ({ 7: 1, 11: 4, 12: 8 })[type])
  }
  check(byte() === 10)
  string()
  compound(0)
  check(offset === b.length && fields.get('UUID') === uuid.replaceAll('-', '') &&
    fields.get('Dimension') === 'minecraft:overworld' && fields.has('Pos'))
  const [x, y, z] = fields.get('Pos')
  check(Math.abs(x) <= 30000000 && Math.abs(z) <= 30000000 && y >= -64 && y < 320)
  return { x, y, z }
}

module.exports = { savedPosition }
