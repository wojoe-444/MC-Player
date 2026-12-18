// brain/ironfarm/cycle: build and operate the kill-and-collect floor of an iron golem farm (issue #735, CIV-20). Pure logic over an `io` the
// module builds from the autopilot's body skills; tests build one from a fixture world. A run:
//   1. prerequisites, observed: at least `minVillagers` villagers seen near the declared pod, and the declared pit (open 2x2, solid ring)
//   2. construction (until commissioned): every floor block read from the world; only the missing ones are placed, from the stocked materials
//      chest (job materials only, never the bot's own), each read back after placing; leftovers go back; the collection chest is read once
//      at commissioning and that iron is the uncredited baseline
//   3. operation: one collection per run (the idle routine runs it again later). Read the collection chest, take the iron and poppies, store
//      the iron in the output chest and read it back. Credit only iron observed arriving after commissioning, never the baseline, the bot's own
//      iron or anything mined (this job never digs).
// Renewal: a collection that credits new iron after the previous observation left the collection chest empty is one renewal. `renewAfter`
// renewals unlock renewable iron in the job's state: an observation of this farm, never a registry status and never certification.
'use strict'
const P = require('./plan')

const STACK = 64
const DEFAULTS = { minVillagers: 3, podRadius: 16, renewAfter: 2, dryAfter: 6, maxCollect: 1, maxPlaceTries: 2 }
const IRON = 'iron_ingot', POPPY = 'poppy'

function normalizeConfig(c = {}) {
  const cfg = { ...DEFAULTS, ...c }
  for (const k of Object.keys(DEFAULTS)) cfg[k] = Math.max(0, Math.floor(Number(cfg[k]) || 0))
  cfg.minVillagers = Math.max(3, cfg.minVillagers)       // a golem needs three villagers gossiping; fewer is never accepted
  cfg.renewAfter = Math.max(2, cfg.renewAfter)           // one arrival is not renewal
  cfg.maxCollect = Math.max(1, cfg.maxCollect)
  cfg.maxPlaceTries = Math.max(1, cfg.maxPlaceTries)
  return cfg
}
const missing = (cfg) => ['floor', 'pod', 'materials', 'output'].filter(k => !P.isPos(cfg[k]))
const tally = (read, name) => (read.stacks || []).filter(s => s.name === name).reduce((a, s) => a + s.count, 0)
function roomFor(read, name) {
  let room = (read.free || 0) * STACK
  for (const s of read.stacks || []) if (s.name === name) room += Math.max(0, STACK - s.count)
  return room
}

// stops a person must fix close the job; the rest keep it open for the idle routine
const KEEP_OPEN = new Set(['collected', 'waiting', 'output-full', 'no-materials', 'prerequisite', 'max-collect', 'unobserved'])

function fresh(st) {
  st.held = { ...(st.held || {}) }                           // job items in the bag: materials taken, iron and poppies collected
  st.totals = { taken: {}, returned: {}, placed: 0, collected: 0, credited: 0, stored: 0, poppies: 0, ...(st.totals || {}) }
  st.collections = st.collections || []
  st.renewals = st.renewals || []
  st.dry = st.dry || 0
}

