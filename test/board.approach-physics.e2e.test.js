'use strict'
// End-to-end restarts of #617 on mineflayer's physics plugin: the full teaching
// module publishes coal from the vantage, a synthetic Smeo fact corrects it, the
// fixture turns coal into copper behind a wall, and a fresh process decides.
// Synthetic terrain and peer only. See docs/BOARD-APPROACH-PHYSICS.md.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')
const os = require('os')
const { execFileSync } = require('child_process')
const Store = require('../brain/board/store')

const world = 'campaign:approach:1'
const WALK = [['forward', true], ['forward', false]]
function turn(root, mode, dir, publish = false) {
  return JSON.parse(execFileSync(process.execPath, [path.join(__dirname, 'board.approach-physics.worker.js'),
    JSON.stringify({ root, world, mode, publish, dir })], { windowsHide: true, encoding: 'utf8',
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, NODE_PATH: process.env.NODE_PATH,
      BENCH_NAME: 'OzoOffline', BOT_WORLD_ID: world, BOT_TEACH_COAL: '1', BOT_TEACH_COAL_FEEDBACK: '1',
      BOT_TEACH_COAL_APPROACH: '1' } }))
}

test('Ozo walks the approved step under real physics and directly sees the correction', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'approach-physics-e2e-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  function answered(name, mode, dir) {
    const base = path.join(root, name)
    assert.ok(Store.init({ dir: path.join(base, 'board'), world, writers: ['ozo', 'smeo'] }).ok)
    const original = turn(base, mode, dir, true)
    assert.equal(original.records[0].id, 'ozo/coal-sighting', name)
    assert.ok(original.vantage, name + ': vantage remembered at publication')
    const peer = Store.open({ dir: path.join(base, 'board'), world, writer: 'smeo', now: () => 120 }).board
    assert.ok(peer.fact({ lid: 'coal-check', topic: 'teaching.coal', op: 'coal-check',
      body: { lead: 'ozo/coal-sighting', result: 'corrected' } }).ok)
    return { base, original }
  }

  for (const dir of ['south', 'east']) {
    const { base } = answered('ok-' + dir, 'success', dir)
    const r = turn(base, 'success', dir)
    assert.equal(r.before, 'coal_ore', dir)
    assert.deepEqual(r.changes, WALK, dir)
    assert.deepEqual(r.events, ['dispatched', 'direct-sight'], dir)
    assert.equal(r.cell.k, 'copper_ore', dir)
    assert.equal(r.cell.s, 'sight', dir)
    assert.equal(r.pressedTicks, 4, dir)
    assert.deepEqual(r.finalCell, r.to, dir)
    assert.ok(r.maxAlong < 1.2, dir)
    assert.equal(r.forward, false, dir)
    // The accepted look came from the arrival tick, 0.83 along, not the vantage centre.
    assert.equal(r.looks.length, 1, dir)
    assert.ok(r.looks[0].ok, dir)
    assert.ok(Math.abs(r.looks[0].along - 0.8323) < 1e-3, JSON.stringify(r.looks[0]))
    assert.deepEqual(turn(base, 'success', dir).changes, [], dir + ': the claim stays spent on restart')
  }

  // The slit: the vantage sees the target, the arrival point does not.
  const slit = answered('slit', 'slit', 'south')
  const r = turn(slit.base, 'slit')
  assert.deepEqual(r.changes, WALK)
  assert.deepEqual(r.events, ['dispatched', 'unverified'])
  assert.deepEqual(r.cell, slit.original.cell, 'coal kept')
  assert.equal(r.visibleAtRest, true, 'visible from where the body came to rest')
  assert.deepEqual(r.finalCell, r.to)
  assert.deepEqual(turn(slit.base, 'slit').changes, [], 'spent')

  // A passive observer sample during the walk records copper and vetoes the look.
  const passive = answered('passive', 'success', 'south')
  const p = turn(passive.base, 'passive', 'south')
  assert.deepEqual(p.changes, WALK)
  assert.deepEqual(p.events, ['dispatched', 'intervening-observation'])
  assert.equal(p.forward, false)
})
