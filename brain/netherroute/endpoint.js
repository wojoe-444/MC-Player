// brain/netherroute/endpoint: is a declared landing beside a portal safe to stand on, judged only from the blocks and mobs the bot can read
// now (issue #741, CIV-31). A cell that is not loaded is unobserved, never safe.
//   look(pos) -> { name, fullCube } | null       pos = [east, up, south]
'use strict'

const AIRLIKE = /^(air|cave_air|void_air)$/
const HAZARD = /^(lava|flowing_lava|fire|soul_fire|magma_block|powder_snow|cactus|campfire|soul_campfire|sweet_berry_bush|wither_rose|pointed_dripstone|cobweb)$/
const HAZARD_RADIUS = 2
const PORTAL_REACH = 3
const ARRIVAL_REACH = 4
const CHEST_REACH = 4.5
const EYE_HEIGHT = 1.62

const isPos = (pos) => Array.isArray(pos) && pos.length === 3 && pos.every(Number.isInteger)
const flatDistance = (from, to) => Math.hypot(from[0] - to[0], from[2] - to[2])
const distance = (from, to) => Math.hypot(from[0] - to[0], from[1] - to[1], from[2] - to[2])
const sameCell = (from, to) => isPos(from) && isPos(to) && from.every((value, index) => value === to[index])
const label = (pos) => pos.join(' ')

// kind: 'hazard' (lava, fire, no floor, a blocked landing: the route waits for a person), 'unseen' (not loaded) or 'hostile' (a mob near it)
function assessLanding(look, landing, { radius = HAZARD_RADIUS, hostiles = 0 } = {}) {
  const [landX, landY, landZ] = landing
  const floor = look([landX, landY - 1, landZ]), feet = look([landX, landY, landZ]), head = look([landX, landY + 1, landZ])
  if (!floor || !feet || !head) return { ok: false, kind: 'unseen', why: `the landing ${label(landing)} is not loaded` }
  if (!floor.fullCube || HAZARD.test(floor.name) || floor.name === 'nether_portal') return { ok: false, kind: 'hazard', why: `no safe floor under the landing ${label(landing)} (${floor.name})` }
  if (!AIRLIKE.test(feet.name) || !AIRLIKE.test(head.name)) return { ok: false, kind: 'hazard', why: `the landing ${label(landing)} is blocked (${feet.name}, ${head.name})` }
  for (let dx = -radius; dx <= radius; dx++) {
    for (let dy = -radius; dy <= radius; dy++) {
      for (let dz = -radius; dz <= radius; dz++) {
        const cell = [landX + dx, landY + dy, landZ + dz]
        const block = look(cell)
        if (!block) return { ok: false, kind: 'unseen', why: `${label(cell)} beside the landing is not loaded` }
        if (HAZARD.test(block.name)) return { ok: false, kind: 'hazard', why: `${block.name} at ${label(cell)}, ${Math.round(distance(cell, landing))} blocks from the landing` }
      }
    }
  }
  if (hostiles > 0) return { ok: false, kind: 'hostile', why: `${hostiles} hostile mob${hostiles > 1 ? 's' : ''} near the landing ${label(landing)}` }
  return { ok: true }
}

const portalLit = (look, cell) => { const block = isPos(cell) && look(cell); return !!block && block.name === 'nether_portal' }

// safe cells to step out to from a portal cell (the game sends a player back only after the player left the portal and walked in again)
function stepOutCells(look, portal, hostilesAt = () => 0) {
  const out = []
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    for (const reach of [1, 2]) {
      const cell = [portal[0] + dx * reach, portal[1], portal[2] + dz * reach]
      if (portalLit(look, cell)) continue
      if (assessLanding(look, cell, { radius: 1, hostiles: hostilesAt(cell) }).ok) out.push(cell)
    }
  }
  return out
}

// can a chest be read from a landing without walking (reach from the eye; line of sight is checked when it is opened)
const chestInReach = (landing, chest) => distance([landing[0] + 0.5, landing[1] + EYE_HEIGHT, landing[2] + 0.5], [chest[0] + 0.5, chest[1] + 0.5, chest[2] + 0.5]) <= CHEST_REACH

module.exports = { assessLanding, portalLit, stepOutCells, chestInReach, isPos, sameCell, flatDistance, distance, label, HAZARD, HAZARD_RADIUS, PORTAL_REACH, ARRIVAL_REACH, CHEST_REACH }
