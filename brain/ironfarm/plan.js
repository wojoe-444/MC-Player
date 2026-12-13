// brain/ironfarm/plan: the kill-and-collect floor of an iron golem farm (issue #735, CIV-20). Pure geometry, no world access: callers pass a
// `blockAt([x, y, z]) -> { name, facing? } | null` reader (null = not loaded, never assumed).
//
// The floor is declared by its north-west corner F = [x, y, z]: the 2x2 cells (x..x+1, z..z+1) at height y are where a golem stands (a golem is
// 1.4 wide, so 2x2 holds it). The bot builds, bottom up:
//   y-2  a double chest at (x, z) and (x+1, z)                     placed on the top faces of the solid blocks below
//   y-1  hoppers at (x, z) and (x+1, z) facing down into the chest placed on the chest tops
//        hoppers at (x, z+1) and (x+1, z+1) facing north into them placed on the south faces of the first two
//   y    four campfires, one on each hopper                          placed on the hopper tops
// A golem on the campfires burns; its iron and poppies land on the campfires and fall through to the hoppers and the chest.
// The bot never builds the spawning half (villagers, beds, workstations, the spawn platform and the pit walls): those are the settlement's
// declared prerequisites, checked by looking (`prerequisites`) and never assumed.
'use strict'

const AIR = new Set(['air', 'cave_air', 'void_air'])
const LIQUID = /^(water|lava|bubble_column)$/
const add = (p, d) => [p[0] + d[0], p[1] + d[1], p[2] + d[2]]
const key = (p) => p.join(',')
const isPos = (p) => Array.isArray(p) && p.length === 3 && p.every(Number.isInteger)
const isAir = (b) => !!b && AIR.has(b.name)
const isSolid = (block) => block?.fullCube === true && !AIR.has(block.name) && !LIQUID.test(block.name)

// the build steps, in placing order: every ref is solid ground or an earlier step
function steps(F) {
  const [x, y, z] = F
  const UP = [0, 1, 0], SOUTH = [0, 0, 1]
  const out = [
    { id: 'chest-w', block: 'chest', pos: [x, y - 2, z], ref: [x, y - 3, z], face: UP, ground: true },
    { id: 'chest-e', block: 'chest', pos: [x + 1, y - 2, z], ref: [x + 1, y - 3, z], face: UP, ground: true },
    { id: 'hopper-nw', block: 'hopper', pos: [x, y - 1, z], ref: [x, y - 2, z], face: UP, facing: 'down', sneak: true },
    { id: 'hopper-ne', block: 'hopper', pos: [x + 1, y - 1, z], ref: [x + 1, y - 2, z], face: UP, facing: 'down', sneak: true },
    { id: 'hopper-sw', block: 'hopper', pos: [x, y - 1, z + 1], ref: [x, y - 1, z], face: SOUTH, facing: 'north', sneak: true },
    { id: 'hopper-se', block: 'hopper', pos: [x + 1, y - 1, z + 1], ref: [x + 1, y - 1, z], face: SOUTH, facing: 'north', sneak: true }
  ]
  for (const [dx, dz] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
    out.push({ id: `campfire-${dz ? 's' : 'n'}${dx ? 'e' : 'w'}`, block: 'campfire', pos: [x + dx, y, z + dz], ref: [x + dx, y - 1, z + dz], face: UP, sneak: true })
  }
  return out
}

// what the floor takes from the materials chest
function materials(list) {
  const m = {}
  for (const s of list) m[s.block] = (m[s.block] || 0) + 1
  return m
}

// the collection chest cells (a double chest: reading one half normally shows both)
const collectors = (F) => [[F[0], F[1] - 2, F[2]], [F[0] + 1, F[1] - 2, F[2]]]

// the declared pit: the golem's 2x2 space above the campfires (y+1, y+2) must be open, and a ring of solid blocks round the floor at y and y+1
// holds the golem on the campfires (it cannot climb 1.5 blocks). Corners are not needed: a 1.4-wide golem cannot pass a diagonal gap.
function pitCells(F) {
  const [x, y, z] = F, open = [], ring = []
  // open: y+1 and y+2 above the campfires (y itself holds the campfires)
  for (const yy of [y + 1, y + 2]) for (const [dx, dz] of [[0, 0], [1, 0], [0, 1], [1, 1]]) open.push([x + dx, yy, z + dz])
  for (const yy of [y, y + 1]) {
    for (const dx of [0, 1]) { ring.push([x + dx, yy, z - 1]); ring.push([x + dx, yy, z + 2]) }
    for (const dz of [0, 1]) { ring.push([x - 1, yy, z + dz]); ring.push([x + 2, yy, z + dz]) }
  }
  return { open, ring }
}

// the declared pit, observed: { ok, unobserved: [...], notOpen: [...], gaps: [...] }
function checkPit(F, blockAt) {
  const { open, ring } = pitCells(F), unobserved = [], notOpen = [], gaps = []
  for (const p of open) { const b = blockAt(p); if (!b) unobserved.push(key(p)); else if (!isAir(b)) notOpen.push(`${key(p)} ${b.name}`) }
  for (const p of ring) { const b = blockAt(p); if (!b) unobserved.push(key(p)); else if (!isSolid(b)) gaps.push(`${key(p)} ${b.name}`) }
  return { ok: !unobserved.length && !notOpen.length && !gaps.length, unobserved, notOpen, gaps }
}

// every step read from the world: done (the right block, facing as planned when the reader reports facing), todo (air with ground under a
// chest), or a reason not to build. Never dig: a cell holding anything else blocks the floor until a person clears it.
function inspect(F, blockAt) {
  const list = steps(F), done = [], todo = [], blocked = [], unobserved = []
  for (const s of list) {
    const b = blockAt(s.pos)
    if (!b) { unobserved.push(s.id); continue }
    if (b.name === s.block) {
      if (s.facing && b.facing !== s.facing) blocked.push(`${s.id} faces ${b.facing || 'unknown'}, not ${s.facing}`)
      else done.push(s.id)
      continue
    }
    if (LIQUID.test(b.name)) { blocked.push(`${s.id}: ${b.name} at ${key(s.pos)}`); continue }
    if (!isAir(b)) { blocked.push(`${s.id}: ${b.name} at ${key(s.pos)}`); continue }
    if (s.ground) {
      const g = blockAt(s.ref)
      if (!g) { unobserved.push(`${s.id} ground`); continue }
      if (!isSolid(g)) { blocked.push(`${s.id}: no solid ground at ${key(s.ref)} (${g.name})`); continue }
    }
    todo.push(s)
  }
  return { steps: list, done, todo, blocked, unobserved, complete: done.length === list.length }
}

module.exports = { steps, materials, collectors, pitCells, checkPit, inspect, isPos, isAir, isSolid, key, add }
