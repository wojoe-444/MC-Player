// brain/bricks (issue #737, CIV-22): the stone brick order loop against a fixture world (stocked input chest, output chest, optional fuel
// chest, one furnace, a bag). Provisional fixture assumptions: one cobblestone smelts into one stone, one coal or charcoal smelts 8 items,
// 4 stone craft into 4 stone bricks in the bag's 2x2 grid, chests hold 64 per stack.
// Every amount the loop reports is read back from the fixture's bag and chests, as the live io reads the real ones.
const test = require('node:test')
const assert = require('node:assert')
const { runBricks, sizeBatch, normalizeConfig } = require('../brain/bricks/cycle')

const POS = { input: [0, 64, 0], output: [4, 64, 0], furnace: [2, 64, 0], fuel: [6, 64, 0] }
const k = (p) => p.join(',')

function chest(contents = {}, slots = 27) {
  const stacks = []
  for (const [name, n] of Object.entries(contents)) for (let left = n; left > 0; left -= 64) stacks.push({ name, count: Math.min(64, left) })
  return { slots, stacks }
}
function world({ bag = {}, input = { cobblestone: 128 }, output = chest(), fuel = {}, refuseFetch = false, furnace = true, abortAt = null, smeltOk = true, craftOk = true } = {}) {
  const w = { bag: { ...bag }, chests: { [k(POS.input)]: chest(input), [k(POS.output)]: output, [k(POS.fuel)]: chest(fuel) }, calls: [] }
  const add = (n, c) => { w.bag[n] = (w.bag[n] || 0) + c; if (w.bag[n] <= 0) delete w.bag[n] }
  const put = (box, name, n) => {
    let left = n
    for (const s of box.stacks) if (s.name === name && s.count < 64 && left > 0) { const m = Math.min(64 - s.count, left); s.count += m; left -= m }
    while (left > 0 && box.stacks.length < box.slots) { const m = Math.min(64, left); box.stacks.push({ name, count: m }); left -= m }
    return n - left
  }
  w.io = {
    checkpoint() { if (abortAt && abortAt(w)) { const e = new Error('aborted: user-stop'); e.name = 'AbortError'; throw e } },
    count: (n) => w.bag[n] || 0,
    freeSlots: () => 30,
    goto: async (pos) => { w.calls.push(['goto', k(pos)]); return true },
    readChest: async (pos) => { const b = w.chests[k(pos)]; return { stacks: b.stacks.map(s => ({ ...s })), free: b.slots - b.stacks.length } },
    fetch: async (pos, name, n) => {
      w.calls.push(['fetch', name, n, k(pos)])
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
      const f = w.bag.coal ? 'coal' : 'charcoal'
      add(f, -Math.ceil(n / 8)); add(name, -n); add('stone', n)
      return n
    },
    craft: async (name, sets) => {
      w.calls.push(['craft', name, sets])
      if (!craftOk) return false
      const s = Math.min(sets, Math.floor((w.bag.stone || 0) / 4))
      add('stone', -4 * s); add('stone_bricks', 4 * s)
      return true
    }
  }
  const of = (pos, name) => w.chests[k(pos)].stacks.filter(s => !name || s.name === name).reduce((a, s) => a + s.count, 0)
  w.out = () => of(POS.output, 'stone_bricks')
  w.inputLeft = (name) => of(POS.input, name)
  w.fuelLeft = () => of(POS.fuel)
  w.n = (op) => w.calls.filter(c => c[0] === op).length
  return w
}
const cfg = (o = {}) => ({ ...POS, batch: 16, ...o })

test('a reserve is not spendable even with one extra coal', async () => {
  const fixture = world({ bag: { coal: 1, charcoal: 2 } })
  fixture.io.charcoalReserve = () => 2
  const result = await runBricks(fixture.io, cfg({ target: 16 }), {})
  assert.strictEqual(result.status, 'no-fuel')
  assert.strictEqual(fixture.n('smelt'), 0)
  assert.strictEqual(fixture.bag.charcoal, 2)
})

