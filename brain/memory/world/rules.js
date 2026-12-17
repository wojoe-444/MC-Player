// brain/memory/world/rules: what a block or a source MEANS for the world memory. Pure data and pure functions (no bot, no clock, no files).
//   * classify(blockName)    -> { cat, r, h? } for the few things worth remembering (ores, wood, water, hazards, containers, stations, beds, crops), else null
//   * SOURCES / RANK         -> where a belief came from and how much it counts when two disagree
//   * confidence(), ttl      -> how a belief ages: a half-life per category, a stale line and an expiry line
//   * access(...)            -> free | ask | forbidden for an action on a thing, from Walter's rules (CLAUDE.md "agreed rules")
'use strict'

// ---- what is worth remembering ----
const ORE = /^(deepslate_)?(coal|iron|copper|gold|redstone|lapis|diamond|emerald)_ore$|^nether_(gold|quartz)_ore$|^ancient_debris$/
const ORE_FAMILY = /^(?:deepslate_|nether_)?([a-z]+?)_ore$/
const LOG = /^(oak|spruce|birch|jungle|acacia|dark_oak|mangrove|cherry|pale_oak)_log$/
const HAZARD_BLOCKS = /^(magma_block|fire|soul_fire|cactus|sweet_berry_bush|wither_rose|tnt|powder_snow|spawner|cobweb|campfire|soul_campfire)$/
const CONTAINERS = /^(chest|trapped_chest|barrel|shulker_box|[a-z_]+_shulker_box)$/
const STATIONS = /^(crafting_table|furnace|blast_furnace|smoker|anvil|chipped_anvil|damaged_anvil|enchanting_table|brewing_stand|smithing_table|grindstone|stonecutter|loom|cartography_table|fletching_table)$/
const CROPS = /^(melon|pumpkin|sugar_cane|wheat|carrots|potatoes|beetroots)$/

// classify is called on every block a sight ray hits; nearly all are stone/dirt/grass and fall through every pattern to null.
// The answer depends only on the name, so it is memoized (bounded; cleared when full). Callers still get a fresh object each time,
// exactly as before, so nobody can change the cached answer by editing what they were handed.
const CLASSIFY_MAX = 4096
const classifyMemo = new Map()
function classify(name) {
  if (typeof name !== 'string' || !name) return null
  let tpl = classifyMemo.get(name)
  if (tpl === undefined) {
    tpl = classifyUncached(name)
    if (classifyMemo.size >= CLASSIFY_MAX) classifyMemo.clear()
    classifyMemo.set(name, tpl === null ? null : Object.freeze(tpl))
  }
  return tpl === null ? null : { ...tpl }
}
function classifyUncached(name) {
  if (ORE.test(name)) { const m = ORE_FAMILY.exec(name); return { cat: 'resource', r: name === 'ancient_debris' ? 'ancient_debris' : (m ? m[1] : name) } }
  if (LOG.test(name)) return { cat: 'resource', r: 'wood' }
  if (name === 'water') return { cat: 'fluid', r: 'water' }
  if (name === 'lava') return { cat: 'hazard', r: 'lava', h: 'lava' }
  if (HAZARD_BLOCKS.test(name)) return { cat: 'hazard', r: name, h: name }
  if (CONTAINERS.test(name)) return { cat: 'container', r: 'container' }
  if (STATIONS.test(name)) return { cat: 'station', r: name }
  if (/_bed$/.test(name)) return { cat: 'bed', r: 'bed' }
  if (CROPS.test(name)) return { cat: 'resource', r: name }
  return null
}
const isAir = (name) => !name || name === 'air' || name === 'cave_air' || name === 'void_air'

// a resource asked for by an item or block name resolves to its family: raw_iron, iron_ingot, iron_ore, deepslate_iron_ore -> iron
function family(name) {
  const n = String(name || '').toLowerCase().replace(/^minecraft:/, '')
  if (LOG.test(n) || /^(logs?|wood|trees?)$/.test(n)) return 'wood'
  const m = /^(?:raw_|deepslate_|nether_)?(coal|iron|copper|gold|diamond|emerald|redstone|lapis|quartz)(?:_lazuli)?(?:_ingot|_ore|_block|_nugget)?$/.exec(n)
  return m ? m[1] : n
}

