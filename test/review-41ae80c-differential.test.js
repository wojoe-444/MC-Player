'use strict'
// Independent review of 41ae80c (inventory, crafting and recipe optimizations) against its parent main 9859252.
// Loads the pre-change modules straight from git (`git show 9859252:<path>`) and compares them with the working tree on small,
// seeded, adversarial synthetic inputs. No server, no live data. Skips when the base commit is not in the local history.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const Module = require('node:module')
const { execFileSync } = require('node:child_process')
const { Vec3 } = require('vec3')

const ROOT = path.join(__dirname, '..')
const BASE = '9859252'

function loadAt(rel) {
  let src
  try { src = execFileSync('git', ['show', `${BASE}:${rel}`], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }) } catch { return null }
  const file = path.join(ROOT, rel)   // relative requires resolve against the real directory
  const m = new Module(file + '#base', module)
  m.filename = file
  m.paths = Module._nodeModulePaths(path.dirname(file))
  m._compile(src, file)
  return m.exports
}
const skipIfNoBase = (mod) => mod ? false : `base ${BASE} not available in git history`

// small deterministic PRNG
function rng(seed) { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296 } }
const pick = (r, a) => a[Math.floor(r() * a.length)]

// ---------------------------------------------------------------- names
const oldNames = loadAt('brain/crafting/names.js')
const newNames = require('../brain/crafting/names')

test('names: resolve() matches base on adversarial plurals, long underscore names and typos', { skip: skipIfNoBase(oldNames) }, () => {
  const stems = ['glass', 'box', 'torch', 'berry', 'wolf', 'leaf', 'potato', 'hero', 'moss', 'bus', 'ies', 'ves', 'oes', 'es', 's', 'ss', 'pickaxe', 'plank', 'stair', 'knife', 'shelf', 'oak', 'a', 'y', 'f']
  const plural = (w, r) => pick(r, [w, w + 's', w + 'es', w.replace(/y$/, 'ies'), w.replace(/f$/, 'ves'), w.replace(/fe$/, 'ves'), w + 'ss'])
  const r = rng(41)
  const names = new Set()
  for (let i = 0; i < 160; i++) {
    const k = 1 + Math.floor(r() * 4)
    names.add(Array.from({ length: k }, () => plural(pick(r, stems), r)).join('_'))
  }
  // > 64 segments exercises the fallback tokenizer; exactly 64 hits its boundary
  names.add(Array.from({ length: 70 }, (_, i) => i % 2 ? 'planks' : 'oak').join('_'))
  names.add(Array.from({ length: 64 }, () => 'glass').join('_'))
  names.add(Array.from({ length: 63 }, () => 'glass').join('_'))
  const queries = ['glass', 'glasses', 'planks', 'oak planks', 'berries', 'wolves', 'knives', 'shelves', 'heroes', 'galss', 'pikaxe', 'torchs',
    'glass glass', 'oak', 'ss', 'es', 'ies', 'boxes boxes', 'leaves', 'potatoe', 'busses', 'mos', 'stairss', 'crafting tabel', 'xyzzyx']
  for (let i = 0; i < 300; i++) {
    const k = 1 + Math.floor(r() * 3)
    let q = Array.from({ length: k }, () => plural(pick(r, stems), r)).join(' ')
    if (r() < 0.3 && q.length > 3) { const j = Math.floor(r() * (q.length - 1)); q = q.slice(0, j) + q[j + 1] + q[j] + q.slice(j + 2) }
    if (r() < 0.2) q = q.slice(0, -1)
    queries.push(q)
  }
  for (const q of queries) {
    for (const fuzzy of [true, false]) {
      assert.deepEqual(newNames.resolve(names, q, { fuzzy }), oldNames.resolve(names, q, { fuzzy }), `resolve(${JSON.stringify(q)}, fuzzy=${fuzzy})`)
    }
  }
  // sameWord / lev on random short strings over a tiny alphabet (forces many s/e/i/v/y/f endings)
  const alpha = 'sefivyo'
  for (let i = 0; i < 4000; i++) {
    const w = () => Array.from({ length: Math.floor(r() * 7) }, () => alpha[Math.floor(r() * alpha.length)]).join('')
    const a = w(), b = w()
    assert.equal(newNames.sameWord(a, b), oldNames.sameWord(a, b), `sameWord(${a}, ${b})`)
    assert.equal(newNames.lev(a, b), oldNames.lev(a, b), `lev(${a}, ${b})`)
  }
})

