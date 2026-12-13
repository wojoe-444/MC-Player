// brain/kits (issue #738, CIV-23): expedition kits from the shared warehouse, verified in the kit chest, and replaced after a simulated remote loss.
// Serial, offline, deterministic. Part 1 drives the pure loop (brain/kits/kit.js over brain/warehouse/restock.js) in a fixture world with a real
// reservation book file and a fake clock that moves 1 s per walk and per chest action. Part 2 drives the module by chat, over the real autopilot
// body skills (S.fetch, S.store and their skill contracts) in the mock bot's world.
// Provisional fixture assumptions: a chest slot holds 64 of anything (tools too, in part 1); a fetch moves items from a chest into the bag and a
// store the other way; the bag never fills unless a test says so; a loss is simulated by taking the kit out of the kit chest between runs.
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { Vec3 } = require('vec3')
const { openBook } = require('../brain/warehouse/book')
const { runKit, normalizeKit, openRequest, unblock, category, PRESET } = require('../brain/kits/kit')

const W1 = [0, 64, 0], W2 = [1, 64, 0], KIT = [6, 64, 0]
const k = (p) => p.join(',')
const tmpBook = () => openBook(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'kits-')), 'book.json'))

function chest(contents = {}, slots = 27) {
  const stacks = []
  for (const [name, n] of Object.entries(contents)) for (let left = n; left > 0; left -= 64) stacks.push({ name, count: Math.min(64, left) })
  return { slots, stacks }
}
function world(chests) {
  const w = { chests: {} }
  for (const [p, c] of chests) w.chests[k(p)] = c
  w.count = (p, name) => w.chests[k(p)].stacks.filter(s => s.name === name).reduce((a, s) => a + s.count, 0)
  w.all = (p) => { const t = {}; for (const s of w.chests[k(p)].stacks) t[s.name] = (t[s.name] || 0) + s.count; return t }
  w.put = (p, name, n) => {
    const box = w.chests[k(p)]; let left = n
    for (const s of box.stacks) if (s.name === name && s.count < 64 && left > 0) { const m = Math.min(64 - s.count, left); s.count += m; left -= m }
    while (left > 0 && box.stacks.length < box.slots) { const m = Math.min(64, left); box.stacks.push({ name, count: m }); left -= m }
    return n - left
  }
  w.take = (p, name, n) => {
    const box = w.chests[k(p)]; let got = 0
    for (const s of box.stacks) if (s.name === name && got < n) { const m = Math.min(s.count, n - got); s.count -= m; got += m }
    box.stacks = box.stacks.filter(s => s.count > 0); return got
  }
  return w
}
function botIn(w, { bag = {}, hooks = {}, abortAt = null } = {}) {
  const b = { bag: { ...bag }, calls: [], clock: 1e6 }
  const add = (n, c) => { b.bag[n] = (b.bag[n] || 0) + c; if (b.bag[n] <= 0) delete b.bag[n] }
  b.now = () => b.clock
  b.add = add
  b.io = {
    checkpoint() { if (abortAt && abortAt(b)) { abortAt = null; const e = new Error('aborted: user-stop'); e.name = 'AbortError'; throw e } },
    count: (n) => b.bag[n] || 0,
    freeSlots: () => 30,
    goto: async (pos) => { b.clock += 1000; b.calls.push(['goto', k(pos)]); if (hooks.afterGoto) await hooks.afterGoto(pos, b); return !!w.chests[k(pos)] },
    readChest: async (pos) => { b.clock += 1000; b.calls.push(['read', k(pos)]); const box = w.chests[k(pos)]; return { stacks: box.stacks.map(s => ({ ...s })), free: box.slots - box.stacks.length } },
    fetch: async (pos, name, n) => {
      b.clock += 1000; b.calls.push(['fetch', k(pos), name, n])
      const got = w.take(pos, name, n); add(name, got)
      if (hooks.afterFetch) await hooks.afterFetch(pos, name, got, b)
      return got
    },
    store: async (pos, name, n) => {
      b.clock += 1000; b.calls.push(['store', k(pos), name, n])
      const m = w.put(pos, name, Math.min(n, b.bag[name] || 0)); add(name, -m); return m
    }
  }
  return b
}
const fetched = (b, from = 0) => {
  const t = {}
  for (const c of b.calls.slice(from)) if (c[0] === 'fetch') t[c[2]] = (t[c[2]] || 0) + c[3]
  return t
}
const kitOf = (w) => Object.fromEntries(PRESET.map(l => [l.item, w.count(KIT, l.item)]))

