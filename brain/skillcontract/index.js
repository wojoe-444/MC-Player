// brain/skillcontract: explicit prerequisites, predictions and verified outcomes for the core skills (issue #443, roadmap #439, R1 Intention).
// A plain library like brain/contracts (no bot, no clock of its own, no files): autopilot/skills.js builds the readers (`env`, `view`) from the bot and installs the wrappers; tests build them from fixtures.
// Hot reload: autopilot/skills.js drops this folder from require.cache each time it is rebuilt (`ap.reload()`), so edits here go live with the next reload.
// See brain/INTERFACE.md section 16 for the interface, ownership, rollback and the limits of what is proven.
'use strict'
const { planCraft } = require('./craftplan')
const delta = require('./delta')
const reasons = require('./reasons')
const { makeSpecs, toSkillSpec, CROP_FOOD, CONTAINER } = require('./specs')
const { createContract } = require('./run')

const VERSION = 1

// the rollback switch, read by the host every few seconds: BRAIN_SKILLCONTRACT=off, or an empty file brain/state/skillcontract-off. `exists` is injected so this stays free of the file system.
function switchedOff({ env = process.env, exists = () => false } = {}) {
  const v = String(env.BRAIN_SKILLCONTRACT || '').toLowerCase()
  if (v === 'off' || v === '0' || v === 'false') return true
  try { return !!exists() } catch { return false }
}

module.exports = { VERSION, createContract, makeSpecs, toSkillSpec, planCraft, delta, reasons, switchedOff, CROP_FOOD, CONTAINER }