// ---------------------------------------------------------------- planner (crafting/planner.js)
const oldPlanner = loadAt('brain/crafting/planner.js')
const newPlanner = require('../brain/crafting/planner')

// A synthetic registry with wood variants, a storage-block loop, a forbidden bucket, table recipes and a deep chain.
function synthWorld(seed) {
  const r = rng(seed)
  const names = ['oak_log', 'cherry_log', 'spruce_log', 'oak_planks', 'cherry_planks', 'spruce_planks', 'stick', 'cobblestone', 'blackstone',
    'iron_ingot', 'iron_block', 'iron_nugget', 'lava_bucket', 'bucket', 'torch', 'coal', 'charcoal', 'pickaxe_x', 'table', 'gadget', 'widget', 'gizmo']
  const items = {}, itemsByName = {}
  names.forEach((n, i) => { items[i + 1] = { id: i + 1, name: n }; itemsByName[n] = items[i + 1] })
  const id = (n) => itemsByName[n].id
  const R = (out, cnt, ins, table = false) => ({ result: { id: id(out), count: cnt }, delta: [...ins.map(([n, c]) => ({ id: id(n), count: -c })), { id: id(out), count: cnt }], requiresTable: table })
  const recs = new Map()
  const add = (rec) => { const k = rec.result.id; if (!recs.has(k)) recs.set(k, []); recs.get(k).push(rec) }
  // shuffle variant order per seed so the "first index" tie-break is exercised
  const woods = ['cherry', 'oak', 'spruce'].sort(() => r() - 0.5)
  for (const w of woods) add(R(`${w}_planks`, 4, [[`${w}_log`, 1]]))
  for (const w of woods) add(R('stick', 4, [[`${w}_planks`, 2]]))
  add(R('table', 1, [[pick(r, woods) + '_planks', 4]]))
  add(R('iron_block', 1, [['iron_ingot', 9]], true))
  add(R('iron_ingot', 9, [['iron_block', 1]]))
  add(R('iron_ingot', 1, [['iron_nugget', 9]], true))
  add(R('iron_nugget', 9, [['iron_ingot', 1]]))
  add(R('torch', 4, [['coal', 1], ['stick', 1]]))
  add(R('torch', 4, [['charcoal', 1], ['stick', 1]]))
  add(R('torch', 8, [['lava_bucket', 1], ['stick', 1]]))           // forbidden input
  add(R('bucket', 1, [['iron_ingot', 3]], true))
  for (const stone of ['blackstone', 'cobblestone'].sort(() => r() - 0.5)) add(R('pickaxe_x', 1, [[stone, 3], ['stick', 2]], true))
  add(R('gadget', 2, [['pickaxe_x', 1], ['torch', 3], ['iron_ingot', 1]], true))
  add(R('widget', 1, [['gadget', 1], ['bucket', 1]], true))
  add(R('gizmo', 3, [['widget', 1], ['table', 1], ['stick', 5]]))
  const recipesOf = (iid) => recs.get(iid) || []
  const bag = () => {
    const m = new Map()
    for (const n of names) if (r() < 0.35) m.set(id(n), Math.floor(r() * 12))
    return m
  }
  return { registry: { items, itemsByName }, recipesOf, bag, id, names, r }
}

const planView = (p, nameOf) => ({
  ok: p.ok, target: p.target, wanted: p.wanted, yield: p.yield, needsTable: p.needsTable, exhausted: p.exhausted,
  steps: p.steps.map(s => [nameOf(s.id), s.times, s.recipe.delta.map(d => `${d.id}:${d.count}`).join(',')]),
  take: [...p.take].sort(), useInv: [...p.useInv].sort(), missing: [...p.missing].sort()
})