// st: persisted run state, updated in place; save() after each step that changed it
async function runIronFarm(io, config, st, { save = () => {}, log = () => {}, resumed = false } = {}) {
  const cfg = normalizeConfig(config)
  const gap = missing(cfg)
  if (gap.length) return { status: 'not-configured', why: `set the ${gap.join(', ')} position${gap.length > 1 ? 's' : ''}`, collections: 0 }
  fresh(st)
  if (!resumed) st.runCollections = 0
  const now = () => (io.now ? io.now() : Date.now())
  const held = (name) => Math.min(st.held[name] || 0, io.count(name))
  const stop = (status, why, extra = {}) => { st.lastStop = { status, why, at: now() }; save(); return { status, why, ...extra, collections: st.runCollections || 0, totals: st.totals } }
  // job materials no longer needed go back to the materials chest (no hoarding of supplied blocks)
  const giveBack = async () => {
    for (const name of ['chest', 'hopper', 'campfire']) {
      const n = held(name)
      if (n <= 0) { delete st.held[name]; continue }
      if (!(await io.goto(cfg.materials))) break
      const before = io.count(name)
      await io.store(cfg.materials, name, n)
      const back = Math.max(0, before - io.count(name))
      st.held[name] = Math.max(0, (st.held[name] || 0) - back)
      st.totals.returned[name] = (st.totals.returned[name] || 0) + back
    }
    save()
  }
  const finish = async (status, why, extra) => { await giveBack(); return stop(status, why, extra) }

  io.checkpoint()
  if (!st.commissioned) {
    // 1. declared prerequisites, by looking
    const v = await io.villagers(cfg.pod, cfg.podRadius)
    st.prereq = { at: now(), villagersSeen: v ? v.seen : null }
    if (!v || v.seen < cfg.minVillagers) return stop('prerequisite', `I see ${v ? v.seen : 'no'} villagers near the pod; the farm needs ${cfg.minVillagers}`)
    io.checkpoint()
    if (!(await io.goto(cfg.floor))) return stop('unreachable', 'cannot reach the farm floor')
    const pit = P.checkPit(cfg.floor, io.blockAt)
    st.prereq.pit = { unobserved: pit.unobserved.length, notOpen: pit.notOpen.length, gaps: pit.gaps.length }
    if (!pit.ok) {
      const why = pit.unobserved.length ? `${pit.unobserved.length} pit cells are not loaded` : pit.gaps.length ? `the pit wall has gaps (${pit.gaps.slice(0, 2).join('; ')})` : `the pit is not open (${pit.notOpen.slice(0, 2).join('; ')})`
      return stop('prerequisite', why)
    }

    // 2. construction
    const r = await build(io, cfg, st, { save, log })
    if (r) return finish(r.status, r.why)
    await giveBack()
    io.checkpoint()
    // commissioning: what the collection chest holds now is the baseline, never credited
    const c = await readCollector(io, cfg)
    if (c.error) return stop('unreachable', `collection chest: ${c.error}`)
    st.commissioned = { at: now(), baseline: c.iron, villagersSeen: v.seen }
    st.uncredited = c.iron
    st.emptied = c.iron === 0
    save()
    log(`floor built and commissioned; baseline ${c.iron} iron in the collection chest (not credited)`)
  }

  // 3. operation: collections
  for (;;) {
    io.checkpoint()
    if (st.runCollections >= cfg.maxCollect) return stop('max-collect', `${st.runCollections} collection${st.runCollections === 1 ? '' : 's'} this run`)
    const r = await collect(io, cfg, st, { save, log, now })
    st.runCollections++
    save()
    if (r) return stop(r.status, r.why)
  }
}

// place the missing floor blocks from the stocked materials chest. Returns a stop reason or null when every step is in place.
async function build(io, cfg, st, { save, log }) {
  const site = P.inspect(cfg.floor, io.blockAt)
  if (site.unobserved.length) return { status: 'unobserved', why: `cannot see ${site.unobserved.slice(0, 3).join(', ')} yet` }
  if (site.blocked.length) return { status: 'site-blocked', why: `${site.blocked[0]} (I never dig to clear it)` }
  if (!site.todo.length) return null
  const need = P.materials(site.todo)
  const held = (name) => Math.min(st.held[name] || 0, io.count(name))
  const short = Object.entries(need).map(([name, n]) => [name, n - held(name)]).filter(([, n]) => n > 0)
  if (short.length) {
    if (!(await io.goto(cfg.materials))) return { status: 'unreachable', why: 'cannot reach the materials chest' }
    const src = await io.readChest(cfg.materials)
    if (!src || src.error) return { status: 'unreachable', why: `materials chest: ${src ? src.error : 'no read'}` }
    const lacking = short.filter(([name, n]) => tally(src, name) < n)
    if (lacking.length) return { status: 'no-materials', why: `the materials chest lacks ${lacking.map(([name, n]) => `${n - tally(src, name)} ${name}`).join(', ')}` }
    for (const [name, n] of short) {
      if (io.freeSlots() < 2) return { status: 'bag-full', why: `my bag has no room for ${name}` }
      const before = io.count(name)
      await io.fetch(cfg.materials, name, n)
      const got = Math.max(0, io.count(name) - before)       // the bag is the truth
      st.held[name] = held(name) + got
      st.totals.taken[name] = (st.totals.taken[name] || 0) + got
      save()
      if (got < n) return { status: 'fetch-refused', why: `took ${got} of ${n} ${name} from the materials chest` }
    }
  }
  for (const s of site.todo) {
    io.checkpoint()
    let ok = false
    for (let t = 0; t < cfg.maxPlaceTries && !ok; t++) {
      const before = io.count(s.block)
      await io.place(s)
      const used = Math.max(0, before - io.count(s.block))
      st.held[s.block] = Math.max(0, (st.held[s.block] || 0) - used)
      const b = io.blockAt(s.pos)
      if (b && b.name === s.block) {
        if (s.facing && b.facing && b.facing !== s.facing) { save(); return { status: 'wrong-facing', why: `${s.id} faces ${b.facing}, not ${s.facing}; a person must turn it (I never break it)` } }
        ok = true
      }
    }
    if (!ok) { save(); return { status: 'place-failed', why: `could not place ${s.id} at ${P.key(s.pos)}` } }
    st.totals.placed++
    save()
    log(`placed ${s.id} at ${P.key(s.pos)}`)
  }
  const after = P.inspect(cfg.floor, io.blockAt)
  if (!after.complete) return { status: 'unverified', why: `after building, ${after.steps.length - after.done.length} floor blocks are not as planned` }
  return null
}

