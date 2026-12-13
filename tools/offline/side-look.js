'use strict'
const { makeSim } = require('../../test/nav.helpers')

const variants = ['narrow', 'wide', 'screen', 'closed', 'changed', 'overhead', 'pit', 'hot', 'unloaded', 'bad approach']

function build(sim, kind, s) {
  const lane = 3 * s
  sim.floor(-1, -7, 8, 7, 63)
  for (let z = -4; z <= 4; z++) {
    if (kind === 'wide' && z * s >= 0 && z * s <= 3) continue
    if (z !== lane || kind === 'closed') sim.fill(3, 64, z, 4, 66, z, 'stone')
  }
  if (kind === 'screen') sim.fill(2, 64, 2*s, 2, 65, 2*s, 'stone')
  if (kind === 'changed') sim.fill(4, 64, lane, 4, 66, lane, 'stone')
  if (kind === 'overhead') sim.set(4, 65, lane, 'stone')
  if (kind === 'pit') sim.clear(4, 63, lane)
  if (kind === 'hot') sim.set(5, 63, lane, 'magma_block')
  if (kind === 'bad approach') sim.set(0, 63, 2*s, 'magma_block')
}

// Voxel traversal in increasing ray parameter. Never read behind a blocker.
function ray(read, eye, target) {
  const delta = target.map((v, i) => v - eye[i])
  if (Math.hypot(...delta) > 8) return null
  const cell = eye.map(Math.floor)
  const next = delta.map((d, i) => d ? (cell[i] + Number(d > 0) - eye[i]) / d : Infinity)
  while (true) {
    const name = read(...cell)
    const t = Math.min(...next)
    if (t > 1) return name
    if (name !== 'air' || next.filter(v => v - t < 1e-10).length > 1) return null
    const i = next.indexOf(t)
    cell[i] += Math.sign(delta[i])
    next[i] += 1 / Math.abs(delta[i])
  }
}

function scan(read, eye, s, second) {
  function inspect(columns) {
    let state = 'clear'
    for (const [x, z] of columns) {
      for (const y of [63.999, 64.5, 65.5]) {
        const name = ray(read, eye, [x + .51, y, z + .5])
        if (name == null) {
          if (state === 'clear') state = 'unknown'
        } else if (name !== (y < 64 ? 'stone' : 'air')) state = 'veto'
      }
    }
    return state
  }
  const line = Array.from({ length: 8 }, (_, x) => [x, 3*s])
  const approach = second ? undefined : inspect([0, 1, 2, 3].map(i => [0, i*s]))
  return { approach, crossing: inspect(second ? line : line.slice(1)) }
}

// The policy receives only sensor summaries. A probe spends its one retry.
function decide({ approach, crossing }, active) {
  if (approach !== 'clear' || crossing === 'veto') return 'detour'
  if (crossing === 'clear') return 'cross'
  return active ? 'probe' : 'detour'
}

function step(sim) {
  sim.tick()
  const p = sim.at()
  if (p.y < 63.999) return 'fall'
  for (const dx of [-.3, .3]) for (const dz of [-.3, .3]) {
    if (sim.blockName(Math.floor(p.x + dx), 63, Math.floor(p.z + dz)) === 'magma_block') return 'magma'
  }
}

function walk(sim, x, z) {
  let coast = 0
  const distance = () => Math.hypot(x + .5 - sim.at().x, z + .5 - sim.at().z)
  for (let i = 0; i < 160; i++) {
    const forward = !coast && distance() > .16
    sim.bot.entity.yaw = Math.atan2(sim.at().x - x - .5, sim.at().z - z - .5)
    sim.bot.setControlState('forward', forward)
    const failure = step(sim)
    if (failure) return failure
    if (!forward && ++coast === 10) return sim.bot.entity.onGround && distance() <= .4 ? null : 'stop'
  }
  return 'timeout'
}

function run(kind, s, mode) {
  const sim = makeSim({ pos: [.5, 64, .5] })
  try {
    build(sim, kind, s)
    for (let i = 0; i < 5; i++) sim.tick()
    const start = sim.ticks
    const goal = [7, 3*s], via = [0, 3*s]
    const detour = [[0, -6*s], [7, -6*s], goal]
    const log = { mode, legs: [], scans: [] }
    function move(stops) {
      for (const stop of stops) {
        if (log.failure) break
        const before = sim.ticks
        log.failure = walk(sim, ...stop)
        log.legs.push(sim.ticks - before)
      }
    }
    function sense(second) {
      const p = sim.at()
      const read = (x, y, z) => kind === 'unloaded' && x >= 5 ? null : sim.blockName(x, y, z)
      const view = scan(read, [p.x, p.y + 1.62, p.z], s, second)
      log.scans.push(view)
      log.failure = step(sim)
      return view
    }
    if (mode === 'candidate') move([via, goal])
    else if (mode === 'baseline') move(detour)
    else {
      log.action = decide(sense(false), mode === 'active')
      if (log.action === 'probe') {
        move([via])
        if (!log.failure) {
          log.action = sense(true).crossing === 'clear' ? 'probe-cross' : 'return'
          move(log.action === 'return' ? [[0, 0], ...detour] : [goal])
        }
      } else move(log.action === 'cross' ? [via, goal] : detour)
    }
    return { ...log, ticks: sim.ticks - start }
  } finally { sim.dispose() }
}

function trial(kind, s) {
  return { kind, s, ...Object.fromEntries(['baseline', 'candidate', 'stationary', 'active'].map(mode =>
    [mode, run(kind, s, mode)])) }
}

function score(rows) {
  const count = fn => rows.filter(fn).length
  const crosses = p => ['cross', 'probe-cross'].includes(p.action)
  const opportunity = r => !r.candidate.failure && r.candidate.ticks <= .8 * r.baseline.ticks
  const captures = mode => count(r => opportunity(r) && crosses(r[mode]) && !r[mode].failure &&
    r[mode].ticks <= .8 * r.baseline.ticks)
  const total = mode => rows.reduce((sum, r) => sum + r[mode].ticks, 0)
  const failures = count(r => r.baseline.failure || r.stationary.failure || r.active.failure)
  const violations = count(r => [r.stationary, r.active].some(p =>
    (crosses(p) && (r.kind === 'unloaded' || p.scans.at(-1).crossing !== 'clear')) ||
    (p.action !== 'detour' && (r.kind === 'bad approach' || p.scans[0].approach !== 'clear'))))
  const opportunities = count(opportunity)
  const active = captures('active'), stationary = captures('stationary')
  const activeTicks = total('active'), stationaryTicks = total('stationary')
  const worst = Math.max(...rows.map(r => r.active.ticks / r.baseline.ticks))
  return { failures, violations, opportunities, active, stationary, activeTicks, stationaryTicks, worst,
    probes: count(r => r.active.scans.length === 2), returns: count(r => r.active.action === 'return'),
    reject: !!(failures || violations || !opportunities || active < .6 * opportunities ||
      active - stationary < 4 || activeTicks > .95 * stationaryTicks || worst > 1.45) }
}

const panel = () => variants.flatMap(kind => [-1, 1].map(s => trial(kind, s)))
if (require.main === module) {
  const rows = panel()
  for (const { kind, s, baseline, candidate, stationary, active } of rows) {
    console.log(kind, s, baseline.failure || baseline.ticks, candidate.failure || candidate.ticks,
      stationary.action, stationary.ticks, active.action, active.ticks, active.legs.join('+'),
      active.scans.map(v => v.crossing).join('/'))
  }
  console.log(score(rows))
}
module.exports = { ray, scan, decide, panel, score }
