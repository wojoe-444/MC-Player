// Two real Node processes (ozo and smeo, test/coord-settlement.worker.js) run the real coordination loop (brain/coord: runCoord over the
// bricks, restock, kits and trade order jobs, that is runBricks, runRestock, runKit and runOrder) against ONE shared settlement plan, ONE shared
// warehouse book and ONE fixture world, each a JSON file on disk behind its own exclusive lock (issues #739, #738, #740, #733).
//   1. a compounding settlement: the trade order starts from zero emeralds and sells surplus warehouse carrots to buy an iron pickaxe; the
//      expedition kit takes that pickaxe from the order chest, so the order buys again; a human loses the kit and both bots replace it;
//   2. a bot crashes (process exit) mid-replacement holding a live claim, warehouse reservations and carried cargo: the other bot waits for the
//      lease, refuses its stale read, re-reads and finishes the kit; the crashed bot, restarted, hands its cargo back;
//   3. the same, interrupted instead of crashed: the claim is released at once and the other bot takes over without waiting.
// Offline and serial: no Minecraft, no server, no bots, no live data. Each worker process has its own fixed clock. What is asserted holds
// for every interleaving of the two processes: the chests, bags and villager counters read from the world file, never the jobs' own records.
// Fixture assumptions (not evidence): see the worker. A census closes every scenario: chests + bags = supplied + bought - paid - lost, with
// no take below a protected reserve, no item of the bots' own spent, no reservation left open and every villager trade in both ledgers.
'use strict'
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawn } = require('child_process')
const { acquire } = require('../brain/board/store')
const { openPlan } = require('../brain/coord/plan')
const { openBook } = require('../brain/warehouse/book')
const { kitStock } = require('../brain/coord/jobs')

const WORKER = path.join(__dirname, 'coord-settlement.worker.js')
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'coord-settlement-'))
test.after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }) } catch { /* the os cleans it */ } })

const NOW = 1_000_000
const MINUTE = 60 * 1000
const W1 = [0, 64, 0], W2 = [2, 64, 0], IN = [4, 64, 0], OUT = [6, 64, 0], ORDER = [12, 64, 0], KIT = [14, 64, 0], FARM = [16, 64, 0]
const k = (p) => p.join(',')
const LOADOUT = [{ item: 'bread', count: 16 }, { item: 'iron_pickaxe', count: 1 }, { item: 'torch', count: 32 }, { item: 'cobblestone', count: 64 }]
const KIT_LEVEL = LOADOUT.reduce((a, l) => a + l.count, 0)
const KEEP = { carrot: 32, emerald: 2, bread: 8, torch: 16, cobblestone: 16 }
const OWN = { bread: 5 }
const BOTS = ['ozo', 'smeo']
let folders = 0

const stacks = (contents) => {
  const out = []
  for (const [name, n] of Object.entries(contents)) for (let left = n; left > 0; left -= 64) out.push({ name, count: Math.min(64, left) })
  return out
}
function setup(chests, { villagers = [] } = {}) {
  const dir = path.join(TMP, `run-${++folders}`)
  fs.mkdirSync(dir, { recursive: true })
  const files = { planFile: path.join(dir, 'settlement-plan.json'), bookFile: path.join(dir, 'warehouse-book.json'), worldFile: path.join(dir, 'world.json') }
  const world = { chests: {}, bags: Object.fromEntries(BOTS.map(b => [b, { ...OWN }])), furnaces: [], villagers, flows: { in: {}, out: {} }, made: {}, trades: [], ledger: [],
    watch: { chests: [k(W1), k(W2)], keep: KEEP }, breaches: [], stats: {} }
  for (const [pos, contents] of chests) world.chests[k(pos)] = { slots: 27, stacks: stacks(contents) }
  fs.writeFileSync(files.worldFile, JSON.stringify(world))
  const supplied = {}
  for (const [, contents] of chests) for (const [name, n] of Object.entries(contents)) supplied[name] = (supplied[name] || 0) + n
  for (const b of BOTS) for (const [name, n] of Object.entries(OWN)) supplied[name] = (supplied[name] || 0) + n
  const clock = { at: NOW }
  return { dir, ...files, clock, supplied, lost: {}, stateOf: (by) => path.join(dir, `${by}-coord.json`),
    plan: openPlan(files.planFile, { now: () => clock.at }), book: openBook(files.bookFile, { now: () => clock.at }) }
}
// the test reads and changes the world under the same lock as the workers (a human taking the kit on an expedition)
function withWorld(s, fn) {
  const lock = acquire(`${s.worldFile}.lock`, { waitMs: 20000 })
  assert.ok(lock.ok, 'the world lock')
  try {
    const w = JSON.parse(fs.readFileSync(s.worldFile, 'utf8'))
    const r = fn(w)
    fs.writeFileSync(s.worldFile, JSON.stringify(w))
    return r
  } finally { lock.release() }
}
const readWorld = (s) => withWorld(s, w => w)
const held = (w, pos, item) => (w.chests[k(pos)] || { stacks: [] }).stacks.filter(x => x.name === item).reduce((a, x) => a + x.count, 0)
const contents = (w, pos) => { const t = {}; for (const x of w.chests[k(pos)].stacks) t[x.name] = (t[x.name] || 0) + x.count; return t }
const loadoutOf = () => Object.fromEntries(LOADOUT.map(l => [l.item, l.count]))
const state = (s, by) => { try { return JSON.parse(fs.readFileSync(s.stateOf(by), 'utf8')) } catch { return { jobs: {} } } }

