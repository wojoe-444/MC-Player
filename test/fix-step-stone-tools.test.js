// Work order step-stone-tools: the stone-tools step failed in 35 of 44 runs, each time in about a second, and the picker ran it again
// and again with wooden-tools, tool-kit and the walks in between. Its need() asks only for three cobblestone and a missing stone tool,
// not for what the craft takes. The stone tools take sticks (two planks make them) and a table. With no planks, no sticks and no table
// the craft fails at once, the failure cools the step, and it is due again as soon as the cooldown ends. The fix: the step is due only
// when the bag holds the sticks (or the planks to make them) and a table (in the bag, known within 48 blocks, or four planks more).
// These tests drive the real goals picker (brain/autopilot/goals.js) on a made-up bag. Only the bag, the table and the cooldowns are faked.
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs'), os = require('os'), path = require('path')
const { EventEmitter } = require('events')
const { Vec3 } = require('vec3')

// bag: item name -> count; table: true when the bot knows a crafting table within 48 blocks (not in the bag); cooling: step id -> time it cools until
function rig({ bag = {}, table = false, cooling = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fix-stone-tools-'))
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
    craft: async (name) => { crafts.push(name); return false },        // a craft with no sticks and no table fails at once
    foodPoints: () => 0, rawFood: () => 0, freeSlots: () => 20, isNight: () => false, skyVisible: () => true,
    dist: (p) => bot.entity.position.distanceTo(p),
    check() {}, wait: async () => {}, say() {}, aborted: () => false, isAbort: () => false, stepDeadline: 0,
  }
  const S = new Proxy(base, { get: (t, k) => (k in t ? t[k] : () => 0) })
  const api = { statePath: (f) => path.join(dir, f), profile: { get: () => ({ role: 'hillclimber', steps: null }) } }
  const prevReg = process.env.BOT_REGISTRY
  process.env.BOT_REGISTRY = path.join(dir, 'registry.json')            // no shared registry here
  const G = require('../brain/autopilot/goals')(S, {}, api, () => {})
  for (const [id, until] of Object.entries(cooling)) G.cool[id] = until
  return {
    G, crafts, step: G.steps.find(s => s.id === 'stone-tools'),
    dispose: () => { try { G.dispose && G.dispose() } catch {} ; if (prevReg === undefined) delete process.env.BOT_REGISTRY; else process.env.BOT_REGISTRY = prevReg },
  }
}

test('a wooden pickaxe and cobblestone, no planks, no sticks and no table: the stone tools are not due, so the step is not run to fail', () => {
  const r = rig({ bag: { wooden_pickaxe: 1, cobblestone: 8 } })
  try {
    assert.equal(r.step.need(), false, 'the bag has cobblestone and no sticks, planks or table: the step still says it is due, runs, and every craft fails at once')
  } finally { r.dispose() }
})

test('cobblestone and no wood, the stone step cooling: the planner does not pick stone-tools', () => {
  const r = rig({ bag: { wooden_pickaxe: 1, cobblestone: 5 }, cooling: { stone: Date.now() + 60000 } })
  try {
    const pick = r.G.pick()
    assert.notEqual(pick && pick.id, 'stone-tools', 'the planner picked stone-tools with no wood in the bag: its crafts fail in about a second, and it is picked again when its cooldown ends')
  } finally { r.dispose() }
})

test('two planks and no table known: the sticks take both planks and the table needs four more, so the step is not due', () => {
  const r = rig({ bag: { wooden_pickaxe: 1, cobblestone: 8, oak_planks: 2 } })
  try {
    assert.equal(r.step.need(), false, 'two planks make the sticks but not the table: the craft fails with the table missing')
  } finally { r.dispose() }
})

test('five planks and no table: the table takes four more, so the step is not due with five', () => {
  const r = rig({ bag: { wooden_pickaxe: 1, cobblestone: 8, oak_planks: 5 } })
  try {
    assert.equal(r.step.need(), false, 'five planks make the sticks and leave one: not enough for the table')
  } finally { r.dispose() }
})

test('six planks and no table: two make the sticks and four the table, so the step is due', () => {
  const r = rig({ bag: { wooden_pickaxe: 1, cobblestone: 8, oak_planks: 6 } })
  try {
    assert.equal(r.step.need(), true, 'six planks make the sticks and the table: the step should be due')
  } finally { r.dispose() }
})

test('two planks and a table known within reach: due, the sticks come from the planks', () => {
  const r = rig({ bag: { wooden_pickaxe: 1, cobblestone: 8, oak_planks: 2 }, table: true, cooling: { stone: Date.now() + 60000 } })
  try {
    assert.equal(r.step.need(), true, 'the planks make the sticks and the known table is walked to: the step should be due')
    assert.equal(r.G.pick().id, 'stone-tools', 'the planner should pick the step with the materials it needs')
  } finally { r.dispose() }
})

test('sticks and a table in the bag, no planks: the step is due', () => {
  const r = rig({ bag: { wooden_pickaxe: 1, cobblestone: 3, stick: 2, crafting_table: 1 } })
  try {
    assert.equal(r.step.need(), true, 'the sticks and the table are in the bag: the step should be due')
  } finally { r.dispose() }
})
