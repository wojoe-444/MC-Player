'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs'), path = require('node:path'), os = require('node:os')
const { rig } = require('./nav.helpers')

test('mixed stone stock through the first tools and furnace', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stone-stock-'))
  const prior = process.env.BOT_REGISTRY
  process.env.BOT_REGISTRY = path.join(dir, 'registry.json')
  t.after(() => {
    if (prior === undefined) delete process.env.BOT_REGISTRY
    else process.env.BOT_REGISTRY = prior
    fs.rmSync(dir, { recursive: true, force: true })
  })
  async function play(old) {
    const r = await rig({}, s => {
      s.floor(-5, -5, 5, 5, 63)
      s.set(2, 64, 0, 'crafting_table')
    })
    const { bot, sim } = r
    const api = {
      statePath: f => path.join(dir, Number(old) + f), log() {}, say() {},
      profile: { get: () => ({ role: 'assistant', steps: ['stone-tools', 'furnace'] }) },
      nav: { nav: r.nav, reach: r.nav.reach, goto: () => { throw Error('unexpected walk') } }
    }
    bot.clickWindow = async () => {}
    bot.time.timeOfDay = 6000
    bot.inventory.emptySlotCount = () => 20
    bot.findBlock = opts => {
      const p = bot.findBlocks(opts)[0]
      return p && bot.blockAt(p)
    }
    const S = require('../brain/autopilot/skills')({ bot, api, log: api.log })
    clearInterval(bot._resyncTimer)
    clearInterval(bot._hotbarTimer)
    S.resyncInventory = async () => {}
    S.ctx = { checkpoint() {}, async sleep() {} }
    const G = require('../brain/autopilot/goals')(S, {}, api, api.log)
    try {
      const stock = {}, actions = [], crafts = []
      function add(name, n) {
        const item = stock[name] ||= sim.give(name, 0)
        item.count += n
        assert.ok(item.count >= 0)
      }
      bot.inventory.items = () => Object.values(stock).filter(i => i.count)
      const { Recipe } = require('prismarine-recipe')(bot.registry)
      bot.inventory.count = id => S.count(bot.registry.items[id].name)
      bot.recipesAll = id => Recipe.find(id, null)
      bot.recipesFor = (id, meta, n, table) => bot.recipesAll(id).filter(recipe =>
        (!recipe.requiresTable || table) && recipe.delta.every(d => d.count >= 0 || bot.inventory.count(d.id) >= -d.count))
      bot.craft = async (recipe, times, table) => {
        assert.equal(table.name, 'crafting_table')
        assert.ok(S.inReach(table))
        for (const d of recipe.delta) add(bot.registry.items[d.id].name, d.count * times)
      }
      const craft = S.craft
      S.craft = async (...args) => {
        const result = await craft(...args)
        if (!args[2]?.depth) crafts.push([args[0], result])
        return result
      }
      const step = id => G.steps.find(s => s.id === id)
      const total = () => S.count(/^(cobblestone|blackstone|cobbled_deepslate)$/)
      // Original eligibility for this fixed table, plentiful sticks and no other tools.
      if (old) {
        step('stone-tools').need = () => total() >= 3 && ['stone_pickaxe', 'stone_axe', 'stone_sword'].some(n => !S.has(n))
        step('furnace').need = () => !S.has('furnace') && total() >= 8
      }
      add('stick', 7)
      for (const [c, d, b] of [[1, 1, 1], [6, 1, 1], [5, 0, 0], [2, 0, 0]]) {
        add('cobblestone', c)
        add('cobbled_deepslate', d)
        add('blackstone', b)
        const job = G.pick()
        actions.push(job ? [job.id, await job.run()] : null)
      }
      const bag = Object.fromEntries(S.items().map(i => [i.name, i.count]))
      if (!old) {
        add('stone_sword', -1)
        assert.equal(step('stone-tools').need(), false, 'retain three total even for the sword')
        add('cobblestone', 1)
        assert.equal(G.pick()?.id, 'stone-tools', 'two blackstone can still make the sword')
        add('stone_sword', 1)
        add('stone_axe', -1)
        assert.equal(step('stone-tools').need(), false, 'the axe needs three of one kind')
        add('blackstone', 1)
        assert.equal(step('stone-tools').need(), true)
        add('furnace', -1)
        // Exercise the gathering predicate too, even though this profile
        // deliberately omits gathering from its dispatch list.
        for (let c = 0; c <= 7; c++) for (let d = 0; d <= 7; d++) for (let b = 0; b <= 7; b++) {
          bot.inventory.items = () => [
            { name: 'cobblestone', count: c }, { name: 'cobbled_deepslate', count: d },
            { name: 'blackstone', count: b }
          ].filter(i => i.count)
          assert.equal(step('furnace').need(), false)
          assert.equal(step('stone').need(), true, 'mixed stock must still allow gathering')
        }
        for (const name of ['blackstone', 'cobbled_deepslate', 'cobblestone']) {
          bot.inventory.items = () => [{ name, count: 3 }, { name, count: 5 }]
          assert.equal(step('furnace').need(), true, name)
        }
      }
      return { actions, crafts, bag }
    } finally { G.dispose(); r.close() }
  }
  const before = await play(true)
  const after = await play(false)
  t.diagnostic(JSON.stringify({ before, after }))
  assert.deepEqual(before.actions, [['stone-tools', false], ['stone-tools', true], ['furnace', false], ['furnace', true]])
  assert.deepEqual(after.bag, before.bag)
  assert.deepEqual(after.bag, { stick: 2, blackstone: 2, stone_pickaxe: 1, stone_axe: 1, stone_sword: 1, furnace: 1 })
  assert.deepEqual(after.actions, [null, ['stone-tools', true], null, ['furnace', true]])
  assert.deepEqual(after.crafts, before.crafts.filter(([, ok]) => ok))
})
