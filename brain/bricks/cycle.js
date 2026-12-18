// brain/bricks/cycle: the stone brick order loop (issue #737, CIV-22). Pure logic over an `io` the module builds from the autopilot's body
// skills (S.goto, S.fetch, S.smelt, S.craft, S.store); tests build one from a fixture world. One cycle:
//   read the output chest (stop at the order's target / when it is full) -> size a batch to the gap, never more ->
//   stone: job stone first, then smelt job cobblestone, then take stone (or cobblestone + fuel) from the stocked input chest ->
//   smelt cobblestone at the configured furnace -> craft stone bricks in the bag's 2x2 grid -> store the bricks made in the output chest.
// Every amount is read back from the world: bag counts before and after each step, the output chest before and after each store.
// Supplied inputs are not rewarded: only bricks this job crafted are ever stored (bricks the bot already carried stay in its bag), and the
// output figure is the chest's measured gain. No speculative hoarding: inputs are taken for the current gap only, and job inputs left over
// when the order is met go back to the input chest. Nothing is ever dropped: bricks that do not fit stay in the bag and the loop stops.
'use strict'

const PER_FUEL = 8                     // items one coal or charcoal smelts
const PER_CRAFT = 4                    // 4 stone -> 4 stone bricks (2x2, no crafting table)
const STACK = 64
const FUELS = ['coal', 'charcoal']
const DEFAULTS = { target: 64, batch: 16, maxCycles: 16 }

const fuelFor = (n) => Math.ceil(n / PER_FUEL)
// stone a gap needs: whole crafts only, at most one batch
const sizeBatch = (need, batch) => Math.min(Math.ceil(Math.max(0, need) / PER_CRAFT) * PER_CRAFT, Math.max(PER_CRAFT, Math.floor(batch / PER_CRAFT) * PER_CRAFT))
function roomFor(read, name) {
  let room = (read.free || 0) * STACK
  for (const s of read.stacks || []) if (s.name === name) room += Math.max(0, STACK - s.count)
  return room
}
const tally = (read, name) => (read.stacks || []).filter(s => s.name === name).reduce((a, s) => a + s.count, 0)
const isPos = (p) => Array.isArray(p) && p.length === 3 && p.every(Number.isInteger)

function normalizeConfig(c = {}) {
  const cfg = { ...DEFAULTS, ...c }
  for (const k of ['target', 'batch', 'maxCycles']) cfg[k] = Math.max(0, Math.floor(Number(cfg[k]) || 0))
  cfg.batch = Math.min(Math.max(PER_CRAFT, cfg.batch), STACK)
  return cfg
}
// the furnace and the fuel chest are optional: only cobblestone needs them
const missing = (cfg) => ['input', 'output'].filter(k => !isPos(cfg[k]))

