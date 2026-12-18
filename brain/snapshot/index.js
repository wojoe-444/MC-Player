// brain/snapshot: an incident becomes a replayable scenario (docs/HILLCLIMB-INSIGHTS.md, items 1 and 5).
//
//   capture(bot, { flag, dir, commit, keep })   on a high flag: write brain/state/snapshots/<id>.json  {position, yaw, held slot, the bag by window slot,
//                                                the step and task, time of day, mobs, and the blocks within RADIUS (palette + run-length cells)}
//   buildCommands(snapshot, { shift, ... })     pure: the trial-server commands that rebuild it (boxes merged greedily so a 25-block cube is a few dozen commands)
//   decodeCells(snapshot)                       pure: back to a Map of "x,y,z" -> block string, for verification
//
// The fail test of a scenario built from a snapshot is the detector that fired (the flag kind in the snapshot); the pass test is the step's own goal plus that detector staying quiet.
// tools/snapshot-rebuild.js prints or runs the commands on a trial server. Capture is an observer: it reads the world the bot already has loaded and never asks for more.
const fs = require('fs')
const path = require('path')
const { Vec3 } = require('vec3')

const RADIUS = 12
const VERSION = 1
const SKIP_PROPS = { waterlogged: 'false', snowy: 'false', persistent: undefined, distance: undefined, powered: 'false' }

function blockString(b) {
  if (!b) return null
  let props = {}
  try { props = (b.getProperties ? b.getProperties() : b._properties) || {} } catch { props = {} }
  const keep = Object.keys(props).filter(k => !(k in SKIP_PROPS) || (SKIP_PROPS[k] !== undefined && String(props[k]) !== SKIP_PROPS[k])).sort()
  return keep.length ? `${b.name}[${keep.map(k => `${k}=${props[k]}`).join(',')}]` : b.name
}

// ---- reading the cube ----
// The reference answer for a cell is blockString(bot.blockAt(p)) || '?', any throw meaning '?' (what bot._disableFastScan
// gives). Over stock Prismarine 1.18+ chunks (Java 1.21.6) a cell's name and properties come from its state id alone, so
// the fast path reads state ids straight from the chunk sections, a whole x-run at once in a single-value section, and
// formats each state once per capture with a real bot.blockAt + blockString at the first cell that has it. Nothing read
// from the world is kept between captures, only verdicts about installed code (a function's source never changes).
// Anything it does not recognise (a custom reader, column, section or container) is read per cell the reference way.
let PC // the stock pieces the fast path checks against, loaded on first use (null: not installed)
function prismarine() {
  if (PC !== undefined) return PC
  try {
    const src = f => Function.prototype.toString.call(f)
    const containers = require('prismarine-chunk/src/pc/common/PaletteContainer')
    PC = {
      column: src(require('prismarine-chunk/src/pc/1.18/ChunkColumn')),
      section: src(require('prismarine-chunk/src/pc/common/PaletteChunkSection')),
      single: containers.SingleValueContainer.prototype,
      indirect: containers.IndirectPaletteContainer.prototype,
      direct: containers.DirectPaletteContainer.prototype,
      bits: require('prismarine-chunk/src/pc/common/BitArrayNoSpan').prototype,
      world: require('prismarine-world')().prototype,
      canFastScan: require('../autopilot/fastscan').canFastScan
    }
  } catch { PC = null }
  return PC
}

// Is fn's whole source text part of a stock module's source? Kept per function and module.
const STOCK_FN = new WeakMap()
function stockFn(fn, source) {
  if (typeof fn !== 'function') return false
  let v = STOCK_FN.get(fn)
  if (v === undefined) { v = new Map(); STOCK_FN.set(fn, v) }
  let ok = v.get(source)
  if (ok === undefined) { ok = source.includes(Function.prototype.toString.call(fn)); v.set(source, ok) }
  return ok
}

const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k)

