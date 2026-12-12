// Evidence tables for docs/PROJECTS.md (issue #456). `node test/project.fixtures.js` prints them as Markdown; test/project.fixtures.test.js pins the rows that matter.
// Everything is a made-up world (invented numbers, fake clock, temp folders): it shows that the mechanism reacts to what it is told and explains itself, not that it plays better on a real map.
'use strict'
const { P, T, world, probeOf, graphOf, plannerOf, factsOf, defaultSrc, rig, HOUR, MIN } = require('./project.helpers')
const V = require('../brain/autopilot/projectverify')

const APPROVED = { observatory: { approved: ['build-observatory'] }, 'mining-base': { approved: ['build-mining-base', 'build-storage-room'] } }

// Table 1: what a new fact re-plans (nodes planned, of nodes in the graph)
function replanTable() {
  const g = graphOf(['observatory', 'mining-base'], APPROVED), planner = plannerOf(), facts = factsOf(g, defaultSrc)
  const first = P.replan(g, facts, planner), total = Object.keys(g.nodes).length
  const rows = [{ fact: 'a new graph (nothing planned yet)', replanned: first.replanned.slice().sort(), total }]
  const after = (label, f) => { planner.calls.length = 0; const r = P.replan(first.graph, { ...facts, ...f }, planner); rows.push({ fact: label, replanned: r.replanned.slice().sort(), total }) }
  after('nothing changed', {})
  after('a sand source is seen', { 'src:sand': 'pursue' })
  after('no way to get coal any more', { 'src:coal': 'none' })
  after('planks must come from another source', { 'src:oak_planks': 'step:chop' })
  after('the observatory site moves', { 'site:observatory': '200,64,300' })
  return rows
}

// Table 2: the verdict of a facility, by situation (the observatory spec and the mob farm judged by brain/outcome)
function verdictTable() {
  const obs = V.normSpec(T.make('observatory').nodes.find(n => n.id === 'observatory').facility), farm = V.normSpec({ outcomeKind: 'mobfarm', outcomeBuild: 'x' })
  const ok = { glassCells: 12, skyOpen: true }
  const rows = []
  const add = (name, spec, ev, env = { difficulty: 'normal' }) => { const v = V.verdict(spec, ev, env); rows.push({ situation: name, state: v.state + (v.kind ? ` (${v.kind})` : ''), who: v.who || '', why: v.why[0] || '' }) }
  add('observatory: nothing built', obs, { structure: null })
  add('observatory: 40% built, interrupted, 30 h beside it', obs, { structure: { state: 'partial', pct: 40, interrupted: true }, liveMs: 30 * HOUR, got: 0 })
  add('observatory: complete, 10 eligible h', obs, { structure: { state: 'complete' }, liveMs: 10 * HOUR, got: 0, facts: ok })
  add('observatory: complete, roof not open to the sky, 0 h', obs, { structure: { state: 'complete' }, liveMs: 0, got: 0, facts: { glassCells: 12, skyOpen: false } })
  add('observatory: complete, 30 eligible h, 0 sightings', obs, { structure: { state: 'complete' }, liveMs: 30 * HOUR, got: 0, facts: ok })
  add('observatory: complete, 30 eligible h, nothing counts them', obs, { structure: { state: 'complete' }, liveMs: 30 * HOUR, got: null, facts: ok })
  add('observatory: complete, 100 eligible h, 6 sightings', obs, { structure: { state: 'complete' }, liveMs: 100 * HOUR, got: 6, facts: ok })
  add('mob farm: complete, world on Peaceful, 5 h', farm, { structure: { state: 'complete' }, liveMs: 5 * HOUR, got: 0 }, { difficulty: 'peaceful' })
  add('mob farm: complete, 2 h of 3 h grace', farm, { structure: { state: 'complete' }, liveMs: 2 * HOUR, got: 0 })
  add('mob farm: complete, 5 h, 0 kills', farm, { structure: { state: 'complete' }, liveMs: 5 * HOUR, got: 0 })
  add('mob farm: complete, 5 h, 9 kills', farm, { structure: { state: 'complete' }, liveMs: 5 * HOUR, got: 9 })
  return rows
}

