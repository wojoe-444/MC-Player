// Issue #456 (roadmap #439 R3): the pure core of the project graph. No bot, no files, no clock of its own.
//   shared prerequisites with summed demand, reserved materials by priority, cycles refused, only invalidated branches replanned, approvals that pause a project and lapse with their scope,
//   the observatory (needs glass) and the mining base (needs storage), and the joint-project interface (#464).
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { P, T, world, probeOf, graphOf, plannerOf, factsOf, defaultSrc } = require('./project.helpers')
const J = require('../brain/autopilot/projectjoint')

const ev = (g, w, env) => P.evaluate(g, probeOf(w), { bag: w.bag, env: env || { difficulty: 'normal' } })
const full = { glass: 12, oak_planks: 24, cobblestone: 60, coal: 4, sand: 0, torch: 16 }

test('the two worked examples are DAGs whose prerequisites are shared nodes, and their demand adds up', () => {
  const g = graphOf(['observatory', 'mining-base'])
  assert.deepEqual(g.nodes.observatory.needs, ['glass', 'planks', 'cobble'], 'the observatory needs glass')
  assert.ok(g.nodes['mining-base'].needs.includes('storage-room'), 'the mining base needs storage')
  assert.equal(Object.keys(g.nodes).filter(k => k === 'planks').length, 1, 'planks is one node, not one per project')
  assert.equal(P.findCycle(g.nodes), null)
  const e = ev(g, world())
  // oak planks: 8 for the observatory + 16 for the storage room; cobblestone 40 + 20; coal 2 for glass + 2 for torches
  assert.equal(e.states.planks.want, 24); assert.equal(e.states.cobble.want, 60); assert.equal(e.states.fuel.want, 4)
  // each root alone asks for less: the shared node's target is the sum of its live dependents, not the larger of them
  const only = ev(graphOf(['observatory']), world())
  assert.equal(only.states.planks.want, 8); assert.equal(only.states.cobble.want, 40); assert.equal(only.states.fuel.want, 2)
  assert.equal(only.states.glass.want, 12); assert.equal(only.states.sand.want, 12, 'sand is what the glass consumes')
})

test('a finished dependent stops asking: its materials leave the shared target', () => {
  const g = graphOf(['observatory', 'mining-base']), w = world()
  w.roadmap['2.2.storage'] = 'done'          // the bot's own records prove the storage room (brain/roadmap)
  const e = ev(g, w)
  assert.equal(e.states['storage-room'].state, 'done')
  assert.equal(e.states.planks.want, 8, 'only the observatory still needs planks (the storage room needs none now)')
})

test('cycles are refused when a project is added and the graph is left exactly as it was', () => {
  const g = graphOf(['observatory'])
  const before = JSON.stringify(g)
  const node = (id, needs) => ({ id, kind: 'work', needs, done: { k: 'stock', item: 'coal', gte: 1 } })
  const r = P.addProject(g, { id: 'loop', root: 'a', nodes: [node('a', ['b']), node('b', ['c']), node('c', ['a'])] }, 5)
  assert.equal(r.ok, false); assert.match(r.why, /^cycle: .*a.*b.*c/)
  assert.equal(JSON.stringify(g), before, 'the input graph is untouched')
  assert.match(P.addProject(g, { id: 'self', root: 's', nodes: [node('s', ['s'])] }, 5).why, /cycle: s > s/)
  // a prerequisite that does not exist, a node that is too deep, a duplicate id that means something else
  assert.match(P.addProject(g, { id: 'x', root: 'x', nodes: [node('x', ['nowhere'])] }, 5).why, /nowhere/)
  const deep = []; for (let i = 0; i < 12; i++) deep.push(node('d' + i, i < 11 ? ['d' + (i + 1)] : []))
  assert.match(P.addProject(g, { id: 'deep', root: 'd0', nodes: deep }, 5).why, /deeper/)
  const clash = P.addProject(g, { id: 'clash', root: 'planks', nodes: [{ id: 'planks', kind: 'stock', needs: [], done: { k: 'stock', item: 'oak_log', gte: 9 } }] }, 5)
  assert.equal(clash.ok, false); assert.match(clash.why, /already exists and means something else/)
})

