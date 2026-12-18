// brain/behavior startup cost and parity. The stock mineflayer-statemachine barrel loaded 367 modules synchronously inside register(api)
// and stalled spawn into a LAN disconnect (write ECONNRESET). brain/behavior now uses a Node-only port (brain/behavior/statemachine.js),
// loaded lazily in build(). These tests hold three things:
//   1. a fresh process loads 2 modules in register() and under 30 in total, none from the statemachine package or vendor/;
//   2. the port behaves like the stock classes (seeded differential fuzz over hooks, triggers, nesting, exits, events);
//   3. brain/behavior writes the same behavior-tree.json with either implementation, through steps, site-work phases, idle, a role
//      rebuild and stop(), and leaves no timer behind.
// Parts 2 and 3 need the stock library in vendor/node_modules (npm ci in vendor/); they skip, saying so, when it is missing.
const test = require('node:test')
const assert = require('node:assert/strict')
const { compileFunction } = require('node:vm')
const { EventEmitter } = require('node:events')
const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.join(__dirname, '..')
const BRAIN = path.join(ROOT, 'brain')
const STOCK_DIR = path.join(ROOT, 'vendor', 'node_modules', 'mineflayer-statemachine')
const local = require('../brain/behavior/statemachine')
let stock = null
try { stock = require(STOCK_DIR) } catch {}
const needStock = stock ? false : 'stock mineflayer-statemachine missing in vendor/node_modules (run npm ci in vendor/)'

test('a fresh process loads 2 modules in register() and none from the statemachine package', (t) => {
  const script = `
    const path = require('path'), os = require('os'), fs = require('fs'), { performance } = require('perf_hooks')
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'behavior-startup-'))
    const keys = () => Object.keys(require.cache)
    const steps = ['wood', 'site-work', 'home'].map(id => ({ id }))
    const api = { bot: { username: 'probe', _ap: { G: { steps, role: 'hillclimber', lastStep: null } } }, log() {}, statePath: f => path.join(dir, f) }
    const k0 = new Set(keys()), t0 = performance.now()
    const handle = require(${JSON.stringify(path.join(BRAIN, 'behavior', 'index.js'))})(api)
    const t1 = performance.now(), k1 = keys()
    const realTimeout = global.setTimeout
    global.setTimeout = fn => { fn(); return 0 }               // run the 3 s initial build now
    handle.start()
    global.setTimeout = realTimeout
    const t2 = performance.now(), k2 = keys()
    const built = handle.status().builtFor
    handle.stop()
    realTimeout(() => { fs.rmSync(dir, { recursive: true, force: true })
      console.log(JSON.stringify({ register: k1.filter(k => !k0.has(k)), total: k2.filter(k => !k0.has(k)), registerMs: t1 - t0, buildMs: t2 - t1, built })) }, 50)`
  const run = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', timeout: 60000 })
  assert.equal(run.status, 0, run.stderr)
  const r = JSON.parse(run.stdout.trim().split('\n').pop())
  t.diagnostic(`register ${r.registerMs.toFixed(1)} ms, ${r.register.length} modules; build ${r.buildMs.toFixed(1)} ms; total ${r.total.length} modules`)
  assert.equal(r.built, 'hillclimber:wood,site-work,home', 'the probe really built the machine')
  assert.deepEqual(r.register.map(f => path.relative(BRAIN, f).split(path.sep).join('/')).sort(), ['behavior/index.js', 'behavior/meta.json'])
  assert.ok(r.total.length < 30, `build loaded ${r.total.length} modules (the stock barrel is 367): ${r.total.slice(0, 8).join(', ')}`)
  for (const f of r.total) assert.doesNotMatch(f, /mineflayer-statemachine|vendor[\\/]node_modules/, f)
})

