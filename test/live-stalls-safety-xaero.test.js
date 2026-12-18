// Live LAN 62616 (OzoGo444 on 57f9cda, 2026-12-17): three faults, one file.
//  1. Event-loop stalls / MaxListenersExceededWarning: the seal-in and the safety scan stay bounded (no long synchronous chunk), a full brain attach
//     registers no listener twice and prints no MaxListenersExceededWarning, and a slow module names itself (with free RAM) in idle.log.
//  2. hp 5, food 13, only rotten flesh: the safety module held every task 120 s for a natural regen that needs food >= 18, worked 120 s, held again.
//     Now: no hold when waiting cannot heal; rotten flesh is a strict last resort that makes regen possible again.
//  3. brain/nav could not find xaero.js when api.dir is the runtime folder (split code/runtime layout).
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const EventEmitter = require('events')
const { Vec3 } = require('vec3')
const { mockBot } = require('./mock-bot')
const { Scheduler, PRIORITY } = require('../brain/scheduler')
const safety = require('../brain/safety')
const health = require('../brain/safety/health')
const { FOOD_NEVER, FOOD_LAST_RESORT } = require('../brain/safety/profiles')
const { makeEntomb } = require('../brain/safety/entomb')
const mcData = require('minecraft-data')('1.21.6')

const wait = (ms) => new Promise(r => setTimeout(r, ms))
async function until(fn, ms = 3000) { const t = Date.now(); while (Date.now() - t < ms) { if (fn()) return true; await wait(15) } return fn() }

// Largest gap between 5 ms ticks while fn runs: the longest synchronous chunk it held the event loop for.
async function maxStall(fn) {
  let worst = 0, last = performance.now()
  const iv = setInterval(() => { const n = performance.now(); worst = Math.max(worst, n - last - 5); last = n }, 5)
  try { const r = await fn(); await wait(20); return { r, worst } } finally { clearInterval(iv) }
}

// The live safety situation, offline: hurt, hungry, whatever is in the bag; no holdMaxMs override, so a hold would really be the 120 s one.
function rig({ health: hp = 5, food = 13, items = [['stone_sword', 1]], config = {}, autoEat = false } = {}) {
  const bot = mockBot({ pos: [0, 64, 0], health: hp, food })
  for (const [n, c] of items) bot.give(n, c)
  for (let x = -20; x <= 20; x++) for (let z = -20; z <= 20; z++) bot.setBlock(x, 63, z, 'stone')
  bot.dig = bot.placeBlock = () => { throw new Error('safety must not dig or place here') }
  bot.entity.effects = {}
  bot.consume = async () => {
    const h = bot.heldItem
    if (!h || !bot.registry.foodsByName[h.name]) throw new Error('not food')
    bot.food = Math.min(20, bot.food + bot.registry.foodsByName[h.name].foodPoints)
    bot.take(h.name, 1); bot.actions.push(['eat', h.name])
  }
  // the live bot has mineflayer-auto-eat (brain/plugins), which bans rotten flesh and throws when nothing else is there
  if (autoEat) bot.autoEat = { eat: async () => { throw new Error("No food specified and couldn't find a choice in inventory!") } }
  const sched = new Scheduler({ graceMs: 100 })
  const said = []
  const rt = safety.install({ bot, say: (t) => said.push(t), goals: bot.goals, scheduler: sched, PRIORITY, config: { calmMs: 150, scanMs: 20, eatGapMs: 0, ...config } })
  return { bot, sched, said, rt }
}


// End a test the way the bot ends a hold: healed and calm, the safety task finishes on its own (no 120 s hold left running after the test).
async function finish({ bot, sched, rt }) {
  for (const k of Object.keys(bot.entities)) delete bot.entities[k]
  bot.health = 20
  await until(() => { rt.scan(); return !sched.running }, 3000)
  rt.stop()
}

// ---------------------------------------------------------------- 3. xaero.js in a split code/runtime layout
test('nav: xaero.js loads from the code folder when api.dir is a runtime folder without it', () => {
  const nav = require('../brain/nav')
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-'))       // like Minecraft-Survival: state and logs, no code
  const logs = []
  const x = nav.loadXaero(runtimeDir, (m) => logs.push(m))
  assert.strictEqual(x, require('../xaero'), 'the code folder copy')
  assert.deepStrictEqual(logs, [], 'nothing to report')
})