// The fast path needs the stock chain behind bot.blockAt: bot.world.getBlock -> getColumnAt -> the stock World's
// getLoadedColumnAt -> column.getBlock. Checked on every capture.
function fastWorld(bot, pc) {
  try {
    if (!pc.canFastScan(bot)) return false
    const a = bot.world.async
    return !!a && typeof a === 'object' && a.getLoadedColumnAt === pc.world.getLoadedColumnAt && a.getLoadedColumn === pc.world.getLoadedColumn
  } catch { return false }
}

const COLUMN_METHODS = ['getBlock', 'getBlockStateId', 'getBiome', 'getBlockLight', 'getSkyLight', 'getBlockEntity']
// checked on every capture: a column's methods and fields can be swapped at any time
function stockColumn(col, bot, pc) {
  if (!col || typeof col !== 'object' || col.registry !== bot.registry) return false
  const proto = Object.getPrototypeOf(col)
  if (!proto) return false
  for (const k of COLUMN_METHODS) if (col[k] !== proto[k]) return false
  return stockFn(proto.getBlock, pc.column) && stockFn(proto.getBlockStateId, pc.column) &&
    Array.isArray(col.sections) && Number.isInteger(col.minY)
}

const SINGLE = 1, INDIRECT = 2, DIRECT = 3
// bits per value -> the 32-bit word holding that value 1 in every field (a word w is all v exactly when w === v * REPEAT)
const REPEAT = { 1: 0xffffffff, 2: 0x55555555, 4: 0x11111111, 8: 0x01010101, 16: 0x00010001 }
// a section whose get is stock and whose container is one of the three stock layouts -> its fields, read once; else null
function sectionReader(sec, pc) {
  try {
    if (typeof sec !== 'object' || own(sec, 'get')) return null
    const proto = Object.getPrototypeOf(sec)
    if (!proto || !stockFn(proto.get, pc.section)) return null
    const d = sec.data
    if (!d || typeof d !== 'object' || own(d, 'get')) return null
    const dp = Object.getPrototypeOf(d)
    if (dp === pc.single) return { kind: SINGLE, value: d.value }
    const bits = d.data
    if (!bits || typeof bits !== 'object' || Object.getPrototypeOf(bits) !== pc.bits || own(bits, 'get') || !(bits.data instanceof Uint32Array)) return null
    if (dp === pc.direct) return { kind: DIRECT, bits }
    const palette = d.palette
    if (dp !== pc.indirect || !Array.isArray(palette)) return null
    // out: section palette index -> snapshot palette index, filled as states are formatted (this capture only)
    return { kind: INDIRECT, bits, data: bits.data, bpv: bits.bitsPerValue, vpl: bits.valuesPerLong, mask: bits.valueMask, palette, out: new Int32Array(palette.length).fill(-1) }
  } catch { return null }
}

// World coordinates sit far inside this, where >> 4 and & 15 agree with Prismarine's Math.floor(x / 16) and x & 15.
const SAFE = 1 << 28
const safeInt = v => Number.isInteger(v) && v > -SAFE && v < SAFE

