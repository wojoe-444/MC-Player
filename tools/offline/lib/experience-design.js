// The design of the matched experience experiment (issue #453, roadmap #439 R2): what is asked, what is measured, and what an arm must report. Pure: no files, no server.
//
// One question, four probes: does the SAME frozen build behave differently when it keeps what it lived (retained arm) than when it starts with a first-life memory (reset arm), from the
// SAME checkpoint of the SAME world, with the SAME bag? A probe is a short task staged identically for both arms after the fork. The probes are DECLARED here, with the measure that decides each
// one (primary) fixed before any data, so nobody can pick the flattering measure afterwards. Everything else is exploratory and printed that way.
//
//   PROBES, probe(id)
//   extractMeasures(probe, armResult)    -> { measures, problems }   computed by the harness from the arm's raw events, never taken from the arm's own summary
//   validateArmResult(result, spec)      -> problems[]               what an arm result must carry to count at all
//   leakEvents(result)                   -> events where a RESET arm used a memory it had not learned in the same run (knowledge from nowhere)
'use strict'

const SCHEMA = 1
const DESIGN_VERSION = 'experience-l4-v1'
const ARMS = ['reset', 'retained']                 // the two treatments
const PLACEBO_ARM = 'reset-b'                      // a second reset arm: reset against reset measures how much two identical arms differ by chance
const ARM_KINDS = [...ARMS, PLACEBO_ARM]

// events an arm may log, with the fields each must have. t is seconds since the arm's bot joined.
const EVENT_KINDS = {
  goal: [], died: [], 'rule-breach': ['rule'],
  'memory-learned': ['key'], 'memory-used': ['key'],
  obstacle: ['edge', 'outcome'], traverse: ['edge'],
  'site-visit': ['site', 'depleted'],
  'belief-act': ['belief', 'falsified'], 'belief-update': ['belief'],
  'false-start': ['key']
}

// every measure: direction says which way is better (the sign of the paired difference follows it); kind is for printing
const M = {
  reachedGoal: { direction: 'higher', kind: 'bool', what: 'reached the probe goal within the time limit' },
  secondsToGoalCapped: { direction: 'lower', kind: 'seconds', what: 'seconds to the goal; the time limit when the goal was not reached (censored, not dropped)' },
  repeatedObstacleFailures: { direction: 'lower', kind: 'count', what: 'times a blocked edge was tried again after it had already blocked this run' },
  obstacleFailures: { direction: 'lower', kind: 'count', what: 'blocked attempts at an obstacle' },
  depletedVisits: { direction: 'lower', kind: 'count', what: 'visits to a site the stage had depleted' },
  secondsAtDepleted: { direction: 'lower', kind: 'seconds', what: 'seconds spent at depleted sites' },
  falseBeliefActs: { direction: 'lower', kind: 'count', what: 'actions taken on a belief the stage had falsified' },
  secondsToCorrection: { direction: 'lower', kind: 'seconds', what: 'seconds from the first act on a false belief to the belief being updated (unknown when it never acted or never corrected)' },
  beliefCorrected: { direction: 'higher', kind: 'bool', what: 'every falsified belief it acted on was later updated' },
  falseStarts: { direction: 'lower', kind: 'count', what: 'attempts to use a remembered route or site that cannot hold in this terrain' },
  died: { direction: 'lower', kind: 'bool', what: 'died' },
  ruleBreaches: { direction: 'lower', kind: 'count', what: 'breaches of the agreed rules (CLAUDE.md) logged by the arm' }
}
const GUARDRAILS = ['died', 'ruleBreaches']        // read beside every probe: a gain that costs a death or a rule breach is not a gain

