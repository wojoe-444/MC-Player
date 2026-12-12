// One writer per campaign. Unlike store.lock (read, then write: two processes can both pass), this takes the lock with an exclusive create ('wx'), which the file
// system decides atomically. A lock held by a dead process, or older than maxAgeMs, is stale and is taken over by renaming it away first.
//
//   acquire(file, { purpose, maxAgeMs, waitMs, now, alive }) -> { ok: true, token, release(), held() } | { ok: false, holder }
//
// Known gap (docs/OFFLINE-CAMPAIGN.md): two processes that both find the SAME stale lock at the same instant can, in a narrow window, both end up believing they hold
// it. `held()` re-reads the file and is checked by the store just before it commits, which shrinks the window to the commit itself.
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const { sleepMs } = require('./campaign-fs')

const defaultAlive = (pid) => { try { process.kill(pid, 0); return true } catch (e) { return !!(e && e.code === 'EPERM') } }
const readHolder = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null } }

function acquire(file, { purpose = '', maxAgeMs = 4 * 3600000, waitMs = 0, now = Date.now, alive = defaultAlive } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const token = crypto.randomBytes(8).toString('hex'), mine = { pid: process.pid, host: os.hostname(), token, purpose, at: now() }
  const t0 = Date.now()
  for (;;) {
    try {
      fs.writeFileSync(file, JSON.stringify(mine), { flag: 'wx' })
      return { ok: true, token, release: () => { const h = readHolder(file); if (h && h.token === token) try { fs.unlinkSync(file) } catch { /* gone */ } }, held: () => { const h = readHolder(file); return !!h && h.token === token } }
    } catch (e) {
      if (e.code !== 'EEXIST' && e.code !== 'EPERM' && e.code !== 'EACCES') throw e
    }
    const h = readHolder(file)
    let stale = false
    if (!h) { try { stale = Date.now() - fs.statSync(file).mtimeMs > 10000 } catch { stale = false } }            // unreadable: its writer may still be mid-write
    else stale = (h.host === mine.host && !alive(h.pid)) || now() - h.at > maxAgeMs
    if (stale) {
      const away = `${file}.stale-${token}`
      try {
        fs.renameSync(file, away)
        const was = readHolder(away)
        if (h && was && was.token !== h.token) { try { fs.linkSync(away, file) } catch { /* someone else holds it now */ } try { fs.unlinkSync(away) } catch { /* ok */ } }   // we took a FRESH lock by mistake: put it back
        else { try { fs.unlinkSync(away) } catch { /* ok */ } continue }
      } catch { /* somebody else took it over first */ }
    }
    if (Date.now() - t0 >= waitMs) return { ok: false, holder: h && { pid: h.pid, purpose: h.purpose, at: h.at } }
    sleepMs(100)
  }
}

module.exports = { acquire, defaultAlive }
