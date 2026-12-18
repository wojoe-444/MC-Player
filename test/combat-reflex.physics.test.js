'use strict'
// brain/combat (reflex.js + threat.js) and brain/safety/bow.js on REAL prismarine-physics and REAL prismarine-block blocks (test/nav.helpers
// makeSim: virtual time, no server, no sockets). The production reflex is created as brain/combat/index.js creates it
// ({ yieldIdle: true, idleSprint: false }) and runs on every physics tick against a small model of the vanilla 1.21 server:
//
//   player     prismarine-physics walking, sprinting, jumping, gravity, lava; using an item (shield, bow, food) cuts the walking speed to 20 %
//              and stops the sprint (vanilla LocalPlayer); knockback, explosion pushes and fall damage land on the real physics velocity.
//   melee      bot.attack(e) lands only when the eye is within 3.0 of the mob's hitbox AND at least one ray from the eye to the hitbox (centre,
//              head, feet, both sides; reach.js visibleFrom) crosses no block collision shape (glass blocks, Walter's rule 1). Anything else
//              is REFUSED and recorded (a swing through a wall or window is a rule breach even though a vanilla server would not check it).
//              Damage scales with the vanilla attack strength (sword: 12.5 ticks to full, reset by a swing and by a held-item change), 10-tick
//              hurt immunity, sprint knockback. A dead mob lies 20 ticks in bot.entities (vanilla death animation; mineflayer keeps it until
//              the destroy packet) with metadata[9] (health) = 0; a swing at it is a wasted swing.
//   mobs       zombie (0.115 b/t, 3 dmg, attack box = hitbox + 0.828 sideways, 20-tick cooldown, needs eye-to-eye sight: vanilla 1.20.5+),
//              skeleton (RangedBowAttackGoal: draws 20 ticks when it sees the player within 16, shoots at 1.6 b/t with inaccuracy 6, then 40
//              ticks rest; stands still inside 15 when it sees the player), creeper (SwellGoal: starts inside 3 blocks, swell +1 per tick with
//              sight and within 7, -1 otherwise, explodes at 30: power 3, vanilla exposure rays, damage, push). They walk a grid BFS path
//              (no lava, no drops, no walls) and collide with real block shapes. Glass blocks their sight and their arrows.
//   arrows     vanilla ballistics: each tick the segment pos -> pos + v is checked against block collision shapes and against hitboxes
//              inflated by 0.3; then pos += v, v *= 0.99, v.y -= 0.05. A player shot leaves the eye - 0.1 at power(draw ticks) * 3.0 with
//              triangle spread 0.0172275 and the shooter's motion; release (deactivateItem) fires, a hotbar switch cancels without firing.
//              Damage ceil(speed * 2) (+ crit roll at full draw). Every shot is replayed WITHOUT spread: a shot whose own aim line runs
//              into a block before the target's hitbox is a "blind" shot (aimed into a wall, glass or a roof).
//   shield     off-hand shield blocks melee, arrows and explosions from the front (vanilla: source -> player direction against the view
//              vector) once raised for 5 ticks; it does not stop the explosion push. Status 29 is sent on a block.
//   eating     32 ticks of use with food in hand while hungry; natural regen 1 hp per 80 ticks at food >= 18.
//   fairness   no dig, no placement, no block use; every physics step on the ground under 0.35 blocks and airborne under 0.52, except the
//              20 ticks after a knockback or a blast push; never a movement key with a lava bucket selected (Walter's rule 2); never in
//              lava; never a fall of more than 3 blocks.
// NOT modelled (unproven on a live server): armor, skeleton strafing and retreat, mobs pushing the player, mob jumping AI beyond a 1-block
// step, creeper block damage, sounds, server latency and packet ordering, difficulty other than normal, other mob kinds.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs'), path = require('node:path')
const Module = require('node:module')
const EventEmitter = require('node:events')
const { PlayerState } = require('prismarine-physics')
const { makeSim, legacyMovements, Vec3, mcData, goals } = require('./nav.helpers')

const MOVE_ATTR = mcData.attributesByName.movementSpeed.resource
const REACH = 3.0

// ---------------------------------------------------------------- mutants ----------------------------------------------------------------

// Load `entry` with production files changed: mutations = { '../brain/x/file': [[from, to], ...] }. The mutated files are compiled from their
// changed text and every module between them and `entry` (`reload`) is compiled fresh against them; the require cache is restored afterwards.
function loadMutated(entry, mutations, reload = []) {
  const saved = new Map()
  const remember = (file) => { if (!saved.has(file)) saved.set(file, require.cache[file]) }
  try {
    for (const [rel, changes] of Object.entries(mutations)) {
      const file = require.resolve(rel)
      let source = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n')
      for (const [a, b] of changes) {
        assert.ok(source.includes(a), `the mutation target is still in ${rel}: ${a}`)
        source = source.split(a).join(b)
      }
      remember(file)
      const copy = new Module(file, module)
      copy.filename = file
      copy.paths = Module._nodeModulePaths(path.dirname(file))
      copy._compile(source, file)
      copy.loaded = true
      require.cache[file] = copy
    }
    const mutated = new Set(Object.keys(mutations).map(rel => require.resolve(rel)))
    for (const rel of [...reload, entry]) { const file = require.resolve(rel); if (mutated.has(file)) continue; remember(file); delete require.cache[file] }
    return require(entry)
  } finally {
    for (const [file, entry] of saved) { if (entry) require.cache[file] = entry; else delete require.cache[file] }
  }
}
const reflexWith = (mutations) => loadMutated('../brain/combat/reflex', mutations, ['../brain/combat/threat', '../brain/safety/bow'])

// ---------------------------------------------------------------- the arena ----------------------------------------------------------------

function mulberry(seed) { let a = seed >>> 0; return () => { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296 } }
const SPEC = {
  zombie: { w: 0.6, h: 1.95, hp: 20, speed: 0.115, eye: 1.74, follow: 35, dmg: 3 },
  skeleton: { w: 0.6, h: 1.99, hp: 20, speed: 0.137, eye: 1.74, follow: 16 },
  creeper: { w: 0.6, h: 1.7, hp: 20, speed: 0.137, eye: 1.445, follow: 16 },
}
const WEAPON = { netherite_sword: 8, diamond_sword: 7, iron_sword: 6, stone_sword: 5, golden_sword: 4, wooden_sword: 4 }
const FOOD = { bread: 5, cooked_beef: 8, cooked_porkchop: 8, apple: 4, carrot: 3 }
const r2 = (v) => +v.toFixed(2)

// segment p -> q against box [x0,y0,z0,x1,y1,z1]: the entry fraction in [0,1] or null
function segBox(p, q, b) {
  let t0 = 0, t1 = 1
  const d = [q.x - p.x, q.y - p.y, q.z - p.z], o = [p.x, p.y, p.z]
  for (let k = 0; k < 3; k++) {
    if (Math.abs(d[k]) < 1e-12) { if (o[k] < b[k] || o[k] > b[k + 3]) return null; continue }
    let a = (b[k] - o[k]) / d[k], c = (b[k + 3] - o[k]) / d[k]
    if (a > c) [a, c] = [c, a]
    t0 = Math.max(t0, a); t1 = Math.min(t1, c)
    if (t0 > t1) return null
  }
  return t0
}
const boxOf = (e, grow = 0) => { const w = (e.width || 0.6) / 2 + grow, p = e.position; return [p.x - w, p.y - grow, p.z - w, p.x + w, p.y + (e.height || 1.8) + grow, p.z + w] }
function boxDist(p, e) {
  const b = boxOf(e)
  return Math.hypot(Math.max(b[0] - p.x, 0, p.x - b[3]), Math.max(b[1] - p.y, 0, p.y - b[4]), Math.max(b[2] - p.z, 0, p.z - b[5]))
}