test('planner: plan() and maxFeasible() match base on synthetic worlds (loops, forbidden inputs, chest rules, tiny budgets)', { skip: skipIfNoBase(oldPlanner) }, () => {
  let compared = 0
  for (let seed = 1; seed <= 120; seed++) {
    const W = synthWorld(seed)
    const nameOf = (i) => W.registry.items[i].name
    for (let k = 0; k < 6; k++) {
      const inv = W.bag(), chests = W.bag()
      const banned = new Set([W.id(pick(W.r, W.names)), W.id(pick(W.r, W.names))])
      const target = W.id(pick(W.r, ['gizmo', 'widget', 'gadget', 'torch', 'stick', 'bucket', 'iron_ingot', 'iron_block', 'pickaxe_x', 'table']))
      const args = {
        registry: W.registry, recipesOf: W.recipesOf, target, inventory: inv, chests,
        chestAllowed: W.r() < 0.5 ? (i) => !banned.has(i) : undefined,
        budget: pick(W.r, [undefined, 1, 2, 3, 5, 9, 40]),
        maxDepth: pick(W.r, [undefined, 1, 2, 3, 4, 5])
      }
      const count = 1 + Math.floor(W.r() * 20)
      const invSnap = JSON.stringify([...inv]), chestSnap = JSON.stringify([...chests])
      const a = oldPlanner.plan({ ...args, count }), b = newPlanner.plan({ ...args, count })
      assert.deepEqual(planView(b, nameOf), planView(a, nameOf), `seed ${seed}.${k} plan ${nameOf(target)} x${count}`)
      assert.equal(JSON.stringify([...inv]), invSnap, 'caller inventory map untouched')
      assert.equal(JSON.stringify([...chests]), chestSnap, 'caller chest map untouched')
      assert.equal(newPlanner.maxFeasible(args, 40), oldPlanner.maxFeasible(args, 40), `seed ${seed}.${k} maxFeasible ${nameOf(target)}`)
      compared++
    }
  }
  assert.equal(compared, 720)
})

// ---------------------------------------------------------------- craftplan (skillcontract/craftplan.js)
const oldCraftplan = loadAt('brain/skillcontract/craftplan.js')
const newCraftplan = require('../brain/skillcontract/craftplan')

test('craftplan: planCraft() matches base on random recipe graphs with loops, shared ingredients and budget overflow', { skip: skipIfNoBase(oldCraftplan) }, () => {
  let unknowns = 0, fails = 0, oks = 0
  for (let seed = 1; seed <= 400; seed++) {
    const r = rng(seed * 7919)
    const N = 6 + Math.floor(r() * 10)
    const nm = Array.from({ length: N }, (_, i) => (i % 5 === 0 ? 'oak_' : i % 7 === 0 ? 'birch_log_' : '') + 'it' + i + (i % 4 === 0 ? '_log' : ''))
    const book = new Map()
    for (let i = 0; i < N; i++) {
      if (r() < 0.25) continue // raw
      const nr = 1 + Math.floor(r() * 3)
      const list = []
      for (let j = 0; j < nr; j++) {
        const ni = 1 + Math.floor(r() * 3)
        // allow back edges (loops) and self references on purpose
        const ingredients = Array.from({ length: ni }, () => ({ name: nm[Math.floor(r() * N)], count: 1 + Math.floor(r() * 3) }))
        list.push({ result: { count: 1 + Math.floor(r() * 4) }, ingredients, requiresTable: r() < 0.3 })
      }
      book.set(nm[i], list)
    }
    // a wide fan-out item to push the node budget past MAX_NODES on some seeds
    if (seed % 5 === 0) {
      book.set('wide', Array.from({ length: 12 }, () => ({ result: { count: 1 }, ingredients: nm.slice(0, 6).map(n => ({ name: n, count: 7 })), requiresTable: false })))
      nm.push('wide')
    }
    if (!book.has('crafting_table') && r() < 0.6) book.set('crafting_table', [{ result: { count: 1 }, ingredients: [{ name: nm[0], count: 4 }], requiresTable: false }])
    const recipesOf = (n) => book.get(n) || []
    for (let k = 0; k < 4; k++) {
      const have = {}
      for (const n of nm) if (r() < 0.4) have[n] = Math.floor(r() * 9)
      const item = nm[Math.floor(r() * nm.length)]
      const o = { item, count: 1 + Math.floor(r() * 6), have, recipesOf, tableOk: r() < 0.5, allowTable: r() < 0.8 }
      const snap = JSON.stringify(have)
      const a = oldCraftplan.planCraft(o), b = newCraftplan.planCraft(o)
      assert.deepEqual(b, a, `seed ${seed}.${k} ${item}`)
      assert.equal(JSON.stringify(have), snap, 'have untouched')
      if (a.unknown) unknowns++; else if (a.ok) oks++; else fails++
    }
  }
  // the generator must actually reach all three outcomes, or the comparison proves little
  assert.ok(unknowns > 0 && fails > 0 && oks > 0, `outcomes ok=${oks} fail=${fails} unknown=${unknowns}`)
})

