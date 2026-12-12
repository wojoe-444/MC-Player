'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs'), path = require('node:path'), os = require('node:os')
const { EventEmitter } = require('node:events')
const { Vec3 } = require('vec3')
const World = require('prismarine-world/src/worldsync')
const { goals } = require('mineflayer-pathfinder')
const mc = require('minecraft-data')('1.21.6')
const { Recipe } = require('prismarine-recipe')('1.21.6')
const v = (...a) => new Vec3(...a)
const shape = [[0, 0, 0, 1, 1, 1]]

function rig(t, root = 'observatory', trial = null, arm, projectTestProvider) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'project-solo-'))
  const dir = trial ? path.join(tmp,'bot','brain','state') : tmp
  fs.mkdirSync(dir, { recursive: true })
  const saved = { ...process.env }
  process.env.AUTOPILOT_PROJECTS = process.env.AUTOPILOT_PROJECT_EXECUTE = 'on'
  t.after(() => {
    for (const k of ['OFFLINE_PROJECT_ARM','AUTOPILOT_PROJECTS','AUTOPILOT_PROJECT_EXECUTE','BOT_WORLD_ID','BENCH_NAME','OFFLINE_PROJECT_TRIAL']) {
      if (saved[k] == null) delete process.env[k]
      else process.env[k] = saved[k]
    }
    fs.rmSync(tmp, { recursive: true })
  })
  let now = 50000
  const api = { projectTestProvider, statePath: f => path.join(dir, f), worldId: 'trial456', now: () => now }
  const mine = root === 'mining-base'
  const permit = { world: api.worldId, player: 'solo', project: root, status: 'granted', site: [0,64,0],
    dimension: 'overworld', storage: [1,64,2], furnace: [-2,64,1], table: [-2,64,2], sources: {}, survey: {} }
  const write = () => fs.writeFileSync(api.statePath('project-solo.json'), JSON.stringify(permit))
  const blocks = new Map(), bag = { raw_iron: 1 }, placed = new Set()
  const put = (a, name) => blocks.set(v(...a).toString(), name)
  put([2,66,mine ? 4 : 6], 'stone')
  put(permit.furnace, 'furnace')
  put(permit.table, 'crafting_table')
  for (const [name, n, x] of [['sand',12,10],['oak_log',4,16],['stone',40,23],['coal_ore',2,32]]) {
    const list = permit.sources[name] = []
    permit.survey[name] = [x,64,0]
    for (let dx = -3; dx <= 3; dx++) for (let dz = -3; dz <= 3; dz++) {
      if ((!dx && !dz) || dx*dx + dz*dz > 13 || list.length >= n) continue
      const a = [x+dx,64,dz]
      list.push(a)
      put(a, name)
    }
  }
  if (!trial) write()
  else {
    const PT = require('../tools/offline/lib/project-trial')
    const env = require('../tools/offline/lib/runner').botEnv(tmp, 25620)
    fs.writeFileSync(api.statePath('profile.json'), JSON.stringify(require('../bots/ozo/profile.json')))
    PT.prepare(trial.projectTrial, tmp, env)
    for (const k of ['BOT_WORLD_ID','BENCH_NAME','OFFLINE_PROJECT_TRIAL']) process.env[k] = env[k]
    api.profile = require('../brain/profile').createProfile({ stateDir: dir, botName: env.BENCH_NAME })
    delete api.worldId
    blocks.clear()
    for (const [x,y,z,b] of trial.projectTrial.stage) put([x,y,z], b.split('[')[0])
    delete bag.raw_iron
    Object.assign(bag, Object.fromEntries(trial.items))
  }
  const world = new World()
  world.getBlock = p => {
    const name = blocks.get(p.floored().toString()) || (p.y < 64 ? 'stone' : 'air')
    return { position: p.floored(), name, boundingBox: name === 'air' ? 'empty' : 'block', shapes: name === 'air' ? [] : shape }
  }
  const items = () => Object.keys(bag).filter(k => bag[k]).map(name => ({ name, count: bag[name] }))
  let ore = 0, input = 0, fuel = 0, output = 0, opens = 0, heat = 0
  function advance(ms) {
    now += ms
    if (input && fuel) {
      heat += ms
      while (input && heat >= 10000) {
        heat -= 10000
        input--
        output++
        if (input === 4 || !input) fuel--
      }
    }
  }
  const bot = Object.assign(new EventEmitter(), { username: 'solo', version: '1.21.6', registry: mc,
    game: { dimension: 'overworld', minY: -64, height: 384 }, health: 20, food: 20, time: { timeOfDay: 6000 },
    entity: { position: v(-3.5,64,.5) }, inventory: { items }, world, findBlocks: () => [], canDigBlock: () => true,
    dig(b) {
      blocks.delete(b.position.toString())
      const k = ({ stone: 'cobblestone', coal_ore: 'coal' })[b.name] || b.name
      bag[k] = (bag[k] || 0) + 1
    },
    recipesFor: id => Recipe.find(id),
    craft(r) { for (const d of r.delta) { const k = mc.items[d.id].name; bag[k] = (bag[k] || 0) + d.count } },
    equip(it) { bot.heldItem = it },
    placeBlock(b, face) {
      const p = b.position.plus(face)
      assert.equal(world.getBlock(p).name, 'air')
      assert.ok(!placed.has(p.toString()))
      blocks.set(p.toString(), bot.heldItem.name)
      bag[bot.heldItem.name]--
      placed.add(p.toString())
    },
    lookAt() { bot.entity.pitch = Math.PI / 2 },
    openFurnace: () => ({
      inputItem: () => input && { name: 'sand', count: input }, fuelItem: () => fuel && { name: 'coal', count: fuel },
      outputItem: () => output && { name: 'glass', count: output },
      putInput(id, m, n) { bag.sand -= n; input += n },
      putFuel(id, m, n) { bag.coal -= n; fuel += n },
      takeOutput() { bag.glass = (bag.glass || 0) + output; output = 0 },
      close() {}
    }),
    openContainer() {
      opens++
      return { inventoryStart: 27, containerItems: () => [{ name: 'raw_iron', count: ore }],
        deposit() { bag.raw_iron--; ore++ }, close() {} }
    }
  })
  let S = { bot, v, goals, items, eye: () => bot.entity.position.offset(0,1.62,0), block: world.getBlock,
    hostilesNear: () => [], foodPoints: () => 20, freeSlots: () => 10, aborted: () => false, isNight: () => false,
    equipFor: () => true, noDigAt: () => false, check() {}, progress() {}, isAbort: () => false,
    count: name => bag[name] || 0, canSee: b => world.raycast(S.eye(), b.position.offset(.5,.5,.5).minus(S.eye()).normalize(), 5)?.position.equals(b.position),
    wait: advance, goto(g,o) {
      assert.equal(o.escalate, false)
      assert.equal(o.dig, false)
      bot.entity.position = v(g.x+.5,g.y,g.z+.5)
      return { ok: true }
    } }
  if (trial) {
    bot.username = 'OzoOffline'
    bot.findBlock = () => null
    bot.entity.position = v(...trial.start)
    bot.findBlocks = () => [v(-32,64,4)]
    bot.inventory.slots = []
    bot.getEquipmentDestSlot = () => 0
    bot.entities = {}; bot.clickWindow = () => {}; t.after(() => { clearInterval(bot._resyncTimer); clearInterval(bot._hotbarTimer) })
    const skills = require('../brain/autopilot/skills')({ bot, api, log: () => {} })
    S = Object.assign(skills, S, { count: skills.count, skyVisible: () => true })
  }
  if (arm) process.env.OFFLINE_PROJECT_ARM = arm
  const r = { dir, bag, bot, S, placed, permit, write, put, opens: () => opens, input: () => input,
    restart() {
      const M = {}, log = (tag, message) => { if (trial && tag === 'GOAL_NEED_ERR') assert.fail(message) }
      const G = r.G = require('../brain/autopilot/goals')(S, M, api, log)
      try { require('../brain/autopilot/plan')(G, S, M, api, log) } finally { G.dispose() }
      r.X = G.projects
      r.step = G.steps.find(s => s.id === 'project-solo')
      assert.ok(r.step)
      // Keep production ordering, picker and step bookkeeping. Other chores are satisfied.
      if (!trial) for (const s of G.steps) if (s !== r.step) s.need = () => false
      G.onStepEnd = e => { r.event = e }
    },
    async next() {
      if (!trial) r.G.cool = {}
      assert.equal(r.G.pick()?.id, 'project-solo', JSON.stringify(r.X.status()))
      await r.G.step()
      assert.equal(r.event.out, 'ok', r.event.why)
    } }
  r.restart()
  if (trial) return r
  assert.ok(r.X.begin(root, { physical: true, site: permit.site }).ok)
  assert.equal(r.step.need(), false)
  for (const k of mine ? ['build-mining-base','build-storage-room'] : ['build-observatory']) assert.ok(r.X.grant(root,k,'fixture').ok)
  return r
}

