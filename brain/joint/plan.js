'use strict'
const crypto = require('crypto')
const P = require('../autopilot/project')
const J = require('../autopilot/projectjoint')

function plan({ world, dimension, xyz, run, players, farm }) {
  if (!world?.startsWith('campaign:') || dimension !== 'overworld' ||
      !Array.isArray(xyz) || xyz.length !== 3 || !xyz.every(Number.isSafeInteger) ||
      !/^[a-z0-9-]{1,24}$/.test(run || '') || players.length !== 2) throw Error('invalid bakery scope')
  const [x, y, z] = xyz
  const pos = { barrel: xyz, crafting_table: [x + 1, y, z] }
  const scope = { version: 1, world, dimension, pos, run, players: [...players].sort(), wheat: 3, bread: 1 }
  if (farm !== undefined) {
    if (!farm || !Number.isInteger(farm.batches) || farm.batches < 2 || farm.batches > 6 ||
        typeof farm.canopy !== 'boolean' || Object.keys(farm).some(k => !['batches', 'canopy'].includes(k))) throw Error('invalid farm scope')
    const row = [0, 1, 2].map(i => [x + i, y, z + 4])
    const roof = farm.canopy ? [4, 3].flatMap(d => row.map(([a]) => [a, y + 2, z + d])) : []
    scope.version = 2
    scope.farm = { row, water: [x + 3, y - 1, z + 3], roof }
    scope.wheat = 3 * farm.batches
    scope.bread = farm.batches
  }
  const id = 'j' + crypto.createHash('sha256').update(JSON.stringify(scope)).digest('hex').slice(0, 20)
  const nodes = Object.entries(pos).map(([name, p]) => ({
    id: name.replace('_', '-'), kind: 'build', via: 'build', site: { pos: p },
    approval: { key: name.replace('_', '-') }, consumes: { [name]: 1 }, done: { k: 'structure', id: name.replace('_', '-') }
  }))
  nodes.push({ id: 'bread', kind: 'work', needs: ['barrel', 'crafting-table'], consumes: { wheat: scope.wheat }, done: { k: 'stock', item: 'bread', gte: scope.bread } })
  return { id, scope, spec: { id, title: 'Shared bakery', origin: 'joint', agents: scope.players, root: 'bread', nodes } }
}

// Only publish willingness scores. Both players independently compute and sign the split.
function bid(bot, engine, cfg) {
  const load = engine.status().deals.length + (cfg.workload || 0)
  const scores = {}
  if (cfg.farm && engine.never('wheat')) return scores
  const supplier = cfg.farm ? { barrel: 1, wheat_seeds: 4, ...(cfg.farm.canopy ? { glass: 6 } : {}) } : { barrel: 1, wheat: 3 }
  for (const [role, skill, stock] of [['supplier', cfg.farm ? 'farm' : 'store', supplier], ['baker', 'craft', { crafting_table: 1 }]]) {
    if (cfg.farm && role === 'supplier' && !bot.inventory.items().some(i => /_hoe$/.test(i.name) && engine.spare(i.name))) continue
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

function footprint({ pos, farm }) {
  if (!farm) return pos
  const [x, y, z] = pos.barrel
  const stands = [[x, y, z + 1], [x + 1, y, z + 1], ...farm.row.map(([a]) => [a, y, z + 3])]
  if (farm.roof.length) stands.push(...farm.row.map(([a]) => [a, y, z + 2]))
  const cells = [...stands, farm.water, ...farm.row, ...farm.row.map(([x, y, z]) => [x, y - 1, z]), ...farm.roof]
  return { ...pos, ...Object.fromEntries(cells.map((p, i) => ['plot' + i, p])) }
}

function phases({ supplier, baker }, scope = { bread: 1 }) {
  const jobs = { barrel: supplier, crafting_table: baker }
  const farm = scope.farm
  if (farm) {
    farm.roof.forEach((_, i) => { jobs['roof.' + i] = supplier })
    farm.row.forEach((_, i) => {
      jobs['till.' + i] = supplier
      jobs['sow.' + i] = supplier
    })
  }
  for (let n = 0; n < scope.bread; n++) {
    const suffix = n ? '.' + n : ''
    if (farm) farm.row.forEach((_, i) => {
      jobs['cut.' + i + '.' + n] = supplier
      jobs['replant.' + i + '.' + n] = supplier
    })
    jobs['deposit' + suffix] = supplier
    if (farm && n === scope.bread - 1) jobs.survey = baker
    jobs['take' + suffix] = baker
    jobs['bake' + suffix] = baker
    jobs[n === scope.bread - 1 ? 'inspect' : 'check.' + n] = supplier
  }
  return jobs
}

// Replay from receipts, never from a previous process's idea of who still holds a lease.
function project(plan, roles, receipt, lease, terminal) {
  const { id, spec } = plan
  let graph = P.addProject(P.blankGraph(), { ...spec, approved: ['barrel', 'crafting-table'] }, 0).graph
  if (roles) {
    const { supplier, baker } = roles
    if (lease) graph = J.claim(graph, id, lease.node, lease.owner, lease.createdAt).graph
    const deposit = receipt('deposit')
    if (deposit) graph = J.attest(graph, id, 'crafting-table', supplier, true, 'Saw table before stocking', deposit.createdAt).graph
    for (let n = 0; n < plan.scope.bread; n++) {
      const take = receipt(n ? 'take.' + n : 'take')
      if (!take) break
      graph = J.attest(graph, id, 'barrel', baker, true, 'Withdrew three wheat', take.createdAt).graph
      graph = J.handoff(graph, id, { node: 'bread', from: supplier, to: baker, items: { wheat: 3 } }, take.createdAt).graph
    }
    const inspection = receipt('inspect')
    if (inspection) graph = J.attest(graph, id, 'bread', supplier, true, 'Checked both blocks and cleared barrel after baker reported output', inspection.createdAt).graph
  }
  if (terminal) graph = P.finish(graph, id, terminal.status, terminal.why, terminal.at).graph
  return graph
}
module.exports = { plan, bid, split, phases, project, footprint }
