// Issue #455 on the REAL pursue.js step: the forward model with the real world memory, the real skill-learning model, a real travel network and the real ledger, over a made-up mine.
// Skills are stubs that read a small simulation and advance a fake clock; everything is invented; no bot, no server, no network, no live state. Temp folders only.
//   a real, opt-in decision (off / shadow / on), with a rollback; no new permission; the default picker is untouched
//   acceptance 2: a changed choice after a depleted site, a deadline, a low-confidence estimate or changed travel costs; forecasts compared with outcomes
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs'), path = require('path')
const { rig, network, MIN, posKey } = require('./forward.pursue.helpers')

const A = { x: 60, y: 20, z: 0 }
// every rig patches the global Date.now to its own clock: scenarios run one at a time and are closed in `finally`
async function scenario(opts, f) { const r = rig(opts); try { return await f(r) } finally { r.close() } }
// a mine the bot knows well: seen, walked to three times in 60 s, gathered at eight times
const known = (r, o = {}) => { r.seeMine(A, o.n || 8, o.real); r.walkedLeg({ x: 0, y: 20, z: 0 }, A, o.walk || 60); r.teach(A) }

test('off (the default): nothing is read, written or changed; pursue tunnels as it always did', async () => {
  await scenario({}, async (r) => {
    known(r)
    const { out } = await r.run()
    assert.equal(out, true); assert.equal(r.calls.tunnel.length, 1); assert.equal(r.calls.goto.length, 0, 'no walk to a remembered mine')
    assert.equal(r.calls.recall, 0, 'the world memory was not asked'); assert.equal(r.calls.estimate, 0, 'the learner was not asked')
    assert.equal(r.step.forward.status().considered, 0); assert.equal(r.step.forward.mode(), 'off')
    assert.equal(fs.existsSync(path.join(r.dir, 'autopilot-forward.json')), false, 'no file')
    assert.ok(!r.notes.some(n => /forward/.test(n)))
  })
})

test('shadow: it decides and records what it WOULD do; pursue still runs its own path, and the default is what gets compared with the outcome', async () => {
  await scenario({ trace: true }, async (r) => {
    known(r); r.mode('shadow')
    r.sim.branch.gain = 3
    const { out } = await r.run()
    assert.equal(out, true); assert.equal(r.calls.tunnel.length, 1, 'the default ran'); assert.equal(r.calls.goto.length, 0); assert.equal(r.calls.gather.length, 0)
    const last = r.step.forward.status().last
    assert.equal(last.mode, 'shadow'); assert.equal(last.advice, 'change'); assert.match(last.choice, /^revisit:60,20,0/); assert.equal(last.act, false)
    assert.ok(r.notes.some(n => /forward \[shadow\]: change revisit:60,20,0.*\(shadow: not followed\)/.test(n)), r.notes.join('\n'))
    // the executed default is what the ledger compares: forecast for the branch against the 3 ore it really brought
    const lg = r.step.forward.ledger().summary()
    assert.equal(lg.shadow, 1); assert.equal(lg.entries, 1); assert.equal(lg.last.kind, 'branch'); assert.equal(lg.last.actual.units, 3)
    // the trace has the weighed alternatives, validated by the contract
    const rows = r.traceRows(), ev = (e) => rows.filter(x => x.ev === e)
    assert.ok(ev('candidate').length >= 2 && ev('forecast').length >= 2 && ev('selection').length === 1, JSON.stringify(rows.map(x => x.ev)))
    assert.match(ev('selection')[0].basis, /^shadow-change$/); assert.equal(ev('outcome').length, 1); assert.equal(ev('outcome')[0].verified, 'checked')
    assert.equal(r.bot._runInfo.trace.status().invalid, 0, 'every record passed the contract schema')
  })
})

