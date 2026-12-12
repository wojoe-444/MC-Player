'use strict'
// Synthetic checks for the solo project field diagnostics (tools/offline/lib/project-field.js, #456).
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), crypto = require('node:crypto')
const F = require('../tools/offline/lib/project-field')
const PT = require('../tools/offline/lib/project-trial')

const t0 = 1797060840000
const iso = t => new Date(t).toISOString()
const line = (t, op, x, y, z, block) => JSON.stringify([t0 + t, op, x, y, z, block, 'OzoOffline', 'secret-space', 'autopilot'])
const mine = PT.scenario('mining-base', 'restart').projectTrial
function worldWith(root, changes) {
  const map = new Map(PT.cells(root).map(([x,y,z,b]) => [[x,y,z].join(), b]))
  for (const [p, b] of changes) map.set(p.join(), b)
  return (x,y,z) => 'minecraft:' + (map.get([x,y,z].join()) || (y === 63 ? 'grass_block' : 'air'))
}
function deepFreeze(o) { if (o && typeof o === 'object') { Object.freeze(o); for (const v of Object.values(o)) deepFreeze(v) } return o }

// The mining-base field run, rebuilt with invented but shaped values. Private-looking strings are planted to prove they never leave.
function fieldInput(extra = {}) {
  const ledger = [line(18300,'p',2,64,3,'torch'), line(19000,'p',1,66,3,'oak_planks'), line(23400,'d',2,66,4,'stone'),
    line(24000,'d',-5,59,3,'stone'), line(81400,'p',-28,64,3,'chest'), line(90000,'p',900,64,900,'torch')].join('\n')
  return {
    trial: mine, t0, expected: PT.cells('mining-base'),
    at: worldWith('mining-base', [[[2,64,3],'torch'], [[1,64,2],'air'], [[1,66,1],'air'], [[0,64,1],'glass']]),
    chests: [{ pos: [-28,64,3], items: { 'minecraft:raw_iron': 0 } }],
    ledger: F.parseLedger(ledger),
    steps: [{ t: t0 + 18000, step: 'project-solo', prev: null }, { t: t0 + 22000, step: 'stone', prev: 'restock' }, { t: t0 + 81200, step: 'storage', prev: 'scout' }],
    safety: F.parseSafety(`${iso(t0 + 18300)} light: torch at 2,64,3\n${iso(t0 + 20000)} creeper strike #1 at C:/Users/someone/secret\n`),
    journal: F.parseJournal([[
      JSON.stringify({ at: iso(t0 + 19000), k: 'result', step: 'project-solo', out: 'ok', why: 'placed oak_planks at (1, 66, 3)' }),
      JSON.stringify({ at: iso(t0 + 60000), k: 'result', step: 'project-solo', out: 'fail', why: 'project: occupied cell (2, 64, 3)' }),
      JSON.stringify({ at: iso(t0 + 61000), k: 'result', step: 'project-solo', out: 'fail', why: 'project: Walter said something private' }),
      JSON.stringify({ at: iso(t0 + 62000), k: 'chat', text: 'private chat line' })].join('\n')]),
    brains: F.parseBrains(`SUPERVISOR started join.js pid 27460 at ${iso(t0 - 2100)}\nSTATE login\nSUPERVISOR started join.js pid 8260 at ${iso(t0 + 12200)}\n`),
    lifecycle: [{ id: 'ozo', at: t0 - 2100, event: 'start', pid: 2128, t: -2.1 },
      { id: 'ozo', at: t0 + 12300, event: 'restart-requested', pid: 26052, from: 2128, why: 'partial canopy, walls unfinished', t: 12.3 }],
    checkpoint: { world: 'offline:planted-world-id', player: 'solo', pid: 8260, savedAt: t0 + 60000,
      graph: { projects: { 'mining-base': { status: 'active' } } }, progress: { 'mining-base': { pct: 4.2 } },
      lastStates: { 'mining-base': { state: 'building', why: 'planted free text' } }, receipt: null },
    data: { interrupt: { t: 12183, pid: 27460, progress: { 'mining-base': { pct: 0 } } }, observations: [], maxUseMs: 0 },
    stats: { 'minecraft:used': { 'minecraft:oak_planks': 1, 'minecraft:chest': 1, 'minecraft:torch': 2 }, 'minecraft:mined': { 'minecraft:stone': 3 } },
    samples: [{ t: 1, pos: [-30.5,64,.5], inv: { oak_log: 4 } }, { t: 899, pos: [-28.5,64,4.5], inv: { cobblestone: 22, raw_iron: 1 } }],
    ...extra
  }
}

