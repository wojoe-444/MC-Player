// Work order step-wooden-tools: the wooden-tools step failed in 69 of 82 runs, each time in about a second, and the picker ran it again
// and again with tool-kit and stone in between. Its need() asks only whether a wooden tool is missing, not whether the bag holds the
// planks to make one. With no wood the craft fails at once (no planks, no table), the failure cools the step for a few seconds, and it
// is due again as soon as the cooldown ends. The fix: the step is due only when the bag holds the planks for the tool (and a table, when
// none is in the bag or known).
// These tests drive the real goals picker (brain/autopilot/goals.js) on a made-up bag. Only the bag, the table and the cooldowns are faked.
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs'), os = require('os'), path = require('path')
const { EventEmitter } = require('events')
const { Vec3 } = require('vec3')

// bag: item name -> count; table: true when the bot knows a crafting table within 48 blocks (not in the bag); cooling: step id -> time it cools until
function rig({ bag = {}, table = false, cooling = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fix-wooden-tools-'))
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
    craft: async (name) => { crafts.push(name); return false },        // a craft with no planks and no table fails at once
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
    G, crafts, step: G.steps.find(s => s.id === 'wooden-tools'),
    dispose: () => { try { G.dispose && G.dispose() } catch {} ; if (prevReg === undefined) delete process.env.BOT_REGISTRY; else process.env.BOT_REGISTRY = prevReg },
  }
}

test('a stone pickaxe and no wood at all: the wooden axe and sword are not due, so the step is not run to fail', () => {
  const r = rig({ bag: { stone_pickaxe: 1 } })
  try {
    assert.equal(r.step.need(), false, 'the bag has no planks and no logs and no table: the step still says it is due (no axe), runs, and every craft fails at once')
  } finally { r.dispose() }
})

test('no pickaxe, the wood step cooling after a failed run: the planner does not pick wooden-tools with an empty bag', () => {
  const r = rig({ bag: {}, cooling: { wood: Date.now() + 60000 } })
  try {
    const pick = r.G.pick()
    assert.notEqual(pick && pick.id, 'wooden-tools', 'the planner picked wooden-tools with no wood in the bag: its crafts fail in about a second, and it is picked again when its cooldown ends')
  } finally { r.dispose() }
})

test('five planks and no table in the bag or known: the table takes four more, so the step is not due with five', () => {
  const short = rig({ bag: { stone_pickaxe: 1, oak_planks: 5 } })
  try {
    assert.equal(short.step.need(), false, 'five planks make the axe but not the table it needs: the craft fails with the planks short')
  } finally { short.dispose() }
})

test('nine planks worth of wood and no table known: the step is due, with the planks for the tools and the table', () => {
  const r = rig({ bag: { stone_pickaxe: 1, oak_log: 2, oak_planks: 1 } })
  try {
    assert.equal(r.step.need(), true, 'nine planks worth in the bag: the step should be due')
    assert.equal(r.G.pick().id, 'wooden-tools', 'the planner should pick the step with the wood it needs')
  } finally { r.dispose() }
})

test('five planks with a table known in the world: the step is due, the table is not in the bag', () => {
  const r = rig({ bag: { stone_pickaxe: 1, oak_planks: 5 }, table: true })
  try {
    assert.equal(r.step.need(), true, 'the planks make the axe and the known table is walked to: the step should be due')
  } finally { r.dispose() }
})
