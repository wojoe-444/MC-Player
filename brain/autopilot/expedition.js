// A shipment belongs to one iron mission. Only count new raw iron observed
// during mining, then bound each subsequent receipt by what survived the trip.
'use strict'
const { HARD_AVOID } = require('../nav/blocks')
const stages = ['prepare', 'descend', 'extract', 'return', 'deliver']
// Grounded feet stay in these support cells. Stairs can support the
// player at full height, even when approached from the low side.
function lowFloor(floor) {
  return floor?.name === 'dirt_path' || floor?.name === 'farmland' || floor?.name === 'soul_sand' || floor?.name === 'mud' ||
    (floor?.name?.endsWith('_slab') && floor.getProperties?.()?.type === 'bottom')
}
function normalize(t) {
  if (!t || !stages.includes(t.stage)) return null
  const result = { stage: t.stage }
  for (const key of ['baseline', 'cargo', 'delivered', 'at']) {
    if (!Number.isSafeInteger(t[key]) || t[key] < 0 || (key !== 'at' && t[key] > 4096)) return null
    result[key] = t[key]
  }
  if (['return', 'deliver'].includes(t.stage) !== (t.cargo > 0)) return null
  return result
}

function create(now) { return { stage: 'prepare', at: now, baseline: 0, cargo: 0, delivered: 0 } }