function field(t, root, mode) {
  return rig(t, root, require('../tools/offline/lib/project-trial').scenario(root, mode))
}

test('restart with stale progress, real cooldown and obstruction keeps the chest and kit at the site', async t => {
  const r = field(t, 'mining-base', 'restart')
  const digs = []
  r.bot.dig = b => digs.push(b.name)
  for (let i = 0; i < 8 && !r.placed.size; i++) await r.next()
  assert.equal(r.placed.size, 1)
  const file = path.join(r.dir, 'autopilot-projects.json')
  const saved = JSON.parse(fs.readFileSync(file))
  saved.progress = { 'storage-room': { pct: 100, at: 1 }, 'mining-base': { pct: 100, at: 1 } }
  fs.writeFileSync(file, JSON.stringify(saved))
  r.restart()
  await r.next()
  assert.equal(r.placed.size, 2)
  r.G.cool['project-solo'] = Date.now() + 30000
  const step = id => r.G.steps.find(s => s.id === id)
  r.bot.findBlocks = ({ matching }) => matching.includes(mc.blocksByName.chest.id) ? [] : [v(-32,64,4)]
  assert.ok(step('tool-kit').need())
  assert.ok(step('storage').need())
  assert.equal(r.S.projectBill().oak_planks, 6)
  const block = r.S.block
  r.S.block = () => null
  assert.equal(r.S.projectBill().oak_planks, 8, 'unloaded roof gives no placement credit')
  r.S.block = block
  assert.equal(await r.S.placeAgainst(block(v(-28,63,3)), v(0,1,0), 'chest'), false)
  assert.equal(await r.S.digBlock(block(v(1,63,3)), { force: true }), false)
  const before = { ...r.bag }
  await r.G.step()
  assert.equal(r.G.lastStep, 'project-wait')
  // Simulate a blocked plot. The original job cools down again after failing.
  r.put([2,64,3], 'torch')
  r.G.cool['project-solo'] = 0
  await r.G.step()
  assert.match(r.event.why, /occupied cell/)
  assert.ok(r.G.cool['project-solo'] > Date.now())
  for (const id of ['tool-kit','storage','restock','iron','stone','wood-stock','iron-smelt','stash','furnace','pursue']) {
    assert.equal(await step(id).run(), false, id)
  }
  assert.equal(r.G.pick(), null)
  assert.equal(r.opens(), 0)
  assert.deepEqual(r.bag, before)
  assert.equal(r.bag.chest, 1)
  r.put([2,64,3], 'air')
  r.G.cool['project-solo'] = 0
  for (let i = 0; i < 28; i++) await r.next()
  assert.equal(r.X.status().projects[0].state, 'done')
  assert.equal(r.S.block(v(1,64,2)).name, 'chest')
  assert.equal(r.bag.chest, 0)
  assert.equal(r.bag.raw_iron, 0)
  assert.equal(r.placed.size, 29)
  assert.deepEqual(digs, [])
  assert.equal(await step('stone').run(), false)
})

