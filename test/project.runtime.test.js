// Issue #456: the runtime of the project graph (brain/autopilot/projects.js) over a made-up world: opt-in modes, the observatory and mining-base worked examples end to end, an interrupted build
// that resumes after a restart, a structurally complete farm that makes nothing, approvals that pause, a checkpoint that is revalidated, and fail-open. No bot, no server, no network, no model,
// no live state; temp folders only.
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs'), path = require('path')
const { rig, world, states, HOUR, MIN, P } = require('./project.helpers')

const SITE = [10, 64, 20]
const settle = (r, ms = 3000) => { r.c.adv(ms); return r.X.status() }

test('off (the default): nothing is read, written, called or changed', () => {
  const r = rig({ mode: 'off' })
  assert.equal(r.X.pursueGoal(), null); assert.equal(r.X.tick(), null); assert.deepEqual(r.X.status(), { mode: 'off', tripped: false })
  assert.equal(r.X.begin('observatory').ok, false); assert.match(r.X.begin('observatory').why, /projects are off/)
  assert.deepEqual(r.X.reserved(), {}); assert.equal(r.X.joint.view(), null)
  assert.equal(r.reads.roadmap, 0); assert.equal(r.reads.structure, 0); assert.deepEqual(fs.readdirSync(r.dir), [], 'no file appeared')
  assert.deepEqual(r.notes, [])
})

test('the switch: environment and files, off always wins, no restart needed', () => {
  const r = rig({}); delete r.deps.mode; r.restart()
  const was = process.env.AUTOPILOT_PROJECTS
  try {
    delete process.env.AUTOPILOT_PROJECTS; assert.equal(r.X.mode(), 'off', 'the default')
    fs.writeFileSync(path.join(r.dir, 'projects-shadow'), ''); r.c.adv(3000); assert.equal(r.X.mode(), 'shadow')
    fs.writeFileSync(path.join(r.dir, 'projects-on'), ''); r.c.adv(3000); assert.equal(r.X.mode(), 'on')
    fs.writeFileSync(path.join(r.dir, 'projects-off'), ''); r.c.adv(3000); assert.equal(r.X.mode(), 'off', 'the off file beats the on file')
    fs.rmSync(path.join(r.dir, 'projects-off')); process.env.AUTOPILOT_PROJECTS = '0'; r.c.adv(3000); assert.equal(r.X.mode(), 'off', 'AUTOPILOT_PROJECTS=0 beats the on file')
    process.env.AUTOPILOT_PROJECTS = 'shadow'; fs.rmSync(path.join(r.dir, 'projects-on')); r.c.adv(3000); assert.equal(r.X.mode(), 'shadow')
  } finally { if (was === undefined) delete process.env.AUTOPILOT_PROJECTS; else process.env.AUTOPILOT_PROJECTS = was }
})

test('shadow: it plans, evaluates and keeps its checkpoint, and says what it WOULD offer; the step is not steered', () => {
  const r = rig({ mode: 'shadow' })
  assert.equal(r.X.begin('observatory', { site: SITE, approved: ['build-observatory'] }).ok, true)
  assert.equal(r.X.pursueGoal(), null, 'shadow never hands pursue a goal')
  assert.equal(r.X.last.mode, 'shadow'); assert.equal(r.X.last.leaf.node, 'fuel'); assert.equal(r.X.last.leaf.item, 'coal'); assert.equal(r.X.last.leaf.qty, 2)
  assert.ok(fs.existsSync(r.file()), 'the checkpoint is kept so the evidence survives a restart')
})