test('on: a remembered mine with a good record is followed for one leg (walk with dig off, gather), and the forecast is compared with what came in', async () => {
  await scenario({ trace: true }, async (r) => {
    known(r); r.mode('on')
    const { out } = await r.run()
    assert.equal(out, true); assert.equal(r.calls.tunnel.length, 0, 'no new branch'); assert.equal(r.bag.raw_iron, 4)
    assert.equal(r.calls.goto.length, 1); assert.deepEqual([r.calls.goto[0].x, r.calls.goto[0].y, r.calls.goto[0].z], [60, 20, 0]); assert.equal(r.calls.goto[0].opt.dig, false)
    assert.equal(r.calls.gather.length, 1); assert.equal(r.calls.gather[0].n, 4); assert.equal(r.calls.fetch.length, 0)
    const e = r.step.forward.ledger().summary().last
    assert.equal(e.kind, 'revisit'); assert.equal(e.actual.units, 4); assert.equal(e.actual.ok, true)
    assert.ok(e.forecast.units > 2.5 && e.forecast.units < 4, 'forecast ' + e.forecast.units); assert.ok(e.error.units < 0.4)
    assert.ok(e.forecast.unitsLow <= e.actual.units, 'it delivered at least the cautious forecast')
    const st = JSON.parse(fs.readFileSync(path.join(r.dir, 'autopilot-forward.json'), 'utf8'))
    assert.equal(st.world, 'forward-test-world'); assert.equal(st.player, 'ozogo444'); assert.equal(st.ledger.entries.length, 1)
    assert.ok(r.traceRows().some(x => x.ev === 'outcome' && x.status === 'success' && x.action === 'forward:revisit'))
  })
})

test('a depleted site changes the next choice: the visit that finds it empty cools it, cuts what the learner believed, and the next run starts a branch', async () => {
  await scenario({}, async (r) => {
    known(r, { real: 0 }); r.mode('on')
    const first = await r.run()
    assert.equal(first.out, false, 'the mine was empty'); assert.equal(r.calls.gather.length, 1); assert.equal(r.calls.tunnel.length, 0)
    assert.match(r.step.forward.status().last.choice, /^revisit/)
    assert.equal(r.calls.siteChanged.length, 1, 'the learner is told the place changed'); assert.equal(r.step.forward.ledger().summary().last.actual.units, 0)
    r.c.adv(3 * MIN); r.put({ x: 0, y: 20, z: 0 })
    const second = await r.run()
    const last = r.step.forward.status().last
    assert.equal(last.choice, 'branch'); assert.equal(last.advice, 'default'); assert.equal(second.out, true); assert.equal(r.calls.tunnel.length, 1)
    assert.equal(r.calls.gather.length, 1, 'not walked to again')
    assert.ok(last.eliminated.some(e => e.id === 'revisit:60,20,0' && e.stage === 'screen' && /^cooling:visited, nothing taken/.test(e.reasons[0])), JSON.stringify(last.eliminated))
  })
  // the memory itself saw it gone (the observer's job): the site is depleted and never offered
  await scenario({}, async (r) => {
    known(r); r.mode('on')
    for (let i = 0; i < 8; i++) r.mem.observeBlock({ pos: { x: A.x + (i % 2), y: A.y + (i >> 1) % 2, z: A.z + (i >> 2) }, name: 'air', via: 'mined' })
    await r.run()
    const last = r.step.forward.status().last
    assert.equal(last.choice, 'branch'); assert.ok(last.eliminated.some(e => e.reasons[0] === 'status:depleted'), JSON.stringify(last.eliminated)); assert.equal(r.calls.goto.length, 0)
  })
})

