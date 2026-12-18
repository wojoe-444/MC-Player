// Bag room: keep the bag from filling up. Whenever fewer than `minFree` slots are free (before a job starts, and by a routine every 20 s) it
//   1. sends smeltables to the furnace input chests (api.depositSmeltables, honours brain/state/reserved.json);
//   2. stashes everything that is not needed into the nearest base chests with space (Walter, 04:34: "any of the chests in the base are fine"):
//      the mine storage chests (brain/mining/config.json) and the house chest when they are within `baseChestRange` blocks, and any other
//      chest/barrel within `radius` blocks, except the furnace stations' own fuel/input/output chests. Worn armor, tools, food, torches, ladders,
//      planks/logs/wood/sticks, ingots, buckets, reserved.json amounts and the seeds/food stack the farm needs stay on the bot. Smeltables the
//      furnaces did not take (step 1 found no station in reach) are stashed too, above what the furnace rules keep (48 cobblestone ...).
//      Every walk to a chest is a plain walk (escalate: false): a chest behind someone's wall is left alone, never dug to. A chest with a block
//      on its lid (it would not open) is not walked to; a base position where no chest stands any more is not walked to; a chest (or table)
//      is opened only with its CENTRE within 4.5 of the eye and in view: after the walk, one short plain step closes the gap the navigator's
//      nearest-face reach leaves (never onto lava, water or a drop), or it is skipped with a note.
//   3. packs the bag when no chest freed enough (live LAN 62616, 2026-12-17: 36/36 slots, 1,900 blocks from home, bag-room freed nothing
//      and every job stalled): partial stacks of one item are merged, then multi-slot stackables are crafted into their storage blocks
//      (4 clay_ball -> clay in the bag's own 2x2 grid; 9 coal -> coal_block only at a crafting table already standing in reach or a plain
//      walk away; never a table placed, never a log used) and only when that strictly lowers the slots used. The grid is filled with plain
//      window clicks so that the first batch empties one stack: the result always has a slot to go to. mineflayer's bot.craft() is NOT used
//      here: with a full bag its put-away clicks slot -999 and throws the product on the ground (mineflayer lib/plugins/inventory.js
//      putSelectedItemRange -> tossLeftover).
//   4. nothing is ever thrown on the ground; if nothing helped the job starts anyway, Walter is told once per 10 minutes, every run ends with
//      one honest log line (also "0 slots freed" and why), and a run that freed nothing is not repeated until the bag changes or
//      `stuckBackoffMs` passes.
const fs = require('fs')
const path = require('path')
const { Vec3 } = require('vec3')
const smeltables = require('./smeltables')
const { LOG_RE } = require('./autopilot/timber')

// LOG_RE (brain/autopilot/timber.js) matches every overworld wood in all four forms (oak_log, oak_wood, stripped_oak_log, stripped_oak_wood ...)
// and the nether stems/hyphae: Walter's Earth map grows its trees as *_wood blocks, which '_log$' alone stashed away (live LAN 62616).
const KEEP = new RegExp([
  '_(pickaxe|axe|shovel|hoe|sword)$', '^(shield|bow|crossbow|arrow|spectral_arrow|trident|fishing_rod|flint_and_steel|shears|elytra|compass|clock|map|filled_map|lead|name_tag)$',
  '(^|_)bucket$', '^torch$', '^soul_torch$', '^lantern$', '^ladder$', '^crafting_table$', '^furnace$', '^chest$', '^barrel$', '^bed$|_bed$',
  '_planks$', '^stick$', '_log$', LOG_RE.source, '_ingot$', '^netherite_scrap$', '^golden_apple$', '^enchanted_golden_apple$', '^totem_of_undying$', '^ender_pearl$',
  '^white_wool$', '^bone_meal$'
].join('|'))
const ARMOR = /^(netherite|diamond|iron|chainmail|golden|leather|turtle)_(helmet|chestplate|leggings|boots)$/
const SEEDS = /^(wheat_seeds|beetroot_seeds|melon_seeds|pumpkin_seeds|torchflower_seeds|pitcher_pod)$/
const KEEP_COAL = 16, KEEP_SAPLINGS = 16, KEEP_SEEDS = 16, KEEP_WHEAT = 16, KEEP_FOOD = 64
// the house chest of the first base (brain/routines and brain/treefarm name the same spot). A base position is only walked to while a chest or
// barrel stands there (or its chunk is not loaded yet): a moved chest, or a new world where that spot is open ground, is never a walk.
const HOUSE = [-1064, 160, 2326]
const WARN_MS = 10 * 60000
// Fair reach for an open: the eye within 4.5 of the block's CENTRE (Walter's rule 1, as every lab checks it). The navigator's "in reach" is
// 4.2-4.5 to the block's NEAREST face, which can leave the eye 4.6-5.1 from the centre (live-like lab, Wave 20D: both base chests 4.75 away).
const REACH = 4.5
const CONTAINER = /^(chest|trapped_chest|barrel)$/
// vanilla ChestBlock.getConnectedDirection: the other half of a 'left' chest is clockwise of its facing, of a 'right' one counter-clockwise
const CLOCKWISE = { north: [1, 0], east: [0, 1], south: [-1, 0], west: [0, -1] }
// a cell the feet may step into on a short reach step: nothing that burns, drowns, slows or cuts
const HAZARD = /^(lava|water|fire|soul_fire|magma_block|campfire|soul_campfire|cactus|sweet_berry_bush|powder_snow|wither_rose|cobweb|pointed_dripstone)$/