test('nav: a xaero.js in the runtime folder wins; a broken one is reported, not silently skipped', () => {
  const nav = require('../brain/nav')
  const own = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-own-'))
  fs.writeFileSync(path.join(own, 'xaero.js'), 'module.exports = { runtimeCopy: true }')
  assert.strictEqual(nav.loadXaero(own).runtimeCopy, true)
  const broken = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-broken-'))
  fs.writeFileSync(path.join(broken, 'xaero.js'), 'require("./no-such-helper")')
  const logs = []
  assert.strictEqual(nav.loadXaero(broken, (m) => logs.push(m)), null)
  assert.ok(logs.length === 1 && /failed to load/.test(logs[0]), logs.join(' | '))
})

test('nav: register() with a runtime api.dir logs no "xaero.js unavailable"', () => {
  const register = require('../brain/nav')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-nav-'))
  fs.mkdirSync(path.join(dir, 'state'))
  const bot = mockBot({ pos: [0, 64, 0] })
  bot.pathfinder.movements = {}
  const logs = []
  const scheduler = new Scheduler({ stateFile: path.join(dir, 'state', 'scheduler.json') })
  const api = { bot, PRIORITY, scheduler, goals: bot.goals, ownerName: 'OGWO', dir, now: Date.now, say: () => {}, log: (tag, m) => logs.push(`${tag} ${m}`),
    statePath: (f) => path.join(dir, 'state', f), events: new EventEmitter(), stopNav: () => {}, tryGoto: async () => ({ ok: false }),
    commands: { add() { return true } } }
  let h
  try { h = register(api) } catch { /* the mock bot lacks parts of the navigator: only the xaero lookup matters here */ }
  try { h && h.stop && h.stop() } catch {}
  assert.ok(!logs.some(l => /xaero\.js (unavailable|in .* failed)/.test(l)), logs.join('\n'))
})

// ---------------------------------------------------------------- 2. the impossible recovery pause
test('health: canRegen is false at food 13 with nothing edible in the bag, true at food 18 or with food to eat', () => {
  const F = mcData.foodsByName, it = (n, c) => ({ name: n, count: c })
  assert.strictEqual(health.canRegen([], F, { food: 13 }).ok, false)
  assert.strictEqual(health.canRegen([it('spider_eye', 5)], F, { food: 13 }).ok, false, 'never-food does not count')
  const berries = health.canRegen([it('sweet_berries', 1)], F, { food: 13 })
  assert.ok(berries.ok && !berries.enough, 'some food still holds (eat it, walk to a shelter; holdMaxMs bounds it), but it is not enough')
  assert.strictEqual(health.canRegen([it('bread', 1)], F, { food: 13 }).ok, true)
  assert.strictEqual(health.canRegen([], F, { food: 18 }).ok, true)
  assert.strictEqual(health.canRegen([it('rotten_flesh', 2)], F, { food: 13 }).ok, true, 'the last resort makes it possible')
  assert.strictEqual(health.canRegen([it('rotten_flesh', 2)], F, { food: 13, hungerActive: true }).ok, false, 'not while Hunger is on')
})

test('safety: hp 5, food 13, no food: no 120 s hold, says why once, other tasks run at once', async () => {
  const { sched, said, rt } = rig()
  let ran = 0
  sched.submit({ name: 'autopilot', priority: PRIORITY.CHAT, async run() { ran++ } })
  for (let i = 0; i < 10; i++) { rt.scan(); await wait(25) }
  assert.strictEqual(ran, 1, 'the task ran without waiting out holdMaxMs (120 s)')
  assert.ok(!sched.running || sched.running.name !== 'safety', 'no safety hold')
  assert.strictEqual(said.filter(t => /not recovering by waiting/.test(t)).length, 1, said.join(' | '))
  assert.ok(!said.some(t => /Pausing my tasks/.test(t)), 'no "pausing" for a regen that cannot happen')
  rt.stop()
})

test('safety: hp 5 at food 18 (regen works) still pauses tasks as before', async () => {
  const { bot, sched, said, rt } = rig({ food: 18 })
  let ran = 0
  rt.scan()
  assert.strictEqual(sched.running && sched.running.name, 'safety')
  sched.submit({ name: 'autopilot', priority: PRIORITY.CHAT, async run() { ran++ } })
  for (let i = 0; i < 10; i++) { rt.scan(); await wait(25) }
  assert.strictEqual(ran, 0, 'held while it heals')
  assert.strictEqual(said.filter(t => /Pausing my tasks/.test(t)).length, 1)
  assert.ok(!said.some(t => /not recovering by waiting/.test(t)))
  await finish({ bot, sched, rt })
})