// st: the persisted run state; updated in place, `save()` after every step that changed it.
//   held: { stone, cobblestone }  job inputs in the bag (fetched or smelted for the order, not the bot's own)
//   fuel: { coal, charcoal }      fuel fetched from the fuel chest for a batch and not burnt yet (goes back when the run finishes)
//   furnace: { cobblestone } | null  job cobblestone handed to the furnace and not collected yet (a stop while it cooked leaves it there,
//                                  cooking; the next run collects it). It is never "held": held() caps at the bag, and the bag then holds
//                                  only the bot's own cobblestone (real-physics lab, bricks 4: the bot's own 7 cobblestone were smelted
//                                  and handed to Walter's chest as the order's)
//   owed: bricks crafted and not stored yet
async function runBricks(io, config, st, { save = () => {}, log = () => {}, resumed = false } = {}) {
  const cfg = normalizeConfig(config)
  const gap = missing(cfg)
  if (gap.length) return { status: 'not-configured', why: `set the ${gap.join(' and ')} chest position${gap.length > 1 ? 's' : ''}`, cycles: 0 }
  st.cycles = st.cycles || []
  st.totals = st.totals || { fetchedStone: 0, fetchedCobble: 0, fetchedFuel: 0, smelted: 0, fuelUsed: 0, crafted: 0, stoneUsed: 0, deposited: 0, returned: 0 }
  st.held = { stone: 0, cobblestone: 0, ...(st.held || {}) }
  st.fuel = { coal: 0, charcoal: 0, ...(st.fuel || {}) }
  st.furnace = st.furnace || null
  st.owed = st.owed || 0; st.stalls = st.stalls || 0
  if (!resumed) st.runCycles = 0
  const stop = (status, why, extra = {}) => { st.lastStop = { status, why }; save(); return { status, why, ...extra, cycles: st.runCycles || 0, totals: st.totals } }
  // job inputs in the bag, never more than the bag really holds (the bot may have used or lost some)
  const held = (name) => Math.min(st.held[name] || 0, io.count(name))
  // done: job inputs no longer needed go back where they came from (stone and cobblestone to the input chest, unburnt fuel to the fuel chest)
  const finish = async (status, why, extra) => {
    for (const name of ['stone', 'cobblestone']) {
      const n = held(name)
      if (n <= 0) { st.held[name] = 0; continue }
      if (!(await io.goto(cfg.input, 'input chest'))) break
      const before = io.count(name)
      await io.store(cfg.input, name, n)
      const back = Math.max(0, before - io.count(name))
      st.held[name] = Math.max(0, st.held[name] - back); st.totals.returned += back
    }
    for (const name of FUELS) {
      const n = fuelHeld(io, st, name)
      if (n <= 0) { st.fuel[name] = 0; continue }
      if (!isPos(cfg.fuel) || !(await io.goto(cfg.fuel, 'fuel chest'))) break
      const before = io.count(name)
      await io.store(cfg.fuel, name, n)
      const back = Math.max(0, before - io.count(name))
      st.fuel[name] = Math.max(0, st.fuel[name] - back); st.totals.fuelReturned = (st.totals.fuelReturned || 0) + back
    }
    save()
    return stop(status, why, extra)
  }
  const take = async (name, n) => {      // fetch from the input chest; the bag is the truth, not the call's return
    if (io.freeSlots() < 2) return -1
    const before = io.count(name)
    await io.fetch(cfg.input, name, n)
    const got = Math.max(0, io.count(name) - before)
    return got
  }

  // a load an earlier stop left in the furnace: collect it first, so its stone is crafted (or given back) with this run
  if (st.furnace && isPos(cfg.furnace) && io.collectFurnace) {
    io.checkpoint()
    if (await io.atFurnace(cfg.furnace)) await collect(io, cfg, st, save)
    else log('the furnace load from the last run is not in reach; it stays there')
  }

  for (;;) {
    io.checkpoint()
    // 1. the output chest: the order and the room
    if (!(await io.goto(cfg.output, 'output chest'))) return stop('unreachable', 'cannot reach the output chest')
    const out = await io.readChest(cfg.output)
    if (!out || out.error) return stop('unreachable', `output chest: ${out ? out.error : 'no read'}`)
    const stock = tally(out, 'stone_bricks')
    st.stock = stock
    if (stock >= cfg.target) return finish('target', `the output chest holds ${stock}/${cfg.target} stone bricks`, { stock })
    if (st.owed > 0) {                   // bricks crafted earlier and not stored yet go in first
      const r = await deposit(io, cfg, st, out, null, save)
      if (r) return stop(r.status, r.why, { stock: st.stock })
      continue
    }
    if (cfg.maxCycles && st.runCycles >= cfg.maxCycles) return finish('max-cycles', `${st.runCycles} cycles this run`, { stock })
    if (roomFor(out, 'stone_bricks') <= 0) return stop('output-full', 'the output chest has no room for stone bricks', { stock })

    // 2. the batch: the gap in whole crafts, at most one batch
    const n = sizeBatch(cfg.target - stock, cfg.batch)
    io.checkpoint()

    // 3. stone: job stone first, then job cobblestone, then the input chest (stone before cobblestone: no fuel needed)
    if (held('stone') + held('cobblestone') < n) {
      if (!(await io.goto(cfg.input, 'input chest'))) return stop('unreachable', 'cannot reach the input chest')
      const src = await io.readChest(cfg.input)
      if (!src || src.error) return stop('unreachable', `input chest: ${src ? src.error : 'no read'}`)
      let want = n - held('stone') - held('cobblestone')
      for (const name of ['stone', 'cobblestone']) {
        const avail = tally(src, name)
        if (want <= 0 || avail <= 0) continue
        const got = await take(name, Math.min(want, avail))
        if (got < 0) return finish('bag-full', `my bag has no room for ${name}`, { stock })
        if (got === 0) return finish('fetch-refused', `could not take ${name} from the input chest`, { stock })
        st.held[name] = held(name) + got
        st.totals[name === 'stone' ? 'fetchedStone' : 'fetchedCobble'] += got
        want -= got; save()
      }
      if (held('stone') + held('cobblestone') < PER_CRAFT) return finish('no-input', 'the input chest has no stone or cobblestone left for a craft', { stock })
    }

    // 4. smelt the job cobblestone this batch still needs, at the configured furnace (never a new one)
    const toSmelt = Math.min(held('cobblestone'), Math.max(0, n - held('stone')))
    if (toSmelt > 0) {
      io.checkpoint()
      const r = await smelt(io, cfg, st, toSmelt, take, save)
      if (r) return finish(r.status, r.why, { stock })
    }

    // 5. craft whole sets of 4 from job stone, in the bag's 2x2 grid
    io.checkpoint()
    const sets = Math.floor(Math.min(held('stone'), n) / PER_CRAFT)
    if (sets <= 0) {
      st.stalls++; save()
      if (st.stalls >= 2) return finish('stalled', 'two batches in a row gave no stone to craft', { stock })
      continue
    }
    const bricks0 = io.count('stone_bricks'), stone0 = io.count('stone')
    await io.craft('stone_bricks', sets)
    const made = Math.max(0, io.count('stone_bricks') - bricks0)
    const stoneUsed = Math.max(0, stone0 - io.count('stone'))
    st.held.stone = Math.max(0, st.held.stone - stoneUsed)
    st.totals.crafted += made; st.totals.stoneUsed += stoneUsed
    const cyc = { n, crafted: made, stoneUsed, deposited: 0 }
    st.cycles.push(cyc); if (st.cycles.length > 20) st.cycles.shift()
    if (made <= 0) {
      st.stalls++; save()
      log(`cycle crafted no stone bricks from ${sets * PER_CRAFT} stone (stall ${st.stalls})`)
      if (st.stalls >= 2) return finish('stalled', 'two crafts in a row made no stone bricks', { stock })
      continue
    }
    st.stalls = 0
    st.owed += made
    save()

    // 6. store what this cycle made
    io.checkpoint()
    if (!(await io.goto(cfg.output, 'output chest'))) return stop('unreachable', 'cannot reach the output chest to store bricks')
    const out2 = await io.readChest(cfg.output)
    if (!out2 || out2.error) return stop('unreachable', `output chest: ${out2 ? out2.error : 'no read'}`)
    const r = await deposit(io, cfg, st, out2, cyc, save)
    st.runCycles++
    save()
    log(`cycle ${st.runCycles}: crafted ${made} stone bricks from ${stoneUsed} stone, stored ${cyc.deposited}, chest ${st.stock}/${cfg.target}`)
    if (r) return stop(r.status, r.why, { stock: st.stock })
  }
}