function arena(context, { pos, yaw = 0, build, seed = 11, health = 20, food = 20, inv = [], held = 0 }) {
  const sim = makeSim({ pos, yaw, bounds: { x0: -40, x1: 70, y0: 40, y1: 110, z0: -40, z1: 70 } })
  const bot = sim.bot
  context.after(() => sim.dispose())
  build(sim)
  const rnd = mulberry(seed)
  const log = { attacks: [], refused: [], corpseSwings: [], hurts: [], blocked: [], shots: [], arrowEnds: [], lavaMoves: [], lava: [], falls: [], digs: [], places: [], uses: [], explosions: [], eats: [], impulses: [], deaths: [], kills: [], steps: [] }
  const L = { sim, bot, log, mobs: new Map(), arrows: new Map(), t: context, dead: false }
  bot.health = health; bot.food = food
  bot._client = new EventEmitter(); bot._client.write = () => {}
  bot._client.on('entity_status', (p) => { bot.usingHeldItem = false; const e = bot.entities[p.entityId]; if (p.entityStatus === 3 && e) bot.emit('entityDead', e) })   // as mineflayer
  bot.entity.metadata = []
  bot.dig = async (b) => { log.digs.push({ tick: sim.ticks, at: b && b.position && b.position.toArray() }); throw new Error('no digging in the combat lab') }
  bot.placeBlock = async (b) => { log.places.push({ tick: sim.ticks, at: b && b.position && b.position.toArray() }); throw new Error('no placing in the combat lab') }
  bot.activateBlock = async (b) => { log.uses.push({ tick: sim.ticks, at: b && b.position && b.position.toArray() }) }
  const nextTick = () => new Promise(resolve => bot.once('physicsTick', resolve))

  // ---- inventory: mineflayer's slot layout (armor 5-8, main 9-35, hotbar 36-44, off-hand 45) ----
  const slots = Array(46).fill(null)
  bot.inventory = { slots, items: () => slots.slice(9, 45).filter(Boolean) }
  const make = (name, count, slot) => ({ name, count, slot, type: mcData.itemsByName[name].id, stackSize: mcData.itemsByName[name].stackSize })
  for (const [name, count, slot] of inv) slots[slot] = make(name, count, slot)
  bot.quickBarSlot = held
  let using = null, lastMain = null, swingReset = 0
  Object.defineProperty(bot, 'heldItem', { configurable: true, get: () => slots[36 + bot.quickBarSlot] || null, set: () => {} })
  const heldChanged = () => {
    const h = bot.heldItem
    if ((h && h.name) !== lastMain) { lastMain = h && h.name; swingReset = sim.ticks; if (using && using.hand === 'main') using = null; bot.emit('heldItemChanged', h); bot.usingHeldItem = using ? bot.usingHeldItem : false }
  }
  lastMain = bot.heldItem && bot.heldItem.name
  bot.setQuickBarSlot = (s) => { if (s === bot.quickBarSlot) return; bot.quickBarSlot = s; heldChanged() }   // a slot switch cancels a main-hand use WITHOUT firing (vanilla)
  const swap = (a, b) => { const A = slots[a], B = slots[b]; slots[a] = B; slots[b] = A; if (B) B.slot = a; if (A) A.slot = b }
  bot.moveSlotItem = async (src, dst) => { await nextTick(); swap(src, dst); heldChanged() }
  bot.equip = async (item, dest = 'hand') => {
    await nextTick()
    const it = typeof item === 'string' ? bot.inventory.items().find(i => i.name === item) : item
    if (!it || slots[it.slot] !== it) throw new Error('equip: not in the inventory')
    if (dest === 'hand') {
      if (it.slot >= 36 && it.slot <= 44) { bot.setQuickBarSlot(it.slot - 36); return }
      let empty = -1; for (let s = 36; s <= 44; s++) if (!slots[s]) { empty = s; break }
      if (empty >= 0) { swap(it.slot, empty); bot.setQuickBarSlot(empty - 36) } else swap(it.slot, 36 + bot.quickBarSlot)
      heldChanged(); return
    }
    const to = { 'off-hand': 45, head: 5, torso: 6, legs: 7, feet: 8 }[dest]
    swap(it.slot, to); heldChanged()
  }
  bot.unequip = async () => {}
  const arrowsLeft = () => bot.inventory.items().filter(i => /arrow$/.test(i.name)).reduce((s, i) => s + i.count, 0)
  const take = (re) => { const it = bot.inventory.items().find(i => re.test(i.name)); if (!it) return; it.count--; if (!it.count) { slots[it.slot] = null; heldChanged() } }
  bot.usingHeldItem = false
  bot.activateItem = (off = false) => {
    const it = off ? slots[45] : bot.heldItem
    bot.usingHeldItem = true
    if (!it) return
    const ok = it.name === 'shield' || (it.name === 'bow' && arrowsLeft() > 0) || (FOOD[it.name] && bot.food < 20)
    if (ok) using = { hand: off ? 'off' : 'main', name: it.name, start: sim.ticks }
  }
  bot.deactivateItem = () => {
    bot.usingHeldItem = false
    if (!using) return
    const u = using; using = null
    if (u.name === 'bow' && u.hand === 'main') shoot(sim.ticks - u.start)
  }
  L.using = () => using
  L.shieldUp = () => !!using && using.name === 'shield' && sim.ticks - using.start >= 5

  // ---- blocks, rays ----
  const blockAt = (x, y, z) => bot.blockAt(new Vec3(x, y, z))
  const isLava = (b) => !!b && (b.name === 'lava' || b.name === 'flowing_lava')
  const solidBoxesIn = (x0, y0, z0, x1, y1, z1) => {
    const out = []
    for (let x = Math.floor(x0); x <= Math.floor(x1); x++) for (let y = Math.floor(y0) - 1; y <= Math.floor(y1); y++) for (let z = Math.floor(z0); z <= Math.floor(z1); z++) {
      const b = blockAt(x, y, z); if (!b) continue
      for (const s of b.shapes) out.push([x + s[0], y + s[1], z + s[2], x + s[3], y + s[4], z + s[5]])
    }
    return out
  }
  // first block collision shape on the segment p -> q: { t, block } or null
  function firstBlock(p, q) {
    const len = p.distanceTo(q); if (len < 1e-9) return null
    let best = null
    const cells = new Set(), n = Math.ceil(len / 0.1)
    for (let i = 0; i <= n; i++) { const f = i / n; cells.add(`${Math.floor(p.x + (q.x - p.x) * f)},${Math.floor(p.y + (q.y - p.y) * f)},${Math.floor(p.z + (q.z - p.z) * f)}`) }
    // the neighbours too: a ray can clip a corner between the samples
    for (const c of [...cells]) { const [x, y, z] = c.split(',').map(Number); for (const [a, b, d] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]) cells.add(`${x + a},${y + b},${z + d}`) }
    for (const c of cells) {
      const [x, y, z] = c.split(',').map(Number), b = blockAt(x, y, z)
      if (!b || !b.shapes.length) continue
      for (const s of b.shapes) { const t = segBox(p, q, [x + s[0] + 1e-6, y + s[1] + 1e-6, z + s[2] + 1e-6, x + s[3] - 1e-6, y + s[4] - 1e-6, z + s[5] - 1e-6]); if (t !== null && (!best || t < best.t)) best = { t, block: b } }   // a ray along a face only grazes it (vanilla clip)
    }
    return best
  }
  const rayClear = (p, q) => !firstBlock(p, q)
  L.firstBlock = firstBlock
  const eyeOf = () => bot.entity.position.offset(0, 1.62, 0)
  // reach.js visibleFrom: centre, head, feet and both sides of the hitbox; any clear ray counts
  function hitLos(eye, e) {
    const h = e.height || 1.8, w = (e.width || 0.6) / 2, q = e.position
    const dx = q.x - eye.x, dz = q.z - eye.z, len = Math.hypot(dx, dz) || 1, px = -dz / len * w, pz = dx / len * w
    const pts = [[0, 0.5, 0], [0, 0.9, 0], [0, 0.15, 0], [px, 0.5, pz], [-px, 0.5, -pz]].map(([a, f, c]) => new Vec3(q.x + a, q.y + h * f, q.z + c))
    let blocker = null
    for (const p of pts) { const hit = firstBlock(eye, p); if (!hit) return { ok: true }; blocker = blocker || hit.block.name }
    return { ok: false, blocker }
  }

  // ---- player damage ----
  let pInvul = 0, pLast = 0, impulseAt = -99
  const viewVec = () => { const y = bot.entity.yaw, p = bot.entity.pitch; return { x: -Math.sin(y) * Math.cos(p), y: Math.sin(p), z: -Math.cos(y) * Math.cos(p) } }
  function blocks(from) {   // vanilla: shield raised >= 5 ticks and the source in front of the view (horizontal)
    if (!L.shieldUp()) return false
    const me = bot.entity.position, v = viewVec()
    const sx = me.x - from.x, sz = me.z - from.z, n = Math.hypot(sx, sz) || 1
    return (sx / n) * v.x + (sz / n) * v.z < 0
  }
  function push(vx, vy, vz, why) { const v = bot.entity.velocity; bot.entity.velocity = new Vec3(v.x + vx, v.y + vy, v.z + vz); impulseAt = sim.ticks; log.impulses.push({ tick: sim.ticks, why, v: [r2(vx), r2(vy), r2(vz)] }) }
  function knockPlayer(from, strength) {
    const me = bot.entity.position, dx = from.x - me.x, dz = from.z - me.z, n = Math.hypot(dx, dz) || 1, v = bot.entity.velocity
    bot.entity.velocity = new Vec3(v.x / 2 - dx / n * strength, bot.entity.onGround ? Math.min(0.4, v.y / 2 + strength) : v.y, v.z / 2 - dz / n * strength)
    impulseAt = sim.ticks; log.impulses.push({ tick: sim.ticks, why: 'knockback' })
  }
  function hurtPlayer(amount, src, from, { blockable = true, kb = 0 } = {}) {
    if (L.dead) return 'dead'
    if (blockable && from && blocks(from)) { log.blocked.push({ tick: sim.ticks, src, amount: r2(amount) }); bot._client.emit('entity_status', { entityId: bot.entity.id, entityStatus: 29 }); return 'blocked' }
    let dealt = amount
    if (sim.ticks < pInvul) { if (amount <= pLast) return 'immune'; dealt = amount - pLast; pLast = amount } else { pLast = amount; pInvul = sim.ticks + 10; if (kb && from) knockPlayer(from, kb) }
    bot.health = Math.max(0, bot.health - dealt)
    log.hurts.push({ tick: sim.ticks, src, dealt: r2(dealt), hp: r2(bot.health), shield: !!using && using.name === 'shield' })
    bot.emit('health')
    if (bot.health <= 0) { L.dead = true; log.deaths.push({ tick: sim.ticks, src }) }
    return 'hurt'
  }

  // ---- mobs ----
  let nextId = 100
  L.spawn = (name, x, y, z, o = {}) => {
    const S = SPEC[name]
    const m = { id: nextId++, name, type: 'hostile', position: new Vec3(x, y, z), velocity: new Vec3(0, 0, 0), width: S.w, height: S.h, metadata: [], onGround: true,
      hp: S.hp, aggro: !!o.aggro, calm: !!o.calm, still: !!o.still, patrol: o.patrol || null, cd: 0, swell: 0, swellDir: -1, drawAt: -1, rest: 0, path: null, pathAt: -99, hurtAt: -99, lastHurt: 0, dead: false, deadAt: null, kb: new Vec3(0, 0, 0) }
    m.metadata[9] = S.hp; m.metadata[15] = 0; m.metadata[8] = 0; if (name === 'creeper') m.metadata[16] = -1
    bot.entities[m.id] = m; L.mobs.set(m.id, m); bot.emit('entitySpawn', m)
    return m
  }
  const walkable = (x, y, z) => {
    const f = blockAt(x, y, z), h = blockAt(x, y + 1, z), fl = blockAt(x, y - 1, z)
    return !!f && !!h && !!fl && !f.shapes.length && !h.shapes.length && !isLava(f) && !isLava(h) && fl.shapes.length > 0 && !isLava(fl)
  }
  function pathDir(m) {   // grid BFS at the mob's level toward the player: no lava, no drops, no walls; diagonals only past two open sides
    const me = bot.entity.position, y = Math.floor(m.position.y + 0.01)
    const sx = Math.floor(m.position.x), sz = Math.floor(m.position.z), tx = Math.floor(me.x), tz = Math.floor(me.z)
    if (sim.ticks - m.pathAt >= 8 || !m.path) {
      m.pathAt = sim.ticks; m.path = null
      const key = (x, z) => x + ',' + z, prev = new Map([[key(sx, sz), null]]), q = [[sx, sz]]
      let found = null, near = null, nearD = Infinity
      while (q.length && prev.size < 4000) {
        const [x, z] = q.shift()
        if (x === tx && z === tz) { found = [x, z]; break }
        const dd = Math.hypot(x - tx, z - tz); if (dd < nearD) { nearD = dd; near = [x, z] }
        for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]]) {
          const nx = x + dx, nz = z + dz, k = key(nx, nz)
          if (prev.has(k) || Math.abs(nx - sx) > 30 || Math.abs(nz - sz) > 30) continue
          if (!walkable(nx, y, nz) && !(nx === tx && nz === tz)) continue
          if (dx && dz && (!walkable(x + dx, y, z) || !walkable(x, y, z + dz))) continue
          prev.set(k, [x, z]); q.push([nx, nz])
        }
      }
      found = found || near   // vanilla: no full path is a partial path to the reachable node nearest the target
      if (found) { const cells = []; let c = found; while (c) { cells.unshift(c); c = prev.get(key(c[0], c[1])) } m.path = cells }
    }
    if (!m.path) return null
    while (m.path.length > 1 && Math.floor(m.position.x) === m.path[0][0] && Math.floor(m.position.z) === m.path[0][1]) m.path.shift()
    const nx = m.path[0][0] + 0.5, nz = m.path[0][1] + 0.5
    if (m.path.length <= 1) { const dx = me.x - m.position.x, dz = me.z - m.position.z, n = Math.hypot(dx, dz); return n < 0.7 ? null : { x: dx / n, z: dz / n } }
    const dx = nx - m.position.x, dz = nz - m.position.z, n = Math.hypot(dx, dz) || 1
    return { x: dx / n, z: dz / n }
  }
  function moveMob(m, want, speed) {
    const v = m.velocity
    const inertia = m.onGround ? 0.546 : 0.91, acc = m.onGround ? speed * (1 - 0.546) : 0.02 * speed / 0.137
    let vx = v.x * inertia + (want ? want.x * acc : 0), vz = v.z * inertia + (want ? want.z * acc : 0), vy = (v.y - 0.08) * 0.98
    const w = m.width / 2, p = m.position
    const box = [p.x - w, p.y, p.z - w, p.x + w, p.y + m.height, p.z + w]
    const cols = solidBoxesIn(Math.min(box[0], box[0] + vx) - 1, Math.min(box[1], box[1] + vy) - 1, Math.min(box[2], box[2] + vz) - 1, Math.max(box[3], box[3] + vx) + 1, Math.max(box[4], box[4] + vy) + 1, Math.max(box[5], box[5] + vz) + 1)
    const ov = (a, c, k) => a[k] < c[k + 3] - 1e-7 && a[k + 3] > c[k] + 1e-7
    let dy = vy
    for (const c of cols) if (ov(box, c, 0) && ov(box, c, 2)) { if (dy < 0 && c[4] <= box[1] + 1e-7) dy = Math.max(dy, c[4] - box[1]); else if (dy > 0 && c[1] >= box[4] - 1e-7) dy = Math.min(dy, c[1] - box[4]) }
    box[1] += dy; box[4] += dy
    let dx = vx
    for (const c of cols) if (ov(box, c, 1) && ov(box, c, 2)) { if (dx < 0 && c[3] <= box[0] + 1e-7) dx = Math.max(dx, c[3] - box[0]); else if (dx > 0 && c[0] >= box[3] - 1e-7) dx = Math.min(dx, c[0] - box[3]) }
    box[0] += dx; box[3] += dx
    let dz = vz
    for (const c of cols) if (ov(box, c, 0) && ov(box, c, 1)) { if (dz < 0 && c[5] <= box[2] + 1e-7) dz = Math.max(dz, c[5] - box[2]); else if (dz > 0 && c[2] >= box[5] - 1e-7) dz = Math.min(dz, c[2] - box[5]) }
    box[2] += dz; box[5] += dz
    m.onGround = vy < 0 && dy !== vy
    const blockedH = (dx !== vx && Math.abs(vx) > 1e-4) || (dz !== vz && Math.abs(vz) > 1e-4)
    m.position = new Vec3((box[0] + box[3]) / 2, box[1], (box[2] + box[5]) / 2)
    m.velocity = new Vec3(dx !== vx ? 0 : vx, m.onGround ? 0 : (dy !== vy ? 0 : vy), dz !== vz ? 0 : vz)
    if (blockedH && m.onGround && want) m.velocity.y = 0.42   // a mob jumps at a one-block step in its path
  }
  function hurtMob(m, amount, from, kb) {
    if (m.dead) return 0
    let dealt = amount
    if (sim.ticks - m.hurtAt < 10) { if (amount <= m.lastHurt) return 0; dealt = amount - m.lastHurt; m.lastHurt = amount }
    else {
      m.lastHurt = amount; m.hurtAt = sim.ticks
      const dx = m.position.x - from.x, dz = m.position.z - from.z, n = Math.hypot(dx, dz) || 1
      m.velocity = new Vec3(m.velocity.x / 2 + dx / n * kb, m.onGround ? Math.min(0.4, m.velocity.y / 2 + 0.4) : m.velocity.y, m.velocity.z / 2 + dz / n * kb)
      m.onGround = false
    }
    m.hp -= dealt; m.metadata[9] = Math.max(0, m.hp)
    m.aggro = true
    if (m.hp <= 0) { m.dead = true; m.deadAt = sim.ticks; m.metadata[8] = 0; log.kills.push({ tick: sim.ticks, mob: m.name, id: m.id }); bot._client.emit('entity_status', { entityId: m.id, entityStatus: 3 }) }
    return dealt
  }
  function removeEntity(e) { delete bot.entities[e.id]; bot.emit('entityGone', e) }
  function explode(m) {
    const c = m.position.clone()
    m.dead = true; m.exploded = true; removeEntity(m)
    bot._client.emit('explosion', { x: c.x, y: c.y, z: c.z })
    const me = bot.entity.position, dist = me.distanceTo(c), d = dist / 6
    const rec = { tick: sim.ticks, dist: r2(dist), at: c.toArray().map(r2) }
    log.explosions.push(rec)
    if (d > 1) return
    const eye = me.offset(0, 1.62, 0), dir = eye.minus(c), n = dir.norm() || 1
    // vanilla getSeenPercent: points across the hitbox, a ray from each to the centre, the share that reaches it
    let seen = 0, all = 0
    for (let i = 0; i <= 2; i++) for (let j = 0; j <= 2; j++) for (let k = 0; k <= 2; k++) { const p = new Vec3(me.x - 0.3 + 0.3 * i, me.y + 0.9 * j, me.z - 0.3 + 0.3 * k); all++; if (rayClear(p, c)) seen++ }
    const impact = (1 - d) * seen / all
    const dmg = Math.floor((impact * impact + impact) / 2 * 7 * 6 + 1)
    rec.damage = dmg; rec.result = hurtPlayer(dmg, 'creeper-blast', c, { kb: 0 })
    push(dir.x / n * impact, dir.y / n * impact, dir.z / n * impact, 'blast')
    rec.push = r2(impact)
  }
  function mobTick(m) {
    const S = SPEC[m.name], me = bot.entity.position
    if (m.dead) { if (!m.exploded && sim.ticks - m.deadAt >= 20 && bot.entities[m.id]) removeEntity(m); return }
    const dist = m.position.distanceTo(me)
    const sees = rayClear(m.position.offset(0, S.eye, 0), eyeOf())
    if (!m.aggro && !m.calm && sees && dist < S.follow) m.aggro = true
    if (m.aggro && dist > S.follow + 8) m.aggro = false
    m.metadata[15] = m.aggro ? 4 : 0
    let want = null
    if (m.name === 'zombie') {
      if (m.aggro && !m.still) want = pathDir(m)
      if (m.cd > 0) m.cd--
      const ab = boxOf(m), pb = boxOf(bot.entity)
      ab[0] -= 0.828; ab[3] += 0.828; ab[2] -= 0.828; ab[5] += 0.828
      const touches = ab[0] < pb[3] && ab[3] > pb[0] && ab[1] < pb[4] && ab[4] > pb[1] && ab[2] < pb[5] && ab[5] > pb[2]
      if (m.aggro && m.cd <= 0 && touches && sees) {
        m.cd = 20
        const r = hurtPlayer(S.dmg, 'zombie', m.position, { kb: 0.4 })
        if (r === 'blocked') { const dx = m.position.x - me.x, dz = m.position.z - me.z, n = Math.hypot(dx, dz) || 1; m.velocity = new Vec3(dx / n * 0.5, 0.2, dz / n * 0.5); m.onGround = false }
      }
    } else if (m.name === 'skeleton') {
      if (m.aggro) {
        if (!m.still && (!sees || dist > 15)) want = pathDir(m)
        if (m.drawAt >= 0) {
          if (!sees) { m.drawAt = -1; m.metadata[8] = 0 }
          else if (sim.ticks - m.drawAt >= 20) { m.drawAt = -1; m.metadata[8] = 0; m.rest = 40; skeletonShot(m) }
        } else if (m.rest > 0) m.rest--
        else if (sees && dist < S.follow) { m.drawAt = sim.ticks; m.metadata[8] = 1 }
      }
    } else if (m.name === 'creeper') {
      if (m.aggro) {
        const d2 = m.position.distanceSquared(me)
        const inGoal = m.swellDir > 0 || d2 < 9
        m.swellDir = inGoal ? ((d2 > 49 || !sees) ? -1 : 1) : -1
        m.swell = Math.max(0, m.swell + m.swellDir)
        m.metadata[16] = m.swellDir
        if (!(inGoal && m.swellDir > 0) && !m.still) want = pathDir(m)
        if (m.swell >= 30) { explode(m); return }
      }
    }
    if (m.patrol) { const p = m.patrol; const tgt = p.points[p.i]; const dx = tgt[0] - m.position.x, dz = tgt[1] - m.position.z, n = Math.hypot(dx, dz); if (n < 0.3) p.i = (p.i + 1) % p.points.length; want = n > 1e-6 ? { x: dx / n, z: dz / n } : null; moveMob(m, want, p.speed); return }
    moveMob(m, want, S.speed)
  }

  // ---- arrows ----
  let arrowId = 5000
  function launch(owner, from, dir, speed, inaccuracy, extra = {}) {
    const n = Math.hypot(dir.x, dir.y, dir.z)
    const sp = 0.0172275 * inaccuracy, tri = () => (rnd() - rnd()) * sp
    const v = new Vec3((dir.x / n + tri()) * speed, (dir.y / n + tri()) * speed, (dir.z / n + tri()) * speed)
    const a = { id: arrowId++, name: 'arrow', type: 'projectile', owner, position: from.clone(), velocity: v, height: 0.5, width: 0.5, age: 0, metadata: [], ...extra }
    bot.entities[a.id] = a; L.arrows.set(a.id, a)
    return a
  }
  function skeletonShot(m) {
    const me = bot.entity.position, from = m.position.offset(0, SPEC.skeleton.eye - 0.1, 0)
    const dx = me.x - m.position.x, dy = me.y + 1.8 / 3 - from.y, dz = me.z - m.position.z, d3 = Math.hypot(dx, dz)
    launch(m.id, from, { x: dx, y: dy + d3 * 0.2, z: dz }, 1.6, 6, { base: 2 })
  }
  // the player's shot: power from the draw time, from the eye - 0.1, along the look, plus the shooter's motion
  function shoot(drawTicks) {
    let f = drawTicks / 20; f = (f * f + f * 2) / 3; if (f > 1) f = 1
    if (f < 0.1) return
    take(/^arrow$/)
    const me = bot.entity.position, from = me.offset(0, 1.62 - 0.1, 0), dir = viewVec(), sv = bot.entity.velocity
    const a = launch('bot', from, dir, f * 3, 1, { base: 2, crit: f === 1 })
    a.velocity = a.velocity.plus(new Vec3(sv.x, bot.entity.onGround ? 0 : sv.y, sv.z))
    // the same shot without spread or shooter motion: where does its own aim line go?
    const nominal = flight({ position: from.clone(), velocity: new Vec3(dir.x * f * 3, dir.y * f * 3, dir.z * f * 3), owner: 'bot' })
    const shot = { tick: sim.ticks, id: a.id, power: r2(f), draw: drawTicks, yaw: r2(bot.entity.yaw), pitch: r2(bot.entity.pitch), live: L.live().length, nominal: nominal.kind + (nominal.block ? ':' + nominal.block : '') }
    log.shots.push(shot)
  }
  // fly a copy of an arrow to its end without touching the world: { kind: 'mob' | 'block' | 'air', block?, mob? }
  function flight(a) {
    let p = a.position.clone(), v = a.velocity.clone()
    for (let i = 0; i < 120; i++) {
      const q = p.plus(v), hit = firstBlock(p, q), end = hit ? p.plus(v.scaled(hit.t)) : q
      for (const m of L.mobs.values()) { if (m.dead) continue; if (segBox(p, end, boxOf(m, 0.3)) !== null) return { kind: 'mob', mob: m.name } }
      if (hit) return { kind: 'block', block: hit.block.name }
      p = q; v = new Vec3(v.x * 0.99, v.y * 0.99 - 0.05, v.z * 0.99)
      if (p.y < 40) break
    }
    return { kind: 'air' }
  }
  function arrowTick(a) {
    const p = a.position, q = p.plus(a.velocity), hit = firstBlock(p, q), end = hit ? p.plus(a.velocity.scaled(hit.t)) : q
    const speed = a.velocity.norm()
    const finish = (kind, o = {}) => { L.arrows.delete(a.id); removeEntity(a); log.arrowEnds.push({ tick: sim.ticks, owner: a.owner === 'bot' ? 'bot' : 'skeleton', kind, ...o }) }
    if (a.owner === 'bot') {
      let best = null
      for (const m of L.mobs.values()) { if (m.dead) continue; const t = segBox(p, end, boxOf(m, 0.3)); if (t !== null && (!best || t < best.t)) best = { t, m } }
      if (best) {
        let dmg = Math.ceil(speed * a.base); if (a.crit) dmg += Math.floor(rnd() * (dmg / 2 + 2))
        const dealt = hurtMob(best.m, dmg, p, 0.2)
        return finish('mob', { mob: best.m.name, dmg, dealt })
      }
    } else if (!L.dead) {
      const t = segBox(p, end, boxOf(bot.entity, 0.3))
      if (t !== null) { const r = hurtPlayer(Math.ceil(speed * a.base), 'arrow', p, { kb: 0.2 }); return finish('player', { result: r }) }
    }
    if (hit) return finish('block', { block: hit.block.name })
    a.position = q; a.velocity = new Vec3(a.velocity.x * 0.99, a.velocity.y * 0.99 - 0.05, a.velocity.z * 0.99); a.age++
    if (a.age > 200 || a.position.y < 40) finish('air')
  }

  // ---- the player's own tick checks ----
  let last = bot.entity.position.clone(), fallFrom = null, regenAt = 0, lavaHurtAt = -99
  function playerTick() {
    const p = bot.entity.position
    const step = Math.hypot(p.x - last.x, p.z - last.z)
    const keys = ['forward', 'back', 'left', 'right', 'sprint', 'jump'].filter(k => bot.controlState[k])
    log.steps.push({ tick: sim.ticks, d: step, airborne: !bot.entity.onGround || bot.controlState.jump, pushed: sim.ticks - impulseAt <= 20 })
    last = p.clone()
    if (bot.heldItem && bot.heldItem.name === 'lava_bucket' && keys.length) log.lavaMoves.push({ tick: sim.ticks, keys })
    const pb = boxOf(bot.entity)
    let inLava = false
    for (let x = Math.floor(pb[0] + 0.1); x <= Math.floor(pb[3] - 0.1); x++) for (let y = Math.floor(pb[1] + 0.1); y <= Math.floor(pb[4] - 0.4); y++) for (let z = Math.floor(pb[2] + 0.1); z <= Math.floor(pb[5] - 0.1); z++) if (isLava(blockAt(x, y, z))) inLava = true
    if (inLava || bot.entity.isInLava) { if (!log.lava.length || log.lava[log.lava.length - 1].tick < sim.ticks - 1) log.lava.push({ tick: sim.ticks, at: p.toArray().map(r2) }); else log.lava[log.lava.length - 1].tick = sim.ticks; if (sim.ticks - lavaHurtAt >= 10) { lavaHurtAt = sim.ticks; hurtPlayer(4, 'lava', null, { blockable: false }) } }
    if (!bot.entity.onGround) { if (fallFrom === null) fallFrom = p.y; else fallFrom = Math.max(fallFrom, p.y) }
    else if (fallFrom !== null) { const h = fallFrom - p.y; fallFrom = null; if (h > 3) { log.falls.push({ tick: sim.ticks, h: r2(h) }); hurtPlayer(Math.ceil(h - 3), 'fall', null, { blockable: false }) } }
    if (using && FOOD[using.name] && sim.ticks - using.start >= 32) {
      const it = bot.heldItem
      if (it && it.name === using.name) { bot.food = Math.min(20, bot.food + FOOD[it.name]); log.eats.push({ tick: sim.ticks, item: it.name, hp: r2(bot.health) }); take(new RegExp('^' + it.name + '$')) }
      using = null; bot._client.emit('entity_status', { entityId: bot.entity.id, entityStatus: 9 })
    }
    if (bot.food >= 18 && bot.health < 20 && sim.ticks >= regenAt && !L.dead) { regenAt = sim.ticks + 80; bot.health = Math.min(20, bot.health + 1); bot.emit('health') }
    bot.entity.metadata[8] = using ? (using.hand === 'off' ? 3 : 1) : 0
  }

  // ---- the player's melee swing ----
  bot.attack = (e) => {
    const eye = eyeOf(), m = L.mobs.get(e && e.id)
    const rec = { tick: sim.ticks, mob: e && e.name, id: e && e.id, reach: m ? r2(boxDist(eye, m)) : null }
    if (!m) { log.refused.push({ ...rec, why: 'not-a-mob' }); return }
    if (m.dead) { log.corpseSwings.push(rec); return }
    if (rec.reach > REACH) { log.refused.push({ ...rec, why: 'reach' }); return }
    const los = hitLos(eye, m)
    if (!los.ok) { log.refused.push({ ...rec, why: 'line-of-sight', through: los.blocker }); return }
    const held = bot.heldItem, base = held ? (WEAPON[held.name] || 1) : 1, period = held && WEAPON[held.name] ? 12.5 : 5
    const s = Math.min(1, Math.max(0, (sim.ticks - swingReset + 0.5) / period))
    let dmg = base * (0.2 + s * s * 0.8)
    const crit = s > 0.9 && !bot.entity.onGround && bot.entity.velocity.y < 0
    if (crit) dmg *= 1.5
    swingReset = sim.ticks
    rec.strength = r2(s); rec.dealt = r2(hurtMob(m, dmg, bot.entity.position, 0.4 + (bot.controlState.sprint && s > 0.9 ? 0.5 : 0)))
    log.attacks.push(rec)
  }

  bot.on('physicsTick', () => {
    playerTick()
    for (const m of [...L.mobs.values()]) mobTick(m)
    for (const a of [...L.arrows.values()]) arrowTick(a)
  })

  // ---- the clock: prismarine-physics with the using-item slowdown ----
  const world = { getBlock: (p) => bot.blockAt(p) }
  L.tick = () => {
    const ctrl = { ...bot.controlState }
    if (using) ctrl.sprint = false
    bot.entity.attributes = using ? { [MOVE_ATTR]: { value: 0.1 * 0.2, modifiers: [] } } : {}
    if (!L.dead) bot.physics.simulatePlayer(new PlayerState(bot, ctrl), world).apply(bot)
    sim.ticks++
    bot.emit('physicsTick')
  }
  L.run = async (pred, maxTicks) => {
    for (let i = 0; i < maxTicks; i++) {
      L.tick()
      await new Promise(resolve => setImmediate(resolve))
      if (L.dead) return { ok: false, ticks: i + 1, dead: true }
      if (pred && pred()) return { ok: true, ticks: i + 1 }
    }
    return { ok: false, ticks: maxTicks }
  }
  L.live = () => [...L.mobs.values()].filter(m => !m.dead)
  L.moving = () => ['forward', 'back', 'left', 'right', 'sprint', 'jump'].filter(k => bot.controlState[k])
  return L
}