test('real stick recipe respects remaining roof planks, permits surplus, and cannot burn the glass fuel', async t => {
  const r = field(t, 'observatory', 'stocked')
  await r.next()
  await r.next()
  assert.equal(r.S.fuelPlan(), null)
  // Roof order can change. Exercise the same three-plank reservation.
  for (let i = 0; i < 60 && r.bag.oak_planks > 3; i++) await r.next()
  assert.equal(r.bag.oak_planks, 3)
  r.restart()
  const { bot, S, bag } = r
  bot.inventory.count = id => bag[mc.items[id].name] || 0
  bot.recipesAll = id => Recipe.find(id).filter(rec => rec.delta.some(d => d.id === mc.itemsByName.oak_planks.id))
  bot.recipesFor = bot.recipesAll
  S.tableNear = () => null
  S.resyncInventory = async () => {}
  assert.equal(await S.craft('stick', 4), false)
  assert.equal(bag.oak_planks, 3)
  bag.oak_planks += 2
  assert.equal(await S.craft('stick', 4), true)
  assert.equal(bag.oak_planks, 3)
  assert.equal(bag.stick, 4)
  assert.equal(await S.craft('stick', 8), false)
  assert.equal(bag.oak_planks, 3)
})

test('a missing trial checkpoint cannot authorize routine supply work', async t => {
  const r = field(t, 'mining-base', 'stocked')
  fs.unlinkSync(path.join(r.dir, 'autopilot-projects.json'))
  r.restart()
  assert.equal(r.step.need(), false)
  assert.equal(r.G.pick(), null)
  assert.equal(r.S.projectBill().oak_log, 4)
  assert.equal(r.S.projectBill().cobblestone, 20)
  assert.equal(r.S.projectBill().raw_iron, 1)
  assert.equal(r.S.fuelPlan(), null)
})