// read both halves of the collection chest; a double chest's window shows both, so the second half is read only when the first was single
async function readCollector(io, cfg) {
  const [a, b] = P.collectors(cfg.floor)
  if (!(await io.goto(a))) return { error: 'not in reach' }
  const r1 = await io.readChest(a)
  if (!r1 || r1.error) return { error: r1 ? r1.error : 'no read' }
  const reads = [[a, r1]]
  if (!(r1.size >= 54)) {
    const r2 = (await io.goto(b)) ? await io.readChest(b) : null
    if (!r2 || r2.error) return { error: `second half: ${r2 ? r2.error : 'not in reach'}` }
    reads.push([b, r2])
  }
  return { reads, iron: reads.reduce((n, [, r]) => n + tally(r, IRON), 0), poppies: reads.reduce((n, [, r]) => n + tally(r, POPPY), 0) }
}

// one collection: returns a stop reason, or null to go on (only when maxCollect allows another)
async function collect(io, cfg, st, { save, log, now }) {
  // the floor is read again first: a missing hopper or campfire would lose drops, and this job never repairs by breaking
  const site = P.inspect(cfg.floor, io.blockAt)
  if (!site.complete) return { status: 'floor-broken', why: site.blocked[0] || `${site.steps.length - site.done.length} floor blocks are missing or not loaded` }
  const c = await readCollector(io, cfg)
  if (c.error) return { status: 'unreachable', why: `collection chest: ${c.error}` }
  const cyc = { at: now(), observed: c.iron, poppiesSeen: c.poppies, taken: 0, credited: 0, stored: 0, storedNew: 0, renewal: false }
  // take everything the farm dropped (poppies too, so the hoppers never back up); the bag is the truth
  for (const [name, n0] of [[IRON, c.iron], [POPPY, c.poppies]]) {
    let left = n0
    for (const [pos, r] of c.reads) {
      const here = tally(r, name)
      if (left <= 0 || here <= 0) continue
      if (io.freeSlots() < 2) break
      const before = io.count(name)
      await io.fetch(pos, name, Math.min(here, left))
      const got = Math.max(0, io.count(name) - before)
      st.held[name] = Math.min(io.count(name), (st.held[name] || 0) + got)
      left -= got
      if (name === IRON) cyc.taken += got
      else st.totals.poppies += got
    }
  }
  // credit: iron taken beyond the uncredited baseline. Two pools in the bag: baseline iron (stored first, never credited) and new iron
  cyc.credited = Math.max(0, cyc.taken - (st.uncredited || 0))
  st.uncredited = Math.max(0, (st.uncredited || 0) - cyc.taken)
  st.pool = { base: 0, fresh: 0, ...(st.pool || {}) }
  st.pool.base += cyc.taken - cyc.credited; st.pool.fresh += cyc.credited
  st.totals.collected += cyc.taken
  save()
  // read the collection chest back: was it left empty of iron?
  const back = await readCollector(io, cfg)
  const wasEmpty = !!st.emptied
  st.emptied = !back.error && back.iron === 0
  // store the job's iron and poppies in the output chest; only the output chest's measured gain counts as stored
  const r = await deposit(io, cfg, st, cyc)
  st.totals.credited += cyc.storedNew                        // credited only once stored and read back
  // renewal: new iron arrived after an observed empty collection chest, and reached the output chest
  if (cyc.credited > 0 && wasEmpty && cyc.storedNew > 0) { cyc.renewal = true; st.renewals.push({ at: cyc.at, ingots: cyc.storedNew }) }
  st.collections.push(cyc); if (st.collections.length > 24) st.collections.shift()
  st.dry = cyc.taken > 0 ? 0 : st.dry + 1
  if (!st.unlocked && st.renewals.length >= cfg.renewAfter) {
    st.unlocked = { at: cyc.at, renewals: st.renewals.length, ingots: st.renewals.reduce((n, x) => n + x.ingots, 0) }
    log(`renewable iron observed: ${st.unlocked.renewals} renewals, ${st.unlocked.ingots} new ingots`)
  }
  save()
  log(`collection: saw ${cyc.observed} iron, took ${cyc.taken}, new ${cyc.credited}, stored ${cyc.stored} (${cyc.storedNew} new)${cyc.renewal ? ' (renewal)' : ''}`)
  if (r) return r
  if (cyc.taken === 0) {
    if (cfg.dryAfter && st.dry >= cfg.dryAfter) return { status: 'dry', why: `${st.dry} collections in a row found no iron; the pod may not be spawning golems` }
    return { status: 'waiting', why: 'no new iron in the collection chest yet' }
  }
  return { status: 'collected', why: `stored ${cyc.stored} iron (${cyc.storedNew} new)` }
}

