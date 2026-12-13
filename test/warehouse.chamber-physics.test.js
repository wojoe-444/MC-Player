'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const { rig, Vec3, mcData } = require('./nav.helpers')
const { makeLab } = require('../tools/ladderlab/world')
const makeSkills = require('../brain/autopilot/skills')
const { makeIo } = require('../brain/charcoal')
const { openBook } = require('../brain/warehouse/book')
const { runRestock } = require('../brain/warehouse/restock')

const WAREHOUSE = [1, 64, 0]
const CONSUMER = [19, 64, 0]
const REACH = 4.5
const CHEST_SLOTS = 27

function buildChamber(sim) {
  sim.fill(-2, 60, -7, 22, 68, 7, 'stone')
  for (let east = 0; east <= 20; east++) for (let height = 64; height <= 66; height++) for (let south = -5; south <= 5; south++) sim.clear(east, height, south)
  sim.fill(10, 64, -5, 10, 66, 2, 'stone')
  sim.set(...WAREHOUSE, 'chest', { facing: 'east', type: 'single', waterlogged: false })
  sim.set(...CONSUMER, 'chest', { facing: 'west', type: 'single', waterlogged: false })
}

function chestKey(position) { return `${position.x},${position.y},${position.z}` }

function installChests(sim, bot, contents) {
  const chests = new Map()
  for (const [position, stacks] of contents) {
    const slots = Array(CHEST_SLOTS).fill(null)
    stacks.forEach((stack, index) => { slots[index] = { ...stack } })
    chests.set(position.join(','), slots)
  }
  const opens = [], refusals = []
  const nextTick = () => new Promise(resolve => bot.once('physicsTick', resolve))
  const eye = () => bot.entity.position.offset(0, 1.62, 0)
  const seen = (block) => {
    const centre = block.position.offset(0.5, 0.5, 0.5), from = eye(), offset = centre.minus(from), length = offset.norm()
    const hit = bot.world.raycast(from, offset.scaled(1 / length), length + 0.01)
    return !!hit && chestKey(hit.position) === chestKey(block.position)
  }
  const bagItem = (name) => bot.inventory.items().find(item => item.name === name)
  bot.openContainer = async (block) => {
    const key = chestKey(block.position), slots = chests.get(key)
    const distance = eye().distanceTo(block.position.offset(0.5, 0.5, 0.5))
    if (!slots) throw new Error('no container at ' + key)
    if (distance > REACH || !seen(block)) {
      refusals.push({ chest: key, distance: +distance.toFixed(2), tick: sim.ticks })
      return new Promise(() => {})
    }
    await nextTick()
    opens.push({ chest: key, distance: +distance.toFixed(2), tick: sim.ticks })
    const stillInReach = () => eye().distanceTo(block.position.offset(0.5, 0.5, 0.5)) <= REACH
    return {
      inventoryStart: CHEST_SLOTS,
      containerItems: () => slots.filter(Boolean).map(stack => ({ ...stack, type: mcData.itemsByName[stack.name].id })),
      async withdraw(type, metadata, count) {
        await nextTick()
        if (!stillInReach()) throw new Error('window closed: out of reach')
        const name = mcData.items[type].name
        let left = count
        for (let index = 0; index < slots.length && left > 0; index++) {
          const stack = slots[index]
          if (!stack || stack.name !== name) continue
          const moved = Math.min(left, stack.count)
          stack.count -= moved; left -= moved
          if (!stack.count) slots[index] = null
        }
        if (left === count) throw new Error('nothing to withdraw')
        sim.give(name, count - left)
      },
      async deposit(type, metadata, count) {
        await nextTick()
        if (!stillInReach()) throw new Error('window closed: out of reach')
        const name = mcData.items[type].name, carried = bagItem(name)
        let left = Math.min(count, carried ? carried.count : 0)
        const wanted = left
        for (const stack of slots) {
          if (!stack || stack.name !== name || left <= 0) continue
          const moved = Math.min(left, 64 - stack.count)
          stack.count += moved; left -= moved
        }
        while (left > 0) {
          const index = slots.findIndex(stack => !stack)
          if (index < 0) break
          slots[index] = { name, count: Math.min(left, 64) }
          left -= slots[index].count
        }
        if (left === wanted) throw new Error('nothing deposited')
        carried.count -= wanted - left
      },
      close() {}
    }
  }
  const held = (position, name) => (chests.get(position.join(',')) || []).filter(stack => stack && stack.name === name).reduce((sum, stack) => sum + stack.count, 0)
  return { opens, refusals, held }
}

