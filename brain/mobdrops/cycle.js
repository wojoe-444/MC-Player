// brain/mobdrops/cycle: collect, sort and store the drops of an existing mob farm (issue #736, CIV-21). Pure logic over an `io` (the same
// body-skill io the iron farm uses: brain/ironfarm makeIo); tests build one from a mock world. A run:
//   1. prerequisites, observed: every collection chest reads as a chest, and a hopper sits on top of one of them (the farm feeds it). The farm
//      itself (spawning room, drop, whatever kills the mobs) is a declared prerequisite: the job never builds, repairs, digs or fights.
//   2. commissioning (once): the collection chest is read and that is old stock; every output chest is read and its contents are old stock too
//      (never moved, never credited).
//   3. one collection per run (the idle routine runs it again later): read the collector, take the mob drops that have a sorting rule, read the
//      collector back, store each kind in its own output chest and read that chest back. See ./ledger.js for where each unit is said to come from.
// A kind is renewable here after `renewAfter` collections in which it arrived after a read that saw none of it, and reached its chest as credit.
// That is an observation of this farm in the job's state: never a registry status and never certification.
'use strict'
const L = require('./ledger')

const STACK = 64
// what overworld hostile mobs drop on their own (no gear: equipment a mob picked up is anyone's, and items with data are left alone)
const DROPS = new Set(['bone', 'arrow', 'string', 'gunpowder', 'spider_eye', 'rotten_flesh', 'ender_pearl', 'slime_ball', 'glass_bottle', 'glowstone_dust',
  'redstone', 'sugar', 'stick', 'iron_ingot', 'carrot', 'potato', 'phantom_membrane', 'copper_ingot', 'feather'])
const DEFAULTS = { renewAfter: 2, dryAfter: 6, maxCollect: 1 }
const ALIAS = { bones: 'bone', arrows: 'arrow', strings: 'string', eyes: 'spider_eye', 'spider eye': 'spider_eye', 'spider eyes': 'spider_eye', flesh: 'rotten_flesh',
  'rotten flesh': 'rotten_flesh', pearls: 'ender_pearl', 'ender pearls': 'ender_pearl', 'ender pearl': 'ender_pearl', slime: 'slime_ball', powder: 'gunpowder' }
const kindOf = (w) => { const s = String(w || '').toLowerCase().trim(); if (ALIAS[s]) return ALIAS[s]; const u = s.replace(/\s+/g, '_'); return DROPS.has(u) || u === 'other' ? u : DROPS.has(u.replace(/s$/, '')) ? u.replace(/s$/, '') : null }

const isPos = (p) => Array.isArray(p) && p.length === 3 && p.every(Number.isInteger)
const key = (p) => p.join(',')
const tally = (read, name) => (read.stacks || []).filter(s => s.name === name).reduce((a, s) => a + s.count, 0)
function roomFor(read, name) {
  let room = (read.free || 0) * STACK
  for (const s of read.stacks || []) if (s.name === name) room += Math.max(0, STACK - s.count)
  return room
}
const counts = (reads) => { const m = {}; for (const [, r] of reads) for (const s of r.stacks || []) m[s.name] = (m[s.name] || 0) + s.count; return m }

function normalizeConfig(c = {}) {
  const cfg = { ...DEFAULTS, ...c }
  for (const k of Object.keys(DEFAULTS)) cfg[k] = Math.max(0, Math.floor(Number(cfg[k]) || 0))
  cfg.renewAfter = Math.max(2, cfg.renewAfter)            // one arrival is not renewal
  cfg.maxCollect = Math.max(1, cfg.maxCollect)
  cfg.collectors = (Array.isArray(c.collectors) ? c.collectors : []).filter(isPos).slice(0, 2)
  cfg.routes = {}
  for (const [kind, pos] of Object.entries(c.routes || {})) if ((DROPS.has(kind) || kind === 'other') && isPos(pos)) cfg.routes[kind] = pos
  return cfg
}
function configGap(cfg) {
  if (!cfg.collectors.length) return 'say "mob drops collector X Y Z" (the farm\'s chest) or "mob drops from farm"'
  if (!Object.keys(cfg.routes).length) return 'say "mob drops store bone X Y Z" (a chest for each kind, or "other" for the rest)'
  const c = new Set(cfg.collectors.map(key))
  const bad = Object.entries(cfg.routes).find(([, p]) => c.has(key(p)))
  if (bad) return `the ${bad[0]} chest is the collection chest; sorting needs a different chest`
  return null
}
const routeOf = (cfg, kind) => DROPS.has(kind) ? (cfg.routes[kind] || cfg.routes.other || null) : null

