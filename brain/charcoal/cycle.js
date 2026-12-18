// brain/charcoal/cycle: the charcoal processing loop (issue #732, CIV-12). Pure logic over an `io` the module builds from the autopilot's
// body skills (S.goto, S.fetch, S.smelt, S.store); tests build one from a fixture world. One cycle:
//   read the output chest (stop at target / when it is full) -> check fuel for the batch -> fetch logs from the stocked log chest ->
//   smelt them at the configured furnace -> store this cycle's net charcoal in the output chest, keeping `restartFuel` charcoal in the bag.
// Every amount is read back from the world: bag counts before and after each step, the output chest before and after each store.
// Supplied inputs are not rewarded: the starter fuel above the reserve stays in the bag; only charcoal the cycles made (minus the
// charcoal they burnt) goes into the chest. Nothing is ever dropped: charcoal that does not fit stays in the bag and the loop stops.
'use strict'

// the logs S.smelt knows turn into charcoal: the one list autopilot/skills.js SMELT_OF reads (test/charcoal.test.js keeps the two in step).
// It holds the wood blocks and stripped forms too: a log chest of oak_wood on the Earth map stopped the job with no-logs.
const { CHARCOAL_LOGS: LOGS } = require('../autopilot/timber')
const PER_FUEL = 8                                       // items one coal or charcoal smelts
const STACK = 64
const DEFAULTS = { target: 16, batch: 8, restartFuel: 2, maxCycles: 32 }

const fuelFor = (n) => Math.ceil(n / PER_FUEL)
// the smallest batch whose net (made minus burnt) covers what the chest still needs, never above the batch size
function sizeBatch(need, batch) {
  for (let n = 1; n <= batch; n++) if (n - fuelFor(n) >= need) return n
  return batch
}
// room for `name` in a chest read: empty slots plus the free part of its stacks
function roomFor(read, name) {
  let room = (read.free || 0) * STACK
  for (const s of read.stacks || []) if (s.name === name) room += Math.max(0, STACK - s.count)
  return room
}
const tally = (read, name) => (read.stacks || []).filter(s => s.name === name).reduce((a, s) => a + s.count, 0)

function normalizeConfig(c = {}) {
  const cfg = { ...DEFAULTS, ...c }
  for (const k of ['target', 'batch', 'restartFuel', 'maxCycles']) cfg[k] = Math.max(0, Math.floor(Number(cfg[k]) || 0))
  cfg.batch = Math.min(Math.max(1, cfg.batch), STACK)
  // the reserve must light the next batch on its own
  cfg.restartFuel = Math.max(cfg.restartFuel, fuelFor(cfg.batch))
  return cfg
}
const missing = (cfg) => ['logs', 'output', 'furnace'].filter(k => !(Array.isArray(cfg[k]) && cfg[k].length === 3 && cfg[k].every(Number.isInteger)))

