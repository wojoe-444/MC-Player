'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const { Vec3 } = require('vec3')
const PT = require('../tools/offline/lib/project-trial')
const { runScenario } = require('../tools/offline/lib/runner')
const world = require('../tools/offline/worlds').LEGACY_WORLD
const Fx = require('../tools/offline/lib/fixture')
const W = require('../tools/offline/lib/world')
const T = require('../tools/bench/lib/terrain')
const S = require('../tools/bench/lib/server')
const cp = require('node:child_process')
const commit = '1'.repeat(40)
const options = sc => ({ sc, world, bot: 'ozo', botRandom: 7, commit, manifest: { timeLimitSec: 900, code: { commit } } })
const blocks = list => {
  const map = new Map(list.map(([x,y,z,b]) => [[x,y,z].join(), 'minecraft:' + b.split('[')[0]]))
  return (x,y,z) => map.get([x,y,z].join()) || (y === 63 ? 'minecraft:grass_block' : 'minecraft:air')
}

test('reject other worlds, guard bypass, campaigns, time changes and altered kits before touching a bed', async () => {
  assert.throws(() => PT.scenario('observatory','--ignore-world'))
  assert.throws(() => PT.scenario('../other'))
  const o = options(PT.scenario('observatory'))
  for (const change of [{ ignoreWorld: true },{ campaign: {} },{ minutesScale: 2 },{ bot: 'smeo' },{ keep: true },{ worldUp: () => false },
    { world: { ...world, set: 'acceptance' } },{ world: { ...world, seed: 99 } },{ sc: { ...o.sc, items: [] } }]) {
    await assert.rejects(runScenario({ ...o, ...change }), /guarded disposable/)
  }
})

