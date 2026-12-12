// The offline bed's side of the shared board (issue #462, roadmap #439 R4; docs/SHARED-BOARD.md). A campaign created with --board gives its two bots ONE board folder: the journal
// brain/board writes, bound to the campaign's world id, outside both bots' own folders, and saved and restored with every checkpoint (campaign.js "shared" folders), so a rollback
// takes the board back to the same moment as the world and the bots. Everything here is opt-in: no campaign without the flag calls any of it.
//
//   dirOf(runDir)                                the board folder of a run
//   prepare({ dir, worldId, agents })            creates the board (header: world, writers = the agents' ids, unit tick) or checks the restored one is this world's; never writes an event
//   envFor(agent, dir)                           the ONLY two variables a bot gets about the board: BOT_BOARD_DIR and BOT_BOARD_WRITER
//   assertBoardIsolated(envs, folders, dir)      throws when the board would sit inside a bot's folder or another shared path, a bot would carry another variable that reaches it, a writer id is shared or missing, or the folder holds a secret
//   summarize(dir)                               what the journal says now (events, head hash, open records, writers and their processes) and whether it verifies
//   resumeCheck(saved, now)                      the board a resumed segment found against the one the checkpoint recorded
//   settle(dir)                                  after the bots were killed: removes a lock whose owner is gone
'use strict'
const fs = require('fs')
const path = require('path')
const Store = require('../../../brain/board/store')
const Ag = require('./agents')

const dirOf = (runDir) => path.join(runDir, 'board')
const inside = (parent, child) => { const rel = path.relative(path.resolve(parent), path.resolve(child)); return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel)) }

function prepare({ dir, worldId, agents }) {
  const ids = agents.map(a => a.id)
  if (ids.length < 2) return { ok: false, code: 'invalid', reason: 'a shared board needs two or more agents' }
  const r = Store.init({ dir, world: worldId, writers: ids, unit: 'tick' })
  if (!r.ok) return r
  return { ok: true, created: r.created, summary: summarize(dir) }
}

function envFor(agent, dir) { return { BOT_BOARD_DIR: path.resolve(dir), BOT_BOARD_WRITER: agent.id } }

function assertBoardIsolated(envs, folders, dir) {
  const ids = Object.keys(envs), board = path.resolve(dir)
  if (ids.length < 2) throw new Error('a shared board needs two or more agents')
  for (const [id, f] of Object.entries(folders)) if (inside(f, board) || inside(board, f)) throw new Error(`the shared board (${board}) overlaps the folder of agent ${id} (${f})`)
  const writers = new Set()
  for (const id of ids) {
    const e = envs[id]
    if (!e.BOT_BOARD_DIR || path.resolve(e.BOT_BOARD_DIR) !== board) throw new Error(`agent ${id} does not point at the shared board`)
    if (e.BOT_BOARD_WRITER !== id) throw new Error(`agent ${id} would write to the board as ${e.BOT_BOARD_WRITER}`)
    if (writers.has(e.BOT_BOARD_WRITER)) throw new Error(`two agents would write to the board as ${e.BOT_BOARD_WRITER}`)
    writers.add(e.BOT_BOARD_WRITER)
    // no other variable of a bot may reach into the board's folder (its own shared files must stay its own)
    for (const [k, v] of Object.entries(e)) if (k !== 'BOT_BOARD_DIR' && typeof v === 'string' && /[\\/]/.test(v) && inside(board, v)) throw new Error(`agent ${id}: ${k} points into the shared board`)
    for (const k of Ag.PRIVATE_KEYS) if (e[k] && inside(board, String(e[k]))) throw new Error(`agent ${id}: its private ${k} is inside the shared board`)
  }
  const s = Ag.findSecrets(board); if (s.length) throw new Error(`secret-looking file in the shared board: ${s.slice(0, 3).join(', ')}`)
}

function summarize(dir) {
  const r = Store.inspect(dir)
  if (!r.file && !r.world) return { present: false, code: r.code, reason: r.reason }
  return { present: true, ok: !!r.ok, world: r.world, unit: r.unit, seq: r.seq, head: r.head, bytes: r.bytes, tornBytes: r.tornBytes, open: r.open, activeHolds: r.activeHolds, ignored: r.ignored, broken: r.broken ? r.broken.why : null,
    writers: Object.fromEntries(Object.entries(r.writers).map(([id, w]) => [id, { events: w.events, hellos: w.hellos, pids: w.pids }])) }
}

// the board a resumed segment found right after the restore (before any bot started) against what the checkpoint recorded at its stop
function resumeCheck(saved, now) {
  const ok = !!now && now.present && now.ok && (!saved || (saved.present && now.seq === saved.seq && now.head === saved.head && now.world === saved.world))
  return { ok, saved: saved && { seq: saved.seq, head: saved.head, world: saved.world }, now: now && { present: now.present, seq: now.seq, head: now.head, world: now.world, ok: now.ok, broken: now.broken } }
}

const settle = (dir) => Store.recoverLock(dir)

module.exports = { dirOf, prepare, envFor, assertBoardIsolated, summarize, resumeCheck, settle }