test('the observatory, end to end: approval pauses it, a missing sand source blocks only its branch, glass is reserved, the build is verified over eligible time, and finishing releases everything', () => {
  const r = rig({}), w = r.w
  w.src.sand = 'none'
  // a project the bot thought of: nothing happens until a human approves it, not even gathering
  assert.equal(r.X.begin('observatory', { site: SITE, origin: 'self' }).ok, true)
  let st = settle(r)
  assert.equal(st.projects[0].state, 'awaiting-approval'); assert.equal(st.projects[0].awaiting[0].key, 'build-observatory')
  assert.equal(r.X.pursueGoal(), null, 'paused: no goal for pursue')
  // Walter says yes (the approvals file a human writes)
  w.approvals['build-observatory'] = { status: 'granted', scope: st.projects[0].awaiting[0].scope }; st = settle(r)
  assert.equal(st.projects[0].state, 'blocked'); assert.equal(st.nodes.sand.state, 'blocked'); assert.match(st.nodes.sand.why, /no known way to get sand/)
  assert.equal(st.nodes.glass.state, 'waiting'); assert.equal(st.nodes.fuel.state, 'ready')
  assert.deepEqual(r.X.pursueGoal(), ['coal', 2], 'blocked on one branch is not stalled on all: the coal for smelting is still sourced')
  const v1 = Object.fromEntries(Object.entries(st.nodes).map(([k, n]) => [k, n.planVersion]))
  // a sand source is seen: ONLY the sand branch is replanned
  w.src.sand = 'step:gather-sand'; st = settle(r)
  assert.equal(st.nodes.sand.state, 'ready'); assert.equal(st.projects[0].state, 'active')
  const v2 = Object.fromEntries(Object.entries(st.nodes).map(([k, n]) => [k, n.planVersion]))
  for (const id of ['sand', 'glass', 'observatory']) assert.equal(v2[id], v1[id] + 1, id + ' replanned')
  for (const id of ['fuel', 'planks', 'cobble']) assert.equal(v2[id], v1[id], id + ' kept its plan')
  assert.ok(r.X.status().events.some(e => e.kind === 'replan' && e.nodes.sort().join() === 'glass,observatory,sand'))
  // the world supplies: coal, sand, planks, cobblestone, then the smelt turns sand and coal into glass
  Object.assign(w.bag, { coal: 2, sand: 12, oak_planks: 8, cobblestone: 40 }); st = settle(r)
  assert.equal(st.nodes.glass.state, 'ready'); assert.deepEqual(st.reserved, { sand: 12, coal: 2, oak_planks: 8, cobblestone: 40 }, 'what the project will consume is held, glass not yet made')
  assert.equal(r.X.pursueGoal(), null, 'smelting is not something pursue does: no goal, and nothing pretends otherwise')
  assert.equal(r.X.joint.next('ozogo444').leaf.node, 'glass'); assert.equal(r.X.joint.next('ozogo444').leaf.via, 'smelt')
  Object.assign(w.bag, { sand: 0, coal: 0, glass: 12 }); st = settle(r)
  assert.equal(st.nodes.observatory.state, 'ready'); assert.equal(r.X.joint.next('ozogo444').leaf.node, 'observatory')
  assert.equal(r.X.joint.next('ozogo444').leaf.kind, 'facility')
  // built: the whole structure stands, the clock starts, and it is not yet judged
  w.structures.observatory = { state: 'complete' }; w.facts.observatory = { glassCells: 12, skyOpen: true }; w.outputs.observatory = 0
  Object.assign(w.bag, { glass: 0, oak_planks: 0, cobblestone: 0 })
  r.live(2 * HOUR, 5 * MIN); st = r.X.status()
  assert.equal(st.nodes.observatory.state, 'warming'); assert.match(st.nodes.observatory.why, /of 24 eligible h of grace used/); assert.equal(st.projects[0].state, 'warming')
  assert.equal(st.reserved.cobblestone, undefined, 'a complete build holds nothing')
  // 26 more hours with the bot beside it and the facility made nothing: the project is BROKEN, not done, and not blocked
  r.live(26 * HOUR, 5 * MIN); st = r.X.status()
  assert.equal(st.nodes.observatory.state, 'broken'); assert.equal(st.projects[0].state, 'broken'); assert.match(st.nodes.observatory.why, /produced no night sky sightings/)
  // it logs the sky from now on: producing over its eligible time finishes the project
  w.outputs.observatory = 12; st = r.live(10 * MIN, 5 * MIN)
  assert.equal(st.projects[0].status, 'done'); assert.match(st.projects[0].why, /^verified: .*night sky sightings/)
  assert.deepEqual(r.X.reserved(), {}, 'finishing released every reservation'); assert.deepEqual(Object.keys(r.X._graph().nodes), [], 'and its private nodes')
  assert.ok(r.notes.some(n => /projects: observatory done/.test(n)))
  assert.deepEqual(r.saved().graph.history.map(h => h.status), ['done'])
})