// Table 3: an interrupted observatory build, minute by minute (the runtime over a fake world; one restart)
function interruptedTable() {
  const r = rig({}), w = r.w
  Object.assign(w.bag, { glass: 12, oak_planks: 8, cobblestone: 40 })
  r.X.begin('observatory', { site: [10, 64, 20], approved: ['build-observatory'], approvedBy: 'walter' })
  const rows = []
  const snap = (label) => { const st = r.X.status(), n = st.nodes.observatory, h = r.X.joint.view().projects[0].nodes.find(x => x.id === 'observatory').holds; rows.push({ moment: label, state: n.state, why: n.why, held: Object.entries(h).map(([k, v]) => `${v} ${k}`).join(', ') || 'nothing' }) }
  snap('approved, nothing placed')
  w.structures.observatory = { state: 'partial', pct: 25 }; r.live(10 * MIN, MIN); snap('25% placed')
  w.structures.observatory = { state: 'partial', pct: 40 }; Object.assign(w.bag, { glass: 8, oak_planks: 5, cobblestone: 26 }); r.live(2 * MIN, MIN); snap('40% placed')
  r.c.adv(3 * HOUR); r.restart(); r.c.adv(3000); snap('process restarted 3 h later')
  r.live(5 * HOUR, 5 * MIN); snap('5 h standing beside it, nothing placed')
  w.structures.observatory = { state: 'partial', pct: 70 }; Object.assign(w.bag, { glass: 4, oak_planks: 3, cobblestone: 12 }); r.live(2 * MIN, MIN); snap('building resumes, 70%')
  w.structures.observatory = { state: 'complete' }; w.facts.observatory = { glassCells: 12, skyOpen: true }; w.outputs.observatory = 0; Object.assign(w.bag, { glass: 0, oak_planks: 0, cobblestone: 0 }); r.live(3 * HOUR, 5 * MIN); snap('complete, 3 eligible h')
  return rows
}

// Table 4: shared prerequisites and reservation: what each node holds under three bags
function reserveTable() {
  const g = graphOf(['observatory', 'mining-base'], { observatory: { priority: 3 }, 'mining-base': { priority: 6 } })
  const out = []
  for (const [label, bag] of [['empty bag', {}], ['10 planks, 100 cobblestone, 12 glass, 4 coal', { oak_planks: 10, cobblestone: 100, glass: 12, coal: 4 }], ['everything it needs', { oak_planks: 24, cobblestone: 60, glass: 12, coal: 4 }]]) {
    const e = P.evaluate(g, probeOf(world({ bag })), { bag, env: { difficulty: 'normal' } })
    out.push({ bag: label, targets: `planks ${e.states.planks.want}, cobblestone ${e.states.cobble.want}, coal ${e.states.fuel.want}`, held: JSON.stringify(e.alloc.byItem).replace(/"/g, ''), short: JSON.stringify(e.alloc.short).replace(/"/g, '') })
  }
  return out
}

const md = (rows) => { const ks = Object.keys(rows[0]); return ['| ' + ks.join(' | ') + ' |', '| ' + ks.map(() => '---').join(' | ') + ' |', ...rows.map(r => '| ' + ks.map(k => String(Array.isArray(r[k]) ? r[k].join(', ') || '-' : r[k]).replace(/\|/g, '/')).join(' | ') + ' |')].join('\n') }
if (require.main === module) {
  console.log('Table 1, what a new fact re-plans:\n\n' + md(replanTable().map(r => ({ fact: r.fact, replanned: r.replanned, 'of nodes': r.total }))))
  console.log('\nTable 2, the verdict of a facility:\n\n' + md(verdictTable()))
  console.log('\nTable 3, an interrupted observatory build:\n\n' + md(interruptedTable()))
  console.log('\nTable 4, shared prerequisites and what is held:\n\n' + md(reserveTable()))
}
module.exports = { replanTable, verdictTable, interruptedTable, reserveTable }
