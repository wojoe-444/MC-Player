// Exclusive writer. Serialize dead-owner recovery and re-read ownership before removal.
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const { sleepMs } = require('./campaign-fs')

const defaultAlive = (pid) => { try { process.kill(pid, 0); return true } catch (e) { return e.code !== 'ESRCH' } }
const readHolder = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null } }

function acquire(file, { purpose = '', waitMs = 0, now = Date.now, alive = defaultAlive, legacyBed = false } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  function holder() {
    const h = readHolder(file)
    // Old bed locks contained only a local PID and creation time.
    if (legacyBed && h && !h.host && !h.token && Number.isFinite(h.at)) {
      return { ...h, host: os.hostname(), token: 'legacy-' + h.pid + '-' + h.at }
    }
    return h
  }
  const token = crypto.randomBytes(8).toString('hex'), mine = { pid: process.pid, host: os.hostname(), token, purpose, at: now() }
  const t0 = Date.now()
  for (;;) {
    try {
      fs.writeFileSync(file, JSON.stringify(mine), { flag: 'wx' })
      return { ok: true, token, release: () => { const h = readHolder(file); if (h && h.token === token) try { fs.unlinkSync(file) } catch { /* gone */ } }, held: () => { const h = readHolder(file); return !!h && h.token === token } }
    } catch (e) {
      if (e.code !== 'EEXIST' && e.code !== 'EPERM' && e.code !== 'EACCES') throw e
    }
    const h = holder()
    // Age alone cannot prove a writer has stopped. Unknown owners stay locked.
    const dead = owner => owner && owner.host === mine.host && Number.isSafeInteger(owner.pid) &&
      owner.pid > 0 && typeof owner.token === 'string' && !alive(owner.pid)
    if (dead(h)) {
      const guard = file + '.recovery'
      let acquired = false
      try {
        fs.writeFileSync(guard, JSON.stringify(mine), { flag: 'wx' })
        acquired = true
        const current = holder()
        if (current && current.token === h.token && dead(current)) {
          fs.unlinkSync(file)
          continue
        }
      } catch (e) {
        if (!['EEXIST', 'ENOENT', 'EPERM', 'EACCES'].includes(e.code)) throw e
      } finally {
        if (acquired) fs.unlinkSync(guard)
      }
    }
    if (Date.now() - t0 >= waitMs) return { ok: false, holder: h && { pid: h.pid, purpose: h.purpose, at: h.at } }
    sleepMs(100)
  }
}

module.exports = { acquire, defaultAlive }
