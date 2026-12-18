'use strict'
// Live LAN 62616 (Europe22k, Wave 13D, 9dfa227): OzoGo444 died three times in 50 minutes, all "shot by Skeleton", all with food in the bag.
//   04:19:19 safety auto-eat: Eating timed out with a time of 3000 milliseconds!  ->  eating failed 3 times in a row: health 15, food 17  ->  died 04:19:46
//   04:48:51 auto-eat: Eating timed out ...  ->  04:48:58 / 49:01 / 49:04 auto-eat: Already eating!  ->  recovery hold skipped: health 8, food 16  ->  died 04:49:17
// At the same timestamps the HANDS spy showed brain/combat/reflex.js holdSlot (lines 57/59) swapping the sword or the bow into the hand mid-bite.
//
// The lab: REAL prismarine-physics (test/nav.helpers makeSim) with the arena's using-item slowdown, the REAL mineflayer-auto-eat 5.0.3 and
// @nxg-org/mineflayer-util-plugin from vendor/, the REAL brain/reflexes.js registry, REAL brain/plugins/index.js and REAL brain/combat/reflex.js
// (created as brain/combat/index.js creates it). The server side is modelled like test/combat-reflex.physics.test.js: a bite is 32 ticks of use
// with food in the main hand; a held-slot switch, a release of the use key or a raised off-hand shield (vanilla startUsingItem) ends the bite with
// no "finished eating" status (entity_status 9), which is what made auto-eat time out on the live server.
// NOT modelled: mobs moving or shooting (the archer stands still), server latency, packet ordering. Not proven live yet.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs'), path = require('node:path')
const Module = require('node:module')
const EventEmitter = require('node:events')
const { execFileSync } = require('node:child_process')
const { pathToFileURL } = require('node:url')
const { PlayerState } = require('prismarine-physics')
const { makeSim, Vec3, mcData } = require('./nav.helpers')
const { createReflexes } = require('../brain/reflexes')

// ---------------------------------------------------------------- the real auto-eat (vendor/ of this checkout, or of the main checkout) ----------------
function vendorDir() {
  const cands = [path.join(__dirname, '..', 'vendor', 'node_modules')]
  try {
    const common = execFileSync('git', ['rev-parse', '--git-common-dir'], { cwd: path.join(__dirname, '..'), encoding: 'utf8' }).trim()
    cands.push(path.join(path.resolve(path.join(__dirname, '..'), common), '..', 'vendor', 'node_modules'))
  } catch { /* not a git checkout */ }
  return cands.find(d => fs.existsSync(path.join(d, 'mineflayer-auto-eat', 'dist', 'index.js'))) || null
}
const VENDOR = vendorDir()
const NO_VENDOR = VENDOR ? false : 'mineflayer-auto-eat is not installed in vendor/node_modules (run npm install in vendor/)'
let autoEatLoader = null
async function loadAutoEat() {
  if (!autoEatLoader) autoEatLoader = (await import(pathToFileURL(path.join(VENDOR, 'mineflayer-auto-eat', 'dist', 'index.js')).href)).loader
  return autoEatLoader
}

// ---------------------------------------------------------------- mutants (as test/combat-reflex.physics.test.js) ----------------------------------------------------------------
function loadMutated(entry, mutations, reload = []) {
  const saved = new Map()
  const remember = (file) => { if (!saved.has(file)) saved.set(file, require.cache[file]) }
  try {
    for (const [rel, changes] of Object.entries(mutations)) {
      const file = require.resolve(rel)
      let source = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n')
      for (const [a, b] of changes) {
        assert.ok(source.includes(a), `the mutation target is still in ${rel}: ${a}`)
        source = source.split(a).join(b)
      }
      remember(file)
      const copy = new Module(file, module)
      copy.filename = file
      copy.paths = Module._nodeModulePaths(path.dirname(file))
      copy._compile(source, file)
      copy.loaded = true
      require.cache[file] = copy
    }
    const mutated = new Set(Object.keys(mutations).map(rel => require.resolve(rel)))
    for (const rel of [...reload, entry]) { const file = require.resolve(rel); if (mutated.has(file)) continue; remember(file); delete require.cache[file] }
    return require(entry)
  } finally {
    for (const [file, entry] of saved) { if (entry) require.cache[file] = entry; else delete require.cache[file] }
  }
}
const reflexWith = (changes) => loadMutated('../brain/combat/reflex', { '../brain/combat/reflex': changes }, ['../brain/combat/threat', '../brain/safety/bow'])
const pluginsWith = (changes) => loadMutated('../brain/plugins', { '../brain/plugins': changes })

