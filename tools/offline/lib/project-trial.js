'use strict'
// Development only. The answer key is deliberately independent of projectsolo.blueprint.
// Rows run west to east, starting at the entry. Check the empty cells as well.
const fs = require('fs')
const path = require('path')
const T = require('../../bench/lib/terrain')
const W = require('./world')
const M = require('./manifest')
const P = require('../../../brain/autopilot/project')
const templates = require('../../../brain/autopilot/projecttemplates')
const ROOTS = ['observatory', 'mining-base']
const MODES = ['stocked', 'restart', 'shortage', 'detour']
const FLAGS = { AUTOPILOT_PROJECTS: 'on', AUTOPILOT_PROJECT_EXECUTE: 'on', AUTOPILOT_PROPOSALS: 'off',
  AUTOPILOT_FORWARD: 'off', OFFLINE_PROJECT_TRIAL: '1' }
const HOME = [-31, 64, 4]
const BAR = 'fill -8 64 -6 -8 66 6 minecraft:bricks'
const types = { '.': 'air', C: 'cobblestone', P: 'oak_planks', G: 'glass', H: 'chest' }
function cells(root) {
  const mine = root === 'mining-base'
  const wall = mine ? ['PC.C','C..C','C..C','CCCC'] : ['CC.CC','C...C','C...C','C...C','C...C','CCCCC']
  const roof = mine ? ['....','.PP.','.PP.','.PP.'] : ['.CCC.','CGGGC','PGGGC','PGGGP','PGGGP','.PPP.']
  return [mine ? ['PC.C','C..C','CH.C','CCCC'] : wall, wall, roof].flatMap((layer,y) =>
    layer.flatMap((row,z) => [...row].map((c,x) => [x,64+y,z,types[c]])))
}

function scenario(root, mode = 'stocked') {
  if (!ROOTS.includes(root) || !MODES.includes(mode)) throw Error('project observatory|mining-base [stocked|restart|shortage|detour]')
  const mine = root === 'mining-base', logs = mine ? 4 : 2
  const patch = mode === 'shortage' ? Array.from({ length: logs }, (_,i) => [-15,64,i-2]) : []
  const station = mine ? [-2,64,2,'crafting_table'] : [-2,64,1,'furnace']
  const stage = [[...HOME,'red_bed[facing=south,part=foot]'],[-31,64,5,'red_bed[facing=south,part=head]'],
    [2,66,mine ? 4 : 6,'stone'], station, ...patch.map(p => [...p,'oak_log'])]
  // Match the planner's two-door, lit shelter around the bed. Otherwise its
  // survival job quite correctly takes priority and spends the project stone.
  for (let x = -33; x <= -29; x++) for (let z = 2; z <= 7; z++) {
    stage.push([x,66,z,'bricks'])
    if (x !== -33 && x !== -29 && z !== 2 && z !== 7) continue
    const facing = x === -29 && z === 5 ? 'east' : x === -31 && z === 7 ? 'south' : null
    for (const y of [64,65]) stage.push([x,y,z,facing ? 'oak_door[facing=' + facing + ',half=' + (y === 64 ? 'lower' : 'upper') + ']' : 'bricks'])
  }
  stage.push([-32,64,4,'torch'])
  const items = [['bread',64],['iron_pickaxe',2],['iron_axe',1],['iron_sword',1],['iron_shovel',1],['torch',64],
    ['cobblestone',mine ? 20 : 40], ...(patch.length ? [] : [['oak_log',logs]]),
    ...(mine ? [['raw_iron',1]] : [['sand',12],['coal',2]])]
  const permit = { project: root, dimension: 'overworld', status: 'granted', site: [0,64,0],
    ...(mine ? { table: station.slice(0,3), storage: [1,64,2] } : { furnace: station.slice(0,3) }),
    ...(patch.length ? { sources: { oak_log: patch }, survey: { oak_log: [-16,64,0] } } : {}) }
  return { name: 'solo-v1-' + root + '-' + mode, projectTrial: { root, mode, stage, permit },
    start: [-30.5,64,.5,-90], time: 6000, daylight: false, mobs: false, items, minutes: 15,
    build: () => stage.map(a => 'setblock ' + a.join(' ')), probes: () => [] }
}