test('sleep, eating, free time and unrelated berry picking remain eligible while the site is blocked', async t => {
  const { G, S, bot, bag, put } = field(t, 'mining-base', 'restart')
  put([2,64,3], 'torch')
  G.cool['project-solo'] = Date.now() + 60000
  bot.food = 10
  assert.equal(G.pick().id, 'eat')
  bot.food = 20
  S.isNight = () => true
  assert.equal(G.pick().id, 'night-home')
  S.isNight = () => false
  bot.time.day = 2
  G.brief = { at: new Date().toISOString(), until: Date.now() + 60000, focus: ['tool-kit', 'iron'],
    freeTime: { choice: 'wander' } }
  assert.equal(G.pick().id, 'whimsy')
  const walks = []
  S.goto = (g, opts) => { walks.push(opts); return { ok: true } }
  await G.step()
  assert.equal(G.state.whimsyDay, 2)
  assert.equal(walks.length, 1)
  assert.equal(walks[0].dig, false)
  assert.equal(walks[0].escalate, false)
  const bush = v(-30,64,1)
  const block = S.block
  S.block = p => bush.equals(p) ? { name: 'sweet_berry_bush', metadata: 3, position: p } : block(p)
  bot.findBlocks = ({ matching }) => matching.includes(mc.blocksByName.sweet_berry_bush.id) ? [bush] : []
  bot.activateBlock = () => { bag.sweet_berries = 2 }
  S.pickup = async () => {}
  assert.equal(G.pick().id, 'berries')
  await G.step()
  assert.equal(bag.sweet_berries, 2)
  assert.equal(bag.oak_log, 4)
})

test('a newly recovered log cancels the dig even when the patch is permitted', async t => {
  const r = field(t, 'observatory', 'shortage')
  r.S.equipFor = () => { r.bag.oak_log = 1; return true }
  assert.equal(await r.step.run(), false)
  assert.match(r.G.stepWhy, /shortage changed/)
  assert.equal(r.bag.oak_log, 1)
  await r.next()
  assert.equal(r.bag.oak_planks, 4)
})

test('withdrawn permit cannot redirect shortages to ordinary mining or chest searches, even without trial focus', async t => {
  const r = field(t, 'mining-base', 'shortage')
  delete process.env.OFFLINE_PROJECT_TRIAL
  r.restart()
  const file = path.join(r.dir, 'project-solo.json')
  const permit = JSON.parse(fs.readFileSync(file))
  const digs = [], dig = r.bot.dig
  r.bot.dig = b => { digs.push(b.position.toString()); dig(b) }
  assert.equal(r.G.pick().id, 'project-solo')
  const equip = r.S.equipFor
  r.S.equipFor = () => { fs.unlinkSync(file); return true }
  assert.equal(await r.step.run(), false)
  assert.deepEqual(digs, [])
  assert.ok(r.G.steps.find(s => s.id === 'restock').need())
  assert.equal(r.G.pick(), null)
  r.S.equipFor = equip
  fs.writeFileSync(file, JSON.stringify({ ...permit, sources: {} }))
  assert.equal(await r.step.run(), false)
  assert.match(r.G.stepWhy, /needs approved oak_log/)
  assert.deepEqual(digs, [])
  fs.writeFileSync(file, JSON.stringify(permit))
  await r.next()
  assert.equal(digs.length, 1)
  assert.ok(permit.sources.oak_log.some(a => v(...a).toString() === digs[0]))
  r.X.setMode('shadow')
  assert.equal(r.G.pick().id, 'restock')
  r.X.setMode('off')
  assert.equal(r.G.pick().id, 'restock')
})

