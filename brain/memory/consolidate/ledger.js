// brain/memory/consolidate/ledger: which (world, player) owned the bot's journal at each moment (issue #450).
//
// The journal is one stream per BOT FOLDER; its events carry no world id. A folder can host several worlds over time (a disposable trial after a campaign, a
// resumed campaign after another). Without a ledger, world B would learn from what happened in world A. So every attach of an experience memory appends a
// session { at, w, p } here (only when the owner changed), and an event belongs to the owner of the latest session that began at or before it.
// Events older than the first session predate the ledger: they are `legacy`, and only the world that attached first (the claim) may read them.
// Hashes, not raw ids, are stored. The ledger lives in the bot's memory folder, so a checkpoint carries it together with the memories it protects.
'use strict'
const fs = require('fs')
const path = require('path')
const { hash } = require('../world/ids')

const MAX_SESSIONS = 400
const safeRename = (tmp, dst) => { try { fs.renameSync(tmp, dst) } catch (e) { if (!/EPERM|EBUSY|EACCES/.test(String(e.code || e.message))) throw e; fs.writeFileSync(dst, fs.readFileSync(tmp)); fs.unlinkSync(tmp) } }

function openLedger(dir, now = Date.now) {
  const file = path.join(dir, 'consolidate', 'sessions.json')
  let data = { v: 1, sessions: [], claim: null }
  try { const j = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, '')); if (j && j.v === 1 && Array.isArray(j.sessions)) data = { v: 1, sessions: j.sessions.filter(s => s && Number.isFinite(s.at) && s.w && s.p).sort((a, b) => a.at - b.at), claim: j.claim && j.claim.w ? j.claim : null } } catch { /* first run, or torn: start a new ledger (everything before it is legacy and only a claimant may read it) */ }
  const save = () => { try { fs.mkdirSync(path.dirname(file), { recursive: true }); const tmp = file + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(data)); safeRename(tmp, file); return true } catch { return false } }
  // A world and player start (or continue) owning the journal from now on. Idempotent while the owner stays the same.
  function enter(worldId, player) {
    const w = hash(worldId), p = hash(player), last = data.sessions[data.sessions.length - 1]
    if (!data.claim && !data.sessions.length) data.claim = { w, p, at: now() }
    if (!last || last.w !== w || last.p !== p) { data.sessions.push({ at: Math.max(now(), last ? last.at : 0), w, p }); if (data.sessions.length > MAX_SESSIONS) data.sessions.splice(0, data.sessions.length - MAX_SESSIONS); save() } else if (!fs.existsSync(file)) save()
    return { w, p }
  }
  // the owner of time t: { w, p } of the latest session at or before t, or null for the time before the ledger (legacy)
  function ownerAt(t) {
    let lo = 0, hi = data.sessions.length - 1, hit = null
    while (lo <= hi) { const m = (lo + hi) >> 1; if (data.sessions[m].at <= t) { hit = data.sessions[m]; lo = m + 1 } else hi = m - 1 }
    return hit ? { w: hit.w, p: hit.p } : null
  }
  // may this (world, player) learn from an event at time t? Its own sessions, or legacy history when it holds the claim. Returns 'own' | 'legacy' | null
  function admits(worldId, player, t) {
    const w = hash(worldId), p = hash(player), o = ownerAt(t)
    if (o) return o.w === w && o.p === p ? 'own' : null
    return data.claim && data.claim.w === w && data.claim.p === p ? 'legacy' : null
  }
  return { file, enter, ownerAt, admits, data, save }
}
module.exports = { openLedger, MAX_SESSIONS }
