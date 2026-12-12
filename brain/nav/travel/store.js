// brain/nav/travel/store: one file per (world, player): <memory dir>/travel/<world-slug-hash>/<player-slug-hash>/travel-network.json (issue #449).
// The same three locks as the world memory (docs/WORLD-MEMORY.md): the file NAME is a function of both ids, the HEADER repeats them (a file whose header
// does not match is set aside, never merged), and a network handle holds exactly one world and one player. A file written by a newer format is opened
// read-only; a torn file is set aside and the network starts empty. Writes are atomic (tmp + rename) and bounded by the caps in model.js.
// No timers here: the model calls save() when something worth keeping changed.
'use strict'
const fs = require('fs')
const path = require('path')
const { safeName } = require('../../memory/world/ids')

const VERSION = 1
const KIND = 'travel-network'
const FILE = 'travel-network.json'

const blank = (world, player, t) => ({
  v: VERSION, kind: KIND, world: { id: world.id }, player, created: t, updated: t, seq: 0,
  nodes: {}, segments: {}, obstacles: {}, plans: {}, incidents: [], rejected: { jump: 0, edited: 0, tooShort: 0, otherDim: 0, invalid: 0, last: null }
})

const safeRename = (tmp, dst) => { try { fs.renameSync(tmp, dst) } catch (e) { if (!/EPERM|EBUSY|EACCES/.test(String(e.code || e.message))) throw e; fs.writeFileSync(dst, fs.readFileSync(tmp)); fs.unlinkSync(tmp) } }

const fileFor = (dir, worldId, player) => path.join(dir, safeName(worldId), safeName(player), FILE)

// dir = null gives an in-memory store (tests of the pure model); a real dir persists.
function openStore({ dir = null, world, player, now = Date.now, log = () => {} }) {
  const file = dir ? fileFor(dir, world.id, player) : null
  const status = { file, loaded: 'new', readOnly: false, quarantined: null, saveErrors: 0, lastSavedAt: null }
  let data = null
  const aside = (why) => {
    const dst = `${file}.${why}-${now()}`
    try { fs.renameSync(file, dst); status.quarantined = { why, to: dst } } catch { status.quarantined = { why, to: null } }
    log(`travel network file set aside (${why})`)
  }
  let raw = null
  if (file) { try { raw = fs.readFileSync(file, 'utf8') } catch { /* first run */ } }
  if (raw != null) {
    let j = null
    try { j = JSON.parse(raw.replace(/^﻿/, '')) } catch { /* torn */ }
    if (!j || typeof j !== 'object' || j.kind !== KIND) aside('unreadable')
    else if (!j.world || j.world.id !== world.id || j.player !== player) aside('identity-mismatch')
    else if (!Number.isFinite(j.v) || j.v > VERSION) { data = Object.assign(blank(world, player, now()), j); status.readOnly = true; status.loaded = 'newer-format' }
    else { data = Object.assign(blank(world, player, now()), j); status.loaded = 'ok' }
  }
  if (!data) data = blank(world, player, now())

  function save() {
    if (!file || status.readOnly) return false
    try {
      data.updated = now()
      fs.mkdirSync(path.dirname(file), { recursive: true })
      const tmp = file + '.tmp'
      fs.writeFileSync(tmp, JSON.stringify(data)); safeRename(tmp, file)
      status.lastSavedAt = data.updated
      return true
    } catch (e) { status.saveErrors++; log('travel network save failed: ' + e.message); return false }
  }
  return { file, data, status, save }
}

module.exports = { openStore, fileFor, blank, VERSION, KIND, FILE }
