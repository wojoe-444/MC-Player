// brain/skilllearn: learns skill cost, reliability and yield from verified attempts (issue #451, roadmap #439, R2 Experience; depends on #443 skill contracts and #448 world identity).
// A plain library like brain/skillcontract (not a module folder: no meta.json, no scheduler task). autopilot/skills.js builds one learner per bot and hands its `observer` to the contract.
// Estimates are ADVISORY: no skill, step or goal reads them to decide anything yet. See docs/SKILL-LEARNING.md and brain/INTERFACE.md section 18.
'use strict'
const path = require('path')
const { createLearner } = require('./learner')
const { createModel, DEFAULTS } = require('./model')
const rules = require('./rules')
const adapt = require('./adapt')
const store = require('./store')

const VERSION = 1

// the rollback switch, read by the host every few seconds: BRAIN_SKILLLEARN=off, or an empty file brain/state/skilllearn-off. `exists` is injected so this stays free of the file system.
function switchedOff({ env = process.env, exists = () => false } = {}) {
  const v = String(env.BRAIN_SKILLLEARN || '').toLowerCase()
  if (v === 'off' || v === '0' || v === 'false') return true
  try { return !!exists() } catch { return false }
}

/**
 * Build a learner for a running bot. The world and the player come from the same places the world map reads them (api.worldId / BOT_WORLD_ID / the level.dat of MC_WORLD_DIR; the profile
 * name or the account name). With either missing the learner still runs, in memory, and writes no file: nothing is ever filed under a shared bucket.
 */
function attach({ bot, api = {}, dir, env = process.env, enabled = () => true, log = () => {}, now } = {}) {
  let world = null, player = null
  try {
    const identity = require('../memory/world/identity')
    const profile = (() => { try { return api.profile && api.profile.get() } catch { return null } })()
    world = identity.resolveWorld({ explicit: api.worldId, env, worldDir: api.worldDir, bot })
    player = identity.resolvePlayer({ profileName: profile && profile.name, bot })
  } catch { /* no identity: memory only */ }
  const clock = now || (api.now ? () => api.now() : Date.now)
  return createLearner({ dir: dir ? path.resolve(dir) : null, world, player, now: clock, log, enabled })
}

module.exports = { VERSION, createLearner, createModel, attach, switchedOff, rules, adapt, store, DEFAULTS }