// ---------------------------------------------------------------- chests (crafting/chests.js)
const oldChests = loadAt('brain/crafting/chests.js')
const newChests = require('../brain/crafting/chests')

function chestFixture(seed) {
  const r = rng(seed)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'review41ae-'))
  const itemNames = ['cobblestone', 'oak_log', 'coal', 'iron_ingot', 'lava_bucket', 'stick', 'raw_iron']
  const idx = {}
  for (let i = 0; i < 14; i++) {
    const x = Math.floor(r() * 6) - 3, y = 64 + Math.floor(r() * 2), z = Math.floor(r() * 6) - 3
    const items = {}
    for (const n of itemNames) if (r() < 0.4) items[n] = 1 + Math.floor(r() * 20)
    idx[`${x},${y},${z}`] = r() < 0.1 ? { error: 'x' } : { items, at: Math.floor(r() * 10) }
    if (r() < 0.25) idx[`${x + 1},${y},${z}`] = { items: { ...items }, at: 1 }   // double-chest twin
  }
  fs.writeFileSync(path.join(dir, 'chest-index.json'), JSON.stringify(idx))
  const overlay = {}
  if (r() < 0.5) { const k = Object.keys(idx)[0]; overlay[k] = { gone: true } }
  if (r() < 0.5) overlay['0,64,0'] = { items: { coal: 5, stick: 3 }, at: 99 }
  const overlayFile = path.join(dir, 'overlay.json')
  fs.writeFileSync(overlayFile, JSON.stringify(overlay))
  const furnaceConfig = { stations: [{ units: [{ fuel: [0, 64, 1], input: [1, 64, 1], output: [-2, 65, 0] }, { fuel: [1, 64, 2] }] }] }
  const reservedSet = new Set(['2,64,2', '-1,65,-1'])
  const rules = { neverTakeItems: ['lava_bucket'], furnaceChestRules: { fuel: ['coal'], input: 'all', output: ['raw_iron', 'stick'] }, reserved: () => reservedSet }
  return { dir, overlayFile, furnaceConfig, rules, r, itemNames }
}
const reg = (() => {
  const names = ['cobblestone', 'oak_log', 'coal', 'iron_ingot', 'lava_bucket', 'stick', 'raw_iron']
  const items = {}, itemsByName = {}
  names.forEach((n, i) => { items[i + 1] = { id: i + 1, name: n }; itemsByName[n] = items[i + 1] })
  return { items, itemsByName }
})()
const routeView = (route) => route.map(s => [s.key, [...s.take].sort()])

