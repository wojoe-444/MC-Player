// brain/expansion/state.js: brain/state/expansion-state.json, written atomically. The plan (home, room, corridor, dig order, torch cells), the cells this
// module opened or adopted (so a stop or restart never redoes or mistakes its own work for a cave), the hazard it stopped at, and the last verification.
'use strict'
const fs = require('fs')

const blank = () => ({
  version: 1,
  home: null,                 // { box: { x0..x1, y0..y1, z0..z1 }, anchor: [x, y, z] | null }
  plan: null,                 // plan.makePlan(...).plan
  opened: [],                 // "x,y,z" opened by this module (dug, or a closed-in pocket it adopted)
  torches: [],                // "x,z" where this module placed a torch
  halt: null,                 // { why, at: [x, y, z], t } the hazard the last run stopped before
  verified: null,             // plan.verify(...) at the end of the last complete run, plus walkedHome
  lastRun: 0, lastResult: null, updatedAt: null
})

function load(file, log = () => {}) {
  const s = blank()
  try { Object.assign(s, JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''))) } catch (e) { if (e.code !== 'ENOENT') log(`expansion state unreadable (${e.message}); starting fresh`) }
  for (const k of ['opened', 'torches']) if (!Array.isArray(s[k])) s[k] = []
  return s
}

function save(file, state, now = Date.now, log = () => {}) {
  state.updatedAt = new Date(now()).toISOString()
  try { const tmp = file + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(state, null, 1)); fs.renameSync(tmp, file) } catch (e) { log('expansion state save failed: ' + e.message) }
}

module.exports = { load, save, blank }
