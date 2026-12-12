'use strict'
const fs = require('fs')
const path = require('path')
const { isDeepStrictEqual: same } = require('util')
const { describe } = require('../joint-bakery')
const Store = require('../../../brain/board/store')
const Model = require('../../../brain/board/model')
const Ag = require('./agents')

const name = 'settlement-v1'
const flags = { BOT_EXPERIENCE: '1', BOT_WORLDMEM: '1', AUTOPILOT_INTERESTS: 'on', BOT_BRIEF: '0', AUTOPILOT_PROPOSALS: '0',
  BRAIN_DISABLE: 'pilot,router', BOT_MODE: 'autonomous' }
const template = describe('campaign:template:1')
const scenario = {
  name, minutes: 120, time: 100, daylight: true, difficulty: 'normal', mobs: false,
  start: template.clients.ozo.start, items: [],
  build: () => [...template.build, 'setblock 4 64 -3 minecraft:chest{Items:[{Slot:0b,id:"minecraft:iron_ingot",count:1}]}'],
  expect: () => ({ blocks: { 'minecraft:water': 1, 'minecraft:chest': 1 } }),
  probes: () => [], judge: () => [],
  // Part of the campaign fingerprint, never handed to either client.
  settlement: template.clients
}
function validate({ bots, world, board, negotiate }) {
  if (!same([...bots].sort(), ['ozo', 'smeo']) || !board || !negotiate ||
      world.id !== 'legacy' || world.terrain !== 'flat' || world.seed !== 7 || world.ores) {
    throw Error(name + ' requires --set legacy --bot ozo,smeo --board --negotiate')
  }
}
function approved(camp, agents, world, approval) {
  if (!camp || camp.config.scenario !== name) throw Error('settlement requires its own campaign')
  validate({ ...camp.config, world, bots: agents.map(a => a.id) })
  const id = 'campaign:' + camp.id + ':' + camp.epoch
  if (!approval) throw Error('review the settlement and pass --approve-bakery ' + describe(id).id)
  return describe(id, approval)
}
function prepare(fixture, agents, envs, resumed) {
  for (const a of agents) {
    const client = fixture.clients[a.id], env = envs[a.id]
    if (a.username !== client.username || env.BENCH_NAME !== client.username || env.BOT_BOARD_WRITER !== a.id ||
        env.BOT_WORLD_ID !== fixture.world || env.BOT_NEGOTIATE !== '1' ||
        !fs.existsSync(path.join(a.botDir, 'brain/joint/settlement.js'))) throw Error('invalid settlement client ' + a.id)
    const profile = JSON.parse(fs.readFileSync(path.join(a.stateDir, 'profile.json')))
    if (profile.planner?.enabled !== false || profile.stance !== 'autonomous') throw Error('expected autonomous planner-off profile')
    const config = path.join(a.stateDir, 'joint-bakery.json')
    if (!resumed) {
      // Crop growth and nighttime are intentional waits. Keep safety reflexes,
      // but do not let the fresh-world stall alarm reset or reload this player.
      fs.writeFileSync(path.join(a.stateDir, 'watchdog-pause'), '', { flag: 'wx' })
      fs.writeFileSync(config, JSON.stringify(client.config), { flag: 'wx' })
      fs.writeFileSync(path.join(a.stateDir, 'autopilot-state.json'), JSON.stringify({ home: client.start.map(Math.floor) }), { flag: 'wx' })
    } else if (!same(JSON.parse(fs.readFileSync(config)), client.config)) throw Error('changed settlement scope or consent')
    if (!fs.existsSync(path.join(a.stateDir, 'watchdog-pause'))) throw Error('missing settlement wait policy')
    Object.assign(env, flags, { BOT_SETTLEMENT: fixture.world })
    delete env.NO_BRAIN
    delete env.PENDING_CMD
  }
}
async function verifyStage(fixture, cmd, fx) {
  const { station, roof, crops } = fixture.verify
  const tests = ['13 63 3 minecraft:water[level=0]', '4 64 -3 minecraft:chest{Items:[{Slot:0b,id:"minecraft:iron_ingot"}]}']
  for (const xyz of [...Object.values(station), ...crops, ...roof]) tests.push(xyz.join(' ') + ' minecraft:air')
  for (const [x, y, z] of crops) {
    tests.push([x, y - 1, z].join(' ') + ' minecraft:grass_block')
    tests.push([x, y + 2, z + 1].join(' ') + ' minecraft:stone')
  }
  for (const block of tests) {
    const ok = /passed/i.test(await cmd('execute if block ' + block))
    fx.checks.push({ id: block, ok })
    if (!ok) { fx.ok = false; fx.problems.push('missing ' + block) }
  }
}
function ready(agents) {
  for (const a of agents) fs.writeFileSync(path.join(a.botDir, 'brain/settlement-ready'), '', { flag: 'wx' })
}
async function stage(client, cmd, sample) {
  const [x, y, z] = client.start, who = client.username
  for (const [item, n] of Object.entries(client.bag)) await cmd('give ' + who + ' minecraft:' + item + ' ' + n)
  await cmd('spawnpoint ' + who + ' ' + client.start.map(Math.floor).join(' '))
  await cmd('tp ' + who + ' ' + [x, y, z, 0, 0].join(' '))
  const row = await sample(who)
  if (!same(row?.inv, client.bag) || !same(row?.pos, client.start) ||
      !/passed/i.test(await cmd('execute if entity @a[name=' + who + ',gamemode=survival]'))) throw Error('invalid settlement start for ' + who)
  return row
}
function journal(dir) {
  const buf = fs.readFileSync(path.join(dir, Store.FILE))
  const r = Store.replay(buf.toString())
  if (!r.state || r.broken || r.problems.length || r.offset !== buf.length) return null
  return Model.view(r.state, { includeDead: true }).records
}
const reason = 'settlement after first deposit'
function restartOnce(dir, fixture, previous) {
  let requested = !!previous?.some(e => e.why === reason)
  return () => {
    if (requested) return []
    const records = journal(dir)
    if (!records?.some(r => r.id === 'ozo/' + fixture.id + '.deposit' && r.topic === 'joint.bakery')) return []
    requested = true
    return [{ agents: ['ozo'], why: reason }]
  }
}
// Persist referee observations with the checkpoint, outside player state.
// A later segment may begin after both players have left the site.
function observations(samplesBy, previous = {}) {
  return Object.fromEntries(Object.entries(samplesBy).map(([id, trace]) => {
    const rows = trace.filter(s => s.pos), old = previous[id]
    const visit = rows.find(s => Math.hypot(s.pos[0] - 11, s.pos[2] - 2) < 3.5 && Math.abs(s.pos[1] - 64) < 1)
    return [id, { samples: (old?.samples || 0) + rows.length,
      visited: old?.visited || visit?.pos || null,
      alive: old?.alive !== false && rows.every(s => s.hp > 0 && s.deaths === 0) }]
  }))
}
function interventions(previous, lifecycle, samples, t0, stop, before, after) {
  const evidence = Ag.restartEvidence(lifecycle, samples, t0)
  const unexpected = []
  if (after) for (const id of Object.keys(samples)) {
    const observed = after.writers?.[id]?.hellos - before?.writers?.[id]?.hellos
    const expected = lifecycle.filter(e => e.id === id && ['start', 'restart', 'restart-requested'].includes(e.event)).length
    if (observed !== expected) unexpected.push({ event: 'unexpected client count', id, observed, expected })
  }
  return [...(previous || []), ...unexpected, ...lifecycle.filter(e => e.event !== 'start').map(e => ({
    ...e, evidence: evidence.find(r => r.agent === e.id && r.pidAfter === e.pid)
  })), ...(stop ? [{ event: 'stop', why: stop }] : [])]
}
module.exports = { flags, name, scenario, validate, approved, prepare, verifyStage, ready, stage, journal, restartOnce, observations, interventions, reason }