test('keeps the actual obstruction, protected cells, deficits, mining step, lifecycle and use, each with its basis', () => {
  const input = deepFreeze(fieldInput())
  const d = F.diagnose(input)
  assert.deepEqual(d.gaps, [])
  const torch = d.cells.list.items.find(c => c.pos.join() === '2,64,3')
  assert.equal(torch.found, 'torch')
  assert.equal(torch.kind, 'obstruction')
  assert.equal(torch.basis, 'world')
  assert.equal(torch.cause.placedByBot, true)
  assert.equal(torch.cause.basis, 'ledger')
  // The step is only what was running at the time; the source comes from the bot's own safety log.
  assert.equal(torch.cause.step, 'project-solo')
  assert.equal(torch.cause.stepBasis, 'timing')
  assert.deepEqual(torch.cause.source, { kind: 'automatic-lighting', atS: 18.3, basis: 'bot-log' })
  assert.equal(d.cells.list.items.find(c => c.pos.join() === '0,64,1').kind, 'wrong-material')
  assert.equal(d.cells.byKind.missing, 2)

  const storage = d.protected.find(c => c.role === 'storage')
  assert.deepEqual([storage.found, storage.intact, storage.basis], ['air', false, 'world'])
  const backing = d.protected.find(c => c.pos.join() === '2,66,4')
  assert.equal(backing.dug.step, 'stone')
  assert.equal(backing.dug.stepBasis, 'timing')
  assert.equal(d.protected.some(c => /bed|door|bricks/.test(c.expected)), false)

  // Placement counts (server) and locations (ledger) are separate answers.
  assert.equal(d.placements.counts.chest, 1)
  assert.equal(d.placements.countsBasis, 'server')
  assert.equal(d.placements.locations['chest:elsewhere'], 1)
  assert.equal(d.placements.locationsBasis, 'ledger')
  assert.equal(d.placements.ledgerComplete, true)
  const chest = d.chests.items[0]
  assert.deepEqual([chest.designated, chest.placedByBot, chest.step, chest.basis], [false, true, 'storage', 'world'])
  assert.deepEqual(chest.items, { raw_iron: 0 })
  assert.equal(d.use.storage.designatedChest, false)

  const short = Object.fromEntries(d.items.items.map(r => [r.item, r]))
  assert.equal(short.chest.deficit, 1)
  assert.equal(short.oak_planks.required, 1 + 8)
  assert.equal(short.cobblestone.deficit, 0)
  assert.equal(d.items.occupiedCells, 2)

  assert.equal(d.mining.outOfScope, 2)
  assert.deepEqual(d.mining.byStep, { stone: 2 })
  assert.equal(d.mining.first.area, 'fixture')
  assert.equal(d.mining.lastProjectReport.code, 'placed')
  assert.deepEqual(d.mining.reconcile.stone, { server: 3, ledger: 2, unattributed: 1 })

  const L = d.lifecycle
  assert.deepEqual([L.requestedRestarts, L.automaticRestarts, L.refusedRestarts], [1, 0, 0])
  assert.equal(L.interrupt.lifetime, 1)
  assert.equal(L.checkpoint.lifetime, 2)
  assert.deepEqual(L.resumedWork, { sitePlacementsBefore: 0, sitePlacementsAfter: 1, basis: 'ledger' })
  assert.deepEqual(L.completed, { server: false, checkpointStatus: 'active' })
  assert.deepEqual(L.checkpoint.states, { 'mining-base': 'building' })

  assert.equal(d.use.serverObservations, 0)
  assert.deepEqual(d.use.receipt, { none: true, basis: 'bot-log' })
  const occupied = d.use.attempts.items.find(a => a.code === 'occupied-cell')
  assert.deepEqual(occupied.pos, [2,64,3])
  assert.ok(d.use.attempts.items.some(a => a.code === 'unclassified'))
})

test('a process killed before its ledger flushed leaves counted placements unlocated, and says so', () => {
  // The retained mining-base run: the server counted two planks, the ledger located one (the first lifetime's roof plank was lost).
  const d = F.diagnose(fieldInput({ stats: { 'minecraft:used': { 'minecraft:oak_planks': 2, 'minecraft:chest': 1, 'minecraft:torch': 2 } } }))
  assert.deepEqual(d.placements.reconcile.oak_planks, { server: 2, ledger: 1, unlocated: 1 })
  assert.equal(d.placements.ledgerComplete, false)
  assert.equal(d.lifecycle.resumedWork.ledgerIncomplete, true)
})