// stops a person must look at close the job; the rest keep it open for the idle routine
const KEEP_OPEN = new Set(['collected', 'waiting', 'output-full', 'bag-full', 'prerequisite', 'max-collect'])

async function readCollector(io, cfg) {
  const reads = []
  for (const pos of cfg.collectors) {
    // a double chest's window shows both halves: the second half is read only when the first read was single
    if (reads.length && reads[0][1].size >= 54) break
    if (!(await io.goto(pos))) return { error: `cannot reach the collection chest at ${key(pos)}` }
    const r = await io.readChest(pos)
    if (!r || r.error) return { error: `collection chest ${key(pos)}: ${r ? r.error : 'no read'}` }
    reads.push([pos, r])
  }
  return { reads, counts: counts(reads) }
}

// st: persisted run state, updated in place; save() after each step that changed it
async function runMobDrops(io, config, st, { save = () => {}, log = () => {}, resumed = false } = {}) {
  const cfg = normalizeConfig(config)
  const gap = configGap(cfg)
  if (gap) return { status: 'not-configured', why: gap, collections: 0 }
  L.init(st)
  st.collections = st.collections || []
  st.renewals = st.renewals || {}
  st.dry = st.dry || 0
  st.credited = st.credited || {}
  if (!resumed) st.runCollections = 0
  const now = () => (io.now ? io.now() : Date.now())
  const stop = (status, why, extra = {}) => { st.lastStop = { status, why, at: now() }; save(); return { status, why, ...extra, collections: st.runCollections || 0 } }

  io.checkpoint()
  const pre = prerequisites(io, cfg)
  if (pre) return stop(st.commissioned ? 'farm-changed' : 'prerequisite', pre)
  if (!st.commissioned) {
    const c = await readCollector(io, cfg)
    if (c.error) return stop('prerequisite', c.error)
    L.commission(st, pickDrops(c.counts))
    st.commissioned = { at: now(), collector: c.counts, outputs: {} }
    save()
    log(`commissioned: collector holds ${fmt(c.counts) || 'nothing'} (old stock, not credited)`)
  }
  // old stock in each output chest, read the first time the chest is used: never moved, never credited
  for (const pos of uniq(Object.values(cfg.routes))) {
    if (st.commissioned.outputs[key(pos)]) continue
    if (!(await io.goto(pos))) return stop('unreachable', `cannot reach the output chest at ${key(pos)}`)
    const r = await io.readChest(pos)
    if (!r || r.error) return stop('unreachable', `output chest ${key(pos)}: ${r ? r.error : 'no read'}`)
    st.commissioned.outputs[key(pos)] = counts([[pos, r]])
    save()
  }
  for (;;) {
    io.checkpoint()
    if (st.runCollections >= cfg.maxCollect) return stop('max-collect', `${st.runCollections} collection${st.runCollections === 1 ? '' : 's'} this run`)
    const r = await collect(io, cfg, st, { save, log, now })
    st.runCollections++
    save()
    if (r) return stop(r.status, r.why)
  }
}

const uniq = (list) => { const s = new Map(); for (const p of list) s.set(key(p), p); return [...s.values()] }
const pickDrops = (m) => { const o = {}; for (const [k, n] of Object.entries(m)) if (DROPS.has(k)) o[k] = n; return o }
const fmt = (m) => Object.entries(m || {}).filter(([, n]) => n > 0).map(([k, n]) => `${n} ${k}`).join(', ')

