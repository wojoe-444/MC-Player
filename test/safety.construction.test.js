'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { Vec3 } = require('vec3')
const { mockBot } = require('./mock-bot')
const { Scheduler, PRIORITY } = require('../brain/scheduler')
const register = require('../brain/safety')
const { protectedCells } = require('../brain/safety/construction')
const P = require('../brain/autopilot/project')
const templates = require('../brain/autopilot/projecttemplates')
const trial = require('../tools/offline/lib/project-trial')

function rig(t, root) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'safety-light-'))
  t.after(() => fs.rmSync(dir, { recursive: true }))
  for (const k of ['AUTOPILOT_PROJECT_EXECUTE', 'AUTOPILOT_PROJECTS']) {
    const old = process.env[k]
    process.env[k] = 'on'
    t.after(() => { if (old == null) delete process.env[k]; else process.env[k] = old })
  }
  const mine = root === 'mining-base'
  const id = { world: 'safety-test', player: 'solo' }
  const permit = { ...id, ...trial.scenario(root).projectTrial.permit }
  const approved = mine ? ['build-mining-base', 'build-storage-room'] : ['build-observatory']
  const spec = templates.make(root, { physical: true, site: permit.site, approved })
  const { graph } = P.addProject(P.blankGraph(), spec, 1)
  const checkpoint = { ...id, v: P.SCHEMA, graph }
  const statePath = f => path.join(dir, f)
  const write = (name, obj) => fs.writeFileSync(statePath(name + '.json'), JSON.stringify(obj))
  const save = () => { write('autopilot-projects', checkpoint); write('project-solo', permit) }
  save()
  const [x, z] = mine ? [2, 3] : [4, 4]
  const bot = mockBot({ pos: [x + .5, 64, z + .5] })
  bot.give('torch', 64)
  bot.give('iron_pickaxe')
  bot.heldItem = bot.inventory.items().find(i => i.name === 'iron_pickaxe')
  for (let a = -3; a <= 8; a++) for (let b = -3; b <= 9; b++) bot.setBlock(a, 63, b, 'stone')
  bot.setBlock(x, 66, z, 'oak_planks')
  const clicks = []
  bot.placeBlock = async (floor, face) => {
    const p = floor.position.plus(face)
    clicks.push([p.x, p.y, p.z])
    bot.setBlock(p.x, p.y, p.z, bot.heldItem.name)
  }
  let now = 100000
  const api = { bot, goals: bot.goals, scheduler: new Scheduler(), PRIORITY, say() {}, log() {},
    statePath, now: () => now, worldId: () => id.world, profile: { get: () => ({ name: 'Solo' }) },
    commands: { add() {} }, canSee: () => true }
  const scan = async rt => { rt.scan(); await new Promise(resolve => setImmediate(resolve)) }
  return { api, bot, clicks, permit, graph, checkpoint, save, write, scan, advance: () => { now += 5000 } }
}

for (const root of ['observatory', 'mining-base']) {
  test(root + ' first safety scan and fresh registration after restart avoid the field collision', async t => {
    const { api, bot, clicks, scan } = rig(t, root)
    const expected = root === 'observatory' ? [5,64,4] : [2,64,4]
    for (let i = 0; i < 2; i++) {
      const { rt } = register(api) // no pilot or scheduler step yet
      await scan(rt)
      assert.deepEqual(clicks, [expected])
      assert.equal(bot.heldItem.name, 'iron_pickaxe')
      assert.deepEqual(rt.light.stat.last.at, new Vec3(...expected))
      assert.equal(bot.blockAt(bot.entity.position.floored()).name, 'air')
      bot.setBlock(...clicks.pop(), 'air')
    }
  })
  test(root + ' exact layout including air, clearance, and adjacent controls', t => {
    const { api } = rig(t, root)
    const reserved = protectedCells(api)
    for (const [x,y,z] of trial.cells(root)) assert.ok(reserved(new Vec3(x,y,z)))
    for (const p of [[-1,64,0],[0,63,0],[0,67,0],[root === 'observatory' ? 5 : 4,64,0],
      [0,64,root === 'observatory' ? 6 : 4],[2,85,3]]) assert.equal(reserved(new Vec3(...p)), false)
    assert.equal(reserved(new Vec3(2,85,2)), root === 'observatory')
  })
}