// ---- 2. differential fuzz: the port against the stock classes ----
function rng(seed) {
  return () => { seed |= 0; seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296 }
}
function fuzzRun(SM, seed, ticks) {
  const r = rng(seed), trace = []
  const leaf = (name) => ({ stateName: name, active: false, onStateEntered() { trace.push('enter ' + name) }, onStateExited() { trace.push('exit ' + name) },
    ...(r() < 0.5 ? { update() { trace.push('update ' + name) } } : {}) })
  const link = (parent, child, i) => new SM.StateTransition({ parent, child, name: r() < 0.3 ? undefined : 't' + i,
    shouldTransition: r() < 0.1 ? undefined : () => { const go = r() < 0.25; trace.push(`check t${i} ${go}`); return go },
    onTransition: r() < 0.3 ? undefined : () => trace.push('onTransition t' + i) })
  let n = 0, ti = 0
  const all = []
  function machine(depth) {
    const states = Array.from({ length: 2 + Math.floor(r() * 3) }, () => depth < 2 && r() < 0.3 ? machine(depth + 1) : leaf('s' + n++))
    const ts = []
    for (let i = 0; i < states.length * 2; i++) ts.push(link(states[Math.floor(r() * states.length)], states[Math.floor(r() * states.length)], ti++))
    const exit = r() < 0.4 ? states[Math.floor(r() * states.length)] : undefined
    const m = new SM.NestedStateMachine(ts, states[0], exit)
    m.stateName = 'm' + n++
    m.on('stateChanged', () => trace.push('changed ' + m.stateName))
    all.push(m)
    return m
  }
  const root = machine(0)
  const tick = new EventEmitter()
  const bsm = new SM.BotStateMachine(tick, root)
  bsm.on('stateChanged', () => trace.push('bsm changed'))
  const names = (xs) => xs.map(s => s.stateName)
  trace.push(JSON.stringify({ states: names(bsm.states), transitions: bsm.transitions.map(t => t.name), nested: bsm.nestedStateMachines.map(m => [m.stateName, m.depth, names(m.states)]) }))
  for (let i = 0; i < ticks; i++) {
    if (r() < 0.3) { const t = bsm.transitions[Math.floor(r() * bsm.transitions.length)]; t.trigger(); trace.push(`trigger ${t.name} -> ${t.isTriggered()}`) }
    tick.emit('physicTick')
    trace.push(JSON.stringify(all.map(m => [m.stateName, m.active, m.activeState?.stateName, m.isFinished()])), JSON.stringify(bsm.states.map(s => s.active)))
  }
  root.onStateExited(); root.onStateExited()
  trace.push(JSON.stringify(all.map(m => [m.activeState?.stateName, m.isFinished()])))
  return trace
}

test('the port matches stock mineflayer-statemachine over 300 seeded random machines', { skip: needStock }, () => {
  for (let seed = 1; seed <= 300; seed++) {
    const want = fuzzRun(stock, seed, 80), got = fuzzRun(local, seed, 80)
    assert.ok(want.length > 80, 'the fuzz exercised the machine')
    assert.deepEqual(got, want, 'seed ' + seed)
  }
})