// ---- sources: where a belief came from ----
//   sight   a ray from the eye reached it (the observer)            opened  the bot opened the container and read the slots
//   mined   the bot dug it, or saw it gone from the spot            placed  the bot put it there
//   self    the bot's own body (it died here, it stood here)        walked  the bot walked this way (travel, trail)
//   told    somebody said so (Walter, a waypoint book)               legacy  an older record file that carries no proof
//   inferred  a guess made from other beliefs (never from the world)
const SOURCES = ['sight', 'opened', 'mined', 'placed', 'self', 'walked', 'told', 'legacy', 'inferred']
const RANK = { inferred: 0, legacy: 1, told: 2, walked: 2, sight: 3, placed: 3, self: 4, opened: 4, mined: 4 }
const BASE_CONF = { inferred: 0.3, legacy: 0.5, told: 0.6, walked: 0.75, sight: 0.9, placed: 0.95, self: 0.97, opened: 0.97, mined: 0.99 }
// ways of looking that are NOT fair play: refused at the door with a code, and counted (Walter's rule 1: no x-ray, nothing through walls)
const UNFAIR_VIA = /^(scan|xray|x-ray|find|findblocks|radar|chunk|chunks|server|debug|cheat|world|cheats|dump|save|level)$/i

// ---- ageing: half-life of confidence, in ms of the injected clock ----
const MIN = 60000, HOUR = 3600000, DAY = 24 * HOUR
const HALF_LIFE = { ore: 14 * DAY, wood: 3 * DAY, crop: 6 * HOUR, fluid: 30 * DAY, hazard: 7 * DAY, container: 3 * DAY, station: 14 * DAY, bed: 14 * DAY, place: 30 * DAY, death: 7 * DAY, mob: 3 * MIN, leg: 14 * DAY, trail: 30 * DAY }
// a QUANTITY (how many ore blocks, how many ingots) is a snapshot: it is trusted for this long, then reported as stale and left out of totals
const QTY_TTL = { resource: 6 * HOUR, container: 20 * MIN }
const STALE_CONF = 0.35, EXPIRE_CONF = 0.08
const DEPLETED_KEEP_MS = 7 * DAY

function halfLifeOf(cls) {
  if (!cls) return HALF_LIFE.place
  if (cls.cat === 'resource') return cls.r === 'wood' ? HALF_LIFE.wood : CROPS.test(cls.r) ? HALF_LIFE.crop : HALF_LIFE.ore
  return HALF_LIFE[cls.cat] || HALF_LIFE.place
}
const effConf = (cf, t, nowMs, hl) => cf * Math.pow(0.5, Math.max(0, nowMs - t) / hl)

// ---- Walter's rules as an access policy ----
// "Taking from shared chests is fine for common crop food; for anything else ask first." "Never raid the bot's private chest." Walter's property is never dug.
const CROP_FOOD = /^(bread|baked_potato|potato|carrot|wheat|beetroot|beetroot_soup|melon_slice|pumpkin_pie|sweet_berries)$/
const OWNERS = ['self', 'shared', 'walter', 'other', 'unknown', 'world', 'reserved']

// what may be done with a CELL record (a block in the world): action is 'dig' | 'use' | 'enter'
function cellAccess(rec, cls, action, ctx) {
  const pos = rec && rec.pos
  if (ctx && ctx.noDig && pos && (action === 'dig' || action === 'enter') && ctx.noDig(pos, rec.k)) return { mode: 'forbidden', reason: 'property' }
  const o = (rec && rec.o) || 'world'
  if (o === 'other') return { mode: 'forbidden', reason: 'owned-by-another' }
  if (o === 'walter' && (cls && (cls.cat === 'container' || cls.cat === 'station' || cls.cat === 'bed'))) return { mode: action === 'use' ? 'ask' : 'forbidden', reason: 'walters' }
  if (rec && rec.a && rec.a.mode) return { mode: rec.a.mode, reason: rec.a.why || 'told' }
  return { mode: 'free', reason: 'open-world' }
}

// what may be TAKEN from a container: item is a name or null (anything)
function containerAccess(rec, item, ctx) {
  const o = (rec && rec.o) || 'unknown'
  if (o === 'reserved' || (ctx && ctx.reserved && rec && rec.key && ctx.reserved.has(rec.key))) return { mode: 'forbidden', reason: 'reserved' }
  if (o === 'other') return { mode: 'forbidden', reason: 'owned-by-another' }
  if (rec && rec.a && rec.a.mode) return { mode: rec.a.mode, reason: rec.a.why || 'told' }
  if (o === 'self') return { mode: 'free', reason: 'my-own' }
  if (o === 'shared' || o === 'walter' || o === 'unknown') {
    if (item && CROP_FOOD.test(item)) return o === 'shared' ? { mode: 'free', reason: 'shared-crop-food' } : { mode: 'ask', reason: 'not-marked-shared' }
    return { mode: 'ask', reason: 'ask-first' }
  }
  return { mode: 'ask', reason: 'ask-first' }
}

module.exports = {
  classify, isAir, family, SOURCES, RANK, BASE_CONF, UNFAIR_VIA, HALF_LIFE, QTY_TTL, STALE_CONF, EXPIRE_CONF, DEPLETED_KEEP_MS,
  halfLifeOf, effConf, CROP_FOOD, OWNERS, cellAccess, containerAccess, MIN, HOUR, DAY
}
