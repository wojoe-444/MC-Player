// brain/charcoal (issue #732, CIV-12): the charcoal processing loop against a fixture world (stocked log chest, output chest, one furnace, a bag).
// Provisional fixture assumptions: one log smelts into one charcoal, one coal or charcoal smelts 8 items, chests hold 64 per stack.
// Every amount the loop reports is read back from the fixture's bag and chests, as the live io reads the real ones.
const test = require('node:test')
const assert = require('node:assert')
const { runCharcoal, sizeBatch, normalizeConfig, LOGS } = require('../brain/charcoal/cycle')

const POS = { logs: [0, 64, 0], output: [4, 64, 0], furnace: [2, 64, 0] }
const k = (p) => p.join(',')

function chest(contents = {}, slots = 27) {
  const stacks = []
  for (const [name, n] of Object.entries(contents)) for (let left = n; left > 0; left -= 64) stacks.push({ name, count: Math.min(64, left) })
  return { slots, stacks }
}
function world({ bag = {}, logs = { oak_log: 64 }, output = chest(), refuseFetch = false, furnace = true, abortAt = null, smeltOk = true } = {}) {
  const w = { bag: { ...bag }, chests: { [k(POS.logs)]: chest(logs), [k(POS.output)]: output }, calls: [], checkpoints: 0 }
  const add = (n, c) => { w.bag[n] = (w.bag[n] || 0) + c; if (w.bag[n] <= 0) delete w.bag[n] }
  const put = (box, name, n) => {        // stack-aware insert; returns what fit
    let left = n
    for (const s of box.stacks) if (s.name === name && s.count < 64 && left > 0) { const m = Math.min(64 - s.count, left); s.count += m; left -= m }
    while (left > 0 && box.stacks.length < box.slots) { const m = Math.min(64, left); box.stacks.push({ name, count: m }); left -= m }
    return n - left
  }
  w.io = {
    checkpoint() { w.checkpoints++; if (abortAt && abortAt(w)) { const e = new Error('aborted: user-stop'); e.name = 'AbortError'; throw e } },
    count: (n) => w.bag[n] || 0,
    freeSlots: () => 30,
    goto: async (pos) => { w.calls.push(['goto', k(pos)]); return true },
    readChest: async (pos) => { const b = w.chests[k(pos)]; return { stacks: b.stacks.map(s => ({ ...s })), free: b.slots - b.stacks.length } },
    fetch: async (pos, name, n) => {
      w.calls.push(['fetch', name, n])
      if (refuseFetch) return 0
      const b = w.chests[k(pos)]; let got = 0
      for (const s of b.stacks) if (s.name === name && got < n) { const m = Math.min(s.count, n - got); s.count -= m; got += m }
      b.stacks = b.stacks.filter(s => s.count > 0); add(name, got); return got
    },
    store: async (pos, name, n) => { w.calls.push(['store', name, n, k(pos)]); const m = put(w.chests[k(pos)], name, Math.min(n, w.bag[name] || 0)); add(name, -m); return m },
    atFurnace: async () => furnace,
    smelt: async (name, n) => {
      w.calls.push(['smelt', name, n])
      n = Math.min(n, w.bag[name] || 0)
      if (!smeltOk) return 0
      const fuel = w.bag.coal ? 'coal' : 'charcoal'
      add(fuel, -Math.ceil(n / 8)); add(name, -n); add('charcoal', n)
      return n
    }
  }
  w.out = () => w.chests[k(POS.output)].stacks.filter(s => s.name === 'charcoal').reduce((a, s) => a + s.count, 0)
  w.logsLeft = () => w.chests[k(POS.logs)].stacks.reduce((a, s) => a + s.count, 0)
  return w
}
const cfg = (o = {}) => ({ ...POS, batch: 8, restartFuel: 2, ...o })