function runWorker(s, spec) {
  const full = { planFile: s.planFile, bookFile: s.bookFile, worldFile: s.worldFile, stateFile: s.stateOf(spec.by), maxBatches: 6, ...spec }
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [WORKER, JSON.stringify(full)], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    let out = '', err = ''
    child.stdout.on('data', chunk => { out += chunk }); child.stderr.on('data', chunk => { err += chunk })
    child.on('close', code => {
      try {
        const r = JSON.parse(out.trim().split('\n').pop())
        if (r.error) return reject(new Error(`worker ${spec.by}: ${r.error}\n${(r.logs || []).join('\n')}`))
        resolve({ ...r, code })
      } catch { reject(new Error(`worker ${spec.by} exited ${code}: ${err || out}`)) }
    })
  })
}
// both bots at once: each waits for the start file, so neither has a head start from its process launch
async function both(s, round, now, extra = {}) {
  const start = path.join(s.dir, `start-${round}`)
  const running = BOTS.map(by => runWorker(s, { by, now, start, ...(extra[by] || {}) }))
  await new Promise(resolve => setTimeout(resolve, 300))
  fs.writeFileSync(start, 'go')
  return running
}

// every reservation of the run is closed, and every take ended delivered or returned: nothing double-spent, nothing lost
function bookClosed(s) {
  assert.deepStrictEqual(s.book.active(), [], 'no reservation left open')
  for (const h of s.book.holds()) {
    assert.strictEqual(h.state, 'closed', JSON.stringify(h))
    assert.strictEqual(h.delivered + h.returned + h.lost, h.taken, JSON.stringify(h))
    assert.strictEqual(h.lost, 0, JSON.stringify(h))
  }
}
// the census: every item in the chests and bags is what was supplied, plus what villagers handed over and crafting made, less what villagers
// took, what crafting used and what a human lost
function census(s, w) {
  const items = new Set([...Object.keys(s.supplied), ...Object.keys(w.flows.in), ...Object.keys(w.flows.out), ...Object.keys(w.made)])
  for (const item of items) {
    const now = Object.values(w.chests).reduce((a, c) => a + c.stacks.filter(x => x.name === item).reduce((b, x) => b + x.count, 0), 0) +
      Object.values(w.bags).reduce((a, bag) => a + (bag[item] || 0), 0)
    assert.strictEqual(now, (s.supplied[item] || 0) + (w.flows.out[item] || 0) - (w.flows.in[item] || 0) + (w.made[item] || 0) - (s.lost[item] || 0), `${item} conserved`)
  }
  assert.deepStrictEqual(w.breaches, [], 'no take below a protected reserve')
  for (const by of BOTS) assert.deepStrictEqual(w.bags[by], OWN, `${by} spent none of its own items and carries no cargo`)
}

const kitTarget = (priority, warehouse = [W1, W2, ORDER]) => ({ job: 'kits', item: 'kit', chest: KIT, level: KIT_LEVEL, priority, params: { loadout: LOADOUT, warehouse, keep: KEEP } })
const orderTarget = { job: 'supply', item: 'iron_pickaxe', chest: ORDER, level: 1, priority: 2, params: { warehouse: [W1, W2], keep: KEEP, maxEach: 8, budget: 16, sellCrop: 'carrot', sellMax: 24 } }
const bricksTarget = { job: 'bricks', item: 'stone_bricks', chest: OUT, level: 64, priority: 1, params: { input: IN } }
const farmTarget = { job: 'restock', item: 'bread', chest: FARM, level: 16, priority: 0, params: { warehouse: [W1, W2], keep: KEEP.bread } }