// ---------------------------------------------------------------- the lab ----------------------------------------------------------------
const MOVE_ATTR = mcData.attributesByName.movementSpeed.resource
const FOOD = { bread: 5, cooked_beef: 8, baked_potato: 5 }
const settle = (p) => { const s = { done: false, ok: null, err: null }; p.then(() => { s.done = true; s.ok = true }, (e) => { s.done = true; s.ok = false; s.err = e }); return s }
const realWait = (ms) => new Promise(resolve => setTimeout(resolve, ms))

async function lab(t, { health = 15, food = 17, inv, registry = true, reflexMod, pluginsMod, mobs = [], eatingTimeout } = {}) {
  const sim = makeSim({ pos: [0.5, 64, 0.5], bounds: { x0: -30, x1: 40, y0: 55, y1: 80, z0: -30, z1: 30 } })
  t.after(() => sim.dispose())
  sim.floor(-30, -30, 40, 30, 63)
  const bot = sim.bot
  const L = { sim, bot, swaps: [], biteBreaks: [], eats: [], attacks: [], lease: [], timeouts: 0 }
  bot.health = health; bot.food = food
  bot._client = new EventEmitter(); bot._client.write = () => {}
  bot._client.on('entity_status', (p) => { if (p.entityId === bot.entity.id) bot.usingHeldItem = false })
  bot.entity.metadata = []
  const nextTick = () => new Promise(resolve => bot.once('physicsTick', resolve))

  // ---- inventory: mineflayer's slot layout (armor 5-8, main 9-35, hotbar 36-44, off-hand 45) ----
  const slots = Array(46).fill(null)
  const inventory = new EventEmitter()
  Object.assign(inventory, { slots, items: () => slots.slice(9, 45).filter(Boolean), selectedItem: null, firstEmptyInventorySlot: () => { for (let s = 9; s <= 44; s++) if (!slots[s]) return s; return null } })
  bot.inventory = inventory
  const make = (name, count, slot) => ({ name, count, slot, type: mcData.itemsByName[name].id, stackSize: mcData.itemsByName[name].stackSize })
  for (const [name, count, slot] of inv || [['iron_sword', 1, 36], ['bow', 1, 37], ['arrow', 32, 38], ['bread', 12, 39], ['shield', 1, 45]]) slots[slot] = make(name, count, slot)
  bot.quickBarSlot = 0
  let using = null, lastMain = bot.heldItem && bot.heldItem.name
  Object.defineProperty(bot, 'heldItem', { configurable: true, get: () => slots[36 + bot.quickBarSlot] || null, set: () => {} })
  lastMain = bot.heldItem && bot.heldItem.name
  const heldChanged = () => {
    const h = bot.heldItem
    if ((h && h.name) === lastMain) return
    if (using && using.hand === 'main') { if (FOOD[using.name]) L.biteBreaks.push({ tick: sim.ticks, cause: 'slot switch to ' + (h && h.name) }); using = null }
    if (lastMain && FOOD[lastMain] && eatingCall()) L.swaps.push({ tick: sim.ticks, from: lastMain, to: h && h.name })
    lastMain = h && h.name; bot.usingHeldItem = !!using; bot.emit('heldItemChanged', h)
  }
  const eatingCall = () => !!(bot.autoEat && bot.autoEat.isEating)
  bot.setQuickBarSlot = (s) => { if (s === bot.quickBarSlot) return; bot.quickBarSlot = s; heldChanged() }
  const swap = (a, b) => { const A = slots[a], B = slots[b]; slots[a] = B; slots[b] = A; if (B) B.slot = a; if (A) A.slot = b; inventory.emit('updateSlot', a, A, B); inventory.emit('updateSlot', b, B, A) }
  bot.moveSlotItem = async (src, dst) => { await nextTick(); swap(src, dst); heldChanged() }
  L.equipFault = null                                   // 'throw' | 'hang' | 'slow': the next equip of food fails like a rejected window click / never confirms / confirms after 1.2 s
  bot.equip = async (item, dest = 'hand') => {
    const it = typeof item === 'string' ? bot.inventory.items().find(i => i.name === item) : item
    if (L.equipFault && it && FOOD[it.name]) { const f = L.equipFault; L.equipFault = null; if (f === 'hang') return new Promise(() => {}); if (f === 'slow') await realWait(1200); else { await nextTick(); throw new Error('equip: server rejected the click') } }
    await nextTick()
    if (!it || slots[it.slot] !== it) throw new Error('equip: not in the inventory')
    if (dest === 'hand') {
      if (it.slot >= 36 && it.slot <= 44) { bot.setQuickBarSlot(it.slot - 36); return }
      let empty = -1; for (let s = 36; s <= 44; s++) if (!slots[s]) { empty = s; break }
      if (empty >= 0) { swap(it.slot, empty); bot.setQuickBarSlot(empty - 36) } else swap(it.slot, 36 + bot.quickBarSlot)
      heldChanged(); return
    }
    const to = { 'off-hand': 45, head: 5, torso: 6, legs: 7, feet: 8 }[dest]
    swap(it.slot, to); heldChanged()
  }
  bot.unequip = async () => {}
  bot.getEquipmentDestSlot = (d) => ({ hand: 36 + bot.quickBarSlot, 'off-hand': 45, head: 5, torso: 6, legs: 7, feet: 8 })[d]
  bot.clickWindow = async () => { throw new Error('no window clicks in the eat lab') }
  bot.usingHeldItem = false
  bot.activateItem = (off = false) => {
    const it = off ? slots[45] : bot.heldItem
    if (using && FOOD[using.name] && (off || !it || it.name !== using.name)) L.biteBreaks.push({ tick: sim.ticks, cause: 'use ' + (off ? 'off-hand ' : '') + (it && it.name) })
    bot.usingHeldItem = true
    if (!it) { using = null; return }
    const ok = it.name === 'shield' || it.name === 'bow' || (FOOD[it.name] && bot.food < 20)
    using = ok ? { hand: off ? 'off' : 'main', name: it.name, start: sim.ticks } : null
  }
  bot.deactivateItem = () => {
    bot.usingHeldItem = false
    if (using && FOOD[using.name]) L.biteBreaks.push({ tick: sim.ticks, cause: 'use key released' })
    using = null
  }
  bot.attack = (e) => { L.attacks.push({ tick: sim.ticks, mob: e && e.name, held: bot.heldItem && bot.heldItem.name }) }
  L.using = () => using
  bot.hasPlugin = () => false
  bot.loadPlugin = (fn) => fn(bot)

  // ---- hostiles (standing still) and the hostile index brain/plugins reads ----
  L.addMob = (id, name, x, z) => {
    const spec = name === 'skeleton' ? { h: 1.99 } : { h: 1.95 }
    bot.entities[id] = { id, name, type: 'hostile', kind: 'Hostile mobs', position: new Vec3(x, 64, z), velocity: new Vec3(0, 0, 0), height: spec.h, width: 0.6, yaw: 0, pitch: 0, metadata: [] }
    return bot.entities[id]
  }
  for (const m of mobs) L.addMob(...m)
  bot._ap = { S: { hostilesNear: (r) => Object.values(bot.entities).filter(e => e !== bot.entity && e.type === 'hostile' && e.position.distanceTo(bot.entity.position) <= r) } }

  // ---- the player's tick: a finished bite, as the server reports it ----
  const playerTick = () => {
    if (using && FOOD[using.name] && using.hand === 'main' && sim.ticks - using.start >= 32) {
      const it = bot.heldItem
      if (it && it.name === using.name) {
        bot.food = Math.min(20, bot.food + FOOD[it.name]); L.eats.push({ tick: sim.ticks, item: it.name })
        it.count--; if (!it.count) { slots[it.slot] = null; inventory.emit('updateSlot', it.slot, it, null); heldChanged() }
      }
      using = null; bot._client.emit('entity_status', { entityId: bot.entity.id, entityStatus: 9 })
    }
    bot.entity.metadata[8] = using ? (using.hand === 'off' ? 3 : 1) : 0
    if (using && FOOD[using.name]) L.lease.push(bot._reflexes ? bot._reflexes.holder('hands') : null)
  }
  bot.on('physicsTick', playerTick)

  // ---- the clock: prismarine-physics with the using-item slowdown (vanilla LocalPlayer) ----
  const world = { getBlock: (p) => bot.blockAt(p) }
  L.tick = () => {
    const ctrl = { ...bot.controlState }
    if (using) ctrl.sprint = false
    bot.entity.attributes = using ? { [MOVE_ATTR]: { value: 0.1 * 0.2, modifiers: [] } } : {}
    bot.physics.simulatePlayer(new PlayerState(bot, ctrl), world).apply(bot)
    sim.ticks++
    bot.emit('physicsTick')
  }
  L.run = async (pred, maxTicks) => {
    for (let i = 0; i < maxTicks; i++) {
      L.tick()
      await new Promise(resolve => setImmediate(resolve))
      if (pred && pred()) return { ok: true, ticks: i + 1 }
    }
    return { ok: false, ticks: maxTicks }
  }

  // ---- the brain: registry, brain/plugins with the real auto-eat, brain/combat/reflex as brain/combat/index.js creates it ----
  const reflexes = registry ? createReflexes() : null
  if (reflexes) { bot._reflexes = reflexes; reflexes.register({ name: 'combat', priority: 70, claims: ['melee'] }).claim('melee', Infinity, 'always-on combat reflex') }
  ;(await loadAutoEat())(bot)
  bot.autoEat.on('eatFail', () => {})
  L.logs = []
  const plugins = (pluginsMod || require('../brain/plugins'))({ bot, log: (mod, m) => L.logs.push(m), reflexes: reflexes || undefined })
  await plugins.start()
  t.after(() => plugins.stop())
  if (eatingTimeout) bot.autoEat.setOpts({ eatingTimeout })
  L.plugins = plugins
  const combat = (reflexMod || require('../brain/combat/reflex')).create(bot, { yieldIdle: true, idleSprint: false, rngSeed: 7 })
  t.after(() => { try { combat.stop() } catch {} })
  L.combat = combat
  // the safety module's call: `await bot.autoEat.eat()` (brain/safety/runtime.js eatInner)
  L.safetyEat = () => settle(bot.autoEat.eat())
  await L.run(() => !combat.stats || combat.stats.organizeMs >= 0, 5)   // organize() (fight-mode loadout) settles
  await L.run(null, 3)
  return L
}