// smelt `k` job cobblestone into stone; fuel from the bag, the shortfall from the fuel chest when one is set. Returns a stop reason or null.
async function smelt(io, cfg, st, k, take, save = () => {}) {
  const keepCharcoal = io.charcoalReserve?.() || 0
  const fuelHeld = () => io.count('coal') + Math.max(0, io.count('charcoal') - keepCharcoal)
  if (fuelHeld() < fuelFor(k) && isPos(cfg.fuel)) {
    if (!(await io.goto(cfg.fuel, 'fuel chest'))) return { status: 'unreachable', why: 'cannot reach the fuel chest' }
    const src = await io.readChest(cfg.fuel)
    if (!src || src.error) return { status: 'unreachable', why: `fuel chest: ${src ? src.error : 'no read'}` }
    for (const f of FUELS) {
      const deficit = f === 'charcoal' ? Math.max(0, keepCharcoal - io.count(f)) : 0
      const short = fuelFor(k) - fuelHeld(), avail = tally(src, f)
      if (short <= 0 || avail <= 0) continue
      if (io.freeSlots() < 2) return { status: 'bag-full', why: 'my bag has no room for fuel' }
      const before = io.count(f)
      await io.fetch(cfg.fuel, f, Math.min(short + deficit, avail))
      const got = Math.max(0, io.count(f) - before)
      st.totals.fetchedFuel += got
      // what this batch burns is the job's (it goes back if the batch never lights); charcoal beyond it tops up the reserve, as before
      st.fuel[f] = (st.fuel[f] || 0) + Math.min(got, short)
    }
  }
  if (fuelHeld() < fuelFor(k)) return { status: 'no-fuel', why: `need ${fuelFor(k)} coal or charcoal to smelt ${k} cobblestone, have ${fuelHeld()}` }
  if (!isPos(cfg.furnace)) return { status: 'no-furnace', why: 'cobblestone needs smelting and no furnace is set' }
  if (!(await io.atFurnace(cfg.furnace))) return { status: 'no-furnace', why: 'the configured furnace is not there or not in view' }
  const cob0 = io.count('cobblestone'), stone0 = io.count('stone'), fuel0 = fuelHeld()
  // the batch leaves the bag for the furnace: book it there before the call, so a stop while it cooks never leaves "held" cobblestone
  // that only the bot's own cobblestone can match
  st.held.cobblestone = Math.max(0, st.held.cobblestone - k)
  st.furnace = { cobblestone: k }
  save()
  await io.smelt('cobblestone', k, { keepCharcoal })
  const used = Math.max(0, cob0 - io.count('cobblestone'))
  const gained = Math.max(0, io.count('stone') - stone0)       // the bag is the truth, not the furnace's report
  st.held.cobblestone += Math.max(0, k - used)                 // the part of the batch that came back unsmelted
  st.held.stone += gained
  const inFurnace = Math.max(0, Math.min(k, used) - gained)    // went in and did not come out (a failed take): still the job's, in the furnace
  st.furnace = inFurnace > 0 ? { cobblestone: inFurnace } : null
  let burnt = Math.max(0, fuel0 - fuelHeld())
  st.totals.smelted += gained; st.totals.fuelUsed += burnt
  for (const f of FUELS) { const d = Math.min(st.fuel[f] || 0, burnt); st.fuel[f] = (st.fuel[f] || 0) - d; burnt -= d }   // job fuel burns first (S.fuelPlan: coal, then charcoal)
  return null
}