function quiet(s, w) {
  if (s.book.active().length) return false
  for (const by of BOTS) {
    for (const st of Object.values(state(s, by).jobs || {})) {
      if (!st || typeof st !== 'object') continue
      if ((st.carry || []).some(c => c.n > 0) || ((st.restock && st.restock.carry) || []).some(c => c.n > 0)) return false
      if (st.pending || (st.proceeds || 0) > 0 || ((st.goods && st.goods.n) || 0) > 0 || (st.owed || 0) > 0) return false
    }
  }
  return kitStock(LOADOUT, { stacks: w.chests[k(KIT)].stacks }) >= KIT_LEVEL && held(w, ORDER, 'iron_pickaxe') >= 1 && held(w, OUT, 'stone_bricks') >= 64 && held(w, FARM, 'bread') >= 16
}
// rounds of both bots at once, 16 minutes apart on their clocks (a paused target cools for 15), until the settlement is at every level
async function untilSettled(s, from, max = 10) {
  let round = from
  for (; round < from + max; round++) {
    if (quiet(s, readWorld(s))) return round
    const results = await Promise.all(await both(s, round, NOW + round * 16 * MINUTE))
    for (const r of results) assert.ok(!r.crashed && !r.aborted, JSON.stringify(r))
  }
  assert.ok(quiet(s, readWorld(s)), `not settled after ${max} rounds: ${JSON.stringify(readWorld(s).chests)}`)
  return round
}

test('compounding settlement: two processes split the work, earn emeralds from surplus carrots, pack the kit with the pickaxe they bought, and replace it after a loss', async (t) => {
  const s = setup([
    [W1, { carrot: 512, bread: 64 }], [W2, { torch: 128, cobblestone: 192 }], [IN, { stone: 128 }], [OUT, {}], [ORDER, {}], [KIT, {}], [FARM, {}]
  ], { villagers: [{ id: 'toolsmith', sells: { item: 'iron_pickaxe', price: 6, left: 4 } }, { id: 'farmer', buys: { crop: 'carrot', unit: 22, gives: 1, left: 32 } }] })
  for (const target of [kitTarget(3), orderTarget, bricksTarget, farmTarget]) s.plan.setTarget(target, 'walter')

  // round 0: ozo stops inside its first withdrawal until smeo has finished its own run, so each holds work the other never touches
  const release = path.join(s.dir, 'release-ozo')
  const [ozoRun, smeoRun] = await both(s, 0, NOW, { ozo: { pause: { fetch: 1, until: release } } })
  const smeo = await smeoRun
  const ozoHeld = s.plan.claims('ozo')
  assert.strictEqual(ozoHeld.length, 1, 'ozo holds one live claim while it waits')
  assert.ok(!smeo.results.some(r => r.target === ozoHeld[0].target), 'smeo never works the target ozo holds')
  fs.writeFileSync(release, 'go')
  const ozo = await ozoRun
  assert.notStrictEqual(ozo.pid, smeo.pid, 'two separate processes')
  assert.ok(ozo.results.some(r => r.target === ozoHeld[0].target), 'ozo finishes the target it held')
  const byBot = s.plan.output().byBot
  assert.ok(byBot.ozo > 0 && byBot.smeo > 0, `both bots put observed output in the chests: ${JSON.stringify(byBot)}`)

  const settled = await untilSettled(s, 1)
  let w = readWorld(s)
  assert.deepStrictEqual(contents(w, KIT), loadoutOf(), 'the kit chest holds exactly the loadout, never a second kit')
  assert.deepStrictEqual([held(w, ORDER, 'iron_pickaxe'), held(w, OUT, 'stone_bricks'), held(w, FARM, 'bread')], [1, 64, 16])
  assert.strictEqual(w.flows.out.iron_pickaxe, 2, 'one pickaxe for the order, one more after the kit took it: no double trade')
  census(s, w)
  bookClosed(s)

  // the expedition: the human loses the kit far away
  withWorld(s, x => { for (const l of LOADOUT) s.lost[l.item] = (s.lost[l.item] || 0) + held(x, KIT, l.item); x.chests[k(KIT)].stacks = [] })
  const done = await untilSettled(s, settled + 1)
  w = readWorld(s)
  assert.deepStrictEqual(contents(w, KIT), loadoutOf(), 'the lost kit is replaced exactly')
  assert.strictEqual(held(w, ORDER, 'iron_pickaxe'), 1, 'and the order chest is stocked again')
  assert.strictEqual(w.flows.out.iron_pickaxe, 3, 'three pickaxes bought in all: the order, the first kit, the replacement')
  assert.strictEqual(w.flows.in.emerald, 18, 'paid 6 each')
  assert.strictEqual(w.flows.out.emerald, (w.flows.in.carrot || 0) / 22, 'every emerald was earned with carrots')
  // started with no emerald: the emerald reserve was earned too, and the carrot reserve was never sold
  assert.ok(held(w, W1, 'emerald') + held(w, W2, 'emerald') >= KEEP.emerald)
  assert.ok(held(w, W1, 'carrot') >= KEEP.carrot)
  assert.deepStrictEqual(w.made, { stone: -64, stone_bricks: 64 }, 'bricks crafted for the gap only, once')
  census(s, w)
  bookClosed(s)

  // the order ledgers of both bots and the villagers' own ledger agree with what crossed the counters
  const deals = BOTS.flatMap(by => Object.values(state(s, by).jobs).flatMap(st => (st && st.ledger) || []))
  const sum = (list, key) => list.reduce((a, d) => a + (d[key] || 0), 0)
  assert.strictEqual(sum(deals.filter(d => d.kind === 'buy'), 'paid'), w.flows.in.emerald)
  assert.strictEqual(sum(deals.filter(d => d.kind === 'buy'), 'got'), w.flows.out.iron_pickaxe)
  assert.strictEqual(sum(deals.filter(d => d.kind === 'sell'), 'sold'), w.flows.in.carrot)
  assert.strictEqual(sum(deals.filter(d => d.kind === 'sell'), 'earned'), w.flows.out.emerald)
  assert.strictEqual(sum(w.ledger.filter(d => d.kind === 'buy'), 'emeralds'), w.flows.in.emerald, 'the villagers\' ledger: emeralds paid')
  assert.strictEqual(sum(w.ledger.filter(d => d.kind === 'sell'), 'emeralds'), w.flows.out.emerald, 'the villagers\' ledger: emeralds earned')
  assert.strictEqual(sum(w.trades.filter(d => d.kind === 'buy'), 'n'), 3)
  assert.deepStrictEqual(s.plan.claims(), [], 'no claim left open')
  const out = s.plan.output()
  assert.ok(out.total <= 2 * KIT_LEVEL + 3 + 64 + 16, `credited output never exceeds what the chests gained: ${JSON.stringify(out)}`)
  t.diagnostic(`compounding settlement: ${done} rounds; output ${JSON.stringify(out.byBot)}; trades ${w.trades.length}; stats ${JSON.stringify(w.stats)}`)
})