test('acceptance: a kit is packed from the warehouse above its reserve, verified in the chest, lost on an expedition and replaced', async () => {
  const w = world([
    [W1, chest({ bread: 40, iron_pickaxe: 3, torch: 80, shulker_box: 1, elytra: 1 })],
    [W2, chest({ cobblestone: 128 })],
    [KIT, chest({ torch: 10, shulker_box: 1 })]           // a few torches already there, and the human's own shulker box
  ])
  const book = tmpBook()
  const source = { warehouse: [W1, W2], keep: { bread: 8, torch: 16 } }
  const config = { kitChest: KIT, loadout: PRESET }
  const b = botIn(w, { bag: { bread: 5, charcoal: 2 } }), st = {}
  const opts = () => ({ book, by: 'A', source, now: b.now })

  // 1. the first kit, requested at t0
  openRequest(st, 'start', b.now)
  const t0 = b.clock
  const r1 = await runKit(b.io, config, st, opts())
  assert.strictEqual(r1.status, 'ready', r1.why)
  assert.deepStrictEqual(kitOf(w), { bread: 16, iron_pickaxe: 1, torch: 32, cobblestone: 64 })
  assert.deepStrictEqual(fetched(b), { bread: 16, iron_pickaxe: 1, torch: 22, cobblestone: 64 }, 'the 10 torches already in the kit chest were not fetched again')
  assert.strictEqual(r1.record.readinessMs, b.clock - t0, 'readiness: request to the verified read of the kit chest')
  assert.ok(r1.record.readinessMs > 0)
  assert.deepStrictEqual(r1.record.lines.map(l => [l.item, l.category, l.before, l.after]),
    [['bread', 'food', 0, 16], ['iron_pickaxe', 'tools', 0, 1], ['torch', 'light', 10, 32], ['cobblestone', 'blocks', 0, 64]])
  assert.deepStrictEqual(b.calls.at(-1), ['read', k(KIT)], 'the last act is the verification read of the kit chest')
  assert.strictEqual(st.prov, null, 'the request is closed once the kit is verified')

  // 2. a simulated remote loss: the human took the kit on an expedition and died far away; only 5 torches came back
  for (const l of PRESET) w.take(KIT, l.item, 64)
  w.put(KIT, 'torch', 5)
  b.clock += 60000
  openRequest(st, 'replacement', b.now)
  const t1 = b.clock, mark = b.calls.length
  const r2 = await runKit(b.io, config, st, opts())
  assert.strictEqual(r2.status, 'ready', r2.why)
  assert.strictEqual(r2.record.reason, 'replacement')
  assert.deepStrictEqual(kitOf(w), { bread: 16, iron_pickaxe: 1, torch: 32, cobblestone: 64 })
  assert.deepStrictEqual(fetched(b, mark), { bread: 16, iron_pickaxe: 1, torch: 27, cobblestone: 64 }, 'only the gap: the 5 torches that came back count')
  assert.strictEqual(r2.record.readinessMs, b.clock - t1)

  // reserves, own items and irreplaceable cargo
  assert.strictEqual(w.count(W1, 'bread'), 8, 'the warehouse keeps its protected bread')
  assert.strictEqual(w.count(W1, 'torch'), 80 - 22 - 27)
  assert.ok(w.count(W1, 'torch') >= 16)
  assert.deepStrictEqual({ shulker: w.count(W1, 'shulker_box'), elytra: w.count(W1, 'elytra'), kitShulker: w.count(KIT, 'shulker_box') }, { shulker: 1, elytra: 1, kitShulker: 1 })
  assert.deepStrictEqual(b.bag, { bread: 5, charcoal: 2 }, 'the bag ends as it began: the bot\'s own food and restart fuel')
  assert.ok(!b.calls.some(c => c[0] === 'fetch' && c[1] === k(KIT)), 'nothing is ever taken from the kit chest')
  assert.ok(book.holds().every(h => h.state === 'closed' && h.why === 'delivered'))
  assert.deepStrictEqual(st.history.map(h => [h.n, h.reason, h.status, h.delivered]), [[1, 'start', 'ready', 103], [2, 'replacement', 'ready', 108]])

  // 3. a full kit asked again: read, verified, nothing fetched
  const mark2 = b.calls.length
  openRequest(st, 'start', b.now)
  const r3 = await runKit(b.io, config, st, opts())
  assert.strictEqual(r3.status, 'ready')
  assert.deepStrictEqual(fetched(b, mark2), {})
})