for (const root of ['observatory','mining-base']) {
  const mine = root === 'mining-base'
  const stats = {
    'minecraft:used': { 'minecraft:cobblestone': mine ? 20 : 40, 'minecraft:oak_planks': 8, [mine ? 'minecraft:chest' : 'minecraft:glass']: mine ? 1 : 12 },
    'minecraft:crafted': { 'minecraft:chest': mine ? 1 : 0, 'minecraft:oak_planks': mine ? 16 : 8 }
  }
  const entities = [{ id: 'minecraft:chest', x: 1, y: 64, z: 2, Items: [{ id: 'minecraft:raw_iron', count: 1 }] }]
  const done = { pid: 102, world: 'offline:fixture', player: 'solo', graph: { projects: { [root]: { status: 'done' } } }, receipt: { project: root, liveMs: 10000, got: 1, skyOpen: true } }
  const full = blocks(PT.cells(root))
  test(root + ' fixtures, independent geometry and negative scoring controls', async () => {
    for (const mode of ['stocked','restart','shortage','detour']) {
      const sc = PT.scenario(root,mode)
      PT.validate(options(sc))
      assert.ok(Fx.preCheck(Fx.plan(sc,world)).ok)
      assert.deepEqual(PT.verifyStage(sc.projectTrial,blocks(sc.projectTrial.stage)),[])
      assert.ok(PT.verifyStage(sc.projectTrial,full).length)
    }
    const actual = require('../brain/autopilot/projectsolo').blueprint(root,new Vec3(0,64,0))
    assert.equal(actual.length,mine ? 29 : 60)
    for (const { pos, item } of actual) assert.equal(full(pos.x,pos.y,pos.z),'minecraft:' + item)
    const ctx = { stats, steps: [{ step: 'project-solo' }], flags: [], samples: [] }
    const data = { completedMs: 60000, maxUseMs: 9500, setup: { world: done.world, player: done.player } }
    const pass = (changes = {}) => {
      const { mode = 'stocked', at = full, chests = entities, state = done, evidence = data, play = ctx } = changes
      return PT.score(PT.scenario(root,mode).projectTrial,evidence,play,at,chests,state,[]).every(c => c.ok)
    }
    assert.ok(pass())
    const shortage = PT.scenario(root,'shortage').projectTrial
    const mined = { 'minecraft:oak_log': mine ? 4 : 2 }
    assert.ok(pass({ mode: 'shortage', play: { ...ctx, stats: { ...stats, 'minecraft:mined': mined } } }))
    assert.equal(pass({ mode: 'shortage', at: blocks([...PT.cells(root), ...shortage.stage]),
      play: { ...ctx, stats: { ...stats, 'minecraft:mined': mined } } }),false)
    assert.ok(pass({ mode: 'detour', evidence: { ...data, barrier: { t: 500 } },
      play: { ...ctx, samples: [{ t: 5, pos: [2,64,2] }] }, at: (x,y,z) => x === -8 ? 'minecraft:bricks' : full(x,y,z) }))
    for (const change of [{ mode: 'restart' },{ mode: 'shortage' },{ mode: 'detour' },{ state: {} },
      { evidence: { ...data, completedMs: 900001 } },{ evidence: { ...data, maxUseMs: 0 } },
      { play: { ...ctx, steps: [] } },{ play: { ...ctx, stats: {} } },{ play: { ...ctx, deaths: 1 } },
      { at: blocks([]) },mine ? { chests: [] } : { at: (x,y,z) => y === 90 ? 'minecraft:stone' : full(x,y,z) }]) assert.equal(pass(change),false)
    const monitor = PT.monitor(PT.scenario(root,'detour').projectTrial)
    const cmds = []
    await monitor.sample(async c => cmds.push(c), { pos: [-30.5,64,0] }, 500)
    assert.equal(cmds.length,0)
    await monitor.sample(async c => { cmds.push(c); return 'Test passed' }, { pos: [-25,64,0] }, 800)
    assert.match(cmds[0], /unless entity .* run fill/)
    assert.equal(monitor.data.barrier.t,800)
    for (const t of [1000,2000,12000,13000]) await monitor.sample(async () => 'Test passed', { hp: 20, food: 20, day: 6000, pos: [2,64,2] }, t, { pid: 102 })
    assert.equal(monitor.data.maxUseMs,1000)
  })

  test(root + ' runner stages, restarts once and judges with simulated RCON, save and process handles', async t => {
    const sc = PT.scenario(root,'restart')
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(),'project-run-'))
    t.after(() => fs.rmSync(tmp,{ recursive: true, force: true }))
    const codeDir = path.join(tmp,'code'), bedDir = path.join(tmp,'bed'), modules = path.join(tmp,'modules')
    const write = (file,obj) => { fs.mkdirSync(path.dirname(file),{ recursive: true }); fs.writeFileSync(file,JSON.stringify(obj)) }
    write(path.join(codeDir,'bots/ozo/profile.json'),require('../bots/ozo/profile.json'))
    write(path.join(codeDir,'tools/offline/oracle.json'),{})
    fs.mkdirSync(modules)
    let now = Date.now(), inGame = false, state, joins = 0, saved = false, sample = 0, worldId
    t.mock.method(Date,'now',() => now)
    t.mock.method(global,'setTimeout',(fn,ms) => { now += ms; queueMicrotask(fn) })
    const kills = []
    t.mock.method(cp,'execFileSync',(_,args) => kills.push(Number(args[1])))
    t.mock.method(process,'kill',pid => kills.push(-pid))
    t.mock.method(cp,'spawn',(_,args,{ cwd, env }) => {
      joins++
      fs.appendFileSync(path.join(cwd, 'idle.log'), new Date(now).toISOString() + ' lag event loop stalled 2500 ms (step gather, task autopilot)\n')
      fs.appendFileSync(path.join(cwd, 'join.log'), `SUPERVISOR started join.js pid ${100 + joins} at ${new Date(now).toISOString()}\n`)
      if (joins === 1) fs.appendFileSync(path.join(cwd, 'join.log'),
        `SUPERVISOR join.js exited (code 1) after 1s; restarting in 6s\nSUPERVISOR started join.js pid 201 at ${new Date(now).toISOString()}\n`)
      assert.equal(args[0],path.join(cwd,'run.js'))
      assert.equal(env.AUTOPILOT_PROJECT_EXECUTE,'on')
      assert.equal(env.PENDING_CMD,undefined)
      assert.equal(fs.existsSync(path.join(cwd,'tools/offline')),false)
      state = path.join(cwd,'brain/state')
      if (root === 'mining-base') {
        assert.equal(env.OFFLINE_PROJECT_ARM,'prediction')
        write(path.join(state,'project-decisions.jsonl'), { arm:'prediction', event:'choice', kind:'roof',
          decisionMs: 2, index: 1, predicted: 1, options: [{ ms: 5 },{ ms: 3 }] })
      } else assert.equal(env.OFFLINE_PROJECT_ARM,undefined)
      const permit = JSON.parse(fs.readFileSync(path.join(state,'project-solo.json')))
      assert.equal(permit.world,env.BOT_WORLD_ID)
      worldId = permit.world
      assert.equal(permit.player,'solo')
      assert.equal(permit.mode,undefined)
      const file = path.join(state,'autopilot-projects.json')
      const graph = JSON.parse(fs.readFileSync(file))
      if (joins === 2) assert.equal(graph.pid,101)
      write(file,{ ...graph, pid: 100 + joins })
      write(path.join(state,'runlog/steps.jsonl'),{ step: 'project-solo', t: now })
      write(path.join(state,'journal/2026-12-12.jsonl'),{ at: new Date(now).toISOString(), k: 'result', step: 'project-solo', out: 'ok', why: 'placed cobblestone at (0, 64, 0)' })
      return { pid: 1000 + joins, exitCode: null }
    })
    t.mock.method(T,'blockCounts',() => ({}))
    t.mock.method(T,'openRegions',() => ({ chunk: () => ({ block_entities: entities }), close() {} }))
    t.mock.method(W,'blocks',() => ({ at: saved ? full : blocks(sc.projectTrial.stage), close() {} }))
    t.mock.method(W,'pillars',() => [])
    t.mock.method(S,'start',async o => {
      assert.equal(o.seed,7)
      assert.equal(o.serverIp,'127.0.0.1')
      const cmd = async c => {
        if (c === 'tick unfreeze') inGame = true
        if (c.startsWith('execute if')) return 'Test passed'
        if (c.endsWith(' Pos')) {
          if (inGame && ++sample === 16) write(path.join(state,'autopilot-projects.json'),{ ...done, world: worldId })
          return !inGame ? '[-30.5d, 64.0d, 0.5d]' : '[2.5d, 64.0d, 2.5d]'
        }
        if (c.endsWith(' Inventory')) return '[' + sc.items.map(([i,n]) => '{id: "minecraft:' + i + '", count: ' + n + '}').join(', ') + ']'
        if (c === 'time query daytime') return 'The time is 6000'
        if (/ Health$| foodLevel$/.test(c)) return '20'
        return ''
      }
      return { rcon: { cmd }, stop: async () => {
        saved = true
        write(path.join(o.dir,'world/stats',S.offlineUuid('OzoOffline') + '.json'),{ stats })
      } }
    })
    const o = { ...options(sc), codeDir, bedDir, modules }
    if (root === 'mining-base') {
      const profile = { ...require('../tools/offline/lib/manifest').profileInfo(codeDir),
        effective: PT.profile(require('../bots/ozo/profile.json')) }
      o.manifest = require('../tools/offline/lib/project-comparison').plan({ commit,profile,deps:{},bedVersion:'test' })
        .runs.find(s => s.root === root && s.mode === 'restart' && s.arm === 'prediction').manifest
    }
    const result = await runScenario(o)
    if (root === 'mining-base') assert.equal(result.project?.strategy?.choices[0].index,1,JSON.stringify(result))
    assert.equal(result.pass,true,JSON.stringify(result))
    // Field diagnostics are kept beside the independent checks, never inside them, and carry no private identifiers.
    const field = result.project.field
    assert.equal(field.version,1,JSON.stringify(field))
    assert.equal(field.error,undefined)
    assert.equal(field.cells.wrong,0)
    assert.equal(field.lifecycle.requestedRestarts,1)
    // Read from the disposable bot folder before cleanup removed it.
    assert.equal(field.gaps.includes('journal'),false,JSON.stringify(field.gaps))
    assert.equal(field.use.attempts.items[0].code,'placed')
    assert.equal(result.checks.some(c => /field|diagnos/.test(c.id)),false)
    for (const bad of [worldId, JSON.stringify(tmp).slice(1,-1), 'OzoOffline', 'solo"']) assert.equal(JSON.stringify(field).includes(bad),false,bad)
    const kept = JSON.parse(fs.readFileSync(path.join(bedDir,'runs',result.id,'result.json')))
    assert.deepEqual(kept.clientLag.ozo.rows.map(r => r.ms), [2500, 2500])
    assert.deepEqual(kept.relaunches.ozo, {
      childStarts: 3, childExits: 1, automaticChildRestarts: 1,
      supervisorRestarts: 0, plannedRestarts: 1, otherRequestedRestarts: 0, unrequestedRestarts: 1
    })
    assert.deepEqual(kept.project.field,field)
    assert.deepEqual(kept.checks,JSON.parse(JSON.stringify(result.checks)))
    assert.equal(joins,2)
    assert.deepEqual(kills,[1001,1002])
    assert.equal(fs.existsSync(path.join(bedDir,'runs',result.id,'bot')),false)
  })
}

test('restart proof requires a continuous interval in the replacement bot', async () => {
  const m = PT.monitor(PT.scenario('observatory', 'restart').projectTrial)
  const sample = (t,pid) => m.sample(async () => 'Test passed', { pos: [2,64,2], hp: 20, food: 20, day: 6000 }, t, { pid })
  for (let t = 0; t <= 9000; t += 1000) await sample(t, 101)
  assert.equal(m.data.maxUseMs, 0)
  for (let t = 10000; t <= 14000; t += 1000) await sample(t, 102)
  for (let t = 15000; t <= 19000; t += 1000) await sample(t, 103)
  assert.equal(m.data.maxUseMs, 4000)
  for (let t = 20000; t <= 23000; t += 1000) await sample(t, 103)
  assert.equal(m.data.maxUseMs, 8000)
})