// one warehouse and one packed kit, lost: the replacement is the only open work
async function lostKit() {
  const s = setup([[W1, { bread: 64 }], [W2, { torch: 128, cobblestone: 256 }], [ORDER, { iron_pickaxe: 3 }], [KIT, {}]])
  s.plan.setTarget(kitTarget(0), 'walter')
  const first = await runWorker(s, { by: 'ozo', now: NOW })
  assert.strictEqual(first.results[0].status, 'ready', JSON.stringify(first))
  withWorld(s, x => { for (const l of LOADOUT) s.lost[l.item] = (s.lost[l.item] || 0) + held(x, KIT, l.item); x.chests[k(KIT)].stacks = [] })
  return s
}
function replaced(s) {
  const w = readWorld(s)
  assert.deepStrictEqual(contents(w, KIT), loadoutOf(), 'the kit chest holds exactly one replacement kit')
  // two kits left the warehouse in all (the first, lost; the replacement); everything else came back
  assert.deepStrictEqual([held(w, W1, 'bread'), held(w, W2, 'torch'), held(w, W2, 'cobblestone'), held(w, ORDER, 'iron_pickaxe')], [64 - 32, 128 - 64, 256 - 128, 3 - 2])
  census(s, w)
  bookClosed(s)
  assert.deepStrictEqual(s.plan.claims(), [])
  return w
}

