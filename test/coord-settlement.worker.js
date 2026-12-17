// One bot process for test/coord-settlement.multiprocess.test.js (issues #739, #738, #740, #733): runs the real coordination loop
// (brain/coord/engine.js runCoord over brain/coord/jobs.js: bricks, restock, kits and trade orders through runBricks, runRestock, runKit and
// runOrder) against the shared settlement plan, the shared warehouse book and a fixture world kept in one JSON file on disk. Not a test itself.
//   node test/coord-settlement.worker.js '<json>'
//   { by, planFile, bookFile, worldFile, stateFile, now, maxBatches, start?, pause?: { fetch, until }, crash?: { afterFetches }, interrupt?: { afterFetches } }
// Every world change (a chest, a bag, a villager's counter) is a read-modify-write of the world file under its own exclusive lock
// (brain/board/store.js acquire), so two processes never lose each other's moves. The bot's job state persists in its own state file, saved
// after every change, as brain/coord/index.js saves coord.json; a crashed process leaves that file and the shared files as they were.
// Fixture assumptions (not evidence): walking always arrives at a chest that exists; 4 stone craft into 4 stone bricks; a trade window applies
// a trade at once; the bag has 30 free slots; a chest slot holds 64 of anything.
'use strict'
const fs = require('fs')
const { acquire } = require('../brain/board/store')
const { openPlan } = require('../brain/coord/plan')
const { openBook } = require('../brain/warehouse/book')
const { runCoord } = require('../brain/coord/engine')
const { makeJobs } = require('../brain/coord/jobs')