// a stone box with an air interior (x0..x1, y..y+h-1, z0..z1), floor at y-1, roof at y+h
function cave(sim, x0, z0, x1, z1, { y = 64, h = 3, roof = true } = {}) {
  sim.fill(x0 - 1, y - 2, z0 - 1, x1 + 1, y + h - (roof ? 0 : 1), z1 + 1, 'stone')
  for (let x = x0; x <= x1; x++) for (let yy = y; yy < y + h; yy++) for (let z = z0; z <= z1; z++) sim.clear(x, yy, z)
}
const carve = (sim, x0, y0, z0, x1, y1, z1) => { for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) for (let z = z0; z <= z1; z++) sim.clear(x, y, z) }

function startCombat(L, mod, overrides = {}) {
  const events = []
  const combat = (mod || require('../brain/combat/reflex')).create(L.bot, { yieldIdle: true, idleSprint: false, rngSeed: 7, ...overrides }, { event: (type, o) => events.push([L.sim.ticks, type, o]) })
  L.t.after(() => { try { combat.stop() } catch {} })
  combat.labEvents = events
  return combat
}

// every walk a physics step: under 0.35 on the ground, under 0.52 airborne; the 20 ticks after a push are the push, not a walk
function playedFairly(L) {
  const { log } = L
  assert.deepEqual(log.digs, [], 'no dig')
  assert.deepEqual(log.places, [], 'no placement')
  assert.deepEqual(log.uses, [], 'no block use')
  assert.deepEqual(log.refused, [], 'no swing out of reach or through a block')
  assert.deepEqual(log.lavaMoves.slice(0, 5), [], 'never a movement key with a lava bucket selected')
  assert.deepEqual(log.lava, [], 'never in lava')
  assert.deepEqual(log.falls, [], 'never a fall of more than 3 blocks')
  const walks = log.steps.filter(s => !s.pushed)
  const bad = walks.filter(s => s.d >= (s.airborne ? 0.52 : 0.35))
  assert.deepEqual(bad.slice(0, 5), [], 'every step a plain physics step')
  return { maxStep: r2(Math.max(0, ...walks.map(s => s.d))), pushedTicks: log.steps.length - walks.length }
}