// cells in order x fastest, then z, then y: run-length encoded as [paletteIndex, runLength, ...]. Unloaded cells are palette entry "?" (skipped on rebuild).
function encodeWorld(bot, center, radius = RADIUS) {
  const [cx, cy, cz] = center, size = radius * 2 + 1
  const palette = [], index = new Map(), runs = []
  const idx = (s) => { let i = index.get(s); if (i === undefined) { i = palette.length; palette.push(s); index.set(s, i) } return i }
  const one = (i) => { const n = runs.length; if (n && runs[n - 2] === i) runs[n - 1]++; else runs.push(i, 1) }
  const span = (i, k) => { const n = runs.length; if (n && runs[n - 2] === i) runs[n - 1] += k; else runs.push(i, k) }
  // the reference read of one cell, as a palette index
  const stockAt = (x, y, z) => {
    let s = '?'
    try { s = blockString(bot.blockAt(new Vec3(x, y, z))) || '?' } catch { /* unloaded */ }
    return idx(s)
  }
  const out = { radius, origin: [cx - radius, cy - radius, cz - radius], size, palette, runs }
  const pc = prismarine()
  if (!pc || !safeInt(cx) || !safeInt(cy) || !safeInt(cz) || !safeInt(radius) || radius < 0 || !fastWorld(bot, pc)) {
    for (let y = 0; y < size; y++) for (let z = 0; z < size; z++) for (let x = 0; x < size; x++) one(stockAt(cx - radius + x, cy - radius + y, cz - radius + z))
    return out
  }

  // state id -> palette index, only for a state whose first read in this capture was a real block of that state
  const byState = new Map()
  const resolve = (id, x, y, z) => {
    let i = byState.get(id)
    if (i !== undefined) return i
    let b = null, s = '?'
    try { b = bot.blockAt(new Vec3(x, y, z)); s = blockString(b) || '?' } catch { b = null; s = '?' }
    i = idx(s)
    if (b && b.stateId === id && s !== '?') byState.set(id, i)
    return i
  }
  // the current run inside an indirect section: its section palette entry, snapshot palette index and length
  let pv = -1, pi = -1, len = 0
  // cnt cells from x on hold section palette entry v, which differs from the run so far
  const change = (o, pal, v, cnt, x, y, z) => {
    if (len) { span(pi, len); len = 0 }
    pv = -1
    let i = v < o.length ? o[v] : -1
    if (i < 0) {
      const id = pal[v]
      if (!Number.isInteger(id)) i = stockAt(x, y, z)
      else { i = resolve(id, x, y, z); if (byState.get(id) === i) o[v] = i }
    }
    if (i >= 0 && o[v] === i) { pv = v; pi = i; len = cnt; return }
    one(i)
    const id = pal[v] // a state that could not be kept: every cell is read on its own
    for (let k = 1; k < cnt; k++) one(Number.isInteger(id) ? resolve(id, x + k, y, z) : stockAt(x + k, y, z))
  }
  // n cells from x on that all hold state id
  const constant = (id, x, y, z, n) => {
    if (!Number.isInteger(id)) { for (let k = 0; k < n; k++) one(stockAt(x + k, y, z)); return }
    one(resolve(id, x, y, z))
    if (n === 1) return
    const i = byState.get(id)
    if (i !== undefined) span(i, n - 1)
    else for (let k = 1; k < n; k++) one(resolve(id, x + k, y, z))
  }

  const x0 = cx - radius, y0 = cy - radius, z0 = cz - radius, x1 = x0 + size - 1, y1 = y0 + size - 1, z1 = z0 + size - 1
  const ccx0 = x0 >> 4, ccz0 = z0 >> 4, nx = (x1 >> 4) - ccx0 + 1, nz = (z1 >> 4) - ccz0 + 1
  // each column once per capture, found the way bot.blockAt finds it (getColumnAt)
  const cols = new Array(nx * nz)
  for (let j = 0; j < nz; j++) for (let i = 0; i < nx; i++) {
    let col, ok = false, minY = 0
    try {
      col = bot.world.getColumnAt(new Vec3((ccx0 + i) * 16, y0, (ccz0 + j) * 16))
      ok = stockColumn(col, bot, pc)
      if (ok) minY = col.minY
    } catch { ok = false }
    cols[j * nx + i] = { col, ok, minY, secs: new Map() }
  }
  // how each column reads at the current y: one of these, chosen once per layer
  const UNLOADED = { kind: 0 }, PER_CELL = { kind: -1 }, AIR = { kind: SINGLE, value: 0 }
  const layer = new Array(nx * nz), layerBase = new Int32Array(nx * nz) // and the section block index of (0, y, 0)
  for (let y = y0; y <= y1; y++) {
    for (let ci = 0; ci < cols.length; ci++) {
      const c = cols[ci]
      // stock World.getBlock: no column -> null -> '?'; an unverified column is read per cell
      if (!c.ok) { layer[ci] = c.col ? PER_CELL : UNLOADED; continue }
      let sec
      try { sec = c.col.sections[(y - c.minY) >> 4] } catch { layer[ci] = PER_CELL; continue }
      // ChunkColumn.getBlockStateId: no section reads as state 0, as above and below the world
      if (!sec) { layer[ci] = AIR; continue }
      let rd = c.secs.get(sec)
      if (rd === undefined) { rd = sectionReader(sec, pc) || PER_CELL; c.secs.set(sec, rd) }
      layer[ci] = rd
      layerBase[ci] = ((y - c.minY) & 15) << 8
    }
    for (let z = z0; z <= z1; z++) {
      const lz = z & 15, row = ((z >> 4) - ccz0) * nx
      for (let x = x0; x <= x1;) {
        const end = Math.min(x1, x | 15), n = end - x + 1 // the part of this row inside one column
        const ci = row + (x >> 4) - ccx0, rd = layer[ci], kind = rd.kind
        if (kind === SINGLE) constant(rd.value, x, y, z, n)
        else if (kind === INDIRECT) {
          // BitArrayNoSpan.get inlined (the prototype is checked stock). Where values fill 32-bit words exactly, each word
          // is loaded once, and a word holding one repeated entry is counted whole.
          const base = layerBase[ci] | (lz << 4), pal = rd.palette, o = rd.out, data = rd.data, bpv = rd.bpv, vpl = rd.vpl, mask = rd.mask
          const rep = vpl * bpv === 64 ? REPEAT[bpv] || 0 : 0, wpv = rep ? 32 / bpv : 0
          const x16 = x - (x & 15), last = end & 15
          pv = -1; len = 0
          for (let lx = x & 15; lx <= last;) {
            if (rep) {
              const at = base | lx, wi = Math.floor(at / wpv), w = data[wi], j0 = at - wi * wpv, jn = Math.min(wpv, j0 + last - lx + 1)
              if (!j0 && jn === wpv && w === (w & mask) * rep) {
                const v = w & mask
                if (v === pv) len += wpv; else change(o, pal, v, wpv, x16 + lx, y, z)
                lx += wpv
              } else {
                for (let j = j0; j < jn; j++, lx++) {
                  const v = (w >>> (j * bpv)) & mask
                  if (v === pv) len++; else change(o, pal, v, 1, x16 + lx, y, z)
                }
              }
            } else {
              const at = base | lx, li = Math.floor(at / vpl), off = (at - li * vpl) * bpv
              let v
              if (off >= 32) v = (data[li * 2 + 1] >>> (off - 32)) & mask
              else {
                v = data[li * 2] >>> off
                if (off + bpv > 32) v |= data[li * 2 + 1] << (32 - off)
                v &= mask
              }
              if (v === pv) len++; else change(o, pal, v, 1, x16 + lx, y, z)
              lx++
            }
          }
          if (len) { span(pi, len); len = 0 }
        } else if (kind === DIRECT) {
          const base = layerBase[ci] | (lz << 4)
          for (let k = 0; k < n; k++) constant(rd.bits.get(base | ((x + k) & 15)), x + k, y, z, 1)
        } else if (kind === 0) span(idx('?'), n)
        else for (let k = 0; k < n; k++) one(stockAt(x + k, y, z))
        x = end + 1
      }
    }
  }
  return out
}

