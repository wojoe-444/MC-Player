// A shipment belongs to one iron mission. Only count new raw iron observed
// during mining, then bound each subsequent receipt by what survived the trip.
'use strict'
const stages = ['prepare', 'descend', 'extract', 'return', 'deliver']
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
  async function walkHome() {
    const h = home()
    if (!h) return fail('missing home')
    if (!atHome()) {
      S.check()
      const ms = S.stepDeadline ? Math.min(90000, S.stepDeadline - Date.now() - 1000) : 90000
      if (ms < 1000) return fail('no walking time left')
      await S.goto(new S.goals.GoalNear(h.x, h.y, h.z, 3), { dig: false, escalate: false, ms, maxMs: ms })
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
  async function deliver(t) {
    if (!atHome()) { mark(t, 'return', 'away from home before smelt'); return false }
    const before = raw(), ingots = S.count('iron_ingot')
    const fuel = S.fuelPlan?.(1)
    const available = fuel ? Math.floor(fuel.per * fuel.have) : 6
    const n = Math.min(t.cargo, before - t.baseline, 6, available)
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