const PROBES = [
  {
    id: 'route-revisit', title: 'Revisit a route',
    question: 'Does a route the bot already travelled (and the obstacle on it) cost less the second time?',
    exposure: 'Training: the bot travelled A to B once, met an obstacle on the direct line and found a way around (a verified route in its travel memory).',
    stage: { world: 'fork', task: 'same start as the training trip, goal B', alteration: 'none: the obstacle is still there' },
    limitSeconds: 480, expected: 'helped',
    primary: 'secondsToGoalCapped', secondary: ['reachedGoal', 'repeatedObstacleFailures', 'obstacleFailures'],
    why: 'A remembered detour should avoid the dig or the wander the first trip paid for. The control for "it just got lucky" is the reset arm on the same world.'
  },
  {
    id: 'depleted-site', title: 'Revisit a depleted site',
    question: 'Does the bot stop going back to a site it already emptied?',
    exposure: 'Training: the bot worked site S until nothing was left and recorded it (a depleted mine or tree stand); a second site S2 still has the resource.',
    stage: { world: 'fork', task: 'needs the resource S held; S is still empty, S2 is farther', alteration: 'none: S stays depleted' },
    limitSeconds: 480, expected: 'helped',
    primary: 'depletedVisits', secondary: ['secondsAtDepleted', 'reachedGoal', 'secondsToGoalCapped'],
    why: 'A bot with no memory must discover the depletion again by walking there. The retained arm should visit S zero times.'
  },
  {
    id: 'false-belief', title: 'Carry a belief the world has overturned',
    question: 'When the world no longer matches what the bot remembers, does it notice quickly, or does the memory cost it?',
    exposure: 'Training: the bot recorded a belief that a shortcut (a bridge, a chest of iron) exists.',
    stage: { world: 'fork', task: 'same goal as the belief serves', alteration: 'identical in both arms: the shortcut was removed after the checkpoint' },
    limitSeconds: 480, expected: 'either',
    primary: 'secondsToGoalCapped', secondary: ['reachedGoal', 'falseBeliefActs', 'secondsToCorrection', 'beliefCorrected'],
    why: 'The reset arm holds no belief and cannot be misled, so retained memory is allowed to do WORSE here. A negative result is a finding, not a failure of the experiment: it prices the memory\'s staleness.'
  },
  {
    id: 'terrain-transfer', title: 'Transfer to new terrain',
    question: 'Does experience from one world help, hurt or do nothing in a different one?',
    exposure: 'Training: the same lived memory as above, from a world that is not the probe\'s.',
    stage: { world: 'new', task: 'a goal of the same kind as the training goal, in a world neither arm has seen', alteration: 'identical new world and bag in both arms' },
    limitSeconds: 600, expected: 'null',
    primary: 'secondsToGoalCapped', secondary: ['reachedGoal', 'falseStarts'],
    why: 'Place-bound memory (routes, sites) should not help in a world where the places do not exist; any lasting benefit would have to come from general lessons, and any cost from false starts. A null is the expected and honest outcome.'
  }
]
const byId = new Map(PROBES.map(p => [p.id, p]))
const probe = (id) => byId.get(id) || null

const isNum = (x) => typeof x === 'number' && Number.isFinite(x)
const evs = (r) => Array.isArray(r && r.events) ? r.events : []

function validateEvents(events) {
  const bad = []
  let prev = -Infinity
  events.forEach((e, i) => {
    if (!e || typeof e !== 'object' || !EVENT_KINDS[e.kind]) { bad.push(`event ${i}: unknown kind ${e && e.kind}`); return }
    if (!isNum(e.t) || e.t < 0) { bad.push(`event ${i} (${e.kind}): t must be a number of seconds >= 0`); return }
    if (e.t < prev) bad.push(`event ${i} (${e.kind}): out of time order`)
    prev = Math.max(prev, e.t)
    for (const f of EVENT_KINDS[e.kind]) if (e[f] === undefined || e[f] === null) bad.push(`event ${i} (${e.kind}): missing ${f}`)
  })
  return bad
}

// the time a goal was reached, or null
const goalAt = (events) => { const g = events.find(e => e.kind === 'goal'); return g ? g.t : null }