function validate(o) {
  const { sc, world, manifest } = o
  const { root, mode } = sc.projectTrial
  if (o.campaign || o.ignoreWorld || o.bots || o.bot !== 'ozo' || o.minutesScale || o.ports ||
      o.keep || o.worldUp || o.guardEveryMs || o.botRandom !== 7 ||
      world?.id !== 'legacy' || world.set !== 'legacy' || world.seed !== 7 || world.terrain !== 'flat' || world.ores ||
      !/^[a-f0-9]{40}$/.test(o.commit) || manifest?.code?.commit !== o.commit || manifest.timeLimitSec !== 900 ||
      M.hash(sc) !== M.hash(scenario(root, mode)) || M.hash(sc.build()) !== M.hash(scenario(root, mode).build())) {
    throw Error('requires a guarded disposable legacy project run')
  }
}
function verifyStage({ root, stage }, at) {
  const problems = []
  for (const [x,y,z,b] of [...stage,...cells(root).map(([x,y,z]) => [x,y,z,'air'])]) {
    if (at(x,y,z) !== 'minecraft:' + b.split('[')[0]) problems.push('bad stage at ' + [x,y,z])
    if (!['minecraft:grass_block','minecraft:dirt'].includes(at(x,63,z))) problems.push('bad ground at ' + [x,z])
  }
  return problems
}
function profile(base) {
  return { ...base, name: 'solo', role: 'hillclimber', stance: 'autonomous', planner: { enabled: false, brief: false } }
}
function prepare(trial, runDir, env) {
  const dir = path.join(runDir,'bot','brain','state')
  const file = name => path.join(dir, name + '.json')
  if (fs.realpathSync(dir) !== path.join(fs.realpathSync(runDir),'bot','brain','state') ||
      !env.BENCH_PORT || env.BENCH_NAME !== 'OzoOffline') throw Error('expected isolated offline bot')
  // Do not inherit command queues, live paths, planner switches or arbitrary credentials.
  for (const k of Object.keys(env)) if (!/^(SystemRoot|windir|ComSpec|Path|PATHEXT|TEMP|TMP|NODE_OPTIONS|MC_EMAIL|MC_PORT|BENCH_PORT|BENCH_NAME|BOT_(REGISTRY|PLACED|SHARED|BASES_DIR|LEDGER_DIR|DASHBOARD_PORT|[A-Z_]+_CLAIM)|OFFLINE_BOT_RANDOM_SEED|VIEWER_PORT|SKIP_HELLO|SUPERVISOR_POLL_MS|SURVIVAL_TIME_RESET)$/i.test(k)) delete env[k]
  const world = 'offline:' + require('crypto').randomUUID()
  Object.assign(env, FLAGS, { BOT_WORLD_ID: world })
  const player = 'solo', { root, permit } = trial
  const approved = root === 'observatory' ? ['build-observatory'] : ['build-mining-base','build-storage-room']
  const spec = templates.make(root, { physical: true, site: permit.site, approved, approvedBy: 'offline fixture' })
  const { graph, ok } = P.addProject(P.blankGraph(), spec, Date.now())
  if (!ok || approved.some(k => !graph.projects[root].approved[k]?.scope)) throw Error('invalid project approvals')
  fs.writeFileSync(file('profile'), JSON.stringify(profile(JSON.parse(fs.readFileSync(file('profile'))))))
  const write = (name,data) => fs.writeFileSync(file(name), JSON.stringify(data), { flag: 'wx' })
  write('autopilot-state', { home: HOME })
  write('autopilot-projects', { v: P.SCHEMA, world, player, graph })
  write('project-solo', { world, player, ...permit })
  return { world, player, approved: graph.projects[root].approved, permit }
}

// Observe from the server side. Nothing here is sent to the picker.
function monitor({ root, mode }) {
  const mine = root === 'mining-base'
  const data = { root, mode, observations: [], maxUseMs: 0, modelBudgetUSD: 0, modelEnabled: false }
  let start, last, request, observedPid
  const passed = async (cmd, condition) => /test passed/i.test(await cmd('execute if ' + condition))
  async function sample(cmd, row, t, checkpoint) {
    if (mode === 'detour' && !data.barrier && row?.pos?.[0] > -29 && row.pos[0] < -13) {
      // Only change an empty crossing while the player is still west of it.
      await cmd('execute unless entity @a[x=-10,y=63,z=-8,dx=4,dy=6,dz=16] run ' + BAR)
      if (!await passed(cmd,'block -8 65 0 minecraft:bricks')) throw Error('detour was not staged')
      data.barrier = { t, from: row.pos }
    }
    if (mode === 'restart' && !data.interrupt && checkpoint?.pid && row?.pos &&
        await passed(cmd,'block 2 66 ' + (mine ? 3 : 5) + ' minecraft:oak_planks if block 0 64 0 minecraft:air')) {
      data.interrupt = { t, pos: row.pos, pid: checkpoint?.pid, progress: checkpoint?.progress }
      request = { id: 'ozo', why: 'partial canopy, walls unfinished' }
    }
    // Checkpoint pids belong to the bot, while the supervisor records its wrapper.
    // Do not splice observations across bot lifetimes or count pre-restart use.
    if (observedPid !== checkpoint?.pid) {
      last = null
      data.maxUseMs = 0
      observedPid = checkpoint?.pid
    }
    const resumed = mode !== 'restart' || (data.interrupt && observedPid !== data.interrupt.pid)
    const inside = observedPid && resumed && row?.pos?.map(Math.floor).join() === '2,64,2'
    const condition = mine ? 'block 1 64 2 minecraft:chest{Items:[{id:"minecraft:raw_iron",count:1}]}'
      : 'block 2 66 2 minecraft:glass if entity @a[name=OzoOffline,x_rotation=-90..-89]'
    if (inside && row.hp >= 16 && row.food >= 14 && row.day === 6000 &&
        await passed(cmd, 'block 1 65 0 minecraft:cobblestone if ' + condition)) {
      if (last == null || t - last > 2000) start = t
      last = t
      data.observations.push(t)
      data.maxUseMs = Math.max(data.maxUseMs, t - start)
    } else last = null
    if (checkpoint?.graph?.projects?.[root]?.status === 'done') data.completedMs = t
  }
  return { data, sample, requests() { const out = request ? [request] : []; request = null; return out } }
}