function put(sim, bot, cell, name) {
  const old = bot.blockAt(new Vec3(...cell))
  sim.set(...cell, name)
  bot.emit('blockUpdate', old, bot.blockAt(new Vec3(...cell)))
}

async function setup(context, { stock = 40, consumerHolds = 4, start = [6.5, 64, -3.5] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'warehouse-chamber-'))
  const registry = process.env.BOT_REGISTRY
  process.env.BOT_REGISTRY = path.join(dir, 'registry.json')
  context.after(() => {
    if (registry === undefined) delete process.env.BOT_REGISTRY
    else process.env.BOT_REGISTRY = registry
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const lab = await rig({
    make: makeLab, pos: start, bounds: { x0: -2, x1: 22, y0: 58, y1: 70, z0: -7, z1: 7 },
    inv: { bread: 6, stone_pickaxe: 1 }
  }, buildChamber, { config: { escalate: false } })
  context.after(() => lab.close())
  const { sim, bot, nav } = lab
  const began = Date.now()
  context.mock.method(Date, 'now', () => began + sim.now())
  const timers = new Set(), realClear = global.clearTimeout
  context.mock.method(global, 'setTimeout', (fn, ms = 0, ...args) => {
    const handle = { at: sim.now() + Math.max(0, ms), fn, args, unref: () => handle, ref: () => handle, hasRef: () => false }
    timers.add(handle)
    return handle
  })
  context.mock.method(global, 'clearTimeout', handle => { if (!timers.delete(handle)) realClear(handle) })
  bot.on('physicsTick', () => {
    for (const handle of [...timers]) if (handle.at <= sim.now() && timers.delete(handle)) handle.fn(...handle.args)
  })
  bot.clickWindow = async () => {}
  bot.closeWindow = () => {}
  bot.inventory.emptySlotCount = () => 20
  const chests = installChests(sim, bot, [
    [WAREHOUSE, [{ name: 'bread', count: stock }]],
    [CONSUMER, consumerHolds ? [{ name: 'bread', count: consumerHolds }] : []]
  ])
  const walks = [], logs = []
  const navHandle = {
    nav, reach: nav.reach,
    async goto(goal, opts) {
      const startTick = sim.ticks, res = await nav.goto(goal, opts)
      walks.push({ ok: res.ok, err: res.err, escalate: opts.escalate, startAtDig: opts.startAtDig, ticks: sim.ticks - startTick, at: sim.cell().toArray() })
      return res
    }
  }
  const api = { nav: navHandle, say() {}, statePath: file => path.join(dir, file), log(tag, msg) { logs.push(sim.ticks + ' ' + tag + ' ' + msg) } }
  const skills = makeSkills({ bot, api, log: api.log })
  bot._lastResyncAt = Infinity
  clearInterval(bot._resyncTimer)
  clearInterval(bot._hotbarTimer)
  const ctx = {
    aborted: false,
    checkpoint() { if (this.aborted) throw Object.assign(new Error('owner cancelled'), { name: 'AbortError' }) },
    sleep: ms => new Promise(resolve => {
      const end = sim.now() + ms
      const tick = () => { if (sim.now() >= end) { bot.off('physicsTick', tick); resolve() } }
      bot.on('physicsTick', tick)
    })
  }
  skills.ctx = ctx
  const steps = []
  let last = bot.entity.position.clone()
  const snapped = (value, before) => value !== before && Math.abs(value - Math.floor(value) - 0.5) < 1e-9
  bot.on('physicsTick', () => {
    const here = bot.entity.position
    const idle = Object.values(bot.controlState).every(held => !held)
    steps.push({ tick: sim.ticks, distance: Math.hypot(here.x - last.x, here.z - last.z), recentred: idle && (snapped(here.x, last.x) || snapped(here.z, last.z)) })
    last = here.clone()
  })
  const book = openBook(path.join(dir, 'shared', 'warehouse-book.json'), { now: () => Date.now() })
  const config = { warehouse: [WAREHOUSE], keep: { bread: 8 }, requests: [{ chest: CONSUMER, item: 'bread', level: 16 }] }
  const runState = {}
  async function restock(maxTicks = 12000) {
    let done = false, value, error
    const startTick = sim.ticks
    skills.withCtx(ctx, () => runRestock(makeIo({ bot, S: skills, ctx }), config, runState, { book, by: bot.username, keepBag: item => item === 'bread' ? 6 : 0, log: msg => logs.push(sim.ticks + ' restock ' + msg) }))
      .then(result => { value = result }, err => { error = err }).finally(() => { done = true })
    await sim.run(() => done, maxTicks)
    assert.ok(done, 'restock did not finish within ' + maxTicks + ' ticks: ' + logs.slice(-8).join(' | '))
    if (error) throw error
    return { value, ticks: sim.ticks - startTick }
  }
  return { ...lab, skills, chests, walks, logs, steps, book, runState, restock }
}

const walked = steps => steps.reduce((sum, step) => sum + step.distance, 0)

function playedFairly(sim, walks, steps) {
  assert.deepEqual([sim.dug, sim.placed, sim.refused], [[], [], []])
  for (const walk of walks) assert.deepEqual([walk.escalate, walk.startAtDig], [false, false])
  const moved = steps.filter(step => step.distance > 1e-6)
  const physics = moved.filter(step => !step.recentred), snaps = moved.filter(step => step.recentred && step.distance > 0.35)
  assert.ok(Math.max(...physics.map(step => step.distance)) < 0.35, JSON.stringify(physics.filter(step => step.distance >= 0.35)))
  assert.ok(snaps.every(step => step.distance < 0.85), JSON.stringify(snaps))
  assert.ok(snaps.length <= walks.length, JSON.stringify({ snaps, walks: walks.length }))
  return { snaps: snaps.length, largestSnap: Math.max(0, ...snaps.map(step => step.distance)) }
}

test('restocking walks the chamber to read, fetch and deliver 12 bread above the reserve', async context => {
  const { sim, bot, chests, walks, steps, book, runState, restock } = await setup(context)
  const { value, ticks } = await restock()
  assert.equal(value.status, 'stocked', value.why)
  assert.deepEqual(value.results.map(result => [result.status, result.before, result.after, result.delivered]), [['stocked', 4, 16, 12]])
  assert.equal(chests.held(CONSUMER, 'bread'), 16)
  assert.equal(chests.held(WAREHOUSE, 'bread'), 28)
  assert.equal(sim.count('bread'), 6)
  assert.deepEqual(runState.carry, [])
  assert.deepEqual(book.holds().map(hold => [hold.state, hold.why, hold.taken, hold.delivered]), [['closed', 'delivered', 12, 12]])
  assert.deepEqual(chests.refusals, [])
  assert.deepEqual(chests.opens.map(open => open.chest), ['19,64,0', '1,64,0', '1,64,0', '19,64,0', '19,64,0', '19,64,0'])
  for (const open of chests.opens) assert.ok(open.distance <= REACH, JSON.stringify(open))
  assert.ok(walks.filter(walk => walk.ok).length >= 3, JSON.stringify(walks))
  assert.ok(walked(steps) > 40, 'walked ' + walked(steps))
  assert.ok(ticks > 150 && ticks < 2500, String(ticks))
  assert.ok(Math.abs(bot.entity.position.x - CONSUMER[0]) < REACH)
  const fairness = playedFairly(sim, walks, steps)
  assert.ok(fairness.snaps >= 1 && fairness.largestSnap <= 0.5, JSON.stringify(fairness))
})

test('a route that closes while carrying sends the bread back to the warehouse chest', async context => {
  const { sim, bot, chests, walks, steps, book, runState, restock } = await setup(context)
  let closedAt = 0
  bot.on('physicsTick', () => {
    if (closedAt || sim.count('bread') <= 6 || bot.entity.position.x < 3 || bot.entity.position.x > 7) return
    closedAt = sim.ticks
    for (let height = 64; height <= 66; height++) for (let south = 3; south <= 5; south++) put(sim, bot, [10, height, south], 'stone')
  })
  const { value } = await restock()
  assert.ok(closedAt, 'the route was never closed')
  assert.equal(value.status, 'short', value.why)
  assert.deepEqual(value.results.map(result => [result.status, result.why, result.before, result.after, result.delivered]), [['unreachable', 'cannot reach the consumer chest to deliver', 4, 4, 0]])
  assert.equal(chests.held(CONSUMER, 'bread'), 4)
  assert.equal(chests.held(WAREHOUSE, 'bread'), 40)
  assert.equal(sim.count('bread'), 6)
  assert.deepEqual(runState.carry, [])
  assert.deepEqual(book.holds().map(hold => [hold.state, hold.why, hold.taken, hold.returned, hold.lost]), [['closed', 'returned', 12, 12, 0]])
  assert.deepEqual(book.active(), [])
  assert.deepEqual(chests.refusals, [])
  assert.ok(walks.some(walk => !walk.ok), JSON.stringify(walks))
  assert.ok(bot.entity.position.x < 10)
  playedFairly(sim, walks, steps)
})
