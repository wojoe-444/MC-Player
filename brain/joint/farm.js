'use strict'
const fs = require('fs')
const { Vec3 } = require('vec3')
const { goals } = require('mineflayer-pathfinder')
const { isDeepStrictEqual } = require('util')

function check(ok, why) { if (!ok) throw Error(why) }
const point = xyz => new Vec3(...xyz)
const up = new Vec3(0, 1, 0)
const north = new Vec3(0, 0, -1)
const age = b => b.name === 'wheat' ? Number(b.getProperties().age) : -1
const count = (bot, name) => bot.inventory.items().reduce((n, i) => n + (i.name === name ? i.count : 0), 0)

function task(scope, key, baker) {
  const [kind, i] = key.split('.')
  const { farm, pos } = scope
  if (kind === 'survey') return { kind, target: farm, stand: point(farm.row[1]).offset(0, 0, -1) }
  if (kind === 'roof') return { kind, target: farm.roof[i], stand: point(farm.roof[i]).offset(0, -2, -1) }
  if (['till', 'sow', 'cut', 'replant'].includes(kind)) {
    return { kind, target: farm.row[i], stand: point(farm.row[i]).offset(0, 0, -1) }
  }
  // At z+1 a normal off-centre pathfinder stop can hide the adjacent
  // station behind its neighbour. The canopy plan also reserves z+2.
  const distance = farm?.roof.length && kind !== 'barrel' && kind !== 'crafting_table' ? 2 : 1
  return { station: kind === 'check' ? 'inspect' : kind, stand: point(pos.barrel).offset(baker ? 1 : 0, 0, distance) }
}

// Use only the host's walking movements. The normal long-range navigator can
// escalate a failed path into unapproved digging or bridging.
async function approach(bot, stand, guard) {
  const pf = bot.pathfinder
  const arrived = () => bot.entity.position.floored().equals(stand) && bot.entity.onGround
  check(!pf?.goal, 'navigation busy')
  if (arrived()) return
  const m = pf?.movements
  check(m && m.canDig === false && m.canOpenDoors === false && m.allow1by1towers === false &&
    m.allowParkour === false && m.scafoldingBlocks?.length === 0, 'safe walk unavailable')
  const goal = new goals.GoalBlock(stand.x, stand.y, stand.z)
  guard()
  try {
    pf.setGoal(goal)
    for (let i = 0; i < 160 && pf.goal === goal; i += 2) {
      await bot.waitForTicks(2)
      guard()
      check(pf.movements === m && !m.canDig && !m.scafoldingBlocks.length, 'walk policy changed')
    }
  } finally { if (pf.goal === goal) pf.setGoal(null) }
  check(!pf.goal && arrived(), 'walk did not reach approved stand')
}

function evidence({ kind, target }) {
  if (kind === 'survey') return { planted: target.row, glass: target.roof, source: target.water }
  if (kind === 'roof') return { placed: target, delta: { glass: -1 } }
  if (kind === 'till') return { farmlandBelow: target }
  if (kind === 'cut') return { harvested: target, age: 7, delta: { wheat: 1 } }
  return { planted: target, delta: { wheat_seeds: -1 } }
}