for (const root of ['observatory','mining-base']) test(root + ' reuses visible supports across restart and leaves an exit', async t => {
  const mine = root === 'mining-base'
  const r = field(t, root, mine ? 'restart' : 'stocked')
  const cells = require('../brain/autopilot/projectsolo').blueprint(root,v(0,64,0))
  const path = points => points.slice(1).reduce((n,p,i) => n + p.distanceTo(points[i]),0)
  const route = [], go = r.S.goto
  r.S.goto = async (...args) => {
    const result = await go(...args)
    if (r.placed.size) route.push(r.bot.entity.position)
    return result
  }
  for (let i = 0; i < 120 && r.placed.size < cells.length; i++) {
    const before = r.placed.size
    await r.next()
    if (!r.placed.size) continue
    assert.equal(r.placed.size, before + 1)
    if (!before) {
      route.push(r.bot.entity.position)
      r.restart()
    }
  }
  assert.equal(r.placed.size, cells.length)
  for (const c of cells) assert.equal(r.S.block(c.pos).name, c.item)
  for (const z of [0,1,2]) for (const y of [64,65]) assert.equal(r.S.block(v(2,y,z)).name,'air')
  await r.next()
  assert.equal(r.X.status().projects[0].state,'done')
  const old = path([...cells.map(c => c.stand),v(2,64,2)])
  t.diagnostic(JSON.stringify({old,travel:path(route)}))
  assert.ok(path(route) < old / 2)
})

test('lost sight during equip prevents a click and a fresh scan resumes', async t => {
  const r = field(t,'mining-base','restart')
  const equip = r.bot.equip, raycast = r.bot.world.raycast
  r.bot.equip = async (it, slot) => {
    await equip.call(r.bot,it,slot)
    if (it.name === 'oak_planks') r.bot.world.raycast = () => null
  }
  for (let i = 0; i < 10; i++) {
    await r.G.step()
    if (r.event.out !== 'ok') break
  }
  assert.match(r.event.why,/no visible support/)
  assert.equal(r.placed.size,0)
  r.bot.equip = equip
  r.bot.world.raycast = raycast
  r.restart()
  await r.next()
  assert.equal(r.placed.size,1)
})

for (const root of ['observatory','mining-base']) test(root + ' development stage reloads through the real picker with chores enabled', async t => {
  const sc = require('../tools/offline/lib/project-trial').scenario(root, 'shortage')
  const r = rig(t,root,sc)
  const total = root === 'observatory' ? 60 : 29
  assert.equal(r.step.need(), true)
  r.bot.food = 12
  assert.equal(r.G.pick().id,'eat')
  r.bot.food = 20
  for (let i = 0; i < 120 && r.placed.size < total; i++) {
    await r.next()
    if (r.placed.size === 3) r.restart()
  }
  assert.equal(r.placed.size,total)
  await r.next()
  assert.equal(r.X.status().projects[0].state,'done')
})

test('solo observatory from surface resources, restart in furnace and mid-roof, obstructed then clear view', async t => {
  const r = rig(t)
  for (let i = 0; i < 80 && !r.input(); i++) await r.next()
  assert.equal(r.input(), 12)
  r.restart()
  for (let i = 0; i < 45 && r.placed.size < 11; i++) await r.next()
  assert.equal(r.placed.size, 11)
  r.restart()
  assert.equal(r.X.status().nodes.glass.want, r.bag.glass)
  for (let i = 11; i < 60; i++) await r.next()
  assert.equal(r.placed.size, 60)
  r.put([2,90,2], 'stone')
  await r.next()
  assert.equal(r.X.status().projects[0].state, 'broken')
  r.put([2,90,2], 'air')
  r.bot.entity.pitch = 0
  const look = r.bot.lookAt
  r.bot.lookAt = () => {}
  assert.equal(await r.step.run(), false)
  assert.match(r.G.stepWhy, /looking up/)
  r.bot.lookAt = look
  await r.next()
  const st = r.X.status()
  assert.equal(st.projects[0].status, 'done')
  assert.equal(st.receipt.got, 1)
  assert.equal(st.receipt.liveMs, 10000)
  assert.equal(r.step.need(), false)
})

