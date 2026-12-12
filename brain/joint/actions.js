'use strict'
// One bounded action per scheduler turn. The board is the shared checkpoint.
// Only the acting player saves the before-image of its own inventory.
const fs = require('fs')
const { Vec3 } = require('vec3')
const { isDeepStrictEqual } = require('util')

const changes = {
  barrel: { barrel: -1 },
  crafting_table: { crafting_table: -1 },
  deposit: { wheat: -3 },
  take: { wheat: 3 },
  bake: { wheat: -3, bread: 1 }
}
const count = (items, name) => items.reduce((sum, i) => sum + (i.name === name ? i.count : 0), 0)
function check(ok, why) { if (!ok) throw new Error(why) }

function evidence(phase, pos) {
  if (phase === 'inspect') return { table: true, barrel: 0 }
  const delta = changes[phase]
  if (phase === 'bake') return { delta, output: 'bread' }
  if (phase === 'deposit' || phase === 'take') return { delta, barrel: phase === 'deposit' ? 3 : 0 }
  return { delta, placed: pos[phase] }
}

module.exports = async function act({ bot, phase, pos, file, guard, started, begin, spare }) {
  const delta = changes[phase]
  const bag = () => Object.fromEntries(Object.keys(delta).map(k => [k, count(bot.inventory.items(), k)]))
  const eye = () => bot.entity.position.offset(0, bot.entity.eyeHeight, 0)
  function visible(block) {
    check(block && eye().distanceTo(block.position.offset(.5, .5, .5)) < 4, 'out of sight or reach')
    if (!bot.canSeeBlock(block)) {
      // From the table placement stand its new block may obscure the
      // barrel's centre. Inspect the exposed top, never interact through it.
      check(placing && block.name === 'barrel' && phase === 'crafting_table' && bot.world?.raycast, 'out of sight or reach')
      const dir = block.position.offset(.5, .99, .5).minus(eye())
      const hit = bot.world.raycast(eye(), dir.scaled(1 / dir.norm()), dir.norm() + .05,
        (b, iter) => !!iter.intersect(b.shapes, b.position))
      check(hit?.position.equals(block.position), 'out of sight or reach')
    }
    return block
  }
  const placing = phase === 'barrel' || phase === 'crafting_table'
  function survey() {
    guard()
    const blocks = {}
    for (const [name, xyz] of Object.entries(pos)) {
      const p = new Vec3(...xyz)
      const block = bot.blockAt(p)
      check(block, 'unloaded site')
      if (placing && (phase === 'barrel' || name === phase) && block.name === 'air') {
        blocks[name] = null
        continue
      }
      check(block.name === name && !(phase === 'barrel' && name !== phase), 'site conflict at ' + name)
      blocks[name] = visible(block)
    }
    return blocks
  }

  const blocks = survey()
  if (phase === 'inspect') {
    const window = await bot.openContainer(blocks.barrel)
    try { check(window.containerItems().length === 0, 'unexpected leftovers') }
    finally { await window.close() }
    survey()
    return evidence(phase, pos)
  }
  let before
  if (started) {
    check(fs.existsSync(file), 'missing private before-image')
    before = JSON.parse(fs.readFileSync(file, 'utf8'))
  } else {
    check(!placing || !blocks[phase], 'occupied site')
    before = bag()
    checkSpare()
    fs.writeFileSync(file + '.tmp', JSON.stringify(before))
    fs.renameSync(file + '.tmp', file)
    begin()
  }
  const matches = (factor) => {
    const current = bag()
    return Object.keys(delta).every(k => current[k] === before[k] + factor * delta[k])
  }
  function checkSpare() {
    for (const [k, n] of Object.entries(delta)) if (n < 0) check(spare(k) >= -n, 'stock reserved or missing')
  }
  function ready() {
    guard()
    check(matches(0), 'unexpected inventory change')
    checkSpare()
  }

  if (placing) {
    if (!blocks[phase]) {
      ready()
      await bot.equip(bot.inventory.items().find(i => i.name === phase), 'hand')
      ready()
      check(!survey()[phase] && bot.heldItem?.name === phase, 'placement changed')
      const support = visible(bot.blockAt(new Vec3(...pos[phase]).offset(0, -1, 0)))
      check(['stone', 'dirt', 'grass_block', 'cobblestone'].includes(support.name), 'unsafe support')
      await bot.placeBlock(support, new Vec3(0, 1, 0))
    }
    check(survey()[phase], 'placement not observed')
  } else if (phase === 'bake') {
    if (!matches(1)) {
      ready()
      const recipe = bot.recipesFor(bot.registry.itemsByName.bread.id, null, 1, blocks.crafting_table)
        .find(r => r.requiresTable && r.result.count === 1 && r.delta?.length === 2 &&
          r.delta.every(d => delta[bot.registry.items[d.id]?.name] === d.count))
      check(recipe, 'no table bread recipe')
      await bot.craft(recipe, 1, blocks.crafting_table)
    }
    survey()
  } else {
    const window = await bot.openContainer(blocks.barrel)
    try {
      const deposit = phase === 'deposit'
      const stock = () => {
        const items = window.containerItems()
        check(items.every(i => i.name === 'wheat'), 'foreign stock')
        return count(items, 'wheat')
      }
      const target = deposit ? 3 : 0
      if (!matches(1) || stock() !== target) {
        ready()
        survey()
        check(stock() === 3 - target, 'barrel mismatch')
        await window[deposit ? 'deposit' : 'withdraw'](bot.registry.itemsByName.wheat.id, null, 3)
        if (bot._syncWindow) await bot._syncWindow(window)
      }
      check(stock() === target, 'transfer unconfirmed')
    } finally { await window.close() }
    survey()
  }
  check(matches(1), 'inventory delta unconfirmed')
  return evidence(phase, pos)
}
module.exports.validate = (key, pos, body) => isDeepStrictEqual(evidence(key, pos), body)
