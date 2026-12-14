// Shared fixtures for the trade order tests (test/supply.test.js, test/supply-sales.test.js): a chest world, a bag with a fake clock, a real
// reservation book file, and the module host over the real autopilot body skills.
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { Vec3 } = require('vec3')
const { openBook } = require('../brain/warehouse/book')
const { fakeCtx } = require('./treefarm.helpers')
const makeSkills = require('../brain/autopilot/skills')
const los = require('../brain/los')
const { PRIORITY } = require('../brain/scheduler')

const W1 = [0, 64, 0], W2 = [1, 64, 0], ORDER = [6, 64, 0]
const k = (p) => p.join(',')
const tmpBook = () => { const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'supply-')), 'book.json'); return { book: openBook(file), file } }

function chest(contents = {}, slots = 27) {
  const stacks = []
  for (const [name, n] of Object.entries(contents)) for (let left = n; left > 0; left -= 64) stacks.push({ name, count: Math.min(64, left) })
  return { slots, stacks }
}
function world(chests) {
  const w = { chests: {} }
  for (const [p, c] of chests) w.chests[k(p)] = c
  w.count = (p, name) => w.chests[k(p)].stacks.filter(s => s.name === name).reduce((a, s) => a + s.count, 0)
  w.put = (p, name, n) => {
    const box = w.chests[k(p)]; let left = n
    for (const s of box.stacks) if (s.name === name && s.count < 64 && left > 0) { const m = Math.min(64 - s.count, left); s.count += m; left -= m }
    while (left > 0 && box.stacks.length < box.slots) { const m = Math.min(64, left); box.stacks.push({ name, count: m }); left -= m }
    return n - left
  }
  w.take = (p, name, n) => {
    const box = w.chests[k(p)]; let got = 0
    for (const s of box.stacks) if (s.name === name && got < n) { const m = Math.min(s.count, n - got); s.count -= m; got += m }
    box.stacks = box.stacks.filter(s => s.count > 0); return got
  }
  return w
}
function botIn(w, { bag = {}, abortAt = null } = {}) {
  const b = { bag: { ...bag }, calls: [], clock: 1e6 }
  const add = (n, c) => { b.bag[n] = (b.bag[n] || 0) + c; if (b.bag[n] <= 0) delete b.bag[n] }
  b.now = () => b.clock
  b.add = add
  b.abortAt = abortAt
  b.io = {
    checkpoint() { if (b.abortAt && b.abortAt(b)) { b.abortAt = null; const e = new Error('aborted: user-stop'); e.name = 'AbortError'; throw e } },
    count: (n) => b.bag[n] || 0,
    freeSlots: () => 30,
    goto: async (pos) => { b.clock += 1000; b.calls.push(['goto', k(pos)]); return !!w.chests[k(pos)] },
    readChest: async (pos) => { b.clock += 1000; b.calls.push(['read', k(pos)]); const box = w.chests[k(pos)]; return { stacks: box.stacks.map(s => ({ ...s })), free: box.slots - box.stacks.length } },
    fetch: async (pos, name, n) => { b.clock += 1000; b.calls.push(['fetch', k(pos), name, n]); const got = w.take(pos, name, n); add(name, got); return got },
    store: async (pos, name, n) => { b.clock += 1000; b.calls.push(['store', k(pos), name, n]); const m = w.put(pos, name, Math.min(n, b.bag[name] || 0)); add(name, -m); return m }
  }
  return b
}

function bodySkills(bot, dir) {
  bot.clickWindow = async () => {}
  bot.closeWindow = () => {}
  const api = { statePath: (f) => path.join(dir, f), log() {}, say() {}, safehand: { ensureSafeForMove: async () => {} } }
  const S = makeSkills({ bot, api, log() {} })
  clearInterval(bot._resyncTimer); clearInterval(bot._hotbarTimer)
  S.wait = async () => {}
  S.resyncInventory = async () => {}
  const air = (c) => bot.blockAt(c).name === 'air'
  const standable = (c) => air(c) && air(c.offset(0, 1, 0)) && bot.blockAt(c.offset(0, -1, 0)).boundingBox === 'block'
  S.goto = async (goal) => {
    const t = goal.pos || goal
    const target = new Vec3(Math.floor(t.x), Math.floor(t.y), Math.floor(t.z))
    const block = bot.blockAt(target)
    const cells = []
    for (let dx = -3; dx <= 3; dx++) for (let dz = -3; dz <= 3; dz++) for (let dy = -1; dy <= 1; dy++) {
      const c = target.offset(dx, dy, dz)
      if (!standable(c)) continue
      const feet = c.offset(0.5, 0, 0.5)
      if (los.eyeOf(bot, feet).distanceTo(target.offset(0.5, 0.5, 0.5)) > 4.2) continue
      cells.push({ feet, d: feet.distanceTo(target) })
    }
    cells.sort((a, b) => a.d - b.d)
    const spot = cells.find(c => bot.losFrom(los.eyeOf(bot, c.feet), block))
    if (!spot) return { ok: false, why: 'no standing cell in reach and in view' }
    bot.entity.position = spot.feet
    bot.actions.push(['walk', k([target.x, target.y, target.z])])
    return { ok: true }
  }
  return S
}

function moduleHost(bot, dir) {
  const said = [], submitted = [], cmds = []
  let clock = 1e9
  const api = {
    bot, PRIORITY, ownerName: 'OGWO',
    scheduler: { submit: (t) => { submitted.push(t); return t }, cancel: () => {}, routine: () => {}, setEnabled: () => {} },
    say: (t) => said.push(t), log: () => {}, statePath: (f) => path.join(dir, f), now: () => clock,
    warehouseBook: path.join(dir, 'shared', 'warehouse-book.json'),
    commands: { add: (c) => cmds.push(c) },
    goals: { GoalNear: function () {} }, tryGoto: async () => false, stopNav() {}, safehand: { ensureSafeForMove: async () => {} },
    canSee: (t) => los.canSee(bot, t),
    gotoNear: async ({ pos }) => { bot.entity.position = new Vec3(pos.x - 1.5, pos.y, pos.z + 0.5); bot.actions.push(['gotoNear', pos.x, pos.y, pos.z]); return true }
  }
  const chat = (text, user = 'OGWO') => {
    const c = cmds.find(x => (typeof x.match === 'function' ? x.match(user, text) : x.match.test(text)))
    assert.ok(c, `no module answers "${text}"`)
    c.run(user, text, text)
    return said.at(-1)
  }
  const runQueued = async () => {
    const t = submitted.shift()
    assert.ok(t, 'a task was queued')
    clock += 90000
    await t.run(fakeCtx())
    assert.strictEqual(submitted.length, 0)
    return said.at(-1)
  }
  return { api, said, chat, runQueued, submitted }
}

module.exports = { W1, W2, ORDER, k, tmpBook, chest, world, botIn, bodySkills, moduleHost }