test('a stored graph with a cycle loses only the projects that reach it, with the path as the reason', () => {
  const raw = { v: 1, nodes: {}, projects: {} }
  const n = (id, needs) => { raw.nodes[id] = { id, kind: 'work', needs, done: { k: 'stock', item: 'coal', gte: 1 } } }
  n('a', ['b']); n('b', ['a']); n('top', ['a']); n('ok', [])
  raw.projects.bad = { root: 'top', status: 'active' }; raw.projects.fine = { root: 'ok', status: 'active' }
  const { graph, dropped } = P.normalizeGraph(raw)
  assert.deepEqual(Object.keys(graph.projects), ['fine']); assert.deepEqual(Object.keys(graph.nodes), ['ok'])
  assert.ok(dropped.some(d => /cycle: a > b > a|cycle: b > a > b/.test(d.why)), JSON.stringify(dropped))
  assert.ok(dropped.some(d => d.id === 'top' && /depends on a cycle/.test(d.why)))
  // unknown predicates, bad ids, a missing prerequisite: dropped one by one, the rest stays
  const bad = P.normalizeGraph({ nodes: { ok: raw.nodes.ok, odd: { id: 'odd', kind: 'work', needs: [], done: { k: 'telepathy' } }, 'Bad Id': { id: 'Bad Id' }, lost: { id: 'lost', kind: 'work', needs: ['ghost'], done: { k: 'stock', item: 'coal', gte: 1 } } }, projects: {} })
  assert.deepEqual(Object.keys(bad.graph.nodes), ['ok']); assert.equal(bad.dropped.length, 3)
})

test('only the invalidated branch is replanned: a new fact about sand touches sand, glass and the observatory, never the mining base', () => {
  const g = graphOf(['observatory', 'mining-base'])
  const planner = plannerOf(), facts = factsOf(g, defaultSrc)
  const first = P.replan(g, facts, planner)
  assert.equal(first.replanned.length, Object.keys(g.nodes).length, 'a new graph is planned once, every node')
  assert.ok(Object.values(first.graph.nodes).every(n => n.planVersion === 1 && n.plan))
  assert.equal(first.graph.nodes.sand.plan.via, 'step'); assert.equal(first.graph.nodes.fuel.plan.via, 'pursue')
  planner.calls.length = 0
  const again = P.replan(first.graph, facts, planner)
  assert.equal(again.graph, first.graph, 'nothing changed: the same object comes back'); assert.equal(planner.calls.length, 0, 'the planner was not called')
  // a sand source is seen: the way to get sand changes
  const facts2 = { ...facts, 'src:sand': 'pursue' }
  const second = P.replan(first.graph, facts2, planner)
  assert.deepEqual([...second.replanned].sort(), ['glass', 'observatory', 'sand'], 'the node, and what rests on it')
  assert.deepEqual([...planner.calls].sort(), ['glass', 'observatory', 'sand'], 'the planner ran for exactly those')
  for (const id of ['mining-base', 'storage-room', 'torches', 'fuel', 'planks', 'cobble']) assert.equal(second.graph.nodes[id].planVersion, 1, id + ' kept its plan')
  assert.equal(second.graph.nodes.sand.plan.via, 'pursue'); assert.equal(second.graph.nodes.sand.planVersion, 2)
  // a change to a SHARED prerequisite replans everything that rests on it, once each, and still leaves the glass branch alone
  planner.calls.length = 0
  const third = P.replan(second.graph, { ...facts2, 'src:oak_planks': 'none' }, planner)
  assert.deepEqual([...third.replanned].sort(), ['mining-base', 'observatory', 'planks', 'storage-room'])
  assert.equal(third.graph.nodes.glass.planVersion, 2, 'glass is not touched by planks')
})

