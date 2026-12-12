// The runner's side of an offline campaign (issue #452): one SEGMENT = the bed starts the campaign's world (from its last checkpoint, or from the scenario's stage the very first time),
// lets the bot play for a while, stops the server, and saves a new checkpoint. Everything here is opt-in: nothing in the bed calls it unless `bed.js campaign ...` was used.
//
//   configOf({ sc, world, plan, bot })                       what a campaign is pinned to (scenario, its exact stage, the world spec, the bot): the config the store fingerprints
//   create(store, name, { sc, world, plan, bot, username })  records the identity (seed, game version, level name) and the agent's offline account, once
//   openSegment(store, name, { bot, username, config, ... }) -> { ok, seg } | { ok: false, code, reason }     takes the segment lock and decides: fresh start or resume
//   seg.restore({ worldDir, runDir })     resume only: world + the bot's saved state come back from the newest verified checkpoint (never over a folder that is not ours)
//   seg.applyState(botStateDir)           resume only: the bot's own memory replaces the seed files of its fresh folder (the seed is for a first start, not for a resumed life)
//   seg.verifyResume({ inventory, gameTime, blocks })       what the world and the bag look like at the first moment of the resumed run, against what the checkpoint said
//   seg.save({ worldDir, stateDir, run })  after the server is stopped (the world is flushed): the new checkpoint
//   seg.stopRequested() / seg.close(outcome)
//
// Several agents (issue #461): opts.agents = [{ id, username, uuid }]. Each agent has its own saved folder (agents/<id>), its own restore folder, its own bag check against its own player file,
// and a restart of one (seg.restartRequests / seg.ackRestart, bed.js campaign restart) leaves the others alone. One agent is exactly what it always was.
//
// Rules: the segment lock (segment.lock, the campaign lock's own implementation) admits one segment per campaign; a campaign that has had a checkpoint but has no valid one now is
// never started over (that would be a silent reinitialization: `campaign reset` does it on purpose); a campaign run never reads or writes the run cache (lib/store.js); a refused or
// aborted segment leaves the previous checkpoint exactly as it was.
'use strict'
const fs = require('fs')
const path = require('path')
const Cp = require('./campaign')
const F = require('./campaign-fs')
const L = require('./campaign-lock')
const I = require('./campaign-identity')

const GAME_VERSION = '1.21.6'
const LEVEL_NAME = 'world'                                     // server.properties level-name (tools/bench/lib/server.js)
const KEEP_FILES = /^(profile|zone)\.json$/                    // the bot folder's own configuration: written by the code under test and by the bed, never part of the bot's memory
const MAX_CLOCK_DRIFT = 6000                                   // ticks (5 minutes): the world runs between "server up" and the first freeze, while RCON connects
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)

// bot: one profile id (the shape every campaign had: its fingerprint is unchanged), or bots: two or more (issue #461: Ozo and Smeo in one world)
// board (issue #462): true only for a campaign created with --board, and then part of the config, so a campaign's board setting cannot change silently; absent otherwise (earlier fingerprints are unchanged)
// negotiate (issue #463): true only for a campaign created with --board --negotiate: both bots then load brain/negotiate (BOT_NEGOTIATE=1); recorded in the config for the same reason as the board
function configOf({ sc, world, plan, bot, bots, board, negotiate }) {
  const w = { id: world.id, seed: world.seed, terrain: world.terrain }
  if (world.ores) w.ores = world.ores
  const many = Array.isArray(bots) && bots.length > 1
  return { kind: 'offline-bed-campaign', scenario: sc.name, fixture: plan.fixtureHash, world: w, ...(many ? { bots: [...bots] } : { bot: Array.isArray(bots) && bots.length === 1 ? bots[0] : bot }), ...(board ? { board: true } : {}), ...(board && negotiate ? { negotiate: true } : {}) }
}
// the profile ids a campaign's config names, in the order it names them
const botsOf = (config) => config && Array.isArray(config.bots) && config.bots.length ? [...config.bots] : config && config.bot ? [config.bot] : []