test('chests: entries(), totals(), allowed() and the picked chest set match base', { skip: skipIfNoBase(oldChests) }, () => {
  for (let seed = 1; seed <= 150; seed++) {
    const F = chestFixture(seed)
    try {
      const a = oldChests.create({ dir: F.dir, overlayFile: F.overlayFile, furnaceConfig: F.furnaceConfig, rules: F.rules })
      const b = newChests.create({ dir: F.dir, overlayFile: F.overlayFile, furnaceConfig: F.furnaceConfig, rules: F.rules })
      const ea = a.entries(), eb = b.entries()
      assert.deepEqual(eb.map(e => e.key), ea.map(e => e.key), `seed ${seed} entries`)
      const skip = new Set(ea.length ? [ea[0].key] : [])
      assert.deepEqual([...b.totals(eb, reg, skip)].sort(), [...a.totals(ea, reg, skip)].sort(), `seed ${seed} totals`)
      for (let x = -4; x <= 4; x++) for (let z = -4; z <= 4; z++) for (const y of [64, 65]) {
        const p = new Vec3(x, y, z)
        assert.equal(b.roleOf(p), a.roleOf(p), `seed ${seed} roleOf ${p}`)
        for (const n of F.itemNames) assert.equal(b.allowed(p, n), a.allowed(p, n), `seed ${seed} allowed ${p} ${n}`)
      }
      const take = new Map()
      for (let i = 1; i <= 7; i++) if (F.r() < 0.6) take.set(i, Math.floor(F.r() * 30))
      const from = new Vec3(Math.floor(F.r() * 8) - 4, 64, Math.floor(F.r() * 8) - 4)
      const ra = a.assign(ea, reg, take, from), rb = b.assign(eb, reg, take, from)
      assert.deepEqual(routeView(rb), routeView(ra), `seed ${seed} assign order`)
    } finally { fs.rmSync(F.dir, { recursive: true, force: true }) }
  }
})