test('repeated failures stop: a short warehouse blocks the kit after two empty tries; the clock spans the retry until it is verified', async () => {
  const w = world([[W1, chest({ bread: 20 })], [KIT, chest()]])
  const book = tmpBook()
  const source = { warehouse: [W1], keep: { bread: 8 } }
  const config = { kitChest: KIT, loadout: [{ item: 'bread', count: 16 }] }
  const b = botIn(w), st = {}
  const run = () => runKit(b.io, config, st, { book, by: 'A', source, now: b.now })
  openRequest(st, 'replacement', b.now)
  const t0 = b.clock
  const r1 = await run()
  assert.deepStrictEqual([r1.status, w.count(KIT, 'bread'), w.count(W1, 'bread')], ['short', 12, 8], 'delivered what was free above the reserve')
  assert.match(r1.why, /bread 12\/16/)
  assert.strictEqual(st.failures, 0, 'progress is not a failure')
  const r2 = await run()
  assert.deepStrictEqual([r2.status, st.failures], ['short', 1])
  const r3 = await run()
  assert.strictEqual(r3.status, 'blocked')
  assert.match(r3.why, /2 provisionings in a row delivered nothing/)
  const n = b.calls.length
  const r4 = await run()
  assert.strictEqual(r4.status, 'blocked')
  assert.strictEqual(b.calls.length, n, 'a blocked kit does not walk, read or fetch')
  assert.strictEqual(w.count(W1, 'bread'), 8, 'the reserve held through every try')
  // Walter restocks the warehouse and says "kit retry"
  w.put(W1, 'bread', 10)
  unblock(st)
  const r5 = await run()
  assert.strictEqual(r5.status, 'ready', r5.why)
  assert.strictEqual(w.count(KIT, 'bread'), 16)
  assert.strictEqual(w.count(W1, 'bread'), 14)
  assert.strictEqual(r5.record.attempt, 4)
  assert.strictEqual(r5.record.readinessMs, b.clock - t0, 'time to readiness counts every failed try since the loss was reported')
})

test('restart reserves: the bot\'s own food and restart charcoal never go into the kit, even when it eats from the carried bread', async () => {
  const w = world([[W1, chest({ bread: 32, charcoal: 3 })], [KIT, chest()]])
  const book = tmpBook()
  const b = botIn(w, { bag: { bread: 5, charcoal: 2 }, hooks: { afterGoto: async (pos, bot) => { if (k(pos) === k(KIT) && bot.bag.bread === 21) bot.add('bread', -3) } } })   // it eats 3 on the way back
  const st = {}
  openRequest(st, 'start', b.now)
  const r = await runKit(b.io, { kitChest: KIT, loadout: [{ item: 'bread', count: 16 }, { item: 'charcoal', count: 4 }] }, st, { book, by: 'A', source: { warehouse: [W1] }, now: b.now })
  assert.strictEqual(r.status, 'short')
  assert.match(r.why, /charcoal 3\/4/)
  assert.deepStrictEqual({ bread: w.count(KIT, 'bread'), charcoal: w.count(KIT, 'charcoal') }, { bread: 16, charcoal: 3 })
  assert.deepStrictEqual(b.bag, { bread: 5, charcoal: 2 }, 'own bread and restart charcoal stay in the bag')
  const hs = book.holds().filter(h => h.item === 'bread')
  assert.deepStrictEqual(hs.map(h => [h.taken, h.delivered, h.lost]), [[16, 13, 3], [3, 3, 0]], 'the eaten bread is booked as lost, not replaced from the bot\'s own')
  assert.strictEqual(w.count(W1, 'bread'), 32 - 19)
})

