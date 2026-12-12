// brain/board: a bot's door to the shared board of its world (issue #462, roadmap #439 R4; docs/SHARED-BOARD.md). A service, not a planner: it adds no scheduler task, no chat
// line and no decision. Opt-in and inert by default: without BOT_BOARD_DIR (and BOT_BOARD_WRITER) nothing is read, written or defined, and a single-player bot is exactly what it was.
//
//   Where it is switched on: the offline bed, in a two-player campaign created with --board. It gives each bot process ONLY a board folder (outside both bots' own folders) and the
//   writer id of that bot. The board's header (written by the bed) names the world and the writers; a bot of another world, or an id that is not a writer, is refused.
//
//   bot._board = { writer, world, unit, status(), view(filter), holds(filter), summary(),
//                  fact({lid, topic, body?, ttl?, op?}), offer({lid, item, quantity, ttl?, op?}), request({lid, item, quantity, ttl?, op?}),
//                  adjust({id, quantity}), retract({id}), hold({target, lid, units?, ttl?, op}), renew({hold, ttl?}), release({hold}),
//                  revoke({hold}) (the owner of the target only), fulfil({hold}) (the owner of the target only), permission() }
//   Every call returns { ok: true, ... } or { ok: false, code, reason }. A call that changes the board takes `op`, a retry key: repeat it with the same op and nothing happens twice.
//   Private by construction: this module is given no bag, no memory, no map and no chest, and never asks for one. A bot publishes what it chooses to say, one record at a time.
//   A hold is a note of intent. It does not let anyone take an item from a chest or a player; permission() says so.
'use strict'
const path = require('path')
const Store = require('./store')

module.exports = function register(api) {
  const { bot } = api
  const env = process.env
  const dir = api.boardDir || env.BOT_BOARD_DIR
  const writer = api.boardWriter || env.BOT_BOARD_WRITER
  const log = (m) => { try { if (api.log) api.log('board', m) } catch { /* logging never matters */ } }
  if (env.BOT_BOARD === '0' || !dir || !writer) return undefined                    // off: nothing defined, nothing touched
  const world = api.worldId || env.BOT_WORLD_ID || null
  if (!world) { log('no world identity: the board stays off (a board is bound to one world)'); return undefined }

  let unitMs = false
  const clock = () => {
    if (unitMs) return Date.now()
    const age = bot.time && bot.time.age
    return Number.isFinite(age) ? age : null                                       // the world's own clock: it travels with the world through a checkpoint
  }
  const opened = Store.open({ dir: path.resolve(dir), writer, world, now: () => clock() })
  if (!opened.ok) { log(`board unavailable: ${opened.code}: ${opened.reason}`); bot._boardError = { code: opened.code, reason: opened.reason }; return undefined }
  const board = opened.board
  unitMs = board.header.unit === 'ms'

  const door = {
    writer, world, unit: board.header.unit,
    status: () => ({ writer, world, dir: path.resolve(dir), ...board.summary() }),
    view: (f) => board.view(f), holds: (f) => board.holds({ owner: writer, ...(f || {}) }), summary: () => board.summary(),
    fact: (o) => board.fact(o), offer: (o) => board.offer(o), request: (o) => board.request(o),
    adjust: (o) => board.adjust(o), retract: (o) => board.retract(o),
    hold: (o) => board.hold(o), renew: (o) => board.renew(o), release: (o) => board.release(o), revoke: (o) => board.revoke(o), fulfil: (o) => board.fulfil(o),
    permission: () => board.permission(),
  }
  bot._board = door

  // say once that this process is here (which pid, when): the proof two processes share one board. Needs the world's clock, so it waits for the first time packet.
  let said = false
  const hello = () => { if (said) return; const r = board.hello({ op: `hello-${process.pid}` }); if (r.ok) { said = true; log(`on the board of ${world} as ${writer} (pid ${process.pid}, seq ${r.seq})`) } else if (r.code !== 'no-clock') { said = true; log(`hello failed: ${r.code}: ${r.reason}`) } }
  try { hello() } catch (e) { log('hello: ' + e.message) }
  if (!said) { const onTime = () => { try { hello() } catch (e) { log('hello: ' + e.message) } if (said) bot.removeListener('time', onTime) }; bot.on('time', onTime) }

  return { name: 'board', status: door.status }
}
module.exports.meta = require('./meta.json')