const spec = JSON.parse(process.argv[2])
const by = spec.by
const clock = { at: spec.now }
const now = () => clock.at
const plan = openPlan(spec.planFile, { now, waitMs: 20000 })
const book = openBook(spec.bookFile, { now, waitMs: 20000 })
const k = (p) => p.join(',')
// a rename over a file another process just read can be refused for a moment on Windows: retried, as brain/coord/plan.js does
const retried = (fn) => { for (let i = 0; ; i++) { try { return fn() } catch (e) { if (i >= 100 || !['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) throw e; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10) } } }
const out = (o) => fs.writeSync(1, JSON.stringify({ by, pid: process.pid, ...o }) + '\n')   // synchronous: survives a crash exit

// ---- the bot's own state file (coord.json's jobs)
let state = { jobs: {} }
try { state = JSON.parse(fs.readFileSync(spec.stateFile, 'utf8')) } catch { /* first run */ }
const save = () => { const tmp = `${spec.stateFile}.${process.pid}.tmp`; fs.writeFileSync(tmp, JSON.stringify(state)); retried(() => fs.renameSync(tmp, spec.stateFile)) }

// ---- the shared world file
function world(fn, { write = true } = {}) {
  const lock = acquire(`${spec.worldFile}.lock`, { waitMs: 20000 })
  if (!lock.ok) throw new Error('the fixture world is locked')
  try {
    const w = JSON.parse(retried(() => fs.readFileSync(spec.worldFile, 'utf8')))
    const r = fn(w)
    if (!write) return r
    const tmp = `${spec.worldFile}.${process.pid}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(w)); retried(() => fs.renameSync(tmp, spec.worldFile))
    return r
  } finally { lock.release() }
}
const bagOf = (w) => (w.bags[by] = w.bags[by] || {})
const add = (bag, item, n) => { bag[item] = (bag[item] || 0) + n; if (bag[item] <= 0) delete bag[item] }
const held = (box, item) => box.stacks.filter(s => s.name === item).reduce((a, s) => a + s.count, 0)
function take(box, item, n) {
  let got = 0
  for (const s of box.stacks) if (s.name === item && got < n) { const m = Math.min(s.count, n - got); s.count -= m; got += m }
  box.stacks = box.stacks.filter(s => s.count > 0)
  return got
}
function put(box, item, n) {
  let left = n
  for (const s of box.stacks) if (s.name === item && s.count < 64 && left > 0) { const m = Math.min(64 - s.count, left); s.count += m; left -= m }
  while (left > 0 && box.stacks.length < box.slots) { const m = Math.min(64, left); box.stacks.push({ name: item, count: m }); left -= m }
  return n - left
}
const stat = (w, key) => { const s = (w.stats[by] = w.stats[by] || {}); s[key] = (s[key] || 0) + 1 }
const waitFor = (file, ms = 60000) => { const t0 = Date.now(); while (!fs.existsSync(file) && Date.now() - t0 < ms) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5) }

let fetches = 0, interrupted = false
const abort = (reason) => { const e = new Error(`aborted: ${reason}`); e.name = 'AbortError'; e.reason = reason; return e }
const io = {
  checkpoint() {
    if (spec.crash && fetches >= spec.crash.afterFetches) {
      out({ crashed: true, fetches, claims })
      process.exit(7)                                       // abruptly: no release, no settle, no save
    }
    if (spec.interrupt && !interrupted && fetches >= spec.interrupt.afterFetches) { interrupted = true; throw abort('preempted') }
  },
  count: (item) => world(w => (w.bags[by] || {})[item] || 0, { write: false }),
  freeSlots: () => 30,
  inZone: () => true,
  danger: () => null,
  goto: async (pos) => world(w => { stat(w, 'gotos'); return !!w.chests[k(pos)] || (w.furnaces || []).includes(k(pos)) }),
  readChest: async (pos) => world(w => {
    stat(w, 'reads')
    const box = w.chests[k(pos)]
    return box ? { stacks: box.stacks.map(s => ({ ...s })), free: box.slots - box.stacks.length } : { error: 'no chest' }
  }),
  fetch: async (pos, item, n) => {
    if (spec.pause && fetches + 1 === spec.pause.fetch) waitFor(spec.pause.until)
    const got = world(w => {
      stat(w, 'fetches')
      const box = w.chests[k(pos)]
      const m = take(box, item, n)
      add(bagOf(w), item, m)
      // the reserve census: a take that leaves the warehouse below its protected reserve of that item is recorded as a breach
      const keep = (w.watch.keep || {})[item]
      if (m > 0 && keep && w.watch.chests.includes(k(pos))) {
        const left = w.watch.chests.reduce((a, c) => a + held(w.chests[c], item), 0)
        if (left < keep) w.breaches.push({ by, chest: k(pos), item, left, keep })
      }
      return m
    })
    fetches++
    return got
  },
  store: async (pos, item, n) => world(w => {
    stat(w, 'stores')
    const bag = bagOf(w)
    const m = put(w.chests[k(pos)], item, Math.min(n, bag[item] || 0))
    add(bag, item, -m)
    return m
  }),
  craft: async (item, sets) => world(w => {
    const bag = bagOf(w)
    const s = Math.min(sets, Math.floor((bag.stone || 0) / 4))
    add(bag, 'stone', -4 * s); add(bag, 'stone_bricks', 4 * s)
    w.made.stone = (w.made.stone || 0) - 4 * s; w.made.stone_bricks = (w.made.stone_bricks || 0) + 4 * s
    return true
  }),
  atFurnace: async () => true,
  smelt: async () => 0
}

// villagers: every item that crosses a counter is counted on the villager's side (flows) and in its own trade ledger
const villager = (w, id) => w.villagers.find(v => v.id === id)
const market = {
  observe: async (item) => world(w => ({ offers: w.villagers.filter(v => v.sells && v.sells.item === item).map(v => ({ villager: v.id, index: 0, price: v.sells.price, left: v.sells.left })) }), { write: false }),
  observeSales: async (crop) => world(w => ({ offers: w.villagers.filter(v => v.buys && v.buys.crop === crop).map(v => ({ villager: v.id, index: 1, unit: v.buys.unit, gives: v.buys.gives, per: v.buys.unit / v.buys.gives, left: v.buys.left })) }), { write: false }),
  buy: async (offer, { item, times, maxEach, maxSpend }) => world(w => {
    const v = villager(w, offer.villager), s = v && v.sells, bag = bagOf(w)
    if (!s || s.item !== item || s.left <= 0) return { traded: 0, why: `its ${item} offer is sold out` }
    if (s.price > maxEach) return { traded: 0, why: `it asks ${s.price}` }
    const n = Math.min(times, s.left, Math.floor(maxSpend / s.price), Math.floor((bag.emerald || 0) / s.price))
    if (n <= 0) return { traded: 0, why: 'not enough emeralds' }
    add(bag, 'emerald', -n * s.price); add(bag, item, n); s.left -= n
    w.flows.in.emerald = (w.flows.in.emerald || 0) + n * s.price
    w.flows.out[item] = (w.flows.out[item] || 0) + n
    w.trades.push({ by, villager: v.id, kind: 'buy', item, n, paid: n * s.price })
    return { traded: n, price: s.price }
  }),
  sell: async (offer, { crop, times, maxPer, maxCrop }) => world(w => {
    const v = villager(w, offer.villager), b = v && v.buys, bag = bagOf(w)
    if (!b || b.crop !== crop || b.left <= 0) return { traded: 0, why: `its ${crop} offer is sold out` }
    if (b.unit / b.gives > maxPer) return { traded: 0, why: 'over my limit' }
    const n = Math.min(times, b.left, Math.floor(maxCrop / b.unit), Math.floor((bag[crop] || 0) / b.unit))
    if (n <= 0) return { traded: 0, why: `I carry too few ${crop}` }
    add(bag, crop, -n * b.unit); add(bag, 'emerald', n * b.gives); b.left -= n
    w.flows.in[crop] = (w.flows.in[crop] || 0) + n * b.unit
    w.flows.out.emerald = (w.flows.out.emerald || 0) + n * b.gives
    w.trades.push({ by, villager: v.id, kind: 'sell', item: crop, n, earned: n * b.gives })
    return { traded: n }
  }),
  record: (deal) => world(w => { w.ledger.push({ by, ...deal }) })
}

// every claim answer the plan gives this process, in order (a stale refusal shows here)
const claims = []
const claim = plan.claim
plan.claim = (args) => { const r = claim(args); claims.push({ target: args.target, ok: r.ok, why: r.why, stale: !!r.stale }); return r }

async function main() {
  if (spec.start) waitFor(spec.start, 20000)
  const logs = []
  const jobs = makeJobs({ ioFor: () => io, marketFor: () => market, state: state.jobs, save, log: (m) => logs.push(m), book, by, now })
  try {
    const r = await runCoord(io, plan, { by, jobs, save, now, maxBatches: spec.maxBatches || 6, log: (m) => logs.push(m) })
    out({ status: r.status, why: r.why, batches: r.batches, results: r.results, skipped: r.skipped, claims, fetches, logs: logs.slice(-40) })
  } catch (e) {
    save()
    if (e && e.name === 'AbortError') return out({ aborted: e.reason, claims, fetches, logs: logs.slice(-40) })
    out({ error: e.stack || String(e), claims, logs: logs.slice(-40) })
  }
}
main()