// Storage-block compactions. size 2 = the bag's own 2x2 grid (no table), size 3 = a crafting table. All results are 1 block per craft.
const COMPACT = [
  ...Object.entries({ clay_ball: 'clay', snowball: 'snow_block', glowstone_dust: 'glowstone', quartz: 'quartz_block', brick: 'bricks', nether_brick: 'nether_bricks', honeycomb: 'honeycomb_block', amethyst_shard: 'amethyst_block' })
    .map(([input, output]) => ({ input, output, size: 2, k: 4, r: 1 })),
  ...Object.entries({ coal: 'coal_block', raw_iron: 'raw_iron_block', raw_copper: 'raw_copper_block', raw_gold: 'raw_gold_block', iron_ingot: 'iron_block', copper_ingot: 'copper_block', gold_ingot: 'gold_block', wheat: 'hay_block', dried_kelp: 'dried_kelp_block', redstone: 'redstone_block', lapis_lazuli: 'lapis_block', slime_ball: 'slime_block', bone_meal: 'bone_block' })
    .map(([input, output]) => ({ input, output, size: 3, k: 9, r: 1 }))
]
const COMPACT_KEEP = { coal: KEEP_COAL, wheat: KEEP_WHEAT }
const STACK16 = new Set(['snowball', 'egg', 'ender_pearl', 'honey_bottle', 'armor_stand', 'bucket'])
const defaultStackSize = (name) => (STACK16.has(name) ? 16 : 64)
// the crafting grid slots of a window: the bag's 2x2 (slots 1-4), a table's 3x3 (1-9), a 2x2 recipe in a table's top-left corner
const GRID = { bag2: [1, 2, 3, 4], table3: [1, 2, 3, 4, 5, 6, 7, 8, 9], table2: [1, 2, 4, 5] }

function readReserved(override) {
  if (override) return override
  try { return JSON.parse(fs.readFileSync(path.join(__dirname, 'state', 'reserved.json'), 'utf8').replace(/^﻿/, '')) } catch { return {} }
}

// inventory: [{name,count}] (worn armor is not in the inventory list) -> [{name,count}] to stash in chests.
// opts.overflow: also the smeltables the furnace rules would deposit (used once the furnaces had their chance and did not take them).
function plan(inventory, opts = {}) {
  const reserved = readReserved(opts.reserved)
  const total = {}
  for (const it of inventory) total[it.name] = (total[it.name] || 0) + it.count
  for (const [n, k] of Object.entries(reserved)) if (typeof k === 'number' && total[n]) total[n] = Math.max(0, total[n] - k)
  const smeltSpare = {}
  if (opts.overflow) for (const t of smeltables.plan(inventory, { reserved })) smeltSpare[t.name] = t.count
  let saplings = 0, foodRoom = KEEP_FOOD
  const out = []
  // food: cooked food first (best first), then bread/crops; the stack the bot keeps is 64 in total, the rest is stashed
  const FOOD_ORDER = [...smeltables.COOKED_FOOD]
  const foodKeep = {}
  for (const n of FOOD_ORDER) { if (!total[n]) continue; const k = Math.min(total[n], foodRoom); foodKeep[n] = k; foodRoom -= k }
  for (const [name, count] of Object.entries(total)) {
    let n = 0
    if (ARMOR.test(name)) n = count                                   // spare armor (the worn pieces are not in the inventory list)
    else if (name === 'coal' || name === 'charcoal') n = Math.max(0, count - KEEP_COAL)
    else if (/_sapling$|^mangrove_propagule$/.test(name)) { const keep = Math.min(count, Math.max(0, KEEP_SAPLINGS - saplings)); saplings += keep; n = count - keep }
    else if (SEEDS.test(name)) n = Math.max(0, count - KEEP_SEEDS)
    else if (name === 'wheat') n = Math.max(0, count - KEEP_WHEAT)
    else if (name in foodKeep) n = total[name] - foodKeep[name]
    else if (name === 'potato') n = 0                                    // seed potatoes: smeltables.plan keeps 16 and handles the rest
    else if (KEEP.test(name)) n = 0
    else if (smeltables.isSmeltable(name)) n = Math.min(count, smeltSpare[name] || 0)
    else n = count
    if (n > 0) out.push({ name, count: n })
  }
  return out
}

// ---------------------------------------------------------------- packing the bag (pure planning) ----------------------------------------------------------------
// A model of the bag: slot -> {name, count, plain}, plus the empty slots. plain = no components/NBT, so two stacks of it can merge.
const plainItem = (it) => !it.nbt && !(Array.isArray(it.components) && it.components.length)
function modelOfList(inventory, free) {
  const slots = new Map()
  let next = 1000
  for (const it of inventory) { if (!it || !(it.count > 0)) continue; const s = it.slot != null ? it.slot : next++; slots.set(s, { name: it.name, count: it.count, plain: plainItem(it) }) }
  const empty = []
  for (let i = 0; i < free; i++) empty.push(-1 - i)                 // virtual empty slots
  return { slots, free: empty }
}
const cloneModel = (m) => ({ slots: new Map([...m.slots].map(([s, it]) => [s, { ...it }])), free: m.free.slice() })
const stacksOf = (m, name) => [...m.slots].filter(([, it]) => it.name === name && it.plain).map(([slot, it]) => ({ slot, count: it.count }))
const slotsUsed = (m, names) => [...m.slots.values()].filter(it => names.includes(it.name)).length
function takeFrom(m, slot, n) {
  const it = m.slots.get(slot)
  it.count -= n
  if (it.count <= 0) { m.slots.delete(slot); m.free.push(slot) }
}
function addTo(m, slot, name, n) {
  const it = m.slots.get(slot)
  if (it) { it.count += n; return }
  const i = m.free.indexOf(slot)
  if (i >= 0) m.free.splice(i, 1)
  m.slots.set(slot, { name, count: n, plain: true })
}