test('no visible alternative leaves unknown blocks alone and retries outside the plot', async t => {
  const { api, bot, clicks, scan, advance } = rig(t, 'observatory')
  bot.setBlock(4,64,4,'barrel')
  bot.setBlock(5,64,4,'chest')
  bot._ladderWork = { x: 4, z: 6, top: 70, bottom: 60 }
  api.canSee = b => b.position.z === 6
  const { rt } = register(api)
  await scan(rt)
  assert.deepEqual(clicks, [])
  assert.equal(bot.blockAt(new Vec3(4,64,4)).name, 'barrel')
  assert.equal(bot.blockAt(new Vec3(5,64,4)).name, 'chest')
  advance()
  bot.entity.position = new Vec3(5.5,64,6.5)
  bot.setBlock(5,66,6,'stone')
  await scan(rt)
  assert.deepEqual(clicks, [[5,64,6]])
})

test('approval during equip protects even a forced call, explicit denial releases immediately', async t => {
  const { api, bot, clicks, permit, save, write } = rig(t, 'mining-base')
  permit.status = 'pending'
  save()
  register(api)
  bot.once('heldItemChanged', () => { permit.status = 'granted'; save() })
  assert.ok((await api.safety.lightHere({ force: true })).ok)
  write('project-approvals', { 'build-storage-room': 'denied' })
  assert.ok((await api.safety.lightHere({ force: true })).ok)
  assert.deepEqual(clicks, [[2,64,4],[2,64,3]])
})

test('only the scoped, active, unclaimed, current-player physical plan reserves cells', t => {
  const { api, graph, checkpoint, permit, save, write } = rig(t, 'mining-base')
  const p = graph.projects['mining-base']
  const check = (obj, k, v) => {
    const old = obj[k]
    obj[k] = v
    save()
    assert.equal(protectedCells(api), null, k + '=' + v)
    obj[k] = old
    save()
  }
  check(permit, 'world', 'other')
  check(checkpoint, 'player', 'other')
  check(checkpoint, 'v', P.SCHEMA + 1)
  check(permit, 'site', [0,64,1])
  check(permit, 'storage', [1,64,3])
  check(permit, 'status', 'revoked')
  check(api.bot.game, 'dimension', 'the_nether')
  check(p, 'owner', 'other')
  check(p, 'agents', ['solo'])
  for (const s of ['paused','cancelled','done','invalid']) check(p, 'status', s)
  check(graph.claims, 'storage-room', { agent: 'other' })
  check(graph.nodes['storage-room'], 'consumes', {})
  check(process.env, 'AUTOPILOT_PROJECT_EXECUTE', 'off')
  check(process.env, 'AUTOPILOT_PROJECTS', 'shadow')
  const key = 'build-storage-room', scope = p.approved[key].scope
  delete p.approved[key]
  save()
  assert.equal(protectedCells(api), null)
  write('project-approvals', { [key]: { status: 'granted', scope: 'elsewhere' } })
  assert.equal(protectedCells(api), null)
  write('project-approvals', { [key]: { status: 'granted', scope } })
  assert.ok(protectedCells(api))
  fs.writeFileSync(api.statePath('autopilot-projects.json'), '{')
  assert.equal(protectedCells(api), null)
  assert.equal(fs.readFileSync(api.statePath('autopilot-projects.json'), 'utf8'), '{')
})

test('runtime replan persists protection across restart and revoke releases the same cell', async t => {
  const { api, bot, clicks, scan } = rig(t, 'mining-base')
  const S = { bot, block: p => bot.blockAt(p), v: (...a) => new Vec3(...a), count: () => 0 }
  const projects = require('../brain/autopilot/projects')({}, S, {}, api)
  const status = projects.status()
  assert.equal(status.error, undefined)
  assert.ok(status.stats.saves > 0)
  await scan(register(api).rt)
  assert.deepEqual(clicks, [[2,64,4]])
  bot.setBlock(2,64,4,'air')
  assert.ok(projects.revoke('mining-base', 'build-storage-room').ok)
  await scan(register(api).rt)
  assert.deepEqual(clicks, [[2,64,4],[2,64,3]])
})

test('construction does not override combat, sleep, digging, or the open-window guard', async t => {
  const { api, bot, clicks, scan } = rig(t, 'observatory')
  const submitted = []
  api.scheduler.submit = task => submitted.push(task.name) // no combat loop on a frozen clock
  const { rt } = register(api)
  for (const k of ['targetDigBlock','currentWindow','isSleeping']) {
    bot[k] = true
    await scan(rt)
    bot[k] = false
  }
  bot.entities[1] = { id: 1, type: 'hostile', name: 'zombie', position: new Vec3(10,64,4) }
  rt.setMode('warn')
  await scan(rt)
  assert.ok(submitted.includes('safety'))
  assert.deepEqual(clicks, [])
  delete bot.entities[1]
  await scan(rt)
  assert.deepEqual(clicks, [[5,64,4]])
})