// the farm half the job relies on, by looking: collection chests where configured, a hopper feeding one of them
function prerequisites(io, cfg) {
  for (const p of cfg.collectors) {
    const b = io.blockAt(p)
    if (!b) return `the collection chest at ${key(p)} is not loaded`
    if (!/(^|_)(chest|barrel)$/.test(b.name)) return `expected the farm's chest at ${key(p)}, found ${b.name}`
  }
  // a double chest is one inventory: a hopper on either half feeds it, also on the half Walter did not name (io.otherHalf, when the io knows;
  // physics lab, mobdrops 1b: "mob drops collector" on the left half, the farm's hopper on the right one, refused as "not a farm's collector")
  const cells = [...cfg.collectors]
  for (const p of cfg.collectors) { const o = io.otherHalf ? io.otherHalf(p) : null; if (o && !cells.some(q => key(q) === key(o))) cells.push(o) }
  const fed = cells.some(p => { const h = io.blockAt([p[0], p[1] + 1, p[2]]); return h && h.name === 'hopper' })
  if (!fed) return 'no hopper on top of the collection chest: this is not a farm\'s collector'
  return null
}

// one collection: returns a stop reason, or null to go on (only when maxCollect allows another)
async function collect(io, cfg, st, { save, log, now }) {
  const c = await readCollector(io, cfg)
  if (c.error) { L.lose(st); save(); return { status: 'unreachable', why: c.error } }
  const kinds = new Set([...Object.keys(c.counts), ...Object.keys(st.coll)].filter(k => DROPS.has(k)))
  const win = L.observe(st, c.counts, kinds)
  const cyc = { at: now(), seen: pickDrops(c.counts), arrived: {}, fresh: {}, fixture: {}, unattributed: {}, taken: {}, stored: {}, credited: {}, unrouted: {}, foreign: {}, renewal: [] }
  for (const [k, w] of Object.entries(win)) { if (w.arrived) { cyc.arrived[k] = w.arrived; if (w.fresh) cyc.fresh[k] = w.fresh; if (w.fixture) cyc.fixture[k] = w.fixture } if (w.gap || w.disturbed) cyc.unattributed[k] = (st.coll[k] && st.coll[k].unattributed) || 0 }
  for (const [k, n] of Object.entries(c.counts)) if (!DROPS.has(k)) cyc.foreign[k] = n
  save()
  // take every routed drop; the bag is the truth
  let bagFull = false
  for (const kind of kinds) {
    if (!routeOf(cfg, kind)) { if (c.counts[kind]) cyc.unrouted[kind] = c.counts[kind]; continue }
    let left = c.counts[kind] || 0
    for (const [pos, r] of c.reads) {
      const here = tally(r, kind)
      if (left <= 0 || here <= 0) continue
      if (io.freeSlots() < 2) { bagFull = true; break }
      const before = io.count(kind)
      try { await io.fetch(pos, kind, Math.min(here, left)) } finally {
        const got = Math.min(here, left, Math.max(0, io.count(kind) - before))
        if (got) { L.take(st, kind, got); cyc.taken[kind] = (cyc.taken[kind] || 0) + got; save() }
        left -= got
      }
    }
    save()
  }
  // read the collector back: what is left, and did anything arrive while the bot was at it
  const back = await readCollector(io, cfg)
  if (back.error) L.lose(st)
  else {
    const w2 = L.observe(st, back.counts, new Set([...Object.keys(back.counts), ...Object.keys(st.coll)].filter(k => DROPS.has(k))))
    for (const [k, w] of Object.entries(w2)) if (w.arrived) cyc.arrived[k] = (cyc.arrived[k] || 0) + w.arrived
  }
  save()
  const r = await deposit(io, cfg, st, cyc, save)
  // renewal: a kind that arrived after a read that saw none of it, and reached its chest as credit in this collection
  for (const [k, w] of Object.entries(win)) {
    if (!(w.fromEmpty && w.fresh > 0 && (cyc.credited[k] || 0) > 0)) continue
    cyc.renewal.push(k)
    const list = st.renewals[k] = st.renewals[k] || []
    list.push({ at: cyc.at, credited: cyc.credited[k] })
  }
  st.unlocked = st.unlocked || {}
  for (const [k, list] of Object.entries(st.renewals)) {
    if (st.unlocked[k] || list.length < cfg.renewAfter) continue
    st.unlocked[k] = { at: cyc.at, renewals: list.length, credited: st.credited[k] || 0 }
    log(`renewable ${k} observed: ${list.length} renewals`)
  }
  st.collections.push(cyc); if (st.collections.length > 24) st.collections.shift()
  const anyArrived = Object.values(cyc.arrived).some(n => n > 0)
  st.dry = anyArrived ? 0 : st.dry + 1
  save()
  log(`collection: seen ${fmt(cyc.seen) || 'nothing'}; new ${fmt(cyc.fresh) || 'none'}; stored ${fmt(cyc.stored) || 'nothing'} (credited ${fmt(cyc.credited) || 'none'})`)
  if (r) return r
  if (bagFull) return { status: 'bag-full', why: 'my bag filled before the collection chest was empty' }
  if (!Object.keys(cyc.taken).length && !Object.keys(cyc.stored).length) {
    if (cfg.dryAfter && st.dry >= cfg.dryAfter) return { status: 'dry', why: `${st.dry} collections in a row found no new drops; the farm may have stopped` }
    return { status: 'waiting', why: Object.keys(cyc.unrouted).length ? `nothing to sort (${fmt(cyc.unrouted)} has no chest)` : 'no new drops in the collection chest yet' }
  }
  return { status: 'collected', why: `stored ${fmt(cyc.stored) || 'nothing'}; new ${fmt(cyc.credited) || 'none'}` }
}

