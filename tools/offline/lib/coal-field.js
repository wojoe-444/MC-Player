'use strict'

// Runner side only. Never copy the fixture or judge into the clients.
const fs = require('fs')
const path = require('path')
const { isDeepStrictEqual: equal } = require('util')
const Board = require('./board')
const Fx = require('./fixture')
const bots = ['ozo', 'smeo']
const arms = ['enabled', 'disabled', 'decline', 'changed']
const { set, ...world } = require('../worlds').select({ set: 'dev', ids: ['dev-01'] })[0]
const target = [7, 65, 0]
const starts = { ozo: [4.5, 64, 0.5, -90], smeo: [-7.5, 64, 0.5, -90] }
const kit = { iron_pickaxe: 1, iron_axe: 1, iron_shovel: 1, iron_sword: 1, bread: 24, torch: 24 }
const bags = { ozo: { ...kit, coal: 12, furnace: 1 }, smeo: kit }
const policy = (arm, writer, world) => ({
  writer, world, choice: writer === 'ozo' ? 'share' : arm === 'decline' ? 'decline' : 'follow',
  publicCentre: { x: 0, y: 64, z: 0 }, radius: 24
})
function scenario(arm) {
  if (!arms.includes(arm)) throw Error('unknown coal field arm')
  return {
    name: 'coal-field-' + arm, minutes: 3, time: 1000, start: starts.smeo,
    ores: { coal: 0 }, items: [], probes: () => [], judge: () => [],
    build: () => ['fill 0 64 -2 0 67 2 minecraft:stone', 'setblock 7 64 0 minecraft:stone',
      'setblock 7 65 0 minecraft:coal_ore'],
    expect: () => ({ blocks: { 'minecraft:coal_ore': 1 } })
  }
}
function describe(arm) {
  const sc = scenario(arm), plan = Fx.plan(sc, world)
  if (!Fx.preCheck(plan).ok || set !== 'dev' || world.terrain !== 'flat') throw Error('invalid development fixture')
  return { arm, world, minutes: sc.minutes, fixture: plan.fixtureHash, starts, bags, stage: plan.buildCmds,
    policies: bots.map(id => policy(arm, id, 'campaign:<fresh>:1')), enabled: arm !== 'disabled' }
}
function flags(arm) {
  return { BOT_TEACH_COAL: arm === 'disabled' ? '0' : '1', BOT_WORLDMEM: '1', BOT_MODE: 'autonomous',
    BOT_BRIEF: '0', BRAIN_DISABLE: 'pilot,router', AUTOPILOT_PROPOSALS: '0' }
}
function prepare(arm, agents, envs, worldId) {
  for (const { id, stateDir } of agents) {
    const env = envs[id]
    const profile = JSON.parse(fs.readFileSync(path.join(stateDir, 'profile.json'), 'utf8'))
    if (profile.planner?.enabled !== false || profile.stance !== 'autonomous' ||
        env.BOT_WORLD_ID !== worldId || env.BOT_BOARD_WRITER !== id) throw Error('invalid field client')
    fs.writeFileSync(path.join(stateDir, 'teaching.json'), JSON.stringify(policy(arm, id, worldId)), { flag: 'wx' })
    // Replace copied seed goals only inside the disposable field client.
    fs.writeFileSync(path.join(stateDir, 'goals.json'), '[]\n')
    // Keep the bed's isolation paths and forced offline preload. Drop inherited
    // work overrides, console commands and any safety opt-outs for both arms.
    for (const key of Object.keys(env)) {
      if (/^(NO_BRAIN|PENDING_CMD|GATE|LEASE|AUTO_RECOVER|ALLOW_ARMOR|BOT_MODE|BOT_TEACH_COAL(?:_FEEDBACK|_APPROACH)?|BOT_WORLDMEM|BOT_BRIEF|BRAIN_.*|AUTOPILOT_.*)$/i.test(key)) delete env[key]
    }
    Object.assign(env, flags(arm))
    env.NODE_OPTIONS += ' --require "' + path.join(__dirname, 'coal-observer.js').replaceAll('\\', '/') + '"'
  }
}
async function stage({ id, username }, cmd, sample) {
  for (const [item, n] of Object.entries(bags[id])) await cmd(`give ${username} minecraft:${item} ${n}`)
  const start = starts[id]
  await cmd(`spawnpoint ${username} ${start.slice(0, 3).map(Math.floor).join(' ')}`)
  await cmd(`tp ${username} ${start.join(' ')} 0`)
  const row = await sample(username)
  if (!equal(row?.inv, bags[id]) || !equal(row.pos, start.slice(0, 3)) || row.day !== 1000 ||
      !/passed/i.test(await cmd(`execute if entity @a[name=${username},gamemode=survival]`))) throw Error('coal field setup mismatch')
  return row
}
function verifyStage(at) {
  if (at(...target) !== 'minecraft:coal_ore') throw Error('missing field ore')
  for (let x = -9; x <= 9; x++) for (let z = -4; z <= 4; z++) {
    if (at(x, 63, z) !== 'minecraft:grass_block') throw Error('invalid field floor')
    for (let y = 64; y <= 67; y++) {
      if (x === 7 && y === 65 && z === 0) continue
      const solid = (x === 0 && Math.abs(z) <= 2) || (x === 7 && y === 64 && z === 0)
      if (at(x, y, z) !== (solid ? 'minecraft:stone' : 'minecraft:air')) throw Error('invalid field screen or approach')
    }
  }
}
const now = () => Number(process.hrtime.bigint() / 1000n)
function journal(dir) {
  const lines = fs.readFileSync(path.join(dir, 'board.jsonl'), 'utf8').split('\n')
  return lines.slice(1, -1).map(s => JSON.parse(s))
}
// Defer on an uncommitted tail in either stream. It could be a first sight.
function trace({ botDir, player }, worldId) {
  const text = fs.readFileSync(path.join(botDir, 'coal-events.jsonl'), 'utf8')
  if (!text.endsWith('\n')) return
  const rows = text.slice(0, -1).split('\n').map(line => JSON.parse(line))
  const initial = rows.filter(e => e?.type === 'initial')
  if (initial.length !== 1 || initial[0].world !== worldId || initial[0].player !== player ||
      rows.some((e, i) => !Number.isSafeInteger(e?.us) || (i && e.us < rows[i - 1].us) ||
        e.type === 'error' || e.type === 'overflow')) return
  return rows
}

