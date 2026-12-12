// brain/memory/consolidate/store: one file per (world, player): <dir>/consolidate/<world-slug-hash>/<player-slug-hash>.json (issue #450).
// Same three locks as brain/memory/world/store.js: the file NAME is a function of both ids, the HEADER repeats them (a file whose header does not match is set
// aside and never read from), and a handle holds exactly one world and one player. A newer format opens read-only; a torn file is set aside; writes are
// atomic and debounced. The memory is a cache of experience: losing it costs time, never correctness.
'use strict'
const fs = require('fs')
const path = require('path')
const { safeName } = require('../world/ids')

const VERSION = 1
const KIND = 'experience-memory'

const blank = (world, player, t) => ({
  v: VERSION, kind: KIND, world: { id: world.id }, player, created: t, updated: t,
  cursor: { files: {}, lastPassAt: 0, lastDay: null, lastPos: null, passes: 0 },
  episodes: {}, facts: {}, procedures: {}, promises: {}, okStats: {}, seen: [], contradictions: [], reports: [],
  rejected: { invalid: 0, foreignWorld: 0, foreignPlayer: 0, weaker: 0, late: 0, promiseCap: 0, last: null }
})
const safeRename = (tmp, dst) => { try { fs.renameSync(tmp, dst) } catch (e) { if (!/EPERM|EBUSY|EACCES/.test(String(e.code || e.message))) throw e; fs.writeFileSync(dst, fs.readFileSync(tmp)); fs.unlinkSync(tmp) } }
const fileFor = (dir, worldId, player) => path.join(dir, 'consolidate', safeName(worldId), safeName(player) + '.json')

function openStore({ dir, world, player, now = Date.now, log = () => {}, saveDelayMs = 4000 }) {
  const file = fileFor(dir, world.id, player)
  const status = { file, loaded: 'new', readOnly: false, quarantined: null, saveErrors: 0, lastSavedAt: null }
  let data = null, dirty = false, timer = null
  const aside = (why) => {
    const dst = `${file}.${why}-${now()}`
    try { fs.renameSync(file, dst); status.quarantined = { why, to: dst } } catch { status.quarantined = { why, to: null } }
    log(`experience memory file set aside (${why})`)
  }
  let raw = null
  try { raw = fs.readFileSync(file, 'utf8') } catch { /* first run */ }
  if (raw != null) {
    let j = null
    try { j = JSON.parse(raw.replace(/^﻿/, '')) } catch { /* torn */ }
    if (!j || typeof j !== 'object' || j.kind !== KIND) aside('unreadable')
    else if (!j.world || j.world.id !== world.id || j.player !== player) aside('identity-mismatch')
    else if (!Number.isFinite(j.v) || j.v > VERSION) { data = j; status.readOnly = true; status.loaded = 'newer-format' }
    else { data = Object.assign(blank(world, player, now()), j); data.cursor = Object.assign(blank(world, player, now()).cursor, j.cursor || {}); data.rejected = Object.assign(blank(world, player, now()).rejected, j.rejected || {}); status.loaded = 'ok' }
  }
  if (!data) data = blank(world, player, now())
  function save() {
    if (status.readOnly) return false
    try {
      data.updated = now()
      fs.mkdirSync(path.dirname(file), { recursive: true })
      const tmp = file + '.tmp'
      fs.writeFileSync(tmp, JSON.stringify(data)); safeRename(tmp, file)
      dirty = false
      status.lastSavedAt = data.updated
      return true
    } catch (e) { status.saveErrors++; log('experience memory save failed: ' + e.message); return false }
  }
  function touch() {
    dirty = true
    if (timer || status.readOnly) return
    timer = setTimeout(() => { timer = null; if (dirty) save() }, saveDelayMs)
    if (timer.unref) timer.unref()
  }
  function dispose() { if (timer) clearTimeout(timer); timer = null; if (dirty) save() }
  return { file, data, status, save, touch, dispose }
}
module.exports = { openStore, fileFor, blank, VERSION, KIND }
