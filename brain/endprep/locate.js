// brain/endprep/locate: find the stronghold the way a player does, by throwing eyes of ender and crossing their bearings (issue #742, CIV-32).
// Pure logic over an `io` (brain/endprep/index.js builds it from the body skills and nav):
//   io.here() -> [x, y, z]       io.count(item)       io.checkpoint()
//   io.throwEye() -> { samples: [[x, y, z], ...] (the eye's flight), outcome: 'picked' | 'left' | 'shattered' } or { error }
//   io.walkTo(pos, { label, near }) -> { ok, err }      plain walking only: nothing is dug or placed on the way
// One throw gives a ray (where the eye left from, the way it flew). Two rays from stands a baseline apart cross near the stronghold; more rays
// are solved together (least squares) and each new stand is closer, so the estimate tightens. An eye whose flight is short came down next to
// its target: the stronghold is right here. Eyes come from the bot's own bag; each throw records whether the eye was picked up again,
// left on the ground (out of reach) or shattered.
'use strict'

const DEFAULTS = { baseline: 160, maxThrows: 6, goalUncertainty: 48 }
// an eye that flies less than this far horizontally stopped at its target, which is then within about NEAR_UNCERTAINTY blocks
const NEAR_FLIGHT = 6
const NEAR_UNCERTAINTY = 8
// a measured bearing is trusted to 1 degree; rays closer to parallel than 2 degrees do not cross usefully
const BEARING_ERROR = Math.PI / 180
const MIN_CROSSING = 2 * Math.PI / 180

const horizontal = (from, to) => Math.hypot(to[0] - from[0], to[2] - from[2])
const round = (value) => Math.round(value)

// the ray of one throw: origin (the first sample), unit direction on the ground, and how far the eye flew
function rayOf(samples) {
  if (!Array.isArray(samples) || samples.length < 2) return null
  const first = samples[0], last = samples[samples.length - 1]
  const flight = horizontal(first, last)
  if (!(flight > 0)) return { origin: first, flight: 0, near: true, point: last }
  const direction = [(last[0] - first[0]) / flight, (last[2] - first[2]) / flight]
  return { origin: first, direction, flight, near: flight < NEAR_FLIGHT, point: last }
}

const crossingAngle = (rayA, rayB) => Math.acos(Math.min(1, Math.abs(rayA.direction[0] * rayB.direction[0] + rayA.direction[1] * rayB.direction[1])))

// least-squares crossing point of the rays on the ground -> { x, z, uncertainty, distance, crossing } or { error }
function intersect(rays) {
  const usable = rays.filter(ray => ray && ray.direction)
  if (usable.length < 2) return { error: 'needs two throws from different stands' }
  let crossing = 0
  for (let first = 0; first < usable.length; first++) for (let second = first + 1; second < usable.length; second++) crossing = Math.max(crossing, crossingAngle(usable[first], usable[second]))
  if (crossing < MIN_CROSSING) return { error: 'the bearings are almost parallel: the stands were too close together', crossing }
  let sumXX = 0, sumXZ = 0, sumZZ = 0, sumX = 0, sumZ = 0
  for (const ray of usable) {
    const normal = [-ray.direction[1], ray.direction[0]]
    const offset = normal[0] * ray.origin[0] + normal[1] * ray.origin[2]
    sumXX += normal[0] * normal[0]; sumXZ += normal[0] * normal[1]; sumZZ += normal[1] * normal[1]
    sumX += normal[0] * offset; sumZ += normal[1] * offset
  }
  const determinant = sumXX * sumZZ - sumXZ * sumXZ
  if (Math.abs(determinant) < 1e-9) return { error: 'the bearings do not cross', crossing }
  const crossX = (sumX * sumZZ - sumZ * sumXZ) / determinant, crossZ = (sumXX * sumZ - sumXZ * sumX) / determinant
  let residual = 0
  const distances = []
  for (const ray of usable) {
    const along = (crossX - ray.origin[0]) * ray.direction[0] + (crossZ - ray.origin[2]) * ray.direction[1]
    if (along <= 0) return { error: 'the bearings cross behind a stand: a throw was misread', crossing }
    const across = (crossX - ray.origin[0]) * -ray.direction[1] + (crossZ - ray.origin[2]) * ray.direction[0]
    residual += across * across
    distances.push(Math.hypot(crossX - ray.origin[0], crossZ - ray.origin[2]))
  }
  // the best-conditioned pair bounds the error: a bearing off by BEARING_ERROR moves the crossing by about distance * error / sin(angle)
  let pairError = Infinity
  for (let first = 0; first < usable.length; first++) for (let second = first + 1; second < usable.length; second++) {
    const angle = crossingAngle(usable[first], usable[second])
    if (angle >= MIN_CROSSING) pairError = Math.min(pairError, Math.max(distances[first], distances[second]) * BEARING_ERROR / Math.sin(angle))
  }
  const uncertainty = pairError + Math.sqrt(residual / usable.length)
  return { x: crossX, z: crossZ, uncertainty, distance: distances[distances.length - 1], crossing }
}

