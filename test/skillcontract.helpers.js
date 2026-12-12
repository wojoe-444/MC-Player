// Local, deterministic fixtures for the skill contract (issue #443): a tiny world (bag, position, one chest, a furnace) behind the same readers the autopilot builds from the bot.
// No server, no clock, no files except the trace test's own temp directory. The recipes are the real ones from minecraft-data.
const VERSION = '1.21.6'
const mc = require('minecraft-data')(VERSION)
const { Recipe } = require('prismarine-recipe')(VERSION)
const { withPlankVariants } = require('../brain/autopilot/plankvariants')
const SC = require('../brain/skillcontract')

// recipesOf(name) in the shape craftplan wants: every recipe for the item, plank variants included (the list S.craft searches)
function recipesOf(name) {
  const item = mc.itemsByName[name]; if (!item) return []
  const all = withPlankVariants(Recipe.find(item.id, null), item, mc, Recipe)
  return all.map(r => ({ result: { count: r.result.count }, requiresTable: !!r.requiresTable, ingredients: r.delta.filter(d => d.count < 0).map(d => ({ name: mc.items[d.id].name, count: -d.count })) }))
}

// a block as the bot sees it in view: the registry's harvest list and drops
const ore = (name = 'iron_ore') => ({ name, harvestTools: mc.blocksByName[name].harvestTools, drops: mc.blocksByName[name].drops })

function makeWorld({ inv = {}, pos = [0, 64, 0], free = 20, box = null, table = true, furnace = false, seen = null } = {}) {
  const w = { inv: { ...inv }, pos: pos.slice(), free, box: box ? { name: box.name || 'chest', items: { ...(box.items || {}) }, inReach: box.inReach !== false, canSee: box.canSee !== false, dist: box.dist || 3, private: !!box.private } : null, table, furnace, seen: seen || [], calls: [] }
  w.env = {
    mc, inv: () => ({ ...w.inv }), freeSlots: () => w.free, pos: () => w.pos.slice(),
    recipesOf, tableOk: () => w.table, furnaceOk: () => w.furnace || (w.inv.furnace || 0) > 0,
    fuelPlan: () => { for (const n of ['coal', 'charcoal', 'oak_planks', 'oak_log']) if (w.inv[n]) return { name: n, per: n === 'coal' || n === 'charcoal' ? 8 : 1.5, have: w.inv[n] }; return null },
    smeltOf: { raw_iron: 'iron_ingot', cobblestone: 'stone', beef: 'cooked_beef' },
    blocksMatching: (what) => mc.blocksArray.filter(b => what instanceof RegExp ? what.test(b.name) : what.includes(b.name)),
    visibleTargets: () => w.seen,
    goalTarget: (g) => g && g.x != null ? { x: g.x, y: g.y, z: g.z } : null,
    zoneRefuses: (tg) => !!w.zoneRefuses && w.zoneRefuses(tg),
    arrived: (g) => g && g.x != null ? Math.hypot(g.x - w.pos[0], g.z - w.pos[2]) <= (g.r || 1) : null,
    container: (p) => w.box ? { name: w.box.name, inReach: w.box.inReach, canSee: w.box.canSee, dist: w.box.dist } : null,
    isPrivate: () => !!(w.box && w.box.private)
  }
  w.view = { inv: () => ({ ...w.inv }), pos: () => w.pos.slice(), free: () => w.free }
  w.give = (n, c) => { w.inv[n] = (w.inv[n] || 0) + c; if (w.inv[n] <= 0) delete w.inv[n] }
  return w
}

// an in-memory stand-in for bot._runInfo.trace that keeps what was written (the real recorder is exercised in skillcontract.trace.test.js)
function memTrace() {
  const recs = []; let n = 0
  const tr = {
    enabled: () => true, recs,
    observe(o) { const cid = 'c-test-' + (++n); recs.push({ ev: 'observation', cid, ...o }); return cid },
    decide(cid, o) { recs.push({ ev: 'decision', cid, ...o }); return cid },
    start(cid, o) { recs.push({ ev: 'skill', cid, ...o }); return true },
    outcome(cid, o) { recs.push({ ev: 'outcome', cid, ...o }); return true }
  }
  return tr
}

function makeContract(w, { trace, ...rest } = {}) {
  const specs = SC.makeSpecs(w.env)
  const tr = trace === undefined ? memTrace() : trace          // pass null for no recorder
  const c = SC.createContract({ specs, view: w.view, trace: () => tr, isCancel: (e) => !!e && (e.name === 'AbortError' || e.name === 'StepTimeout'), ...rest })
  c.tr = tr
  return c
}
const abortErr = () => { const e = new Error('aborted'); e.name = 'AbortError'; return e }

module.exports = { ore, mc, recipesOf, makeWorld, memTrace, makeContract, abortErr, SC }