test('acceptance: stocked cobblestone and fuel become a stone brick order through smelting, crafting and storage, stopping at the target', async () => {
  const w = world({ bag: { coal: 4 } })
  const st = {}
  const r = await runBricks(w.io, cfg({ target: 32 }), st)
  assert.strictEqual(r.status, 'target')
  assert.strictEqual(r.cycles, 2)
  assert.strictEqual(w.out(), 32, 'the output chest holds the order')
  assert.strictEqual(w.inputLeft('cobblestone'), 96, 'exactly the order\'s cobblestone left the input chest')
  assert.strictEqual(w.bag.coal || 0, 0, 'the supplied fuel burnt for 32 cobblestone')
  assert.ok(!w.bag.stone && !w.bag.cobblestone && !w.bag.stone_bricks, 'nothing left over in the bag')
  assert.deepStrictEqual(st.cycles.map(c => [c.n, c.crafted, c.stoneUsed, c.deposited]), [[16, 16, 16, 16], [16, 16, 16, 16]])
  assert.strictEqual(st.totals.fetchedCobble, 32); assert.strictEqual(st.totals.smelted, 32); assert.strictEqual(st.totals.fuelUsed, 4)
  assert.strictEqual(st.totals.crafted, 32); assert.strictEqual(st.totals.deposited, 32)
  // net output = the output chest's measured gain, which equals what this job crafted
  assert.strictEqual(w.out(), st.totals.deposited)
  // started again at the target: no input taken, nothing smelted or crafted
  const n = w.calls.length
  const again = await runBricks(w.io, cfg({ target: 32 }), st)
  assert.strictEqual(again.status, 'target')
  assert.ok(!w.calls.slice(n).some(c => ['fetch', 'smelt', 'craft'].includes(c[0])))
})

test('resume on new demand: bricks taken out of the output chest are made again, only the gap, and a raised order adds only the difference', async () => {
  const w = world({ bag: { coal: 8 } })
  const st = {}
  assert.strictEqual((await runBricks(w.io, cfg({ target: 16 }), st)).status, 'target')
  // a builder takes 12 bricks out
  w.chests[k(POS.output)].stacks[0].count -= 12
  assert.strictEqual(w.out(), 4)
  const r = await runBricks(w.io, cfg({ target: 16 }), st)
  assert.strictEqual(r.status, 'target')
  assert.strictEqual(w.out(), 16)
  assert.strictEqual(st.cycles.at(-1).n, 12, 'only the 12 missing, in whole crafts')
  assert.strictEqual(w.inputLeft('cobblestone'), 128 - 16 - 12)
  // the order is raised to 24: only 8 more
  const r2 = await runBricks(w.io, cfg({ target: 24 }), st)
  assert.strictEqual(r2.status, 'target')
  assert.strictEqual(w.out(), 24)
  assert.strictEqual(st.cycles.at(-1).n, 8)
  assert.strictEqual(st.totals.deposited, 16 + 12 + 8)
})

test('no speculative hoarding: a gap smaller than a batch takes only whole crafts for it; the overshoot is under one craft', async () => {
  const w = world({ bag: { coal: 2 } })
  const st = {}
  const r = await runBricks(w.io, cfg({ target: 6 }), st)
  assert.strictEqual(r.status, 'target')
  assert.strictEqual(w.out(), 8, 'two crafts of 4; 4 stone make 4 bricks, so the order lands within 3 of the target')
  assert.deepStrictEqual(w.calls.filter(c => c[0] === 'fetch').map(c => c[2]), [8])
  assert.strictEqual(sizeBatch(6, 16), 8); assert.strictEqual(sizeBatch(1, 16), 4); assert.strictEqual(sizeBatch(40, 16), 16); assert.strictEqual(sizeBatch(0, 16), 0)
  assert.strictEqual(normalizeConfig({ batch: 2 }).batch, 4)
})