// ================================================================================================ 1. the archer at 12 blocks
async function runArcher(t, mods = {}) {
  const L = await lab(t, { mobs: [[50, 'skeleton', 12.5, 0.5]], ...mods })
  const { bot, combat } = L
  const ticks0 = combat.stats.ticks
  const s = L.safetyEat()
  const r = await L.run(() => s.done, 40)
  if (!s.done) await Promise.race([new Promise(res => { const iv = setInterval(() => { if (s.done) { clearInterval(iv); res() } }, 5) }), realWait(4000)])
  if (s.err && /timed out/.test(s.err.message)) L.timeouts++
  return { L, s, r, combatTicks: combat.stats.ticks - ticks0, after: { holder: bot._reflexes && bot._reflexes.holder('hands'), isEating: bot.autoEat.isEating, held: bot.heldItem && bot.heldItem.name } }
}

test('archer 12 blocks off, safety eats bread at hp 15 / food 17: the bite completes inside 40 ticks, the hand is held by eat, combat never swaps the food out', { skip: NO_VENDOR }, async (t) => {
  const { L, s, r, combatTicks, after } = await runArcher(t)
  assert.ok(combatTicks >= 30, `the combat reflex ran through the bite (${combatTicks} ticks)`)
  assert.ok(L.combat.stats.eatHandHolds > 0 || L.combat.stats.eatShieldHolds > 0, 'combat wanted the hand (bow / shield) and left it: ' + JSON.stringify(L.combat.stats))
  assert.equal(s.ok, true, 'the eat resolved: ' + (s.err && s.err.message))
  assert.ok(r.ok && r.ticks <= 40, `finished in ${r.ticks} ticks`)
  assert.equal(L.eats.length, 1, 'one bread eaten')
  assert.equal(L.bot.food, 20)
  assert.deepEqual(L.biteBreaks, [], 'no slot switch, no shield, no released use key mid-bite')
  assert.deepEqual(L.swaps, [], 'the food never left the hand')
  assert.equal(L.timeouts, 0)
  assert.ok(L.lease.length >= 30 && L.lease.every(h => h === 'eat'), 'the hands lease was held by eat for the whole bite: ' + [...new Set(L.lease)])
  assert.equal(after.holder, null, 'the hands lease is released when the bite ends')
  assert.equal(after.isEating, false)
  // the hand is combat's again: the bow comes out for the archer after the bite
  await L.run(() => L.bot.heldItem && /bow|sword/.test(L.bot.heldItem.name), 10)
  assert.match(L.bot.heldItem.name, /bow|sword/)
})

