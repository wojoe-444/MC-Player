// brain/coord/jobs: the existing production loops as coordinated jobs (issue #739, CIV-24). See README.md.
'use strict'
const { runBricks } = require('../bricks/cycle')
const { runCharcoal, normalizeConfig: charcoalConfig } = require('../charcoal/cycle')
const { runRestock } = require('../warehouse/restock')
const { isPos } = require('./plan')

const defined = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null))
const finished = (ok) => (s) => !ok.includes(s)

async function storeOwed(io, pos, item, st, reserve = 0) {
  const n = Math.min(st.owed || 0, Math.max(0, io.count(item) - reserve))
  if (n <= 0) { st.owed = 0; return 0 }
  if (!(await io.goto(pos, 'output chest'))) return 0
  const before = io.count(item)
  try { await io.store(pos, item, n) } finally { st.owed = Math.max(0, st.owed - Math.max(0, before - io.count(item))) }
  return before - io.count(item)
}

function makeJobs({ ioFor, state, save = () => {}, log = () => {}, book, by, busy = () => false, warehouseKeep = () => 0 }) {
  const slot = (t) => (state[t.id] = state[t.id] || {})
  const io = (job, checkpoint) => {
    const body = ioFor(job)
    return { ...body, checkpoint, charcoalReserve: () => Math.max(body.charcoalReserve?.() || 0, state.restartFuel || 0) }
  }
  const p = (t) => t.params || {}
  return {
    bricks: {
      item: 'stone_bricks',
      positions: (t) => [p(t).input, p(t).furnace, p(t).fuel].filter(isPos),
      pending: (t) => { const s = state[t.id]; return !!s && ((s.owed || 0) > 0 || Object.values(s.held || {}).some(n => n > 0)) },
      blocked: finished(['target', 'max-cycles']),
      busy: () => busy('bricks'),
      run: (t, { checkpoint, cycles, level = t.level }) => runBricks(io('bricks', checkpoint),
        defined({ input: p(t).input, output: t.chest, furnace: p(t).furnace, fuel: p(t).fuel, batch: p(t).batch, target: level, maxCycles: Math.max(1, cycles) }),
        slot(t), { save, log: (m) => log(`bricks ${m}`) }),
      async settle(t, { checkpoint, cycles }) {
        await storeOwed(io('bricks', checkpoint), t.chest, 'stone_bricks', slot(t)); save()
        return this.run(t, { checkpoint, cycles, level: 0 })
      }
    },
    charcoal: {
      item: 'charcoal',
      positions: (t) => [p(t).logs, p(t).furnace].filter(isPos),
      pending: (t) => { const s = state[t.id]; return !!s && ((s.owed || 0) > 0 || (s.logsHeld || 0) > 0) },
      blocked: finished(['target', 'max-cycles']),
      busy: () => busy('charcoal'),
      config: (t, level, cycles) => defined({ logs: p(t).logs, output: t.chest, furnace: p(t).furnace, batch: p(t).batch, restartFuel: p(t).restartFuel, target: level, maxCycles: Math.max(1, cycles) }),
      run(t, { checkpoint, cycles, level = t.level }) {
        const config = this.config(t, level, cycles)
        state.restartFuel = charcoalConfig(config).restartFuel
        return runCharcoal(io('charcoal', checkpoint), config, slot(t), { save, log: (m) => log(`charcoal ${m}`) })
      },
      async settle(t, { checkpoint, cycles }) {
        await storeOwed(io('charcoal', checkpoint), t.chest, 'charcoal', slot(t), charcoalConfig(this.config(t, 0, cycles)).restartFuel); save()
        return this.run(t, { checkpoint, cycles, level: 0 })
      }
    },
    restock: {
      positions: (t) => (p(t).warehouse || []).filter(isPos),
      pending: (t) => { const s = state[t.id]; return !!s && (s.carry || []).some(c => c.n > 0) },
      blocked: finished(['stocked']),
      busy: () => busy('warehouse'),
      run: (t, { checkpoint, level = t.level }) => runRestock(io('restock', checkpoint),
        { warehouse: p(t).warehouse || [], keep: { [t.item]: Math.max(p(t).keep || 0, warehouseKeep(t.item)) }, maxTrip: p(t).maxTrip, requests: [{ id: `coord:${t.id}`, chest: t.chest, item: t.item, level: level > 0 ? level : Number.EPSILON }] },
        slot(t), { book, by, save, ownsHold: hold => hold.request === `coord:${t.id}`, log: (m) => log(`restock ${m}`) }),
      settle(t, { checkpoint, cycles }) { return this.run(t, { checkpoint, cycles, level: 0 }) }
    }
  }
}

module.exports = { makeJobs }