// job fuel in the bag: never more than the bag holds above the charcoal reserve
function fuelHeld(io, st, name) {
  const keep = name === 'charcoal' ? (io.charcoalReserve?.() || 0) : 0
  return Math.max(0, Math.min(st.fuel[name] || 0, io.count(name) - keep))
}

// take an earlier load out of the job furnace (the bot stands at it): its stone and unsmelted cobblestone are the job's again, up to the
// load; the fuel left in it comes back to the bag (job fuel stays capped at what the bag holds)
async function collect(io, cfg, st, save = () => {}) {
  const load = (st.furnace && st.furnace.cobblestone) || 0
  if (load <= 0) { st.furnace = null; return true }
  const stone0 = io.count('stone'), cob0 = io.count('cobblestone')
  const r = await io.collectFurnace(cfg.furnace)
  if (!r || r.error) { save(); return false }
  const stone = Math.min(load, Math.max(0, io.count('stone') - stone0))
  const cob = Math.min(load - stone, Math.max(0, io.count('cobblestone') - cob0))
  st.held.stone += stone; st.held.cobblestone += cob
  st.totals.smelted += stone
  st.furnace = null
  for (const f of FUELS) st.fuel[f] = fuelHeld(io, st, f)
  save()
  return true
}

// store min(owed, bricks in the bag) and read the chest back; returns a stop reason or null
async function deposit(io, cfg, st, read, cyc, save) {
  const before = tally(read, 'stone_bricks')
  const want = Math.max(0, Math.min(io.count('stone_bricks'), st.owed))
  if (want <= 0) { st.owed = 0; return null }
  if (roomFor(read, 'stone_bricks') <= 0) return { status: 'output-full', why: `the output chest is full; ${want} stone bricks stay in my bag` }
  const bagBefore = io.count('stone_bricks')
  let moved = 0
  try {
    await io.store(cfg.output, 'stone_bricks', want)
  } finally {
    moved = Math.min(want, Math.max(0, bagBefore - io.count('stone_bricks')))
    st.owed -= moved
    save()
  }
  const after = await io.readChest(cfg.output)
  if (!after || after.error) return { status: 'unreachable', why: 'could not read the output chest back' }
  const stored = Math.min(moved, Math.max(0, tally(after, 'stone_bricks') - before))
  st.stock = tally(after, 'stone_bricks')
  st.totals.deposited += stored
  if (cyc) cyc.deposited = stored
  if (stored < want) return { status: 'output-full', why: `the output chest took ${stored} of ${want} stone bricks; the rest stays in my bag` }
  return null
}

module.exports = { runBricks, normalizeConfig, sizeBatch, roomFor, fuelFor, DEFAULTS, PER_CRAFT }