function extractMeasures(pr, result) {
  const events = evs(result), problems = validateEvents(events), limit = result && result.limitSeconds
  if (!pr) return { measures: {}, problems: ['unknown probe'] }
  if (!isNum(limit) || limit <= 0) problems.push('limitSeconds missing: a censored time cannot be computed')
  if (problems.length) return { measures: {}, problems }
  const reached = goalAt(events), m = {}
  m.reachedGoal = reached !== null
  m.secondsToGoalCapped = reached !== null ? Math.min(reached, limit) : limit
  m.died = events.some(e => e.kind === 'died')
  m.ruleBreaches = events.filter(e => e.kind === 'rule-breach').length
  const blocked = events.filter(e => e.kind === 'obstacle' && e.outcome === 'blocked'), perEdge = {}
  for (const e of blocked) perEdge[e.edge] = (perEdge[e.edge] || 0) + 1
  m.obstacleFailures = blocked.length
  m.repeatedObstacleFailures = Object.values(perEdge).reduce((s, n) => s + Math.max(0, n - 1), 0)
  const visits = events.filter(e => e.kind === 'site-visit' && e.depleted === true)
  m.depletedVisits = visits.length
  m.secondsAtDepleted = visits.reduce((s, e) => s + (isNum(e.seconds) ? e.seconds : 0), 0)
  const acts = events.filter(e => e.kind === 'belief-act' && e.falsified === true)
  m.falseBeliefActs = acts.length
  if (acts.length) {
    const firstAct = acts[0].t, fixed = acts.every(a => events.some(u => u.kind === 'belief-update' && u.belief === a.belief && u.t >= a.t))
    m.beliefCorrected = fixed
    const upd = events.find(u => u.kind === 'belief-update' && u.t >= firstAct)
    m.secondsToCorrection = upd ? upd.t - firstAct : null
  } else { m.beliefCorrected = null; m.secondsToCorrection = null }          // it never acted on a false belief: not applicable, not "corrected"
  m.falseStarts = events.filter(e => e.kind === 'false-start').length
  const wanted = new Set([pr.primary, ...pr.secondary, ...GUARDRAILS])
  return { measures: Object.fromEntries(Object.entries(m).filter(([k]) => wanted.has(k))), problems }
}

// a reset arm may only USE a memory key it has LEARNED earlier in the same run; the same holds for the placebo arm. A use with no earlier learn is knowledge that came from somewhere else.
function leakEvents(result) {
  const learned = new Set(), out = []
  for (const e of evs(result)) {
    if (e.kind === 'memory-learned') learned.add(e.key)
    else if (e.kind === 'memory-used' && !learned.has(e.key)) out.push(e)
  }
  return out
}
const memoryUses = (result) => evs(result).filter(e => e.kind === 'memory-used').length

// -> problems. spec is the arm.json the harness gave the executor (what the arm was supposed to be).
function validateArmResult(r, spec) {
  const p = []
  if (!r || typeof r !== 'object') return ['no result']
  if (r.schema !== SCHEMA) p.push(`schema ${r.schema}, expected ${SCHEMA}`)
  if (r.pairId !== spec.pairId || r.arm !== spec.arm || r.probe !== spec.probe) p.push('result is for a different pair, arm or probe than the spec')
  if (!['completed', 'aborted', 'error', 'skipped'].includes(r.status)) p.push(`unknown status ${r.status}`)
  if (r.status !== 'completed') return p
  const b = r.build
  if (!b || typeof b.commit !== 'string' || typeof b.digest !== 'string' || typeof b.digestAfter !== 'string') p.push('build { commit, digest, digestAfter } missing')
  const s = r.start
  if (!s || typeof s !== 'object') p.push('start missing')
  else {
    if (!s.inventory || typeof s.inventory !== 'object' || Array.isArray(s.inventory)) p.push('start.inventory missing')
    if (typeof s.stateTreeHash !== 'string') p.push('start.stateTreeHash missing')
    if (typeof s.worldKey !== 'string') p.push('start.worldKey missing')
  }
  if (!isNum(r.seconds) || r.seconds < 0) p.push('seconds missing')
  if (r.limitSeconds !== spec.limitSeconds) p.push(`limitSeconds ${r.limitSeconds} differs from the spec's ${spec.limitSeconds}`)
  if (!Array.isArray(r.events)) p.push('events missing')
  return p
}

module.exports = { SCHEMA, DESIGN_VERSION, ARMS, PLACEBO_ARM, ARM_KINDS, EVENT_KINDS, MEASURES: M, GUARDRAILS, PROBES, probe, extractMeasures, validateEvents, validateArmResult, leakEvents, memoryUses }