function decodeCells(snap) {
  const w = snap.world, out = new Map(), size = w.size
  let pos = 0
  for (let r = 0; r < w.runs.length; r += 2) {
    const s = w.palette[w.runs[r]]
    for (let k = 0; k < w.runs[r + 1]; k++, pos++) {
      if (s === '?') continue
      const x = pos % size, z = Math.floor(pos / size) % size, y = Math.floor(pos / (size * size))
      out.set(`${w.origin[0] + x},${w.origin[1] + y},${w.origin[2] + z}`, s)
    }
  }
  return out
}

function describeBag(bot) {
  const out = []
  const slots = (bot.inventory && bot.inventory.slots) || []
  slots.forEach((it, slot) => { if (it) out.push({ slot, name: it.name, count: it.count }) })
  return out
}

function capture(bot, ctx = {}) {
  const e = bot.entity; if (!e) return null
  const t = ctx.now ? ctx.now() : Date.now()
  const p = e.position, center = [Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)]
  const mobs = []
  try { for (const m of Object.values(bot.entities || {})) if (m && m !== e && m.position && m.type !== 'player' && m.name && m.name !== 'item' && m.position.distanceTo(p) <= 20) mobs.push({ name: m.name, x: +m.position.x.toFixed(2), y: +m.position.y.toFixed(2), z: +m.position.z.toFixed(2) }) } catch { /* ignore */ }
  const ap = bot._ap && bot._ap.G
  const snap = {
    v: VERSION, id: `s${Math.floor(t / 1000)}-${(ctx.flag && ctx.flag.kind) || 'manual'}`, at: new Date(t).toISOString(), t,
    flag: ctx.flag ? { kind: ctx.flag.kind, sev: ctx.flag.sev, msg: ctx.flag.msg, data: ctx.flag.data } : null,
    commit: ctx.commit || (bot._runInfo && bot._runInfo.commit && bot._runInfo.commit()) || null,
    bot: { name: bot.username, x: +p.x.toFixed(3), y: +p.y.toFixed(3), z: +p.z.toFixed(3), yaw: +(e.yaw || 0).toFixed(3), pitch: +(e.pitch || 0).toFixed(3), onGround: !!e.onGround, health: bot.health, food: bot.food, dimension: bot.game && bot.game.dimension, gameMode: bot.game && bot.game.gameMode },
    timeOfDay: bot.time && bot.time.timeOfDay, day: bot.time && bot.time.day,
    quickBarSlot: bot.quickBarSlot, held: bot.heldItem ? bot.heldItem.name : null,
    step: ap ? ap.lastStep : null, task: ctx.task || null,
    bag: describeBag(bot), mobs,
    world: encodeWorld(bot, center, ctx.radius || RADIUS)
  }
  if (ctx.dir) {
    try {
      fs.mkdirSync(ctx.dir, { recursive: true })
      fs.writeFileSync(path.join(ctx.dir, snap.id + '.json'), JSON.stringify(snap))
      const files = fs.readdirSync(ctx.dir).filter(f => /^s\d+-.*\.json$/.test(f)).sort()
      for (const f of files.slice(0, Math.max(0, files.length - (ctx.keep || 30)))) try { fs.unlinkSync(path.join(ctx.dir, f)) } catch { /* ignore */ }
    } catch { /* a snapshot is a nicety */ }
  }
  return snap
}