test('safety: hp 5, food 13 with bread: eats the bread, never the rotten flesh, and holds to heal', async () => {
  const { bot, sched, rt } = rig({ items: [['stone_sword', 1], ['bread', 3], ['rotten_flesh', 2]] })
  rt.scan()
  assert.strictEqual(sched.running && sched.running.name, 'safety')
  assert.ok(await until(() => bot.actions.some(a => a[0] === 'eat')))
  assert.ok(bot.actions.some(a => a[0] === 'eat' && a[1] === 'bread'))
  assert.ok(!bot.actions.some(a => a[0] === 'eat' && a[1] === 'rotten_flesh'))
  await finish({ bot, sched, rt })
})

test('safety: the live bag (only 2 rotten flesh, auto-eat refuses it): eats rotten flesh as the last resort, then regen can run', async () => {
  const { bot, sched, said, rt } = rig({ items: [['stone_sword', 1], ['rotten_flesh', 2]], autoEat: true })
  rt.scan()
  assert.strictEqual(sched.running && sched.running.name, 'safety', 'regen is reachable (13 + 8 >= 18): holding is worth it')
  assert.ok(await until(() => bot.food >= 18, 3000), `food ${bot.food}`)
  assert.ok(bot.actions.filter(a => a[0] === 'eat').every(a => a[1] === 'rotten_flesh'))
  assert.ok(!said.some(t => /not recovering by waiting/.test(t)))
  await finish({ bot, sched, rt })
})

test('last resort: never with other food, never at food 18+, never unhurt, never while Hunger is on', () => {
  const F = mcData.foodsByName, it = (n, c = 1) => ({ name: n, count: c })
  assert.ok(FOOD_NEVER.has('rotten_flesh') && FOOD_LAST_RESORT.has('rotten_flesh'), 'the normal choice still never picks it')
  assert.strictEqual(health.chooseFood([it('rotten_flesh', 2)], F, { food: 13, emergency: true }), null)
  assert.strictEqual(health.lastResortFood([it('rotten_flesh', 2)], F, { food: 13, emergency: true }).name, 'rotten_flesh')
  assert.strictEqual(health.lastResortFood([it('rotten_flesh', 2)], F, { food: 13, recovering: true }).name, 'rotten_flesh')
  assert.strictEqual(health.lastResortFood([it('rotten_flesh', 2), it('carrot')], F, { food: 13, emergency: true }), null, 'farm stock first')
  assert.strictEqual(health.lastResortFood([it('rotten_flesh', 2), it('golden_carrot')], F, { food: 13, emergency: true }), null, 'golden food first')
  assert.strictEqual(health.lastResortFood([it('rotten_flesh', 2)], F, { food: 18, emergency: true }), null, 'regen already works')
  assert.strictEqual(health.lastResortFood([it('rotten_flesh', 2)], F, { food: 13 }), null, 'not hurt')
  assert.strictEqual(health.lastResortFood([it('rotten_flesh', 2)], F, { food: 13, emergency: true, hungerActive: true }), null)
})

test('safety: Hunger effect on and only rotten flesh: no second one, and no futile hold', async () => {
  const { bot, sched, rt } = rig({ items: [['stone_sword', 1], ['rotten_flesh', 2]] })
  bot.entity.effects = { [mcData.effectsByName.Hunger.id]: { id: mcData.effectsByName.Hunger.id, amplifier: 0, duration: 600 } }
  let ran = 0
  sched.submit({ name: 'autopilot', priority: PRIORITY.CHAT, async run() { ran++ } })
  for (let i = 0; i < 10; i++) { rt.scan(); await wait(25) }
  assert.strictEqual(ran, 1)
  assert.ok(!bot.actions.some(a => a[0] === 'eat'))
  rt.stop()
})