test('the mining base needs storage: the roadmap proves the storage room, then the base is built, judged on its own output, and shared stock is not double counted', () => {
  const r = rig({}), w = r.w
  r.X.begin('mining-base', { site: SITE, approved: ['build-mining-base', 'build-storage-room'], approvedBy: 'walter' })
  r.X.begin('observatory', { site: [40, 64, 40], approved: ['build-observatory'], approvedBy: 'walter' })
  let st = settle(r)
  assert.equal(st.nodes['mining-base'].state, 'waiting', 'the base waits for its storage room'); assert.equal(st.nodes['storage-room'].state, 'waiting'); assert.equal(st.nodes.planks.state, 'ready')
  assert.deepEqual([st.nodes.planks.want, st.nodes.cobble.want, st.nodes.fuel.want], [24, 60, 4], 'one node each, the demand of both projects added')
  const view = r.X.joint.view('ozogo444'); const n = (id) => view.projects.flatMap(p => p.nodes).find(x => x.id === id)
  assert.equal(view.projects.length, 2); assert.equal(n('planks').kind, 'stock')
  assert.equal(r.X.status().reserved.oak_planks, undefined, 'nothing in the bag yet')
  // coal is shared: 2 for the glass and 2 for the torches
  assert.deepEqual(r.X.pursueGoal(), ['coal', 4], 'one fuel node, the summed demand')
  w.bag.coal = 4; st = settle(r); assert.equal(r.X.pursueGoal(), null)
  // the bot's own records prove the storage room (brain/roadmap 2.2.storage): the planks it needed are no longer asked for
  w.bag.oak_planks = 0; w.roadmap['2.2.storage'] = 'done'; r.c.adv(61000); st = settle(r)
  assert.equal(st.nodes['storage-room'].state, 'done')
  assert.equal(st.nodes.planks.want, 8, 'only the observatory still asks for planks')
  // an unmeasured roadmap item is never done
  const r2 = rig({}); r2.w.bag.oak_planks = 16; r2.X.begin('mining-base', { approved: ['build-mining-base', 'build-storage-room'] }); r2.w.roadmap['2.2.storage'] = 'unmeasured'
  assert.equal(settle(r2).nodes['storage-room'].state, 'ready')
  // the base stands, has a chest, and over its eligible hours stores ore
  Object.assign(w.bag, { cobblestone: 20 }); w.bag.torch = 16
  w.structures['mining-base'] = { state: 'complete' }; w.facts['mining-base'] = { storageChests: 1 }; w.outputs['mining-base'] = 0
  r.live(13 * HOUR, 5 * MIN); st = r.X.status(); assert.equal(st.nodes['mining-base'].state, 'broken', 'built, a chest in it, 12 h of grace gone, no ore stored')
  w.outputs['mining-base'] = 200; st = r.live(10 * MIN, 5 * MIN)
  assert.equal(st.projects.find(p => p.id === 'mining-base').status, 'done'); assert.equal(st.projects.find(p => p.id === 'observatory').status, 'active', 'the other project goes on')
})