test('mining base crafts and places its own storage, reopens it to verify ore', async t => {
  const r = rig(t, 'mining-base')
  for (let i = 0; i < 70 && r.placed.size < 29; i++) await r.next()
  assert.equal(r.placed.size, 29)
  const wait = r.S.wait
  r.S.wait = ms => { wait(ms); if (ms === 1000) r.bot.food = 2 }
  assert.equal(await r.step.run(), false)
  assert.equal(r.X.status().projects[0].state, 'warming')
  assert.equal(r.bag.raw_iron, 0)
  r.S.wait = wait
  wait(86400000)
  r.bot.food = 20
  r.restart()
  await r.next()
  assert.equal(r.X.status().receipt.liveMs, 10000)
  assert.equal(r.X.status().projects[0].status, 'done')
  assert.equal(r.opens(), 4)
  assert.equal(r.bag.raw_iron, 0)
})


test('off, shadow, wrong site, wrong world, revoked permission, hunger, night and free time all yield', async t => {
  const r = rig(t)
  assert.ok(r.step.need())
  process.env.AUTOPILOT_PROJECT_EXECUTE = 'off'
  assert.equal(r.step.need(), false)
  process.env.AUTOPILOT_PROJECT_EXECUTE = 'on'
  r.X.setMode('shadow')
  assert.equal(r.step.need(), false)
  r.X.setMode('on')
  for (const [key, value] of [['site',[1,64,0]],['world','elsewhere'],['player','someone'],['status','denied']]) {
    const old = r.permit[key]
    r.permit[key] = value
    r.write()
    assert.equal(r.step.need(), false)
    r.permit[key] = old
    r.write()
  }
  r.bot.food = 4
  assert.equal(r.step.need(), false)
  r.bot.food = 20
  r.bot.time.timeOfDay = 14000
  assert.equal(r.step.need(), false)
  r.bot.time.timeOfDay = 6000
  const whimsy = r.G.steps.find(s => s.id === 'whimsy')
  whimsy.need = () => true
  assert.equal(r.G.pick().id, 'whimsy')
  assert.equal(r.step.need(), false)
  whimsy.need = () => false
  r.G.steps.find(s => s.id === 'eat').need = () => true
  assert.equal(r.G.pick().id, 'eat')
  const go = r.S.goto
  r.S.goto = async (...args) => {
    const out = await go(...args)
    r.X.revoke('observatory','build-observatory')
    return out
  }
  assert.equal(await r.step.run(), false)
  assert.equal(r.bag.oak_log, undefined)
  assert.equal(r.step.need(), false)
})

test('a higher-priority hold survives crafting and a false craft result cannot pass', async t => {
  const r = rig(t)
  r.bag.oak_log = 1
  assert.ok(r.X.addSpec({ id: 'prior', priority: 9, root: 'hut', nodes: [
    { id: 'hut', kind: 'build', done: { k: 'structure', id: 'hut' }, consumes: { oak_log: 1 }, needs: [] }
  ] }).ok)
  assert.equal(r.X.reserved().oak_log, 1)
  await r.next()
  assert.equal(r.bag.oak_log, 2)
  const craft = r.bot.craft
  r.bot.craft = () => true
  assert.equal(await r.step.run(), false)
  assert.match(r.G.stepWhy, /craft delta/)
  r.bot.craft = craft
  await r.next()
  assert.equal(r.bag.oak_log, 1)
  assert.equal(r.bag.oak_planks, 4)
})