// the next stand: beside the only ray (a baseline to its left or right), or halfway to the estimate and off its line so the next bearing crosses
function nextStand(here, rays, estimate, cfg, side) {
  const last = rays[rays.length - 1]
  if (!estimate) {
    const left = [-last.direction[1] * side, last.direction[0] * side]
    return [round(last.origin[0] + left[0] * cfg.baseline), here[1], round(last.origin[2] + left[1] * cfg.baseline)]
  }
  const toward = [estimate.x - here[0], estimate.z - here[2]]
  const length = Math.hypot(toward[0], toward[1]) || 1
  const unit = [toward[0] / length, toward[1] / length]
  const sideways = Math.min(cfg.baseline / 2, length / 3) * side
  return [round(here[0] + toward[0] / 2 - unit[1] * sideways), here[1], round(here[2] + toward[1] / 2 + unit[0] * sideways)]
}

function normalizeLocate(config = {}) {
  const pick = (key, min) => Math.max(min, Math.floor(Number(config[key]) || DEFAULTS[key]))
  return { baseline: pick('baseline', 16), maxThrows: pick('maxThrows', 2), goalUncertainty: pick('goalUncertainty', 8) }
}

// st: persisted, updated in place: { throws: [{ at, samples, outcome, flight }], estimate, status, why }
async function runLocate(io, config, st, { save = () => {}, log = () => {} } = {}) {
  const cfg = normalizeLocate(config)
  st.throws = st.throws || []
  const eyes = () => ({ thrown: st.throws.length, picked: st.throws.filter(entry => entry.outcome === 'picked').length,
    left: st.throws.filter(entry => entry.outcome === 'left').length, shattered: st.throws.filter(entry => entry.outcome === 'shattered').length })
  const finish = (status, why, estimate = st.estimate || null) => {
    st.status = status; st.why = why; st.estimate = estimate; save()
    return { status, why, estimate, eyes: eyes(), throws: st.throws.length }
  }
  const rays = () => st.throws.map(entry => rayOf(entry.samples)).filter(ray => ray && ray.direction)
  let side = 1
  while (st.throws.length < cfg.maxThrows) {
    io.checkpoint()
    if (io.count('ender_eye') < 1) return finish('no-eyes', `no ender eye left in my bag after ${st.throws.length} throws`)
    const at = io.here()
    const thrown = await io.throwEye()
    if (!thrown || thrown.error) return finish('failed', `the throw did not work: ${thrown ? thrown.error : 'no answer'}`)
    const ray = rayOf(thrown.samples)
    st.throws.push({ at, samples: thrown.samples, outcome: thrown.outcome || 'shattered', flight: ray ? Math.round(ray.flight * 10) / 10 : null })
    save()
    log(`throw ${st.throws.length} at ${at.join(' ')}: ${ray ? `flew ${ray.flight.toFixed(1)}` : 'no flight seen'}, ${thrown.outcome}`)
    if (ray && ray.near) return finish('located', 'the eye came down next to me: the stronghold is right below',
      { x: round(ray.point[0]), z: round(ray.point[2]), uncertainty: NEAR_UNCERTAINTY, distance: round(horizontal(at, ray.point)) })
    const all = rays()
    const crossed = all.length >= 2 ? intersect(all) : null
    const estimate = crossed && !crossed.error ? { x: round(crossed.x), z: round(crossed.z), uncertainty: Math.ceil(crossed.uncertainty), distance: round(crossed.distance) } : null
    if (estimate) {
      st.estimate = estimate; save()
      if (estimate.uncertainty <= cfg.goalUncertainty) return finish('located', `${all.length} bearings cross within ${estimate.uncertainty} blocks`, estimate)
    }
    if (st.throws.length >= cfg.maxThrows) break
    if (!all.length) continue
    const here = io.here()
    let stand = nextStand(here, all, estimate, cfg, side)
    let walked = await io.walkTo(stand, { label: 'next throwing stand', near: 3 })
    if (!walked.ok) {
      side = -side
      stand = nextStand(here, all, estimate, cfg, side)
      walked = await io.walkTo(stand, { label: 'next throwing stand', near: 3 })
    }
    if (!walked.ok) return finish('unreachable', `could not walk to a throwing stand (${walked.err || 'no path'})`)
  }
  return st.estimate ? finish('uncertain', `${st.throws.length} throws leave the stronghold within ${st.estimate.uncertainty} blocks of ${st.estimate.x} ${st.estimate.z}`)
    : finish('uncertain', `${st.throws.length} throws did not cross`)
}

module.exports = { runLocate, rayOf, intersect, nextStand, normalizeLocate, DEFAULTS, NEAR_FLIGHT, BEARING_ERROR }