test('an interrupted build resumes after a restart from what the world shows, holds only the remainder, is not judged while unfinished, and starts its clock when complete', () => {
  const r = rig({}), w = r.w
  Object.assign(w.bag, { glass: 12, oak_planks: 8, cobblestone: 40 })
  r.X.begin('observatory', { site: SITE, approved: ['build-observatory'], approvedBy: 'walter' })
  w.structures.observatory = { state: 'partial', pct: 25 }; let st = r.live(30 * MIN, MIN)
  assert.equal(st.nodes.observatory.state, 'building'); assert.deepEqual(r.X.joint.view().projects[0].nodes.find(n => n.id === 'observatory').holds, { glass: 9, oak_planks: 6, cobblestone: 30 })
  w.structures.observatory = { state: 'partial', pct: 40 }; Object.assign(w.bag, { glass: 8, oak_planks: 5, cobblestone: 26 }); st = r.live(5 * MIN, MIN)
  assert.equal(st.nodes.observatory.state, 'building'); assert.match(st.nodes.observatory.why, /^40% in progress/)
  const before = r.saved()
  assert.equal(before.progress.observatory.pct, 40)
  // the bot dies mid-build and the process restarts: a new runtime over the same folder
  r.c.adv(3 * HOUR); r.restart()
  st = settle(r)
  assert.equal(st.report.loaded, true); assert.deepEqual(st.report.resumed, ['observatory'])
  assert.equal(st.nodes.observatory.state, 'building'); assert.match(st.nodes.observatory.why, /interrupted, resumes from its checkpoint/)
  const nx = r.X.joint.next('ozogo444'); assert.equal(nx.leaf.node, 'observatory', 'the same node is offered again'); assert.equal(nx.leaf.kind, 'facility')
  assert.deepEqual(r.X.joint.view().projects[0].nodes.find(n => n.id === 'observatory').holds, { glass: 8, oak_planks: 5, cobblestone: 24 }, 'only the 60% still to place is held, 40% is not asked for twice')
  // standing beside an unfinished build for hours earns nothing: it is not on the clock and not judged on output
  r.live(5 * HOUR, 5 * MIN); st = r.X.status(); assert.equal(st.nodes.observatory.state, 'building')
  assert.equal(r.saved().eligible.observatory.liveMs, 0)
  // progress clears the interruption; completion starts the clock
  w.structures.observatory = { state: 'partial', pct: 70 }; Object.assign(w.bag, { glass: 4, oak_planks: 3, cobblestone: 12 }); st = r.live(2 * MIN, MIN)
  assert.doesNotMatch(st.nodes.observatory.why, /interrupted/)
  w.structures.observatory = { state: 'complete' }; w.facts.observatory = { glassCells: 12, skyOpen: true }; w.outputs.observatory = 0
  r.live(3 * HOUR, 5 * MIN); st = r.X.status()
  assert.equal(st.nodes.observatory.state, 'warming'); const h = r.saved().eligible.observatory.liveMs / HOUR; assert.ok(h > 2.8 && h <= 3, 'about 3 h, from completion: ' + h)
  // a restart does not credit the hours the bot was not running
  r.c.adv(8 * HOUR); r.restart(); r.live(10 * MIN, 5 * MIN)
  const h2 = r.saved().eligible.observatory.liveMs / HOUR; assert.ok(h2 < h + 0.2, `the gap earned nothing: ${h} -> ${h2}`)
  // a build that stops moving for ten minutes is interrupted too, without any restart
  const q = rig({}); Object.assign(q.w.bag, { glass: 12, oak_planks: 8, cobblestone: 40 }); q.X.begin('observatory', { approved: ['build-observatory'] })
  q.w.structures.observatory = { state: 'partial', pct: 10 }; q.live(5 * MIN, MIN); assert.doesNotMatch(q.X.status().nodes.observatory.why, /interrupted/)
  q.live(11 * MIN, MIN); assert.match(q.X.status().nodes.observatory.why, /interrupted/)
})

test('a structurally complete farm that produces nothing is broken (not blocked, not warming), judged by brain/outcome; Peaceful is blocked and names a human; a producing farm finishes the project', () => {
  const r = rig({}), w = r.w
  assert.equal(r.X.begin('mob-farm', { outcomeBuild: 'mobfarm-1', approved: ['build-mob-farm'], approvedBy: 'walter' }).ok, true)
  w.structures['mob-farm'] = { state: 'complete' }
  w.outcome.builds['mobfarm-1'] = { liveH: 1, got: 0 }; let st = settle(r)
  assert.equal(st.nodes['mob-farm'].state, 'warming', 'built, inside its 3 h grace: too early to say')
  w.outcome.builds['mobfarm-1'] = { liveH: 5, got: 0 }; st = settle(r)
  assert.equal(st.nodes['mob-farm'].state, 'broken'); assert.match(st.nodes['mob-farm'].why, /mob farm could have worked for 5 h and produced no kills/); assert.equal(st.projects[0].state, 'broken')
  assert.equal(r.X.pursueGoal(), null, 'a broken facility is reported, not rebuilt on a hunch')
  w.difficulty = 'peaceful'; st = settle(r)
  assert.equal(st.nodes['mob-farm'].state, 'blocked'); assert.equal(st.nodes['mob-farm'].who, 'human'); assert.match(st.nodes['mob-farm'].why, /Peaceful/); assert.equal(st.projects[0].state, 'blocked')
  w.difficulty = 'normal'; w.outcome.builds['mobfarm-1'] = { liveH: 8, got: 30 }; st = settle(r)
  assert.equal(st.projects[0].status, 'done')
  assert.ok(r.notes.some(n => /mob-farm warming -> broken|mob-farm .*broken/.test(n)), r.notes.join('\n'))
})

