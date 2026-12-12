// brain/memory/world: the persistent per-world, per-player map of observed places and resources (issue #448, roadmap #439 R2). Docs: docs/WORLD-MEMORY.md.
//
//   open({ dir, world: { id, source? }, player, ... })   -> a handle bound to exactly that world and that player (model.js lists its methods)
//   attach({ bot, api, dir })                             -> { mem, observer, identity } for a running bot: resolves identity, opens the store, imports legacy files, starts the observer
//   lookup(dir)                                           -> the handle attached for a memory folder (how brain/autopilot/memory.js finds it without a bot)
// Library code, not a module: brain/memory/index.js starts it, so it runs whether or not a planner, a brief or the autopilot is on.
'use strict'
const path = require('path')
const { openStore, fileFor } = require('./store')
const { createWorldMemory } = require('./model')
const identity = require('./identity')
const I = require('./ids')

const registry = new Map()                                // memory folder -> handle
const norm = (dir) => path.resolve(dir)

function open({ dir, world, player, now, log, verifySight, loaded, dimension, cfg, saveDelayMs }) {
  if (!dir) throw new Error('world memory needs a folder')
  if (!world || !I.validId(world.id)) throw new Error('world memory needs a real world id (never "unknown")')
  if (!I.validId(player)) throw new Error('world memory needs a real player id')
  const store = openStore({ dir, world, player, now, log, saveDelayMs })
  return createWorldMemory({ store, world, player, now, log, verifySight, loaded, dimension, cfg })
}

function register(dir, handle) { registry.set(norm(dir), handle); return handle }
function unregister(dir, handle) { const k = norm(dir); if (!handle || registry.get(k) === handle) registry.delete(k) }
const lookup = (dir) => registry.get(norm(dir)) || null

// A bot in a running process. verifySight/loaded read the bot's world only to answer "is there a clear line to this block?" and "is this chunk loaded?".
function attach({ bot, api = {}, dir, env = process.env, observe = true, legacy = true, cfg = {}, log = () => {}, Vec3 = null }) {
  const profile = (() => { try { return api.profile && api.profile.get() } catch { return null } })()
  const world = identity.resolveWorld({ explicit: api.worldId, env, worldDir: api.worldDir, bot })
  const player = identity.resolvePlayer({ profileName: profile && profile.name, bot })
  if (!world || !player) return { mem: null, reason: !world ? 'no-world-identity' : 'no-player-identity' }
  const now = () => (api.now ? api.now() : Date.now())
  const V = Vec3 || require('vec3').Vec3
  const los = require('../../los')
  const blockAt = (dim, x, y, z) => { try { return bot.blockAt(new V(x, y, z)) } catch { return null } }
  const mem = open({
    dir, world, player, now, log, dimension: () => I.normDim(bot.game && bot.game.dimension),
    // second lock on the door: a 'sight' record must have a real clear line from that eye to that block, checked again here, whoever produced it
    verifySight: ({ eye, pos, dim }) => {
      try {
        if (dim !== I.normDim(bot.game && bot.game.dimension)) return false
        const target = new V(pos.x, pos.y, pos.z)
        if (!los.blockVisibleFrom(bot, new V(eye.x, eye.y, eye.z), target)) return false
        // Opaque blocks have zero internal light. Sample air at the faces toward the viewer.
        for (const axis of ['x', 'y', 'z']) {
          const face = target.clone()
          if (Math.floor(eye[axis]) === pos[axis]) continue
          face[axis] += Math.sign(eye[axis] - pos[axis])
          const b = bot.blockAt(face)
          if (b && (b.light > 0 || b.skyLight > 0)) return true
        }
        return false
      } catch { return false }
    },
    // "is the chunk loaded?": null from blockAt means no. Nothing about the block itself leaves this function.
    loaded: (dim, x, y, z) => dim === I.normDim(bot.game && bot.game.dimension) && blockAt(dim, x, y, z) != null,
    cfg: cfg.model })
  register(dir, mem)
  let imported = null
  if (legacy) {
    const dirs = { mem: dir, state: path.dirname(api.statePath ? api.statePath('x') : path.join(dir, 'x')), root: api.dir || path.resolve(dir, '..', '..', '..') }
    // re-readable: brain/autopilot/memory.js calls this when it re-reads the chest indexes; a file is imported again only when it changed on disk
    mem.refreshLegacy = () => { try { return require('./legacy').importLegacy({ mem, dirs, now }) } catch (e) { log('legacy import failed: ' + e.message); return null } }
    imported = mem.refreshLegacy()
  }
  let observer = null
  if (observe) { observer = require('./observer').createObserver({ bot, mem, now, cfg: cfg.observer, log, Vec3: V }); observer.start() }
  return { mem, observer, identity: { world, player }, imported }
}

module.exports = { open, attach, lookup, register, unregister, fileFor, identity, ids: I, get rules() { return require('./rules') } }
