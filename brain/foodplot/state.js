// brain/foodplot/state.js: brain/state/foodplot-state.json, written atomically. The plot, the cells in production, the replant spots that
// still wait for a seed (so a stop or restart cannot lose one) and the food ledger (what the plot made, planted, banked).
'use strict'
const fs = require('fs')

const blankLedger = () => ({ harvested: 0, planted: 0, deposited: 0, withdrawn: 0, harvests: 0, chestBaseline: null, chestLast: null, suppliedBag: null })
const blank = () => ({
  version: 1, enabled: false,
  plot: null,                 // { id, zone: { x0, x1, z0, z1, y }, water: [x, y, z], chest: [x, y, z] | null, createdAt }
  active: [],                 // "x,z" of the cells in production (planted at least once)
  pending: [],                // "x,z" harvested and not yet replanted
  harvesting: null,           // { k, bag } a harvest dug and its drop not counted yet (a stop in between is settled by the next run)
  target: 0,                  // cells the plot should have now
  harvestsAtSize: 0,          // carrots plants harvested since the last expansion (cycles = harvestsAtSize / active)
  expansions: 0,
  ledger: blankLedger(),
  lastRun: 0, lastResult: null, warned: {}, updatedAt: null
})

function load(file, log = () => {}) {
  const s = blank()
  try {
    const own = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''))
    Object.assign(s, own)
    s.ledger = { ...blankLedger(), ...(own.ledger || {}) }
  } catch (e) { if (e.code !== 'ENOENT') log(`foodplot state unreadable (${e.message}); starting fresh`) }
  for (const k of ['active', 'pending']) if (!Array.isArray(s[k])) s[k] = []
  if (!s.warned || typeof s.warned !== 'object') s.warned = {}
  return s
}

function save(file, state, now = Date.now, log = () => {}) {
  state.updatedAt = new Date(now()).toISOString()
  try { const tmp = file + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(state, null, 1)); fs.renameSync(tmp, file) } catch (e) { log('foodplot state save failed: ' + e.message) }
}

module.exports = { load, save, blank, blankLedger }