test('supplied bricks are not credited: bricks already in the bot\'s bag are never stored, and the bot\'s own stone is never used', async () => {
  const w = world({ bag: { coal: 2, stone_bricks: 10, stone: 3 }, input: { stone: 64 } })
  const st = {}
  const r = await runBricks(w.io, cfg({ target: 8 }), st)
  assert.strictEqual(r.status, 'target')
  assert.strictEqual(w.out(), 8)
  assert.strictEqual(w.bag.stone_bricks, 10, 'its own bricks stay in its bag')
  assert.strictEqual(w.bag.stone, 3, 'its own stone stays in its bag')
  assert.strictEqual(w.bag.coal, 2, 'stone from the input chest needs no fuel')
  assert.strictEqual(w.n('smelt'), 0)
  assert.strictEqual(st.totals.fetchedStone, 8)
  // already met by bricks someone else put in: nothing is made
  const w2 = world({ bag: { coal: 2 }, output: chest({ stone_bricks: 20 }) })
  const r2 = await runBricks(w2.io, cfg({ target: 16 }), {})
  assert.strictEqual(r2.status, 'target')
  assert.ok(!w2.calls.some(c => ['fetch', 'smelt', 'craft'].includes(c[0])))
})

test('input chest stone is used before cobblestone; the cobblestone shortfall is smelted', async () => {
  const w = world({ bag: { coal: 1 }, input: { stone: 10, cobblestone: 64 } })
  const st = {}
  const r = await runBricks(w.io, cfg({ target: 16 }), st)
  assert.strictEqual(r.status, 'target')
  assert.strictEqual(w.out(), 16)
  assert.deepStrictEqual(w.calls.filter(c => c[0] === 'fetch').map(c => [c[1], c[2]]), [['stone', 10], ['cobblestone', 6]])
  assert.deepStrictEqual(w.calls.filter(c => c[0] === 'smelt').map(c => c[2]), [6])
  assert.strictEqual(w.bag.coal || 0, 0)
})

test('fuel: the shortfall comes from the configured fuel chest, only what the batch burns', async () => {
  const w = world({ bag: {}, fuel: { charcoal: 10 } })
  const st = {}
  const r = await runBricks(w.io, cfg({ target: 16 }), st)
  assert.strictEqual(r.status, 'target')
  assert.strictEqual(w.fuelLeft(), 8, 'two charcoal for 16 cobblestone, no more')
  assert.strictEqual(st.totals.fetchedFuel, 2)
  assert.strictEqual(w.bag.charcoal || 0, 0)
})

test('no fuel and no fuel chest: stops before smelting and gives the cobblestone back', async () => {
  const w = world({ bag: {} })
  const st = {}
  const r = await runBricks(w.io, cfg({ target: 16, fuel: undefined }), st)
  assert.strictEqual(r.status, 'no-fuel')
  assert.strictEqual(w.n('smelt'), 0)
  assert.strictEqual(w.inputLeft('cobblestone'), 128, 'the fetched cobblestone went back to the input chest')
  assert.strictEqual(w.bag.cobblestone || 0, 0)
  assert.strictEqual(st.totals.returned, 16)
})

test('no furnace set, or the furnace missing: cobblestone is never smelted elsewhere and goes back', async () => {
  for (const o of [{ furnace: undefined }, {}]) {
    const w = world({ bag: { coal: 4 }, furnace: false })
    const r = await runBricks(w.io, cfg({ target: 16, ...o }), {})
    assert.strictEqual(r.status, 'no-furnace')
    assert.strictEqual(w.n('smelt'), 0)
    assert.strictEqual(w.inputLeft('cobblestone'), 128)
  }
})

test('an empty or refused input chest stops without crafting; an output chest that fills stores what fits and drops nothing', async () => {
  const w = world({ bag: { coal: 2 }, input: {} })
  const r = await runBricks(w.io, cfg({ target: 16 }), {})
  assert.strictEqual(r.status, 'no-input')
  assert.strictEqual(w.n('craft'), 0)
  const w2 = world({ bag: { coal: 2 }, refuseFetch: true })
  assert.strictEqual((await runBricks(w2.io, cfg({ target: 16 }), {})).status, 'fetch-refused')
  assert.strictEqual(w2.n('craft'), 0)
  const w3 = world({ bag: { coal: 4 }, output: chest({ dirt: 26 * 64, stone_bricks: 60 }) })
  const st3 = {}
  const r3 = await runBricks(w3.io, cfg({ target: 200 }), st3)
  assert.strictEqual(r3.status, 'output-full')
  assert.strictEqual(w3.out(), 64)
  assert.strictEqual(w3.bag.stone_bricks, 12, 'the 12 that did not fit stay in the bag')
  assert.strictEqual(st3.owed, 12)
  assert.strictEqual(w3.out() - 60 + w3.bag.stone_bricks, st3.totals.crafted, 'conservation: everything made is in the chest or the bag')
})

