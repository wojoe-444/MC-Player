// brain/skilllearn/store: one file per (world, player): <dir>/<world-slug-hash>/<player-slug-hash>.json (issue #451). The same three locks as the world map (docs/WORLD-MEMORY.md):
//   1. the file NAME is a function of both raw ids (brain/memory/world/ids.safeName: a hash of the raw id, so "Cafe" and "Café" never share a file and "../x" cannot leave the folder)
//   2. the file HEADER repeats world and player; a file whose header does not match is set aside (`*.identity-mismatch-<t>`), never merged, and the learner starts empty
//   3. the handle holds exactly one world and one player
// A file written by a NEWER format is opened read-only; a torn or foreign file is set aside. Writes are atomic (tmp + rename), debounced and unref'd.
// Losing the file costs a little time (the defaults are conservative), never correctness: nothing in play depends on it.
'use strict'
const fs = require('fs')
const path = require('path')
const { safeName, validId } = require('../memory/world/ids')

const VERSION = 1
const KIND = 'skill-learning'

const safeRename = (tmp, dst) => { try { fs.renameSync(tmp, dst) } catch (e) { if (!/EPERM|EBUSY|EACCES/.test(String(e.code || e.message))) throw e; fs.writeFileSync(dst, fs.readFileSync(tmp)); fs.unlinkSync(tmp) } }
const fileFor = (dir, worldId, player) => path.join(dir, safeName(worldId), safeName(player) + '.json')

/**
 * @param {Object} o
 * @param {string} o.dir  folder for all learner files (the host passes api.statePath('skilllearn'))
 * @param {{id:string}} o.world
 * @param {string} o.player
 * @param {()=>Object} o.body   the payload to write (model data + inflight); read at save time
 * @returns {{ file, status, body:Object|null, save():boolean, touch():void, dispose():void }}  body = what was loaded (null on first run, mismatch or a torn file)
 */
function openStore({ dir, world, player, body, now = Date.now, log = () => {}, saveDelayMs = 4000 }) {
  if (!validId(world && world.id) || !validId(player)) throw new Error('skill learning needs a real world id and player id')
  const file = fileFor(dir, world.id, player)
  const status = { file, loaded: 'new', readOnly: false, quarantined: null, saveErrors: 0, lastSavedAt: null }
  const aside = (why) => {
    const dst = `${file}.${why}-${now()}`
    try { fs.renameSync(file, dst); status.quarantined = { why, to: dst } } catch { status.quarantined = { why, to: null } }
    log(`skill learning file set aside (${why})`)
  }
  let loaded = null, raw = null
  try { raw = fs.readFileSync(file, 'utf8') } catch { /* first run */ }
  if (raw != null) {
    let j = null
    try { j = JSON.parse(raw.replace(/^﻿/, '')) } catch { /* torn */ }
    if (!j || typeof j !== 'object' || j.kind !== KIND) aside('unreadable')
    else if (!j.world || j.world.id !== world.id || j.player !== player) aside('identity-mismatch')
    else if (!Number.isFinite(j.v) || j.v > VERSION) { loaded = j; status.readOnly = true; status.loaded = 'newer-format' }
    else { loaded = j; status.loaded = 'ok' }
  }
  const created = loaded && Number.isFinite(loaded.created) ? loaded.created : now()
  let dirty = false, timer = null

  function save() {
    if (status.readOnly) return false
    dirty = false
    try {
      const t = now()
      fs.mkdirSync(path.dirname(file), { recursive: true })
      const tmp = file + '.tmp'
      fs.writeFileSync(tmp, JSON.stringify({ v: VERSION, kind: KIND, world: { id: world.id }, player, created, updated: t, ...body() }))
      safeRename(tmp, file)
      status.lastSavedAt = t
      return true
    } catch (e) { status.saveErrors++; log('skill learning save failed: ' + e.message); return false }
  }
  function touch() {
    dirty = true
    if (timer || status.readOnly) return
    timer = setTimeout(() => { timer = null; if (dirty) save() }, saveDelayMs)
    if (timer.unref) timer.unref()
  }
  function dispose() { if (timer) clearTimeout(timer); timer = null; if (dirty) save() }
  return { file, status, body: loaded, save, touch, dispose }
}

module.exports = { openStore, fileFor, VERSION, KIND }
