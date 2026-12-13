'use strict'
// Coal survey changed arm (2026-12-13, docs/COAL-FIELD-CLICKS.md): two outgoing window_click packets, 133 ms apart,
// right after Smeo's survey walk began. The trace kept no slot, mode or owner. The server's Inventory NBT order changed in
// that same sample interval, and the same final layout appears in both inspected arms (enabled, changed) about 30-45 s after each client start.
// 1. The real fixed-hotbar sorter (brain/autopilot/skills.js S.sortHotbar, a 30 s timer outside surveys) turns
//    the field kit into exactly that server order from one starting selection, with ~120 ms between clicks. That is a
//    synthetic reproduction of a plausible owner, not proof that it sent the two field packets.
// 2. The field observer now records a bounded, repo-relative origin and the click's slot coordinates, plus the clicks just
//    before the survey window, so the next survey can name the owner. Every packet is still written.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs'), os = require('os'), path = require('path')
const { EventEmitter } = require('events')
const data = require('minecraft-data')('1.21.6')
const Item = require('prismarine-item')('1.21.6')
const Windows = require('prismarine-windows')('1.21.6')
const makeSkills = require('../brain/autopilot/skills')
const { observe } = require('../tools/offline/lib/coal-observer')
const { judge } = require('../tools/offline/lib/coal-verdict')

const ROOT = path.resolve(__dirname, '..')
// tools/offline/lib/coal-field.js gives these in this order; the server fills hotbar slots 0-5.
const KIT = [['iron_pickaxe', 1], ['iron_axe', 1], ['iron_shovel', 1], ['iron_sword', 1], ['bread', 24], ['torch', 24]]
// Server Inventory NBT order (slot order) in both inspected arms after the change.
const FIELD_ORDER = 'iron_shovel,iron_pickaxe,iron_axe,iron_sword,torch,bread'

function rig(t, quickBarSlot, onWrite = () => {}) {
  const bot = new EventEmitter()
  Object.assign(bot, { version: '1.21.6', username: 'sim', registry: data, entities: {}, quickBarSlot,
    entity: { position: { x: -7.5, y: 64, z: 0.5 } }, time: { age: 704, timeOfDay: 1000 } })
  const inv = Windows.createWindow(0, 'minecraft:inventory', 'inv', 46)
  KIT.forEach(([n, c], i) => inv.updateSlot(36 + i, new Item(data.itemsByName[n].id, c)))
  bot.inventory = inv
  Object.defineProperty(bot, 'heldItem', { get: () => inv.slots[36 + bot.quickBarSlot] })
  bot.setQuickBarSlot = s => { bot.quickBarSlot = s }
  const sent = []
  bot._client = { write(name, d) { sent.push({ name, slot: d.slot, mode: d.mode, button: d.mouseButton, at: Date.now() }); onWrite(sent.length) } }
  // mineflayer's clickWindow: apply locally, then write the packet; _syncWindow: the no-op resync click
  bot.clickWindow = async (slot, mouseButton, mode) => {
    inv.acceptClick({ slot, mouseButton, mode, windowId: 0, item: inv.slots[slot] })
    bot._client.write('window_click', { windowId: 0, stateId: 1, slot, mouseButton, mode, changedSlots: [], cursorItem: null })
  }
  bot._syncWindow = async () => bot._client.write('window_click', { windowId: 0, stateId: -1, slot: -999, mouseButton: 2, mode: 5, changedSlots: [], cursorItem: null })
  bot.pathfinder = { setMovements() {}, setGoal() {} }
  bot.equip = async () => {}; bot.unequip = async () => {}
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'click-origin-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return { bot, inv, sent, dir }
}
function skills(t, r, scheduler) {
  const S = makeSkills({ bot: r.bot, api: { scheduler, statePath: f => path.join(r.dir, f), profile: { get: () => ({}) }, log() {}, say() {}, nav: { reach: {}, nav: {} } }, log() {} })
  clearInterval(r.bot._resyncTimer); clearInterval(r.bot._hotbarTimer)
  t.after(() => { clearInterval(r.bot._resyncTimer); clearInterval(r.bot._hotbarTimer) })
  return S
}
const order = inv => inv.slots.slice(36, 45).filter(Boolean).map(i => i.name).join(',')

test('the fixed-hotbar sorter reproduces the field reorder and a ~120 ms click cadence', async t => {
  const runs = []
  for (let qb = 0; qb < 9; qb++) {
    const r = rig(t, qb)
    await skills(t, r).sortHotbar()
    runs.push({ qb, order: order(r.inv), sent: r.sent })
  }
  // Exactly one starting selection gives the field order: hotbar slot 3, the sword.
  assert.deepEqual(runs.filter(r => r.order === FIELD_ORDER).map(r => r.qb), [3])
  const { sent } = runs[3]
  assert.deepEqual(sent.map(s => [s.name, s.slot, s.mode, s.button]), [
    ['window_click', 36, 2, 1], ['window_click', 36, 2, 2], ['window_click', 40, 2, 6], ['window_click', -999, 5, 2]])
  // A 120 ms sleep separates each pair; the field pair was 133 ms apart.
  for (let i = 1; i < sent.length; i++) assert.ok(sent[i].at - sent[i - 1].at >= 100, `gap ${i}`)
})

function observedRig(t, startAfter) {
  const scheduler = Object.assign(new EventEmitter(), { running: { name: 'autopilot' }, tasks: [], focuses: [] })
  const r = rig(t, 3, n => { if (n === startAfter) scheduler.running = { name: 'board.teaching' } })
  const board = { summary: () => ({ seq: 0 }), fact() { return { ok: false } }, permission: () => ({ granted: false }) }
  r.bot._board = board
  const rows = []
  const api = { bot: r.bot, scheduler, nav: { goto() {} } }
  observe(api, e => rows.push(e), null, { root: ROOT })
  return { r, scheduler, rows }
}