// The next pour of one partial stack into another of the same item: smallest into the largest that is not full, for an item whose
// stacks use more slots than its count needs. -> {name, from, to} | null
function nextMerge(m, stackSize) {
  const byName = new Map()
  for (const [slot, it] of m.slots) { if (!it.plain) continue; if (!byName.has(it.name)) byName.set(it.name, []); byName.get(it.name).push({ slot, count: it.count }) }
  for (const [name, list] of byName) {
    const size = stackSize(name)
    if (size <= 1 || list.length < 2) continue
    const total = list.reduce((a, s) => a + s.count, 0)
    if (list.length <= Math.ceil(total / size)) continue
    const partial = list.filter(s => s.count < size).sort((a, b) => a.count - b.count || a.slot - b.slot)
    if (partial.length < 2) continue
    return { name, from: partial[0].slot, to: partial[partial.length - 1].slot }
  }
  return null
}
function applyMerge(m, mv, stackSize) {
  const a = m.slots.get(mv.from), b = m.slots.get(mv.to)
  const n = Math.min(a.count, stackSize(mv.name) - b.count)
  b.count += n
  takeFrom(m, mv.from, n)
}

// The next round of a compaction: n crafts whose ingredients come out of `sources` (in this order; every source but the last is emptied, the
// last may keep a rest) and whose results go to `dest`. With no empty slot and no output stack with room, the round empties the smallest
// ingredient stack completely (topped up from the next ones to a whole number of crafts), so its slot takes the result: with 176 clay_ball
// (64+64+48) and a full bag that is 12 crafts from the 48 stack -> 12 clay in its slot, then 32 more onto it from both 64 stacks -> two slots free.
// -> {n, sources:[{slot, take}], dest} | null (nothing more can be done)
function nextRound(m, R, left, stackSize) {
  const sI = stackSize(R.input), sO = stackSize(R.output)
  const ins = stacksOf(m, R.input).sort((a, b) => a.count - b.count || a.slot - b.slot)
  const total = ins.reduce((a, s) => a + s.count, 0)
  if (left <= 0 || total < R.k) return null
  const outs = stacksOf(m, R.output).filter(s => s.count < sO).sort((a, b) => b.count - a.count || a.slot - b.slot)
  let n, dest
  if (outs.length || m.free.length) {
    n = Math.min(left, Math.floor((outs.length ? sO - outs[0].count : sO) / R.r), sI, Math.floor(total / R.k))
    dest = outs.length ? outs[0].slot : m.free[0]
  } else {
    const a = ins[0]
    n = Math.ceil(a.count / R.k)
    if (n > left || n > sI || n * R.r > sO || n * R.k > total) return null
    dest = a.slot
  }
  if (!(n > 0)) return null
  const sources = []
  let need = n * R.k
  for (const s of ins) { if (need <= 0) break; const take = Math.min(s.count, need); sources.push({ slot: s.slot, take }); need -= take }
  return { n, sources, dest }
}
function applyRound(m, R, round) {
  for (const s of round.sources) takeFrom(m, s.slot, s.take)
  addTo(m, round.dest, R.output, round.n * R.r)
}

// inventory: [{name, count, slot?, nbt?}] (the bag's 36 slots; worn armor and the offhand are not in it)
// opts: { reserved = brain/state/reserved.json, table = false (3x3 compactions allowed: a crafting table is in reach), merge = true,
//         free = empty slots (default bagSize - inventory.length), bagSize = 36, stackSize = (name) => max stack, only = [input names] }
// -> { steps: [{kind:'merge', name, slotsBefore, slotsAfter, gain} | {kind:'craft', input, output, size, k, batches, keep, total, left,
//                made, slotsBefore, slotsAfter, gain, rounds}], skipped: [{input, total, reason}], freeBefore, freeAfter, gain }
// Every step strictly lowers the slots used, simulated round by round from a bag with `free` empty slots (so a full bag is planned exactly as it
// can be executed). Never below KEEP_COAL coal, KEEP_WHEAT wheat or a reserved.json amount.
function planCompactions(inventory, opts = {}) {
  const stackSize = opts.stackSize || ((name) => { const it = inventory.find(i => i && i.name === name && i.stackSize); return it ? it.stackSize : defaultStackSize(name) })
  const reserved = readReserved(opts.reserved)
  const items = inventory.filter(it => it && it.count > 0)
  const free = opts.free != null ? opts.free : Math.max(0, (opts.bagSize || 36) - items.length)
  let m = modelOfList(items, free)
  const freeBefore = m.free.length
  const steps = [], skipped = []
  if (opts.merge !== false) {
    const names = new Set()
    for (let guard = 0; guard < 200; guard++) { const mv = nextMerge(m, stackSize); if (!mv) break; names.add(mv.name); applyMerge(m, mv, stackSize) }
    // report per item (the pours were applied above in the same order the bag will see them)
    const before = modelOfList(items, free)
    for (const name of names) { const a = slotsUsed(before, [name]), b = slotsUsed(m, [name]); steps.push({ kind: 'merge', name, slotsBefore: a, slotsAfter: b, gain: a - b }) }
  }
  for (const R of COMPACT) {
    if (opts.only && !opts.only.includes(R.input)) continue
    const ins = stacksOf(m, R.input)
    if (!ins.length) continue
    const total = ins.reduce((a, s) => a + s.count, 0)
    const keep = (COMPACT_KEEP[R.input] || 0) + (typeof reserved[R.input] === 'number' ? reserved[R.input] : 0)
    const batches = Math.floor(Math.max(0, total - keep) / R.k)
    if (R.size === 3 && !opts.table) { skipped.push({ input: R.input, total, reason: 'needs a crafting table in reach' }); continue }
    if (batches <= 0) { skipped.push({ input: R.input, total, reason: keep ? `keeping ${keep}, fewer than ${R.k} to spare` : `fewer than ${R.k}` }); continue }
    const sim = cloneModel(m)
    const names = [R.input, R.output]
    const slotsBefore = slotsUsed(sim, names)
    let left = batches, rounds = 0
    for (let guard = 0; guard < 200 && left > 0; guard++) { const round = nextRound(sim, R, left, stackSize); if (!round) break; applyRound(sim, R, round); left -= round.n; rounds++ }
    const made = batches - left
    const slotsAfter = slotsUsed(sim, names)
    if (!made) { skipped.push({ input: R.input, total, reason: 'no slot for the first block (full bag, no stack to empty)' }); continue }
    if (slotsAfter >= slotsBefore) { skipped.push({ input: R.input, total, reason: `would free 0 slots (${slotsBefore} -> ${slotsAfter})` }); continue }
    steps.push({ kind: 'craft', input: R.input, output: R.output, size: R.size, k: R.k, batches: made, keep, total, left: total - made * R.k, made: made * R.r, slotsBefore, slotsAfter, gain: slotsBefore - slotsAfter, rounds })
    m = sim
  }
  return { steps, skipped, freeBefore, freeAfter: m.free.length, gain: m.free.length - freeBefore }
}