// ---- rebuilding ----
// merge the cells into boxes: runs along x, then equal runs on consecutive z, then equal slabs on consecutive y
function boxes(snap) {
  const w = snap.world, size = w.size, cells = new Array(size * size * size)
  let pos = 0
  for (let r = 0; r < w.runs.length; r += 2) for (let k = 0; k < w.runs[r + 1]; k++) cells[pos++] = w.runs[r]
  const air = w.palette.findIndex(s => s === 'air' || s === 'cave_air' || s === 'void_air'), unknown = w.palette.indexOf('?')
  const skip = (i) => i === unknown || i === undefined
  const lines = []                                                              // [y, z, x0, x1, idx]
  for (let y = 0; y < size; y++) for (let z = 0; z < size; z++) {
    let x = 0
    while (x < size) {
      const i = cells[(y * size + z) * size + x]; let x1 = x
      while (x1 + 1 < size && cells[(y * size + z) * size + x1 + 1] === i) x1++
      if (!skip(i)) lines.push([y, z, x, x1, i])
      x = x1 + 1
    }
  }
  const byYZ = new Map(lines.map(l => [`${l[0]},${l[1]},${l[2]},${l[3]},${l[4]}`, l]))
  const used = new Set(), zboxes = []                                           // [y, z0, z1, x0, x1, idx]
  for (const l of lines) {
    const key = `${l[0]},${l[1]},${l[2]},${l[3]},${l[4]}`; if (used.has(key)) continue
    let z1 = l[1]; used.add(key)
    for (;;) { const nk = `${l[0]},${z1 + 1},${l[2]},${l[3]},${l[4]}`; if (byYZ.has(nk) && !used.has(nk)) { used.add(nk); z1++ } else break }
    zboxes.push([l[0], l[1], z1, l[2], l[3], l[4]])
  }
  const byBox = new Map(zboxes.map(b => [b.join(','), b])), usedB = new Set(), out = []
  for (const b of zboxes) {
    const key = b.join(','); if (usedB.has(key)) continue
    usedB.add(key); let y1 = b[0]
    for (;;) { const nk = [y1 + 1, b[1], b[2], b[3], b[4], b[5]].join(','); if (byBox.has(nk) && !usedB.has(nk)) { usedB.add(nk); y1++ } else break }
    out.push({ x0: b[3], x1: b[4], y0: b[0], y1, z0: b[1], z1: b[2], block: w.palette[b[5]], air: b[5] === air })
  }
  return out
}