test('crash handoff: a process exits mid-replacement with a live claim, reservations and cargo; the other waits for the lease, refuses its stale read, finishes the kit; the restarted one hands its cargo back', async () => {
  const s = await lostKit()
  const T = NOW + 60 * MINUTE

  const crashed = await runWorker(s, { by: 'ozo', now: T, crash: { afterFetches: 2 } })
  assert.strictEqual(crashed.code, 7, 'the process died')
  assert.ok(crashed.crashed)
  s.clock.at = T
  assert.deepStrictEqual(s.plan.claims().map(c => c.by), ['ozo'], 'it died holding the kit claim')
  const active = s.book.active('ozo')
  assert.deepStrictEqual(active.map(h => h.state).sort(), ['carried', 'carried', 'held', 'held'], 'two lines in its bag, two still reserved')
  let w = readWorld(s)
  for (const h of active.filter(x => x.state === 'carried')) assert.strictEqual(w.bags.ozo[h.item] - (OWN[h.item] || 0), h.taken, `${h.item} is in the dead bot's bag`)
  assert.deepStrictEqual(contents(w, KIT), {})

  // within the lease: smeo leaves the kit alone and touches no chest for it
  const early = await runWorker(s, { by: 'smeo', now: T + MINUTE })
  assert.strictEqual(early.batches, 0)
  assert.match(early.skipped[`kits:kit@${k(KIT)}`], /ozo is working it/)
  w = readWorld(s)
  assert.deepStrictEqual(contents(w, KIT), {})
  assert.strictEqual((w.stats.smeo || {}).fetches || 0, 0)

  // after the lease: the read taken before the expiry is refused as stale, smeo reads again and replaces the kit
  const late = await runWorker(s, { by: 'smeo', now: T + 12 * MINUTE })
  const mine = late.claims.filter(c => c.target === `kits:kit@${k(KIT)}`)
  assert.deepStrictEqual(mine.map(c => [c.ok, c.stale]), [[false, true], [true, false]], 'a stale refusal, then a claim on a fresh read')
  assert.deepStrictEqual(late.results.map(r => [r.job, r.status, r.before, r.after]), [['kits', 'ready', 0, KIT_LEVEL]])
  s.clock.at = T + 12 * MINUTE
  assert.ok(s.plan.snapshot().claims.some(c => c.by === 'ozo' && c.state === 'expired'), 'the dead claim is recorded as expired')
  assert.ok(s.book.holds().filter(h => h.by === 'ozo' && h.why === 'expired').length === 2, 'its untaken reservations expired, so smeo could take that stock')

  // ozo comes back: the kit is full, so it only hands its cargo back to the chests it came from
  const back = await runWorker(s, { by: 'ozo', now: T + 13 * MINUTE })
  assert.deepStrictEqual(back.results.map(r => [r.job, r.status, r.before, r.after]), [['kits', 'stocked', KIT_LEVEL, KIT_LEVEL]])
  s.clock.at = T + 13 * MINUTE
  for (const h of s.book.holds().filter(x => x.by === 'ozo' && x.taken > 0 && x.state === 'closed' && x.why !== 'delivered')) assert.strictEqual(h.returned, h.taken, JSON.stringify(h))
  replaced(s)
})

test('interrupt handoff: a process stopped mid-replacement releases its claim at once; the other takes over without waiting and never spends what the first still holds', async () => {
  const s = await lostKit()
  const T = NOW + 60 * MINUTE
  const stopped = await runWorker(s, { by: 'ozo', now: T, interrupt: { afterFetches: 2 } })
  assert.strictEqual(stopped.aborted, 'preempted')
  s.clock.at = T
  assert.deepStrictEqual(s.plan.claims(), [], 'the interrupted claim is released at once')
  assert.match(s.plan.snapshot().claims.find(c => c.by === 'ozo' && c.target.startsWith('kits:') && c.state === 'released').why, /interrupted/)
  // the reservations ozo made for the target and never took go back with the claim (they would block smeo's stock until ozo restarts);
  // what it carries stays booked as carried
  assert.deepStrictEqual(s.book.active('ozo').map(h => h.state).sort(), ['carried', 'carried'])
  assert.strictEqual(s.book.holds().filter(h => h.by === 'ozo' && h.why === 'interrupted').length, 2, 'its untaken reservations released with the claim')

  // smeo at once (same minute): its reservations go around what ozo carries
  const now = await runWorker(s, { by: 'smeo', now: T })
  assert.deepStrictEqual(now.results.map(r => [r.job, r.status, r.after]), [['kits', 'ready', KIT_LEVEL]])
  for (const h of s.book.holds().filter(x => x.by === 'smeo')) assert.ok(h.state === 'closed' && h.why === 'delivered', JSON.stringify(h))

  // ozo resumes: hands its cargo back (nothing is left held to release)
  const back = await runWorker(s, { by: 'ozo', now: T + MINUTE })
  assert.deepStrictEqual(back.results.map(r => [r.job, r.status]), [['kits', 'stocked']])
  s.clock.at = T + MINUTE
  assert.deepStrictEqual(s.book.holds().filter(h => h.by === 'ozo' && h.why === 'restart').length, 0, 'nothing was left held for the restart to release')
  replaced(s)
})
