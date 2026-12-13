'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')
const os = require('os')
const { execFileSync } = require('child_process')
const Store = require('../brain/board/store')
const world = 'campaign:approach:1'
function turn(root, mode, publish = false) {
  return JSON.parse(execFileSync(process.execPath, [path.join(__dirname, 'board.approach.worker.js'),
    JSON.stringify({ root, world, mode, publish })], { windowsHide: true, encoding: 'utf8',
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, NODE_PATH: process.env.NODE_PATH,
      BENCH_NAME: mode === 'outside' ? '' : 'OzoOffline', BOT_WORLD_ID: world, BOT_TEACH_COAL: '1',
      BOT_TEACH_COAL_FEEDBACK: mode === 'off' ? '0' : '1',
      BOT_TEACH_COAL_APPROACH: mode === 'standstill' ? '0' : '1' } }))
}

test('only a corrected, consented restart steps out of cover', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'approach-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const base = path.join(root, 'base')
  assert.ok(Store.init({ dir: path.join(base, 'board'), world, writers: ['ozo', 'smeo'] }).ok)
  const original = turn(base, 'publish', true)
  assert.equal(original.records[0].id, 'ozo/coal-sighting')
  function copy(name, source) {
    const dir = path.join(root, name)
    fs.cpSync(source, dir, { recursive: true })
    return dir
  }
  const answered = copy('answered', base)
  const peer = Store.open({ dir: path.join(answered, 'board'), world, writer: 'smeo', now: () => 120 }).board
  assert.ok(peer.fact({ lid: 'coal-check', topic: 'teaching.coal', op: 'coal-check',
    body: { lead: 'ozo/coal-sighting', result: 'corrected' } }).ok)
  const walk = [['forward', true], ['forward', false]]
  const success = copy('success', answered)
  const r = turn(success)
  assert.equal(r.before, 'coal_ore')
  assert.deepEqual(r.changes, walk)
  assert.deepEqual(r.events, ['dispatched', 'direct-sight'])
  assert.equal(r.cell.k, 'copper_ore')
  assert.equal(r.cell.s, 'sight')
  assert.deepEqual(r.records, peer.view({ kind: 'fact' }).records)
  assert.deepEqual(turn(success).changes, [])
  for (const mode of ['unanswered', 'denied', 'standstill', 'outside', 'off', 'pickup', 'claim', 'stale',
    'newer', 'visible', 'refused', 'gap', 'ladder', 'unarmed', 'changed']) {
    const result = turn(copy(mode, mode === 'unanswered' ? base : answered), mode)
    assert.deepEqual(result.changes, [], mode)
    assert.equal(result.claims, ['standstill', 'outside', 'refused'].includes(mode) ? 1 : 0, mode)
    assert.ok(!result.events.includes('dispatched'))
    if (['newer', 'visible'].includes(mode)) assert.equal(result.cell.k, 'copper_ore')
    else assert.deepEqual(result.cell, original.cell)
  }
  for (const mode of ['hidden', 'revoke', 'abort', 'private', 'danger', 'leisure', 'expired', 'handoff', 'passive', 'lost']) {
    const dir = copy(mode, answered)
    const result = turn(dir, mode)
    assert.deepEqual(result.changes, mode === 'handoff' ? walk.slice(0, 1) : walk, mode)
    assert.equal(result.claims, 1)
    const outcome = { passive: 'intervening-observation', hidden: 'unverified' }[mode] || 'stopped'
    assert.deepEqual(result.events, ['dispatched', outcome], mode)
    if (mode === 'passive') assert.equal(result.cell.k, 'copper_ore')
    else assert.deepEqual(result.cell, original.cell)
    if (['hidden', 'abort'].includes(mode)) assert.deepEqual(turn(dir).changes, [])
  }
})
