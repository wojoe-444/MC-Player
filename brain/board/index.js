// brain/board: a bot's door to the shared board of its world (issue #462, roadmap #439 R4; docs/SHARED-BOARD.md).
// Only the separately opted-in teaching client registers a routine. Without BOT_BOARD_DIR and BOT_BOARD_WRITER the service is inert.
//
//   Where it is switched on: the offline bed, in a two-player campaign created with --board. It gives each bot process ONLY a board folder (outside both bots' own folders) and the
//   writer id of that bot. The board's header (written by the bed) names the world and the writers; a bot of another world, or an id that is not a writer, is refused.
//
//   bot._board = { writer, world, unit, status(), view(filter), holds(filter), summary(),
//                  fact({lid, topic, body?, ttl?, op?}), offer({lid, item, quantity, ttl?, op?}), request({lid, item, quantity, ttl?, op?}),
//                  adjust({id, quantity}), retract({id}), hold({target, lid, units?, ttl?, op}), renew({hold, ttl?}), release({hold}),
//                  revoke({hold}) (the owner of the target only), fulfil({hold}) (the owner of the target only), permission() }
//   Every call returns { ok: true, ... } or { ok: false, code, reason }. A call that changes the board takes `op`, a retry key: repeat it with the same op and nothing happens twice.
//   The door never inspects a bag, memory, map or chest. Clients publish what they choose to say, one record at a time.
//   A hold is a note of intent. It does not let anyone take an item from a chest or a player; permission() says so.
'use strict'
const path = require('path')
const crypto = require('crypto')
const Store = require('./store')
// This process's hello key, made once when the module is first loaded. A pid alone is not enough: the OS may give a restarted bot the pid of the process before it, and the
// board then took the new hello for a retry of the old one and dropped it as a duplicate (hellos stayed 1, silently). The nonce tells two processes apart; registering again in
// the SAME process (a reconnect) keeps the same key, so a process still says hello once.
// Module hot reload evicts the board from require.cache, but the process continues.
const identity = Symbol.for('mc-player.board.hello')
const PROCESS_KEY = process[identity] ??= `${process.pid}-${crypto.randomBytes(6).toString('hex')}`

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
  const hello = () => { if (said) return; const r = board.hello({ op: `hello-${PROCESS_KEY}` }); if (r.ok) { said = true; log(`on the board of ${world} as ${writer} (pid ${process.pid}, seq ${r.seq})`) } else if (r.code !== 'no-clock') { said = true; log(`hello failed: ${r.code}: ${r.reason}`) } }
  try { hello() } catch (e) { log('hello: ' + e.message) }
  if (!said) { const onTime = () => { try { hello() } catch (e) { log('hello: ' + e.message) } if (said) bot.removeListener('time', onTime) }; bot.on('time', onTime) }

  if (env.BOT_TEACH_COAL === '1') {
    // Publication order and retry keys from the same replay as the last
    // synchronous view. Keep these details off the public board door.
    require('./teaching').install(api, id => {
      const s = board.state, seq = s.records.get(id)?.seq
      if (!s.ignored && seq && s.ops.get(id)?.seq === seq) return { epoch: s.header.created, seq }
    })
  }
  return { name: 'board', status: door.status }
}
module.exports.meta = require('./meta.json')
