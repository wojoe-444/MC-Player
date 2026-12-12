// brain/memory/world/identity: which world and which player a memory belongs to (issue #448).
//
// A world is named, strongest first, by:
//   explicit  api.worldId, or BOT_WORLD_ID in the environment (what an offline runner or a campaign should set: the seed + level name it created the world from)
//   level     the level.dat of MC_WORLD_DIR / api.worldDir (seed + level name), read the way tools/offline/lib/campaign-identity.js reads it
//   spawn     the world spawn point and game version the server told the bot: WEAK. Two worlds can share a spawn, and a spawn can move; use it only for the live LAN world
// and is never "unknown": with no identity the memory does not start (nothing is recorded under a shared bucket).
// A player is the profile name, else the account name, lower-cased.
'use strict'
const path = require('path')
const I = require('./ids')

function levelIdentity(worldDir) {
  try {
    const { readLevelDat } = require(path.join(__dirname, '..', '..', '..', 'tools', 'offline', 'lib', 'campaign-identity'))
    const r = readLevelDat(worldDir)
    if (!r.ok) return null
    const id = `level:${r.identity.seed}:${r.identity.levelName || ''}`
    return I.validId(id) ? id : null
  } catch { return null }
}

function resolveWorld({ explicit = null, env = process.env, worldDir = null, bot = null } = {}) {
  if (I.validId(explicit)) return { id: explicit.trim(), source: 'explicit' }
  if (I.validId(env.BOT_WORLD_ID)) return { id: String(env.BOT_WORLD_ID).trim(), source: 'explicit' }
  const dirs = [worldDir, env.MC_WORLD_DIR].filter(Boolean)
  for (const d of dirs) { const id = levelIdentity(d); if (id) return { id, source: 'level' } }
  const sp = bot && bot.spawnPoint
  if (sp && I.num(sp.x) && I.num(sp.z)) return { id: `spawn:${Math.floor(sp.x)},${Math.floor(sp.z)}@${(bot && bot.version) || '?'}`, source: 'spawn' }
  return null
}

function resolvePlayer({ profileName = null, bot = null } = {}) {
  const raw = profileName || (bot && bot.username) || null
  const p = raw ? String(raw).trim().toLowerCase() : null
  return I.validId(p) ? p : null
}

module.exports = { resolveWorld, resolvePlayer, levelIdentity }