async function deposit(io, cfg, st, cyc) {
  // nothing of the farm's in the bag: no walk to the output chest (lab: a run with nothing to store, against an output chest a player had
  // walled in, closed the whole job as "unreachable")
  if (![IRON, POPPY].some(name => held(io, st, name) > 0)) { for (const name of [IRON, POPPY]) st.held[name] = 0; return null }
  if (!(await io.goto(cfg.output))) return { status: 'unreachable', why: 'cannot reach the output chest' }
  for (const name of [IRON, POPPY]) {
    const want = held(io, st, name)
    if (want <= 0) { st.held[name] = 0; continue }
    const read = await io.readChest(cfg.output)
    if (!read || read.error) return { status: 'unreachable', why: `output chest: ${read ? read.error : 'no read'}` }
    if (roomFor(read, name) <= 0) return { status: 'output-full', why: `the output chest is full; ${want} ${name} stay in my bag` }
    const before = tally(read, name), bag0 = io.count(name)
    try { await io.store(cfg.output, name, want) } finally {
      const moved = Math.min(want, Math.max(0, bag0 - io.count(name)))
      st.held[name] = Math.max(0, (st.held[name] || 0) - moved)
    }
    const after = await io.readChest(cfg.output)
    if (!after || after.error) return { status: 'unreachable', why: 'could not read the output chest back' }
    const gained = Math.max(0, tally(after, name) - before)
    if (name === IRON) {
      cyc.stored = Math.min(want, gained); st.totals.stored += cyc.stored; st.outputIron = tally(after, IRON)
      // baseline iron counts as stored first, so a part-stored batch never credits baseline iron as new
      const fromBase = Math.min(cyc.stored, st.pool.base)
      cyc.storedNew = Math.min(cyc.stored - fromBase, st.pool.fresh)
      st.pool.base -= fromBase; st.pool.fresh -= cyc.storedNew
    }
    if (gained < want) return { status: 'output-full', why: `the output chest took ${gained} of ${want} ${name}; the rest stays in my bag` }
  }
  return null
}
const held = (io, st, name) => Math.min(st.held[name] || 0, io.count(name))

// three separate lists (docs/civ/DOCTRINE.md rule 4): what was supplied or assumed, what was measured, what certification still needs
function report(st = {}, config = {}) {
  const cfg = normalizeConfig(config), t = st.totals || {}
  return {
    fixture: {
      materialsTaken: { ...(t.taken || {}) },
      materialsReturned: { ...(t.returned || {}) },
      baselineIron: st.commissioned ? st.commissioned.baseline : null,
      assumptions: [
        `the spawning half is declared and human-built: ${cfg.minVillagers}+ villagers with beds and workstations near the pod, a spawn platform and the walled pit`,
        'campfires kill a golem standing on them and its drops fall through the campfire into the hopper below',
        'chests, hoppers and campfires come from the stocked materials chest (supplied, not renewable input)'
      ]
    },
    measured: {
      commissioned: !!st.commissioned,
      villagersSeen: st.prereq ? st.prereq.villagersSeen : null,
      placed: t.placed || 0,
      collections: (st.collections || []).length,
      collectedIron: t.collected || 0,
      creditedIron: t.credited || 0,
      storedIron: t.stored || 0,
      poppies: t.poppies || 0,
      renewals: (st.renewals || []).length,
      unlocked: st.unlocked || null
    },
    remaining: [
      'a played run on the offline bed: villagers spawning golems over the built floor, golems dying on the campfires and the drops reaching the chest',
      'server checks: sneak-placing hoppers and campfires against containers, hopper facing from the clicked face, the chest opening under hoppers',
      'a bounded played run on observed, unsupplied iron (nothing seeded in any chest) with the output chest read at both ends'
    ]
  }
}

module.exports = { runIronFarm, normalizeConfig, report, DEFAULTS, KEEP_OPEN, IRON, POPPY }