test('chests: assign() walk order matches base on exact distance ties', { skip: skipIfNoBase(oldChests) }, () => {
  // Base re-sorted the remaining chests on every hop, so a tie was broken by the previous hop's distance order.
  // Construct: from F, B is nearest; then A and C are both 3 from B, A was picked first
  // (largest cover) but C was nearer to F.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'review41ae-tie-'))
  try {
    fs.writeFileSync(path.join(dir, 'chest-index.json'), JSON.stringify({
      '1,64,3': { items: { cobblestone: 30 }, at: 1 },   // A: biggest cover, picked first
      '1,64,0': { items: { coal: 20 }, at: 1 },          // B: nearest to F
      '1,64,-3': { items: { stick: 10 }, at: 1 }         // C
    }))
    const make = (mod) => mod.create({ dir, furnaceConfig: {}, rules: { reserved: () => new Set() } })
    const a = make(oldChests), b = make(newChests)
    const take = new Map([[1, 30], [3, 20], [6, 10]])
    const from = new Vec3(0, 64, -1)
    const ka = a.assign(a.entries(), reg, take, from).map(s => s.key)
    const kb = b.assign(b.entries(), reg, take, from).map(s => s.key)
    assert.deepEqual(ka, ['1,64,0', '1,64,-3', '1,64,3'])
    assert.deepEqual(kb, ka)
    const len = (keys) => { let at = from, d = 0; for (const k of keys) { const [x, y, z] = k.split(',').map(Number); const p = new Vec3(x, y, z); d += at.distanceTo(p); at = p } return d }
    assert.equal(len(ka).toFixed(9), len(kb).toFixed(9))
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

// ---------------------------------------------------------------- mining tools (mining/tools.js)
const oldTools = loadAt('brain/mining/tools.js')
const makeToolsNew = require('../brain/mining/tools')
const { cfg: oreCfg } = require('../brain/mining/ores')

test('tools: choose(), canHarvest(), shortage() match base on random bags (worn tools, ties, throwing digTime)', { skip: skipIfNoBase(oldTools) }, () => {
  const tiers = ['wooden', 'stone', 'iron', 'golden', 'diamond', 'netherite']
  const kinds = ['pickaxe', 'shovel', 'axe']
  const items = {}, maxDur = { wooden: 59, stone: 131, iron: 250, golden: 32, diamond: 1561, netherite: 2031 }
  let id = 1
  const byName = {}
  for (const t of tiers) for (const k of kinds) { items[id] = { id, name: `${t}_${k}`, maxDurability: maxDur[t] }; byName[`${t}_${k}`] = id; id++ }
  items[id] = { id, name: 'dirt' }; byName.dirt = id
  const oreBlocks = []
  for (const k in oreCfg.ores) for (const b of oreCfg.ores[k].blocks) oreBlocks.push(b)
  const blockNames = ['stone', 'dirt', 'gravel', 'sand', 'deepslate', ...oreBlocks]
  const r = rng(99)
  for (let i = 0; i < 1500; i++) {
    const inv = []
    const n = Math.floor(r() * 6)
    for (let j = 0; j < n; j++) {
      const name = `${pick(r, tiers)}_${pick(r, kinds)}`
      const t = byName[name]
      const max = items[t].maxDurability
      const used = pick(r, [0, max - 2, max - 3, max - 25, max - 26, Math.floor(r() * max), 10])
      inv.push({ name, type: t, durabilityUsed: Math.max(0, used), count: 1 })
    }
    const bot = { registry: { items }, inventory: { items: () => inv.slice() } }
    const limits = pick(r, [{}, { minOreUses: 10, minPickUses: 30 }, { minOreUses: 200, minPickUses: 500 }])
    const A = oldTools({ bot, limits }), B = makeToolsNew({ bot, limits })
    const mode = i % 3   // 0: normal digTime, 1: throws, 2: ties
    const bName = pick(r, blockNames)
    const blk = { name: bName, digTime: (type) => { if (mode === 1) throw new Error('no'); if (mode === 2) return 7; return 1000 / ((type * 37) % 11 + 1) } }
    const ca = A.choose(blk), cb = B.choose(blk)
    assert.equal(cb, ca, `bag ${i} choose ${bName}: ${inv.map(x => x.name + '/' + x.durabilityUsed).join(' ')}`)
    assert.equal(B.canHarvest(blk), A.canHarvest(blk), `bag ${i} canHarvest`)
    for (const k in oreCfg.ores) assert.deepEqual(B.shortage(oreCfg.ores[k]), A.shortage(oreCfg.ores[k]), `bag ${i} shortage ${k}`)
  }
})

test('tools: choose() on an ore when every digTime is NaN: base threw, new returns the first lowest-tier pickaxe (documented divergence)', { skip: skipIfNoBase(oldTools) }, () => {
  const items = { 1: { id: 1, name: 'stone_pickaxe', maxDurability: 131 }, 2: { id: 2, name: 'iron_pickaxe', maxDurability: 250 } }
  const inv = [{ name: 'iron_pickaxe', type: 2, durabilityUsed: 0 }, { name: 'stone_pickaxe', type: 1, durabilityUsed: 0 }]
  const bot = { registry: { items }, inventory: { items: () => inv } }
  const blk = { name: 'iron_ore', digTime: () => NaN }
  assert.throws(() => oldTools({ bot, limits: {} }).choose(blk), TypeError)
  assert.equal(makeToolsNew({ bot, limits: {} }).choose(blk), inv[1])
})

// ---------------------------------------------------------------- discard (autopilot/discard.js S.junk)
const oldDiscard = loadAt('brain/autopilot/discard.js')
const newDiscard = require('../brain/autopilot/discard')

test('discard: S.junk() matches base on random bags of tools and potatoes', { skip: skipIfNoBase(oldDiscard) }, () => {
  const names = []
  for (const t of ['wooden', 'stone', 'iron', 'golden', 'diamond', 'netherite']) for (const k of ['pickaxe', 'axe', 'shovel', 'sword', 'hoe']) names.push(`${t}_${k}`)
  names.push('poisonous_potato', 'potato', 'stone', 'wooden_door', 'stone_axe_head', 'pickaxe', 'axe')
  const r = rng(5)
  const mk = (mod, inv) => {
    const S = { bot: { inventory: { items: () => inv } }, goals: {}, v: (x, y, z) => new Vec3(x, y, z) }
    const G = { state: {}, note: () => {} }
    try { mod(G, S, {}, {}, () => {}) } catch { /* only S.junk is compared */ }
    return S.junk
  }
  for (let i = 0; i < 2000; i++) {
    const inv = Array.from({ length: Math.floor(r() * 8) }, (_, j) => ({ name: pick(r, names), count: 1, slot: j }))
    const ja = mk(oldDiscard, inv), jb = mk(newDiscard, inv)
    assert.ok(ja && jb, 'S.junk installed')
    assert.deepEqual(jb().map(x => x.slot), ja().map(x => x.slot), `bag ${i}: ${inv.map(x => x.name).join(' ')}`)
  }
})