function score({ root, mode, permit }, data, ctx, at, entities, checkpoint, lifecycle) {
  const checks = [], mine = root === 'mining-base'
  function check(id, ok, detail) { checks.push({ id, ok: !!ok, detail }) }
  const expected = cells(root)
  const wrong = expected.filter(([x,y,z,b]) => at(x,y,z) !== 'minecraft:' + b)
  check('exact shell, entry and interior', !wrong.length, { wrong })
  const stat = (group,item) => ctx.stats['minecraft:' + group]?.['minecraft:' + item] || 0
  const counts = mine ? { cobblestone: 20, oak_planks: 8, chest: 1 } : { cobblestone: 40, oak_planks: 8, glass: 12 }
  for (const [item,n] of Object.entries(counts)) check('placed ' + item + ' once per cell', stat('used',item) === n, stat('used',item))
  check('crafted planks', stat('crafted','oak_planks') === (mine ? 16 : 8), stat('crafted','oak_planks'))
  if (mine) {
    const chest = entities?.find(e => e.id === 'minecraft:chest' && e.x === 1 && e.y === 64 && e.z === 2)
    check('crafted storage and deposited one ore', stat('crafted','chest') === 1 && chest?.Items?.length === 1 &&
      chest.Items[0].id === 'minecraft:raw_iron' && chest.Items[0].count === 1, chest?.Items)
  } else {
    let y = 67
    while (y < 320 && at(2,y,2) === 'minecraft:air') y++
    check('clear sky above viewing glass', y === 320, { firstBlockedOrUnknown: y })
  }
  const r = checkpoint?.receipt
  check('checkpoint belongs to this run', data.setup?.world && checkpoint?.world === data.setup.world &&
    checkpoint.player === data.setup.player)
  check('real picker ran project', ctx.steps.some(s => s.step === 'project-solo'))
  // A 750 ms sampler can miss both ends of the ten-second interaction.
  check('active use sampled by server', data.maxUseMs >= 8000, data.maxUseMs)
  check('ten eligible seconds and completion within budget', data.completedMs > 0 && data.completedMs <= 900000 &&
    r?.project === root && r.got === 1 && r.liveMs >= 10000 && (mine || r.skyOpen === true) &&
    checkpoint.graph?.projects?.[root]?.status === 'done', r)
  check('no deaths or high severity flags', !ctx.deaths && !stat('custom','deaths') && !ctx.flags.some(f => f.sev === 'high'))
  const mined = ctx.stats['minecraft:mined'] || {}
  check('no unapproved mining', Object.keys(mined).every(k => mode === 'shortage' && k === 'minecraft:oak_log'), mined)
  if (mode === 'shortage') check('recovered missing timber', permit.sources.oak_log.every(p => at(...p) === 'minecraft:air') &&
    stat('mined','oak_log') === permit.sources.oak_log.length, stat('mined','oak_log'))
  if (mode === 'detour') check('crossed after route changed', data.barrier && ctx.samples.some(s => s.t * 1000 > data.barrier.t && s.pos?.[0] > -7) &&
    Array.from({ length: 39 }, (_,i) => at(-8,64+i%3,Math.floor(i/3)-6)).every(b => b === 'minecraft:bricks'), data.barrier)
  if (mode === 'restart') {
    const events = lifecycle.filter(e => e.event === 'restart-requested')
    check('resumed partial build in new process', data.interrupt?.pid && events.length === 1 && events[0].from && events[0].pid &&
      events[0].from !== events[0].pid && checkpoint?.pid && checkpoint.pid !== data.interrupt.pid &&
      ctx.samples.some(s => s.pos && s.t > events[0].t + 1) && data.completedMs > data.interrupt.t, events)
  }
  return checks
}
function judge(trial, data, ctx, world, checkpoint, lifecycle) {
  const wb = W.blocks(world), regions = T.openRegions(world)
  try { return score(trial,data,ctx,wb.at,regions.chunk(0,0)?.block_entities,checkpoint,lifecycle) }
  finally { wb.close(); regions.close() }
}
module.exports = { scenario, validate, verifyStage, prepare, profile, FLAGS, monitor, judge, score, cells }
