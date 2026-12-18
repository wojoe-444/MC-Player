// Emergency shelter: wall the bot in where it stands (a player's oldest trick: cobble on every open side and overhead), then eat and heal.
// Only used when Walter has allowed it (`emergencyEntomb`, default OFF) because it places and later digs blocks. It places filler blocks only,
// remembers every block it placed (also across a restart: stateFile), and digs out through those blocks. Walled in with no record of its own blocks
// (a restart inside an old shelter, cave walls), it digs one 1x2 exit through plain stone/dirt (planEscape): never a chest, bed or any block outside
// ESCAPE_DIG, never next to lava or water, never over a drop of more than 2. Pure planning first, then an executor that needs placeBlock/dig.
const fs = require('fs')
const { Vec3 } = require('vec3')
const { lineOfSight } = require('./reach')

const FILLER = ['cobblestone', 'cobbled_deepslate', 'stone', 'deepslate', 'andesite', 'diorite', 'granite', 'tuff', 'dirt', 'netherrack', 'blackstone']
const PICKS = ['netherite_pickaxe', 'diamond_pickaxe', 'iron_pickaxe', 'stone_pickaxe', 'wooden_pickaxe', 'golden_pickaxe']
const NEIGHBOURS = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]
// Plain terrain and shelter blocks an emergency exit may dig through, by hand when there is no pickaxe (a survival escape needs no drop).
const ESCAPE_DIG = new Set([...FILLER, 'cobblestone', 'dirt', 'coarse_dirt', 'rooted_dirt', 'grass_block', 'stone', 'gravel', 'netherrack', 'deepslate', 'sand', 'red_sand', 'cobbled_deepslate', 'clay', 'mud', 'calcite', 'sandstone'])
const SIDES = [[1, 0], [-1, 0], [0, 1], [0, -1]]

// kindAt(x,y,z) -> 'solid' | 'air' | 'decor' | 'water' | 'lava' | 'unknown'. 'decor' = a non-solid block that is not air (sculk_vein, glow lichen, vines,
// a torch, snow, ...): the server refuses to place a block into it, so it is dug out (instant, no tool) before the filler goes in. Cells to fill, most protective first:
// overhead, head-level sides, feet-level sides, floor. Lava next to us cannot be sealed safely: reported as `blocked`.
function planEntomb(pos, kindAt) {
  const x = Math.floor(pos.x), y = Math.floor(pos.y), z = Math.floor(pos.z)
  const order = [[0, 2, 0], [1, 1, 0], [-1, 1, 0], [0, 1, 1], [0, 1, -1], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, -1, 0]]
  const fill = [], blocked = []
  for (const [dx, dy, dz] of order) {
    const k = kindAt(x + dx, y + dy, z + dz)
    if (k === 'air' || k === 'water' || k === 'decor') { const c = new Vec3(x + dx, y + dy, z + dz); c.decor = k === 'decor'; fill.push(c) }
    else if (k === 'lava' || k === 'unknown') blocked.push({ pos: new Vec3(x + dx, y + dy, z + dz), kind: k })
  }
  return { fill, blocked, here: new Vec3(x, y, z) }
}

// A solid neighbour of `cell` to click on, and the face vector (cell - reference).
function referenceFor(cell, kindAt) {
  for (const [dx, dy, dz] of NEIGHBOURS) {
    const rx = cell.x + dx, ry = cell.y + dy, rz = cell.z + dz
    if (kindAt(rx, ry, rz) === 'solid') return { ref: new Vec3(rx, ry, rz), face: new Vec3(dx ? -dx : 0, dy ? -dy : 0, dz ? -dz : 0) }
  }
  return null
}

const fillerItem = (items) => { for (const n of FILLER) { const it = items.find(i => i.name === n); if (it) return it } return null }
const pickaxe = (items) => { for (const n of PICKS) { const it = items.find(i => i.name === n); if (it) return it } return null }
const countFiller = (items) => items.filter(i => FILLER.includes(i.name)).reduce((s, i) => s + i.count, 0)