test('the shared book: another consumer\'s reservation and the reserve are never packed into a kit', async () => {
  const w = world([[W1, chest({ bread: 32 })], [KIT, chest()]])
  const book = tmpBook()
  const other = book.reserve({ by: 'B', request: 'bread@5,64,0', item: 'bread', want: 20, reads: [{ chest: W1, count: 32, seq: book.seq() }], keep: 8 })
  assert.strictEqual(other.holds[0].count, 20)
  const b = botIn(w), st = {}
  openRequest(st, 'start', b.now)
  const r = await runKit(b.io, { kitChest: KIT, loadout: [{ item: 'bread', count: 16 }] }, st, { book, by: 'A', source: { warehouse: [W1], keep: { bread: 8 } }, now: b.now })
  assert.strictEqual(r.status, 'short')
  assert.strictEqual(w.count(KIT, 'bread'), 4, '32 - 20 held by B - 8 kept')
  assert.deepStrictEqual(book.active('B').map(h => [h.state, h.count]), [['held', 20]], 'B\'s reservation is untouched (a kit run releases only kit holds)')
})

test('a restart releases only the job\'s own reservations: a kit run keeps the warehouse job\'s, and the warehouse job keeps the kit\'s', async () => {
  const { runRestock } = require('../brain/warehouse/restock')
  const { ownsKitHold } = require('../brain/kits/kit')
  const FARM = [9, 64, 0]
  const setup = () => {
    const w = world([[W1, chest({ bread: 64 })], [KIT, chest()], [FARM, chest()]])
    const book = tmpBook()
    const read = () => [{ chest: W1, count: 64, seq: book.seq() }]
    book.reserve({ by: 'A', request: 'kit:bread', item: 'bread', want: 5, reads: read() })            // left by a kit run that was paused
    book.reserve({ by: 'A', request: 'bread@9,64,0', item: 'bread', want: 7, reads: read() })         // left by a paused warehouse run
    return { w, book }
  }
  {
    const { w, book } = setup(), b = botIn(w), st = {}
    openRequest(st, 'start', b.now)
    const r = await runKit(b.io, { kitChest: KIT, loadout: [{ item: 'bread', count: 4 }] }, st, { book, by: 'A', source: { warehouse: [W1] }, now: b.now })
    assert.strictEqual(r.status, 'ready')
    assert.deepStrictEqual(book.holds().filter(h => h.why === 'restart').map(h => h.request), ['kit:bread'])
    assert.deepStrictEqual(book.active('A').map(h => [h.request, h.state]), [['bread@9,64,0', 'held']], 'the warehouse job\'s reservation stays held')
  }
  {
    const { w, book } = setup(), b = botIn(w)
    await runRestock(b.io, { warehouse: [W1], requests: [{ chest: FARM, item: 'bread', level: 1 }] }, {}, { book, by: 'A', ownsHold: (h) => !ownsKitHold(h) })
    assert.deepStrictEqual(book.holds().filter(h => h.why === 'restart').map(h => h.request), ['bread@9,64,0'])
    assert.deepStrictEqual(book.active('A').map(h => [h.request, h.state]), [['kit:bread', 'held']], 'the kit\'s reservation stays held')
  }
})

for (const eaten of [0, 3]) test(`interrupted withdrawal: preserve personal bread after eating ${eaten} while paused`, async () => {
  const w = world([[W1, chest({ bread: 32 })], [KIT, chest()]])
  const book = tmpBook()
  let fetchedOnce = false
  const b = botIn(w, { bag: { bread: 5 }, hooks: { afterFetch: async () => { fetchedOnce = true } }, abortAt: () => fetchedOnce })
  const st = {}
  const run = () => runKit(b.io, { kitChest: KIT, loadout: [{ item: 'bread', count: 16 }] }, st, { book, by: 'A', source: { warehouse: [W1] }, now: b.now })
  openRequest(st, 'start', b.now)
  await assert.rejects(run(), /aborted/)
  assert.deepStrictEqual([b.bag.bread, st.restock.carry.map(c => c.n)], [21, [16]])
  b.add('bread', -eaten)
  const mark = b.calls.length
  const r = await run()
  assert.strictEqual(r.status, 'ready', r.why)
  assert.deepStrictEqual(fetched(b, mark), eaten ? { bread: eaten } : {}, 'only missing cargo is fetched again')
  assert.deepStrictEqual([w.count(KIT, 'bread'), b.bag.bread, w.count(W1, 'bread')], [16, 5, 16 - eaten])
  assert.strictEqual(r.record.attempt, 2)
})