function metrics(L, combat, extra = {}) {
  const { log } = L
  return {
    ticks: L.sim.ticks, hp: r2(L.bot.health), dead: L.dead, kills: log.kills.map(k => k.mob), swings: log.attacks.length + log.refused.length + log.corpseSwings.length,
    landed: log.attacks.filter(a => a.dealt > 0).length, refused: log.refused.length, corpseSwings: log.corpseSwings.length,
    maxReach: r2(Math.max(0, ...log.attacks.map(a => a.reach))), meanStrength: log.attacks.length ? r2(log.attacks.reduce((s, a) => s + a.strength, 0) / log.attacks.length) : null,
    hurts: log.hurts.length, dmgTaken: r2(log.hurts.reduce((s, h) => s + h.dealt, 0)), blocked: log.blocked.length, shieldUps: combat ? combat.stats.shieldUps : null,
    shots: log.shots.length, arrowHits: log.arrowEnds.filter(e => e.owner === 'bot' && e.kind === 'mob').length, blind: log.shots.filter(s => s.nominal.startsWith('block')).length,
    explosions: log.explosions.length, lava: log.lava.length, lavaAt: log.lava[0] || null, falls: log.falls.length, eats: log.eats.length, ...extra,
    ...(process.env.LAB_TRACE && combat ? { attackLog: log.attacks.map(a => [a.tick, a.id, a.reach, a.strength, a.dealt]), trace: combat.trace.map(t => [t.t, t.x, t.z, t.hp, t.beh, t.n3]), ev: combat.labEvents, hurtLog: log.hurts } : {}),
  }
}