test('a facility nothing counts is unmeasured, never broken; a function check failing after completion is broken at once', () => {
  const r = rig({ deps: { output: undefined } }); delete r.deps.output; r.restart()
  const w = r.w; Object.assign(w.bag, { glass: 12, oak_planks: 8, cobblestone: 40 })
  r.X.begin('observatory', { site: SITE, approved: ['build-observatory'], approvedBy: 'walter' })
  w.structures.observatory = { state: 'complete' }; w.facts.observatory = { glassCells: 12, skyOpen: true }
  r.live(30 * HOUR, 5 * MIN); let st = r.X.status()
  assert.equal(st.nodes.observatory.state, 'unmeasured'); assert.match(st.nodes.observatory.why, /no counter measures its night sky sightings/)
  w.facts.observatory = { glassCells: 12, skyOpen: false }; st = settle(r)
  assert.equal(st.nodes.observatory.state, 'broken'); assert.match(st.nodes.observatory.why, /nothing opaque stands above the glass/)
})

test('approvals are read from a file a human writes: scoped, and a denial blocks naming a human', () => {
  const r = rig({ deps: { approvals: undefined } }); delete r.deps.approvals; r.restart()
  const w = r.w; Object.assign(w.bag, { glass: 12, oak_planks: 8, cobblestone: 40 })
  r.X.begin('observatory', { site: SITE })
  const f = path.join(r.dir, 'project-approvals.json')
  let st = settle(r); assert.equal(st.nodes.observatory.state, 'awaiting-approval')
  const scope = st.projects[0].awaiting[0].scope
  for (const unscoped of ['granted', { status: 'granted' }]) {
    fs.writeFileSync(f, JSON.stringify({ 'build-observatory': unscoped }))
    assert.equal(settle(r).nodes.observatory.state, 'awaiting-approval')
  }
  fs.writeFileSync(f, JSON.stringify({ 'build-observatory': { status: 'granted', scope: 'some-other-plan' } })); st = settle(r)
  assert.equal(st.nodes.observatory.state, 'awaiting-approval', 'an approval for a different plan is not this one')
  fs.writeFileSync(f, JSON.stringify({ 'build-observatory': { status: 'granted', scope } })); st = settle(r)
  assert.equal(st.nodes.observatory.state, 'ready')
  fs.writeFileSync(f, JSON.stringify({ 'build-observatory': 'denied' })); st = settle(r)
  assert.equal(st.nodes.observatory.state, 'blocked'); assert.equal(st.nodes.observatory.who, 'human'); assert.equal(r.X.pursueGoal(), null)
  fs.writeFileSync(f, '{ not json'); st = settle(r); assert.equal(st.nodes.observatory.state, 'awaiting-approval', 'a damaged approvals file approves nothing')
})