function publication(dir, agents, worldId, since) {
  const events = journal(dir)
  const lead = events.at(-1)
  if (events.length !== 3 || events.slice(0, 2).some(e => e?.t !== 'hello') ||
      lead?.t !== 'publish' || lead.w !== 'ozo' || lead.lid !== 'coal-sighting' || lead.op !== lead.lid ||
      lead.kind !== 'fact' || lead.topic !== 'teaching.coal' || lead.ttl !== 6000 ||
      !equal(lead.body, { block: 'coal_ore', dim: 'overworld', x: 7, y: 65, z: 0 })) return
  const board = Board.summarize(dir)
  if (!board.ok || board.tornBytes || board.ignored || board.world !== worldId || board.unit !== 'tick' ||
      board.seq !== lead.seq || !bots.every(id => board.writers[id]?.hellos === 1)) return
  const teacher = trace(agents.find(a => a.id === 'ozo'), worldId)
  const marker = teacher?.find(e => e.type === 'published' && e.seq === lead.seq && e.lid === lead.lid)
  if (!marker || marker.us < since || marker.granted !== false || marker.task !== 'board.teaching' ||
      !teacher.slice(0, teacher.indexOf(marker)).some(e => e.type === 'submit' && e.lid === lead.lid &&
        e.task === marker.task && Number.isSafeInteger(e.seq) && e.seq < lead.seq && e.us >= since)) return
  const learner = trace(agents.find(a => a.id === 'smeo'), worldId)
  if (!learner || learner.some(e => e.type === 'sight' && equal(e.cell, target))) return
  return marker
}

function monitor(arm, dir, { agents, worldId, since, until, clock = now }) {
  const changes = []
  let attempted = false
  return {
    changes,
    async tick(cmd) {
      if (arm !== 'changed' || attempted || clock() >= until) return
      let marker
      try { marker = publication(dir, agents, worldId, since) } catch (err) {
        if (err.code === 'ENOENT' || err instanceof SyntaxError) return
        throw err
      }
      if (!marker) return
      const before = clock()
      if (before <= marker.us || before >= until) return
      attempted = true
      const result = await cmd('execute if block 7 65 0 minecraft:coal_ore run setblock 7 65 0 minecraft:copper_ore')
      const verified = await cmd('execute if block 7 65 0 minecraft:copper_ore')
      const after = clock()
      changes.push({ before, after, seq: marker.seq, ok: after < until &&
        /^Changed the block at 7, 65, 0$/i.test(result.trim()) && /^Test passed$/i.test(verified.trim()) })
    }
  }
}
module.exports = { arms, bots, world, flags, scenario, describe, prepare, stage, verifyStage, monitor, journal, now, target }