test('irreplaceable cargo is never a kit line; categories cover food, tools, light and blocks', () => {
  const c = normalizeKit({ kitChest: KIT, loadout: [{ item: 'elytra', count: 1 }, { item: 'white_shulker_box', count: 1 }, { item: 'shulker_box', count: 1 }, { item: 'netherite_sword', count: 1 }, { item: 'totem_of_undying', count: 1 }, { item: 'bread', count: 8 }, { item: 'bread', count: 12 }, { item: 'torch', count: 0 }] })
  assert.deepStrictEqual(c.loadout, [{ item: 'bread', count: 12, category: 'food' }], 'a repeated line keeps the last count; zero counts are dropped')
  assert.deepStrictEqual(c.refused.map(r => r.item), ['elytra', 'white_shulker_box', 'shulker_box', 'netherite_sword', 'totem_of_undying'])
  assert.deepStrictEqual(PRESET.map(l => category(l.item)), ['food', 'tools', 'light', 'blocks'])
  assert.deepStrictEqual(['cooked_beef', 'stone_axe', 'lantern', 'oak_planks', 'string'].map(category), ['food', 'tools', 'light', 'blocks', 'other'])
})

test('not configured: no kit chest, no loadout or no warehouse chests stops before walking anywhere, without counting as a failure', async () => {
  const w = world([[W1, chest({ bread: 32 })], [KIT, chest()]])
  const b = botIn(w), book = tmpBook()
  for (const [config, source, re] of [
    [{ loadout: PRESET }, { warehouse: [W1] }, /kit chest/],
    [{ kitChest: KIT, loadout: [{ item: 'elytra', count: 1 }] }, { warehouse: [W1] }, /loadout is empty/],
    [{ kitChest: KIT, loadout: PRESET }, { warehouse: [KIT] }, /warehouse has no chests/]
  ]) {
    const st = {}
    const r = await runKit(b.io, config, st, { book, by: 'A', source, now: b.now })
    assert.strictEqual(r.status, 'not-configured')
    assert.match(r.why, re)
    assert.strictEqual(st.failures, 0)
  }
  assert.deepStrictEqual(b.calls, [])
})

// ---- part 2: the module by chat, over the real body skills ----
const { rig, fakeCtx } = require('./treefarm.helpers')
const makeSkills = require('../brain/autopilot/skills')
const los = require('../brain/los')