// ---- 3. end-to-end: brain/behavior writes the same behavior-tree.json with either implementation ----
function load(file, imports, globals) {
  const mod = { exports: {} }
  const req = id => { if (id in imports) return imports[id]; if (/^\.\.?\//.test(id)) throw new Error('unexpected relative require ' + id); return require(id) }
  compileFunction(fs.readFileSync(file, 'utf8'), ['module', 'exports', '__dirname', 'require', ...Object.keys(globals)])(
    mod, mod.exports, path.dirname(file), req, ...Object.values(globals))
  return mod.exports
}
function clock() {
  const live = new Map()
  let id = 0
  const add = (fn, ms) => { live.set(++id, { fn, ms }); return id }
  return { live, timers: { setTimeout: add, setInterval: add, clearTimeout: h => live.delete(h), clearInterval: h => live.delete(h) },
    fire(ms) { for (const [h, t] of [...live]) if (t.ms === ms && live.has(h)) { if (ms === 3000) live.delete(h); t.fn() } } }
}
function harness(SM, label) {
  const writes = [], logs = [], idx = clock(), viewClock = clock()
  const fakeFs = { promises: { async mkdir() {}, async writeFile(tmp, json) { writes.push(JSON.parse(json)) }, async rename() {}, async unlink() {} } }
  const view = load(path.join(BRAIN, 'behavior-view.js'), { fs: fakeFs }, { setInterval: viewClock.timers.setInterval, clearInterval: viewClock.timers.clearInterval })
  const register = load(path.join(BRAIN, 'behavior', 'index.js'), { './statemachine': SM, '../behavior-view': view, './meta.json': {} }, idx.timers)
  const G = { role: 'hillclimber', steps: ['wood', 'stone', 'site-work', 'home', 'fish'].map(id => ({ id })), roleSteps: null, lastStep: null, sitePhase: null }
  const api = { bot: { username: 'OzoGo444', _ap: { G } }, log: (m, s) => logs.push(m + ': ' + s), statePath: f => '/state/' + f }
  const handle = register(api)
  return { label, G, handle, idx, viewClock, logs,
    async snap() {
      await new Promise(r => setImmediate(r)); await new Promise(r => setImmediate(r))
      const doc = writes.at(-1)
      return doc && { ...doc, updatedAt: '-', history: doc.history.map(h => ({ ...h, at: '-' })) }
    },
    tick(n = 3) { for (let i = 0; i < n; i++) idx.fire(250) } }
}

test('brain/behavior writes identical behavior-tree.json with the port and with stock, and stop() leaves nothing running', { skip: needStock }, async () => {
  const runs = [harness(stock, 'stock'), harness(local, 'port')]
  const all = async (fn) => { for (const h of runs) await fn(h) }
  const same = async (what) => {
    const [want, got] = [await runs[0].snap(), await runs[1].snap()]
    assert.ok(want, what + ': stock wrote a snapshot')
    assert.deepEqual(got, want, what)
    return got
  }
  await all(h => h.handle.start())
  await all(h => h.idx.fire(3000))
  let doc = await same('initial build')
  assert.deepEqual(doc.active, ['deciding'])
  assert.equal(doc.machine, 'OzoGo444 (hillclimber)')
  assert.ok(doc.nodes.some(n => n.id === 'site work/stock up' && n.parent === 'site work' && n.entry), 'nested phases are in the graph')
  const step = async (id, phase, n = 3) => { await all(h => { h.G.lastStep = id; if (phase !== undefined) h.G.sitePhase = phase; h.tick(n) }); return same(`step ${id} ${phase || ''}`) }
  assert.deepEqual((await step('wood')).active, ['wood'])
  assert.deepEqual((await step('stone')).active, ['stone'])
  const phases = { stock: 'stock up', enter: 'in through the gate', fell: 'fell trees', replant: 'replant', cleanup: 'clear leftovers', leave: 'out through the gate', store: 'store output' }
  for (const [k, l] of Object.entries(phases)) assert.deepEqual((await step('site-work', k)).active, ['site work', 'site work/' + l])
  assert.deepEqual((await step('site-work', 'fell')).active, ['site work', 'site work/fell trees'], 'phases can go back')
  assert.deepEqual((await step('home')).active, ['home'], 'a role step named home is its own state')
  assert.deepEqual((await step('explore')).active, ['idle at home'], 'explore (no state of its own) idles at home')
  assert.deepEqual((await step('home')).active, ['idle at home'], 'home keeps the idle state')
  assert.deepEqual((await step('fish')).active, ['fish'])
  assert.deepEqual((await step('site-work', 'store', 2)).active, ['site work', 'site work/stock up'], 're-entering site work starts at its entry phase')
  await all(h => h.tick(1))
  assert.deepEqual((await same('phase after re-entry')).active, ['site work', 'site work/store output'])
  await all(h => h.viewClock.fire(5000))
  doc = await same('heartbeat')
  assert.ok(doc.history.length >= 15, 'history recorded the walk')
  // role change: the 30 s rebuild replaces the machine and its view
  await all(h => { h.G.role = 'miner'; h.G.roleSteps = new Set(['stone', 'home']); h.G.lastStep = 'stone'; h.idx.fire(30000) })
  doc = await same('rebuilt for the miner role')
  assert.equal(doc.machine, 'OzoGo444 (miner)')
  assert.deepEqual(doc.nodes.map(n => n.id), ['deciding', 'stone', 'home', 'idle at home'])
  assert.deepEqual((await step('stone')).active, ['stone'])
  for (const h of runs) {
    assert.equal(h.viewClock.live.size, 1, h.label + ': the old view stopped on rebuild')
    assert.deepEqual(h.logs, runs[0].logs)
  }
  assert.deepEqual(runs[0].logs, ['behavior: machine built: 5 steps (hillclimber)', 'behavior: machine built: 2 steps (miner)'])
  await all(h => h.handle.stop())
  for (const h of runs) {
    assert.equal(h.idx.live.size, 0, h.label + ': start/rebuild/tick timers cleared')
    assert.equal(h.viewClock.live.size, 0, h.label + ': view heartbeat cleared')
    assert.deepEqual(h.handle.status(), { builtFor: null })
  }
})

test('behavior-view sees the same nesting by shape as instanceof did with the stock classes', { skip: needStock }, () => {
  const S = (n) => ({ stateName: n })
  const a = S('a'), b = S('b'), inner = new stock.NestedStateMachine([new stock.StateTransition({ parent: a, child: b })], a)
  const root = new stock.NestedStateMachine([new stock.StateTransition({ parent: S('hub'), child: inner }), new stock.StateTransition({ parent: inner, child: S('x') })], S('hub'))
  const bsm = new stock.BotStateMachine(new EventEmitter(), root)
  const shaped = (s) => s != null && Array.isArray(s.states) && Array.isArray(s.transitions)
  for (const s of [root, ...bsm.states]) assert.equal(shaped(s), s instanceof stock.NestedStateMachine, s.stateName)
  assert.match(fs.readFileSync(path.join(BRAIN, 'behavior-view.js'), 'utf8'), /const isNested = \(s\) => s != null && Array\.isArray\(s\.states\) && Array\.isArray\(s\.transitions\)/)
})