// each combat guard reverted alone: the live failure comes back through that door
const COMBAT_MUTANTS = {
  'holdSlot swaps the bow in mid-bite': [['if (eatHolds()) { stats.eatHandHolds', 'if (false) { stats.eatHandHolds']],
  'the off-hand shield goes up mid-bite': [['if (eatHolds()) { if (on) {', 'if (false) { if (on) {']],
  'a draw begun before the bite is loosed mid-bite': [['if (eatHolds()) { bowState = null;', 'if (false) { bowState = null;']],
}
for (const [name, changes] of Object.entries(COMBAT_MUTANTS)) {
  test('mutant (fix 3 reverted): ' + name + ' -> the bite breaks and no bread is eaten', { skip: NO_VENDOR }, async (t) => {
    const { L, s } = await runArcher(t, { reflexMod: reflexWith(changes), eatingTimeout: 300 })
    assert.notDeepEqual(L.biteBreaks, [], 'the mutant broke the bite')
    assert.equal(L.eats.length, 0, 'no bread eaten: ' + JSON.stringify(L.biteBreaks))
    assert.equal(s.ok, false)
  })
}

test('combat restarts mid-bite (organize: fight-mode loadout): the sword is not equipped over the bread', { skip: NO_VENDOR }, async (t) => {
  for (const [mod, broken] of [[null, false], [reflexWith([['if (sw && !eatHolds()) {', 'if (sw) {']]), true]]) {
    const L = await lab(t, { eatingTimeout: 300 })
    L.combat.stop()
    const s = L.safetyEat()
    await L.run(null, 6)
    assert.ok(L.using() && FOOD[L.using().name], 'mid-bite')
    const c2 = (mod || require('../brain/combat/reflex')).create(L.bot, { yieldIdle: true, idleSprint: false, rngSeed: 7 })
    t.after(() => c2.stop())
    await L.run(() => s.done, 40)
    if (!s.done) await realWait(400)
    if (!broken) { assert.deepEqual(L.biteBreaks, []); assert.equal(L.eats.length, 1); assert.equal(s.ok, true) }
    else { assert.notDeepEqual(L.biteBreaks, [], 'mutant: organize swapped the sword in'); assert.equal(L.eats.length, 0) }
  }
})