test('safety: walled in, nothing to eat, nothing hostile within 16: digs out to find food instead of sitting out the 2.5 min hold', async () => {
  const { rig: crig, addMob: cmob, until: cuntil } = require('./safety.combat.helpers')
  const { bot, sched, slog, rt } = crig({ pos: [0.5, 64, 0.5], health: 6, food: 5, items: ['stone_sword', 'stone_pickaxe'] })
  bot.placeBlock = async (ref, face) => { const p = ref.position.plus(face); if (bot.blockAt(p).name !== 'air') throw new Error('not empty'); bot.setBlock(p.x, p.y, p.z, 'cobblestone'); bot.take('cobblestone', 1) }
  bot.dig = async (b) => { bot.setBlock(b.position.x, b.position.y, b.position.z, 'air') }
  bot.give('cobblestone', 24)
  cmob(bot, 7, 'zombie', 5.5, 0.5)
  try {
    assert.ok(await cuntil(() => { rt.scan(); return rt.status().entombed }, 9000), `never walled in: ${slog.join(' | ')}`)
    delete bot.entities[7]                                            // the zombie leaves
    assert.ok(await cuntil(() => { rt.scan(); return !rt.status().entombed }, 12000), `stayed walled in: ${slog.join(' | ')}`)
    assert.ok(slog.some(m => /entomb exit reason: no-regen, health 6, food 5/.test(m)), slog.join(' | '))
  } finally { rt.stop(); bot.health = 20; await cuntil(() => { rt.scan(); return !sched.running }, 4000) }
})

// ---------------------------------------------------------------- 1. event-loop stalls and listeners
function caveWithMobs(n = 46) {
  const bot = mockBot({ pos: [0, 64, 0], health: 5, food: 13 })
  bot.give('stone_sword'); bot.give('cobblestone', 290); bot.give('rotten_flesh', 2)
  for (let x = -30; x <= 30; x++) for (let z = -30; z <= 30; z++) { bot.setBlock(x, 63, z, 'stone'); bot.setBlock(x, 68, z, 'stone') }
  for (let x = -30; x <= 30; x += 3) for (let z = -30; z <= 30; z += 4) if (Math.abs(x) + Math.abs(z) > 4) { bot.setBlock(x, 64, z, 'stone'); bot.setBlock(x, 65, z, 'stone') }
  bot.dig = async () => {}
  bot.placeBlock = async (ref, face) => { const p = ref.position.plus(face); bot.setBlock(p.x, p.y, p.z, 'cobblestone') }
  bot.consume = async () => {}
  const names = ['skeleton', 'zombie', 'creeper', 'spider', 'skeleton', 'zombie']
  for (let i = 0; i < n; i++) {
    const a = i * 2.4, r = 6 + (i % 18)
    bot.entities[100 + i] = { id: 100 + i, name: names[i % names.length], type: 'hostile', position: new Vec3(Math.round(r * Math.cos(a)) + 0.5, 64, Math.round(r * Math.sin(a)) + 0.5), height: 1.95 }
  }
  return bot
}
const STALL_BUDGET_MS = 250        // measured ~10-15 ms on the dev host; a server keep-alive is lost only after ~15 s

test('stall: sealing in (sides + roof) never holds the event loop longer than the budget', async () => {
  const bot = caveWithMobs()
  const ent = makeEntomb({ bot, log() {} })
  const s = await maxStall(() => ent.seal())
  assert.ok(s.r.ok, JSON.stringify(s.r))
  assert.ok(s.worst < STALL_BUDGET_MS, `seal max sync stall ${s.worst.toFixed(1)} ms`)
  const r = await maxStall(() => ent.closeRoof())
  assert.ok(r.worst < STALL_BUDGET_MS, `roof max sync stall ${r.worst.toFixed(1)} ms`)
})

test('stall: safety scan with 46 mobs around (the live STATUS count) stays under budget', async () => {
  const bot = caveWithMobs()
  const sched = new Scheduler({ graceMs: 100 })
  const rt = safety.install({ bot, say() {}, goals: bot.goals, scheduler: sched, PRIORITY, config: { scanMs: 300, emergencyEntomb: false } })
  let worstScan = 0
  const s = await maxStall(async () => { for (let i = 0; i < 30; i++) { const t = performance.now(); rt.scan(); worstScan = Math.max(worstScan, performance.now() - t); await wait(15) } })
  await finish({ bot, sched, rt })
  assert.ok(worstScan < STALL_BUDGET_MS, `worst scan ${worstScan.toFixed(1)} ms`)
  assert.ok(s.worst < STALL_BUDGET_MS, `max loop stall ${s.worst.toFixed(1)} ms`)
})