function bodySkills(bot, dir) {
  bot.clickWindow = async () => {}
  bot.closeWindow = () => {}
  const api = { statePath: (f) => path.join(dir, f), log() {}, say() {}, safehand: { ensureSafeForMove: async () => {} } }
  const S = makeSkills({ bot, api, log() {} })
  clearInterval(bot._resyncTimer); clearInterval(bot._hotbarTimer)
  S.wait = async () => {}
  S.resyncInventory = async () => {}
  // walking is a step to the nearest open cell in reach and in view of the target (pathfinding is not what this test is about)
  const air = (c) => bot.blockAt(c).name === 'air'
  const standable = (c) => air(c) && air(c.offset(0, 1, 0)) && bot.blockAt(c.offset(0, -1, 0)).boundingBox === 'block'
  S.goto = async (goal) => {
    const t = goal.pos || goal
    const target = new Vec3(Math.floor(t.x), Math.floor(t.y), Math.floor(t.z))
    const block = bot.blockAt(target)
    const cells = []
    for (let dx = -3; dx <= 3; dx++) for (let dz = -3; dz <= 3; dz++) for (let dy = -1; dy <= 1; dy++) {
      const c = target.offset(dx, dy, dz)
      if (!standable(c)) continue
      const feet = c.offset(0.5, 0, 0.5)
      if (los.eyeOf(bot, feet).distanceTo(target.offset(0.5, 0.5, 0.5)) > 4.2) continue
      cells.push({ feet, d: feet.distanceTo(target) })
    }
    cells.sort((a, b) => a.d - b.d)
    const spot = cells.find(c => bot.losFrom(los.eyeOf(bot, c.feet), block))
    if (!spot) return { ok: false, why: 'no standing cell in reach and in view' }
    bot.entity.position = spot.feet
    bot.actions.push(['walk', k([target.x, target.y, target.z])])
    return { ok: true }
  }
  return S
}
// a loss on the expedition: the kit chest is emptied (by withdrawing into the bag and taking those items away again)
async function loseKit(bot, pos) {
  const { mcData } = require('./mock-bot')
  const w = await bot.openContainer(bot.blockAt(new Vec3(...pos)))
  for (const [n, c] of Object.entries(bot.chestItems(...pos))) { await w.withdraw(mcData.itemsByName[n].id, null, c); bot.take(n, c) }
  w.close()
}
function moduleHost(bot, dir) {
  const said = [], submitted = [], cmds = []
  let clock = 1e9
  const api = {
    bot, PRIORITY: { FURNACE: 30, FURNACE_IDLE: 9 },
    scheduler: { submit: (t) => { submitted.push(t); return t }, cancel: () => {}, routine: () => {} },
    say: (t) => said.push(t), log: () => {}, statePath: (f) => path.join(dir, f), now: () => clock,
    warehouseBook: path.join(dir, 'shared', 'warehouse-book.json'),
    commands: { add: (c) => cmds.push(c) }
  }
  const chat = (text) => {
    const c = cmds.find(x => x.match('Player', text))
    assert.ok(c, `no module answers "${text}"`)
    c.run('Player', text, text)
    return said.at(-1)
  }
  const runQueued = async () => {
    const t = submitted.shift()
    assert.ok(t, 'a task was queued')
    clock += 90000          // the task waits its turn and walks: the readiness clock runs from the chat request
    await t.run(fakeCtx())
    assert.strictEqual(submitted.length, 0)
    return said.at(-1)
  }
  return { api, said, chat, runQueued, submitted }
}