test('a branch with no known way to get an item is blocked alone; a new fact reopens exactly that branch', () => {
  const g = graphOf(['observatory'], { approved: ['build-observatory'] }), planner = plannerOf()
  const none = P.replan(g, factsOf(g, (i, n) => (i === 'sand' ? 'none' : defaultSrc(i, n))), planner).graph
  const e = ev(none, world())
  assert.equal(e.states.sand.state, 'blocked'); assert.equal(e.states.sand.who, 'code'); assert.match(e.states.sand.why, /no known way to get sand/)
  assert.equal(e.states.glass.state, 'waiting'); assert.equal(e.states.glass.behind, 'sand'); assert.match(e.states.glass.why, /sand is blocked/)
  assert.equal(e.states.fuel.state, 'ready', 'the other branches are not held up by it')
  assert.equal(e.projects.observatory.state, 'blocked')
  const nx = P.next(none, e, {}); assert.equal(nx.leaf.node, 'fuel', 'work that can proceed still does'); assert.equal(nx.leaf.via, 'pursue')
  // a sand source is seen: only the sand branch is replanned and it opens
  planner.calls.length = 0
  const seen = P.replan(none, factsOf(none, defaultSrc), planner)
  assert.deepEqual([...planner.calls].sort(), ['glass', 'observatory', 'sand'])
  assert.equal(ev(seen.graph, world()).states.sand.state, 'ready'); assert.equal(ev(seen.graph, world()).projects.observatory.state, 'active')
})

test('reserved materials: priority order, one hold per shared node, the shortage is reported, and cancelling releases', () => {
  const g = graphOf(['observatory', 'mining-base'], { observatory: { priority: 3 }, 'mining-base': { priority: 6 } })
  const w = world({ bag: { oak_planks: 10, cobblestone: 100, glass: 12, coal: 4, torch: 16 } })
  const e = ev(g, w)
  assert.deepEqual(e.alloc.holds['storage-room'], { oak_planks: 10 }, 'the higher priority project holds first, up to what the bag has')
  assert.equal(e.alloc.holds.observatory.oak_planks, undefined, 'the observatory holds none of the planks that are already spoken for')
  assert.equal(e.alloc.short.oak_planks, 6 + 8, 'shortage = both projects together want 24, the bag has 10')
  assert.equal(e.alloc.free.oak_planks, 0); assert.equal(e.alloc.free.cobblestone, 100 - 60)
  assert.equal(Object.keys(e.alloc.holds).filter(k => e.alloc.holds[k].cobblestone).length, 2, 'each consumer holds its own cobblestone once')
  // the mining base is cancelled: its holds go, its own nodes go, the shared ones stay for the observatory, the planks come back to it
  const c = P.finish(g, 'mining-base', 'cancelled', 'changed my mind', 9)
  assert.equal(c.ok, true)
  assert.ok(!c.graph.nodes['mining-base'] && !c.graph.nodes['storage-room'] && !c.graph.nodes.torches)
  assert.ok(c.graph.nodes.planks && c.graph.nodes.cobble && c.graph.nodes.fuel, 'shared prerequisites outlive one project')
  const e2 = ev(c.graph, w)
  assert.deepEqual(e2.alloc.holds.observatory, { glass: 12, oak_planks: 8, cobblestone: 40 }); assert.equal(e2.alloc.short.oak_planks, undefined)
  assert.equal(e2.states.planks.want, 8, 'its target falls back to what the observatory alone needs')
  assert.equal(c.graph.history[0].status, 'cancelled')
})

test('a build that is part way holds only what it has not placed yet, and the shared target follows', () => {
  const g = graphOf(['observatory']), w = world({ bag: { glass: 12, oak_planks: 8, cobblestone: 40 } })
  w.structures.observatory = { state: 'partial', pct: 50, interrupted: true }
  w.bag = { glass: 6, oak_planks: 4, cobblestone: 20 }        // half of it is in the world now
  const e = ev(g, w)
  assert.deepEqual(e.alloc.holds.observatory, { glass: 6, oak_planks: 4, cobblestone: 20 })
  assert.equal(e.alloc.short.glass, undefined, 'the half already placed is not asked for again')
  assert.equal(e.states.cobble.want, 20); assert.equal(e.states.cobble.state, 'done')
})