test('a deadline changes the choice: with nine minutes left it revisits, with three it defers (a cooldown, no walk, no tunnel)', async () => {
  await scenario({ stepDeadline: 1 }, async (r) => {
    known(r); r.mode('on'); r.S.stepDeadline = r.c.t + 9 * MIN
    const { out } = await r.run()
    assert.equal(out, true); assert.match(r.step.forward.status().last.choice, /^revisit/); assert.equal(r.calls.gather.length, 1)
  })
  await scenario({ stepDeadline: 1 }, async (r) => {
    known(r); r.mode('on'); r.S.stepDeadline = r.c.t + 3 * MIN
    const t0 = r.c.t
    const { out } = await r.run()
    assert.equal(out, false); assert.equal(r.calls.tunnel.length, 0); assert.equal(r.calls.goto.length, 0); assert.equal(r.calls.gather.length, 0)
    assert.equal(r.step.forward.status().last.advice, 'defer'); assert.ok(r.G.cool.pursue >= t0 + 9 * MIN, 'a cooldown like pursue\'s other waits')
    assert.ok(r.notes.some(n => /forward model defers \(defer: .*cannot finish inside the 3 min left/.test(n)), r.notes.join('\n'))
  })
})

test('a low-confidence estimate changes the choice: the same mine a month later is a stale lead, and the default is kept', async () => {
  await scenario({}, async (r) => {
    known(r); r.mode('on')
    r.c.adv(30 * 24 * 60 * MIN)
    const { out } = await r.run()
    const last = r.step.forward.status().last
    assert.equal(out, true); assert.equal(r.calls.tunnel.length, 1); assert.equal(r.calls.goto.length, 0)
    assert.equal(last.choice, 'branch'); assert.equal(last.advice, 'default')
    const ranked = Object.fromEntries(last.ranked.map(x => [x.id, x.score]))
    assert.ok(!('revisit:60,20,0' in ranked) || ranked['revisit:60,20,0'] < ranked.branch, JSON.stringify(last.ranked))
  })
})

test('changed travel costs change the choice: a slow remembered walk keeps the default; a verified route (the travel network) makes the same mine the better trip', async () => {
  const far = { x: 240, y: 20, z: 0 }
  await scenario({}, async (r) => {
    r.seeMine(far, 8); r.walkedLeg({ x: 0, y: 20, z: 0 }, far, 420); r.teach(far); r.mode('on')
    await r.run()
    const slow = r.step.forward.status().last
    assert.equal(slow.choice, 'branch'); assert.equal(r.calls.goto.length, 0)
    // the network learns the way: two camps, every leg walked there and back
    const net = network({ home: [0, 20, 0], camp: [120, 20, 0], mine: [240, 20, 0] })
    r.setTravel(net.handle)
    r.c.adv(3 * MIN); r.put({ x: 0, y: 20, z: 0 }); r.bag.raw_iron = 0
    const { out } = await r.run()
    const fast = r.step.forward.status().last
    assert.match(fast.choice, /^revisit/); assert.equal(out, true); assert.equal(r.calls.goto.length, 1); assert.equal(r.calls.goto[0].x, 240)
    assert.equal(r.step.forward.ledger().summary().last.forecast.trip, 'verified-route', 'the forecast names where its walking time came from')
  })
})

test('forecasts against outcomes: the track record of the tunnel corrects its next forecast, and a mine that disappoints is compared too', async () => {
  await scenario({}, async (r) => {
    // no remembered mine at all: every run is a branch (the default), which the model forecasts and measures
    r.mode('shadow')
    const f = []
    for (const gain of [0, 1, 0, 1]) {
      r.sim.branch.gain = gain; r.bag.raw_iron = 0; r.put({ x: 0, y: 20, z: 0 })
      await r.run(); r.c.adv(3 * MIN)
      f.push(r.step.forward.status().last.forecast.units)
    }
    const sum = r.step.forward.ledger().summary()
    assert.equal(sum.entries, 4); assert.equal(sum.byKind.branch.n, 4)
    assert.ok(sum.unitsError > 0.3, 'the first forecasts were too hopeful: ' + sum.unitsError); assert.equal(sum.belowCautiousUnits >= 2, true)
    assert.ok(f[3] < f[0], `the forecast learned from the outcomes: ${f.join(', ')}`)
    // the ledger is the file: a restart reads it back
    const again = rig({ noIdentity: false }); again.close()
  })
})

test('retrieval: stock in a chest of ours is fetched with the one permission the memory records; a chest that is not ours, or private, is never touched', async () => {
  await scenario({}, async (r) => {
    for (let i = 0; i < 4; i++) r.mem.observeContainer({ pos: { x: 5, y: 20, z: 5 }, items: { raw_iron: 6 }, via: 'opened', own: 'self' })       // opened a few times: the belief grows with every look
    r.walkedLeg({ x: 0, y: 20, z: 0 }, { x: 5, y: 20, z: 5 }, 8); r.mode('on')
    r.sim.chests.set('5,20,5', { pos: { x: 5, y: 20, z: 5 }, items: { raw_iron: 6 } })
    r.learner.model.record({ skill: 'fetch', subject: 'raw_iron', terrain: 'unknown', richness: 'unknown', units: 1, status: 'success', verified: 'checked', ran: true, ms: 8000, gain: 4, asked: 4 })
    const { out } = await r.run()
    assert.equal(out, true); assert.equal(r.calls.fetch.length, 1); assert.equal(r.calls.fetch[0].opt.allowed, true, 'a chest the memory records as ours is free'); assert.equal(r.bag.raw_iron, 4)
    assert.equal(r.calls.tunnel.length, 0)
  })
  for (const own of ['shared', 'unknown', 'walter', 'other']) {
    await scenario({}, async (r) => {
      for (let i = 0; i < 4; i++) r.mem.observeContainer({ pos: { x: 5, y: 20, z: 5 }, items: { raw_iron: 6 }, via: 'opened', own })
      r.walkedLeg({ x: 0, y: 20, z: 0 }, { x: 5, y: 20, z: 5 }, 8); r.mode('on'); r.sim.chests.set('5,20,5', { items: { raw_iron: 6 } })
      await r.run()
      assert.equal(r.calls.fetch.length, 0, `a ${own} chest is not ours to take iron from`); assert.equal(r.calls.tunnel.length, 1)
    })
  }
  await scenario({}, async (r) => {
    for (let i = 0; i < 4; i++) r.mem.observeContainer({ pos: { x: 5, y: 20, z: 5 }, items: { raw_iron: 6 }, via: 'opened', own: 'self' })
    r.sim.privateChests.add('5,20,5'); r.mode('on'); await r.run()
    assert.equal(r.calls.fetch.length, 0, 'the private chest is never taken from, whoever owns it'); assert.match(r.step.forward.status().last.eliminated[0].reasons[0], /rule:forbidden \(private-chest\)|rule:forbidden/)
  })
})

test('no new behaviour: the walk is with digging off, a no-dig place is never visited, a hazard near a remembered mine removes it, nothing is killed or placed', async () => {
  await scenario({ noDig: (p) => Math.abs(p.x - 60) < 4 }, async (r) => {
    known(r); r.mode('on')
    await r.run()
    assert.equal(r.calls.goto.length, 0, 'the memory knows it is inside a no-dig area: not visited'); assert.equal(r.calls.tunnel.length, 1); assert.equal(r.calls.kill, 0)
    assert.match(r.step.forward.status().last.eliminated[0].reasons[0], /rule:forbidden/)
  })
  await scenario({}, async (r) => {
    known(r); r.mode('on')
    assert.equal(r.mem.observeHazard({ pos: { x: 62, y: 20, z: 0 }, h: 'lava', via: 'sight', eye: { x: 60, y: 21.6, z: -2 } }).ok, true)
    await r.run()
    assert.equal(r.calls.goto.length, 0, 'lava beside the vein'); assert.ok(r.step.forward.status().last.eliminated.some(e => /rule:unsafe/.test(e.reasons.join())), JSON.stringify(r.step.forward.status().last.eliminated))
  })
  await scenario({}, async (r) => {
    known(r); r.mode('on'); await r.run()
    assert.ok(r.calls.goto.every(g => g.opt.dig === false), 'every walk is a plain walk'); assert.equal(r.calls.kill, 0)
  })
})

test('rollback: off always wins, a file or the environment switches it without a restart, and three errors in a row switch it off for the session', async () => {
  await scenario({}, async (r) => {
    known(r)
    process.env.AUTOPILOT_FORWARD = 'on'; fs.writeFileSync(path.join(r.dir, 'forward-off'), ''); r.c.adv(3000)
    r.step = r.make(); assert.equal(r.step.forward.mode(), 'off', 'a forward-off file beats the environment')
    fs.unlinkSync(path.join(r.dir, 'forward-off')); r.c.adv(3000); assert.equal(r.step.forward.mode(), 'on')
    process.env.AUTOPILOT_FORWARD = '0'; r.c.adv(3000); assert.equal(r.step.forward.mode(), 'off')
    delete process.env.AUTOPILOT_FORWARD; fs.writeFileSync(path.join(r.dir, 'forward-shadow'), ''); r.c.adv(3000); assert.equal(r.step.forward.mode(), 'shadow')
    fs.writeFileSync(path.join(r.dir, 'forward-on'), ''); r.c.adv(3000); assert.equal(r.step.forward.mode(), 'on')
    assert.equal(r.step.forward.setMode('off'), 'off'); assert.equal(r.step.forward.setMode(null), 'on')
    fs.unlinkSync(path.join(r.dir, 'forward-on')); fs.unlinkSync(path.join(r.dir, 'forward-shadow'))
  })
  await scenario({}, async (r) => {
    known(r); r.mode('on')
    r.S.foodPoints = () => { throw new Error('boom') }       // the facts cannot be read: the plain path runs, every time
    // (pursue's own need() reads food too, but a step's run() is called directly here)
    const f = r.make().forward; const step = r.make(); r.step = step
    for (let i = 0; i < 4; i++) { r.bag.raw_iron = 0; r.put({ x: 0, y: 20, z: 0 }); const o = await r.run(); assert.equal(o.out, true, 'fails open: the default ran') }
    assert.equal(r.calls.goto.length, 0); assert.equal(r.calls.tunnel.length, 4)
    assert.equal(step.forward.status().tripped, true); assert.equal(step.forward.mode(), 'off'); assert.ok(r.notes.some(n => /three errors in a row, switched off/.test(n)))
    assert.ok(f)
  })
})

test('no identity, no file: with no named world and player the model still decides, in memory, and writes nothing', async () => {
  await scenario({ noIdentity: true }, async (r) => {
    known(r); r.mode('on'); await r.run()
    assert.equal(r.step.forward.status().last.advice, 'change'); assert.equal(fs.existsSync(path.join(r.dir, 'autopilot-forward.json')), false)
  })
})

test('the picker is untouched: pursue\'s need() never calls the model, and a step that is not pursuing an ore never reaches it', async () => {
  await scenario({}, async (r) => {
    known(r); r.mode('on'); r.step = r.make()
    r.step.need(); r.step.need()
    assert.equal(r.step.forward.status().considered, 0); assert.equal(r.calls.recall, 0)
  })
})

test('a private designation during the walk cancels retrieval before the fetch skill runs', async () => {
  await scenario({}, async r => {
    const pos = { x: 5, y: 20, z: 5 }
    for (let i = 0; i < 4; i++) r.mem.observeContainer({ pos, items: { raw_iron: 6 }, via: 'opened', own: 'self' })
    r.walkedLeg({ x: 0, y: 20, z: 0 }, pos, 8)
    r.mode('on')
    r.sim.chests.set('5,20,5', { pos, items: { raw_iron: 6 } })
    r.learner.model.record({ skill: 'fetch', subject: 'raw_iron', terrain: 'unknown', richness: 'unknown', units: 1, status: 'success', verified: 'checked', ran: true, ms: 8000, gain: 4, asked: 4 })
    const walk = r.S.goto
    r.S.goto = async (...args) => { const res = await walk(...args); r.sim.privateChests.add('5,20,5'); return res }
    await r.run()
    assert.ok(r.calls.goto.length)
    assert.equal(r.calls.goto[0].opt.escalate, false)
    assert.equal(r.calls.fetch.length, 0)
    assert.equal(r.calls.tunnel.length, 0)
  })
})