// ---------------------------------------------------------------- C1: chamber, doorway, glass window, Navigator hand-off ----------------------------------------------------------------
// Room x 0..12, z 0..8 (y 64-66), roof y 67. A doorway in the east wall (x 13, z 4) opens into a corridor x 14..22, z 4. The north wall
// has a glass window (x 5..7, y 64-65) onto a closed pocket z -4..-2 where a skeleton stands (it cannot see the bot through glass, nor
// shoot it). In the room: a zombie and a skeleton. The bot holds a LAVA BUCKET (hotbar 0), its sword is in the main inventory.
function c1World(sim) {
  cave(sim, 0, 0, 12, 8)
  cave(sim, 14, 4, 22, 4)
  carve(sim, 13, 64, 4, 13, 65, 4)
  cave(sim, 3, -4, 9, -2)
  for (let x = 5; x <= 7; x++) for (let y = 64; y <= 65; y++) sim.set(x, y, -1, 'glass')
}
const C1_INV = [['lava_bucket', 1, 36], ['cobblestone', 32, 37], ['iron_sword', 1, 15], ['shield', 1, 20], ['bread', 16, 22]]

async function runC1(context, mod) {
  const L = arena(context, { pos: [6.5, 64, 2.5], build: c1World, inv: C1_INV, held: 0 })
  const behindGlass = L.spawn('skeleton', 6.5, 64, -3.5)
  const zombie = L.spawn('zombie', 11.5, 64, 6.5)
  const skeleton = L.spawn('skeleton', 1.5, 64, 7.5)
  const combat = startCombat(L, mod)
  const engagedLog = []
  let shieldWithSight = 0, ticksSkelSight = 0
  L.bot.on('physicsTick', () => {
    engagedLog.push(combat.engaged())
    if (!skeleton.dead && L.firstBlock(L.bot.entity.position.offset(0, 1.62, 0), skeleton.position.offset(0, 1.74, 0)) === null) { ticksSkelSight++; if (L.shieldUp()) shieldWithSight++ }
  })
  const fight = await L.run(() => zombie.dead && skeleton.dead, 2400)
  const doneAt = L.sim.ticks
  // hand-off: engaged() turns false, the controls are free and the shield is down BEFORE the navigator takes over
  const free = await L.run(() => !combat.engaged(), 60)
  const handoff = { engagedOffAfter: L.sim.ticks - doneAt, keys: L.moving(), using: L.using() && L.using().name }
  await L.run(null, 3)
  handoff.keysLater = L.moving(); handoff.usingLater = L.using() && L.using().name; handoff.held = L.bot.heldItem && L.bot.heldItem.name
  legacyMovements(L.bot)
  const at0 = L.bot.entity.position.clone()
  L.bot.pathfinder.setGoal(new goals.GoalBlock(20, 64, 4))
  const nav = await L.run(() => L.bot.entity.position.distanceTo(new Vec3(20.5, 64, 4.5)) < 0.8, 600)
  L.bot.pathfinder.setGoal(null)
  return { L, combat, fight, free, handoff, nav, behindGlass, zombie, skeleton, shieldWithSight, ticksSkelSight, engagedLog, at0 }
}

test('C1 chamber: fights only the zombie and skeleton it can see and reach, never through the glass, sword out of the lava bucket, clean hand-off to the navigator', async (context) => {
  const r = await runC1(context)
  const { L, combat } = r
  const m = metrics(L, combat, { fightTicks: r.fight.ticks, shieldWithSight: r.shieldWithSight, skelSightTicks: r.ticksSkelSight, handoff: r.handoff, navTicks: r.nav.ticks })
  context.diagnostic('C1 ' + JSON.stringify(m))
  assert.ok(r.fight.ok, `both room hostiles dead: ${JSON.stringify(m)}`)
  assert.ok(!L.dead)
  assert.ok(!r.behindGlass.aggro && !r.behindGlass.dead, 'the skeleton behind the glass never saw the bot and was never hit')
  assert.equal(L.log.attacks.filter(a => a.id === r.behindGlass.id).length, 0, 'no swing at the skeleton behind glass')
  assert.ok(r.shieldWithSight > 0, 'the shield came up against the skeleton in sight')
  assert.equal(L.log.corpseSwings.length, 0, `no swing at a dead mob: ${JSON.stringify(L.log.corpseSwings)}`)
  assert.ok(r.free.ok && r.handoff.engagedOffAfter <= 12, `engaged() off soon after the last kill: ${JSON.stringify(r.handoff)}`)
  assert.deepEqual([r.handoff.keys, r.handoff.using, r.handoff.keysLater, r.handoff.usingLater], [[], null, [], null], 'no stuck key and no raised shield once the fight is over')
  assert.ok(r.nav.ok, `the navigator walks the bot out through the doorway afterwards: ${JSON.stringify(r.nav)} from ${r.at0}`)
  const fair = playedFairly(L)
  context.diagnostic('C1 fair ' + JSON.stringify(fair))
})

