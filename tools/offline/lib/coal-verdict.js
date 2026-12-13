'use strict'

// Independent of the client decision code. Journal order is authoritative for
// writes, process monotonic timestamps for movement and memory within one host.
const fs = require('fs')
const path = require('path')
const { isDeepStrictEqual: same } = require('util')
const F = require('./coal-field')
const Ag = require('./agents')
const Board = require('./board')
const W = require('./world')
const survey = 'board.teaching'
const point = a => Array.isArray(a) && a.length === 3 && a.every(Number.isFinite)
const distance = (a, b = F.target) => point(a) && point(b) ? Math.hypot(...a.map((v, i) => v - b[i])) : Infinity
const fail = reason => ({ status: 'fail', reason })
const missing = reason => ({ status: 'inconclusive', reason })
const pass = reason => ({ status: 'pass', reason })
const validSight = (e, block) => e.type === 'sight' && same(e.cell, F.target) && e.block === block &&
  e.dim === 'overworld' && e.loaded === block && e.ray && e.memory && !e.private && distance(e.eye) <= 6 &&
  distance(e.pos, e.eye) <= 1.7
const idle = e => e.type === 'dispatch' && e.task === survey && e.priority === 1 && e.idle && e.outdoor
const needs = e => e.pick && e.fuel === 0 && e.known === false && distance(e.pos) > 6 && distance(e.pos) <= 32
function judge({ arm, board, worldId, events, traces, since, changes, finalBlock, players, complete }) {
  const disabled = arm === 'disabled', decline = arm === 'decline', changed = arm === 'changed'
  const { ozo: o, smeo: s } = traces
  const all = [...o, ...s]
  const writes = events.filter(e => e.t !== 'hello')
  const [lead, reply] = writes
  const goals = s.filter(e => e.type === 'goal')
  const goal = goals[0]
  if (all.some(e => e.type === 'interaction' || e.granted) || o.some(e => e.type === 'goal')) return fail('unauthorized survey interaction or teacher movement')
  if (disabled && (writes.length || all.some(e => ['dispatch', 'goal', 'submit'].includes(e.type)))) return fail('disabled activity')
  if (decline && (reply || s.some(e => ['dispatch', 'goal', 'submit'].includes(e.type)))) return fail('decline ignored')
  if (goals.length > 1 || writes.length > 2 || writes.some(e => e.t !== 'publish' || e.kind !== 'fact' ||
      e.topic !== 'teaching.coal' || e.op !== e.lid || 'common' in e || 'item' in e || 'quantity' in e)) return fail('extra or unauthorized board operation')
  if (lead && (lead.w !== 'ozo' || lead.lid !== 'coal-sighting' || lead.ttl !== 6000 ||
      !same(lead.body, { block: 'coal_ore', dim: 'overworld', x: 7, y: 65, z: 0 }))) return fail('unexpected lead or disclosure')
  const change = changes[0]
  const firstSight = s.find(e => e.type === 'sight' && same(e.cell, F.target))
  const replacementReady = change?.ok && changes.length === 1 && change.seq === lead?.seq &&
    change.after >= change.before && (!firstSight || change.after < firstSight.us)
  const send = s.find(e => e.type === 'submit' && e.lid === 'coal-check')
  if (changed && change?.ok && change.after < send?.us && reply?.body?.result === 'confirmed') return fail('confirmed after replacement')
  const result = changed && replacementReady ? 'corrected' : 'confirmed'
  if (reply && (reply.w !== 'smeo' || reply.lid !== 'coal-check' || reply.seq <= lead.seq ||
      reply.at < lead.at || reply.at >= lead.at + 6000 ||
      !['confirmed', 'corrected'].includes(reply.body?.result) ||
      !same(reply.body, { lead: 'ozo/coal-sighting', result: reply.body.result }) ||
      ((!changed || replacementReady) && reply.body.result !== result))) return fail('stale, incorrect or excessive reply')
  if (goal && (!lead || goal.seq < lead.seq || goal.tick >= lead.at + 6000 || goal.task !== survey ||
      !same(goal.goal, F.target) || goal.rangeSq !== 4 || goal.ms !== 15000 || goal.escalate !== false ||
      !goal.noLadders || goal.prior !== false || goal.known || goal.fuel !== 0 || !goal.pick)) return fail('unsupported goal')
  if (reply && !goal) return fail('reply without a survey')
  if (!board.ok || board.world !== worldId || board.unit !== 'tick' || board.tornBytes || board.ignored ||
      board.seq !== events.length || Object.keys(board.writers).sort().join() !== 'ozo,smeo' ||
      !F.bots.every(id => board.writers[id].hellos === 1)) return missing('unverified board or client continuity')
  if (!complete || !F.bots.every(id => players[id].isolated && traces[id].every((e, i, a) =>
    Number.isSafeInteger(e.us) && (!i || e.us >= a[i - 1].us)))) return missing('incomplete segment, memory or trace')
  const baseline = s.find(e => e.type === 'initial')
  if (!baseline || baseline.known !== false || baseline.world !== worldId || baseline.player !== players.smeo.name ||
      (lead && baseline.seq >= lead.seq)) return missing('no clear pre-publication learner baseline')
  const ready = (e, id) => e.us >= since && e.granted === false && e.active && e.observer && e.nav && e.world === worldId &&
    e.player === players[id].name && e.day === 1000 && distance(e.pos, [0, 64, 0]) <= 24 &&
    Number.isFinite(e.health) && e.health >= 18 && Number.isFinite(e.food) && e.food > 14
  const seen = o.find(e => e.task !== survey && validSight(e, 'coal_ore'))
  const gap = (e, id) => e.type === 'gap' && e.task === 'autopilot' && e.installed === !disabled && ready(e, id)
  if (!seen) return missing('no ordinary Ozo observation')
  if (disabled) {
    const teacher = o.find(e => gap(e, 'ozo') && e.us > seen.us && e.fuel >= 6 && distance(e.pos) <= 6)
    return teacher && s.some(e => gap(e, 'smeo') && needs(e) && e.us > teacher.us) && finalBlock === 'coal_ore'
      ? pass('both fallbacks observed with teaching off') : missing('no matched disabled opportunity')
  }
  if (!lead) return missing('no publication')
  const published = o.find(e => e.type === 'published' && e.seq === lead.seq && e.lid === lead.lid)
  const teacher = o.find(e => idle(e) && ready(e, 'ozo') && e.us > seen.us && e.fuel >= 6)
  const submit = o.find(e => e.type === 'submit' && e.lid === lead.lid)
  if (!published || published.granted !== false || !teacher || !submit || submit.us > published.us ||
      submit.task !== survey || submit.seq >= lead.seq || submit.fuel < 6 || teacher.seq >= lead.seq || !o.some(e => e.task === survey &&
      e.us > teacher.us && e.us < submit.us && validSight(e, 'coal_ore'))) return fail('publication without fresh idle sight')
  if (decline) return s.some(e => gap(e, 'smeo') && needs(e) && e.us > published.us && e.seq >= lead.seq) &&
    finalBlock === 'coal_ore' ? pass('lead available at declined fallback') : missing('no eligible declined fallback')
  if (!goal) return missing('no Smeo trip')
  const start = s.find(e => idle(e) && ready(e, 'smeo') && e.us > published.us && e.us < goal.us && e.seq >= lead.seq)
  if (!start || !needs(start) || !ready(goal, 'smeo') || !needs(goal)) return fail('trip without a fresh idle need after publication')
  const sights = s.filter(e => e.type === 'sight' && same(e.cell, F.target))
  if (sights.some(e => e.us <= goal.us)) return fail('learner already saw the cell')
  if (changed && (!replacementReady || change.before <= published.us)) return missing('replacement missed the observation window')
  const block = changed ? 'copper_ore' : 'coal_ore'
  const arrival = s.find(e => e.type === 'arrival' && e.ok && e.us > goal.us && distance(e.pos) <= 3.5)
  if (!reply) return missing('no completed response')
  const sent = s.find(e => e.type === 'published' && e.seq === reply.seq && e.lid === reply.lid)
  if (!arrival || !send || !sent || send.seq < lead.seq || send.seq >= reply.seq ||
      send.tick >= lead.at + lead.ttl || sent.granted !== false || send.task !== survey || send.us > sent.us || send.fuel !== 0 ||
      !s.some(e => e.type === 'move' && e.task === survey && e.us > goal.us && e.us < arrival.us &&
        distance(e.pos, goal.pos) > 1 && distance(e.pos) < distance(goal.pos) - 1) ||
      !sights.some(e => validSight(e, block) && e.task === survey && e.us > arrival.us && e.us < send.us) ||
      s.some(e => e.us > goal.us && e.us < send.us && ['start', 'ended', 'done'].includes(e.type))) return fail('reply without uninterrupted travel and local verification')
  if (finalBlock !== block) return missing('terrain changed during ordinary play')
  const cell = players.smeo.cell
  if (Object.values(players).some(p => p.cell?.a || (p.cell?.o && p.cell.o !== 'world'))) return fail('ownership changed')
  if (cell?.s !== 'sight' || cell.st !== 'p' || cell.k !== block) return missing('local sight did not persist')
  return pass(result)
}

function collect({ arm, boardDir, worldId, world, agents, since, changes, complete }) {
  const data = { arm, worldId, since, changes, complete, traces: {}, players: {} }
  try {
    data.board = Board.summarize(boardDir)
    data.events = F.journal(boardDir)
    data.fixture = F.describe(arm)
    const reader = W.blocks(world)
    try { data.finalBlock = reader.at(...F.target)?.replace(/^minecraft:/, '') } finally { reader.close() }
    for (const { id, botDir, stateDir, player } of agents) {
      data.traces[id] = fs.readFileSync(path.join(botDir, 'coal-events.jsonl'), 'utf8').trim().split('\n').map(x => JSON.parse(x))
      const m = Ag.memorySummary(stateDir, worldId, player)
      const mem = m.present && JSON.parse(fs.readFileSync(Ag.memoryFile(stateDir, worldId, player), 'utf8'))
      data.players[id] = { name: player, isolated: m.worldOk && m.playerOk && !m.otherPlayers.length,
        cell: mem?.cells?.['overworld|7|65|0'] }
    }
    data.verdict = judge(data)
  } catch { data.verdict = missing('field evidence unavailable') }
  return data
}
module.exports = { judge, collect }
