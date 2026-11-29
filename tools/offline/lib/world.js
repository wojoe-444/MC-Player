// Reads a finished run's world SAVE (region files), so a scenario is judged by what the server kept, not by what the bot believes.
//   blocks(worldDir)                 -> { at(x, y, z) -> 'minecraft:name' | null (not generated), close() }
//   count(at, box, re)               blocks whose name matches re inside the box
//   pillars(at, box, { ground, re }) freestanding columns of scaffold blocks (2+ high, standing on the ground, open on all four sides): what a pillar-up leaves
'use strict'
const { openRegions } = require('../../bench/lib/terrain')

function blocks(worldDir) {
  const R = openRegions(worldDir), cache = new Map()
  const section = (cx, cy, cz) => {
    const k = cx + ',' + cy + ',' + cz
    if (cache.has(k)) return cache.get(k)
    let out = null
    const c = R.chunk(cx, cz)
    if (c && Array.isArray(c.sections)) {
      const s = c.sections.find(x => x.Y === cy)
      if (!s) out = { pal: ['minecraft:air'], data: null }
      else { const bs = s.block_states || {}; out = { pal: (bs.palette || [{ Name: 'minecraft:air' }]).map(p => p.Name), data: bs.data || null } }
    }
    cache.set(k, out); return out
  }
  const at = (x, y, z) => {
    const s = section(x >> 4, y >> 4, z >> 4)
    if (!s) return null
    if (s.pal.length === 1 || !s.data) return s.pal[0]
    const bits = Math.max(4, Math.ceil(Math.log2(s.pal.length))), per = Math.floor(64 / bits), i = ((y & 15) << 8) | ((z & 15) << 4) | (x & 15)
    const v = Number((BigInt.asUintN(64, s.data[Math.floor(i / per)]) >> BigInt((i % per) * bits)) & ((1n << BigInt(bits)) - 1n))
    return s.pal[v] || null
  }
  return { at, close: () => R.close() }
}

function count(at, [x0, y0, z0, x1, y1, z1], re) {
  let n = 0
  for (let y = y0; y <= y1; y++) for (let z = z0; z <= z1; z++) for (let x = x0; x <= x1; x++) { const b = at(x, y, z); if (b && re.test(b)) n++ }
  return n
}

const SCAFFOLD = /^minecraft:(dirt|coarse_dirt|cobblestone|cobbled_deepslate|netherrack|gravel|sand|stone|andesite|diorite|granite|tuff|deepslate|[a-z_]+_planks)$/
const AIR = /^minecraft:(air|cave_air|short_grass|tall_grass|fern|torch|snow)$/

// a pillar: a column of scaffold blocks from ground+1 up, at least `min` high, with open cells on all four sides of each of its blocks
function pillars(at, [x0, z0, x1, z1], { ground, top = ground + 40, min = 2, re = SCAFFOLD } = {}) {
  const out = []
  for (let z = z0; z <= z1; z++) for (let x = x0; x <= x1; x++) {
    let h = 0
    for (let y = ground + 1; y <= top; y++) {
      const b = at(x, y, z)
      if (!b || !re.test(b)) break
      const open = [[1, 0], [-1, 0], [0, 1], [0, -1]].every(([dx, dz]) => { const n = at(x + dx, y, z + dz); return !n || AIR.test(n) })
      if (!open) { h = 0; break }
      h++
    }
    if (h >= min) out.push({ x, z, h })
  }
  return out
}

module.exports = { blocks, count, pillars, SCAFFOLD, AIR }
