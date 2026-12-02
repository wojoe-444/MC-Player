// Work order step-wooden-tools (reopened after #397): the wooden-tools step fails again and again, and the journal's result line says only "fail".
// The run now records its reason in G.stepWhy (the journal carries it): the wooden tool it did not make and the wood the bag held (logs, planks,
// sticks, a table in the bag or known within 48 blocks). These tests drive the real step run and the real picker (brain/autopilot/goals.js)
// on a made-up bag. Only the bag, the table and the craft are faked; the craft fails at once, as a craft with no planks does.
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs'), os = require('os'), path = require('path')
const { EventEmitter } = require('events')
const { Vec3 } = require('vec3')

// bag: item name -> count; table: true when the bot knows a crafting table within 48 blocks (not in the bag); craftOk: what a craft returns
function rig({ bag = {}, table = false, craftOk = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fix-wooden-why-'))
  const items = () => Object.entries(bag).filter(([, n]) => n > 0).map(([name, count]) => ({ name, count }))
  const count = (what) => items().filter(i => (what instanceof RegExp ? what.test(i.name) : i.name === what)).reduce((n, i) => n + i.count, 0)
  const bot = new EventEmitter()
  bot.entity = { position: new Vec3(0.5, 64, 0.5), onGround: true, yaw: 0 }
  bot.time = { day: 3, timeOfDay: 6000 }
  bot.health = 20; bot.food = 20; bot.username = 'fixer-test'; bot.entities = {}
  bot.inventory = { items }
  const crafts = []
  const base = {
    bot,
    items, count, has: (n, k = 1) => count(n) >= k,
    logs: () => count(/_(log|stem|hyphae|wood)$/), planks: () => count(/_planks$/),
    toolTier: (kind) => {
      const order = { wooden: 1, golden: 1, stone: 2, iron: 3, diamond: 4, netherite: 5 }
      let best = 0
      for (const it of items()) { const m = new RegExp(`^(\\w+)_${kind}$`).exec(it.name); if (m && order[m[1]] > best) best = order[m[1]] }
      return best
    },
    knownTable: () => (table ? { position: new Vec3(3, 64, 3) } : null),
    craft: async (name) => { crafts.push(name); return craftOk },        // a craft with no planks and no table fails at once
    foodPoints: () => 0, rawFood: () => 0, freeSlots: () => 20, isNight: () => false, skyVisible: () => true,
    dist: (p) => bot.entity.position.distanceTo(p),
    check() {}, wait: async () => {}, say() {}, aborted: () => false, isAbort: () => false, stepDeadline: 0,
  }
  const S = new Proxy(base, { get: (t, k) => (k in t ? t[k] : () => 0) })
  const api = { statePath: (f) => path.join(dir, f), profile: { get: () => ({ role: 'hillclimber', steps: null }) } }
  const prevReg = process.env.BOT_REGISTRY
  process.env.BOT_REGISTRY = path.join(dir, 'registry.json')            // no shared registry here
  const G = require('../brain/autopilot/goals')(S, {}, api, () => {})
  return {
    G, crafts, step: G.steps.find(s => s.id === 'wooden-tools'),
    dispose: () => { try { G.dispose && G.dispose() } catch {} ; if (prevReg === undefined) delete process.env.BOT_REGISTRY; else process.env.BOT_REGISTRY = prevReg },
  }
}

test('a wooden-tools run whose crafts fail says which tools it did not make and what wood the bag held', async () => {
  const r = rig({ bag: { stone_pickaxe: 1, oak_log: 2, oak_planks: 1 } })
  try {
    assert.equal(await r.step.run(), false, 'the crafts fail with no table: the run should fail')
    assert.match(r.G.stepWhy || '', /^wooden tools not made: wooden axe, wooden sword; bag 2 logs, 1 planks, 0 sticks, table in bag false, table known within 48 false$/,
      'the fail reason is not recorded: ' + r.G.stepWhy)
  } finally { r.dispose() }
})

test('a wooden-tools run with a known table says the table was known', async () => {
  const r = rig({ bag: { stone_pickaxe: 1, oak_planks: 5 }, table: true })
  try {
    assert.equal(await r.step.run(), false, 'the axe craft fails with five planks: the run should fail')
    assert.match(r.G.stepWhy || '', /table in bag false, table known within 48 true$/, 'the table fact is not recorded: ' + r.G.stepWhy)
  } finally { r.dispose() }
})

test('the reason of a failed wooden-tools run reaches the observer that records how the step ended (G.onStepEnd), through the picker', async () => {
  const r = rig({ bag: { stone_pickaxe: 1, oak_log: 2, oak_planks: 1 } })
  try {
    const ended = []
    r.G.onStepEnd = (x) => ended.push(x)
    await r.G.step()
    assert.equal(ended.length, 1, 'the picker ran no step: ' + JSON.stringify(ended))
    assert.equal(ended[0].step, 'wooden-tools', 'the picker ran another step: ' + ended[0].step)
    assert.equal(ended[0].out, 'fail')
    assert.match(ended[0].why || '', /wooden axe, wooden sword/, 'the fail reason did not reach the observer: ' + ended[0].why)
  } finally { r.dispose() }
})

test('a wooden-tools run whose crafts come through carries no fail reason', async () => {
  const r = rig({ bag: { stone_pickaxe: 1, oak_log: 2, oak_planks: 1 }, craftOk: true })
  try {
    assert.equal(await r.step.run(), true, 'the crafts came through: the run should be ok')
    assert.ok(!r.G.stepWhy, 'an ok run carries a fail reason: ' + r.G.stepWhy)
  } finally { r.dispose() }
})