// agents: [{ id, username }] (lib/agents.js roster). Legacy shape: bot + username.
function create(store, name, { sc, world, plan, bot, bots, username, agents, board, negotiate }) {
  const list = agents || [{ id: bot, username }]
  if (board && list.length < 2) return fail('invalid', 'a shared board needs two agents (--bot ozo,smeo)')
  if (negotiate && !board) return fail('invalid', 'negotiating needs the shared board (--board --negotiate)')
  return store.create(name, { world: { seed: world.seed, gameVersion: GAME_VERSION, levelName: LEVEL_NAME, terrain: world.terrain }, agents: list.map(a => ({ id: a.id, username: a.username })), config: configOf({ sc, world, plan, bot: list[0].id, bots: bots || (list.length > 1 ? list.map(a => a.id) : undefined), board, negotiate }) })
}

const pathsOf = (store, name) => { const dir = path.join(store.root, name); return { dir, lock: path.join(dir, 'segment.lock'), open: path.join(dir, 'segment-open.json'), stop: path.join(dir, 'stop-request.json'), restart: path.join(dir, 'restart-request.json'), log: path.join(dir, 'segments.jsonl') } }
const readLog = (f) => { try { return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map(l => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean) } catch { return [] } }
const appendLog = (f, rec) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.appendFileSync(f, JSON.stringify(rec) + '\n') }
const fail = (code, reason, extra) => ({ ok: false, code, reason, ...extra })

// the block counts of two worlds' boxes: -> { same, diffs: [{ block, was, now }] }
function diffCounts(was, now, max = 10) {
  const diffs = []
  for (const k of new Set([...Object.keys(was || {}), ...Object.keys(now || {})])) if ((was[k] || 0) !== (now[k] || 0)) diffs.push({ block: k, was: was[k] || 0, now: now[k] || 0 })
  return { same: !diffs.length, diffs: diffs.slice(0, max), total: diffs.length }
}
function diffInventory(was, now) {
  const missing = [], extra = []
  for (const k of new Set([...Object.keys(was || {}), ...Object.keys(now || {})])) { const a = was[k] || 0, b = now[k] || 0; if (a > b) missing.push({ item: k, was: a, now: b }); else if (b > a) extra.push({ item: k, was: a, now: b }) }
  return { same: !missing.length && !extra.length, missing, extra }
}

// the agents of a segment: opts.agents = [{ id, username, uuid }] (lib/agents.js roster), or the single-bot shape { bot, username, uuid }
const agentsOf = (opts) => opts.agents && opts.agents.length ? opts.agents : [{ id: opts.bot, username: opts.username, uuid: opts.uuid }]