test('module: "kit preset", "kit start", a loss and "kit lost" over the real fetch and store skills; the warehouse reserve and own bag hold', async () => {
  const WH = [4, 64, 4], BOX = [8, 64, 4]
  const r = rig({ pos: [6.5, 64, 6.5], inv: { bread: 5, charcoal: 2 }, storage: false, depositStub: false })
  const { bot } = r
  const prevRegistry = process.env.BOT_REGISTRY
  try {
    bot.addChest(...WH, 54, { bread: 40, iron_pickaxe: 2, torch: 80, cobblestone: 128, elytra: 1 })
    bot.addChest(...BOX, 27, { torch: 10 })
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kits-mod-'))
    process.env.BOT_REGISTRY = path.join(dir, 'no-registry.json')       // no private-chest registry from this machine
    bot._ap = { S: bodySkills(bot, dir) }
    const host = moduleHost(bot, dir)
    const mods = { warehouse: require('../brain/warehouse')(host.api), kits: require('../brain/kits')(host.api) }
    host.chat(`warehouse chest ${WH.join(' ')}`)
    host.chat('warehouse keep bread 8')
    assert.match(host.chat('kit start'), /needs a chest first/)
    host.chat(`kit chest ${BOX.join(' ')}`)
    assert.match(host.chat('kit preset'), /16 bread, 1 iron_pickaxe, 32 torch, 64 cobblestone/)
    assert.match(host.chat('kit add elytra 1'), /cannot be replaced/)
    assert.match(host.chat('kit start'), /Packing the kit/)
    assert.match(await host.runQueued(), /^Kit ready in 1m 30s, checked in the chest: 16 bread, 1 iron_pickaxe, 32 torch, 64 cobblestone\.$/)
    const inBox = () => bot.chestItems(...BOX)
    assert.deepStrictEqual(inBox(), { torch: 32, bread: 16, iron_pickaxe: 1, cobblestone: 64 })
    // the remote loss: everything in the kit chest went on the expedition and did not come back
    await loseKit(bot, BOX)
    assert.deepStrictEqual(inBox(), {})
    assert.match(host.chat('kit lost'), /Replacing the lost kit/)
    assert.match(await host.runQueued(), /^Kit replaced in 1m 30s/)
    assert.deepStrictEqual(inBox(), { bread: 16, iron_pickaxe: 1, torch: 32, cobblestone: 64 })
    const wh = bot.chestItems(...WH)
    assert.deepStrictEqual(wh, { bread: 8, torch: 80 - 22 - 32, elytra: 1 }, 'bread at its reserve, pickaxes and cobblestone used up, the elytra untouched')
    assert.deepStrictEqual([bot.count('bread'), bot.count('charcoal')], [5, 2], 'own food and restart fuel stay in the bag')
    // a third kit with the warehouse at its reserve: short, then blocked after two empty tries
    // a second loss with the warehouse out of bread (at its reserve) and pickaxes: short (the torches it still has are progress), then blocked
    await loseKit(bot, BOX)
    host.chat('kit lost')
    assert.match(await host.runQueued(), /^Kit short: bread 0\/16 .*iron_pickaxe 0\/1 .*torch 26\/32 .*cobblestone 0\/64/)
    host.chat('kit start')
    assert.match(await host.runQueued(), /^Kit short/)
    host.chat('kit start')
    assert.match(await host.runQueued(), /^Kit blocked: 2 provisionings in a row delivered nothing/)
    assert.match(host.chat('kit start'), /^Kit blocked/)
    assert.strictEqual(host.submitted.length, 0, 'a blocked kit queues nothing')
    assert.deepStrictEqual(bot.chestItems(...WH), { bread: 8, elytra: 1 }, 'the reserve held through every try')
    assert.deepStrictEqual(inBox(), { torch: 26 })
    assert.match(host.chat('kit status'), /blocked.*open request \(replacement, 3 tries\)/)
    assert.deepStrictEqual(mods.kits.book.active(), [], 'every reservation settled')
    const records = bot._ap.S.contract.history().filter(x => x.skill === 'fetch' || x.skill === 'store')
    assert.ok(records.length > 0 && records.every(x => x.status === 'success' && x.verified === 'checked'), JSON.stringify(records.find(x => x.status !== 'success' || x.verified !== 'checked')))
  } finally {
    if (prevRegistry === undefined) delete process.env.BOT_REGISTRY; else process.env.BOT_REGISTRY = prevRegistry
    r.stop(); try { bot.emit('end') } catch {}
  }
})

test('through brain/index.js: the module loads after the warehouse, answers "kit" phrases, adds no routine and starts nothing by itself', async () => {
  const attachBrain = require('../brain')
  const r = rig({ storage: false, depositStub: false })
  const said = []
  const brain = attachBrain({
    bot: r.bot, say: (t) => said.push(t), goals: r.bot.goals, tryGoto: r.bot.tryGoto, stopNav() {}, navigateRaw() {}, navActive: () => false, handleCommand: () => false,
    farm: { isBusy: () => false, stop() {}, async harvest() {}, async storeCrops() {} }, excavation: { isRunning: () => false, stop() {} }, routines: { farm: false, lastFarmRun: 0 }, saveRoutines() {},
    jobs: { async bedRoutine() {} }, dir: r.dir, stateDir: path.join(r.dir, 'state'), idleAfterMs: 30,
    moduleEntries: ['charcoal', 'warehouse', 'kits'].map(n => ({ name: n, path: path.join(__dirname, '..', 'brain', n, 'index.js') }))
  })
  try {
    assert.ok(!brain.status().logTail.some(l => /BRAIN_MODULE_ERROR/.test(l)), brain.status().logTail.join(' / '))
    assert.ok(!brain.scheduler.status().routines.some(x => /kit/.test(x.name)), 'no routine: a kit is only packed on request')
    const route = (t) => brain.route('OGWO', t, { handleCommand: () => false })
    route('kit chest 1 64 1'); route('kit preset'); route('kit status')
    assert.match(said.at(-1), /^Kit idle: chest 1 64 1, 16 bread, 1 iron_pickaxe, 32 torch, 64 cobblestone\.$/, said.join(' | '))
    assert.ok(brain.scheduler.idle(), 'nothing queued')
  } finally { brain.stop(); r.stop(); try { r.bot.emit('end') } catch {} }
})