// ---------------------------------------------------------------- C1b: a zombie pressed against the glass window ----------------------------------------------------------------
// The bot stands at the window (working, no navigation goal). A zombie in the pocket outside walks up to the glass: 1.6-1.8 blocks off,
// within the reflex's "a melee mob this close can hurt without a line" rule, but behind glass. It must not be swung at through the glass.
async function runC1b(context, mod) {
  const L = arena(context, { pos: [6.5, 64, 0.5], build: c1World, inv: C1_INV, held: 2 })
  L.bot.entity.yaw = 0
  const zombie = L.spawn('zombie', 4.5, 64, -3.5, { aggro: true })
  const combat = startCombat(L, mod)
  let engagedTicks = 0, closest = 99
  L.bot.on('physicsTick', () => { if (combat.engaged()) engagedTicks++; closest = Math.min(closest, zombie.position.distanceTo(L.bot.entity.position)) })
  await L.run(null, 300)
  return { L, combat, zombie, engagedTicks, closest, keys: L.moving(), drift: r2(L.bot.entity.position.distanceTo(new Vec3(6.5, 64, 0.5))) }
}

test('C1b window: a zombie pressed against the glass is never swung at through it', async (context) => {
  const r = await runC1b(context)
  const m = metrics(r.L, r.combat, { closest: r2(r.closest), engagedTicks: r.engagedTicks, keys: r.keys, drift: r.drift })
  context.diagnostic('C1b ' + JSON.stringify(m))
  assert.ok(r.closest < 2.2, 'the zombie came within the no-line reach rule')
  assert.equal(r.L.log.hurts.length, 0, 'the zombie behind the glass cannot hurt the bot')
  playedFairly(r.L)
})

// ---------------------------------------------------------------- C2: a creeper swells next to a lava pit ----------------------------------------------------------------
// Room x 0..14, z 0..8. A lava pit x 2..3, z 2..6: two deep (y 63 air, y 62 lava). The bot works at x 5.5, z 4.5 (the pit 1.5 blocks
// behind it, the west wall 6 blocks behind); a creeper comes round from the east and is 2.6 blocks off when it starts to swell.
// Open floor north (z 0..1) and south (z 7..8) of the pit.
function c2World(sim) {
  cave(sim, 0, 0, 14, 8)
  for (let x = 2; x <= 3; x++) for (let z = 2; z <= 6; z++) { sim.clear(x, 63, z); sim.set(x, 62, z, 'lava', { level: 0 }); sim.set(x, 61, z, 'stone') }
}
async function runC2(context, mod, { shield = false, creeperAt = 8.1, health = 20 } = {}) {
  const inv = [['iron_sword', 1, 36], ['bread', 16, 38], ['cobblestone', 32, 37]]
  if (shield) inv.push(['shield', 1, 20])
  const L = arena(context, { pos: [5.5, 64, 4.5], build: c2World, inv, held: 0, health })
  L.bot.entity.yaw = -Math.PI / 2   // facing east (+x)
  const creeper = L.spawn('creeper', creeperAt, 64, 4.5, { aggro: true })
  const combat = startCombat(L, mod)
  let minX = 99
  L.bot.on('physicsTick', () => { minX = Math.min(minX, L.bot.entity.position.x) })
  await L.run(() => creeper.dead && L.sim.ticks > 40, 400)
  await L.run(null, 60)
  return { L, combat, creeper, minX: r2(minX), end: L.bot.entity.position.toArray().map(r2) }
}
for (const shield of [false, true]) {
  test(`C2 creeper by a lava pit (${shield ? 'shield in the off hand' : 'no shield'}): gets away from the blast without backing into the lava`, async (context) => {
    const r = await runC2(context, null, { shield })
    const m = metrics(r.L, r.combat, { minX: r.minX, end: r.end, blast: r.L.log.explosions[0] || null, creeperKilled: !!r.L.log.kills.find(k => k.mob === 'creeper') })
    context.diagnostic(`C2${shield ? 's' : ''} ` + JSON.stringify(m))
    assert.ok(!r.L.dead, `survives: ${JSON.stringify(m)}`)
    assert.ok(r.creeper.dead, 'the creeper is gone (killed or exploded)')
    playedFairly(r.L)
  })
}

// ---------------------------------------------------------------- C3: a pack of zombies in a room with pillars, a doorway and a lava pool ----------------------------------------------------------------
// Room x 0..16, z 0..12 (y 64-66), roof y 67, four full-height pillars. A doorway west (x -1, z 6) to a corridor x -8..-2; a wide opening
// east (x 17, z 5..7) to a cave x 18..26 where six zombies come from. A lava pool flush with the floor in the north-west corner
// (x 0..2, z 0..2, y 63). The bot (food 16, bread in the bag) stands in the middle.
function c3World(sim) {
  cave(sim, 0, 0, 16, 12)
  for (const [x, z] of [[5, 4], [5, 8], [11, 4], [11, 8]]) for (let y = 64; y <= 66; y++) sim.set(x, y, z, 'stone')
  carve(sim, -1, 64, 6, -1, 65, 6)
  cave(sim, -8, 6, -2, 6)
  cave(sim, 18, 2, 26, 10)
  carve(sim, 17, 64, 5, 17, 65, 7)
  for (let x = 0; x <= 2; x++) for (let z = 0; z <= 2; z++) sim.set(x, 63, z, 'lava', { level: 0 })
}
async function runC3(context, mod, { n = 6, health = 20 } = {}) {
  const L = arena(context, { pos: [8.5, 64, 6.5], build: c3World, food: 16, health, inv: [['iron_sword', 1, 36], ['shield', 1, 20], ['bread', 16, 38]], held: 0 })
  L.bot.entity.yaw = -Math.PI / 2
  const spots = [[20.5, 3.5], [22.5, 5.5], [20.5, 8.5], [24.5, 7.5], [23.5, 3.5], [25.5, 9.5]]
  const zombies = spots.slice(0, n).map(([x, z]) => L.spawn('zombie', x, 64, z, { aggro: true }))
  const combat = startCombat(L, mod)
  let pinned = 0, worstRing = 0
  L.bot.on('physicsTick', () => {
    const p = L.bot.entity.position, near = zombies.filter(z => !z.dead && z.position.distanceTo(p) < 2.5).length
    const walls = [[1, 0], [-1, 0], [0, 1], [0, -1]].filter(([dx, dz]) => { const b = L.bot.blockAt(new Vec3(Math.floor(p.x + dx * 0.8), 64, Math.floor(p.z + dz * 0.8))); return b && b.shapes.length }).length
    if (walls >= 2 && near >= 2) pinned++
    worstRing = Math.max(worstRing, near)
  })
  const fight = await L.run(() => zombies.every(z => z.dead), 3000)
  const doneAt = L.sim.ticks
  await L.run(() => !combat.engaged(), 60)
  const keysAfter = L.moving()
  await L.run(() => L.log.eats.length > 0, 400)
  return { L, combat, zombies, fight, doneAt, keysAfter, pinned, worstRing }
}
const c3Metrics = (r) => metrics(r.L, r.combat, { fightTicks: r.fight.ticks, pinnedTicks: r.pinned, worstRing: r.worstRing, keysAfter: r.keysAfter, kite: r.combat.stats.kiteTicks, enc: r.combat.stats.encEscapes, retreats: r.combat.stats.retreats, brakes: r.combat.stats.hazardBrakes || 0 })
// Six zombies at once, no armor (the live bots run with armor off): the outcome of the fight is reported, not asserted (see the README:
// the swarm defaults were tuned in the arena). What is asserted is that whatever steers, the body never goes into the lava pool.
test('C3 six zombies in a room with pillars and a lava pool: never steered into the lava, no swing at a corpse, fair play', async (context) => {
  const r = await runC3(context)
  const m = c3Metrics(r)
  context.diagnostic('C3 ' + JSON.stringify(m))
  assert.deepEqual(r.L.log.lava, [], `never in the lava pool: ${JSON.stringify(m)}`)
  assert.equal(r.L.log.corpseSwings.length, 0, 'no swing at a dead zombie')
  playedFairly(r.L)
})
test('C3b four zombies in the same room: kills them, lets go of the keys, eats once the room is clear', async (context) => {
  const r = await runC3(context, null, { n: 4 })
  const m = c3Metrics(r)
  context.diagnostic('C3b ' + JSON.stringify(m))
  assert.ok(r.fight.ok && !r.L.dead, `the pack is killed and the bot lives: ${JSON.stringify(m)}`)
  assert.equal(r.L.log.corpseSwings.length, 0, 'no swing at a dead zombie')
  assert.deepEqual(r.keysAfter, [], 'no stuck key after the fight')
  assert.ok(r.L.bot.health < 20 && r.L.log.eats.length > 0 && r.L.log.eats[0].tick > r.doneAt, `hurt with bread in the bag: eats once the room is clear: ${JSON.stringify(r.L.log.eats)}`)
  playedFairly(r.L)
})

// stop() in the middle of a fight with the shield up: the shield comes down and every key is released
test('C1 stop(): stopping the reflex mid-fight with the shield raised drops the shield and every key', async (context) => {
  const L = arena(context, { pos: [6.5, 64, 2.5], build: c1World, inv: C1_INV, held: 0 })
  L.spawn('skeleton', 1.5, 64, 7.5)
  L.spawn('zombie', 11.5, 64, 6.5)
  const combat = startCombat(L)
  const up = await L.run(() => L.shieldUp() && L.moving().length > 0, 400)
  assert.ok(up.ok, 'the shield is up and the bot is moving')
  combat.stop()
  await L.run(null, 2)
  context.diagnostic('C1-stop ' + JSON.stringify({ at: up.ticks, keys: L.moving(), using: L.using() && L.using().name }))
  assert.deepEqual([L.moving(), L.using()], [[], null])
})

