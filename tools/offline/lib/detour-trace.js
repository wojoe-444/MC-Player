'use strict'
const fs = require('node:fs/promises')

// One filesystem-pool append at a time. Count the in-flight line against both
// limits. Never wait for capacity in the sampler or resume after a failed write.
function createDetourTrace(file, abort, { maxLines = 2048, maxBytes = 8 * 1024 * 1024 } = {}) {
  let tail = Promise.resolve(), lines = 0, bytes = 0
  let closed = false, overflow, writeError
  return {
    append(event) {
      if (closed) throw new Error('detour trace closed')
      if (writeError || overflow) throw writeError || overflow
      const line = JSON.stringify(event) + '\n'
      const size = Buffer.byteLength(line)
      if (lines >= maxLines || bytes + size > maxBytes) {
        overflow = new Error('detour trace queue overflow')
        throw overflow
      }
      lines++
      bytes += size
      tail = tail.then(async () => {
        try {
          if (!writeError) await fs.appendFile(file, line)
        } catch (cause) {
          writeError = new Error('detour trace append failed: ' + cause.message, { cause })
          abort(writeError)
        } finally {
          lines--
          bytes -= size
        }
      })
    },
    async close() {
      closed = true
      await tail
      if (writeError || overflow) throw writeError || overflow
    }
  }
}

module.exports = { createDetourTrace }
