'use strict'
// Optional E1 sensitivity sweep. Change only the player draws, retaining
// every development seed, recovery time, threshold and restart cadence.
const assert = require('node:assert/strict')
const L = require('./retry-validation.lib')
const { MIN, HOUR } = L

async function main() {
  let runs = 0, restarts = 0
  for (let i = 0; i < 8; i++) {
    for (const returnAt of [3 * HOUR, 5 * HOUR, 7 * HOUR + 20 * MIN]) {
      const goneAt = returnAt + 30 * MIN, horizonMs = goneAt + 4 * HOUR
      const scores = []
      for (const { id, seed } of L.SEEDS) {
        const label = `draw=${i / 8} returnMin=${returnAt / MIN} ${id}`
        const w = L.world({ churn: 'new-kinds', returnHow: 'bag', returnAt, goneAt })
        const r = await L.play('repaired', w, { seed, playerRandom: () => i / 8, restartEveryMs: 7 * MIN, horizonMs })
        assert.ok(r.reachedHorizon && !r.leaks && r.restarts > 0, label)
        const gift = r.ledger.find(x => x.step === 'gift' && x.gained[w.progress] > 0)
        assert.ok(gift, label)
        const latency = L.recovery(r.ledger, w.target, w.progress, gift.t)
        const before = L.worstWindow(r.ledger, w.target, w.progress, HOUR, returnAt)
        const after = L.worstWindow(r.ledger, w.target, w.progress, goneAt + HOUR, horizonMs)
        assert.ok(latency != null && latency <= 10 * MIN && before <= 2 && after <= 2,
          `${label} latencyMs=${latency} before=${before} after=${after}`)
        scores.push(after)
        runs++
        restarts += r.restarts
      }
      console.log({ draw: i / 8, returnMin: returnAt / MIN, scores, runs, restarts })
    }
  }
}
main().catch(e => { console.error(e); process.exitCode = 1 })