// Full attach of every module in a child process: some modules keep timers after stop(), which would hold this test file open, and the warning
// must be read from a process that has seen nothing else.
const FULL_ATTACH = `
const fs = require('fs'), os = require('os'), path = require('path')
const { mockBot } = require('./test/mock-bot')
const attach = require('./brain')
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-listeners-'))
const bot = mockBot({ pos: [985, 34, 2557] })
bot.clickWindow = async () => {}
const dup = {}, watched = ['death', 'spawn', 'physicsTick']
const origOn = bot.on.bind(bot)
bot.on = bot.addListener = function (ev, fn) { if (watched.includes(ev) && bot.listeners(ev).includes(fn)) dup[ev] = (dup[ev] || 0) + 1; return origOn(ev, fn) }
const warnings = []
process.on('warning', (w) => { if (w.name === 'MaxListenersExceededWarning') warnings.push(w.message) })
const brain = attach({ bot, say: () => {}, goals: bot.goals, tryGoto: async () => ({ ok: false }), stopNav: () => {}, navigateRaw: () => {}, navActive: () => false,
  handleCommand: () => false, farm: { isBusy: () => false, stop() {}, harvest: async () => {} }, excavation: { isRunning: () => false, stop() {}, start: async () => {}, resume: async () => {} },
  routines: { farm: false }, saveRoutines: () => {}, dir, stateDir: path.join(dir, 'brain', 'state'), jobs: {}, stopAllLegacy: () => {} })
setTimeout(() => {
  const counts = Object.fromEntries(watched.map(e => [e, bot.listenerCount(e)]))
  const started = fs.readFileSync(path.join(dir, 'idle.log'), 'utf8').split('\\n').filter(l => / BRAIN startup took/.test(l))
  try { brain.stop() } catch {}
  process.stdout.write(JSON.stringify({ warnings, dup, counts, max: bot.getMaxListeners(), started }) + '\\n')
  process.exit(0)
}, 100)
`
test('listeners: a full brain attach adds no listener twice and prints no MaxListenersExceededWarning', () => {
  const { spawnSync } = require('child_process')
  const r = spawnSync(process.execPath, ['-e', FULL_ATTACH], { cwd: path.join(__dirname, '..'), encoding: 'utf8', timeout: 120000, env: process.env })
  const line = (r.stdout || '').trim().split('\n').pop()
  let out; try { out = JSON.parse(line) } catch { assert.fail(`child output: ${r.stdout}\n${r.stderr}`) }
  assert.deepStrictEqual(out.warnings, [], (r.stderr || '').slice(0, 2000))
  assert.strictEqual(out.max, 64)
  assert.deepStrictEqual(out.dup, {}, 'a handler was added twice')
  assert.ok(out.counts.death > 10, `the budget is needed: ${out.counts.death} distinct 'death' handlers`)
  assert.ok(out.started.length === 1 && /startup took \d+ ms \(free RAM -?\d+ MB\)/.test(out.started[0]), out.started.join('\n'))
})

test('startup: a module that blocks 1 s or more is named in idle.log with free RAM', () => {
  const attach = require('../brain')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-slow-'))
  fs.mkdirSync(path.join(dir, 'mods'))
  fs.writeFileSync(path.join(dir, 'mods', 'slowpoke.js'), 'module.exports = () => { const t = Date.now(); while (Date.now() - t < 1050) {} return { name: "slowpoke" } }')
  fs.writeFileSync(path.join(dir, 'mods', 'quick.js'), 'module.exports = () => ({ name: "quick" })')
  const bot = mockBot({ pos: [0, 64, 0] })
  const brain = attach({ bot, say: () => {}, goals: bot.goals, tryGoto: async () => ({ ok: false }), stopNav: () => {}, navigateRaw: () => {}, navActive: () => false,
    handleCommand: () => false, farm: null, excavation: null, routines: { farm: false }, saveRoutines: () => {}, dir, stateDir: path.join(dir, 'state'), jobs: {}, stopAllLegacy: () => {},
    moduleEntries: ['slowpoke', 'quick'].map(n => ({ name: n, path: path.join(dir, 'mods', n + '.js') })) })
  brain.stop()
  const log = fs.readFileSync(path.join(dir, 'idle.log'), 'utf8')
  assert.match(log, /MODULE slowpoke slow to register: \d{4,} ms \(free RAM -?\d+ MB\)/)
  assert.doesNotMatch(log, /quick slow to register/)
})