test('redacts names, paths, world ids, process ids, free text and far coordinates', () => {
  const s = JSON.stringify(F.diagnose(fieldInput()))
  for (const bad of ['OzoOffline', 'secret', 'offline:', 'planted', 'Walter', 'private', 'partial canopy', 'autopilot', 'C:/', '27460', '8260', '2128', '26052', '900,64,900'])
    assert.equal(s.includes(bad), false, bad)
})

test('separates timing coincidences and missing sources from observed causes', () => {
  const samples = [{ t: 18, pos: [2.5,64,2.5], inv: { torch: 64 } }, { t: 18.8, pos: [2.5,64,2.5], inv: { torch: 63 } }]
  const d = F.diagnose(fieldInput({ ledger: null, journal: null, safety: null, brains: null, checkpoint: null, stats: null, samples }))
  assert.deepEqual(d.gaps, ['ledger', 'journal', 'safety-log', 'checkpoint', 'brain-lifetimes', 'server-stats'])
  const torch = d.cells.list.items.find(c => c.pos.join() === '2,64,3')
  assert.equal(torch.found, 'torch')
  assert.equal(torch.cause.placedByBot, undefined)
  assert.deepEqual(torch.cause.coincident, { sampleS: 18.8, item: 'torch', basis: 'timing' })
  assert.deepEqual(torch.cause.source, { kind: 'unknown', basis: 'missing' })
  assert.equal(d.mining.basis, 'missing')
  assert.equal(d.mining.outOfScope, undefined)
  assert.equal(d.placements.countsBasis, 'missing')
  assert.equal(d.lifecycle.interrupt.lifetime, null)
  assert.deepEqual(d.use.receipt, { basis: 'missing' })
  // A safety log that exists but has no lighting line is evidence of absence in that log, not a cause.
  const quiet = F.diagnose(fieldInput({ safety: [] }))
  const t2 = quiet.cells.list.items.find(c => c.pos.join() === '2,64,3')
  assert.deepEqual(t2.cause.source, { kind: 'not-logged', basis: 'bot-log' })
  // A world reader that knows nothing is a gap, not air.
  const blind = F.diagnose(fieldInput({ at: () => null }))
  assert.ok(blind.gaps.includes('world'))
  assert.equal(blind.cells.byKind.unknown, blind.cells.wrong)
})

test('approved timber is not out of scope; other digs are', () => {
  const trial = PT.scenario('observatory', 'shortage').projectTrial
  const [src] = trial.permit.sources.oak_log
  const d = F.diagnose({ trial, t0, expected: PT.cells('observatory'), at: worldWith('observatory', []),
    ledger: F.parseLedger([line(5000,'d',...src,'oak_log'), line(6000,'d',-20,64,9,'oak_log'), line(7000,'d',...src,'stone')].join('\n')),
    steps: [{ t: t0, step: 'project-solo' }] })
  assert.equal(d.mining.outOfScope, 2)
  assert.deepEqual(d.mining.byArea, { elsewhere: 1, 'approved-source': 1 })
})

test('stays within its byte bound however large the logs are', () => {
  const many = Array.from({ length: 5000 }, (_, i) => line(30000 + i, 'd', (i % 180) - 90, 40 + (i % 20), Math.floor(i / 180) - 20, 'stone')).join('\n')
  const journal = Array.from({ length: 3000 }, (_, i) => JSON.stringify({ at: iso(t0 + i), k: 'result', step: 'project-solo', out: 'fail', why: 'occupied cell (' + (i % 90) + ', 64, ' + (i % 7) + ')' }))
  const d = F.diagnose(fieldInput({ ledger: F.parseLedger(many), journal: F.parseJournal([journal.join('\n')]) }))
  assert.ok(JSON.stringify(d).length <= F.MAX_BYTES)
  assert.equal(d.mining.outOfScope, 5000)
  assert.ok(d.mining.digs.truncated > 0)
  assert.ok(d.use.attempts.truncated > 0)
})

test('reduces project reports to fixed codes', () => {
  assert.deepEqual(F.reason('project: occupied cell (2, 64, 3)'), { code: 'occupied-cell', pos: [2,64,3] })
  assert.deepEqual(F.reason('placed glass at (1, 66, 2)'), { code: 'placed', item: 'glass', pos: [1,66,2] })
  assert.deepEqual(F.reason('project: no visible approved oak_log'), { code: 'no-approved-source', item: 'oak_log' })
  assert.deepEqual(F.reason('project: missing chest'), { code: 'missing-item', item: 'chest' })
  assert.deepEqual(F.reason('anything else at C:/x'), { code: 'unclassified' })
  assert.equal(F.parseSafety('2026-12-12T07:34:18.970Z light: torch at 2,64,3\nnot a line\n2026-12-12T07:34:19Z light: skipped (torch-near)').length, 1)
})

