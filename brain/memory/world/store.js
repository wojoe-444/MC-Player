// brain/memory/world/store: one file per (world, player): <dir>/world/<world-slug-hash>/<player-slug-hash>.json (issue #448).
//   * the file NAME is a function of both ids (ids.safeName), the file HEADER repeats them, and a file whose header does not match the one asked for is set
//     aside (never merged, never read from): copying one player's folder over another's, or one world's over another's, cannot leak a belief
//   * a file written by a NEWER format is opened read-only (never written over); a torn or unreadable file is set aside and the memory starts empty
//   * writes are atomic (tmp + rename), debounced, and bounded (caps below); the memory is a cache of what was seen, so losing it costs time, never correctness
'use strict'
const fs = require('fs')
const path = require('path')
const { safeName } = require('./ids')

const VERSION = 1
const KIND = 'world-memory'
const CAPS = { cells: 20000, containers: 500, hazards: 500, places: 300, legs: 400, trail: 4000, corrections: 100 }

const blank = (world, player, t) => ({
  v: VERSION, kind: KIND, world: { id: world.id }, player, created: t, updated: t,
  cells: {}, containers: {}, hazards: {}, places: {}, legs: [], trail: {}, corrections: [], rejected: { unfair: 0, invalid: 0, last: null }
})

const safeRename = (tmp, dst) => { try { fs.renameSync(tmp, dst) } catch (e) { if (!/EPERM|EBUSY|EACCES/.test(String(e.code || e.message))) throw e; fs.writeFileSync(dst, fs.readFileSync(tmp)); fs.unlinkSync(tmp) } }

function fileFor(dir, worldId, player) { return path.join(dir, 'world', safeName(worldId), safeName(player) + '.json') }

function openStore({ dir, world, player, now = Date.now, log = () => {}, saveDelayMs = 4000 }) {
  const file = fileFor(dir, world.id, player)
  const status = { file, loaded: 'new', readOnly: false, quarantined: null, saveErrors: 0, lastSavedAt: null }
  let data = null, dirty = false, timer = null
  const aside = (why) => {
    const dst = `${file}.${why}-${now()}`
    try { fs.renameSync(file, dst); status.quarantined = { why, to: dst } } catch { status.quarantined = { why, to: null } }
    log(`world memory file set aside (${why})`)
  }
  let raw = null
  try { raw = fs.readFileSync(file, 'utf8') } catch { /* first run */ }
  if (raw != null) {
    let j = null
    try { j = JSON.parse(raw.replace(/^﻿/, '')) } catch { /* torn */ }
    if (!j || typeof j !== 'object' || j.kind !== KIND) aside('unreadable')
    else if (!j.world || j.world.id !== world.id || j.player !== player) aside('identity-mismatch')
    else if (!Number.isFinite(j.v) || j.v > VERSION) { data = j; status.readOnly = true; status.loaded = 'newer-format' }
    else { data = Object.assign(blank(world, player, now()), j); status.loaded = 'ok' }
  }
  if (!data) data = blank(world, player, now())

  function save() {
    if (status.readOnly) return false
    dirty = false
    try {
      data.updated = now()
      fs.mkdirSync(path.dirname(file), { recursive: true })
      const tmp = file + '.tmp'
      fs.writeFileSync(tmp, JSON.stringify(data)); safeRename(tmp, file)
      status.lastSavedAt = data.updated
      return true
    } catch (e) { status.saveErrors++; log('world memory save failed: ' + e.message); return false }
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

module.exports = { openStore, fileFor, blank, VERSION, KIND, CAPS }