test('mutant: brain/plugins takes no hands lease (fix 1 reverted) -> nobody holds the hands mid-bite', { skip: NO_VENDOR }, async (t) => {
  const mod = pluginsWith([["try { if (lease) lease.claim('hands', eatLimit() + 1000, 'eating') }", 'try { }']])
  const { L } = await runArcher(t, { pluginsMod: mod })
  assert.ok(L.lease.length > 0 && L.lease.every(h => h === null), 'no eat lease without the fix: ' + [...new Set(L.lease)])
})

test('no registry (the arena harness): auto-eat\'s own isEating keeps combat off the hand, and the bite completes', { skip: NO_VENDOR }, async (t) => {
  const { L, s } = await runArcher(t, { registry: false })
  assert.equal(s.ok, true, String(s.err && s.err.message))
  assert.equal(L.eats.length, 1)
  assert.deepEqual(L.biteBreaks, [])
  const mut = reflexWith([['try { return !!(bot.autoEat && bot.autoEat.isEating) } catch { return false }', 'return false']])
  const m = await runArcher(t, { registry: false, reflexMod: mut, eatingTimeout: 300 })
  assert.notDeepEqual(m.L.biteBreaks, [], 'mutant (no isEating fallback): the bite is broken')
})

// ================================================================================================ 2. a zombie steps into melee reach mid-bite
async function runZombie(t, mods = {}) {
  const L = await lab(t, { mobs: [[50, 'skeleton', 12.5, 0.5]], ...mods })
  const { bot } = L
  const s = L.safetyEat()
  await L.run(null, 10)
  assert.equal(bot._reflexes.holder('hands'), 'eat', 'mid-bite, eat holds the hands')
  assert.ok(L.using() && FOOD[L.using().name], 'mid-bite')
  const z = L.addMob(51, 'zombie', bot.entity.position.x + 2.4, bot.entity.position.z)   // 2.4 blocks off, in plain sight: in reach
  const t0 = L.sim.ticks
  await L.run(() => L.attacks.some(a => a.mob === 'zombie'), 20)
  await new Promise(resolve => setImmediate(resolve))
  return { L, s, z, t0 }
}

