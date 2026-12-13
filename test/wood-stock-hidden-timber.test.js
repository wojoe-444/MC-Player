'use strict'
// Review counterexample for #699 (skip fallback walks to refused tree groups).
// Layout: the bot works 20 blocks west of home. A tree inside a no-dig circle
// stands 35 blocks further west. It is the only fallback candidate: loaded,
// within 64 of home, and visible. The only harvestable trunk is 35 blocks past
// it, 85 from home, and 65 from the bot. S.seen caps sight at 40 blocks, so
// the first scan cannot see it. Nothing has remembered it yet.
// Before #699 the fallback walk to the protected tree revealed that trunk
// and wood-stock cut it. With #699 the run fails without a walk.
// See docs/experiments/2026-12-13-wood-stock-protection-review.md.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs'), path = require('node:path'), os = require('node:os')
const { setup, buildOak } = require('./wood-stock-hidden-timber.helpers')

async function stockRun(t, { pre699 }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hidden-timber-'))
  const prior = process.env.BOT_REGISTRY
  process.env.BOT_REGISTRY = path.join(dir, 'registry.json')
  t.after(() => {
    if (prior === undefined) delete process.env.BOT_REGISTRY
    else process.env.BOT_REGISTRY = prior
    fs.rmSync(dir, { recursive: true, force: true })
  })
  fs.writeFileSync(path.join(dir, 'zone.json'), JSON.stringify({ noDig: [{ x: -55, z: 0, r: 4 }] }))
  const { S, sim, bot, api, walks, run } = await setup(t, {
    wide: true,
    pos: [-20.5, 64, 0.5],
    build(s) { buildOak(s, -55, 0, 5); buildOak(s, -85, 10, 5) }
  })
  api.statePath = f => path.join(dir, f)
  api.profile = { get: () => ({ role: 'assistant', steps: ['wood-stock'] }) }
  bot.time.timeOfDay = 6000
  for (const name of ['bread', 'torch', 'cobblestone']) sim.give(name, 32)
  sim.give('stone_axe')
  // The parent (286f004) differs only by not passing onProtected
  // (checked against an extracted copy of 286f004: same walks and yield).
  if (pre699) { const chop = S.chopTree; S.chopTree = (w, o = {}) => chop(w, { ...o, onProtected: undefined }) }
  const G = require('../brain/autopilot/goals')(S, {}, api, api.log)
  t.after(() => G.dispose())
  G.state.home = [0, 64, 0]
  require('../brain/autopilot/plan')(G, S, {}, api, api.log)
  const res = await run(async () => {
    const job = G.pick()
    assert.equal(job?.id, 'wood-stock')
    return job.run()
  }, 20000)
  for (let y = 64; y <= 68; y++) assert.equal(sim.blockName(-55, y, 0), 'oak_log', 'protected tree stands')
  t.diagnostic(JSON.stringify({ ok: res.val, logs: S.logs(), walks: walks.length, distXZ: +res.distXZ.toFixed(1), why: G.stepWhy }))
  return { ok: res.val, logs: S.logs(), walks }
}

test('before #699 a walk to a protected waypoint reveals timber outside the candidate list', async t => {
  const r = await stockRun(t, { pre699: true })
  assert.equal(r.ok, true)
  assert.equal(r.logs, 5)
  assert.deepEqual(r.walks.map(w => w.target.map(Math.round)), [[-55, 64, 0], [-85, 64, 10]])
})

test('wood-stock with #699 cuts the same hidden timber', { todo: '#699 skips the only walk that reveals it (0 logs, 0 walks)' }, async t => {
  const r = await stockRun(t, { pre699: false })
  assert.equal(r.logs, 5)
})