test('acceptance: two cycles from stocked logs and starter fuel store net charcoal, keep restart fuel and stop at the target', async () => {
  const w = world({ bag: { charcoal: 2 } })
  const st = {}
  const r = await runCharcoal(w.io, cfg({ target: 14 }), st)
  assert.strictEqual(r.status, 'target')
  assert.strictEqual(r.cycles, 2)
  assert.strictEqual(w.out(), 14, 'the output chest holds the target')
  assert.strictEqual(w.bag.charcoal, 2, 'restart fuel stays in the bag')
  assert.strictEqual(w.logsLeft(), 48, 'two batches of 8 logs left the log chest')
  assert.strictEqual(w.bag.oak_log || 0, 0)
  assert.deepStrictEqual(st.cycles.map(c => [c.produced, c.fuelUsed, c.net, c.deposited]), [[8, 1, 7, 7], [8, 1, 7, 7]])
  assert.deepStrictEqual({ ...st.totals }, { logs: 16, produced: 16, fuelUsed: 2, net: 14, deposited: 14, fetched: 16 })
  // a second start at the target does nothing: no logs taken, nothing smelted
  const calls = w.calls.length
  const again = await runCharcoal(w.io, cfg({ target: 14 }), st)
  assert.strictEqual(again.status, 'target')
  assert.ok(!w.calls.slice(calls).some(c => c[0] === 'fetch' || c[0] === 'smelt'))
})

test('supplied fuel is not credited: starter charcoal above the reserve stays in the bag', async () => {
  const w = world({ bag: { charcoal: 9 } })
  const st = {}
  const r = await runCharcoal(w.io, cfg({ target: 7 }), st)
  assert.strictEqual(r.status, 'target')
  assert.strictEqual(w.out(), 7)
  assert.strictEqual(w.bag.charcoal, 9, 'the 9 supplied stay in the bag; only the net 7 made (8 made, 1 burnt) went to the chest')
  assert.strictEqual(st.totals.deposited, st.totals.net)
})

test('the last batch is sized to stop at the target, not a batch past it', async () => {
  const w = world({ bag: { charcoal: 2 } })
  const st = {}
  const r = await runCharcoal(w.io, cfg({ target: 10 }), st)
  assert.strictEqual(r.status, 'target')
  assert.strictEqual(w.out(), 10)
  assert.deepStrictEqual(st.cycles.map(c => c.n), [8, 4])
  assert.strictEqual(w.bag.charcoal, 2)
  assert.strictEqual(sizeBatch(3, 8), 4); assert.strictEqual(sizeBatch(7, 8), 8); assert.strictEqual(sizeBatch(50, 8), 8)
})

test('coal starter fuel: charcoal made is all net, and the coal is accounted as fuel', async () => {
  const w = world({ bag: { coal: 2 } })
  const st = {}
  const r = await runCharcoal(w.io, cfg({ target: 14, restartFuel: 2 }), st)
  assert.strictEqual(r.status, 'target')
  assert.strictEqual(w.out(), 14)
  assert.strictEqual((w.bag.charcoal || 0) + (w.bag.coal || 0) >= 2, true, 'restart fuel left')
  assert.strictEqual(st.totals.fuelUsed, 2)
})

test('full output storage: stores what fits, keeps the rest in the bag, drops nothing and stops', async () => {
  const output = chest({ cobblestone: 26 * 64, charcoal: 60 })
  const w = world({ bag: { charcoal: 2 }, output })
  const st = {}
  const r = await runCharcoal(w.io, cfg({ target: 200 }), st)
  assert.strictEqual(r.status, 'output-full')
  assert.strictEqual(w.out(), 64)
  assert.strictEqual(st.totals.deposited, 4)
  assert.strictEqual(w.bag.charcoal, 2 + 3, 'reserve plus the 3 that did not fit')
  assert.strictEqual(st.owed, 3)
  // conservation: everything made is in the chest or the bag
  assert.strictEqual(w.out() - 60 + w.bag.charcoal, 2 + st.totals.net)
  // started again on the same full chest: nothing is fetched or smelted
  const n = w.calls.length
  const again = await runCharcoal(w.io, cfg({ target: 200 }), st)
  assert.strictEqual(again.status, 'output-full')
  assert.ok(!w.calls.slice(n).some(c => c[0] === 'fetch' || c[0] === 'smelt'))
})

test('no fuel: stops before taking any logs', async () => {
  const w = world({ bag: {} })
  const r = await runCharcoal(w.io, cfg({ target: 14 }), {})
  assert.strictEqual(r.status, 'no-fuel')
  assert.ok(!w.calls.some(c => c[0] === 'fetch'))
  assert.strictEqual(w.logsLeft(), 64)
})