test('two failed crafts stop the loop instead of spending input forever', async () => {
  const w = world({ bag: { coal: 4 }, craftOk: false })
  const st = {}
  const r = await runBricks(w.io, cfg({ target: 32 }), st)
  assert.strictEqual(r.status, 'stalled')
  assert.strictEqual(w.n('craft'), 2)
  assert.strictEqual(w.inputLeft('cobblestone') + (w.bag.cobblestone || 0), 128 - 16, 'one batch smelted; nothing else taken')
  assert.strictEqual(w.bag.stone || 0, 0, 'the job stone went back to the input chest')
  assert.strictEqual(w.inputLeft('stone'), 16)
})

test('cancellation mid-run keeps the state; a resumed run finishes the order without refetching', async () => {
  let stopNow = false
  const w = world({ bag: { coal: 4 }, abortAt: () => stopNow })
  const st = {}
  const origSmelt = w.io.smelt
  let smelts = 0
  w.io.smelt = async (...a) => { const r = await origSmelt(...a); if (++smelts === 2) stopNow = true; return r }
  await assert.rejects(runBricks(w.io, cfg({ target: 32 }), st), { name: 'AbortError' })
  assert.strictEqual(w.out(), 16)
  assert.strictEqual(st.held.stone, 16, 'the second batch\'s stone is recorded as the job\'s')
  stopNow = false
  const fetches = w.n('fetch')
  const r = await runBricks(w.io, cfg({ target: 32 }), st, { resumed: true })
  assert.strictEqual(r.status, 'target')
  assert.strictEqual(r.cycles, 2)
  assert.strictEqual(w.out(), 32)
  assert.strictEqual(w.n('fetch'), fetches, 'the held stone was crafted, nothing taken again')
  assert.strictEqual(w.inputLeft('cobblestone'), 96)
})

test('another deposit cannot inflate the brick order credit', async () => {
  const scene = world({ input: { stone: 16 } })
  const store = scene.io.store
  scene.io.store = async (...args) => {
    await store(...args)
    scene.chests[k(POS.output)].stacks[0].count += 8
  }
  const state = {}
  await runBricks(scene.io, cfg({ target: 16 }), state)
  assert.strictEqual(scene.out(), 24)
  assert.strictEqual(state.totals.deposited, 16)
})

test('interruption after a deposit cannot leave a claim on personal bricks', async () => {
  const scene = world({ input: { stone: 16 }, bag: { stone_bricks: 5 } })
  const store = scene.io.store
  scene.io.store = async (...args) => { await store(...args); throw new Error('interrupted') }
  const state = {}
  await assert.rejects(runBricks(scene.io, cfg({ target: 16 }), state), /interrupted/)
  assert.strictEqual(state.owed, 0)
  assert.strictEqual(scene.bag.stone_bricks, 5)
  assert.strictEqual(state.totals.deposited, 0)
})

test('config: the input and output chests are required', async () => {
  const r = await runBricks(world().io, { target: 5 }, {})
  assert.strictEqual(r.status, 'not-configured')
  assert.match(r.why, /input and output/)
})

