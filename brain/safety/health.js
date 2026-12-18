// Health policy. Pure functions, no bot access.
const { FOOD_NEVER, FOOD_EMERGENCY, FOOD_SPARE, FOOD_LAST_RESORT } = require('./profiles')

const HEALTH_DEFAULTS = { lowHealth: 9.5, recoverHealth: 14, eatHealth: 16, eatSafeDist: 6, eatCloseDist: 4, idleEatFood: 14, idleEat: false }

// Latch with hysteresis: enters "recovering" below lowHealth, leaves at recoverHealth.
function nextRecovering(prev, health, cfg = {}) {
  const C = { ...HEALTH_DEFAULTS, ...cfg }
  if (health <= C.lowHealth) return true
  if (health >= C.recoverHealth) return false
  return !!prev
}

// Should the bot eat right now? nearestThreat = distance of the closest hostile that matters (Infinity when none).
// Returns { eat:boolean, emergency:boolean, why }.
function shouldEat({ health, food, nearestThreat = Infinity, recovering = false }, cfg = {}) {
  const C = { ...HEALTH_DEFAULTS, ...cfg }
  const no = { eat: false, emergency: false, why: '' }
  if (food === undefined || food >= 20) return no
  const emergency = health <= C.lowHealth
  if (nearestThreat <= C.eatCloseDist) return no                    // never stand and chew next to a mob
  if (emergency) return { eat: true, emergency: true, why: 'low health' }
  if (recovering && food < 18) return { eat: true, emergency: false, why: 'recovering (natural regen needs food >= 18)' }
  if (nearestThreat < Infinity) {
    if (health < C.eatHealth && food <= 17 && nearestThreat >= C.eatSafeDist) return { eat: true, emergency: false, why: 'hurt with mobs about' }
    return no
  }
  if (C.idleEat && (food <= C.idleEatFood)) return { eat: true, emergency: false, why: 'hungry' }
  return no
}

// Pick the food to eat. items = bot.inventory.items(); foods = registry.foodsByName.
function chooseFood(items, foods, { food = 0, emergency = false } = {}) {
  const deficit = 20 - food
  const cands = []
  for (const it of items) {
    const f = foods[it.name]
    if (!f || FOOD_NEVER.has(it.name)) continue
    if (FOOD_EMERGENCY.has(it.name) && !emergency) continue
    cands.push({ it, points: f.foodPoints, sat: f.saturation, spare: FOOD_SPARE.has(it.name) ? 1 : 0, golden: FOOD_EMERGENCY.has(it.name) ? 1 : 0 })
  }
  if (!cands.length) return null
  cands.sort((a, b) => a.golden - b.golden || a.spare - b.spare || b.sat - a.sat || b.points - a.points)
  // avoid wasting a big meal on a small deficit when something smaller still does the job
  const fitting = cands.filter(c => c.points <= deficit + 2 && !c.golden && !c.spare)
  return (fitting.length && !emergency ? fitting[0] : cands[0]).it
}

// Minecraft heals on its own only while food >= 18 (REGEN_FOOD). Waiting for health with less food and nothing that brings it there is a wait that can never end.
const REGEN_FOOD = 18

// Last resort (FOOD_LAST_RESORT: rotten flesh): only when no other food is carried at all (normal, farm stock or golden: chooseFood with emergency finds nothing),
// natural regen is off (food < 18), the bot is hurt (emergency or recovering) and no Hunger effect is on. Returns the item or null.
function lastResortFood(items, foods, { food = 0, emergency = false, recovering = false, hungerActive = false } = {}) {
  if (food >= REGEN_FOOD || !(emergency || recovering) || hungerActive) return null
  if (chooseFood(items, foods, { food, emergency: true })) return null
  return items.find(it => FOOD_LAST_RESORT.has(it.name) && foods[it.name]) || null
}

// Can waiting heal the bot? true when food >= 18 already, or when it carries anything the safety module would eat (normal, farm stock, golden, or the
// last resort unless a Hunger effect blocks it right now). With nothing at all to eat the wait can never end, and the hold is skipped. Some food that
// does not reach 18 (one bread at food 10) still holds: the bot eats it and walks to a shelter, and holdMaxMs (120 s) bounds that wait as before.
// { ok, food, reach, enough } where reach = food points carried, enough = they get food to 18.
function canRegen(items, foods, { food = 0, hungerActive = false } = {}) {
  if (food >= REGEN_FOOD) return { ok: true, food, reach: 0, enough: true }
  let reach = 0
  for (const it of items) {
    const f = foods[it.name]
    if (!f) continue
    if (FOOD_LAST_RESORT.has(it.name)) { if (!hungerActive) reach += f.foodPoints * it.count; continue }
    if (FOOD_NEVER.has(it.name)) continue
    reach += f.foodPoints * it.count
  }
  return { ok: reach > 0, food, reach, enough: food + reach >= REGEN_FOOD }
}

module.exports = { HEALTH_DEFAULTS, REGEN_FOOD, nextRecovering, shouldEat, chooseFood, lastResortFood, canRegen }