test('a refused fetch (private chest, no permission) stops without smelting', async () => {
  const w = world({ bag: { charcoal: 2 }, refuseFetch: true })
  const r = await runCharcoal(w.io, cfg({ target: 14 }), {})
  assert.strictEqual(r.status, 'fetch-refused')
  assert.ok(!w.calls.some(c => c[0] === 'smelt'))
})

test('no configured furnace in view: stops, never smelts, and the fetched logs go back to the log chest', async () => {
  const w = world({ bag: { charcoal: 2 }, furnace: false })
  const st = {}
  const r = await runCharcoal(w.io, cfg({ target: 14 }), st)
  assert.strictEqual(r.status, 'no-furnace')
  assert.ok(!w.calls.some(c => c[0] === 'smelt'))
  // every stop returns the borrowed logs (they used to stay in the bag, counted as held: test/foodplot-and-charcoal-physics.test.js C2)
  assert.strictEqual(st.logsHeld, 0)
  assert.strictEqual(w.bag.oak_log || 0, 0)
  assert.strictEqual(w.logsLeft(), 64)
})

test('the bot\'s own logs are never smelted; logs fetched and no longer needed go back', async () => {
  const w = world({ bag: { charcoal: 2, oak_log: 8 } })
  const st = {}
  const r = await runCharcoal(w.io, cfg({ target: 7 }), st)
  assert.strictEqual(r.status, 'target')
  assert.strictEqual(w.bag.oak_log, 8, 'own logs kept')
  // leftover fetched logs (a batch interrupted before smelting) return to the log chest at the target
  const w2 = world({ bag: { charcoal: 2 }, output: chest({ charcoal: 20 }) })
  const st2 = { logsHeld: 5, heldLog: 'oak_log' }
  w2.bag.oak_log = 5
  const r2 = await runCharcoal(w2.io, cfg({ target: 14 }), st2)
  assert.strictEqual(r2.status, 'target')
  assert.strictEqual(w2.bag.oak_log || 0, 0)
  assert.strictEqual(w2.logsLeft(), 69)
})

test('two failed batches stop the loop instead of burning fuel forever', async () => {
  const w = world({ bag: { charcoal: 2 }, smeltOk: false })
  const r = await runCharcoal(w.io, cfg({ target: 14 }), {})
  assert.strictEqual(r.status, 'stalled')
  assert.strictEqual(w.calls.filter(c => c[0] === 'smelt').length, 2)
})

test('cancellation mid-run keeps the state; a resumed run finishes the two cycles', async () => {
  let stopNow = false
  const w = world({ bag: { charcoal: 2 }, abortAt: () => stopNow })
  const st = {}
  const origStore = w.io.store
  w.io.store = async (...a) => { const m = await origStore(...a); stopNow = true; return m }
  await assert.rejects(runCharcoal(w.io, cfg({ target: 14 }), st), { name: 'AbortError' })
  assert.strictEqual(w.out(), 7)
  assert.strictEqual(st.cycles.length, 1)
  stopNow = false; w.io.store = origStore
  const r = await runCharcoal(w.io, cfg({ target: 14 }), st, { resumed: true })
  assert.strictEqual(r.status, 'target')
  assert.strictEqual(r.cycles, 2)
  assert.strictEqual(w.out(), 14); assert.strictEqual(w.bag.charcoal, 2)
})

test('config: positions are required, the reserve covers one batch, logs match the smelt table', () => {
  return (async () => {
    const r = await runCharcoal(world().io, { target: 5 }, {})
    assert.strictEqual(r.status, 'not-configured')
    assert.strictEqual(normalizeConfig({ batch: 20, restartFuel: 0 }).restartFuel, 3)
    const { SMELT_OF } = require('../brain/autopilot/skills').consts
    assert.deepStrictEqual(Object.keys(SMELT_OF).filter(n => SMELT_OF[n] === 'charcoal').sort(), LOGS.slice().sort())
  })()
})

// ---------------- the module: opt-in, commands, permissions passed to the skills ----------------
function fakeApi() {
  const os = require('os'), path = require('path'), fs = require('fs')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'charcoal-'))
  const said = [], submitted = [], cancelled = [], cmds = []
  const api = {
    bot: { inventory: { emptySlotCount: () => 30 } }, PRIORITY: { FURNACE: 30 },
    scheduler: { submit: (t) => { submitted.push(t); return t }, cancel: (key, why) => cancelled.push([key, why]) },
    say: (t) => said.push(t), log: () => {}, statePath: (f) => path.join(dir, f),
    commands: { add: (c) => cmds.push(c) }
  }
  return { api, said, submitted, cancelled, cmds, dir }
}