// ---- one segment. opts: { agents | bot + username + uuid, config, allowConfigChange, now }
function openSegment(store, name, opts) {
  const { config } = opts, agents = agentsOf(opts), p = pathsOf(store, name), now = opts.now || Date.now
  const info = store.info(name)
  if (!info.ok) return info
  const ids = Object.keys(info.agents), want = agents.map(a => a.id)
  if (ids.length !== want.length || !want.every(id => ids.includes(id))) return fail('agent-identity', `campaign ${name} is for ${ids.join(', ') || 'nobody'}, not ${want.join(', ')}`)
  for (const a of agents) if (info.agents[a.id].username !== a.username) return fail('agent-identity', `campaign ${name} knows ${a.id} as ${info.agents[a.id].username}, not ${a.username}`)
  const lk = L.acquire(p.lock, { purpose: 'segment', now })
  if (!lk.ok) return fail('locked', `campaign ${name} already has a segment running${lk.holder ? ` (pid ${lk.holder.pid})` : ''}`, { holder: lk.holder })
  let seg = null
  try {
    // the lock is ours, so an open-marker still on disk belongs to a segment that died: its progress after the last checkpoint is gone, and the log says so
    const left = F.readJson(p.open), interrupted = left ? { ...left, interrupted: true, found: new Date(now()).toISOString() } : null
    if (interrupted) appendLog(p.log, interrupted)
    try { fs.unlinkSync(p.stop) } catch { /* none */ }
    const cur = store.info(name)                                                              // again, now that nobody else can be in the middle of a segment
    if (!cur.ok) return release(lk, cur)
    const newest = cur.checkpoints[0] || null
    if (!newest && (cur.nextSeq > 1 || cur.corrupt.length || cur.leftovers.quarantined.length)) return release(lk, fail('no-valid-checkpoint', `campaign ${name} had checkpoints but none verifies now; it will not be started over silently (campaign reset ${name} --confirm ${name} starts a new timeline on purpose)`, { corrupt: cur.corrupt, quarantined: cur.leftovers.quarantined }))
    if (!newest && !same(cur.config, config) && !opts.allowConfigChange) return release(lk, fail('config-changed', `the scenario, its stage or the world no longer matches what campaign ${name} was created with (--allow-config-change to start it anyway)`, { was: cur.config, now: config }))
    const index = readLog(p.log).filter(r => r.outcome === 'saved').length + 1
    seg = { name, bot: agents[0].id, username: agents[0].username, agents: agents.map(a => a.id), config, id: cur.id, epoch: cur.epoch, index, fresh: !newest, from: newest ? { seq: newest.seq, epoch: cur.epoch } : null, interrupted, expect: null, restored: null, world: cur.world, startedAt: new Date(now()).toISOString(), stopFlag: null }
    F.atomicWriteJson(p.open, { pid: process.pid, startedAt: seg.startedAt, index, resumesFrom: seg.from, run: opts.runId || null })
    return { ok: true, seg: Object.assign(seg, methods(store, name, p, lk, opts, seg)) }
  } catch (e) { if (!seg) lk.release(); return fail('error', e && e.message || String(e)) }
}
function release(lk, r) { lk.release(); return r }