// store every kind the job holds in its own chest; only what that chest is seen to gain counts as stored
async function deposit(io, cfg, st, cyc, save) {
  const byChest = new Map()
  for (const kind of Object.keys(st.bag)) {
    const pos = routeOf(cfg, kind); if (!pos) continue
    if (!byChest.has(key(pos))) byChest.set(key(pos), { pos, kinds: [] })
    byChest.get(key(pos)).kinds.push(kind)
  }
  // one sorting chest out of reach does not keep the other kinds from theirs: every chest in reach is filled, then the first failure is the
  // stop (physics lab, mobdrops 3: a player's wall round the bone chest left the gunpowder in the bag although its own chest was in reach)
  let full = null, fail = null
  for (const { pos, kinds } of byChest.values()) {
    io.checkpoint()
    if (!(await io.goto(pos))) { fail = fail || { status: 'unreachable', why: `cannot reach the output chest at ${key(pos)}` }; continue }
    const before = await io.readChest(pos)
    if (!before || before.error) { fail = fail || { status: 'unreachable', why: `output chest ${key(pos)}: ${before ? before.error : 'no read'}` }; continue }
    const moved = {}
    let after
    try {
      for (const kind of kinds) {
        const want = L.trimBag(st, kind, io.count(kind))
        if (want <= 0) continue
        if (roomFor(before, kind) <= 0) { full = full || { status: 'output-full', why: `the ${kind} chest at ${key(pos)} is full; ${want} stay in my bag` }; continue }
        const bag0 = io.count(kind)
        try { await io.store(pos, kind, want) } finally { moved[kind] = Math.min(want, Math.max(0, bag0 - io.count(kind))) }
      }
      after = await io.readChest(pos)
    } finally {
      if (!after || after.error) {
        for (const [kind, count] of Object.entries(moved)) {
          st.events.unverified[kind] = (st.events.unverified[kind] || 0) + count
          L.trimBag(st, kind, L.held(st, kind) - count)
        }
        save()
      }
    }
    if (!after || after.error) { fail = fail || { status: 'unreachable', why: `could not read the output chest at ${key(pos)} back` }; continue }
    for (const [kind, m] of Object.entries(moved)) {
      const gained = Math.max(0, tally(after, kind) - tally(before, kind))
      const stored = Math.min(m, gained)
      // the chest gained more than the bot put in: someone else stored some meanwhile; that is no one's credit
      if (gained > m) st.events.outputExtra[kind] = (st.events.outputExtra[kind] || 0) + gained - m
      // left the bag but never seen in the chest: not stored, never credited
      if (m > stored) { st.events.unverified[kind] = (st.events.unverified[kind] || 0) + m - stored; L.trimBag(st, kind, L.held(st, kind) - (m - stored)) }
      const fresh = L.settle(st, kind, stored)
      if (stored) cyc.stored[kind] = (cyc.stored[kind] || 0) + stored
      if (fresh) { cyc.credited[kind] = (cyc.credited[kind] || 0) + fresh; st.credited[kind] = (st.credited[kind] || 0) + fresh }
      if (L.held(st, kind) > 0) full = full || { status: 'output-full', why: `the ${kind} chest took ${stored}; ${L.held(st, kind)} stay in my bag` }
    }
    save()
  }
  return fail || full
}

