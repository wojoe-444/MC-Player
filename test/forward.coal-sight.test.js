'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const W = require('../brain/memory/world')
const { rig, posKey } = require('./forward.pursue.helpers')

const cell = { x: 12, y: 48, z: 0 }
const revisit = 'revisit:' + posKey(cell)
const branch = [['branch', 0.37]]
const full = [...branch, [revisit + ' > branch', 0.19], [revisit, 0.11]]

function recall(mem, from) {
  return ['coal', 'copper'].flatMap(resource => mem.recall({ resource, from }).sites.map(s => {
    assert.deepEqual(s.pos, cell)
    assert.equal(s.src, 'sight')
    assert.equal(s.travel.known, false)
    return [resource, s.status, s.quantity.observed, s.ageMs]
  }))
}

function checkTrace(r, ranked, exclusion) {
  const rows = r.traceRows()
  const events = ev => rows.filter(row => row.ev === ev)
  const candidates = events('candidate')
  const action = id => candidates.find(c => c.cand === id)?.action
  const ids = ranked.map(([id]) => id)
  assert.deepEqual(candidates.map(c => c.action), exclusion ? [...ids, revisit] : ids)
  assert.deepEqual(events('forecast').map(f => action(f.cand)), ids)
  assert.deepEqual(events('exclusion').map(e => [action(e.cand), e.why]), exclusion ? [[revisit, 'screen: ' + exclusion]] : [])
  assert.deepEqual(events('selection').map(s => [action(s.chosen), s.basis]), [['branch', 'shadow-default']])
  assert.deepEqual(events('outcome').map(o => o.action), ['forward:branch'])
  assert.equal(r.bot._runInfo.trace.status().invalid, 0)
}

// Serial because the rig owns Date.now and AUTOPILOT_FORWARD.
const coal = [['coal', 'available', 1, 1000]]
for (const [label, second, expected, ranked, exclusion] of [
  ['coal alone', null, coal, full],
  ['copper replaces coal', 'copper_ore', [['copper', 'available', 1, 0]], branch],
  ['coal refreshed', 'coal_ore', [['coal', 'available', 1, 0]], full],
  ['air', 'air', [['coal', 'depleted', 0, 0]], branch, 'status:depleted'],
  ['no dig', null, coal, branch, 'rule:forbidden'],
  ['off', null, coal, null]
]) test('coal sight through pursue: ' + label, async () => {
  const previous = process.env.AUTOPILOT_FORWARD
  const r = rig({ trace: true, noDig: p => label === 'no dig' && posKey(p) === posKey(cell) })
  try {
    r.mode(label === 'off' ? 'off' : 'shadow')
    r.put({ x: 0, y: 48, z: 0 })
    fs.writeFileSync(r.api.statePath('goals.json'), JSON.stringify([['coal', 4]]))
    const from = r.bot.entity.position.clone(), bag = { ...r.bag }
    assert.equal(r.S.count('coal'), 0)
    const see = name => r.mem.observeBlock({ pos: cell, name, via: 'sight', eye: { x: 12, y: 49.6, z: -3 } })
    see('coal_ore')
    r.c.adv(1000)
    assert.deepEqual(recall(r.mem, from), coal)
    if (second) see(second)
    assert.deepEqual(recall(r.mem, from), expected)
    assert.equal(r.mem.save(), true)
    const reopened = W.open({ dir: r.api.statePath('memory'), world: { id: r.api.worldId, source: 'explicit' }, player: 'ozogo444', now: r.c.now })
    try { assert.deepEqual(recall(reopened, from), expected) } finally { reopened.dispose() }

    // Suppress the rig's synthetic iron gain. Observe the real handle before pursue settles it.
    r.sim.branch.gain = 0
    r.step = r.make()
    assert.equal(r.step.need(), true)
    const fw = r.step.forward, consider = fw.consider.bind(fw)
    let handle
    fw.consider = args => (handle = consider(args))
    const { out } = await r.run()
    assert.equal(out, false)
    assert.deepEqual(r.bag, bag)
    assert.deepEqual(r.bot.entity.position, from)
    assert.deepEqual(r.calls, {
      recall: ranked ? 1 : 0, estimate: ranked === full ? 6 : 0,
      goto: [], gather: [], fetch: [], kill: 0, siteChanged: [], tunnel: [{ dir: 1, len: 48 }]
    })
    if (!ranked) {
      assert.equal(handle, null)
      assert.equal(fw.status().considered, 0)
      assert.deepEqual(r.traceRows(), [])
      return
    }
    const d = handle.decision
    assert.equal(handle.mode, 'shadow')
    assert.equal(handle.act, false)
    assert.equal(d.advice, 'default')
    assert.equal(d.choice.id, 'branch')
    assert.equal(d.challenger, undefined)
    assert.deepEqual(d.ranked.map(p => [p.id, p.score]), ranked)
    assert.deepEqual(d.eliminated.map(e => [e.id, e.stage, e.reasons]), exclusion ? [[revisit, 'screen', [exclusion]]] : [])
    checkTrace(r, ranked, exclusion)
  } finally {
    r.close()
    if (previous !== undefined) process.env.AUTOPILOT_FORWARD = previous
  }
})