test('a zombie steps 2.4 blocks off mid-bite: the bite stops at once, the hands are released, the sword comes out and swings', { skip: NO_VENDOR }, async (t) => {
  const { L, s, t0 } = await runZombie(t)
  const swing = L.attacks.find(a => a.mob === 'zombie')
  assert.ok(swing, 'the zombie was swung at: ' + JSON.stringify(L.combat.stats))
  assert.equal(swing.held, 'iron_sword', 'with the sword, not with bread')
  assert.ok(swing.tick - t0 <= 2, `the swing came ${swing.tick - t0} ticks after the zombie arrived`)
  assert.equal(s.done, true, 'the eat call returned (no 3 s timeout)')
  assert.equal(s.ok, false)
  assert.match(s.err.message, /aborted: melee mob in reach/)
  assert.equal(L.bot._reflexes.holder('hands'), null)
  assert.equal(L.bot.autoEat.isEating, false, 'auto-eat is idle again')
  assert.equal(L.eats.length, 0)
  assert.equal(L.combat.stats.eatYields >= 1, true)
})

test('mutant: the melee bypass reverted (eating holds the hand even against a zombie in reach) -> bread in hand, no sword swing', { skip: NO_VENDOR }, async (t) => {
  const mod = reflexWith([['const eatHolds = () => !meleeClose && eatingNow()', 'const eatHolds = () => eatingNow()']])
  const { L } = await runZombie(t, { reflexMod: mod })
  assert.ok(!L.attacks.some(a => a.mob === 'zombie' && a.held === 'iron_sword'), 'no sword swing: ' + JSON.stringify(L.attacks))
})

test('mutant: combat swaps without cancelling the eat (yieldEat reverted) -> auto-eat still says it is eating and the hands stay leased', { skip: NO_VENDOR }, async (t) => {
  const mod = reflexWith([["if (bot._eatCancel) bot._eatCancel('melee mob in reach')", '']])
  const { L, s } = await runZombie(t, { reflexMod: mod })
  assert.ok(L.attacks.some(a => a.mob === 'zombie' && a.held === 'iron_sword'), 'the sword still came out')
  assert.equal(s.done, false, 'but the eat call hangs on until its timeout')
  assert.equal(L.bot.autoEat.isEating, true, 'and "Already eating!" waits for the next safety eat')
})

// ================================================================================================ 3. the wedged "Already eating!"
async function wedgeRun(t, fault, mods = {}) {
  const L = await lab(t, { eatingTimeout: 300, ...mods })
  L.equipFault = fault
  L.bot.quickBarSlot = 0                     // the sword in hand: auto-eat must equip the bread first
  const first = L.safetyEat()
  await L.run(() => first.done, 20)
  if (!first.done) { const t0 = Date.now(); while (!first.done && Date.now() - t0 < 2500) { L.plugins.guardTick(); await L.run(null, 1); await realWait(25) } }
  const errors = []
  for (let i = 0; i < 3; i++) {
    const s = L.safetyEat()
    await L.run(() => s.done, 45)
    if (!s.done) await realWait(50)
    errors.push(s.ok ? 'ok' : String(s.err && s.err.message))
    if (s.ok) break
  }
  return { L, first, errors }
}