test('digging and placing wait for the approval of a human: the project pauses, never asks, and offers nothing', () => {
  const g = graphOf(['observatory']), w = world({ bag: { ...full, sand: 12 } })
  w.bag.oak_planks = 8; w.bag.cobblestone = 40
  const e = ev(g, w)
  assert.equal(e.states.observatory.state, 'awaiting-approval'); assert.equal(e.projects.observatory.state, 'awaiting-approval')
  assert.equal(e.projects.observatory.awaiting[0].key, 'build-observatory')
  const nx = P.next(g, e, {}); assert.equal(nx.leaf, null); assert.match(nx.why, /waiting for approval of build-observatory/)
  // the pause is the whole project's, from its first leaf: with an empty bag nothing is gathered for a build nobody agreed to either
  const empty = ev(g, world()); assert.equal(empty.projects.observatory.state, 'awaiting-approval'); assert.equal(P.next(g, empty, {}).leaf, null)
  // nothing a score says counts: a probe that says 'pending' or garbage is still not an approval
  for (const a of ['pending', 'unknown', 'yes please', undefined]) { const w2 = world({ bag: w.bag }); w2.approvals['build-observatory'] = a; assert.equal(ev(g, w2).states.observatory.state, 'awaiting-approval', String(a)) }
  // the human's word, recorded on the project for this scope: the leaf is offered
  const n = g.nodes.observatory
  const granted = P.grant(g, 'observatory', 'build-observatory', 'walter', P.scopeOf(n), 7)
  const e2 = ev(granted.graph, w); assert.equal(e2.states.observatory.state, 'ready')
  assert.equal(P.next(granted.graph, e2, {}).leaf.node, 'observatory')
  // an approval the human wrote down elsewhere (the probe) counts the same, and a denial blocks it for good, naming who can change that
  const w3 = world({ bag: w.bag }); w3.approvals['build-observatory'] = 'granted'; assert.equal(ev(g, w3).states.observatory.state, 'ready')
  const w4 = world({ bag: w.bag }); w4.approvals['build-observatory'] = 'denied'
  const e4 = ev(g, w4); assert.equal(e4.states.observatory.state, 'blocked'); assert.equal(e4.states.observatory.who, 'human'); assert.equal(P.next(g, e4, {}).leaf, null)
  // an approval given when the project was created (the human's own request) is the same thing
  const born = graphOf(['observatory'], { observatory: { approved: ['build-observatory'], approvedBy: 'walter' } })
  assert.equal(ev(born, w).states.observatory.state, 'ready')
})

test('an approval is for one plan: a replan that moves the build to another site asks again', () => {
  const g0 = graphOf(['observatory'], { observatory: { site: [10, 64, 20] } })
  const planner = (siteOf) => (n, f) => (n.kind === 'facility' ? { via: 'build', site: { pos: siteOf }, assumes: { site: String(siteOf) } } : { via: 'step', assumes: {} })
  const p1 = P.replan(g0, {}, planner([10, 64, 20])).graph
  const scope = P.scopeOf(p1.nodes.observatory)
  const granted = P.grant(p1, 'observatory', 'build-observatory', 'walter', scope, 1).graph
  const w = world({ bag: { glass: 12, oak_planks: 8, cobblestone: 40 } })
  assert.equal(ev(granted, w).states.observatory.state, 'ready')
  // the same site is replanned (a fact it read changed) and the approval holds; a different site, it lapses
  const same = P.replan(granted, { site: 'x' }, planner([10, 64, 20])).graph
  assert.ok(same.projects.observatory.approved['build-observatory'], 'same scope: still approved')
  const moved = P.replan(granted, { site: 'x' }, planner([200, 64, 300])).graph
  assert.equal(moved.projects.observatory.approved['build-observatory'], undefined, 'a different site is a different ask')
  assert.equal(ev(moved, w).states.observatory.state, 'awaiting-approval')
})

