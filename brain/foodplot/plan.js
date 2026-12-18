// brain/foodplot/plan.js: the pure part of the underground food plot (no bot, no world access). Geometry of the plot, what a cell needs next,
// how many carrots must stay in the bag, what may be deposited, and when the plot may grow. Everything here is tested in test/foodplot.plan.test.js.
'use strict'

// One crop on purpose (CIV-11 #727): carrots are eaten raw (no furnace, no crafting) and the harvested item is the seed, so one item is both the
// food and the planting input. Fully grown at age 7.
const CROP = Object.freeze({ block: 'carrots', item: 'carrot', maxAge: 7, maxDrop: 4 })   // maxDrop: a ripe plant drops 1 + up to 3 (no Fortune)
const OTHER_CROPS = /^(wheat|potatoes|beetroots|melon_stem|pumpkin_stem|attached_melon_stem|attached_pumpkin_stem|torchflower_crop|pitcher_crop|sweet_berry_bush)$/
const TILLABLE = new Set(['dirt', 'grass_block', 'dirt_path'])   // a hoe turns these into farmland in one use (coarse and rooted dirt are left alone)
const AIRISH = /^(air|cave_air|void_air)$/

const key = (x, z) => `${x},${z}`
const int = (n) => Math.floor(Number(n))

// zone: { x1, z1, x2, z2, y } in any order; y is the SOIL layer (the block that becomes farmland; the crop stands at y + 1).
function normZone(z) {
  if (!z) return null
  const xs = [int(z.x1 ?? z.x0), int(z.x2 ?? z.x1)], zs = [int(z.z1 ?? z.z0), int(z.z2 ?? z.z1)], y = int(z.y)
  if (![...xs, ...zs, y].every(Number.isFinite)) return null
  return { x0: Math.min(...xs), x1: Math.max(...xs), z0: Math.min(...zs), z1: Math.max(...zs), y }
}
const inZone = (zone, x, z) => !!zone && x >= zone.x0 && x <= zone.x1 && z >= zone.z0 && z <= zone.z1
const zoneCells = (zone) => zone ? (zone.x1 - zone.x0 + 1) * (zone.z1 - zone.z0 + 1) : 0
const centre = (zone) => ({ x: Math.floor((zone.x0 + zone.x1) / 2), z: Math.floor((zone.z0 + zone.z1) / 2) })
// The plot owns its soil layer and the crop layer above it, nothing else (the walls, the floor under the beds and the chest stay whoever's they are).
const owns = (zone, p) => !!zone && !!p && inZone(zone, Math.floor(p.x), Math.floor(p.z)) && Math.floor(p.y) >= zone.y && Math.floor(p.y) <= zone.y + 1

// The cells in build order: the ring round the water first (ring 1 also walls the water in), then outward; inside a ring the cells closest
// to the water's sides first. hydration: farmland within 4 blocks of water (Chebyshev) is wet. hydratedOnly drops the dry cells.
function layout(zone, water, { hydration = 4, hydratedOnly = true } = {}) {
  if (!zone) return []
  const w = water || { ...centre(zone) }
  const out = []
  for (let x = zone.x0; x <= zone.x1; x++) for (let z = zone.z0; z <= zone.z1; z++) {
    if (x === w.x && z === w.z) continue
    const ring = Math.max(Math.abs(x - w.x), Math.abs(z - w.z)), hydrated = ring <= hydration
    if (hydratedOnly && !hydrated) continue
    out.push({ x, z, ring, hydrated, k: key(x, z), d: Math.abs(x - w.x) + Math.abs(z - w.z) })
  }
  out.sort((a, b) => a.ring - b.ring || a.d - b.d || a.x - b.x || a.z - b.z)
  return out
}

// What a cell needs next, from the three blocks of its column (names, plus the crop's age and the light at the crop's cell when known).
//   ripe | growing     carrots on farmland (ours to harvest when ripe)
//   bare               farmland with room above: plant
//   till               dirt / grass / path with room above: hoe, then plant
//   fill               no soil yet (air) on a solid floor: a dirt block first
//   dark               light at the crop's cell is known and below minLight (carrots do not grow; the chamber's lighting is the human's)
//   foreign            somebody else's crop stands there: never touched
//   blocked            anything else (a torch, a wall, stone floor, water): never touched
//   unloaded           the chunk is not loaded
function classify({ ground, above, below, age = null, light = null, belowSolid = null }, { minLight = 9 } = {}) {
  if (!ground || !above || !below) return 'unloaded'
  if (above === CROP.block) return ground === 'farmland' ? (Number(age) >= CROP.maxAge ? 'ripe' : 'growing') : 'blocked'
  if (OTHER_CROPS.test(above)) return 'foreign'
  if (!AIRISH.test(above)) return 'blocked'
  if (Number.isFinite(light) && light < minLight) return 'dark'
  if (ground === 'farmland') return 'bare'
  if (TILLABLE.has(ground)) return 'till'
  const solid = belowSolid ?? !(AIRISH.test(below) || /^(water|lava)$/.test(below))
  if (AIRISH.test(ground) && solid) return 'fill'
  return 'blocked'
}