// Exits: the side cells (feet+head) we placed; prefer the side facing `toward` (a shelter / Walter), else the first.
function exitCells(placed, here, toward) {
  const sides = placed.filter(p => p.y >= here.y && p.y <= here.y + 1 && Math.abs(p.x - here.x) + Math.abs(p.z - here.z) === 1)
  const byCol = new Map()
  for (const p of sides) { const k = `${p.x},${p.z}`; (byCol.get(k) || byCol.set(k, []).get(k)).push(p) }
  const cols = [...byCol.values()].filter(c => c.length === 2)
  if (!cols.length) return sides.slice(0, 2)
  if (toward) cols.sort((a, b) => Math.hypot(a[0].x - toward.x, a[0].z - toward.z) - Math.hypot(b[0].x - toward.x, b[0].z - toward.z))
  return cols[0].sort((a, b) => b.y - a.y)       // head first, then feet
}

// Is the bot at `here` walled in? No side whose feet and head cells are passable over a floor within 2 blocks (a void beside a bridge is no way
// out). blockAt(x,y,z) -> block|null.
const passable = (b) => !!b && b.boundingBox === 'empty' && !/^(lava|water)$/.test(b.name)
const SOFT = /^(dirt|coarse_dirt|rooted_dirt|grass_block|sand|red_sand|gravel|clay|mud|soul_sand|soul_soil)$/
const FALLS = /^(gravel|sand|red_sand|[a-z_]+_concrete_powder)$/
function floorWithin2(x, y, z, blockAt) {
  for (let dy = 1; dy <= 3; dy++) { const f = blockAt(x, y - dy, z); if (!f || /^(lava|water)$/.test(f.name)) return false; if (f.boundingBox === 'block') return true }
  return false
}
function enclosed(here, blockAt) {
  return !SIDES.some(([dx, dz]) => { const x = here.x + dx, z = here.z + dz; return passable(blockAt(x, here.y, z)) && passable(blockAt(x, here.y + 1, z)) && floorWithin2(x, here.y, z, blockAt) })
}

// A 1x2 exit (feet and head cell of one side) through plain blocks only. Each candidate side: both cells passable or in ESCAPE_DIG (no chest, bed,
// spawner, ore, nothing protected by isProtected), no lava or water touching a cell that is opened (it would flow in), a floor within 2 blocks
// under the feet cell (no drop > 2) that is not a fluid. Best first: the side farthest from the hostiles (`threats`: positions), then the one nearest
// `toward` (a shelter, or away from an archer). Returns { cells: [head, feet] (only those to dig), side } or null.
function planEscape(here, blockAt, { toward = null, threats = [], isProtected = null } = {}) {
  const fluid = (b) => !!b && /^(lava|water|flowing_lava|flowing_water)$/.test(b.name)
  const cands = []
  for (const [dx, dz] of SIDES) {
    const x = here.x + dx, z = here.z + dz
    const feet = blockAt(x, here.y, z), head = blockAt(x, here.y + 1, z)
    if (!feet || !head) continue
    const dig = []
    let ok = true
    for (const [b, y] of [[head, here.y + 1], [feet, here.y]]) {
      if (passable(b)) continue
      if (fluid(b) || !ESCAPE_DIG.has(b.name) || (isProtected && isProtected(new Vec3(x, y, z)))) { ok = false; break }
      dig.push(new Vec3(x, y, z))
    }
    if (!ok) continue
    // nothing fluid next to a cell we open (the bot's own column excepted: it stands there)
    for (const c of dig) for (const [nx, ny, nz] of NEIGHBOURS) {
      const qx = c.x + nx, qy = c.y + ny, qz = c.z + nz
      if (qx === here.x && qz === here.z && qy >= here.y && qy <= here.y + 1) continue
      if (fluid(blockAt(qx, qy, qz))) ok = false
    }
    // gravel or sand above the head cell falls in: fine (it is dug again), lava or water above is not
    if (fluid(blockAt(x, here.y + 2, z))) ok = false
    // a floor within 2 blocks under the feet cell, and not a fluid
    if (!ok || !floorWithin2(x, here.y, z, blockAt)) continue
    const cx = x + 0.5, cz = z + 0.5
    const clearance = threats.length ? Math.min(16, ...threats.map(t => Math.hypot(t.x - cx, t.z - cz))) : 16
    const toTarget = toward ? Math.hypot(toward.x - cx, toward.z - cz) : 0
    // does the exit lead anywhere? The cell beyond it walkable (feet and head passable over a floor within 2). A 1x2 hole dug into the rock of a dead
    // end is a second pocket, still walled in (lab S3b: forgotten cobblestone toward the tunnel, rock on the other three sides, all scored alike, and
    // the first side in the list, the rock, was dug for 15 s; the bot "stepped out" into a pocket)
    const bx = x + dx, bz = z + dz
    const leads = passable(blockAt(bx, here.y, bz)) && passable(blockAt(bx, here.y + 1, bz)) && floorWithin2(bx, here.y, bz, blockAt) ? 1 : 0
    cands.push({ cells: dig, side: new Vec3(x, here.y, z), clearance: Math.round(clearance), toTarget, n: dig.length, leads })
  }
  cands.sort((a, b) => b.leads - a.leads || b.clearance - a.clearance || a.toTarget - b.toTarget || a.n - b.n)
  return cands[0] || null
}