test('the bot may decline a project with a reason; it then holds nothing and offers nothing; paused projects are skipped', () => {
  const g = graphOf(['observatory', 'mining-base'])
  assert.equal(P.decline(g, 'observatory', '', 1).ok, false, 'a decline must say why')
  const d = P.decline(g, 'observatory', 'it clashes with the mine plan Walter asked for first', 5)
  assert.equal(d.ok, true); assert.equal(d.graph.projects.observatory.status, 'declined'); assert.match(d.graph.projects.observatory.why, /clashes/)
  const w = world({ bag: { oak_planks: 100 } }), e = ev(d.graph, w)
  assert.ok(!('observatory' in e.projects)); assert.ok(!('glass' in e.states), 'its own branch is gone from the live graph')
  assert.equal(P.finish(d.graph, 'observatory', 'cancelled', 'x', 6).ok, false, 'a finished project is not finished twice')
  const paused = P.finish(g, 'mining-base', 'paused', 'sleeping on it', 5).graph
  const e2 = ev(paused, w); assert.equal(e2.projects['mining-base'].state, 'paused')
  const nx = P.next(paused, e2, {}); assert.notEqual(nx.leaf && nx.leaf.project, 'mining-base', 'a paused project offers nothing')
})

test('survival, sleep and free time hold the pick: the graph offers nothing while they do', () => {
  const g = graphOf(['observatory'], { approved: ['build-observatory'] }), e = ev(g, world())
  assert.ok(P.next(g, e, {}).leaf, 'quiet: it offers its next leaf')
  const held = P.next(g, e, { quiet: false }); assert.equal(held.leaf, null); assert.match(held.why, /survival, sleep or free time/)
})

test('next() offers the first actionable leaf by priority, can be restricted to what pursue sources, and skips what another agent claimed', () => {
  const g0 = graphOf(['observatory', 'mining-base'], { observatory: { priority: 9, approved: ['build-observatory'] }, 'mining-base': { approved: ['build-mining-base', 'build-storage-room'] } }), planner = plannerOf()
  const g = P.replan(g0, factsOf(g0, defaultSrc), planner).graph, w = world(), e = ev(g, w)
  const any = P.next(g, e, {}).leaf; assert.equal(any.project, 'observatory'); assert.equal(any.node, 'sand', 'prerequisites come first, in declared order')
  const viaPursue = P.next(g, e, { via: 'pursue' }).leaf; assert.equal(viaPursue.node, 'fuel'); assert.equal(viaPursue.item, 'coal'); assert.equal(viaPursue.qty, 4, 'the shared target: glass 2 + torches 2')
  const claimed = J.claim(g, 'observatory', 'sand', 'smeo444', 1).graph
  assert.equal(P.next(claimed, ev(claimed, w), { agent: 'ozogo444' }).leaf.node, 'fuel', 'a node another agent holds is not offered')
  assert.equal(P.next(claimed, ev(claimed, w), { agent: 'smeo444' }).leaf.node, 'sand', 'the claimant still gets it')
})