// st: the persisted run state ({ cycles, totals, owed, logsHeld, stalls, smelting }); updated in place, `save()` after every step that changed it.
async function runCharcoal(io, config, st, { save = () => {}, log = () => {}, resumed = false } = {}) {
  const cfg = normalizeConfig(config)
  const gap = missing(cfg)
  if (gap.length) return { status: 'not-configured', why: `set the ${gap.join(', ')} position${gap.length > 1 ? 's' : ''}` }
  st.cycles = st.cycles || []; st.totals = st.totals || { logs: 0, produced: 0, fuelUsed: 0, net: 0, deposited: 0 }
  st.owed = st.owed || 0; st.logsHeld = st.logsHeld || 0; st.stalls = st.stalls || 0
  const end = (status, why, extra = {}) => { st.lastStop = { status, why }; save(); return { status, why, ...extra, cycles: st.runCycles || 0, totals: st.totals } }
  if (!resumed) st.runCycles = 0
  // Every stop: logs fetched for a batch that is not smelted now go back where they came from. They used to go back only at the target: after a
  // stop for a walled furnace or a shut doorway the 8 borrowed logs stayed in the bag, where the bot's other work treats logs as its own, and a
  // later start counted whatever oak the bag then held as the job's (test/foodplot-and-charcoal-physics.test.js C2, C3).
  const stop = async (status, why, extra = {}, { logChestUnreachable = false } = {}) => {
    if (!logChestUnreachable && st.logsHeld > 0 && st.heldLog && io.count(st.heldLog) > 0 && (await io.goto(cfg.logs, 'log chest'))) {
      const give = Math.min(st.logsHeld, io.count(st.heldLog)), before = io.count(st.heldLog)
      await io.store(cfg.logs, st.heldLog, give)
      st.logsHeld = Math.max(0, st.logsHeld - (before - io.count(st.heldLog)))
    }
    return end(status, why, extra)
  }
  const finish = stop

  for (;;) {
    io.checkpoint()
    // 0. a batch a stop left in the furnace: emptied and counted before anything else
    if (st.smelting) {
      const r = await recoverFurnace(io, cfg, st, { save, log })
      if (r) return stop(r.status, r.why)
    }
    // 1. the output chest: target and room
    if (!(await io.goto(cfg.output, 'output chest'))) return stop('unreachable', 'cannot reach the output chest')
    const out = await io.readChest(cfg.output)
    if (!out || out.error) return stop('unreachable', `output chest: ${out ? out.error : 'no read'}`)
    const stock = tally(out, 'charcoal')
    st.stock = stock
    if (stock >= cfg.target) return finish('target', `the output chest holds ${stock}/${cfg.target} charcoal`, { stock })
    // charcoal made earlier and not stored yet goes in first
    if (st.owed > 0) {
      const r = await deposit(io, cfg, st, out, 0)
      if (r) return stop(r.status, r.why, { stock: st.stock })
      continue
    }
    if (cfg.maxCycles && st.runCycles >= cfg.maxCycles) return finish('max-cycles', `${st.runCycles} cycles this run`, { stock })
    if (roomFor(out, 'charcoal') <= 0) return stop('output-full', 'the output chest has no room for charcoal', { stock })

    // 2. the batch and its fuel
    let n = sizeBatch(cfg.target - stock, cfg.batch)
    const fuel = io.count('charcoal') + io.count('coal')
    if (fuel < fuelFor(n)) return stop('no-fuel', `need ${fuelFor(n)} coal or charcoal to light ${n} logs, have ${fuel}`, { stock })

    // 3. logs: the ones fetched earlier and not smelted yet first, then the log chest. Only fetched logs are smelted: the bot's own stay.
    io.checkpoint()
    let name = st.logsHeld > 0 && st.heldLog && io.count(st.heldLog) > 0 ? st.heldLog : null
    const held = () => (name ? Math.min(io.count(name), st.logsHeld) : 0)
    if (!name) st.logsHeld = 0
    if (held() < n) {
      if (!(await io.goto(cfg.logs, 'log chest'))) return stop('unreachable', 'cannot reach the log chest', {}, { logChestUnreachable: true })
      const src = await io.readChest(cfg.logs)
      if (!src || src.error) return stop('unreachable', `log chest: ${src ? src.error : 'no read'}`, {}, { logChestUnreachable: true })
      if (!name) name = LOGS.map(l => [l, tally(src, l)]).filter(([, c]) => c > 0).sort((a, b) => b[1] - a[1])[0]?.[0]
      const avail = name ? tally(src, name) : 0
      if (held() + avail <= 0) return stop('no-logs', 'the log chest has no logs left', { stock })
      const take = Math.min(n - held(), avail)
      if (take > 0) {
        if (io.freeSlots() < 2) return stop('bag-full', 'my bag has no room for logs', { stock })
        const before = io.count(name)
        await io.fetch(cfg.logs, name, take)
        const got = io.count(name) - before                    // the bag is the truth, not the call's return
        if (got <= 0) return stop('fetch-refused', `could not take ${name} from the log chest`, { stock })
        st.logsHeld += got; st.heldLog = name; st.totals.fetched = (st.totals.fetched || 0) + got; save()
      }
    }
    n = Math.min(n, held())
    if (fuel < fuelFor(n)) return stop('no-fuel', `need ${fuelFor(n)} fuel for ${n} logs, have ${fuel}`, { stock })

    // 4. smelt at the configured furnace (never a new one)
    io.checkpoint()
    if (!(await io.atFurnace(cfg.furnace))) return stop('no-furnace', 'the configured furnace is not there or not in view')
    const logs0 = io.count(name), char0 = io.count('charcoal'), coal0 = io.count('coal')
    // A stop in the middle of the smelt leaves the logs and the fuel IN the furnace (S.smelt closes the window and throws). st.logsHeld still
    // counted them as in the bag, so the next start took the bot's own logs of that kind for them and smelted those (C4). The bag's change is
    // noted the moment the smelt stops, and the next start empties the furnace first (recoverFurnace).
    st.smelting = { log: name, n, logs0, char0, coal0 }
    save()
    let reported
    try { reported = await io.smelt(name, n, { keepFuelLogs: Math.max(0, logs0 - n) }) } catch (e) {
      const sm = measureSmelt(io, st)
      if (!sm.logsOut && sm.charDelta >= 0 && !sm.coalOut) st.smelting = null      // nothing of the batch went in
      save()
      throw e
    }
    st.smelting = null
    const logsUsed = Math.max(0, logs0 - io.count(name))
    // the bag's charcoal change is the measured net (made minus burnt); the furnace's own count is only an upper hint
    const net = io.count('charcoal') - char0
    const produced = Math.min(logsUsed, Math.max(Number(reported) || 0, Math.max(0, net)))
    const fuelUsed = Math.max(0, produced - net)
    const coalUsed = Math.max(0, coal0 - io.count('coal'))
    st.logsHeld = Math.max(0, st.logsHeld - logsUsed)
    st.totals.logs += logsUsed; st.totals.produced += produced; st.totals.fuelUsed += fuelUsed + coalUsed; st.totals.net += net
    const cyc = { n, log: name, produced, fuelUsed, coalUsed, net, deposited: 0 }
    st.cycles.push(cyc); if (st.cycles.length > 20) st.cycles.shift()
    if (net <= 0) {
      st.stalls++; save()
      log(`cycle made no net charcoal from ${n} ${name} (stall ${st.stalls})`)
      if (st.stalls >= 2) return stop('stalled', 'two batches in a row made no charcoal', { stock })
      continue
    }
    st.stalls = 0
    st.owed += net
    save()

    // 5. store this cycle's net charcoal; the reserve stays in the bag
    io.checkpoint()
    if (!(await io.goto(cfg.output, 'output chest'))) return stop('unreachable', 'cannot reach the output chest to store charcoal')
    const out2 = await io.readChest(cfg.output)
    if (!out2 || out2.error) return stop('unreachable', `output chest: ${out2 ? out2.error : 'no read'}`)
    const r = await deposit(io, cfg, st, out2, cyc)
    st.runCycles++
    save()
    log(`cycle ${st.runCycles}: ${n} ${name} -> ${produced} charcoal, burnt ${fuelUsed} charcoal${coalUsed ? ` + ${coalUsed} coal` : ''}, stored ${cyc.deposited}, chest ${st.stock}`)
    if (r) return stop(r.status, r.why, { stock: st.stock })
  }
}