test('autonomy: the bot may decline or pause a project, and says why; the graph is silent while survival or free time hold the pick', () => {
  const r = rig({}), w = r.w; Object.assign(w.bag, { oak_planks: 30, cobblestone: 90 })
  r.X.begin('mining-base', { approved: ['build-mining-base', 'build-storage-room'] })
  r.X.begin('observatory', { approved: ['build-observatory'] }); settle(r)
  assert.ok(r.X.reserved().oak_planks > 0)
  assert.equal(r.X.decline('observatory', '').ok, false)
  const d = r.X.decline('observatory', 'it would put the mine plan Walter asked for last'); assert.equal(d.ok, true)
  let st = settle(r); assert.equal(st.projects.find(p => p.id === 'observatory').status, 'declined'); assert.match(st.projects.find(p => p.id === 'observatory').why, /mine plan Walter asked/)
  assert.equal(r.X.pause('mining-base', 'resting').ok, true); st = settle(r)
  assert.equal(r.X.pursueGoal(), null, 'a paused project offers nothing'); assert.deepEqual(r.X.reserved().oak_planks, 16, 'a paused project keeps its holds: it will resume')
  assert.equal(r.X.resume('mining-base').ok, true)
  assert.equal(r.X.cancel('mining-base', 'agreed with Walter').ok, true); assert.deepEqual(r.X.reserved(), {})
})

test('the checkpoint is revalidated on load: corrupt, newer, foreign, cyclic; and no identity means memory only', () => {
  // cyclic: edited by hand, one project survives
  const r = rig({}); r.X.begin('observatory', { approved: ['build-observatory'] }); r.X.begin('mining-base', { approved: ['build-mining-base', 'build-storage-room'] }); settle(r)
  const data = r.saved(); data.graph.nodes.sand.needs = ['glass']      // glass needs sand needs glass
  fs.writeFileSync(r.file(), JSON.stringify(data)); r.restart(); let st = settle(r)
  assert.deepEqual(st.projects.map(p => p.id), ['mining-base']); assert.ok(st.report.dropped.some(d => /cycle/.test(d.why)), JSON.stringify(st.report.dropped))
  assert.ok(r.notes.some(n => /dropped on load/.test(n)))
  // corrupt: moved aside, clean start
  fs.writeFileSync(r.file(), '{"v":1,"graph":{'); r.restart(); st = settle(r)
  assert.equal(st.report.corrupt, true); assert.deepEqual(st.projects, []); assert.ok(fs.existsSync(r.file() + '.corrupt'))
  // newer schema: read-only, never overwritten
  fs.writeFileSync(r.file(), JSON.stringify({ v: 99, world: 'proj-world', player: 'ozogo444', graph: {} })); const bytes = fs.readFileSync(r.file(), 'utf8')
  r.restart(); st = settle(r); assert.equal(st.report.newer, true); assert.equal(st.readonly, true)
  assert.equal(r.X.begin('observatory').ok, false); assert.match(r.X.begin('observatory').why, /read-only/); assert.equal(fs.readFileSync(r.file(), 'utf8'), bytes)
  // another world: kept aside, not resumed
  fs.writeFileSync(r.file(), JSON.stringify({ v: 1, world: 'other-world', player: 'ozogo444', graph: P.blankGraph() }))
  r.restart(); st = settle(r); assert.equal(st.report.foreign, true); assert.ok(fs.existsSync(r.file() + '.foreign'))
  // no identity: nothing filed
  const q = rig({ deps: { identity: () => ({ world: null, player: null }) } }); q.X.begin('observatory', { approved: ['build-observatory'] }); settle(q)
  assert.equal(fs.existsSync(q.file()), false); assert.match(q.X.status().report.note, /memory only/)
  assert.equal(fs.readdirSync(r.dir).filter(f => /\.tmp$/.test(f)).length, 0, 'no half-written file is left behind')
})

test('fail open: a layer that keeps throwing hands pursue nothing, then switches itself off for the session', () => {
  const r = rig({}); r.X.begin('observatory', { approved: ['build-observatory'] }); r.X.begin('mob-farm', { approved: ['build-mob-farm'] })
  r.w.structures['mob-farm'] = { state: 'partial', pct: 3 }
  settle(r); r.deps.facts = () => { throw new Error('boom') }; r.restart()
  r.c.adv(3000); assert.doesNotThrow(() => r.X.pursueGoal())
  const out = []; for (let i = 0; i < 4; i++) { r.c.adv(3000); out.push(r.X.pursueGoal()) }
  assert.ok(out.every(x => x === null))
  assert.equal(r.X.tripped, true); assert.equal(r.X.mode(), 'off'); assert.ok(r.notes.some(n => /three errors in a row, switched off/.test(n)))
})