function methods(store, name, p, lk, opts, seg) {
  const agents = agentsOf(opts), now = opts.now || Date.now, many = agents.length > 1
  const idn = () => ({ world: seg.world, agents: Object.fromEntries(agents.map(a => [a.id, { username: a.username }])) })
  const stageName = (id) => many ? `agent-restore-${id}` : 'agent-restore'                           // one agent keeps the folder it always had
  return {
    // resume: world and every agent's state out of the newest checkpoint that verifies. Never over a folder that is not empty and not ours (the store refuses).
    // boardDir (a campaign with a shared board, issue #462): the board of the same checkpoint comes back to this folder, so the world, the bots and the board are one moment
    restore({ worldDir, runDir, boardDir }) {
      if (seg.fresh) return { ok: true, resumed: false }
      const stageDirs = Object.fromEntries(agents.map(a => [a.id, path.join(runDir, stageName(a.id))]))
      const r = store.restore(name, { worldDir, agents: stageDirs, ...(seg.config && seg.config.board && boardDir ? { shared: { board: boardDir } } : {}), identity: idn(), config: seg.config, allowConfigChange: !!opts.allowConfigChange })
      if (!r.ok) return r
      const lv = I.readLevelDat(worldDir)
      if (!lv.ok) return fail('identity-unreadable', 'the restored world has no readable level.dat: ' + lv.reason)
      if (String(lv.identity.seed) !== String(seg.world.seed) || lv.identity.gameVersion !== seg.world.gameVersion) return fail('world-identity', `the restored world says seed ${lv.identity.seed}, ${lv.identity.gameVersion}; the campaign is seed ${seg.world.seed}, ${seg.world.gameVersion}`)
      // each agent is compared with ITS OWN player file in the restored world (named by its account's uuid), never with another agent's
      const players = {}
      for (const a of agents) { const pl = a.uuid ? I.readPlayerData(worldDir, a.uuid) : { ok: false }; players[a.id] = pl.ok ? { inventory: pl.inventory, pos: pl.pos } : null }
      const first = players[agents[0].id]
      seg.restored = { seq: r.seq, clock: r.clock, provenance: r.provenance, stageDir: stageDirs[agents[0].id], stageDirs, skipped: r.skipped }
      seg.expect = { inventory: first ? first.inventory : null, pos: first ? first.pos : null, clock: r.clock, blocks: r.provenance && r.provenance.stop && r.provenance.stop.blocks || null, memory: r.provenance && r.provenance.stop && r.provenance.stop.memory || null, board: r.provenance && r.provenance.stop && r.provenance.stop.board || null, ...(many ? { players } : {}) }
      return { ok: true, resumed: true, seq: r.seq, clock: r.clock, fellBack: seg.from && r.seq !== seg.from.seq ? { planned: seg.from.seq, restored: r.seq } : null, skipped: r.skipped, expect: seg.expect }
    },
    // an agent's memory comes back; its fresh folder's seed files (goals, strategy) were for a first life. profile.json and zone.json stay: they belong to the code and the arena.
    // Only this agent's own saved folder is read: another agent's memory can never land here.
    applyState(stateDir, id = agents[0].id) {
      if (!seg.restored) return { files: 0 }
      const from = seg.restored.stageDirs[id]
      if (!from) return { files: 0 }
      for (const n of fs.readdirSync(stateDir)) if (!KEEP_FILES.test(n)) F.removeInside(stateDir, path.join(stateDir, n))
      let files = 0
      fs.cpSync(from, stateDir, { recursive: true, filter: (s) => { const rel = path.relative(from, s).split(path.sep).join('/'); if (rel === Cp.TARGET_MARKER) return false; if (rel && fs.lstatSync(s).isFile()) files++; return !KEEP_FILES.test(rel) } })
      return { files }
    },
    // the first moment of the resumed run (bot joined, world frozen): bag, clock and terrain against what the checkpoint holds. { inventory, gameTime, blocks } are what the server shows now.
    // Several agents: { inventories: { id: bag } } and one bag check each, named after the agent.
    // memory: { id: summary } = what each agent's world memory file (agents.memorySummary) holds right after its folder came back, against what it held when the checkpoint was made
    // board: the shared board's summary (tools/offline/lib/board.js) right after its folder came back, before any bot started, against the one the checkpoint recorded (a campaign with --board only)
    verifyResume({ inventory, inventories, gameTime, blocks, memory, board }) {
      if (!seg.expect) return { ok: true, skipped: 'not a resume' }
      const e = seg.expect, out = { checks: [] }
      const add = (id, ok, detail) => out.checks.push({ id, ok: !!ok, ...detail })
      if (many) {
        for (const a of agents) {
          const was = e.players && e.players[a.id] && e.players[a.id].inventory, id = `bag is the saved bag (${a.id})`
          if (was) { const d = diffInventory(was, (inventories || {})[a.id] || {}); add(id, d.same, { missing: d.missing, extra: d.extra }) } else add(id, false, { reason: 'no saved player data to compare with' })
        }
      } else if (e.inventory) { const d = diffInventory(e.inventory, inventory || {}); add('bag is the saved bag', d.same, { missing: d.missing, extra: d.extra }) } else add('bag is the saved bag', false, { reason: 'no saved player data to compare with' })
      const was = e.clock.gameTime, drift = gameTime == null ? null : gameTime - was
      add('clock continues from the checkpoint', drift != null && drift >= 0 && drift <= MAX_CLOCK_DRIFT, { expected: was, observed: gameTime, driftTicks: drift })
      if (e.blocks) { const d = diffCounts(e.blocks, blocks || {}); add('terrain is the saved terrain (no rebuild)', d.same, { diffs: d.diffs, total: d.total }) } else add('terrain is the saved terrain (no rebuild)', false, { reason: 'the checkpoint holds no block counts to compare with' })
      // each bot's own world memory (#448): the same file, the same counts, for this world and this player, and no other player's file in the folder
      if (e.memory) for (const a of agents) {
        const was = e.memory[a.id], now = memory && memory[a.id]; if (!was) continue
        const same = !!now && was.present === now.present && ['cells', 'containers', 'places', 'hazards', 'bytes'].every(k => was[k] === now[k]) && (!was.present || (now.worldOk && now.playerOk)) && !(now.otherPlayers || []).length
        add(many ? `world memory is the saved memory (${a.id})` : 'world memory is the saved memory', same, { saved: was && { present: was.present, cells: was.cells, places: was.places, bytes: was.bytes }, now: now && { present: now.present, cells: now.cells, places: now.places, bytes: now.bytes, worldOk: now.worldOk, playerOk: now.playerOk, otherPlayers: now.otherPlayers } })
      }
      if (seg.config && seg.config.board) {
        const was = e.board, now = board, same = !!now && now.present && now.ok && (!was || (now.seq === was.seq && now.head === was.head && now.world === was.world))
        add('board is the saved board', same, { saved: was && { seq: was.seq, head: was.head }, now: now && { present: now.present, seq: now.seq, head: now.head, world: now.world, ok: now.ok, broken: now.broken }, ...(was ? {} : { note: 'the checkpoint holds no board: a new one was started' }) })
      }
      out.ok = out.checks.every(c => c.ok)
      return out
    },
    // after the server stopped: save the checkpoint. run: { id, seconds, startedAtMs, endedAtMs, minutes, scale, botRandom, code, profile, deps, bedVersion, scenario, world, stop, deaths, inventory, inventories, blocks, manifest }
    // stateDir (one agent) or stateDirs ({ id: dir }, several)
    save({ worldDir, stateDir, stateDirs, boardDir, run }) {
      const lv = I.readLevelDat(worldDir)
      if (!lv.ok) return fail('identity-unreadable', lv.reason)
      const dirs = stateDirs || { [agents[0].id]: stateDir }
      const prevWall = seg.restored && seg.restored.clock && seg.restored.clock.wallMs || 0
      const clock = { gameTime: lv.clock.gameTime, dayTime: lv.clock.dayTime == null ? 0 : lv.clock.dayTime, wallMs: Math.round(prevWall + (run.seconds || 0) * 1000) }
      const provenance = { kind: 'bed-segment', segment: seg.index, run: run.id, scenario: run.scenario, world: run.world, bot: agents[0].id, ...(many ? { bots: agents.map(a => a.id) } : {}), code: run.code, profile: run.profile, bedVersion: run.bedVersion, dependencies: run.deps,
        resumedFrom: seg.restored ? { seq: seg.restored.seq, epoch: seg.epoch } : null, started: new Date(run.startedAtMs).toISOString(), ended: new Date(run.endedAtMs).toISOString(), seconds: Math.round(run.seconds || 0), minutes: run.minutes, scale: run.scale, botRandom: run.botRandom,
        ...(run.settlement ? { settlement: run.settlement } : {}), conditionKey: run.manifest && run.manifest.conditionKey, runKey: run.manifest && run.manifest.runKey, deaths: run.deaths, stop: { reason: run.stop, inventory: run.inventory, ...(many ? { inventories: run.inventories } : {}), blocks: run.blocks, ...(run.memory ? { memory: run.memory } : {}), ...(run.board ? { board: run.board } : {}) } }
      const r = store.save(name, { worldDir, agents: dirs, ...(seg.config && seg.config.board && boardDir ? { shared: { board: boardDir } } : {}), identity: idn(), clock, config: seg.config, provenance, label: `${name} segment ${seg.index}`, exclude: [/^(profile|zone)\.json$/, /(^|\/)board\.lock(\.recovery)?$/] })
      return r
    },
    stopRequested() { if (seg.stopFlag) return seg.stopFlag; try { if (fs.existsSync(p.stop)) return (F.readJson(p.stop, {}).why || 'stop requested') } catch { /* none */ } return null },
    requestStop(why) { seg.stopFlag = why || 'stop requested' },
    // restart requests (bed.js campaign restart NAME --agent ID): [{ nonce, agents: [id], why }] for the supervisor; ack removes the file once every named agent was dealt with
    restartRequests() { const r = F.readJson(p.restart); return r && Array.isArray(r.agents) ? [r] : [] },
    ackRestart(req, outcome) { try { appendLog(p.log, { at: new Date(now()).toISOString(), event: 'restart', segment: seg.index, requested: req.agents, ...outcome, why: req.why || null }) } catch { /* the file goes anyway */ } try { fs.unlinkSync(p.restart) } catch { /* none */ } },
    close(outcome = {}) {
      try { appendLog(p.log, { at: new Date(now()).toISOString(), segment: seg.index, pid: process.pid, started: seg.startedAt, resumedFrom: seg.restored ? seg.restored.seq : null, ...outcome }) } catch { /* the checkpoint is what counts */ }
      for (const f of [p.open, p.stop, p.restart]) try { fs.unlinkSync(f) } catch { /* none */ }
      lk.release()
    }
  }
}