test('a hidden supply, occupied plot, foreign furnace and unacknowledged placement stop work', async t => {
  const r = rig(t)
  const see = r.S.canSee
  r.S.canSee = () => false
  assert.equal(await r.step.run(), false)
  assert.match(r.G.stepWhy, /no visible/)
  r.S.canSee = see
  r.put([2,66,5], 'barrel')
  assert.equal(await r.step.run(), false)
  assert.match(r.G.stepWhy, /occupied/)
  r.put([2,66,5], 'air')
  Object.assign(r.bag, { oak_planks: 8, cobblestone: 40, sand: 12, coal: 2 })
  let closed = false
  r.bot.openFurnace = () => ({ inputItem: () => ({ name: 'raw_iron' }), fuelItem: () => null,
    outputItem: () => null, close() { closed = true } })
  assert.equal(await r.step.run(), false)
  assert.match(r.G.stepWhy, /foreign/)
  assert.ok(closed)
  r.bag.glass = 12
  r.bot.placeBlock = () => true
  assert.equal(await r.step.run(), false)
  assert.match(r.G.stepWhy, /placement delta/)
  assert.equal(r.placed.size, 0)
})

test('lost deposit acknowledgement survives restart without spending a second ore', async t => {
  const r = rig(t, 'mining-base')
  r.bag.raw_iron = 2
  for (let i = 0; i < 70 && r.placed.size < 29; i++) await r.next()
  const open = r.bot.openContainer
  r.bot.openContainer = () => {
    const w = open()
    const deposit = w.deposit
    w.deposit = () => { deposit(); throw Error('disconnected after transfer') }
    return w
  }
  assert.equal(await r.step.run(), false)
  assert.equal(r.bag.raw_iron, 1)
  r.bot.openContainer = open
  r.restart()
  assert.equal(r.X.status().receipt.pending, true)
  r.bag.raw_iron = 2
  assert.equal(await r.step.run(), false, 'inconsistent counts cannot confirm or repeat a deposit')
  assert.equal(r.bag.raw_iron, 2)
  r.bag.raw_iron = 1
  await r.next()
  assert.equal(r.X.status().projects[0].status, 'done')
  assert.equal(r.bag.raw_iron, 1)
})

for (const root of ['observatory','mining-base']) for (const mode of ['shortage','restart','detour']) for (const arm of ['deterministic','prediction','model']) {
  test(root + ' ' + arm + ' chooses real ' + mode + ' targets in the picker', async t => {
    const total = root === 'observatory' ? 60 : 29
    // Oppose the prediction on one template. On the other use the runner's fake-last provider.
    const first = arm === 'model' && root === 'mining-base'
    const provider = first && { propose({ id, user }) {
      const place = JSON.parse(user).options[0].place
      return { ok: true, costUsd: 0, content: { id, actions: [{ action: 'goto', args: { place } }] } }
    } }
    const r = rig(t,root,require('../tools/offline/lib/project-trial').scenario(root,mode),arm,provider)
    const moves = [], go = r.S.goto
    r.S.goto = (g,o) => {
      moves.push([g.x,g.y,g.z])
      if (mode === 'detour' && g.x === -11) for (let z = -6; z <= 6; z++)
        for (let y = 64; y <= 66; y++) r.put([-8,y,z],'bricks')
      return go(g,o)
    }
    const digs = [], dig = r.bot.dig
    r.bot.dig = b => { digs.push(b.position.toString()); return dig(b) }
    let restarted = false
    for (let i = 0; i < 140 && r.placed.size < total; i++) {
      await r.next()
      if (mode === 'restart' && !restarted && r.placed.size === 1) { r.restart(); restarted = true }
    }
    assert.equal(r.placed.size,total)
    await r.next()
    assert.equal(r.X.status().projects[0].state,'done')
    const rows = fs.readFileSync(path.join(r.dir,'project-decisions.jsonl'),'utf8').trim().split('\n').map(x => JSON.parse(x))
    const kind = { shortage:'source', restart:'roof', detour:'route' }[mode]
    const c = rows.find(x => x.event === 'choice' && x.kind === kind)
    assert.ok(c,'missing ' + kind + ' choice')
    assert.equal(c.fallback,undefined)
    assert.equal(c.index, arm === 'deterministic' || first ? 0 : arm === 'prediction' ? c.predicted : c.options.length-1)
    if (first) assert.notEqual(c.index,c.predicted)
    else if (arm !== 'deterministic') assert.notEqual(c.index,0,JSON.stringify(c))
    const [x,y,z] = c.options[c.index].pos
    if (mode === 'shortage') assert.equal(digs[0],v(x,y,z).toString())
    if (mode === 'detour') assert.ok(moves.some(a => a.join() === [x,y,z].join()))
    if (mode === 'restart') assert.equal([...r.placed][1],v(x,y+2,z).toString())
  })
}