function snapshot(dir) {
  const out = {}
  for (const e of fs.readdirSync(dir, { withFileTypes: true, recursive: true })) {
    const p = path.join(e.parentPath || e.path, e.name)
    if (e.isFile()) { const s = fs.statSync(p); out[path.relative(dir, p)] = [s.size, s.mtimeMs, crypto.createHash('sha1').update(fs.readFileSync(p)).digest('hex')] }
    else out[path.relative(dir, p)] = 'dir'
  }
  return out
}

test('collect reads the disposable files without writing anything, and a missing world is a gap', t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'project-field-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const runDir = path.join(tmp, 'run'), state = path.join(runDir, 'bot', 'brain', 'state'), shared = path.join(runDir, 'bot-shared')
  const put = (f, text) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text) }
  put(path.join(shared, 'ledger', 'c662', 'OzoOffline.jsonl'), line(18300,'p',2,64,3,'torch') + '\n')
  put(path.join(state, 'safety.log'), `${iso(t0 + 18300)} light: torch at 2,64,3\n`)
  put(path.join(state, 'journal', '2026-12-12.jsonl'), JSON.stringify({ at: iso(t0 + 60000), k: 'result', step: 'project-solo', out: 'fail', why: 'occupied cell (2, 64, 3)' }) + '\n')
  put(path.join(runDir, 'bot', 'join.log'), `SUPERVISOR started join.js pid 4 at ${iso(t0)}\n`)
  const before = snapshot(tmp)
  const d = F.collect({ trial: mine, data: {}, t0, expected: PT.cells('mining-base'), stats: {}, samples: [], steps: [], lifecycle: [],
    checkpoint: null, worldDir: path.join(tmp, 'no-world'), stateDir: state, botDir: path.join(runDir, 'bot'), sharedDir: shared })
  assert.deepEqual(snapshot(tmp), before)
  assert.ok(d.gaps.includes('world'))
  assert.equal(d.lifecycle.brainLifetimes.length, 1)
  assert.equal(d.use.attempts.items[0].code, 'occupied-cell')
  assert.equal(d.placements.offBlueprint.items[0].block, 'torch')
})

test('a retained run folder is read without writing, and judged counts it did not keep stay unknown', t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'project-retained-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const put = (f, text) => { fs.mkdirSync(path.dirname(path.join(tmp, f)), { recursive: true }); fs.writeFileSync(path.join(tmp, f), text) }
  const wrong = PT.cells('mining-base').filter(([x,y,z]) => y === 64 && z === 3)
  put('result.json', JSON.stringify({ checks: [{ id: 'exact shell, entry and interior', ok: false, detail: { wrong } },
    { id: 'placed chest once per cell', ok: true, detail: 1 }, { id: 'no unapproved mining', ok: false, detail: { 'minecraft:stone': 1 } }],
    project: { root: 'mining-base', mode: 'restart', observations: [], maxUseMs: 0, lifecycle: [{ id: 'ozo', at: t0 - 2000, event: 'start', pid: 9, t: -2 }] } }))
  put('samples.jsonl', JSON.stringify({ t: 1, pos: [0,64,0], inv: { cobblestone: 4 } }) + '\n')
  put('steps.jsonl', JSON.stringify({ t: t0 + 20000, step: 'stone', prev: 'restock' }) + '\n')
  put('bot-shared/ledger/c662/OzoOffline.jsonl', [line(18300,'p',2,64,3,'torch'), line(23400,'d',2,66,4,'stone')].join('\n') + '\n')
  put('join-tail.log', `SUPERVISOR started join.js pid 4 at ${iso(t0 - 2000)}\n`)
  const before = snapshot(tmp)
  const d = F.fromRetained(tmp)
  assert.deepEqual(snapshot(tmp), before)
  assert.deepEqual(Object.keys(d.placements.counts), ['chest'])
  const torch = d.cells.list.items.find(c => c.pos.join() === '2,64,3')
  assert.deepEqual([torch.found, torch.basis], ['torch', 'ledger'])
  assert.equal(d.cells.list.items.find(c => c.pos.join() === '0,64,3').basis, 'inferred')
  assert.equal(d.mining.first.step, 'stone')
  assert.equal(d.mining.first.sinceStepS, 3.4)
  assert.deepEqual(d.mining.reconcile.stone, { server: 1, ledger: 1, unattributed: 0 })
  assert.ok(d.gaps.includes('checkpoint') && d.gaps.includes('journal'))
})