// three separate lists (docs/civ/DOCTRINE.md rule 4). Inside "measured" the old stock, new deliveries and what cannot be attributed stay apart.
function report(st = {}, config = {}) {
  const cfg = normalizeConfig(config), s = st.stored || {}, ev = st.events || {}, sup = st.supplied || {}
  return {
    fixture: {
      suppliedDeclared: { ...(sup.declared || {}) },
      suppliedMatched: { ...(sup.matched || {}) },
      suppliedPending: Object.fromEntries(Object.entries(sup.pending || {}).filter(([, n]) => n > 0)),
      suppliedStored: { ...(s.fixture || {}) },
      assumptions: [
        'the mob farm is declared and built by a person (or by the bot\'s own mob farm build): its spawning space, drop and kill are outside this job',
        'a hopper on top of the collection chest means the farm feeds it; whatever arrives there between two reads is treated as the farm\'s output',
        'items put into the collection chest by hand read the same as drops unless declared with "mob drops supplied N kind"',
        `sorting rules are Walter's: ${Object.entries(cfg.routes).map(([k, p]) => `${k} -> ${key(p)}`).join(', ') || 'none yet'}`
      ]
    },
    measured: {
      commissioned: !!st.commissioned,
      collections: (st.collections || []).length,
      oldStock: {
        collector: st.commissioned ? pickDrops(st.commissioned.collector) : null,
        outputs: st.commissioned ? st.commissioned.outputs : null,
        stored: { ...(s.old || {}) }
      },
      newDeliveries: {
        arrived: { ...(st.arrived || {}) },
        credited: { ...(st.credited || {}) },
        renewals: Object.fromEntries(Object.entries(st.renewals || {}).map(([k, l]) => [k, l.length])),
        unlocked: Object.keys(st.unlocked || {})
      },
      unattributed: {
        stored: { ...(s.unattributed || {}) },
        gaps: ev.gaps || 0,
        disturbances: ev.disturbances || 0,
        removedByOthers: { ...(ev.removed || {}) },
        outputExtra: { ...(ev.outputExtra || {}) },
        unverified: { ...(ev.unverified || {}) },
        foreignInCollector: (st.collections || []).length ? { ...st.collections.at(-1).foreign } : {}
      }
    },
    remaining: [
      'a played run on the offline bed: a mob farm dropping into a hopper over the collection chest, the bot sorting across at least two refills',
      'server checks: reading and taking from a hopper-fed double chest while the hopper delivers, line of sight to the collector from where the bot stands',
      'a bounded played run (runs and minutes stated) on unsupplied drops: nothing seeded in any chest, every output chest read at both ends, and a server kill or drop counter to tell drops from items put in by hand'
    ]
  }
}

module.exports = { runMobDrops, normalizeConfig, configGap, report, routeOf, kindOf, DROPS, DEFAULTS, KEEP_OPEN }