// Carrots that stay in the bag: the spots waiting for a seed, cells about to be built, the next expansion while there is room left, and a small buffer.
function reserve({ pending = 0, unplanted = 0, nextStep = 0, keep = 4 } = {}) {
  return Math.max(0, pending) + Math.max(0, unplanted) + Math.max(0, nextStep) + Math.max(0, keep)
}

// Net food the plot made: every harvested carrot is new food; every carrot planted was spent (from the supplied stock or an earlier harvest).
// Supplied stock therefore never counts: a plot that only replants what it was given has produced 0.
const produced = (l) => Math.max(0, (l.harvested || 0) - (l.planted || 0))
const banked = (l) => (l.deposited || 0) - (l.withdrawn || 0)

// How many carrots may go into the chest now: what is spare in the bag, and never more than the plot made itself minus what is already banked.
function depositable({ bag = 0, reserveN = 0, ledger = {} } = {}) {
  return Math.max(0, Math.min(bag - reserveN, produced(ledger) - banked(ledger)))
}

// Grow the plot by `step` cells when (a) the current size is fully built, (b) it has completed `minCycles` harvests of every cell at this size,
// (c) it has already made at least `step` carrots net (the new cells are paid for by the plot, not the supplied stock), (d) the bag holds the seeds
// for the replant spots plus the new cells, and (e) there is room. force (chat "expand the food plot") skips (b) and (c) but never (d) or (e).
function expansion({ target, active, capacity, step, harvestsAtSize = 0, minCycles = 1, ledger = {}, seeds = 0, pending = 0, force = false }) {
  if (target >= capacity) return { expand: false, why: 'the plot is as big as the zone allows' }
  if (active < target) return { expand: false, why: `the plot is not fully built yet (${active}/${target} cells)` }
  const cycles = active > 0 ? Math.floor(harvestsAtSize / active) : 0
  if (!force && cycles < minCycles) return { expand: false, why: `waiting for a full harvest at ${target} cells (${harvestsAtSize}/${active * minCycles})` }
  const n = Math.min(step, capacity - target)
  if (!force && produced(ledger) < n) return { expand: false, why: `the plot has made ${produced(ledger)} carrots net, it needs ${n} to pay for new cells` }
  if (seeds - pending < n) return { expand: false, why: `I need ${n + pending} carrots in my bag for new cells and I have ${seeds}` }
  return { expand: true, to: target + n, n }
}

// The bot's agreed zones (brain/state/zone.json, the same file the autopilot obeys): workZone { x, z, r } is where it may work; noDig circles
// { x, z, r } are never dug in unless an allow box { x0..x1, y0..y1, z0..z1, blocks: regex } names the block. Harvesting a carrot is a dig, so a
// cell inside a noDig circle is only farmed when an allow box covering it matches "carrots". No rules file: nothing is refused.
const safeRe = (s) => { try { return new RegExp(s) } catch { return /$^/ } }
function noDigAt(rules, x, y, z, block = CROP.block) {
  if (!rules || !Array.isArray(rules.noDig)) return false
  if (!rules.noDig.some(c => Math.hypot(x - c.x, z - c.z) <= c.r)) return false
  return !(rules.allow || []).some(a => x >= a.x0 && x <= a.x1 && y >= a.y0 && y <= a.y1 && z >= a.z0 && z <= a.z1 && safeRe(a.blocks).test(block))
}
function outsideWorkZone(rules, zone) {
  const w = rules && rules.workZone
  if (!w || !Number.isFinite(w.r) || !zone) return false
  return Math.hypot(Math.max(Math.abs(zone.x0 - w.x), Math.abs(zone.x1 - w.x)),
    Math.max(Math.abs(zone.z0 - w.z), Math.abs(zone.z1 - w.z))) > w.r
}

module.exports = { CROP, TILLABLE, OTHER_CROPS, key, normZone, noDigAt, outsideWorkZone, inZone, zoneCells, centre, owns, layout, classify, reserve, produced, banked, depositable, expansion }