test('module: off by default, positions and start by chat, stop cancels; nothing starts on its own', () => {
  const register = require('../brain/charcoal')
  const f = fakeApi()
  const h = register(f.api)
  h.start()
  assert.strictEqual(f.submitted.length, 0, 'not started without Walter')
  assert.strictEqual(h.status().active, false)
  const cmd = f.cmds[0]
  const say = (t) => { assert.ok(cmd.match('OGWO', t), t); cmd.run('OGWO', t, t) }
  say('charcoal start')
  assert.match(f.said.at(-1), /needs positions/)
  assert.strictEqual(f.submitted.length, 0)
  say('charcoal logs 0 64 0'); say('charcoal output at 4 64 0'); say('charcoal furnace -2, 64, 0')
  assert.deepStrictEqual(h.state().config.furnace, [-2, 64, 0])
  say('charcoal start 32')
  assert.strictEqual(f.submitted.length, 1)
  assert.strictEqual(f.submitted[0].name, 'charcoal'); assert.strictEqual(f.submitted[0].priority, 30); assert.strictEqual(f.submitted[0].onUserStop, 'park')
  assert.strictEqual(h.state().config.target, 32)
  say('charcoal stop')
  assert.deepStrictEqual(f.cancelled.at(-1), ['charcoal', 'cancelled'])
  assert.strictEqual(h.state().active, false)
  say('charcoal status')
  assert.match(f.said.at(-1), /Charcoal off: target 32/)
  assert.ok(!cmd.match('OGWO', 'start furnace upkeep'))
  // a restart while a run was active resumes it (Walter had started it)
  h.state().active = true
  h.start()
  assert.strictEqual(f.submitted.length, 2)
})

test('module io: walks without digging, takes logs with the log-chest permission, smelts only at the configured furnace', async () => {
  const { makeIo } = require('../brain/charcoal')
  const { Vec3 } = require('vec3')
  const calls = []
  let furnaceAt = new Vec3(2, 64, 0)
  const S = {
    block: (p) => ({ name: p.x === 2 ? 'furnace' : 'chest', position: p }),
    inZone: () => true,
    eye: () => new Vec3(10, 64, 0), canSee: () => true, isAbort: () => false, closeWindows: () => {},
    lookAtGoal: (p, r) => ({ pos: p, r }),
    goto: async (g, o) => { calls.push(['goto', o]); return { ok: true } },
    furnaceNear: () => ({ position: furnaceAt }),
    fetch: async (...a) => { calls.push(['fetch', ...a]); return 8 },
    store: async (...a) => { calls.push(['store', ...a]); return 7 },
    smelt: async (...a) => { calls.push(['smelt', ...a]); return 8 },
    count: () => 0
  }
  const io = makeIo({ bot: { inventory: { emptySlotCount: () => 30 } }, S, ctx: { checkpoint() {} } })
  await io.goto([0, 64, 0])
  assert.deepStrictEqual(calls[0][1], { dig: false, escalate: false, ms: 60000 })
  await io.fetch([0, 64, 0], 'oak_log', 8)
  assert.deepStrictEqual(calls.at(-1), ['fetch', [0, 64, 0], [{ name: 'oak_log', count: 8 }], { allowed: true }])
  assert.strictEqual(await io.atFurnace([2, 64, 0]), true)
  const previous = calls.length
  S.eye = () => new Vec3(1, 64, 0)
  S.inZone = () => false
  assert.equal(await io.goto([0, 64, 0]), false)
  assert.equal(await io.fetch([0, 64, 0], 'oak_log', 8), 0)
  assert.equal(await io.store([0, 64, 0], 'charcoal', 7), 0)
  assert.equal(await io.atFurnace([2, 64, 0]), false)
  assert.equal(calls.length, previous)
  S.inZone = () => true
  furnaceAt = new Vec3(3, 64, 0)
  assert.strictEqual(await io.atFurnace([2, 64, 0]), false, 'another furnace in reach is not the configured one')
})
