// Issue #456 on the REAL pursue.js step (the fixtures of #455: a made-up bag and mine, stub skills, a fake clock, temp folders; no bot, no server, no network, no live state).
//   off (the default): pursue works from goals.json exactly as before and the graph is inert
//   on: the next ready stock leaf a project has that pursue can source is pursued first, like any goal
//   a project goal is never written into goalsDone (that list belongs to goals.json)
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs'), path = require('path')
const { rig } = require('./forward.pursue.helpers')

const IRON = { id: 'ironwork', root: 'iron', title: 'More iron', priority: 5, nodes: [{ id: 'iron', kind: 'stock', needs: [], done: { k: 'stock', item: 'raw_iron', gte: 6 }, via: 'pursue' }] }
async function scenario(opts, f) { const was = process.env.AUTOPILOT_PROJECTS; const r = rig(opts); try { return await f(r) } finally { r.close(); if (was === undefined) delete process.env.AUTOPILOT_PROJECTS; else process.env.AUTOPILOT_PROJECTS = was } }

test('off (the default): pursue follows goals.json, the graph reads and writes nothing', async () => {
  await scenario({}, async (r) => {
    delete process.env.AUTOPILOT_PROJECTS
    r.step = r.make()
    assert.ok(r.G.projects, 'the graph is attached for hand control'); assert.equal(r.G.projects.mode(), 'off')
    const { out } = await r.run()
    assert.equal(out, true); assert.ok(r.notes.some(n => /pursue raw_iron: missing 4 raw_iron/.test(n)), r.notes.join('\n'))
    assert.equal(fs.existsSync(path.join(r.dir, 'autopilot-projects.json')), false)
    assert.equal(r.G.projects.begin('observatory').ok, false)
  })
})

test('on: a project leaf that pursue can source comes first and carries the project\'s quantity; the rest of the step is unchanged', async () => {
  await scenario({}, async (r) => {
    process.env.AUTOPILOT_PROJECTS = 'on'
    r.step = r.make()
    r.c.adv(3000)
    const added = r.G.projects.addSpec(IRON); assert.equal(added.ok, true, added.why)
    r.c.adv(3000)
    const { out } = await r.run()
    assert.equal(out, true)
    assert.ok(r.notes.some(n => /pursue raw_iron: missing 6 raw_iron/.test(n)), 'the project asked for 6, goals.json for 4: ' + r.notes.join('\n'))
    assert.equal(r.calls.tunnel.length, 1, 'the same tunnel as always')
    const st = r.G.projects.status(); assert.equal(st.mode, 'on'); assert.equal(st.projects[0].id, 'ironwork')
    assert.equal(st.nodes.iron.state === 'ready' || st.nodes.iron.state === 'done', true)
    assert.equal(JSON.parse(fs.readFileSync(path.join(r.dir, 'autopilot-projects.json'), 'utf8')).graph.nodes.iron.plan.via, 'pursue', 'planned with pursue\'s own idea of what it can source')
  })
})

test('on: a leaf pursue cannot source is not forced on it; pursue falls back to goals.json', async () => {
  await scenario({}, async (r) => {
    process.env.AUTOPILOT_PROJECTS = 'on'
    r.step = r.make(); r.c.adv(3000)
    const glass = { id: 'glassy', root: 'glass', title: 'Glass', nodes: [{ id: 'glass', kind: 'stock', needs: [], done: { k: 'stock', item: 'glass', gte: 12 }, via: 'smelt' }] }
    assert.equal(r.G.projects.addSpec(glass).ok, true); r.c.adv(3000)
    await r.run()
    assert.ok(r.notes.some(n => /pursue raw_iron: missing 4 raw_iron/.test(n)), 'goals.json still drives: ' + r.notes.join('\n'))
    assert.equal(r.G.projects.status().nodes.glass.state, 'ready'); assert.equal(r.G.projects.status().nodes.glass.why, '')
  })
})

test('a project goal that is met is never recorded in goalsDone (that list is goals.json\'s)', async () => {
  await scenario({}, async (r) => {
    r.bag.raw_iron = 2
    r.step = require('../brain/autopilot/pursue')(r.G, r.S, r.M, r.api, () => {}, { daylightOk: () => true, projects: { pursueGoal: () => ['raw_iron', 2], bind() {}, tick() {} } })
    const out = await r.step.run()
    assert.equal(out, true); assert.ok(r.notes.some(n => /pursue: made raw_iron/.test(n)))
    assert.equal((r.G.state.goalsDone || []).length, 0, 'goalsDone untouched')
  })
})