const ARMOR_SLOT = { 5: 'armor.head', 6: 'armor.chest', 7: 'armor.legs', 8: 'armor.feet', 45: 'weapon.offhand' }
function slotName(slot) { if (ARMOR_SLOT[slot]) return ARMOR_SLOT[slot]; if (slot >= 36 && slot <= 44) return `hotbar.${slot - 36}`; if (slot >= 9 && slot <= 35) return `inventory.${slot - 9}`; return null }

// -> array of { cmd, kind } in the order to run them. shift = [dx, dy, dz] moves the whole scenario (parallel cells of one trial world).
function buildCommands(snap, opts = {}) {
  const [dx, dy, dz] = opts.shift || [0, 0, 0], w = snap.world, o = w.origin, size = w.size
  const cmds = []
  const add = (cmd, kind) => cmds.push({ cmd, kind })
  add('/gamemode survival', 'setup'); add('/gamerule doMobSpawning false', 'setup'); add('/gamerule doDaylightCycle false', 'setup')
  add('/kill @e[type=!minecraft:player]', 'setup'); add('/clear @s', 'setup'); add('/effect clear @s', 'setup')
  add(`/fill ${o[0] + dx} ${o[1] + dy} ${o[2] + dz} ${o[0] + dx + size - 1} ${o[1] + dy + size - 1} ${o[2] + dz + size - 1} minecraft:air`, 'clear')
  for (const b of boxes(snap)) {
    if (b.air) continue
    const mc = b.block.includes(':') ? b.block : 'minecraft:' + b.block
    const from = `${o[0] + dx + b.x0} ${o[1] + dy + b.y0} ${o[2] + dz + b.z0}`, to = `${o[0] + dx + b.x1} ${o[1] + dy + b.y1} ${o[2] + dz + b.z1}`
    add(b.x0 === b.x1 && b.y0 === b.y1 && b.z0 === b.z1 ? `/setblock ${from} ${mc}` : `/fill ${from} ${to} ${mc}`, 'block')
  }
  for (const it of snap.bag || []) {
    const sn = slotName(it.slot); if (sn) add(`/item replace entity @s ${sn} with minecraft:${it.name} ${it.count}`, 'bag')
  }
  for (const m of snap.mobs || []) add(`/summon minecraft:${m.name} ${(m.x + dx).toFixed(2)} ${(m.y + dy).toFixed(2)} ${(m.z + dz).toFixed(2)} {PersistenceRequired:1b}`, 'mob')
  if (snap.timeOfDay != null) add(`/time set ${snap.timeOfDay}`, 'setup')
  const b = snap.bot
  // /tp takes yaw and pitch in degrees; mineflayer's yaw is radians counter-clockwise from -z, Minecraft's is degrees clockwise from +z
  const yawDeg = (((Math.PI - (b.yaw || 0)) * 180 / Math.PI) % 360 + 360) % 360
  add(`/tp @s ${(b.x + dx).toFixed(3)} ${(b.y + dy).toFixed(3)} ${(b.z + dz).toFixed(3)} ${yawDeg.toFixed(1)} ${(-(b.pitch || 0) * 180 / Math.PI).toFixed(1)}`, 'tp')
  return cmds
}

module.exports = { capture, buildCommands, decodeCells, encodeWorld, boxes, blockString, slotName, RADIUS, VERSION }
