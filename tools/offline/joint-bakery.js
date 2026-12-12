#!/usr/bin/env node
'use strict'
// Setup only. No connection, command dispatch, campaign edits or server process.
// Generates an isolated bundle for a fresh, flat two-client bed fixture.
const fs = require('fs')
const os = require('os')
const path = require('path')
const Ag = require('./lib/agents')
const Bd = require('./lib/board')
const { plan, footprint } = require('../../brain/joint/plan')

function describe(world, approval) {
  if (!/^campaign:[a-z0-9_-]{1,64}:[0-9]+$/i.test(world || '')) throw Error('expected campaign:<id>:<epoch>')
  const players = ['ozo', 'smeo']
  const config = { world, dimension: 'overworld', run: 'field-v2', xyz: [10, 64, 0], farm: { batches: 2, canopy: true } }
  const { id, scope } = plan({ ...config, players })
  if (approval !== undefined && approval !== id) throw Error('approval mismatch')
  const agents = Ag.roster(players)
  const clients = {}
  for (const a of agents) {
    const supplier = a.id === 'ozo'
    const preferences = supplier ? { supplier: 1, baker: -1 } : { supplier: -1, baker: 1 }
    clients[a.id] = {
      username: a.username, config: { ...config, preferences, willing: true, approved: approval || null },
      start: [0.5, 64, supplier ? .5 : 2.5],
      bag: { cooked_beef: 64, oak_log: 1, ...(supplier ? { stone_hoe: 1, wheat_seeds: 5, barrel: 1, glass: 6 } : { crafting_table: 1 }) }
    }
  }
  const fixture = {
    id, world, approved: approval === id, clients, footprint: footprint(scope),
    terrain: 'flat', seed: 7, surfaceY: 63, survival: true,
    // Fixture inputs for the isolated harness only, before the players join.
    build: ['setblock 13 63 3 minecraft:water', 'fill 10 64 5 12 66 5 minecraft:stone'],
    verify: { station: scope.pos, crops: scope.farm.row, roof: scope.farm.roof, harvested: 6, planted: 9, crafted: 2 }
  }
  return fixture
}

function setup(world, approval) {
  const fixture = describe(world, approval)
  const players = Object.keys(fixture.clients)
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'joint-bakery-'))
  const agents = Ag.roster(players), folders = Ag.botFolders(root, agents)
  const dir = Bd.dirOf(root)
  const board = Bd.prepare({ dir, worldId: world, agents })
  if (!board.ok) throw Error(board.reason)
  fixture.root = root
  for (const a of agents) {
    const client = fixture.clients[a.id]
    const state = Ag.stateDirOf(folders[a.id])
    fs.mkdirSync(state, { recursive: true })
    client.file = path.join(state, 'joint-bakery.json')
    fs.writeFileSync(client.file, JSON.stringify(client.config, null, 2))
    client.env = { ...Bd.envFor(a, dir), BOT_WORLD_ID: world, BOT_NEGOTIATE: '1' }
  }
  fs.writeFileSync(path.join(root, 'fixture.json'), JSON.stringify(fixture, null, 2))
  return fixture
}
if (require.main === module) console.log(JSON.stringify(setup(...process.argv.slice(2)), null, 2))
module.exports = { setup, describe }