async function work({ bot, job, scope, guard, spare, toolSpare, file, started, begin }) {
  const { kind, target } = job
  // A ray to the centre of a recessed water block hits the bank first.
  // Sight the surface instead. Likewise check a roof from its underside.
  function face(xyz, y) {
    const pos = point(xyz)
    const eye = bot.entity.position.offset(0, bot.entity.eyeHeight, 0)
    const dir = pos.offset(.5, y, .5).minus(eye)
    check(dir.norm() < 4.5, 'plot face out of reach')
    const hit = bot.world.raycast(eye, dir.scaled(1 / dir.norm()), dir.norm() + .05,
      (b, iter) => b.position.equals(pos) || !!iter.intersect(b.shapes, b.position))
    check(hit?.position.equals(pos), 'plot face obscured')
    return hit
  }
  function source() {
    const water = face(scope.farm.water, .95)
    check(water.name === 'water' && Number(water.getProperties().level) === 0, 'missing water source')
  }
  const p = kind === 'survey' ? null : point(target)
  const roof = kind === 'roof', till = kind === 'till', cut = kind === 'cut'
  const item = roof ? 'glass' : cut ? 'wheat' : till ? null : 'wheat_seeds'
  const amount = () => count(bot, item)
  const visible = b => {
    check(b && bot.entity.position.offset(0, bot.entity.eyeHeight, 0).distanceTo(b.position.offset(.5, .5, .5)) < 4.5 &&
      bot.canSeeBlock(b), 'plot out of sight or reach')
    return b
  }
  function survey() {
    guard()
    const cell = bot.blockAt(p)
    check(cell, 'unloaded plot')
    if (roof) {
      if (cell.name !== 'air') return { cell: face(target, .02) }
      const support = face([p.x, p.y, p.z + 1], .5)
      check(p.z === scope.pos.barrel[2] + 4 ? ['stone', 'cobblestone'].includes(support.name) : support.name === 'glass', 'missing canopy support')
      return { cell, support }
    }
    source()
    const support = bot.blockAt(p.minus(up))
    check(support && (support.name === 'farmland' || (till && ['dirt', 'grass_block'].includes(support.name))), 'unexpected soil')
    if (cell.name === 'air') visible(support)
    else visible(cell)
    return { cell, support }
  }
  function ready({ cell, support }) {
    if (cut) {
      check(age(cell) === 7, 'crop not mature')
      check(spare('wheat_seeds') >= 1 && bot.inventory.emptySlotCount() >= 2, 'need replant seed and bag space')
    } else {
      check(cell.name === 'air' && (!till || support.name !== 'farmland'), 'occupied plot')
      if (item) check(spare(item) >= 1, 'stock reserved or missing')
      if (till) check(spare('wheat_seeds') >= 1, 'need seed before tilling')
    }
  }
  if (kind === 'survey') {
    guard()
    source()
    for (const xyz of target.row) check(age(visible(bot.blockAt(point(xyz)))) >= 0, 'missing replanted crop')
    for (const xyz of target.roof) check(face(xyz, .02).name === 'glass', 'missing roof')
    return evidence(job)
  }
  const initial = survey()
  if (cut && !started && age(initial.cell) >= 0 && age(initial.cell) < 7) return null
  let before
  function persist() {
    fs.writeFileSync(file + '.tmp', JSON.stringify(before))
    fs.renameSync(file + '.tmp', file)
  }
  // A late drop may increase the bag while the approved cell is still empty.
  // Never reset the baseline after placement or excuse a missing seed.
  const replant = kind === 'replant'
  function refreshEmpty({ cell }) {
    if (replant && cell.name === 'air' && amount() > before.count) {
      before.count = amount()
      persist()
    }
  }
  if (started) {
    before = JSON.parse(fs.readFileSync(file, 'utf8'))
    check(before.kind === kind && Number.isSafeInteger(before.count) && before.count >= 0, 'invalid field baseline')
  } else {
    ready(initial)
    before = { kind, count: amount() }
    persist()
    begin()
  }
  let spent = false
  const observed = ({ cell, support }) => {
    if (till) return cell.name === 'air' && support.name === 'farmland'
    if (cut) return cell.name === 'air' && amount() === before.count + 1
    if (replant && age(cell) >= 0 && (spent || before.spent === true)) return true
    return (roof ? cell.name === 'glass' : age(cell) >= 0) && amount() === before.count - 1
  }
  async function confirm() {
    for (let i = 0; i < 10 && !observed(survey()); i++) await bot.waitForTicks(2)
    check(observed(survey()), 'field result unconfirmed')
  }
  if (!observed(initial)) {
    check(!replant || before.spent !== true, 'confirmed replant missing')
    refreshEmpty(initial)
    check(amount() === before.count, 'field inventory changed')
    if (cut) {
      // An interrupted cut can leave drops on the ground. Never dig again
      // unless the exact planted cell still contains a mature crop.
      if (initial.cell.name !== 'air') {
        ready(initial)
        await bot.dig(initial.cell, true)
      }
      guard()
      check(survey().cell.name === 'air', 'harvest not observed')
      await collect(bot, p, guard)
    } else {
      ready(initial)
      const stack = bot.inventory.items().find(i => till ? /_hoe$/.test(i.name) && toolSpare(i.name) : i.name === item)
      check(stack, 'missing field equipment')
      await bot.equip(stack, 'hand')
      const live = survey()
      ready(live)
      refreshEmpty(live)
      check(bot.heldItem?.name === stack.name && amount() === before.count && (!till || toolSpare(stack.name)), 'field equipment changed')
      if (till) await bot.activateBlock(live.support, up, new Vec3(.5, 1, .5))
      else if (replant && bot.inventory.on && Number.isInteger(bot.quickBarSlot)) {
        // A later pickup can mask the debit in the final bag. Observe the
        // equipped slot only, from placement until the confirmation deadline.
        const slot = bot.QUICK_BAR_START + bot.quickBarSlot
        const debit = (at, old, next) => {
          if (at === slot && old?.name === item && (next == null || next.name === item) &&
              old.count === (next?.count ?? 0) + 1) spent = true
        }
        bot.inventory.on('updateSlot', debit)
        try {
          await bot.placeBlock(live.support, up)
          await confirm()
          if (spent) { before.spent = true; persist() }
          return evidence(job)
        } finally { bot.inventory.removeListener('updateSlot', debit) }
      } else await bot.placeBlock(live.support, roof ? north : up)
    }
    await confirm()
  }
  return evidence(job)
}

// Step up to the drop on the inspected cell without jumping on farmland.
async function collect(bot, p, guard) {
  const center = p.offset(.5, 0, .5)
  await bot.lookAt(center, true)
  try {
    for (let i = 0; i < 10 && bot.entity.position.distanceTo(center) > .45; i++) {
      guard()
      check(bot.blockAt(p)?.name === 'air' && bot.blockAt(p.minus(up))?.name === 'farmland', 'pickup site changed')
      bot.setControlState('forward', true)
      await bot.waitForTicks(1)
    }
  } finally { bot.setControlState('forward', false) }
  await bot.waitForTicks(12)
}

module.exports = { task, approach, work, validate: (job, body) => isDeepStrictEqual(evidence(job), body) }
