// brain/memory/world/store: one file per (world, player): <dir>/world/<world-slug-hash>/<player-slug-hash>.json (issue #448).
//   * the file NAME is a function of both ids (ids.safeName), the file HEADER repeats them, and a file whose header does not match the one asked for is set
//     aside (never merged, never read from): copying one player's folder over another's, or one world's over another's, cannot leak a belief
//   * a file written by a NEWER format is opened read-only (never written over); a torn or unreadable file is set aside and the memory starts empty
//   * writes are atomic (tmp + rename), debounced, and bounded (caps below); the memory is a cache of what was seen, so losing it costs time, never correctness
'use strict'
const fs = require('fs')
const { randomUUID } = require('crypto')
const path = require('path')
const { safeName } = require('./ids')

const VERSION = 1
const KIND = 'world-memory'
// A newer writer for the same file can cancel a timer or staged write without
// waiting for filesystem callbacks. Each attempt owns a separate temporary file.
const pending = new Map()
const CAPS = { cells: 20000, containers: 500, hazards: 500, places: 300, legs: 400, trail: 4000, corrections: 100 }

const blank = (world, player, t) => ({
  v: VERSION, kind: KIND, world: { id: world.id }, player, created: t, updated: t,
  cells: {}, containers: {}, hazards: {}, places: {}, legs: [], trail: {}, corrections: [], rejected: { unfair: 0, invalid: 0, last: null }
})

const safeRename = (tmp, dst) => { try { fs.renameSync(tmp, dst) } catch (e) { if (!/EPERM|EBUSY|EACCES/.test(String(e.code || e.message))) throw e; fs.writeFileSync(dst, fs.readFileSync(tmp)); fs.unlinkSync(tmp) } }

function fileFor(dir, worldId, player) { return path.join(dir, 'world', safeName(worldId), safeName(player) + '.json') }

function openStore({ dir, world, player, now = Date.now, log = () => {}, saveDelayMs = 4000 }) {
  const file = fileFor(dir, world.id, player)
  const key = path.resolve(file)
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

  let writing = null, due = false, superseded = false
  const tempFile = () => file + '.' + randomUUID() + '.tmp'
  function cancel() {
    if (timer) clearTimeout(timer)
    timer = writing = null
    dirty = due = superseded = false
    pending.delete(key)
  }
  if (status.readOnly || status.quarantined) pending.get(key)?.()

  function failed(e) {
    // Keep a retry cancellable too: a replacement handle may save before
    // this one gets another touch or is disposed.
    pending.set(key, cancel)
    dirty = true
    status.saveErrors++
    log('world memory save failed: ' + e.message)
  }
  function save() {
    if (status.readOnly) return false
    pending.get(key)?.()
    let tmp
    try {
      data.updated = now()
      fs.mkdirSync(path.dirname(file), { recursive: true })
      tmp = tempFile()
      fs.writeFileSync(tmp, JSON.stringify(data)); safeRename(tmp, file)
      status.lastSavedAt = data.updated
      dirty = false
      return true
    } catch (e) {
      if (tmp) { try { fs.unlinkSync(tmp) } catch {} }
      failed(e)
      return false
    }
  }
  async function routineSave() {
    if (writing) { due = true; return }
    const tmp = tempFile()
    writing = tmp
    let published = false
    try {
      await fs.promises.mkdir(path.dirname(file), { recursive: true })
      if (writing !== tmp) return
      // This snapshot includes any touches during directory creation.
      if (timer) clearTimeout(timer)
      timer = null
      due = false
      data.updated = now()
      dirty = false
      await fs.promises.writeFile(tmp, JSON.stringify(data))
      // No await between the freshness check and rename: dispose/reload
      // must never race a rename already handed to the filesystem.
      if (writing !== tmp) return
      if (dirty) {
        // If observations outpace two consecutive writes, checkpoint the
        // latest state synchronously once instead of starving persistence.
        if (superseded) save()
        else superseded = true
        return
      }
      safeRename(tmp, file)
      superseded = false
      published = true
      status.lastSavedAt = data.updated
    } catch (e) {
      if (writing === tmp) failed(e)
    } finally {
      if (!published) fs.promises.unlink(tmp).catch(() => {})
      if (writing === tmp) {
        writing = null
        if (due) { due = false; if (dirty) routineSave() }
        if (!dirty && !timer && !writing) pending.delete(key)
      }
    }
  }
  function touch() {
    if (status.readOnly) return
    dirty = true
    if (timer || due) return
    if (pending.get(key) !== cancel) {
      pending.get(key)?.()
      pending.set(key, cancel)
    }
    timer = setTimeout(() => { timer = null; routineSave() }, saveDelayMs)
    if (timer.unref) timer.unref()
  }
  function dispose() {
    if ((dirty || writing) && !save()) pending.delete(key)
  }
  return { file, data, status, save, touch, dispose }
}

module.exports = { openStore, fileFor, blank, VERSION, KIND, CAPS }