// ---------------- the module: opt-in, commands, new demand, permissions passed to the skills ----------------
function fakeApi() {
  const os = require('os'), path = require('path'), fs = require('fs')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bricks-'))
  const said = [], submitted = [], cancelled = [], cmds = [], routines = []
  let t = 1000000
  const api = {
    bot: { inventory: { emptySlotCount: () => 30 } }, PRIORITY: { FURNACE: 30, FURNACE_IDLE: 9 },
    scheduler: { submit: (x) => { submitted.push(x); return x }, cancel: (key, why) => cancelled.push([key, why]), routine: (r) => routines.push(r) },
    say: (x) => said.push(x), log: () => {}, statePath: (f) => path.join(dir, f), now: () => t,
    commands: { add: (c) => cmds.push(c) }
  }
  return { api, said, submitted, cancelled, cmds, routines, dir, advance: (ms) => { t += ms } }
}

test('module: off by default, chests and order by chat, stop closes the order; nothing starts on its own', () => {
  const register = require('../brain/bricks')
  const f = fakeApi()
  const h = register(f.api)
  h.start()
  assert.strictEqual(f.submitted.length, 0, 'not started without Walter')
  assert.strictEqual(f.routines[0].enabledFn(), false, 'the new-demand check is off until an order is open')
  const cmd = f.cmds[0]
  const say = (t) => { assert.ok(cmd.match('OGWO', t), t); cmd.run('OGWO', t, t) }
  say('bricks order 48')
  assert.match(f.said.at(-1), /need chests first/)
  assert.strictEqual(f.submitted.length, 0)
  say('bricks input 0 64 0'); say('bricks output at 4 64 0'); say('bricks furnace -2, 64, 0'); say('bricks fuel chest 6 64 0')
  assert.deepStrictEqual(h.state().config.furnace, [-2, 64, 0]); assert.deepStrictEqual(h.state().config.fuel, [6, 64, 0])
  say('bricks order 48')
  assert.strictEqual(f.submitted.length, 1)
  assert.strictEqual(f.submitted[0].name, 'bricks'); assert.strictEqual(f.submitted[0].priority, 30); assert.strictEqual(f.submitted[0].onUserStop, 'park')
  assert.strictEqual(h.state().config.target, 48); assert.strictEqual(h.state().open, true)
  say('bricks order 64')
  assert.strictEqual(h.state().config.target, 64)
  say('bricks stop')
  assert.deepStrictEqual(f.cancelled.at(-1), ['bricks', 'cancelled'])
  assert.strictEqual(h.state().open, false)
  say('bricks status')
  assert.match(f.said.at(-1), /Bricks order closed: target 64/)
  assert.ok(!cmd.match('OGWO', 'craft stone bricks') && !cmd.match('OGWO', 'make 64 stone bricks'), 'the crafting module keeps its own phrases')
  assert.ok(!cmd.match('OGWO', 'build the tower'))
})

test('module: an open order met earlier is checked again for new demand, idle only, at most every 20 minutes; a stop needing Walter is not', () => {
  const register = require('../brain/bricks')
  const f = fakeApi()
  const h = register(f.api)
  const r = f.routines[0]
  assert.strictEqual(r.idleOnly, true); assert.strictEqual(r.priority, 9)
  const s = h.state()
  s.open = true; s.active = false; s.checkedAt = 1000000; s.run.lastStop = { status: 'target', why: 'met' }
  assert.strictEqual(r.enabledFn(), true)
  assert.strictEqual(r.due(), false, 'just checked')
  f.advance(register.RECHECK_MS)
  assert.strictEqual(r.due(), true)
  const def = r.make()
  assert.strictEqual(def.name, 'bricks'); assert.strictEqual(def.key, 'bricks')
  s.run.lastStop = { status: 'fetch-refused', why: 'private' }
  assert.strictEqual(r.due(), false, 'a refused or unreachable chest waits for Walter')
  s.run.lastStop = { status: 'target' }; s.active = true
  assert.strictEqual(r.due(), false, 'not while a run is queued')
  s.active = false; s.open = false
  assert.strictEqual(r.due(), false)
})