test('the food cannot be equipped (auto-eat throws "Failed to equip" and leaves isEating set): the next eat succeeds instead of "Already eating!" x3', { skip: NO_VENDOR }, async (t) => {
  const { L, first, errors } = await wedgeRun(t, 'throw')
  assert.equal(first.ok, false); assert.match(first.err.message, /Failed to equip/)
  assert.deepEqual(errors, ['ok'], 'the next eat bit: ' + errors.join(' | '))
  assert.equal(L.eats.length, 1)
  assert.equal(L.bot._reflexes.holder('hands'), null, 'the hands are released')
  assert.ok(L.logs.some(m => /auto-eat reset/.test(m)), L.logs.join(' | '))
})

test('mutant: no reset after a failed eat (fix 2 reverted) -> "Already eating!" three times, the live 04:48:58 / 49:01 / 49:04 chain', { skip: NO_VENDOR }, async (t) => {
  const mod = pluginsWith([["if (ae.isEating) forceIdle('auto-eat ended with isEating still set')", ''], ["if (ae.isEating) forceIdle('isEating was left set with no eat running')", '']])
  const { L, errors } = await wedgeRun(t, 'throw', { pluginsMod: mod })
  assert.deepEqual(errors, ['Already eating!', 'Already eating!', 'Already eating!'])
  assert.equal(L.eats.length, 0)
})

test('the equip never confirms (it hangs): the watchdog aborts the eat after eatingTimeout + 0.5 s, releases the hands, and the next eat succeeds', { skip: NO_VENDOR }, async (t) => {
  const { L, first, errors } = await wedgeRun(t, 'hang')
  assert.equal(first.ok, false); assert.match(first.err.message, /aborted: no bite finished/)
  assert.deepEqual(errors, ['ok'], errors.join(' | '))
  assert.equal(L.eats.length, 1)
  assert.equal(L.bot._reflexes.holder('hands'), null)
})

test('mutant: no watchdog (fix 2 reverted) -> the hung eat holds isEating, every later eat is "Already eating!"', { skip: NO_VENDOR }, async (t) => {
  const mod = pluginsWith([["if (cur && now() - cur.at > eatLimit()) abort(`no bite finished in ${now() - cur.at} ms`)", ''], ['if (now() - cur.at <= eatLimit()) return Promise.reject', 'if (true) return Promise.reject']])
  const { L, first, errors } = await wedgeRun(t, 'hang', { pluginsMod: mod })
  assert.equal(first.done, false, 'the first eat never returns')
  assert.deepEqual(errors, ['Already eating!', 'Already eating!', 'Already eating!'])
  assert.equal(L.eats.length, 0)
})

test('an equip that confirms only after the watchdog gave up: the stale eat\'s late bite is cancelled, nobody eats without the hands lease', { skip: NO_VENDOR }, async (t) => {
  for (const [mod, mutant] of [[null, false], [pluginsWith([["if (!cur || cur.opts !== o) queueMicrotask(", 'if (false) setImmediate(']]), true]]) {
    const L = await lab(t, { eatingTimeout: 300, pluginsMod: mod || undefined })
    L.equipFault = 'slow'
    L.bot.quickBarSlot = 0
    const first = L.safetyEat()
    const t0 = Date.now(); while (!first.done && Date.now() - t0 < 1500) { L.plugins.guardTick(); await L.run(null, 1); await realWait(25) }
    assert.match(String(first.err && first.err.message), /aborted: no bite finished/)
    await realWait(500)                       // the equip confirms (1.2 s): the stale auto-eat call presses use on the bread
    await L.run(null, 40)
    const unleased = L.lease.filter(h => h !== 'eat').length   // physics ticks with bread in use and no eat lease
    if (!mutant) { assert.equal(unleased, 0, 'no tick of a bite without the hands lease'); assert.equal(L.eats.length, 0) }
    else assert.ok(unleased > 0, 'mutant: the stale bite ran without the lease')
  }
})