test('observer control without scheduler access reproduces the original burst across dispatch', async t => {
  const { r, rows } = observedRig(t, 2)
  await skills(t, r).sortHotbar()

  assert.equal(r.sent.length, 4, 'every click still reached the client')
  const hits = rows.filter(e => e.type === 'interaction')
  assert.deepEqual(hits.map(e => [e.name, e.slot, e.mode, e.button, e.hotbar]), [
    ['window_click', 40, 2, 6, 3], ['window_click', -999, 5, 2, 3]])
  assert.match(hits[0].origin.join(' '), /sortHotbar@brain\/autopilot\/skills\.js:\d+/)
  assert.match(hits[1].origin.join(' '), /light[\w ]*@brain\/autopilot\/skills\.js:\d+ S\.sortHotbar@/)
  // The two earlier clicks, recorded before the survey began, travel with the first one.
  assert.deepEqual(hits[0].before.map(b => [b.task, b.slot, b.mode, b.button]), [['autopilot', 36, 2, 1], ['autopilot', 36, 2, 2]])
  assert.match(hits[0].before[0].origin.join(' '), /sortHotbar@brain\/autopilot\/skills\.js/)
  assert.equal(hits[1].before, undefined)
  for (const e of hits) assert.ok(e.origin.length > 0 && e.origin.length <= 8)
  // Redacted: no absolute path, no item stacks.
  const text = JSON.stringify(rows)
  assert.ok(!text.toLowerCase().includes(ROOT.toLowerCase().replaceAll('\\', '\\\\')) && !/[A-Za-z]:[\\/]/.test(text) && !text.includes(os.homedir()))
  assert.ok(!/itemId|itemCount|cursorItem/.test(text))
  // The judge is unchanged: an interaction in the window still fails the arm.
  assert.equal(judge({ arm: 'changed', traces: { ozo: [], smeo: hits }, events: [], changes: [], board: {}, players: {} }).status, 'fail')
})

test('active survey skips both timers and direct sorting, but explicit equip still reaches the observer', async t => {
  const { r, scheduler, rows } = observedRig(t)
  scheduler.running = { name: 'board.teaching' }
  const timers = new Map()
  t.mock.method(global, 'setInterval', (fn, ms) => { timers.set(ms, fn); return {} })
  const S = skills(t, r, scheduler)
  const initial = order(r.inv)
  timers.get(12000)()
  timers.get(30000)()
  assert.equal(await S.sortHotbar(), 0)
  assert.deepEqual(r.sent, [])
  assert.equal(order(r.inv), initial)
  assert.equal(r.bot._lastResyncAt, undefined)
  assert.ok(!rows.some(e => e.type === 'interaction'))

  // A stale hand still gets its requested refresh for an urgent equip.
  await r.bot.equip(r.bot.heldItem, 'hand')
  assert.deepEqual(r.sent.map(s => s.slot), [-999])
  assert.deepEqual(rows.filter(e => e.type === 'interaction').map(e => e.slot), [-999])
  scheduler.running = null
  timers.get(12000)()
  assert.deepEqual(r.sent.map(s => s.slot), [-999, -999])
})

for (const n of [2, 3]) test('survey starting after swap ' + n + ' stops the burst including its final refresh', async t => {
  const { r, scheduler, rows } = observedRig(t, n)
  const S = skills(t, r, scheduler)
  assert.equal(await S.sortHotbar(), n)
  assert.deepEqual(r.sent.map(s => s.slot), [36, 36, 40].slice(0, n))
  assert.ok(!rows.some(e => e.type === 'interaction'))
  assert.equal(r.bot._lastResyncAt, undefined)
  assert.equal(r.inv.selectedItem, null)
  assert.equal(r.bot.heldItem.name, 'iron_sword')
  scheduler.running = { name: 'autopilot' }
  assert.equal(await S.sortHotbar(), 3 - n)
  assert.equal(order(r.inv), FIELD_ORDER)
  assert.deepEqual(r.sent.map(s => s.slot), n === 2 ? [36, 36, 40, -999] : [36, 36, 40])
})

test('dispatch during the last layout slot pause suppresses the trailing resync', async t => {
  const { r, scheduler, rows } = observedRig(t)
  for (let i = 36; i < 42; i++) r.inv.updateSlot(i, null)
  r.inv.updateSlot(9, new Item(data.itemsByName.ladder.id, 1))
  const sorting = skills(t, r, scheduler).sortHotbar()
  await new Promise(resolve => setImmediate(resolve))
  scheduler.running = { name: 'board.teaching' }
  assert.equal(await sorting, 1)
  assert.deepEqual(r.sent.map(s => s.slot), [9])
  assert.equal(r.inv.slots[43].name, 'ladder')
  assert.ok(!rows.some(e => e.type === 'interaction'))
})

test('recent digging cannot queue a delayed Mineflayer hotbar click across dispatch', async t => {
  const { r, scheduler } = observedRig(t)
  const S = skills(t, r, scheduler)
  r.bot.lastDigTime = new Date()
  assert.equal(await S.sortHotbar(), 0)
  assert.deepEqual(r.sent, [])
  r.bot.lastDigTime = new Date(Date.now() - 501)
  assert.equal(await S.sortHotbar(), 3)
})

test('the installed Mineflayer digging plugin records monotonic milliseconds', async t => {
  const { r, scheduler } = observedRig(t)
  const S = skills(t, r, scheduler)
  r.bot.lastDigTime = performance.now()
  assert.equal(await S.sortHotbar(), 0)
  assert.deepEqual(r.sent, [])
  r.bot.lastDigTime = performance.now() - 501
  assert.equal(await S.sortHotbar(), 3)
})