// stateFile (optional): where the cells it placed are kept, so a restart inside the shelter still knows its own walls (live LAN 62616, 2026-12-17:
// restarted walled in, `placed` was empty, "entomb exit: false", entombed for good). isProtected(pos) (optional): cells never dug.
// threats() (optional): positions of hostiles, so an emergency exit opens on the far side from them.
function makeEntomb({ bot, log = () => {}, canSee = null, sleep = (ms) => new Promise(r => setTimeout(r, ms)), stateFile = null, isProtected = null, threats = null }) {
  const kindAt = (x, y, z) => {
    const b = bot.blockAt(new Vec3(x, y, z))
    if (!b) return 'unknown'
    if (b.name === 'lava') return 'lava'
    if (b.name === 'water') return 'water'
    if (b.boundingBox === 'block') return 'solid'
    return /^(air|cave_air|void_air)$/.test(b.name) ? 'air' : 'decor'
  }
  const state = { placed: [], here: null, active: false }
  const save = () => {
    if (!stateFile) return
    try { fs.writeFileSync(stateFile, JSON.stringify({ here: state.here && { x: state.here.x, y: state.here.y, z: state.here.z }, placed: state.placed.map(p => ({ x: p.x, y: p.y, z: p.z })), at: Date.now() })) } catch (e) { log('entomb state not saved: ' + e.message) }
  }
  try {
    if (stateFile && fs.existsSync(stateFile)) {
      const st = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
      state.placed = (st.placed || []).filter(p => [p.x, p.y, p.z].every(Number.isFinite)).map(p => new Vec3(p.x, p.y, p.z))
      if (st.here && [st.here.x, st.here.y, st.here.z].every(Number.isFinite)) state.here = new Vec3(st.here.x, st.here.y, st.here.z)
      if (state.placed.length) log(`entomb: remembered ${state.placed.length} shelter blocks from before the restart`)
    }
  } catch (e) { log('entomb state unreadable: ' + e.message) }

  // ---- placement that the server accepts ----
  // A face can only be clicked from outside it: the eye must be on the outer side of the face plane (a top face above the eye cannot be clicked),
  // and nothing may stand between the eye and the face. The 17:18 failures ("Server refused to place cobblestone ... the block is still air") were
  // clicks on faces the eye could not see (roof cells, stepping blocks above head height).
  const eyeOf = () => { const p = bot.entity.position; return { x: p.x, y: p.y + 1.62, z: p.z } }
  const solidAt = (x, y, z) => kindAt(x, y, z) === 'solid'
  function visibleRef(cell) {
    const eye = eyeOf(), best = []
    for (const [dx, dy, dz] of NEIGHBOURS) {
      const rx = cell.x + dx, ry = cell.y + dy, rz = cell.z + dz
      if (!solidAt(rx, ry, rz)) continue
      const face = new Vec3(-dx, -dy, -dz)
      const fc = { x: rx + 0.5 + face.x * 0.5, y: ry + 0.5 + face.y * 0.5, z: rz + 0.5 + face.z * 0.5 }
      if ((eye.x - fc.x) * face.x + (eye.y - fc.y) * face.y + (eye.z - fc.z) * face.z <= 0.05) continue      // eye behind the face plane
      const d = Math.hypot(eye.x - fc.x, eye.y - fc.y, eye.z - fc.z)
      if (d > 4.5) continue
      const to = { x: fc.x + face.x * 0.02, y: fc.y + face.y * 0.02, z: fc.z + face.z * 0.02 }
      if (!lineOfSight(eye, to, solidAt)) continue
      best.push({ ref: new Vec3(rx, ry, rz), face, d })
    }
    best.sort((m, n) => m.d - n.d)
    return best[0] || null
  }
  // Place one filler block at `target` against the visible face `r`. Waits for the block to appear (the server's blockUpdate) and retries once.
  const eatingNow = () => { try { return (bot._reflexes && bot._reflexes.heldByOther('hands', 'safety') === 'eat') || !!(bot.autoEat && bot.autoEat.isEating) } catch { return false } }
  async function placeOne(target, r) {
    if (bot._meleeClose && Date.now() - (bot._meleeCloseAt || 0) < 500) return false   // a mob in reach: the sword has the hand (combat), walling in waits (no slot flip-flop, review of #20)
    // emergency sealing beats a bite in progress, but cancelling cleanly via brain/plugins prevents the 3 s timeout / wedged "Already eating!" (live LAN 62616, Wave 13D)
    if (eatingNow() && typeof bot._eatCancel === 'function') { try { bot._eatCancel('entomb placing') } catch { /* ignore */ } }
    const refBlock = bot.blockAt(r.ref)
    if (canSee && refBlock && !(await canSee(refBlock))) return false
    const here = bot.blockAt(target)
    if (here && kindAt(target.x, target.y, target.z) === 'decor') {          // sculk vein, lichen, vine, torch ...: the server refuses to place into it
      try { await bot.dig(here); log(`entomb cleared ${here.name} at ${target.x},${target.y},${target.z}`); for (let w = 0; w < 6 && kindAt(target.x, target.y, target.z) === 'decor'; w++) await sleep(60) } catch (e) { log(`entomb clear ${here.name}: ${e.message}`); return false }
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      const item = fillerItem(bot.inventory.items())
      if (!item) return false
      try { await bot.equip(item, 'hand'); await bot.placeBlock(refBlock, r.face) } catch (e) { log(`entomb place ${target.x},${target.y},${target.z} (try ${attempt + 1}): ${e.message}`) }
      for (let w = 0; w < 8; w++) { if (kindAt(target.x, target.y, target.z) === 'solid') { state.placed.push(target); save(); return true } await sleep(70) }
    }
    return false
  }

  // A side cell over a void (no floor within 3 blocks under the feet level) is no way in for anything that walks: on a bridge only the two ends need sealing.
  const overVoid = (c) => { for (let dy = 1; dy <= 3; dy++) if (solidAt(c.x, state.here.y - dy, c.z)) return false; return true }
  const inColumn = (c) => c.x === state.here.x && c.z === state.here.z && c.y >= state.here.y && c.y <= state.here.y + 1
  async function sidesPass() {
    let progressed = false
    const plan = planEntomb(bot.entity.position, kindAt)
    const sides = plan.fill.filter(c => (c.y === state.here.y || c.y === state.here.y + 1) && !overVoid(c)).sort((m, n) => m.y - n.y)      // feet level first: they have a floor to click
    for (const cell of sides) {
      if (kindAt(cell.x, cell.y, cell.z) === 'solid') continue
      if (!fillerItem(bot.inventory.items())) return { progressed, out: true }
      const r = visibleRef(cell)
      if (r && await placeOne(cell, r)) { progressed = true; continue }
      if (!r) {
        // a stepping block beside it (below it, on a bridge) that has a visible face to click, then the cell itself next pass
        const bridge = [[0, -1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]].map(([dx, dy, dz]) => new Vec3(cell.x + dx, cell.y + dy, cell.z + dz))
          .find(bb => kindAt(bb.x, bb.y, bb.z) === 'air' && !inColumn(bb) && visibleRef(bb))
        if (bridge && await placeOne(bridge, visibleRef(bridge))) progressed = true
      }
    }
    return { progressed, out: false }
  }
  // Roof: a visible face if one exists (an overhang), else jump and place against the TOP face of a head-level side block (the eye is above
  // that plane at the top of the jump), land, then click the side of that block to close the cell above the head.
  async function roof() {
    const cell = new Vec3(state.here.x, state.here.y + 2, state.here.z)
    const k = kindAt(cell.x, cell.y, cell.z)
    if (k === 'solid' || k === 'lava' || k === 'unknown') return k === 'solid'
    const direct = visibleRef(cell)
    if (direct && await placeOne(cell, direct)) return true
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const side = new Vec3(cell.x + dx, state.here.y + 1, cell.z + dz), step = new Vec3(side.x, side.y + 1, side.z)
      if (!solidAt(side.x, side.y, side.z) || kindAt(step.x, step.y, step.z) !== 'air' || !fillerItem(bot.inventory.items())) continue
      try { bot.setControlState('jump', true) } catch { return false }
      await sleep(230)                                                       // near the top of the jump
      const topRef = { ref: side, face: new Vec3(0, 1, 0) }
      const eye = eyeOf()
      const canClick = eye.y > side.y + 1.05
      let placedStep = false
      if (canClick) placedStep = await placeOne(step, topRef)
      try { bot.setControlState('jump', false) } catch { /* ignore */ }
      await sleep(450)                                                       // land
      if (!placedStep) continue
      const r = visibleRef(cell)
      if (r && await placeOne(cell, r)) return true
    }
    return kindAt(cell.x, cell.y, cell.z) === 'solid'
  }

  // A block never goes where the player's own box is (the server refuses it). A walk ends up to 0.35 off a cell's centre (the pathfinder calls a node
  // reached there), and more than 0.2 off centre the 0.6-wide box reaches into the side cell that must be filled (lab S3a: feet at x 0.18 in a dead
  // end, the tunnel side refused twice, "Could not seal myself in (2 sides open)", shot dead by the skeleton in the tunnel). Sneak back to the centre
  // first (sneaking never walks off an edge): within 0.12 on both axes, at most CENTRE_TICKS sleeps of 50 ms.
  const CENTRE_TICKS = 30
  async function centre() {
    if (typeof bot.setControlState !== 'function' || typeof bot.lookAt !== 'function') return
    const p0 = bot.entity.position, cx = Math.floor(p0.x) + 0.5, cz = Math.floor(p0.z) + 0.5
    const off = () => { const p = bot.entity.position; return Math.max(Math.abs(p.x - cx), Math.abs(p.z - cz)) }
    if (off() <= 0.15) return
    try {
      bot.setControlState('sneak', true)
      for (let i = 0; i < CENTRE_TICKS && off() > 0.12; i++) {
        await bot.lookAt(new Vec3(cx, bot.entity.position.y + 1.62, cz), true)
        bot.setControlState('forward', true)
        await sleep(50)
      }
    } catch { /* seal from where it stands */ } finally { try { bot.setControlState('forward', false); bot.setControlState('sneak', false) } catch { /* ignore */ } }
  }

  async function seal() {
    const items = bot.inventory.items()
    if (!fillerItem(items)) return { ok: false, why: 'no cobblestone or other filler block' }
    state.active = true
    state.here = new Vec3(Math.floor(bot.entity.position.x), Math.floor(bot.entity.position.y), Math.floor(bot.entity.position.z))
    // remembered blocks of an older shelter elsewhere are no walls of this one (a shelter on this very spot keeps them)
    state.placed = state.placed.filter(p => Math.abs(p.x - state.here.x) <= 2 && Math.abs(p.z - state.here.z) <= 2 && Math.abs(p.y - state.here.y) <= 3)
    save()
    const known = state.placed.length                                        // remembered from an earlier seal on this spot (a restart)
    try { bot.pathfinder.setGoal(null); bot.clearControlStates() } catch { /* ignore */ }
    await centre()
    for (let pass = 0; pass < 4; pass++) {
      const r = await sidesPass()
      if (r.out) return { ok: false, why: 'ran out of filler blocks', placed: state.placed.length - known, remembered: known }
      if (!r.progressed) break
    }
    const sidesLeft = () => planEntomb(state.here, kindAt).fill.filter(c => (c.y === state.here.y || c.y === state.here.y + 1) && !overVoid(c))
    const left = planEntomb(state.here, kindAt)
    const open = sidesLeft().length
    return { ok: open === 0 && left.blocked.every(bb => bb.kind !== 'lava'), placed: state.placed.length - known, remembered: known, open, roof: kindAt(state.here.x, state.here.y + 2, state.here.z) === 'solid', lava: left.blocked.filter(bb => bb.kind === 'lava').length }
  }

  // The fastest tool we carry for this block: a pickaxe for stone, a shovel for dirt/sand/gravel. None: the hand as it is (an escape needs no drop:
  // stone by hand is slow but it opens; skills.js's dig guard only ever equips, it never refuses a dig). Never a lava bucket in hand.
  async function toolUp(b) {
    const items = bot.inventory.items()
    const soft = SOFT.test(b.name)
    const tool = soft ? (['netherite_shovel', 'diamond_shovel', 'iron_shovel', 'stone_shovel', 'golden_shovel', 'wooden_shovel'].map(n => items.find(i => i.name === n)).find(Boolean) || null) : pickaxe(items)
    try {
      if (tool) { if (!bot.heldItem || bot.heldItem.name !== tool.name) await bot.equip(tool, 'hand') }
      else if (bot.heldItem && bot.heldItem.name === 'lava_bucket' && typeof bot.unequip === 'function') await bot.unequip('hand')
    } catch { /* digs with what is in hand */ }
  }
  // Dig one cell; gravel/sand that falls into it is dug again. true when the cell is open.
  async function openCell(c) {
    for (let i = 0; i < 6; i++) {
      const b = bot.blockAt(c)
      if (!b || b.boundingBox !== 'block') return true
      if (canSee && !(await canSee(b))) { log(`entomb dig ${c.x},${c.y},${c.z}: not in view`); return false }
      await toolUp(b)
      try { await bot.dig(b) } catch (e) { log(`entomb dig ${c.x},${c.y},${c.z}: ${e.message}`); return false }
      state.placed = state.placed.filter(p => !(p.x === c.x && p.y === c.y && p.z === c.z)); save()
      const after = bot.blockAt(c)
      if (!after || after.boundingBox !== 'block') return true
      if (!FALLS.test(after.name)) return false
      await sleep(250)
    }
    return false
  }
  // Step out into the exit just opened (live LAN 62616, 7dc2757: digOut opened 990,31/32,2548 and returned with the bot still standing in its 1x1
  // pocket 991,31,2548, where the next wall-in closed the same two cells again). Only into a cell whose feet and head are open over a floor within 2
  // blocks (no lava, water or drop), never with a lava bucket in hand. Walks forward until the bot's cell changes, bounded by STEP_TICKS sleeps of
  // 50 ms (about 1.2 s); a bot that has not moved at all after 6 of them (no physics, a mob in the way) stops trying. Returns true when out.
  const STEP_TICKS = 24, STEP_NO_MOTION = 6
  async function stepOut(here, col) {
    if (!col || typeof bot.setControlState !== 'function' || typeof bot.lookAt !== 'function') return false
    if (bot.heldItem && bot.heldItem.name === 'lava_bucket') return false
    const at = (x, y, z) => { try { return bot.blockAt(new Vec3(x, y, z)) } catch { return null } }
    if (!passable(at(col.x, here.y, col.z)) || !passable(at(col.x, here.y + 1, col.z)) || !floorWithin2(col.x, here.y, col.z, at)) return false
    const outside = () => { const p = bot.entity.position.floored(); return p.x !== here.x || p.z !== here.z }
    const start = bot.entity.position.clone ? bot.entity.position.clone() : { ...bot.entity.position }
    try { await bot.lookAt(new Vec3(col.x + 0.5, here.y + 1.62, col.z + 0.5), true) } catch { /* walk on the current yaw */ }
    try { bot.setControlState('forward', true) } catch { return false }
    try {
      for (let i = 0; i < STEP_TICKS && !outside(); i++) {
        await sleep(50)
        const p = bot.entity.position
        if (i + 1 >= STEP_NO_MOTION && Math.hypot(p.x - start.x, p.z - start.z) < 0.02) break
      }
    } finally { try { bot.setControlState('forward', false) } catch { /* ignore */ } }
    const out = outside()
    log(out ? `entomb: stepped out to ${col.x},${here.y},${col.z}` : `entomb: exit ${col.x},${here.y},${col.z} open, still standing at ${here.x},${here.y},${here.z}`)
    return out
  }
  // Dig out: through one pair of cells we placed ourselves (only while they still hold filler), else, when walled in with no record of our own
  // blocks (a restart in an old shelter, cave walls), through a 1x2 exit in plain blocks (planEscape). Returns true when an exit exists; the bot
  // then steps into it (stepOut) when it safely can.
  async function digOut(toward) {
    const here = bot.entity.position.floored()
    const isFiller = (c) => { const b = bot.blockAt(c); return !!b && b.boundingBox === 'block' && FILLER.includes(b.name) }
    const own = exitCells(state.placed.filter(isFiller), here, toward)
    if (own.length === 2 || (own.length && !enclosed(here, (x, y, z) => bot.blockAt(new Vec3(x, y, z))))) {
      let opened = true
      for (const c of own) if (!(await openCell(c))) { opened = false; break }
      if (opened) { state.active = false; await stepOut(here, own[0]); return true }
    }
    const at = (x, y, z) => { try { return bot.blockAt(new Vec3(x, y, z)) } catch { return null } }
    if (!enclosed(here, at)) { state.active = false; return true }           // a side is open already: walk out
    let hostiles = []
    try { hostiles = threats ? threats() : [] } catch { hostiles = [] }
    const plan = planEscape(here, at, { toward, threats: hostiles, isProtected })
    if (!plan) { log('entomb: walled in and no safe side to dig out (lava, water, a drop or protected blocks on every side)'); return false }
    log(`entomb: walled in with ${own.length ? 'no usable' : 'no remembered'} blocks of our own: digging an exit at ${plan.side.x},${plan.side.y},${plan.side.z} (${plan.cells.map(c => bot.blockAt(c).name).join(', ')})`)
    for (const c of plan.cells) if (!(await openCell(c))) return false
    state.active = false
    await stepOut(here, plan.side)
    return true
  }

  // Called once the sides are sealed (the bot is already safe from walkers): try to close the cell above the head. Slow (a jump per attempt), so not part of seal().
  const closeRoof = () => roof().catch(() => false)
  return { seal, closeRoof, digOut, state, planEntomb: () => planEntomb(bot.entity.position, kindAt) }
}

module.exports = { planEntomb, referenceFor, exitCells, enclosed, planEscape, makeEntomb, fillerItem, countFiller, FILLER, ESCAPE_DIG }
