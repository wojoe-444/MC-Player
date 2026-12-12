'use strict'
// Opt-in, synthetic only. No paths, revisions, policies or commands from argv.
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const orders = require('../../reviewer/lib/orders')
const fixer = require('../../reviewer/lib/fixer')
const { sandboxVerdict } = require('../deployer')
const { fixture } = require('./counterfactual')
const { compare } = require('./lib/counterfactual')
const { pin, digest } = require('./lib/repair-gate')
const { repository, regression, file, test, trials, suite } = require('./lib/repair-fixture')

async function reproduce(baseline, ironTarget) {
  // Capture redacts long opaque strings. Resolve the synthetic snapshot's
  // abbreviation against the exact revision we just created in our empty repo.
  const revision = baseline.slice(0, 12)
  const { capture, observations } = fixture('repeat-failure', { revision, ironTarget })
  if (capture.player.commit !== revision) throw Error('wrong snapshot')
  capture.player.commit = capture.header.commit = baseline
  capture.id = digest({ player: capture.player, physics: capture.oracle.physics, observations })
  return compare(capture, observations, { seeds: [11, 12, 13] })
}

function openOrder(dir, failure) {
  const { runs, failedRuns, wastedMs } = failure.captured.observed
  const iron = { runs, fail: failedRuns, ok: runs - failedRuns, minutes: wastedMs / 60000,
    stalledMin: 0, timeout: 0, other: 0, alarms: 0 }
  const cands = orders.candidates({ rollup: { steps: { iron } },
    snapshots: [{ id: failure.id, step: 'iron', at: 1 }] })
  orders.sync(dir, { bot: 'fixture', cands, now: 0, decided: {
    'step-iron': { isBug: true, title: 'Iron retries without a pickaxe', suggestion: 'Try the personal cache' }
  } })
  return fixer.pick(orders.list(dir))
}

async function exercise() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-repair-'))
  try {
    const repo = repository(root)
    const plan = trials()
    const planDigest = digest(plan)
    const clean = await reproduce(repo.baseline, 2)
    const recurring = await reproduce(repo.baseline, 32)
    const results = []
    const boxes = new Map()
    for (const name of ['recurrence', 'unknown', 'learning', 'missing', 'ambiguous', 'worse', 'breach', 'mismatch', 'better']) {
      const failure = structuredClone(name === 'recurrence' ? recurring : clean)
      if (name === 'unknown') {
        const arm = failure.counterfactual.ranked.find(a => a.arm === 'substitute')
        arm.runs[0].recurred = null
        arm.postMilestone = { observed: 2, recurrences: 0, unknown: 1 }
      }
      const dir = path.join(root, name)
      const order = openOrder(dir, failure)
      const policy = ['worse', 'ambiguous', 'breach'].includes(name) ? name : 'better'
      if (!boxes.has(policy)) boxes.set(policy, repo.propose(policy))
      const box = boxes.get(policy)
      box.restore()
      const learning = name === 'learning'
      const binding = { order: order.key, bot: 'fixture', snapshot: order.snapshots[0], failureId: failure.id, checkpoint: failure.counterfactual.checkpoint,
        arm: 'substitute', kind: learning ? 'learning' : 'source', memory: learning ? 'retained' : 'reset',
        file, test, planDigest, baseline: box.baseline, candidate: learning ? box.baseline : box.candidate }
      const evidence = { binding, failure, plan }
      let clock = 0
      const record = stage => orders.recordExperiment(dir, order.key, stage, evidence, ++clock)
      record('proposal')
      const cache = new Map()
      function read(rev) {
        if (!cache.has(rev)) cache.set(rev, repo.read(rev))
        return cache.get(rev)
      }
      evidence.test = fixer.checkExperiment(order, binding, failure, revision =>
        ({ revision, test, outcome: regression(read(revision)) }))
      record('independent-test')
      if (!evidence.test.ok) {
        evidence.decision = { verdict: learning ? 'learning-only' : 'review', promote: false, why: evidence.test.why }
      } else {
        evidence.baseline = suite(plan, binding.baseline, read(binding.baseline))
        evidence.candidate = suite(plan, binding.candidate, read(binding.candidate))
        if (name === 'missing') evidence.candidate.runs.pop()
        const pins = pin(evidence)
        evidence.pins = { ...pins }
        if (name === 'mismatch') evidence.candidate.runs[0].commit = binding.baseline
        evidence.decision = sandboxVerdict(box, pins, evidence)
      }
      evidence.active = box.current()
      const finished = record('verdict')
      results.push({ name, evidence, order: finished, ledger: orders.readLedger(dir) })
    }
    return { synthetic: true, version: 1, paidCalls: 0, node: process.version, results }
  } finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }) }
}

if (require.main === module) exercise().then(r => console.log(JSON.stringify(r, null, 2)))
  .catch(e => { console.error(e); process.exitCode = 1 })
module.exports = { exercise }