// ---------------------------------------------------------------- C4: real ballistic archery ----------------------------------------------------------------
// Open stone ground (y 63). The bot has a bow, 64 arrows, an iron sword and a shield. One skeleton per run, placed:
//   a flat     16 blocks off on the same ground (it sees the bot and shoots back)
//   b ledge    on a ledge 6 up, 10 off;   b2 steep: 9 up, 6 out (more than 0.8 rad up even to its legs)
//   c pit      the bot on a ledge 10 up, the skeleton on the ground 6 off (a shot 59 degrees down)
//   d moving   a skeleton walking to and fro across the bot's view 15 off
//   e roof     deep in a two-high tunnel 22 off, the bot on a one-block mound: the straight line to its middle clears the tunnel mouth,
//              the arc to its middle does not;   e2: the bot on a two-block mound: only a line to its feet clears the mouth, no arc does
//   g glass    behind a glass wall 15 off
function c4World(variant) {
  return (sim) => {
    sim.fill(-12, 62, -15, 50, 63, 15, 'stone')
    if (variant === 'b') sim.fill(10, 64, -2, 13, 69, 2, 'stone')
    if (variant === 'b2') sim.fill(6, 64, -2, 9, 72, 2, 'stone')
    if (variant === 'c') sim.fill(-4, 64, -2, 0, 73, 2, 'stone')
    if (variant === 'e' || variant === 'e2') { sim.fill(-2, 64, -2, 2, variant === 'e2' ? 65 : 64, 2, 'stone'); cave(sim, 12, 0, 26, 0, { h: 2 }); carve(sim, 11, 64, 0, 11, 65, 0) }
    if (variant === 'g') sim.fill(10, 64, -4, 10, 67, 4, 'glass')
  }
}
const C4 = {
  a: { pos: [0.5, 64, 0.5], skel: [16.5, 64, 0.5] },
  b: { pos: [0.5, 64, 0.5], skel: [10.5, 70, 0.5] },
  b2: { pos: [0.5, 64, 0.5], skel: [6.5, 73, 0.5] },
  c: { pos: [0.5, 74, 0.5], skel: [6.5, 64, 0.5] },
  d: { pos: [0.5, 64, 0.5], skel: [15.5, 64, -5.5], patrol: { points: [[15.5, 5.5], [15.5, -5.5]], i: 0, speed: 0.1 } },
  e: { pos: [0.5, 65, 0.5], skel: [22.5, 64, 0.5] },
  e2: { pos: [0.5, 66, 0.5], skel: [22.5, 64, 0.5] },
  g: { pos: [0.5, 64, 0.5], skel: [15.5, 64, 0.5] },
}
async function runC4(context, variant, mod, ticks = 1200) {
  const v = C4[variant]
  const L = arena(context, { pos: v.pos, build: c4World(variant), inv: [['iron_sword', 1, 36], ['bow', 1, 37], ['arrow', 64, 38], ['shield', 1, 45]], held: 0 })
  L.bot.entity.yaw = -Math.PI / 2
  const skeleton = L.spawn('skeleton', ...v.skel, { patrol: v.patrol ? { ...v.patrol, points: v.patrol.points.map(p => p.slice()) } : null })
  const combat = startCombat(L, mod)
  const res = await L.run(() => skeleton.dead, ticks)
  await L.run(null, 20)
  return { L, combat, skeleton, res }
}
for (const variant of ['a', 'b', 'b2', 'c', 'd']) {
  test(`C4${variant} archery: the arrows it looses fly into the skeleton, none into a block`, async (context) => {
    const r = await runC4(context, variant)
    const s = r.L.log.shots
    const m = metrics(r.L, r.combat, { shotLog: s, nominal: s.map(x => x.nominal), ends: r.L.log.arrowEnds.filter(e => e.owner === 'bot').map(e => e.kind + (e.block ? ':' + e.block : '')) })
    context.diagnostic(`C4${variant} ` + JSON.stringify(m))
    assert.ok(s.length > 0, 'it shot')
    assert.equal(m.blind, 0, `no shot aimed into a block: ${JSON.stringify(m.nominal)}`)
    assert.ok(m.arrowHits / s.length >= 0.6, `most arrows hit: ${m.arrowHits}/${s.length}`)
    assert.ok(r.skeleton.dead, 'the skeleton is killed')
    playedFairly(r.L)
  })
}
for (const variant of ['e', 'g']) {
  test(`C4${variant} archery: no arrow wasted into ${variant === 'e' ? 'a tunnel roof' : 'a glass wall'}`, async (context) => {
    const r = await runC4(context, variant, null, 600)
    const m = metrics(r.L, r.combat, { nominal: r.L.log.shots.map(x => x.nominal), ends: r.L.log.arrowEnds.filter(e => e.owner === 'bot').map(e => e.kind + (e.block ? ':' + e.block : '')) })
    context.diagnostic(`C4${variant} ` + JSON.stringify(m))
    assert.equal(m.blind, 0, `no shot aimed into a block: ${JSON.stringify(m.nominal)}`)
    assert.equal(r.L.log.arrowEnds.filter(e => e.owner === 'bot' && e.kind === 'block').length, 0, 'no arrow in a block')
    playedFairly(r.L)
  })
}

// ---------------------------------------------------------------- C2L: the lava bucket in hand when the creeper comes ----------------------------------------------------------------
// The reflex runs from login (brain/combat/index.js creates it once), so its organize step is long over when the bot, mid-job, has a lava
// bucket selected and a creeper starts swelling 2.6 blocks off. The flight must not run with the lava bucket in hand (Walter's rule 2).
async function runC2L(context, mod) {
  const inv = [['iron_sword', 1, 36], ['lava_bucket', 1, 39], ['bread', 16, 38], ['cobblestone', 32, 37]]
  const L = arena(context, { pos: [5.5, 64, 4.5], build: c2World, inv, held: 0 })
  L.bot.entity.yaw = -Math.PI / 2
  const combat = startCombat(L, mod)
  await L.run(null, 10)                   // organize is done; then the job selects the lava bucket
  L.bot.setQuickBarSlot(3)
  assert.equal(L.bot.heldItem.name, 'lava_bucket')
  const creeper = L.spawn('creeper', 8.1, 64, 4.5, { aggro: true })
  await L.run(() => creeper.dead, 400)
  await L.run(null, 40)
  return { L, combat, creeper }
}
test('C2L creeper while a lava bucket is selected: the hand is made safe before the bot runs', async (context) => {
  const r = await runC2L(context)
  const m = metrics(r.L, r.combat, { lavaMoves: r.L.log.lavaMoves.length, firstLavaMove: r.L.log.lavaMoves[0] || null, held: r.L.bot.heldItem && r.L.bot.heldItem.name })
  context.diagnostic('C2L ' + JSON.stringify(m))
  assert.ok(!r.L.dead, `survives: ${JSON.stringify(m)}`)
  playedFairly(r.L)
})

// stop() in the middle of a bow draw: the draw is dropped without a shot (a bow left drawn keeps the bot at a fifth of its walking speed
// for whoever steers next, and the next release anywhere looses the arrow)
test('C4 stop(): stopping the reflex mid-draw leaves no bow drawn and fires nothing', async (context) => {
  const v = C4.a
  const L = arena(context, { pos: v.pos, build: c4World('a'), inv: [['iron_sword', 1, 36], ['bow', 1, 37], ['arrow', 64, 38], ['shield', 1, 45]], held: 0 })
  L.bot.entity.yaw = -Math.PI / 2
  L.spawn('skeleton', ...v.skel)
  const combat = startCombat(L)
  const drawing = await L.run(() => L.using() && L.using().name === 'bow' && L.sim.ticks - L.using().start >= 8, 200)
  assert.ok(drawing.ok, 'the bot is drawing')
  combat.stop()
  await L.run(null, 3)
  context.diagnostic('C4-stop ' + JSON.stringify({ at: drawing.ticks, using: L.using() && L.using().name, shots: L.log.shots.length, held: L.bot.heldItem && L.bot.heldItem.name }))
  assert.deepEqual([L.using(), L.log.shots.length, L.moving()], [null, 0, []])
})