// the segment lock's owner when it is alive on this machine (read only: a probe must not take the lock a starting segment is about to ask for)
function runningHolder(p) { const h = F.readJson(p.lock); return h && (h.host !== require('os').hostname() || L.defaultAlive(h.pid)) ? h : null }

// ask the segment that is running to stop in an orderly way (it checkpoints, then ends). -> { ok, running }
function requestStop(store, name, why = 'stop requested by `bed.js campaign stop`') {
  const info = store.info(name); if (!info.ok) return info
  const p = pathsOf(store, name), h = runningHolder(p)
  if (!h) return { ok: true, running: false, reason: 'no segment is running' }
  F.atomicWriteJson(p.stop, { why, at: new Date().toISOString(), by: process.pid })
  return { ok: true, running: true, holder: { pid: h.pid, at: h.at } }
}

// ask the running segment to restart ONE or more of its agents (the others keep playing, untouched). -> { ok, running }
function requestRestart(store, name, agentIds, why = 'restart requested by `bed.js campaign restart`') {
  const info = store.info(name); if (!info.ok) return info
  const ids = [...new Set(agentIds || [])]
  if (!ids.length) return fail('invalid', 'name the agent to restart (--agent ID)')
  const unknown = ids.filter(id => !info.agents[id]); if (unknown.length) return fail('unknown-agent', `campaign ${name} has no agent ${unknown.join(', ')} (it has ${Object.keys(info.agents).join(', ')})`)
  const p = pathsOf(store, name), h = runningHolder(p)
  if (!h) return { ok: true, running: false, reason: 'no segment is running' }
  if (F.readJson(p.restart)) return fail('pending', 'an earlier restart request is still waiting for the running segment')
  F.atomicWriteJson(p.restart, { agents: ids, why, at: new Date().toISOString(), by: process.pid })
  return { ok: true, running: true, agents: ids, holder: { pid: h.pid, at: h.at } }
}

// run a campaign operation that must not overlap a segment (reset, destroy, cleanup)
function exclusive(store, name, fn) {
  const info = store.info(name)
  if (!info.ok) return info
  const p = pathsOf(store, name), lk = L.acquire(p.lock, { purpose: 'maintenance' })
  if (!lk.ok) return fail('locked', `campaign ${name} has a segment running${lk.holder ? ` (pid ${lk.holder.pid})` : ''}`, { holder: lk.holder })
  try { return fn() } finally { lk.release() }
}

function describe(store, name) {
  const info = store.info(name); if (!info.ok) return info
  const p = pathsOf(store, name)
  return { ...info, running: !!runningHolder(p), segments: readLog(p.log).slice(-8) }
}

module.exports = { GAME_VERSION, LEVEL_NAME, MAX_CLOCK_DRIFT, configOf, botsOf, agentsOf, create, openSegment, requestStop, requestRestart, exclusive, describe, diffCounts, diffInventory, pathsOf }
