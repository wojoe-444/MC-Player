'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')
const os = require('os')
const { execFileSync } = require('child_process')
const Store = require('../brain/board/store')

const world = 'campaign:feedback:1'
const lead = 'ozo/coal-sighting'
const corrected = { lead, result: 'corrected' }
const look = [['board.teaching', 1]]
function turn(root, writer, opts = {}, enabled = true) {
  const args = { writer, world, dir: path.join(root, writer), board: path.join(root, 'board'), ...opts }
  const out = JSON.parse(execFileSync(process.execPath, [path.join(__dirname, 'board.teaching.worker.js'), JSON.stringify(args)],
    { windowsHide: true, encoding: 'utf8', env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      NODE_PATH: process.env.NODE_PATH, BOT_TEACH_COAL: '1', BOT_TEACH_COAL_FEEDBACK: enabled ? '1' : '0' } }))
  assert.equal(out.permission, false)
  if (writer === 'ozo') assert.deepEqual(out.walks, [])
  return out
}

test('one optional idle look after restart, from identical private publication and memory', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'feedback-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const base = path.join(root, 'base')
  assert.ok(Store.init({ dir: path.join(base, 'board'), world, writers: ['ozo', 'smeo'] }).ok)
  const original = turn(base, 'ozo', { seen: 'coal_ore' })
  assert.equal(original.records[0].id, lead)
  const copy = (name, from = base) => {
    const dir = path.join(root, name)
    fs.cpSync(from, dir, { recursive: true })
    return dir
  }
  const answered = copy('answered')
  const peer = turn(answered, 'smeo', { age: 120, actual: 'air' })
  assert.deepEqual(peer.records[1].body, corrected)
  const restart = (dir, opts, enabled) => turn(dir, 'ozo', { age: 140, actual: 'air', ...opts }, enabled)
  const spent = dir => fs.readdirSync(path.join(dir, 'ozo')).filter(f => f.startsWith('coal-feedback-'))
  function unchanged(dir, opts, enabled, starts = []) {
    const r = restart(dir, opts, enabled)
    assert.deepEqual(r.starts, starts)
    assert.deepEqual(r.reads, [])
    assert.deepEqual(r.cell, original.cell)
    return r
  }
  const direct = copy('direct', answered)
  const result = restart(direct)
  assert.deepEqual(result.starts, look)
  assert.deepEqual(result.reads, [8])
  assert.deepEqual(result.records, peer.records)
  assert.equal(result.cell.st, 'd')
  assert.equal(result.cell.dk, 'air')
  assert.equal(result.cell.s, 'sight')
  assert.equal(spent(direct).length, 1)
  const again = restart(direct)
  assert.deepEqual(again.starts, [])
  assert.deepEqual(again.cell, result.cell)
  const replacement = restart(copy('replacement', answered), { actual: 'iron_ore' })
  assert.deepEqual(replacement.starts, look)
  assert.equal(replacement.cell.k, 'iron_ore')
  assert.equal(replacement.cell.s, 'sight')

  // Same public correction, same terrain. Only a new local sight can name copper.
  const target = { actual: 'copper_ore' }
  const copper = copy('copper')
  assert.deepEqual(turn(copper, 'smeo', { age: 120, ...target }).records[1].body, corrected)
  unchanged(copy('copper-off', copper), target, false)
  unchanged(copy('copper-unanswered'), target)
  const passive = copy('copper-already-seen', copper)
  const prior = restart(passive, { ...target, seen: 'copper_ore' })
  assert.equal(prior.cell.k, 'copper_ore')
  assert.deepEqual(prior.starts, [])
  assert.deepEqual(spent(passive), [])
  const checked = restart(copper, target)
  assert.deepEqual(checked.starts, look)
  assert.equal(checked.cell.k, 'copper_ore')
  assert.equal(checked.cell.s, 'sight')
  assert.deepEqual(checked.records, peer.records)
  assert.deepEqual(restart(copper, target).starts, [])

  const hidden = copy('hidden', answered)
  unchanged(hidden, { wall: true }, true, look)
  assert.equal(spent(hidden).length, 1)
  unchanged(hidden)
  const coal = restart(copy('still-coal', answered), { actual: 'coal_ore' })
  assert.deepEqual(coal.starts, look)
  assert.equal(coal.cell.st, 'p')
  assert.equal(coal.cell.n, original.cell.n + 1)
  for (const [name, opts] of Object.entries({ dark: { dark: true }, unloaded: { unloaded: true }, chest: { actual: 'chest' } })) {
    const r = restart(copy(name, answered), opts)
    assert.deepEqual(r.starts, look)
    assert.deepEqual(r.cell, original.cell)
  }
  unchanged(copy('no-feedback'))
  unchanged(copy('disabled', answered), {}, false)
  const confirmed = copy('confirmed')
  assert.equal(turn(confirmed, 'smeo', { age: 120 }).records[1].body.result, 'confirmed')
  unchanged(confirmed)
  const newer = copy('newer', answered)
  const fresh = restart(newer, { seen: 'coal_ore' })
  assert.ok(fresh.cell.t > original.cell.t)
  assert.deepEqual(fresh.starts, [])
  assert.deepEqual(fresh.reads, [])
  assert.deepEqual(restart(newer).cell, fresh.cell)

  const open = (dir, writer = 'smeo') => Store.open({ dir: path.join(dir, 'board'), world, writer, now: () => 120 }).board
  const same = copy('same-tick')
  turn(same, 'smeo', { actual: 'air' })
  assert.deepEqual(restart(same).starts, look)
  const impostor = copy('wrong-writer')
  assert.ok(open(impostor, 'ozo').fact({ lid: 'coal-check', topic: 'teaching.coal', op: 'coal-check', body: corrected }).ok)
  unchanged(impostor)
  for (const [name, override] of Object.entries({
    spoof: { body: { ...corrected, lead: 'ozo/other' } },
    extra: { body: { ...corrected, block: 'iron_ore' } },
    wrongOp: { op: 'other' }, wrongTopic: { topic: 'other' }, short: { ttl: 20 }
  })) {
    const dir = copy(name)
    assert.ok(open(dir).fact({ lid: 'coal-check', topic: 'teaching.coal', op: 'coal-check', body: corrected, ...override }).ok)
    unchanged(dir)
  }
  for (const [writer, id] of [['ozo', lead], ['smeo', 'smeo/coal-check']]) {
    const dir = copy(writer, answered)
    assert.ok(open(dir, writer).retract({ id }).ok)
    unchanged(dir)
  }
  for (const field of ['player', 'world', 'seq', 'seenAt', 'count', 'epoch', 'p']) {
    const dir = copy(field, answered)
    const file = path.join(dir, 'ozo', 'coal-publication.json')
    const saved = JSON.parse(fs.readFileSync(file))
    saved[field] = 'different'
    fs.writeFileSync(file, JSON.stringify(saved))
    unchanged(dir)
  }
  for (const [i, opts] of [{ age: 6100 }, { age: 110 }, { decline: true }, { fuel: false }, { hold: true },
    { tod: 5000 }, { health: 5 }, { private: true }, { protected: true }, { disabled: true }, { digMode: true }].entries()) {
    const dir = copy('gate' + i, answered)
    unchanged(dir, opts)
    assert.deepEqual(spent(dir), [])
  }
  unchanged(copy('priority', answered), { job: true }, true, [['existing', 35]])
  const idle = [['autopilot', 45], ...look, ['autopilot', 45]]
  const continuous = restart(copy('continuous', answered), { autonomy: true })
  assert.deepEqual(continuous.starts, idle)
  assert.equal(continuous.cell.st, 'd')
  const stale = copy('expired-at-dispatch', answered)
  unchanged(stale, { autonomy: true, stale: true }, true, idle)
  assert.deepEqual(spent(stale), [])
  unchanged(copy('chat', answered), { autonomy: true, chat: true }, true, [['autopilot', 45]])

  // An old board entry alone cannot arm a new consumer.
  const unarmed = copy('unarmed', answered)
  fs.unlinkSync(path.join(unarmed, 'ozo', 'coal-publication.json'))
  unchanged(unarmed)

  const file = path.join(base, 'ozo', 'coal-publication.json')
  const proof = JSON.parse(fs.readFileSync(file))
  assert.equal(proof.writer, 'ozo')
  assert.equal(proof.player, 'ozooffline')
  assert.equal(proof.seenAt, original.cell.t)
  assert.equal(proof.count, original.cell.n)
})
