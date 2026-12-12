'use strict'
const crypto = require('crypto')
const P = require('../autopilot/project')
const J = require('../autopilot/projectjoint')

function plan({ world, dimension, xyz, run, players }) {
  if (!world?.startsWith('campaign:') || dimension !== 'overworld' ||
      !Array.isArray(xyz) || xyz.length !== 3 || !xyz.every(Number.isSafeInteger) ||
      !/^[a-z0-9-]{1,24}$/.test(run || '') || players.length !== 2) throw Error('invalid bakery scope')
  const [x, y, z] = xyz
  const pos = { barrel: xyz, crafting_table: [x + 1, y, z] }
  const scope = { version: 1, world, dimension, pos, run, players: [...players].sort(), wheat: 3, bread: 1 }
  const id = 'j' + crypto.createHash('sha256').update(JSON.stringify(scope)).digest('hex').slice(0, 20)
  const nodes = Object.entries(pos).map(([name, p]) => ({
    id: name.replace('_', '-'), kind: 'build', via: 'build', site: { pos: p },
    approval: { key: name.replace('_', '-') }, consumes: { [name]: 1 }, done: { k: 'structure', id: name.replace('_', '-') }
  }))
  nodes.push({ id: 'bread', kind: 'work', needs: ['barrel', 'crafting-table'], consumes: { wheat: 3 }, done: { k: 'stock', item: 'bread', gte: 1 } })
  return { id, scope, spec: { id, title: 'Shared bakery', origin: 'joint', agents: scope.players, root: 'bread', nodes } }
}

// Only publish willingness scores. Both players independently compute and sign the split.
function bid(bot, engine, cfg) {
  const load = engine.status().deals.length + (cfg.workload || 0)
  const scores = {}
  for (const [role, skill, stock] of [['supplier', 'store', { barrel: 1, wheat: 3 }], ['baker', 'craft', { crafting_table: 1 }]]) {
    const taste = cfg.preferences?.[role]
    if (!Number.isFinite(taste) || taste < 0 || !Object.entries(stock).every(([k, n]) => !engine.never(k) && engine.spare(k) >= n)) continue
    const probability = bot._skillLearn?.estimate({ skill })?.successProb ?? .8
    const score = taste + probability - load * (role === 'baker' ? .5 : .25)
    if (score > 0) scores[role] = Math.round(score * 100)
  }
  return scores
}
function split(players, bids) {
  return players.map((supplier, i) => {
    const baker = players[1 - i]
    return { supplier, baker, score: bids[supplier].supplier + bids[baker].baker }
  }).filter(r => Number.isFinite(r.score)).sort((a, b) => b.score - a.score)[0]
}

function phases({ supplier, baker }) {
  return { barrel: supplier, crafting_table: baker, deposit: supplier, take: baker, bake: baker, inspect: supplier }
}

// Replay from receipts, never from a previous process's idea of who still holds a lease.
function project(plan, roles, receipt, lease, terminal) {
  const { id, spec } = plan
  let graph = P.addProject(P.blankGraph(), { ...spec, approved: ['barrel', 'crafting-table'] }, 0).graph
  if (roles) {
    const { supplier, baker } = roles
    if (lease) graph = J.claim(graph, id, lease.node, lease.owner, lease.createdAt).graph
    const deposit = receipt('deposit'), take = receipt('take')
    if (deposit) graph = J.attest(graph, id, 'crafting-table', supplier, true, 'Saw table before stocking', deposit.createdAt).graph
    if (take && deposit) {
      graph = J.attest(graph, id, 'barrel', baker, true, 'Withdrew three wheat', take.createdAt).graph
      graph = J.handoff(graph, id, { node: 'bread', from: supplier, to: baker, items: { wheat: 3 } }, take.createdAt).graph
    }
    const inspection = receipt('inspect')
    if (inspection) graph = J.attest(graph, id, 'bread', supplier, true, 'Checked both blocks and cleared barrel after baker reported output', inspection.createdAt).graph
  }
  if (terminal) graph = P.finish(graph, id, terminal.status, terminal.why, terminal.at).graph
  return graph
}
module.exports = { plan, bid, split, phases, project }
