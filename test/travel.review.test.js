'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { EventEmitter } = require('node:events')
const { Vec3 } = require('vec3')
const { attach } = require('../brain/nav/travel')
const { rig, HOUR } = require('./project.helpers')

function fixture(t, site = [30,64,0]) {
  const r = rig(), env = { BOT_PATH_REVIEW: 'on' }
  t.after(() => fs.rmSync(r.dir, { recursive: true, force: true }))
  const bot = r.S.bot = Object.assign(new EventEmitter(), {
    game: { dimension: 'overworld' }, entity: {}, inventory: { items: () => [{ name: 'stone_shovel', count: 1 }] },
    _memory: { world: { hazardsNear: () => [] } }, _ap: { S: { noDigAt: () => false } },
    blockAt: p => ({ name: p.y < 64 ? 'stone' : p.equals(new Vec3(12,64,0)) ? 'dirt' : 'air' })
  })
  const api = Object.assign(r.api, { worldId: 'proj-world', profile: { get: () => ({ name: 'ozogo444' }) } })
  const open = () => {
    api.nav?.travel.stop()
    api.nav = { travel: attach({ api, env, bot, dir: r.dir }) }
    api.nav.travel.start()
  }
  open()
  r.restart()
  assert.ok(r.X.begin('observatory', { site }).ok)
  const grant = () => assert.ok(r.X.grant('observatory', 'build-observatory', 'owner').ok)
  function walk(step = 0.5, outside = 1.5) {
    bot.entity.position = new Vec3(0,64,0)
    const session = api.nav.travel.begin({}, { label: 'private destination' })
    for (let x = 0; x < 30;) {
      x += x >= 9 && x < 15 ? step : outside
      bot.entity.position = new Vec3(x, x === 12 ? 65 : 64, 0)
      r.c.adv(500)
      for (let k = 0; k < 10; k++) bot.emit('physicsTick')
    }
    assert.ok(session.end({ ok: true }).ok)
    bot.entity.position = new Vec3(11,64,0)
  }
  return { r, env, open, grant, bot, walk, read: () => r.X.pathReview() }
}

test('real recorder to local project review, conservative costs, restart and withdrawal', t => {
  const { r, grant, walk, read, open } = fixture(t)
  grant()
  for (let i = 1; i <= 9; i++) { walk(); assert.equal(read(), null) }
  walk()
  const before = JSON.stringify(r.X._graph())
  const result = read()
  assert.deepEqual(result, { kind: 'cut-bump', proposalOnly: true, walks: 10, trips: 5, slowBy: 72,
    saved: 50, work: 20, wear: 10, detour: 16, netTicks: 4,
    why: 'Repeated slow crossings on an approved project approach. Review the nearby dirt bump.' })
  assert.deepEqual(read(), result)
  assert.equal(JSON.stringify(r.X._graph()), before)
  open()
  r.restart().status()
  assert.deepEqual(read(), result)
  walk(1)
  assert.equal(read(), null)
})

test('a persisted owner refusal wins after restart, with no new journey or project tick', t => {
  const { r, grant, walk, read, open } = fixture(t)
  delete r.deps.approvals
  grant()
  for (let i = 0; i < 10; i++) walk()
  assert.ok(read())
  const file = r.api.statePath('project-approvals.json')
  fs.writeFileSync(file, JSON.stringify({ 'path-review': 'denied' }))
  assert.equal(read(), null)
  open()
  r.restart().status()
  assert.equal(read(), null)
  fs.writeFileSync(file, '{')
  assert.equal(read(), null)
  fs.writeFileSync(file, '{}')
  assert.ok(read())
  r.X.decline('observatory', 'owner declined')
  assert.equal(read(), null)
})

test('only approval at the destination counts and a nearby incident withdraws the snapshot', t => {
  const { r, grant, walk, read } = fixture(t, [60,64,0])
  grant()
  for (let i = 0; i < 12; i++) walk()
  assert.equal(read(), null)
  assert.ok(r.X.begin('mob-farm', { site: [30,64,0] }).ok)
  assert.ok(r.X.grant('mob-farm', 'build-mob-farm', 'owner').ok)
  const proposal = read()
  assert.equal(proposal.walks, 12)
  assert.deepEqual(read(), proposal)
  r.api.nav.travel.net.incident({ x: 12, y: 64, z: 0 })
  assert.equal(read(), null)
})

test('uniformly slow walking and disabled recording do not earn evidence', t => {
  const { grant, walk, read, env, r } = fixture(t)
  grant()
  for (let i = 0; i < 12; i++) walk(0.5, 0.5)
  assert.equal(read(), null)
  delete env.BOT_PATH_REVIEW
  for (let i = 0; i < 12; i++) walk()
  env.BOT_PATH_REVIEW = 'on'
  assert.equal(read(), null)
  for (let i = 0; i < 12; i++) walk()
  assert.ok(read())
  const net = r.api.nav.travel.net
  net.block(net.segments()[0].id)
  assert.equal(read(), null)
  net.unblock(net.segments()[0].id)
  assert.equal(read(), null)
})

test('current scoped consent, refusal, safety, distance and freshness all veto', t => {
  const { r, grant, walk, read, bot, env } = fixture(t)
  for (let i = 0; i < 12; i++) walk()
  assert.equal(read(), null)
  grant()
  assert.ok(read())
  for (const [obj, key, value] of [
    [env, 'BOT_PATH_REVIEW', 'off'], [r.w.approvals, 'path-review', 'denied'],
    [r.w.approvals, 'build-observatory', { status: 'denied' }], [r, 'mode', 'shadow'],
    [bot._ap.S, 'noDigAt', () => true], [bot._ap.S, 'noDigAt', undefined],
    [bot, 'blockAt', () => null], [bot, 'blockAt', () => ({ name: 'chest' })],
    [bot._memory.world, 'hazardsNear', () => [{}]], [bot.inventory, 'items', () => []],
    [bot.game, 'dimension', 'the_nether'], [bot.entity, 'position', new Vec3(9,64,0)]
  ]) {
    const old = obj[key]
    obj[key] = value
    assert.equal(read(), null, key)
    obj[key] = old
    assert.ok(read(), key)
  }
  r.X.revoke('observatory', 'build-observatory')
  assert.equal(read(), null)
  grant()
  r.c.adv(25 * HOUR)
  walk()
  assert.equal(read(), null)
})
