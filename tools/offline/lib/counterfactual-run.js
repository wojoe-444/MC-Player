'use strict'
// #467. The only interventions are changes to the picker's ordered need tests.
// The evaluator supplies the same physics even when a skill isn't requested.
const { decide } = require('../../../brain/autopilot/forward')
const { dueOnRow, digest } = require('./replay-scenario')
const { measure } = require('./replay-oracle')
const { play } = require('./replay-sim')
const { Worker, workerData, parentPort, isMainThread } = require('node:worker_threads')

function policy(arm, player, observed, horizonMs) {
  const steps = structuredClone(player.stepList)
  if (arm === 'continue') return { steps }
  const at = steps.findIndex(s => ['stash', 'iron'].includes(s.id))
  if (arm === 'defer') {
    const s = steps[at]
    const waitFor = s.id === 'stash' ? ['raw_iron', 2] : ['stone_pickaxe', 1]
    s.due = [].concat(s.due, { bagGte: waitFor })
    return { steps, waitFor }
  }
  const mine = arm === 'reroute'
  const source = mine ? observed.mine : observed.stock
  if (!source || source.access?.mode !== 'own' || source.key !== (mine ? 'vein' : 'cache')) return { skip: 'no approved personal source' }
  const { pos: [x, y, z], bag, food } = player.state
  const decision = decide({
    item: 'raw_iron', need: 2, here: { x, y, z }, now: player.at, deadlineMs: horizonMs,
    reserve: { food, torches: bag.torch || 0, freeSlots: 20 },
    [mine ? 'sites' : 'stocks']: [source]
  }, { preflight: () => mine && !bag.stone_pickaxe ? { ok: false, reasons: ['missing-tool'] } : { ok: true } })
  const forecast = decision.next
  if (!forecast || forecast.ask !== 2) return { skip: decision.why, eliminated: decision.eliminated }
  // One attempt only. Retain urgent steps ahead of the original decision slot.
  const skill = mine ? 'revisit' : 'retrieve'
  steps.splice(at, 0, { id: skill, due: [{ everyMs: horizonMs }, { bagLt: ['raw_iron', 2] }] })
  return { steps, skill, forecast, why: decision.why }
}

function score(scenario, symptom, replay, seed, skill) {
  const { horizonMs, steps } = scenario
  // #466 finishes an in-flight step. Never award its effects beyond the deadline.
  const rows = replay.ledger.filter(r => r.t + r.ms <= horizonMs)
  const goal = steps.find(s => s.id === symptom.goal)
  const ctx = goal ? { goalDue: r => dueOnRow(goal, r) } : {}
  const symptomSeen = measure(symptom, rows, ctx).present
  const hit = rows.find(r => !r.failed && r.bag.raw_iron >= 2)
  const end = hit ? hit.t + hit.ms : horizonMs
  const followup = hit ? rows.slice(rows.indexOf(hit) + 1) : []
  const recurred = followup.length ? measure(symptom, followup, ctx).present : null
  const attempts = rows.filter(r => r.t < end)
  return {
    seed, first: rows[0]?.step || null, picked: skill ? attempts.some(r => r.step === skill) : null,
    symptomSeen, recurred, complete: !!hit, timeMs: hit ? end : null,
    failures: attempts.filter(r => r.failed).length, reserveBreach: attempts.some(r => r.food < 6),
    reachedHorizon: replay.notes[0].reachedHorizon, leaks: replay.boundary.leaks.length,
    ledgerDigest: digest(rows), retry: replay.selfReport.retry
  }
}

// play patches Date.now and process.env. A fresh isolate also discards module
// caches, retry holds and contract history, including after a failed run.
function isolated(input) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(__filename, { workerData: input })
    let result
    worker.once('message', value => { result = value })
    worker.once('error', reject)
    worker.once('exit', code => {
      if (code || !result) reject(new Error('counterfactual worker exited without evidence'))
      else resolve(result)
    })
  })
}

if (!isMainThread && workerData?.counterfactual) {
  const { scenario, symptom, seed, canary, maxSteps, skill } = workerData
  play(scenario, { seed, canary, maxSteps }).then(r => parentPort.postMessage(score(scenario, symptom, r, seed, skill)))
}

module.exports = { policy, isolated, score }