test('the joint interface: exclusive claims, recovery when an agent leaves, handoffs, inspection by someone else, a stable read model', () => {
  const g = graphOf(['mining-base']), w = world({ bag: { oak_planks: 16 } })
  assert.equal(J.VERSION, 1)
  const a = J.claim(g, 'mining-base', 'storage-room', 'ozogo444', 10); assert.equal(a.ok, true)
  const b = J.claim(a.graph, 'mining-base', 'storage-room', 'smeo444', 11)
  assert.equal(b.ok, false); assert.equal(b.by, 'ozogo444'); assert.match(b.why, /already claimed by ozogo444/)
  assert.equal(J.claim(a.graph, 'mining-base', 'ghost', 'smeo444', 11).ok, false)
  // materials change hands: recorded, and the next evaluation reads the bags
  const h = J.handoff(a.graph, 'mining-base', { node: 'storage-room', from: 'smeo444', to: 'ozogo444', items: { oak_planks: 16 } }, 12)
  assert.equal(h.ok, true); assert.equal(J.handoff(a.graph, 'mining-base', { node: 'storage-room', from: 'a', to: 'a', items: { oak_planks: 1 } }, 1).ok, false)
  // inspection: the claimant's own word does not count, someone else's does, and only for the scope as it stands
  const at1 = J.attest(h.graph, 'mining-base', 'storage-room', 'ozogo444', true, 'looks fine', 13).graph
  assert.equal(J.inspected(at1, 'mining-base', 'storage-room'), false, 'the builder cannot inspect their own work')
  const at2 = J.attest(at1, 'mining-base', 'storage-room', 'smeo444', true, 'chest and room checked', 14).graph
  assert.equal(J.inspected(at2, 'mining-base', 'storage-room'), true)
  const at3 = J.attest(at1, 'mining-base', 'storage-room', 'smeo444', false, 'door missing', 14).graph
  assert.equal(J.inspected(at3, 'mining-base', 'storage-room'), false)
  // the read model: plain data with a fixed shape
  const v = J.view(at2, ev(at2, w), 'ozogo444')
  assert.equal(v.version, 1); assert.deepEqual(Object.keys(v).sort(), ['free', 'projects', 'reservations', 'short', 'version'])
  const pr = v.projects[0]; assert.deepEqual(Object.keys(pr).sort(), ['agents', 'attestations', 'awaiting', 'handoffs', 'id', 'nodes', 'origin', 'owner', 'priority', 'state', 'status', 'title', 'why'])
  const sr = pr.nodes.find(n => n.id === 'storage-room')
  assert.deepEqual(Object.keys(sr).sort(), ['claimedBy', 'consumes', 'holds', 'id', 'inspected', 'kind', 'mine', 'needs', 'scope', 'state', 'title', 'why'])
  assert.equal(sr.claimedBy, 'ozogo444'); assert.equal(sr.mine, true); assert.equal(sr.inspected, true); assert.deepEqual(sr.holds, { oak_planks: 16 })
  assert.deepEqual(v.reservations, { ozogo444: { oak_planks: 16 } }, 'reservations are listed by who holds the node')
  assert.doesNotThrow(() => JSON.stringify(v))
  // one agent leaves: its claims are freed for the other, nothing already built is undone, and the project carries on
  const left = J.releaseAgent(at2, 'ozogo444')
  assert.deepEqual(left.freed, ['storage-room']); assert.equal(J.claim(left.graph, 'mining-base', 'storage-room', 'smeo444', 20).ok, true)
  // cancelling releases every hold and every claim of that project
  const c = P.finish(at2, 'mining-base', 'cancelled', 'both agreed', 30).graph
  assert.deepEqual(c.claims, {}); assert.deepEqual(ev(c, w).alloc.byItem, {}); assert.deepEqual(Object.keys(c.nodes), [])
})

test('request approvals are bound to the original site and yield to a later denial', () => {
  const g = graphOf(['observatory'], { observatory: { site: [10, 64, 20], approved: ['build-observatory'] } })
  const w = world({ bag: { glass: 12, oak_planks: 8, cobblestone: 40 } })
  assert.equal(ev(g, w).states.observatory.state, 'ready')
  w.approvals['build-observatory'] = 'denied'
  assert.equal(ev(g, w).states.observatory.state, 'blocked')
  delete w.approvals['build-observatory']
  const moved = P.replan(g, {}, () => ({ via: 'build', site: { pos: [200, 64, 300] }, assumes: {} })).graph
  assert.equal(ev(moved, w).states.observatory.state, 'awaiting-approval')
})
