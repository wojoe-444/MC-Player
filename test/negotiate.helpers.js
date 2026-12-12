// Fixtures for brain/negotiate tests (issue #463): two INDEPENDENT agents, each with its own fake bag, its own promise ledger (the real brain/memory/consolidate store, one folder each), its own
// mouth and its own negotiator, talking only through ONE real board folder (brain/board, the module and the store, journal and lock). No Minecraft, no server, no network, no live data.
'use strict'
const fs = require('fs'), os = require('os'), path = require('path')
const Store = require('../brain/board/store')
const registerBoard = require('../brain/board')
const EX = require('../brain/memory/consolidate')
const Engine = require('../brain/negotiate/engine')

const WORLD = 'campaign:negotiate-test:1'
const tmp = (p = 'negotiate-') => fs.mkdtempSync(path.join(os.tmpdir(), p))

// a world clock shared by both bots: the board's own unit (ticks). wall: the chat clock (ms).
function createWorld({ writers = ['ozo', 'smeo'], dir = tmp('negotiate-world-') } = {}) {
  const boardDir = path.join(dir, 'board')
  const init = Store.init({ dir: boardDir, world: WORLD, writers, unit: 'tick' }); if (!init.ok) throw new Error('board: ' + init.code)
  const w = { dir, boardDir, tick: 1000, wall: 1_800_000_000_000, agents: {}, advance(ticks = 1) { w.tick += ticks; w.wall += ticks * 50 } }
  return w
}

// one agent: a fake bot (a clock and a bag), the real board door, the real experience memory, a negotiator. `bag` is a plain map the test changes to model inventory changes.
function createAgent(world, id, { bag = {}, cfg = {}, names = {}, keepState = null, dir = null, saySink = null } = {}) {
  const folder = dir || path.join(world.dir, 'bot-' + id)
  fs.mkdirSync(folder, { recursive: true })
  const bot = { username: id + '-offline', time: { get age() { return world.tick } }, on() {}, once() {}, removeListener() {}, inventory: { items: () => Object.entries(a.bag).filter(([, n]) => n > 0).map(([name, count]) => ({ name, count })) } }
  const handle = registerBoard({ bot, log: () => {}, boardDir: world.boardDir, boardWriter: id, worldId: WORLD })
  if (!bot._board) throw new Error('board door did not open: ' + JSON.stringify(bot._boardError))
  const memory = EX.open({ dir: path.join(folder, 'memory'), world: { id: WORLD }, player: id, now: () => world.wall, saveDelayMs: 1e9 })
  const said = [], statePath = path.join(folder, 'negotiate.json')
  let state = keepState
  if (state === null) { try { state = JSON.parse(fs.readFileSync(statePath, 'utf8')) } catch { state = null } }
  const a = {
    id, bot, bag: { ...bag }, cfg, memory, said, folder, statePath, handle,
    saysOf: () => said.slice(),
    engine: null,
    start(extra = {}) {
      a.engine = Engine.createNegotiator({ me: id, board: bot._board, memory: () => (a.memoryOff ? null : memory), bag: () => ({ ...a.bag }), now: () => world.wall, say: (t) => { said.push(t); if (saySink) saySink(id, t) }, state, persist: (s) => fs.writeFileSync(statePath, JSON.stringify(s)), cfg, names, log: () => {}, ...extra })
      return a.engine
    },
    promises: (q) => memory.promise.list(q),
  }
  a.start()
  world.agents[id] = a
  return a
}
// stop one agent and bring it back later with the same folders (a restart: the bag may have changed meanwhile)
function restart(world, a, { bag } = {}) {
  a.memory.dispose && a.memory.dispose()
  return createAgent(world, a.id, { bag: bag || a.bag, cfg: a.cfg, dir: a.folder })
}

// run both agents' ticks in turn until nothing new happens (or `rounds` is reached): what a few seconds of two bots listening to the board looks like
function settle(world, rounds = 6, order = null) {
  const ids = order || Object.keys(world.agents), log = []
  for (let i = 0; i < rounds; i++) {
    let acted = 0
    for (const id of ids) { const r = world.agents[id].engine.tick(); if (r.ok && r.acts.length) { acted += r.acts.length; log.push(...r.acts.map(x => ({ by: id, ...x }))) } world.advance(5) }
    if (!acted) break
  }
  return log
}
const board = (world) => Store.inspect(world.boardDir)
const records = (a, f = {}) => a.bot._board.view({ includeDead: true, ...f }).records
const lines = (world) => Object.values(world.agents).flatMap(a => a.said.map(t => ({ by: a.id, text: t })))

module.exports = { WORLD, tmp, createWorld, createAgent, restart, settle, board, records, lines, Engine }