function install({ bot, api, say, log = () => {}, now = Date.now, minFree = 6, targetFree = 12, storageChests = null, radius = 48, maxChests = 8, cooldownMs = 2 * 60000, furnaceConfig = null,
  reserved = null, house = HOUSE, baseChestRange = 256, stuckBackoffMs = null, tableRadius = null }) {
  const mining = (storageChests || (() => { try { return require('./mining/config.json').storageChests } catch { return [] } })()).map(a => new Vec3(a[0], a[1], a[2]))
  const housePos = house ? new Vec3(house[0], house[1], house[2]) : null
  const backoffMs = stuckBackoffMs != null ? stuckBackoffMs : Math.max(60000, cooldownMs)
  let fcfg = furnaceConfig
  if (!fcfg) { try { fcfg = require('./furnace-config.json') } catch { fcfg = { stations: [] } } }
  // the furnace stations' own chests (fuel/input/output, including the other half of a double chest) are never used as a stash
  const forbidden = new Set()
  const k3 = (p) => `${p[0]},${p[1]},${p[2]}`
  for (const st of fcfg.stations || []) for (const u of st.units || []) for (const role of ['fuel', 'input', 'output']) {
    const p = u[role]; if (!p) continue
    for (const [dx, dz] of [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]]) forbidden.add(k3([p[0] + dx, p[1], p[2] + dz]))
  }
  // -Infinity, not 0: a clock that starts at 0 (a test clock, a fresh process clock) would otherwise read the first run as "just warned"
  let lastTry = -Infinity, lastWarn = -Infinity, stuck = null
  const free = () => bot.inventory.emptySlotCount()
  const have = (n) => bot.inventory.items().filter(i => i.name === n).reduce((s, i) => s + i.count, 0)
  const sleep = (ms) => new Promise(r => setTimeout(r, ms))
  const itemId = (n) => bot.registry.itemsByName[n].id
  const dist = (p) => bot.entity.position.distanceTo(p)
  const stackSize = (n) => { const d = bot.registry.itemsByName[n]; return d && d.stackSize ? d.stackSize : defaultStackSize(n) }
  const signature = () => bot.inventory.items().map(i => `${i.name}:${i.count}`).sort().join(',')
  const isAbort = (e) => !!e && e.name === 'AbortError'
  const withTimeout = (p, ms, what) => { let t; return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`${what} timed out`)), ms) })]).finally(() => clearTimeout(t)) }
  // mineflayer's openBlock waits for the NEXT 'windowOpen' (20 s): an open the server never answered (a cat on the chest, lag) still listens
  // after we gave up at `ms` and takes whatever window opens next, the next chest's or the table's. A window that opens while one of our
  // opens waits is claimed synchronously inside the emit (before any promise callback runs), so the given-up open never closes it. Only a
  // window that is nobody's (the server answering late), during a run of ours, is closed: every later click would go to it.
  const claimed = new WeakSet()
  let running = 0
  const on = (ev, fn) => { if (typeof bot.on === 'function') bot.on(ev, fn) }
  const off = (ev, fn) => { if (typeof bot.removeListener === 'function') bot.removeListener(ev, fn) }
  async function openWithin(open, ms, what) {
    const claim = (w) => { if (w && typeof w === 'object') claimed.add(w) }
    on('windowOpen', claim)
    const p = Promise.resolve().then(open)
    try { return await withTimeout(p, ms, what) } catch (e) {
      p.then(w => { if (w && running > 0 && !claimed.has(w) && (bot.currentWindow == null || bot.currentWindow === w)) { try { if (typeof w.close === 'function') w.close(); else bot.closeWindow(w) } catch {} } }, () => {})
      throw e
    } finally { off('windowOpen', claim) }
  }

  // ---------------------------------------------------------------- reach, lids ----------------------------------------------------------------
  const eye = () => bot.entity.position.offset(0, 1.62, 0)
  const centreOf = (p) => new Vec3(p.x + 0.5, p.y + 0.5, p.z + 0.5)
  const reachOf = (p) => eye().distanceTo(centreOf(p))
  const blockAt = (p) => { try { return bot.blockAt(p) } catch { return null } }
  const opaqueFull = (b) => !!b && b.boundingBox === 'block' && !b.transparent && Array.isArray(b.shapes) && b.shapes.length === 1 && b.shapes[0].join() === '0,0,0,1,1,1'
  // vanilla ChestBlock.isChestBlockedAt: a chest (either half of a double chest) under an opaque full block does not open; a barrel does
  function lidBlocked(pos) {
    const b = blockAt(pos)
    if (!b || !/(^|_)chest$/.test(b.name)) return false
    const cells = [pos]
    let pr = {}
    try { pr = typeof b.getProperties === 'function' ? b.getProperties() : {} } catch {}
    if (pr.type && pr.type !== 'single' && CLOCKWISE[pr.facing]) { const [dx, dz] = CLOCKWISE[pr.facing], s = pr.type === 'left' ? 1 : -1; cells.push(pos.offset(s * dx, 0, s * dz)) }
    return cells.some(p => opaqueFull(blockAt(p.offset(0, 1, 0))))
  }
  // a cell the body may touch on a reach step: a solid block (a wall, the target: the body only bumps into it) or an open cell over solid,
  // safe floor (no drop, no lava/water/fire/cactus...) with nothing harmful at the feet or head
  const safeCell = (x, y, z) => {
    const feet = blockAt(new Vec3(x, y, z)), head = blockAt(new Vec3(x, y + 1, z)), floor = blockAt(new Vec3(x, y - 1, z))
    if (!feet || !head || HAZARD.test(feet.name) || HAZARD.test(head.name)) return false
    if (feet.boundingBox === 'block') return true
    return !!floor && floor.boundingBox === 'block' && !HAZARD.test(floor.name)
  }
  const tick = () => new Promise(resolve => { let t; const done = () => { clearTimeout(t); off('physicsTick', done); resolve() }; t = setTimeout(done, 100); on('physicsTick', done) })
  // The navigator stops where the block's nearest face is in reach; an open needs its centre in reach. Walk the last bit like a player does:
  // looking level at the block, plain forward (no sprint, no jump), only onto safe level floor, at most 1.5 blocks, never into the block.
  // -> true when the eye ends within REACH of the centre.
  async function stepIntoReach(ctx, pos) {
    if (reachOf(pos) <= REACH) return true
    if (!bot.entity.onGround || typeof bot.setControlState !== 'function' || typeof bot.lookAt !== 'function') return false
    const c = centreOf(pos), start = bot.entity.position.clone(), y = Math.floor(start.y + 0.01)
    let last = start, still = 0
    try {
      for (let i = 0; i < 40; i++) {
        if (ctx && ctx.aborted) break
        const me = bot.entity.position
        const dx = c.x - me.x, dz = c.z - me.z, h = Math.hypot(dx, dz)
        if (reachOf(pos) <= REACH - 0.15 || h < 1.0 || me.distanceTo(start) > 1.5) break
        // every cell the 0.6-wide body would touch 0.5 ahead must be safe level floor (a block, the target itself, lava, a drop: stop)
        const ax = me.x + dx / h * 0.5, az = me.z + dz / h * 0.5
        let safe = true
        for (const x of new Set([Math.floor(ax - 0.31), Math.floor(ax + 0.31)])) for (const z of new Set([Math.floor(az - 0.31), Math.floor(az + 0.31)])) if (!safeCell(x, y, z)) safe = false
        if (!safe) break
        await bot.lookAt(new Vec3(c.x, me.y + 1.62, c.z), true)
        bot.setControlState('forward', true)
        await tick()
        if (bot.entity.position.distanceTo(last) < 0.01) { if (++still >= 4) break } else still = 0
        last = bot.entity.position.clone()
      }
    } finally { try { bot.setControlState('forward', false) } catch {} }
    for (let i = 0; i < 4; i++) await tick()                     // come to rest
    return reachOf(pos) <= REACH
  }

  function candidates() {
    const seen = new Set(), out = []
    const add = (p) => {
      const k = k3([p.x, p.y, p.z]); if (seen.has(k) || forbidden.has(k)) return
      // the other half of a double chest is the same container
      for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) if (seen.has(k3([p.x + dx, p.y, p.z + dz]))) { seen.add(k); return }
      seen.add(k); out.push(p)
    }
    // a base position counts while a container stands there (or its chunk is not loaded): no walk to an empty spot, a moved chest, an old world
    const baseOk = (p) => { const b = blockAt(p); return !b || CONTAINER.test(b.name) }
    // the base chests only when the bot is at (or near) the base: never a walk across the map for a stash (live: 1,900 blocks away)
    for (const p of mining) if (dist(p) <= baseChestRange && baseOk(p)) add(p)
    if (housePos && dist(housePos) <= baseChestRange && baseOk(housePos)) add(housePos)
    try {
      const ids = ['chest', 'barrel', 'trapped_chest'].map(n => bot.registry.blocksByName[n] && bot.registry.blocksByName[n].id).filter(Boolean)
      for (const p of bot.findBlocks({ matching: ids, maxDistance: radius, count: 60 })) add(p)
    } catch {}
    return out.sort((a, b) => dist(a) - dist(b)).slice(0, maxChests + 4)
  }

  async function storeSpare(ctx, report = { notes: [] }) {
    const moved = {}
    let visited = 0, lids = 0, far = 0
    const cands = candidates()
    report.inRange = cands.length
    for (const pos of cands) {
      if (free() >= targetFree || visited >= maxChests) break
      const todo = plan(bot.inventory.items(), { overflow: true, reserved })
      if (!todo.length) break
      ctx && ctx.checkpoint()
      // a chest under an opaque block (Walter's, on its lid) does not open: no walk, no open that the server refuses and that hangs
      if (lidBlocked(pos)) { lids++; continue }
      // a plain walk: a chest the planner cannot reach on foot (walled in, up a cliff) is skipped, never dug or pillared to
      try { if (!(await api.gotoNear({ pos, ctx, label: 'a base chest', ms: 60000, escalate: false }))) continue } catch (e) { if (isAbort(e)) throw e; continue }
      const blk = bot.blockAt(pos)
      if (!blk || !/chest|barrel/.test(blk.name)) continue
      if (api.ensureLineOfSight && !(await api.ensureLineOfSight({ ctx, target: blk, label: 'the chest' }))) continue
      // in view; now its centre in reach too (one short plain step), or no open at all
      if (!(await stepIntoReach(ctx, pos))) { ctx && ctx.checkpoint(); far++; continue }
      ctx && ctx.checkpoint()
      if (api.ensureLineOfSight && !(await api.ensureLineOfSight({ ctx, target: blk, label: 'the chest' }))) continue
      if (reachOf(pos) > REACH) { far++; continue }
      visited++
      let win, misses = 0
      try {
        win = await openWithin(() => bot.openContainer(blk), 10000, 'opening the chest')
        report.opened = (report.opened || 0) + 1
        for (const t of todo) {
          // a preemption is answered between two deposits, not after all of them (the finally closes the window)
          ctx && ctx.checkpoint()
          if (free() >= targetFree || misses >= 3) break
          const before = have(t.name)
          try { await win.deposit(itemId(t.name), null, t.count) } catch (e) { log(`bag-room: deposit ${t.name}: ${e.message}`) }
          for (let i = 0; i < 8 && have(t.name) === before; i++) await sleep(100)
          await sleep(120)
          const got = before - have(t.name)
          if (got > 0) { moved[t.name] = (moved[t.name] || 0) + got; misses = 0 } else misses++
        }
      } catch (e) { if (isAbort(e)) throw e; log('bag-room: ' + e.message) } finally { try { win && win.close() } catch {} }
    }
    if (lids) report.notes.push(`${lids} chest${lids === 1 ? '' : 's'} with a block on the lid`)
    if (far) report.notes.push(`${far} chest${far === 1 ? '' : 's'} in view but out of reach`)
    return moved
  }

  // ---------------------------------------------------------------- packing the bag (window clicks) ----------------------------------------------------------------
  // Only plain left/right clicks (mode 0), the same clicks mineflayer's own craft() makes, never slot -999 (the ground).
  // mineflayer 4.39 applies a click to its own view at once and then, for a crafting-grid or result slot, waits for the server's
  // 'updateSlot:0' (20 s, then it throws "Event updateSlot:0 did not fire"): on Walter's 1.21.6 server that update sometimes never
  // comes. The click has been sent either way, so a missing confirmation is waited for 2.5 s at most and never aborts the packing; whether
  // the server really crafted is read from the slots afterwards.
  let slowClicks = 0
  const click = async (win, slot, button) => {
    if (!(slot >= 0)) throw new Error('refusing a click outside the window')
    const p = Promise.resolve().then(() => bot.clickWindow(slot, button, 0))
    let t
    const soft = new Promise(resolve => { t = setTimeout(() => resolve('slow'), 2500) })
    try {
      if ((await Promise.race([p, soft])) === 'slow') slowClicks++
    } catch (e) {
      if (!/did not fire|timed? ?out/i.test(String(e && e.message))) throw e
      slowClicks++
    } finally { clearTimeout(t); p.catch(() => {}) }
  }
  const waitFor = async (cond, ms) => { for (let i = 0; i * 50 < ms; i++) { if (cond()) return true; await sleep(50) } return cond() }
  const live = (win) => {
    const slots = new Map(), empty = []
    for (let s = win.inventoryStart; s < win.inventoryEnd; s++) {
      const it = win.slots[s]
      if (it && it.count > 0) slots.set(s, { name: it.name, count: it.count, plain: plainItem(it) }); else empty.push(s)
    }
    return { slots, free: empty }
  }
  const sameKind = (a, b) => a && b && a.type === b.type && plainItem(a) && plainItem(b)
  // put whatever is on the cursor down: `prefer`, a stack of it with room, an empty slot. Never on the ground.
  async function putDown(win, prefer) {
    for (let guard = 0; win.selectedItem && guard < 40; guard++) {
      const c = win.selectedItem
      const fits = (s) => { const it = win.slots[s]; return !it || (sameKind(it, c) && it.count < it.stackSize) }
      let target = prefer != null && prefer >= win.inventoryStart && fits(prefer) ? prefer : null
      for (let s = win.inventoryStart; target == null && s < win.inventoryEnd; s++) { const it = win.slots[s]; if (it && sameKind(it, c) && it.count < it.stackSize) target = s }
      for (let s = win.inventoryStart; target == null && s < win.inventoryEnd; s++) if (!win.slots[s]) target = s
      if (target == null) return false
      await click(win, target, 0)
      prefer = null
    }
    return !win.selectedItem
  }
  // anything left in the crafting grid (or on the cursor) goes back into the bag; what has no room stays in the grid, never on the ground
  async function restoreGrid(win, grid) {
    const stuckIn = []
    if (win.selectedItem && !(await putDown(win, null))) { const g = grid.find(s => !win.slots[s]); if (g != null) await click(win, g, 0) }
    for (const g of grid) {
      if (!win.slots[g]) continue
      await click(win, g, 0)
      if (!(await putDown(win, null))) { await click(win, g, 0); stuckIn.push(g) }
    }
    if (stuckIn.length) log(`bag-room: no room to take ${stuckIn.length} grid stack(s) back; they stay in the crafting grid`)
    return stuckIn
  }
  async function mergeStacks(win, report) {
    let clicks = 0
    for (let guard = 0; guard < 100; guard++) {
      const mv = nextMerge(live(win), stackSize)
      if (!mv) break
      const before = live(win).free.length
      await click(win, mv.from, 0)
      await click(win, mv.to, 0)
      if (win.selectedItem) await click(win, mv.from, 0)
      clicks += 3
      if (win.selectedItem && !(await putDown(win, mv.from))) break
      if (live(win).free.length > before) report.merged[mv.name] = (report.merged[mv.name] || 0) + 1
      if (clicks % 30 === 0) await sleep(50)
    }
  }
  // one round: fill the grid with round.n of the input in every cell, then take the result n times, each onto its stack
  async function craftRound(win, R, round, grid) {
    let next = 0, from = null, clicks = 0
    for (const g of grid) {
      let need = round.n
      while (need > 0) {
        if (!win.selectedItem) {
          const s = round.sources[next++]
          const it = s && win.slots[s.slot]
          if (!it || it.name !== R.input) throw new Error(`the bag changed while packing ${R.input}`)
          await click(win, s.slot, 0); from = s.slot
        }
        if (win.selectedItem.name !== R.input) throw new Error('the cursor holds ' + win.selectedItem.name)
        if (win.selectedItem.count <= need) { need -= win.selectedItem.count; await click(win, g, 0) } else { await click(win, g, 1); need-- }
        if (++clicks % 20 === 0) await sleep(50)            // a short breath every 20 clicks: no packet burst
      }
    }
    if (win.selectedItem) await click(win, from, 0)        // the rest of the last stack goes back where it came from
    if (win.selectedItem) throw new Error('could not put the rest of ' + R.input + ' back')
    for (let i = 0; i < round.n; i++) {
      // the server shows the result after it saw the grid (1.21.6 sometimes never does: then nothing is clicked and the grid is given back)
      if (!(await waitFor(() => win.slots[0] && win.slots[0].name === R.output, 2000))) throw new Error(`the result slot never showed ${R.output} (updateSlot)`)
      const before = grid.map(g => (win.slots[g] ? win.slots[g].count : 0))
      await click(win, 0, 0)
      if (!win.selectedItem || win.selectedItem.name !== R.output) throw new Error('the result did not come to the cursor')
      // the server takes one of each ingredient and puts up the next result: wait for its slot updates before the next click
      await waitFor(() => grid.every((g, j) => (win.slots[g] ? win.slots[g].count : 0) < before[j]), 1000)
      if (!(await putDown(win, round.dest))) throw new Error('no slot for ' + R.output)
      if (i % 10 === 9) await sleep(50)
    }
    if (!(await waitFor(() => grid.every(g => !win.slots[g]), 1000))) throw new Error('the grid was not empty after the crafts')
  }
  // one planned compaction in an open window (the bag itself for the 2x2, a crafting table's window for the 3x3); rounds are re-planned
  // from the live window each time, with the same rules the plan used. ctx is checked only between rounds (with an empty grid).
  async function runStep(ctx, win, step, grid) {
    const R = COMPACT.find(c => c.input === step.input)
    let left = step.batches, made = 0
    if (grid.some(g => win.slots[g]) && (await restoreGrid(win, grid)).length) return { made, error: 'the crafting grid is not empty' }
    try {
      for (let guard = 0; guard < 200 && left > 0; guard++) {
        ctx && ctx.checkpoint()
        const round = nextRound(live(win), R, left, stackSize)
        if (!round) break
        await craftRound(win, R, round, grid)
        left -= round.n; made += round.n
      }
    } catch (e) {
      await restoreGrid(win, grid)
      if (isAbort(e)) throw e
      return { made, error: e.message }
    }
    return { made }
  }

  async function findTable(ctx, report = { notes: [] }) {
    const id = bot.registry.blocksByName.crafting_table && bot.registry.blocksByName.crafting_table.id
    if (id == null) return null
    let found = []
    try { found = bot.findBlocks({ matching: id, maxDistance: tableRadius || radius, count: 8 }) || [] } catch {}
    for (const pos of found.sort((a, b) => dist(a) - dist(b)).slice(0, 3)) {
      ctx && ctx.checkpoint()
      // a table that is already there, reached on foot: never placed, never dug to
      try { if (!(await api.gotoNear({ pos, ctx, label: 'a crafting table', ms: 30000, escalate: false }))) continue } catch (e) { if (isAbort(e)) throw e; continue }
      const blk = bot.blockAt(pos)
      if (!blk || blk.name !== 'crafting_table') continue
      if (api.ensureLineOfSight && !(await api.ensureLineOfSight({ ctx, target: blk, label: 'the crafting table' }))) continue
      // in view; its centre in reach too (one short plain step), or the next table
      const near = await stepIntoReach(ctx, pos)
      ctx && ctx.checkpoint()
      if (near && api.ensureLineOfSight && !(await api.ensureLineOfSight({ ctx, target: blk, label: 'the crafting table' }))) continue
      if (!near || reachOf(pos) > REACH) { report.notes.push(`the crafting table at ${pos.x} ${pos.y} ${pos.z} is in view but out of reach`); continue }
      return blk
    }
    return null
  }

  async function compact(ctx, report) {
    if (bot.currentWindow) { report.notes.push('a window is open'); return }
    slowClicks = 0
    try { await packBag(ctx, report) } finally { if (slowClicks) report.notes.push(`${slowClicks} clicks without a server update`) }
  }
  async function packBag(ctx, report) {
    const items = () => bot.inventory.items()
    const plan2 = planCompactions(items(), { reserved, free: free(), stackSize })
    const plan3 = planCompactions(items(), { reserved, free: free(), stackSize, table: true })
    report.compactable = plan3.steps.length
    // 1. merge partial stacks (lossless, no crafting)
    if (plan2.steps.some(s => s.kind === 'merge')) await mergeStacks(bot.inventory, report)
    // 2. the bag's own 2x2 grid; a step the server will not craft (1.21.6: the result never shows) is retried once, then left for a table
    const failed = new Set()
    for (let pass = 0; pass < 2 && free() < minFree; pass++) {
      if (pass === 1) {
        if (!failed.size) break
        try { if (typeof bot._syncWindow === 'function') await bot._syncWindow(bot.inventory) } catch {}
        await sleep(500)
      }
      const steps = planCompactions(items(), { reserved, free: free(), stackSize, merge: false }).steps.filter(s => s.size === 2 && (pass === 0 || failed.has(s.input)))
      for (const step of steps) {
        if (free() >= minFree) break
        const r = await runStep(ctx, bot.inventory, step, GRID.bag2)
        if (r.made) report.compacted[step.input] = (report.compacted[step.input] || 0) + r.made
        if (r.error) { log(`bag-room: packing ${step.input} in the bag grid${pass ? ' (retry)' : ''}: ${r.error}`); failed.add(step.input) } else failed.delete(step.input)
      }
    }
    const forTable = [...failed]
    // 3. 3x3 storage blocks (and the 2x2 ones the bag grid would not craft) at a crafting table that already stands in reach
    if (free() >= minFree) return
    const tablePlan = planCompactions(items(), { reserved, free: free(), stackSize, table: true, merge: false }).steps.filter(s => s.size === 3 || forTable.includes(s.input))
    if (!tablePlan.length) return
    const table = await findTable(ctx, report)
    if (!table) { report.notes.push('no crafting table in reach'); return }
    let win
    try {
      win = await openWithin(() => bot.openBlock(table), 10000, 'opening the crafting table')
      if (!win || !/crafting/.test(String(win.type))) throw new Error('not a crafting window: ' + (win && win.type))
      report.table = 1
      for (const step of tablePlan) {
        if (live(win).free.length >= minFree) break
        const r = await runStep(ctx, win, step, step.size === 3 ? GRID.table3 : GRID.table2)
        if (r.made) report.compacted[step.input] = (report.compacted[step.input] || 0) + r.made
        if (r.error) log(`bag-room: packing ${step.input} at the table: ${r.error}`)
      }
    } catch (e) {
      if (win) { try { await restoreGrid(win, GRID.table3) } catch {} }
      if (isAbort(e)) throw e
      log('bag-room: crafting table: ' + e.message)
    } finally { try { if (win) bot.closeWindow(win) } catch {} }
  }

  // Before a task starts, and from the routine.
  async function makeRoom(ctx, task) {
    if (free() >= minFree) return { skipped: true }
    // a run that freed nothing is not repeated on the same bag: wait for the bag to change or for the backoff to pass (no 13 s thrash)
    if (stuck && stuck.sig === signature() && now() - stuck.at < backoffMs) {
      if (!stuck.noted) { stuck.noted = true; log(`bag-room: the bag has not changed since a run that freed nothing; next try in ${Math.round((backoffMs - (now() - stuck.at)) / 1000)} s or when the bag changes`) }
      return { skipped: 'backoff' }
    }
    if (now() - lastTry < cooldownMs && free() >= 3) return { skipped: 'cooldown' }
    lastTry = now()
    const before = free()
    log(`bag-room: ${before} free slots (${task && task.name}); making room`)
    const result = { smelt: {}, stored: {}, compacted: {}, merged: {}, inRange: 0, opened: 0, compactable: 0, notes: [] }
    running++
    try {
      if (api.depositSmeltables) { const r = await api.depositSmeltables({ ctx, force: true, quiet: true }); result.smelt = (r && r.moved) || {} }
      if (free() < minFree) result.stored = await storeSpare(ctx, result)
      if (free() < minFree) await compact(ctx, result)
    } catch (e) {
      if (isAbort(e)) { log(`bag-room: interrupted (${e.reason || e.message}) with ${free()} free (${free() - before} freed)`); throw e }
      log('bag-room failed: ' + e.message)
    } finally { running-- }
    const gained = free() - before
    const packed = Object.entries(result.compacted).map(([n, b]) => { const R = COMPACT.find(c => c.input === n); return `${b * R.k} ${n} -> ${b * R.r} ${R.output}` })
    const merges = Object.keys(result.merged)
    const bits = [...Object.entries(result.smelt), ...Object.entries(result.stored)].map(([n, c]) => `${c} ${n}`).concat(packed, merges.length ? [`merged ${merges.join(', ')}`] : [])
    const slotsWord = `${gained} slot${gained === 1 ? '' : 's'}`
    if (bits.length) say(`Made room (${slotsWord}): ${bits.slice(0, 5).join(', ')}${bits.length > 5 ? ', ...' : ''}.`.slice(0, 220))
    log(`bag-room: ${slotsWord} freed (${free()} free; ${result.opened} reachable chests of ${result.inRange} in range, ${result.compactable} compactable${result.notes.length ? '; ' + result.notes.join('; ') : ''})${bits.length ? ': ' + bits.join(', ') : ''}`)
    stuck = gained <= 0 ? { sig: signature(), at: now(), noted: false } : null
    if (free() < 3 && now() - lastWarn > WARN_MS) { lastWarn = now(); say(`My bag is nearly full (${free()} free): no chest in reach had room and nothing more packs into blocks. Tell me where to put things.`.slice(0, 220)) }
    result.gained = gained
    return result
  }

  return { makeRoom, plan: () => plan(bot.inventory.items()), candidates, free, compactPlan: () => planCompactions(bot.inventory.items(), { reserved, free: free(), stackSize, table: true }) }
}

module.exports = install
module.exports.plan = plan
module.exports.planCompactions = planCompactions
module.exports.KEEP = KEEP
module.exports.COMPACT = COMPACT