test('module io: walks without digging, keeps the work zone, takes input with the chest permission, crafts in the bag only, smelts only at the configured furnace', async () => {
  const { makeIo } = require('../brain/bricks')
  const { Vec3 } = require('vec3')
  const calls = []
  let furnaceAt = new Vec3(2, 64, 0)
  let bricks = 5
  const S = {
    block: (p) => ({ name: p.x === 2 ? 'furnace' : 'chest', position: p }),
    inZone: () => true,
    eye: () => new Vec3(10, 64, 0), canSee: () => true, isAbort: () => false, closeWindows: () => {},
    lookAtGoal: (p, r) => ({ pos: p, r }),
    goto: async (g, o) => { calls.push(['goto', o]); S.eye = () => new Vec3(g.pos.x + 1, g.pos.y, g.pos.z); return { ok: true } },
    furnaceNear: () => ({ position: furnaceAt }),
    fetch: async (...a) => { calls.push(['fetch', ...a]); return 8 },
    store: async (...a) => { calls.push(['store', ...a]); return 8 },
    smelt: async (...a) => { calls.push(['smelt', ...a]); return 8 },
    craft: async (...a) => { calls.push(['craft', ...a]); return true },
    count: (n) => (n === 'stone_bricks' ? bricks : 0)
  }
  const io = makeIo({ bot: { inventory: { emptySlotCount: () => 30 } }, S, ctx: { checkpoint() {} } })
  assert.strictEqual(await io.goto([0, 64, 0]), true)
  assert.deepStrictEqual(calls[0][1], { dig: false, escalate: false, ms: 60000 })
  await io.fetch([0, 64, 0], 'cobblestone', 8)
  assert.deepStrictEqual(calls.at(-1), ['fetch', [0, 64, 0], [{ name: 'cobblestone', count: 8 }], { allowed: true }])
  await io.craft('stone_bricks', 3)
  assert.deepStrictEqual(calls.at(-1), ['craft', 'stone_bricks', 5 + 12, { noTable: true, onHandOnly: true }])
  assert.strictEqual(await io.atFurnace([2, 64, 0]), true)
  // out of reach: no chest is opened through a wall or from afar
  S.eye = () => new Vec3(40, 64, 0)
  const before = calls.length
  assert.strictEqual(await io.fetch([0, 64, 0], 'cobblestone', 8), 0)
  assert.strictEqual(await io.store([4, 64, 0], 'stone_bricks', 8), 0)
  assert.strictEqual(calls.length, before)
  // outside the work zone: nothing at all
  S.inZone = () => false
  assert.strictEqual(await io.goto([0, 64, 0]), false)
  assert.strictEqual(await io.atFurnace([2, 64, 0]), false)
  assert.deepStrictEqual((await io.readChest([0, 64, 0])).error, 'not in reach or not in view')
  assert.strictEqual(calls.length, before)
  S.inZone = () => true
  furnaceAt = new Vec3(3, 64, 0)
  assert.strictEqual(await io.atFurnace([2, 64, 0]), false, 'another furnace in reach is not the configured one')
})

test('module: an idle check speaks only when something changed; a stop that needs Walter closes the order', () => {
  const { silent, keepsOpen } = require('../brain/bricks')
  assert.strictEqual(silent({ quiet: true, cycles: 0, status: 'no-input', last: 'no-input', open: true }), true, 'no repeated "no input" every 20 minutes')
  assert.strictEqual(silent({ quiet: true, cycles: 0, status: 'target', last: 'target', open: true }), true)
  assert.strictEqual(silent({ quiet: true, cycles: 2, status: 'target', last: 'target', open: true }), false, 'new demand was made: say so')
  assert.strictEqual(silent({ quiet: true, cycles: 0, status: 'no-input', last: 'target', open: true }), false, 'a new stop is reported once')
  assert.strictEqual(silent({ quiet: true, cycles: 0, status: 'unreachable', last: 'target', open: false }), false)
  assert.strictEqual(silent({ quiet: false, cycles: 0, status: 'target', last: 'target', open: true }), false, 'Walter\'s own order always answers')
  for (const st of ['target', 'output-full', 'no-input', 'no-fuel', 'max-cycles']) assert.strictEqual(keepsOpen(st), true, st)
  for (const st of ['unreachable', 'fetch-refused', 'no-furnace', 'bag-full', 'stalled', 'not-configured']) assert.strictEqual(keepsOpen(st), false, st)
})
