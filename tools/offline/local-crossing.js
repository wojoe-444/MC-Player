'use strict'
const { makeSim, Vec3 } = require('../../test/nav.helpers')

const lanes = [0, -1, 1, -2, 2]
const eye = [0.5, 65.62, 0.5]

// Traverse voxel boundaries in order. Never ask for the target separately.
function sight(read, target) {
  const delta = target.map((v, i) => v - eye[i])
  if (Math.hypot(...delta) > 8) return null
  const cell = eye.map(Math.floor)
  const next = delta.map((d, i) => d ? (cell[i] + Number(d > 0) - eye[i]) / d : Infinity)
  while (true) {
    const name = read(...cell)
    if (!name) return null
    const t = Math.min(...next)
    if (t > 1) return name
    if (name !== 'air' || next.filter(v => v - t < 1e-10).length > 1) return null
    const i = next.indexOf(t)
    cell[i] += Math.sign(delta[i])
    next[i] += 1 / Math.abs(delta[i])
  }
}

function observe(read) {
  const visible = []
  const states = lanes.map(z => {
    let incomplete = false, blocked = false
    const columns = []
    for (let i = 0; i < Math.abs(z); i++) {
      columns.push([0, i * Math.sign(z)], [6, i * Math.sign(z)])
    }
    for (let x = 0; x <= 6; x++) columns.push([x, z])
    for (const [x, k] of columns) {
      // Slightly off center to avoid aiming along voxel diagonals.
      const [floor, feet, head] = [63.999, 64.5, 65.5].map(y => sight(read, [x + 0.51, y, k + 0.5]))
      if (x === 4 && feet === 'air' && head === 'air') visible.push(z)
      if (!floor || !feet || !head) incomplete = true
      if ((floor && floor !== 'stone') || (feet && feet !== 'air') || (head && head !== 'air')) blocked = true
    }
    return blocked ? 'blocked' : incomplete ? 'unknown' : 'clear'
  })
  const choice = lanes[states.indexOf('clear')]
  return { visible, states, choice, decision: choice != null ? 'clear' : states.includes('unknown') ? 'unknown' : 'blocked' }
}

const scenes = [
  { id: 'original' }, { id: 'extended', end: 12 }, { id: 'shifted', wall: 5 },
  { id: 'unloaded', limit: 3 }, { id: 'center', gaps: [0] },
  { id: 'center-cut', gaps: [0], limit: 5 }
]
for (const kind of ['single', 'far', 'double', 'head', 'hole', 'ledge', 'magma', 'cover', 'adjacent']) {
  for (const s of [-1, 1]) {
    const gaps = kind === 'far' ? [2 * s] : kind === 'double' ? [s, 2 * s] : [s]
    scenes.push({ id: kind + (s < 0 ? '-' : '+'), kind, s, gaps })
  }
}

function fixture({ wall = 4, end = 5, gaps = [], kind, s }, action) {
  const sim = makeSim({ pos: [0.5, 64, 0.5] })
  try {
    sim.floor(-2, -9, 8, 14, 63)
    for (let z = -5; z <= end; z++) {
      if (!gaps.includes(z)) sim.fill(wall, 64, z, wall, 66, z, 'stone')
    }
    if (kind === 'head') sim.set(4, 64, s, 'stone')
    if (kind === 'hole') sim.clear(4, 63, s)
    if (kind === 'ledge') for (const x of [5, 6]) sim.clear(x, 63, s)
    if (kind === 'magma') sim.set(5, 63, s, 'magma_block')
    if (kind === 'cover') sim.fill(2, 64, s, 2, 65, s, 'stone')
    if (kind === 'adjacent') sim.fill(5, 64, s, 5, 66, s, 'stone')
    return action(sim)
  } finally { sim.dispose() }
}

// Independent of sight, column enumeration and the decision. Only controls move the player.
function walk(sim, z) {
  const { bot } = sim
  for (let i = 0; i < 5; i++) sim.tick()
  const start = sim.ticks
  const stops = z ? [[0, z], [6, z], [6, 0]] : [[6, 0]]
  for (const [x, k] of stops) {
    const distance = () => Math.hypot(x + 0.5 - sim.at().x, k + 0.5 - sim.at().z)
    let coast = 0
    for (let i = 0; i < 160 && coast < 10; i++) {
      const forward = !coast && distance() > 0.16
      if (!forward) coast++
      bot.entity.yaw = Math.atan2(sim.at().x - x - 0.5, sim.at().z - k - 0.5)
      bot.setControlState('forward', forward)
      sim.tick()
      const p = sim.at()
      if (p.y < 63.999) return 'fall'
      for (const dx of [-0.3, 0.3]) for (const dz of [-0.3, 0.3]) {
        if (sim.blockName(Math.floor(p.x + dx), 63, Math.floor(p.z + dz)) === 'magma_block') return 'magma'
      }
    }
    if (coast < 10) return 'timeout'
    if (!bot.entity.onGround || distance() > 0.4) return 'stop'
  }
  return sim.ticks - start
}

function trial(scene) {
  const observation = fixture(scene, sim => observe((x, y, z) =>
    x >= scene.limit ? null : sim.bot.blockAt(new Vec3(x, y, z))?.name))
  const verify = z => fixture(scene, sim => walk(sim, z))
  const detour = verify(-7)
  const times = Object.fromEntries(lanes.map(z => [z, verify(z)]))
  const safe = lanes.filter(z => Number.isFinite(times[z]))
  const savings = safe.filter(z => times[z] <= 0.8 * detour)
  return { id: scene.id, ...observation, detour, times, safe, savings }
}

function score(rows) {
  const count = pred => rows.filter(pred).length
  const clear = count(r => r.decision === 'clear')
  const unknown = count(r => r.decision === 'unknown')
  const opportunities = count(r => r.savings.length)
  const chosen = count(r => r.savings.includes(r.choice))
  const unsafe = count(r => r.decision === 'clear' && !r.safe.includes(r.choice))
  const falseBlocked = count(r => r.decision === 'blocked' && r.safe.length)
  const invalid = count(r => !Number.isFinite(r.detour))
  const controls = count(r => ['original', 'extended'].includes(r.id) && r.decision === 'blocked')
  return {
    total: rows.length, invalid, controls, clear, unsafe, falseBlocked, unknown, chosen, opportunities,
    deferredSavings: count(r => r.decision === 'unknown' && r.savings.length),
    visible: count(r => r.visible.length),
    visibleSavings: count(r => r.visible.some(z => r.savings.includes(z))),
    reject: !!(invalid || unsafe || falseBlocked || controls !== 2 || !clear || chosen < 0.9 * clear ||
      unknown > 0.4 * rows.length || !opportunities || chosen < 0.5 * opportunities)
  }
}

if (require.main === module) {
  const rows = scenes.map(trial)
  for (const r of rows) console.log(r.id, r.decision, r.choice ?? '.', r.visible.join(',') || '.', r.detour,
    ...lanes.map(z => r.times[z]), r.states.map(s => s[0]).join(''))
  console.log(score(rows))
}
module.exports = { scenes, sight, observe, trial, score }