function route(G, S, LD, home) {
  const raw = () => S.count('raw_iron')
  const pos = () => S.bot.entity.position
  const trip = () => G.mission?.shipment?.()
  const mark = (t, stage, why) => G.mission.recordShipment(t, stage, why)
  function fail(why) {
    G.stepWhy = why
    G.note('iron: ' + why)
    return false
  }
  function atHome() {
    const h = home(), p = pos(), feet = S.block(S.flo(p))
    return !!(h && S.bot.entity.onGround && p.y >= h.y - 1 && p.distanceTo(h) <= 8 && feet && feet.name !== 'ladder')
  }
  async function walkHome({ preparing = false } = {}) {
    const h = home()
    if (!h) return fail('missing home')
    if (!atHome()) {
      S.check()
      const ms = S.stepDeadline ? Math.min(90000, S.stepDeadline - Date.now() - 1000) : 90000
      if (ms < 1000) return fail('no walking time left')
      const below = pos().y < h.y - 1 && pos().distanceTo(h) <= 12
      const local = preparing && below
      const goal = new S.goals.GoalNear(h.x, h.y, h.z, local ? 6 : 3)
      const opts = { dig: false, escalate: false, ms, maxMs: ms }
      if (local) {
        // A stair can surface beside the shelter without reaching the bed.
        // Keep the whole landing cell within eight blocks, never under the floor.
        const near = goal.isEnd.bind(goal)
        goal.isEnd = p => {
          if (p.y < h.y - 1 || p.y > h.y + 1 || !near(p) || S.zoneRefuses(p)) return false
          const q = S.v(p.x, p.y, p.z)
          const feet = S.block(q), head = S.block(q.offset(0, 1, 0)), floor = S.block(q.offset(0, -1, 0))
          // Preparation rechecks the air cell at the player's floored position.
          if (lowFloor(floor)) return false
          return !!(feet && head && S.isAir(feet) && S.isAir(head) && S.solid(floor) &&
            !HARD_AVOID.includes(floor.name))
        }
        // One ordinary walk. No same-height midpoint retry or ladder construction.
        opts._closer = true
        opts.noLadders = true
      } else if (below && trip()?.stage === 'return') {
        // Return only needs grounded height. Higher paths still qualify.
        const near = goal.isEnd.bind(goal)
        goal.isEnd = p => p.y >= h.y - 1 && near(p) &&
          (p.y !== h.y - 1 || !lowFloor(S.block(S.v(p.x, p.y - 1, p.z))))
      }
      const end = Date.now() + ms
      const walk = await S.goto(goal, opts)
      if (local) {
        S.check()
        if (!walk.ok) return fail('no path back to home level')
        // goal_reached can fire just before the last jump lands.
        const until = Math.min(Date.now() + 500, end, S.stepDeadline || Infinity)
        for (let i = 0; i < 10 && !S.bot.entity.onGround && Date.now() + 50 <= until; i++) {
          S.check()
          await S.wait(50)
        }
        S.check()
        if (!goal.isEnd(S.flo(pos()))) return fail('no path back to home level')
      }
    }
    return atHome() || fail('no path back to home level')
  }
  function pickup(t) {
    if (t.stage !== 'extract' && t.stage !== 'return') return
    const gain = raw() - t.baseline
    if (gain <= t.cargo) return
    t.cargo = gain
    mark(t, 'return', 'picked up ' + gain + ' new raw iron')
  }
  async function returnHome(shaft) {
    if (!atHome() && shaft && pos().y < shaft.entry[1] && !(await LD.up(shaft))) {
      // A climb can stall at a hole that was out of reach from the foot.
      // Retry only when we are now there and have actually repaired it.
      S.check()
      if (!LD.inColumn(shaft) || (S.stepDeadline && S.stepDeadline - Date.now() < 60000) ||
          !await LD.repair(shaft) || !await LD.up(shaft)) return fail('blocked ladder on return')
    }
    return walkHome()
  }
  async function exit(t, shaft) {
    if (!(await returnHome(shaft))) return false
    t.cargo = Math.max(0, Math.min(t.cargo, raw() - t.baseline))
    if (!t.cargo) { mark(t, 'prepare', 'lost cargo before return'); return fail('missing raw iron on return') }
    mark(t, 'deliver', 'home with ' + t.cargo + ' new raw iron')
    return true
  }
  async function deliver(t, { walkOnly = false } = {}) {
    if (!atHome()) { mark(t, 'return', 'away from home before smelt'); return false }
    const before = raw(), ingots = S.count('iron_ingot')
    let batch = Math.min(t.cargo, before - t.baseline, 6)
    let fuel = S.fuelPlan?.(1)
    // A spare tool can split one coal load into several furnace visits.
    // Only switch when the normal smelt planner picks coal for the whole load.
    if (batch > 1 && fuel?.name?.startsWith('wooden_')) {
      const full = S.fuelPlan(batch)
      if (full?.name === 'coal' || full?.name === 'charcoal') fuel = full
    }
    // A log burns for just 1.5 items. Its four planks cover the entire
    // six-item shipment ceiling. Keep this inside the existing smelt turn.
    if (batch > 1 && fuel?.name?.endsWith('_log') && S.stepDeadline && (!G.fails['iron-smelt'] || walkOnly) && S.count(fuel.name)) {
      const log = fuel.name, planks = log.replace(/_log$/, '_planks')
      const owner = S.ctx, deadline = S.stepDeadline, logs = S.count(log), baseline = t.baseline
      const capacity = () => Math.floor(((deadline - Date.now()) / 3 - 15000) / 10500)
      const minimum = walkOnly ? Math.min(batch, Math.floor(fuel.per * fuel.have) + 1) : batch
      const ready = () => {
        if (owner !== S.ctx || S.aborted()) throw Object.assign(Error('delivery interrupted'), { name: 'AbortError' })
        S.check()
        return deadline === S.stepDeadline &&
          trip() === t && t.stage === 'deliver' && t.cargo >= batch && t.baseline === baseline && atHome() &&
          raw() === before && S.count('iron_ingot') === ingots && !S.inProjectField?.() &&
          !G.survivalDue() && !S.bot._combat?.engaged?.() && !S.bot._reflexes?.holder('hands') &&
          !S.bot._reflexes?.holder('body') && !(S.bot._breathBusyUntil > Date.now())
      }
      const fuelLogOnce = () => ready() && capacity() >= minimum && S.freeSlots() > 0 && !S.planks() &&
        S.count(log) === logs && S.fuelPlan(1)?.name === log && log
      // Use only an existing visible table. If this turn fails, let the
      // ordinary smelt run after cooldown instead of retrying the craft.
      // Only a log the nearby craft can turn into four planks: it reads the bot's recipe list, which in 1.21.6 makes planks from the
      // plain log alone. A stripped_oak_log fuel asked for stripped_oak_planks (no such item), the craft was refused and the whole
      // delivery turn failed (Wave 10C, live LAN 62616); such a wood now burns as it is, 1.5 items each, in this same turn.
      const plankRecipe = (at) => {
        const id = S.bot.registry?.itemsByName?.[planks]?.id
        if (id == null || typeof S.bot.recipesFor !== 'function') return false
        return S.bot.recipesFor(id, null, 1, at).some(r => r.result.count === 4 &&
          r.delta.some(d => d.count === -1 && S.bot.registry.items[d.id]?.name === log))
      }
      const table = S.tableNear(4)
      if (table && S.canSee(table) && plankRecipe(table) && fuelLogOnce()) {
        const made = await S.craft(planks, 4, { nearbyOnce: fuelLogOnce })
        if (!ready() || !made || S.count(log) !== logs - 1 || S.count(planks) !== 4) return false
        batch = Math.min(batch, capacity())
        if (batch < 1) return false
        fuel = S.fuelPlan(batch)
        if (fuel?.name !== planks) return false
      }
    }
    const available = fuel ? Math.floor(fuel.per * fuel.have) : 6
    const n = Math.min(batch, available)
    if (n <= 0) { t.cargo = 0; mark(t, 'prepare', 'cargo missing before smelt'); return false }
    const got = await S.smelt('raw_iron', n)
    const credited = Math.min(n, got, before - raw(), S.count('iron_ingot') - ingots)
    if (!(credited > 0) || !atHome()) return fail('smelt without verified delivery at home')
    t.cargo -= credited
    t.delivered += credited
    mark(t, t.cargo ? 'deliver' : 'prepare', 'smelted ' + credited + ' at home, total ' + t.delivered)
    G.dayCount('ingots', credited)
    return true
  }
  return { trip, mark, fail, walkHome, atHome, pickup, returnHome, exit, deliver }
}
module.exports = { create, normalize, route }