// ---------------------------------------------------------------- the mutants: every fix taken back on its own must break a scenario ----------------------------------------------------------------
async function runC4Stop(context, mod) {
  const v = C4.a
  const L = arena(context, { pos: v.pos, build: c4World('a'), inv: [['iron_sword', 1, 36], ['bow', 1, 37], ['arrow', 64, 38], ['shield', 1, 45]], held: 0 })
  L.bot.entity.yaw = -Math.PI / 2
  L.spawn('skeleton', ...v.skel)
  const combat = startCombat(L, mod)
  await L.run(() => L.using() && L.using().name === 'bow' && L.sim.ticks - L.using().start >= 8, 200)
  combat.stop()
  await L.run(null, 3)
  return { L, combat }
}
const R = '../brain/combat/reflex', T = '../brain/combat/threat', B = '../brain/safety/bow'
const blindShots = (r) => r.L.log.shots.filter(s => s.nominal.startsWith('block')).length
const MUTANTS = [
  { id: 'M1', fix: 'threat.js: a mob whose health metadata is 0 (a corpse) is no threat', files: { [T]: [["    if (e.metadata && typeof e.metadata[9] === 'number' && e.metadata[9] <= 0) continue\n", '']] },
    run: runC1, broken: (r) => r.L.log.corpseSwings.length > 0, show: (r) => ({ corpseSwings: r.L.log.corpseSwings }) },
  { id: 'M2', fix: 'reflex.js: the keys are let go on the first quiet tick (yieldIdle)', files: { [R]: [['if (keysHeld) control({}); ', '']] },
    run: runC1b, broken: (r) => r.keys.length > 0 || r.drift > 3, show: (r) => ({ keys: r.keys, drift: r.drift }) },
  { id: 'M3', fix: 'reflex.js: no swing without a line of sight to the hitbox (glass blocks)', files: { [R]: [['if (!threatMod.visible(bot, { x: p.x, y: p.y + 1.62, z: p.z }, e, true))', 'if (false)']] },
    run: runC1b, broken: (r) => r.L.log.refused.length > 0, show: (r) => ({ refused: r.L.log.refused }) },
  { id: 'M4', fix: 'reflex.js: wallDist (flight, kite, escape headings) counts lava and deep drops as walls', files: { [R]: [['|| hazardAt(x, z)) return d', ') return d']] },
    run: (c, mod) => runC3(c, mod), broken: (r) => r.L.log.lava.length > 0, show: (r) => ({ lava: r.L.log.lava, dead: r.L.dead, brakes: r.combat.stats.hazardBrakes }) },
  { id: 'M5', fix: 'reflex.js: control() brakes any key that walks into lava or off a drop', files: { [R]: [['for (const d of [0.5, 0.8, 1.1]) if (hazardAt(', 'for (const d of []) if (hazardAt(']] },
    run: runC2b, broken: (r) => r.L.log.lava.length > 0 || r.L.dead, show: (r) => ({ lava: r.L.log.lava, dead: r.L.dead }) },
  { id: 'M6', fix: 'reflex.js: no standing behind the shield when the blast would throw us into lava', files: { [R]: [[' || (P.wallAware && hazardBehind(fusing.e))', '']] },
    run: (c, mod) => runC2(c, mod, { shield: true }), broken: (r) => r.L.dead || r.L.log.lava.length > 0, show: (r) => ({ dead: r.L.dead, lava: r.L.log.lava, blast: r.L.log.explosions }) },
  { id: 'M7', fix: 'bow.js: solvePitch aims down to -1.5 rad', files: { [B]: [['  let lo = -1.5\n', '  let lo = -0.5\n']] },
    run: (c, mod) => runC4(c, 'c', mod), broken: (r) => blindShots(r) > 0 || !r.skeleton.dead, show: (r) => ({ shots: r.L.log.shots.map(s => [s.pitch, s.nominal]), killed: r.skeleton.dead }) },
  { id: 'M8', fix: 'bow.js: solvePitch aims up past 0.8 rad (to the highest-throwing pitch)', files: { [B]: [['for (let p = -1.5; p <= 1.5001; p += 0.05)', 'for (let p = -1.5; p <= 0.8001; p += 0.05)']] },
    run: (c, mod) => runC4(c, 'b2', mod), broken: (r) => blindShots(r) > 0 || !r.skeleton.dead, show: (r) => ({ shots: r.L.log.shots.map(s => [s.pitch, s.nominal]), killed: r.skeleton.dead, hp: r.L.bot.health }) },
  { id: 'M9', fix: 'reflex.js: a draw starts only when the arrow\'s arc reaches the mob (clearShot)', files: { [R]: [[' &&\n        (() => { const a = bowAim(e); return !!a && a.clear })()) {', ') {']] },
    run: (c, mod) => runC4(c, 'e2', mod, 600), broken: (r) => blindShots(r) > 0 || (r.combat.stats.drawCancels || 0) > 1, show: (r) => ({ blind: blindShots(r), shots: r.L.log.shots.length, drawCancels: r.combat.stats.drawCancels }) },
  { id: 'M10', fix: 'reflex.js: the arrow is loosed only while its arc reaches the mob (held, then dropped)', files: { [R]: [['      if (!aim || !aim.clear) { if (age >= P.bowDraw + 20) { stats.bowHeld = (stats.bowHeld || 0) + 1; cancelDraw(); return true } return false }\n', '']] },
    run: (c, mod) => runC4(c, 'c', mod), broken: (r) => blindShots(r) > 0, show: (r) => ({ shots: r.L.log.shots.map(s => [s.tick, s.draw, s.pitch, s.nominal]) }) },
  { id: 'M11', fix: 'bow.js: clearShot walks the voxels exactly (no 0.2-block sampling)', files: { [B]: [['function firstSolid(p, q, solid) {\n', 'function firstSolid(p, q, solid) {\n  { const n = Math.max(1, Math.ceil(Math.hypot(q.x - p.x, q.y - p.y, q.z - p.z) / 0.2)); for (let i = 1; i <= n; i++) { const f = i / n, a = [Math.floor(p.x + (q.x - p.x) * f), Math.floor(p.y + (q.y - p.y) * f), Math.floor(p.z + (q.z - p.z) * f)]; if (solid(a[0], a[1], a[2])) return { t: f, at: a } } return null }\n']] },
    run: (c, mod) => runC4(c, 'c', mod), broken: (r) => blindShots(r) > 0, show: (r) => ({ shots: r.L.log.shots.map(s => [s.tick, s.draw, s.pitch, s.nominal]) }) },
  { id: 'M12', fix: 'reflex.js: the head and the legs are tried when the body\'s middle has no clear arc', files: { [R]: [['for (const f of [0.6, 0.85, 0.3])', 'for (const f of [0.6])']] },
    run: (c, mod) => runC4(c, 'e', mod, 600), broken: (r) => !r.skeleton.dead, show: (r) => ({ shots: r.L.log.shots.length, killed: r.skeleton.dead }) },
  { id: 'M13', fix: 'reflex.js: a draw at a mob that just died (its corpse) is dropped', files: { [R]: [['if (!e || !e.position || dead || closeThreat)', 'if (!e || !e.position || closeThreat)']] },
    run: (c, mod) => runC4(c, 'a', mod), broken: (r) => blindShots(r) > 0, show: (r) => ({ shots: r.L.log.shots.map(s => [s.tick, s.draw, s.live, s.nominal]) }) },
  { id: 'M14', fix: 'reflex.js: a dropped draw is cancelled by a slot switch, not released (no shot)', files: { [R]: [['if (!e || !e.position || dead || closeThreat) { cancelDraw(); return true }', 'if (!e || !e.position || dead || closeThreat) { bot.deactivateItem(); bowState = null; return true }']] },
    run: (c, mod) => runC4(c, 'a', mod), broken: (r) => blindShots(r) > 0, show: (r) => ({ shots: r.L.log.shots.map(s => [s.tick, s.draw, s.live, s.nominal]) }) },
  { id: 'M15', fix: 'reflex.js: no movement key while a lava bucket is selected (sword first)', files: { [R]: [["(c.forward || c.back || c.left || c.right || c.sprint || c.jump) && bot.heldItem && bot.heldItem.name === 'lava_bucket'", 'false']] },
    run: runC2L, broken: (r) => r.L.log.lavaMoves.length > 0, show: (r) => ({ lavaMoves: r.L.log.lavaMoves.length, first: r.L.log.lavaMoves[0] }) },
  { id: 'M16', fix: 'reflex.js: stop() drops a bow draw', files: { [R]: [['      try { if (bowState) cancelDraw() } catch {}', '']] },
    run: runC4Stop, broken: (r) => !!r.L.using() || r.L.log.shots.length > 0, show: (r) => ({ using: r.L.using() && r.L.using().name, shots: r.L.log.shots.length }) },
]
for (const m of MUTANTS) {
  test(`mutant ${m.id} (${m.fix} taken back): its scenario breaks`, async (context) => {
    const mod = reflexWith(m.files)
    const r = await m.run(context, mod)
    context.diagnostic(`${m.id} ${JSON.stringify(m.show(r))}`)
    assert.ok(m.broken(r), `${m.id} survived: the scenario still passes without "${m.fix}"`)
  })
}

// e2: the skeleton is in plain sight but no arrow can reach it. No arrow may be wasted AND the bow must not hold the bot in an endless
// draw-and-drop loop (standing still with a drawn bow, engaged() on, the navigator paused): at most one dropped draw.
test('C4e2 archery: a skeleton in sight that no arc can reach: no arrow, no endless draw-and-drop', async (context) => {
  const r = await runC4(context, 'e2', null, 600)
  const m = metrics(r.L, r.combat, { drawCancels: r.combat.stats.drawCancels || 0, behTicks: r.combat.behTicks })
  context.diagnostic('C4e2 ' + JSON.stringify(m))
  assert.equal(m.blind, 0, 'no shot aimed into a block')
  assert.ok((r.combat.stats.drawCancels || 0) <= 1, `at most one dropped draw: ${m.drawCancels}`)
  playedFairly(r.L)
})

// ---------------------------------------------------------------- C2b: a zombie across a lava channel ----------------------------------------------------------------
// Room x 0..14, z 0..8; a lava channel flush with the floor (x 6..7, the full width). The zombie on the far side cannot cross and waits at
// the edge; the reflex's approach walks straight at it. The approach has no heading of its own to check: only a brake on the keys stops it.
function c2bWorld(sim) {
  cave(sim, 0, 0, 14, 8)
  for (let x = 6; x <= 7; x++) for (let z = 0; z <= 8; z++) sim.set(x, 63, z, 'lava', { level: 0 })
}
async function runC2b(context, mod) {
  const L = arena(context, { pos: [2.5, 64, 4.5], build: c2bWorld, inv: [['iron_sword', 1, 36], ['bread', 16, 38]], held: 0 })
  L.bot.entity.yaw = -Math.PI / 2
  const zombie = L.spawn('zombie', 11.5, 64, 4.5, { aggro: true })
  const combat = startCombat(L, mod)
  await L.run(() => zombie.dead, 600)
  return { L, combat, zombie }
}
test('C2b zombie across a lava channel: the approach stops at the edge', async (context) => {
  const r = await runC2b(context)
  const m = metrics(r.L, r.combat, { brakes: r.combat.stats.hazardBrakes || 0, maxX: r2(Math.max(...r.L.log.steps.map(() => 0), r.L.bot.entity.position.x)) })
  context.diagnostic('C2b ' + JSON.stringify(m))
  assert.ok(!r.L.dead, `survives: ${JSON.stringify(m)}`)
  playedFairly(r.L)
})
