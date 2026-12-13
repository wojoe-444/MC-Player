'use strict'
const fs = require('node:fs/promises')

// One filesystem-pool append at a time. Count the in-flight line against both
// limits. Never wait for capacity in the sampler or resume after a failed write.
function createDetourTrace(file, abort, { maxLines = 2048, maxBytes = 8 * 1024 * 1024 } = {}) {
  let tail = Promise.resolve(), lines = 0, bytes = 0
  let closing, overflow, writeError
  async function drain(ms) {
    let timer
    try {
      await Promise.race([tail, new Promise(resolve => {
        timer = setTimeout(() => {
          // The active OS request may still settle. Fence off its successors.
          writeError ||= new Error(`detour trace drain timed out after ${ms} ms; incomplete evidence`)
          resolve()
        }, ms)
      })])
    } finally { clearTimeout(timer) }
    if (writeError || overflow) throw writeError || overflow
  }
  return {
    append(event, destination = file) {
      if (closing) throw new Error('detour trace closed')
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
          if (!writeError) await fs.appendFile(destination, line)
        } catch (cause) {
          if (writeError) return // late rejection after drain timeout
          writeError = new Error('detour trace append failed: ' + cause.message, { cause })
          abort(writeError)
        } finally {
          lines--
          bytes -= size
        }
      })
    },
    close(ms = 10000) {
      return closing ||= drain(ms)
    }
  }
}

module.exports = { createDetourTrace }