test('isEating left set by a stale eat (no eat running): the next eat clears it and bites', { skip: NO_VENDOR }, async (t) => {
  const L = await lab(t, {})
  L.bot.autoEat._eating = true                // what a stale eat leaves behind
  const s = L.safetyEat()
  await L.run(() => s.done, 45)
  assert.equal(s.ok, true, String(s.err && s.err.message))
  assert.equal(L.eats.length, 1)
  const M = await lab(t, { pluginsMod: pluginsWith([["if (ae.isEating) forceIdle('isEating was left set with no eat running')", '']]) })
  M.bot.autoEat._eating = true
  const m = M.safetyEat()
  await M.run(() => m.done, 45)
  assert.equal(String(m.err && m.err.message), 'Already eating!', 'mutant: the stale flag wedges the eat')
})

// ================================================================================================ 4. the plugin guard and the auto loop
const eatGrants = (L) => (L.bot._reflexes.status().reflexes.find(r => r.name === 'eat') || { grants: 0 }).grants
test('a zombie walks into sight 4.5 blocks off mid-bite (not yet in melee reach): the plugin guard stops the bite and gives the hands back within 250 ms', { skip: NO_VENDOR }, async (t) => {
  const L = await lab(t, {})
  const s = L.safetyEat()
  await L.run(null, 8)
  assert.equal(L.bot._reflexes.holder('hands'), 'eat')
  L.addMob(52, 'zombie', L.bot.entity.position.x + 4.5, L.bot.entity.position.z)
  await realWait(320)                        // the guard runs every 250 ms of real time
  assert.equal(s.done, true, 'the eat returned')
  assert.match(String(s.err && s.err.message), /aborted: a mob in reach/)
  assert.equal(L.bot._reflexes.holder('hands'), null)
  assert.equal(L.bot.autoEat.isEating, false)
  // mutant: the old guard (pause the loop, press deactivateItem once) leaves the eat waiting for its timeout with the hands still leased
  const mod = pluginsWith([["if (close && cur && !cur.closeAtStart) abort('a mob in reach: fight first', { keepOld: false })", 'if (close && cur && !cur.closeAtStart && !cur.d) { cur.d = 1; bot.deactivateItem() }']])
  const M = await lab(t, { pluginsMod: mod })
  const m = M.safetyEat()
  await M.run(null, 8)
  M.addMob(52, 'zombie', M.bot.entity.position.x + 4.5, M.bot.entity.position.z)
  await realWait(320)
  assert.equal(m.done, false, 'mutant: still waiting')
  assert.equal(M.bot._reflexes.holder('hands'), 'eat', 'mutant: the hands stay leased to a dead bite')
})

test('auto-eat\'s own loop (food 12) does not start a bite with a zombie 2 blocks off, before the 250 ms guard has paused it', { skip: NO_VENDOR }, async (t) => {
  const L = await lab(t, { food: 12, mobs: [[53, 'zombie', 2.5, 0.5]] })
  L.plugins.stop()                           // no guard tick at all: only the wrapped loop stands between the zombie and a bite
  L.bot.autoEat.enableAuto()
  await L.run(null, 10)
  assert.equal(eatGrants(L), 0, 'no bite was started')
  const mod = pluginsWith([['if (threatClose()) return\n        return origCheck()', 'return origCheck()']])
  const M = await lab(t, { food: 12, mobs: [[53, 'zombie', 2.5, 0.5]], pluginsMod: mod })
  M.plugins.stop(); M.bot.autoEat.enableAuto()
  await M.run(null, 10)
  assert.ok(eatGrants(M) >= 1, 'mutant: the loop started a bite next to the zombie')
})

test('auto-eat\'s own loop (food 12, archer 12 blocks off) eats under the hands lease too, and the bite completes', { skip: NO_VENDOR }, async (t) => {
  const L = await lab(t, { food: 12, mobs: [[50, 'skeleton', 12.5, 0.5]] })
  await L.run(() => L.eats.length > 0, 60)
  assert.equal(L.eats.length, 1)
  assert.deepEqual(L.biteBreaks, [])
  assert.ok(L.lease.length >= 30 && L.lease.every(h => h === 'eat'), [...new Set(L.lease)].join(','))
})