// What left the bag for the batch in st.smelting (measured once: when the smelt was stopped, or else at the next start). The logs that left are in
// the furnace or smelted, so they no longer count as held.
function measureSmelt(io, st) {
  const sm = st.smelting
  if (sm.measured) return sm
  sm.logsOut = Math.max(0, sm.logs0 - io.count(sm.log))
  sm.charDelta = io.count('charcoal') - sm.char0
  sm.coalOut = Math.max(0, sm.coal0 - io.count('coal'))
  sm.measured = true
  st.logsHeld = Math.max(0, st.logsHeld - sm.logsOut)
  return sm
}

// Empty the furnace of a stopped batch (its charcoal, the logs not smelted yet, the fuel not burnt) and count the batch from the bag: the logs
// that did not come back were smelted, the charcoal that came back less the fuel that went in is its net. -> a stop reason or null.
async function recoverFurnace(io, cfg, st, { save, log }) {
  const sm = measureSmelt(io, st)
  if (!sm.logsOut && sm.charDelta >= 0 && !sm.coalOut) { st.smelting = null; save(); return null }
  if (typeof io.drainFurnace !== 'function') return { status: 'no-furnace', why: 'my last batch is still in the furnace and I cannot empty it' }
  if (!(await io.atFurnace(cfg.furnace))) return { status: 'no-furnace', why: `my last batch (${sm.logsOut} ${sm.log}) is still in the furnace and I cannot get to it` }
  const back = await io.drainFurnace(cfg.furnace, sm.log)
  if (!back || back.error) return { status: 'no-furnace', why: `could not empty the furnace: ${back ? back.error : 'no answer'}` }
  const logsUsed = Math.max(0, sm.logsOut - back.input)
  const net = sm.charDelta + back.output + back.fuel
  const produced = Math.min(logsUsed, Math.max(back.output, net))
  const fuelUsed = Math.max(0, produced - net), coalUsed = Math.max(0, sm.coalOut - back.coal)
  st.logsHeld += back.input; st.heldLog = sm.log
  st.totals.logs += logsUsed; st.totals.produced += produced; st.totals.fuelUsed += fuelUsed + coalUsed; st.totals.net += net
  st.cycles.push({ n: sm.n, log: sm.log, produced, fuelUsed, coalUsed, net, deposited: 0, recovered: true }); if (st.cycles.length > 20) st.cycles.shift()
  if (net > 0) { st.owed += net; st.stalls = 0 }
  st.smelting = null
  save()
  log(`emptied the furnace of a stopped batch: ${back.output} charcoal, ${back.input} ${sm.log} and ${back.fuel} fuel back; ${logsUsed} smelted, net ${net}`)
  return null
}

// store min(bag above the reserve, owed) and read the chest back; returns a stop reason or null
async function deposit(io, cfg, st, read, cyc) {
  const before = tally(read, 'charcoal')
  const want = Math.max(0, Math.min(io.count('charcoal') - cfg.restartFuel, st.owed))
  if (want <= 0) { st.owed = 0; return null }                // nothing above the reserve: the made charcoal rebuilt it
  if (roomFor(read, 'charcoal') <= 0) return { status: 'output-full', why: `the output chest is full; ${want} charcoal stays in my bag` }
  await io.store(cfg.output, 'charcoal', want)
  const after = await io.readChest(cfg.output)
  if (!after || after.error) return { status: 'unreachable', why: 'could not read the output chest back' }
  const stored = Math.max(0, tally(after, 'charcoal') - before)   // the chest is the truth
  st.owed = Math.max(0, st.owed - stored); st.stock = tally(after, 'charcoal')
  st.totals.deposited += stored
  if (cyc) cyc.deposited = stored
  if (stored < want) return { status: 'output-full', why: `the output chest took ${stored} of ${want} charcoal; the rest stays in my bag` }
  return null
}

module.exports = { runCharcoal, normalizeConfig, sizeBatch, roomFor, fuelFor, LOGS, DEFAULTS }
