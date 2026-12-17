// The offline bed's agents (issue #461): who plays in a run, under which offline account, in which folder, with which environment. Pure helpers, no Minecraft.
//
//   roster(botIds)                       -> [{ id, username, uuid }]   one entry per bot profile. ONE bot keeps the bed's historic account name (OzoOffline, whatever the profile): a
//                                           single-player run is exactly what it was. Two or more bots each get their own offline name (OzoOffline, SmeoOffline).
//   parseBots(text)                      'ozo,smeo' -> ['ozo', 'smeo'] (known profiles only, no repeats)
//   botFolders(runDir, roster)           { id: <folder> }   one bot folder per agent: its profile, its brain/state, its logs, its inventory file, its shared files, its memory
//   agentEnv(base, agent, ...)           the environment of ONE bot process: its own account name, its own shared folder, the bed's port, no credentials
//   assertIsolated(envs, folders)        throws when two agents would share a folder, an account name or a private file path
//   memorySummary(stateDir, worldId, p)  what a bot's world memory (brain/memory/world, #448) holds, read from its file: the proof that it survived a resume
//   mergePlayers(results)                the top-level fields of a two-player result from the per-player ones
//
// Multi-player qualification (CIV-04, issue #731): pure checks that more offline players can share one bed server without leaking into each other. They read
// records the bed already writes (or synthetic ones); they start nothing, download nothing and change no guard: the roster above still knows only ozo and smeo.
//   assertDisjointRegions(regions, o)    throws when two players' work boxes overlap (or sit closer than o.gap blocks); a malformed box is refused, never ignored
//   checkCrossTalk(agents, records)      { ok, problems }: every player's state, memory, inventory and score record is its own and names no other player
//   resourceNeed(bots, budget)           the RAM and disk a run of this many offline players needs (server + per bot)
//   qualifyResources(bots, measured, b)  { ok, problems, unobserved }: free RAM, free disk and tick health against that need; a missing measurement is never a pass
//   qualify({ agents, regions, records, measured })  the three together: one stage's qualification record
//   stagingCheck(bots, history)          { ok, requires }: two before four. 1 or 2 players need nothing (today's runs); more need a passing record at the stage below
//   assertStaging(bots, history)         the same, throwing
'use strict'
const fs = require('fs')
const path = require('path')

const KNOWN = ['ozo', 'smeo']
const OFFLINE_NAMES = { ozo: 'OzoOffline', smeo: 'SmeoOffline' }                  // offline-mode names: never the Microsoft accounts of the live bots
const SINGLE_NAME = OFFLINE_NAMES.ozo                                               // a run with one bot has always used this name, for either profile
const LIVE = ['ozogo444', 'smeo444']
const VALID_NAME = /^[A-Za-z0-9_]{3,16}$/

// the server module's own derivation of an offline player's uuid (the saved playerdata and stats files are named by it)
const offlineUuid = (name) => require('../../bench/lib/server').offlineUuid(name)

function parseBots(text, fallback = 'ozo') {
  const ids = String(text == null || text === '' ? fallback : text).split(',').map(s => s.trim().toLowerCase()).filter(Boolean)
  if (!ids.length) throw new Error('no bot named')
  for (const id of ids) if (!KNOWN.includes(id)) throw new Error(`unknown bot "${id}" (have ${KNOWN.join(', ')})`)
  if (new Set(ids).size !== ids.length) throw new Error(`a bot is listed twice: ${ids.join(',')}`)
  return ids
}

function roster(botIds) {
  const ids = Array.isArray(botIds) ? botIds : [botIds || 'ozo']
  parseBots(ids.join(','))
  const out = ids.map(id => ({ id, username: ids.length === 1 ? SINGLE_NAME : OFFLINE_NAMES[id] }))
  const seen = new Set()
  for (const a of out) {
    const low = a.username.toLowerCase()
    if (!VALID_NAME.test(a.username)) throw new Error(`${a.username} is not a valid offline account name`)
    if (LIVE.includes(low)) throw new Error(`${a.username} is a live account; the bed uses offline names only`)
    if (seen.has(low)) throw new Error(`two agents would share the account name ${a.username}`)
    seen.add(low)
    a.uuid = offlineUuid(a.username)
  }
  return out
}

// one agent: the folder tree stays what it was (<run>/bot) so that one bot's artifacts are where they always were; two or more get <run>/bots/<id>
function botFolders(runDir, agents) {
  const out = {}
  for (const a of agents) out[a.id] = agents.length === 1 ? path.join(runDir, 'bot') : path.join(runDir, 'bots', a.id)
  return out
}
const stateDirOf = (botDir) => path.join(botDir, 'brain', 'state')
const sharedDirOf = (botDir) => path.join(stateDirOf(botDir), 'campaign-shared')

// every env var that carries a path of the bot's own or a name of its own: these must differ between two agents
const PRIVATE_KEYS = ['MC_EMAIL', 'BENCH_NAME', 'BOT_REGISTRY', 'BOT_PLACED', 'BOT_SHARED', 'BOT_BASES_DIR', 'BOT_LEDGER_DIR', 'BOT_MOBFARM_CLAIM', 'BOT_MOBFARM_REPAIR_CLAIM', 'BOT_SCHEMATIC_CLAIM']
const CREDENTIAL_KEY = /TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|API_?KEY|^ANTHROPIC|^CLAUDE|^GH_|^GITHUB_|^OPENROUTER|^AWS_|^AZURE_|^GOOGLE_|MC_FRESH_MCA/i

function assertIsolated(envs, folders) {
  const dirs = Object.entries(folders)
  for (let i = 0; i < dirs.length; i++) for (let j = i + 1; j < dirs.length; j++) {
    const [a, pa] = dirs[i], [b, pb] = dirs[j], ra = path.resolve(pa), rb = path.resolve(pb)
    if (ra === rb || ra.startsWith(rb + path.sep) || rb.startsWith(ra + path.sep)) throw new Error(`agents ${a} and ${b} would share a folder (${pa}, ${pb})`)
  }
  const ids = Object.keys(envs)
  for (const k of PRIVATE_KEYS) {
    const seen = new Map()
    for (const id of ids) {
      const v = envs[id][k]; if (v == null) continue
      const key = String(v).toLowerCase()
      if (seen.has(key)) throw new Error(`agents ${seen.get(key)} and ${id} would share ${k}=${v}`)
      seen.set(key, id)
    }
  }
  for (const id of ids) for (const k of Object.keys(envs[id])) if (CREDENTIAL_KEY.test(k)) throw new Error(`agent ${id} would carry the credential-like variable ${k}`)
}

// the player a bot's world memory is filed under: its profile's name, lower-cased (brain/memory/world/identity.js resolvePlayer)
function playerOf(stateDir) {
  try { const n = JSON.parse(fs.readFileSync(path.join(stateDir, 'profile.json'), 'utf8').replace(/^﻿/, '')).name; return typeof n === 'string' && n.trim() ? n.trim().toLowerCase() : null } catch { return null }
}

// account and key files that must never be in a bot folder of the bed (the live bots' Microsoft sign-in, LAN port, local env). Looks a few levels down and never follows a link (node_modules is one).
const SECRET_FILE = /(^auth-cache$|\.key$|^bot\.local\.env$|^lan-port\.txt$|^launcher_accounts.*\.json$|\.pem$|^\.env$)/i
function findSecrets(dir, depth = 4) {
  const out = []
  const walk = (d, n) => {
    let es = []; try { es = fs.readdirSync(d, { withFileTypes: true }) } catch { return }
    for (const e of es) {
      if (e.isSymbolicLink() || e.name === 'node_modules' || e.name === '.git') continue
      if (SECRET_FILE.test(e.name)) { out.push(path.relative(dir, path.join(d, e.name)).split(path.sep).join('/')); continue }
      if (e.isDirectory() && n < depth) walk(path.join(d, e.name), n + 1)
    }
  }
  walk(dir, 0)
  return out
}

// what a restart of ONE bot did, from the lifecycle events and every bot's samples: its bag before and after, how long it was away, and that the others kept their process and kept being sampled.
// events: [{ id, event, pid, from, at, t }]; samplesBy: { id: [{ t, pos, inv }] }
function restartEvidence(events, samplesBy, t0) {
  const sec = (e) => typeof e.t === 'number' ? e.t : (e.at - t0) / 1000
  const bag = (inv) => Object.entries(inv || {}).sort(([a], [b]) => a < b ? -1 : 1).map(([k, v]) => k + ':' + v).join(',')
  const ids = Object.keys(samplesBy), out = []
  for (const e of events.filter(x => x.event === 'restart-requested')) {
    const T = sec(e), mine = samplesBy[e.id] || []
    const lastBefore = [...mine].reverse().find(s => s.t <= T && s.pos), firstAfter = mine.find(s => s.t > T && s.pos)
    const others = {}
    for (const id of ids.filter(i => i !== e.id)) {
      const theirs = samplesBy[id] || [], around = theirs.filter(s => s.t >= T - 15 && s.t <= T + 15), withPos = around.filter(s => s.pos)
      const touched = events.some(x => x.id === id && x.event !== 'start' && sec(x) >= T - 1 && sec(x) <= T + 60)           // an exit, a restart or a give-up of the other bot near this one
      let gap = 0; for (let i = 1; i < around.length; i++) gap = Math.max(gap, around[i].t - around[i - 1].t)
      others[id] = { pid: (events.filter(x => x.id === id && x.event === 'start')[0] || {}).pid || null, untouched: !touched, samples: around.length, samplesWithPosition: withPos.length, maxGapSec: +gap.toFixed(1), bagBefore: (([...theirs].reverse().find(s => s.t <= T && s.pos)) || {}).inv || null, bagAfter: ((theirs.find(s => s.t > T && s.pos)) || {}).inv || null }
    }
    // what the bag lost across the restart (items fewer afterwards): the bot keeps playing, so it may also have gained; a reset bag loses everything
    const lost = lastBefore && firstAfter ? Object.entries(lastBefore.inv || {}).filter(([k, v]) => ((firstAfter.inv || {})[k] || 0) < v).map(([k, v]) => ({ item: k, was: v, now: (firstAfter.inv || {})[k] || 0 })) : null
    out.push({ agent: e.id, atSec: +T.toFixed(1), pidBefore: e.from || null, pidAfter: e.pid || null, bagBefore: lastBefore ? lastBefore.inv : null, bagAfter: firstAfter ? firstAfter.inv : null, lost, nothingLost: lost ? !lost.length : null,
      sameBag: !!(lastBefore && firstAfter) && bag(lastBefore.inv) === bag(firstAfter.inv), rejoinedAfterSec: lastBefore && firstAfter ? +(firstAfter.t - lastBefore.t).toFixed(1) : null, others })
  }
  return out
}

// -> the world memory file of this player in this world under a bot's state folder, and what it holds. Reads the file the memory itself wrote; never writes.
function memoryFile(stateDir, worldId, player) {
  try { return require('../../../brain/memory/world/store').fileFor(path.join(stateDir, 'memory'), worldId, player) } catch { return null }
}
function memorySummary(stateDir, worldId, player) {
  const out = { present: false, file: null, world: null, player: null, worldOk: false, playerOk: false, cells: 0, containers: 0, places: 0, hazards: 0, bytes: 0, files: 0, otherPlayers: [] }
  const p = String(player || '').trim().toLowerCase(), f = p ? memoryFile(stateDir, worldId, p) : null
  // every memory file the folder holds, any world, any player: a second player's file in this folder would be a leak
  const root = path.join(stateDir, 'memory', 'world')
  try { for (const w of fs.readdirSync(root, { withFileTypes: true })) if (w.isDirectory()) for (const e of fs.readdirSync(path.join(root, w.name))) if (/\.json$/.test(e)) {
    out.files++
    try { const j = JSON.parse(fs.readFileSync(path.join(root, w.name, e), 'utf8').replace(/^﻿/, '')); if (j && j.player && j.player !== p) out.otherPlayers.push(j.player) } catch { /* torn: the memory sets it aside itself */ }
  } } catch { /* no memory folder yet */ }
  if (!f) return out
  out.file = path.relative(stateDir, f).split(path.sep).join('/')
  try {
    const raw = fs.readFileSync(f, 'utf8'), j = JSON.parse(raw.replace(/^﻿/, ''))
    out.present = true; out.bytes = Buffer.byteLength(raw)
    out.world = j.world && j.world.id || null; out.player = j.player || null
    out.worldOk = out.world === worldId; out.playerOk = out.player === p
    out.cells = Object.keys(j.cells || {}).length; out.containers = Object.keys(j.containers || {}).length; out.places = Object.keys(j.places || {}).length; out.hazards = Object.keys(j.hazards || {}).length
  } catch { /* none yet */ }
  return out
}

// two-player results: the top-level result of a run is the sum of its players (a check id carries the player it belongs to); each player's own result stays whole under players[id]
function mergePlayers(players, sharedChecks = []) {
  const ids = Object.keys(players), checks = [], failed = []
  for (const id of ids) for (const c of players[id].checks || []) checks.push({ ...c, id: `${id}: ${c.id}` })
  for (const id of ids) for (const f of players[id].failed || []) failed.push(`${id}: ${f}`)
  for (const c of sharedChecks) {
    const id = 'world: ' + c.id
    checks.push({ ...c, id })
    if (!c.ok) failed.push(id)
  }
  return { checks, failed, pass: sharedChecks.every(c => c.ok) && ids.every(id => players[id].pass), flagsWeight: ids.reduce((a, id) => a + (players[id].flags ? players[id].flags.weight : 0), 0) }
}

// ---- multi-player qualification (CIV-04, #731): pure, offline, no server

// a work box [x0, y0, z0, x1, y1, z1], inclusive, as the C1 layout's box; ordered corners and whole numbers only
function boxOf(id, b) {
  if (!Array.isArray(b) || b.length !== 6 || !b.every(Number.isSafeInteger)) throw new Error(`player ${id}: a work region must be [x0, y0, z0, x1, y1, z1] in whole blocks, got ${JSON.stringify(b)}`)
  if (b[0] > b[3] || b[1] > b[4] || b[2] > b[5]) throw new Error(`player ${id}: a work region's first corner must be its lowest (${b.join(', ')})`)
  return b
}
const overlap1 = (a0, a1, b0, b1, gap) => a0 <= b1 + gap && b0 <= a1 + gap
// every player works in its own box: two boxes that overlap (or, with o.gap, come within gap blocks on every axis) would let one player's digging, placing
// or item clean-up touch the other's work. A player may list several boxes. Returns the boxes it checked.
function assertDisjointRegions(regions, o = {}) {
  const gap = o.gap == null ? 0 : o.gap
  if (!Number.isSafeInteger(gap) || gap < 0) throw new Error(`the gap between work regions must be a whole number of blocks, got ${gap}`)
  if (!regions || typeof regions !== 'object' || Array.isArray(regions)) throw new Error('work regions must be { player: box or [box, ...] }')
  const list = []
  for (const [id, r] of Object.entries(regions)) {
    const boxes = Array.isArray(r) && r.length && Array.isArray(r[0]) ? r : [r]
    for (const b of boxes) list.push({ id, box: boxOf(id, b) })
  }
  if (!list.length) throw new Error('no work region given')
  for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
    const A = list[i], B = list[j]
    if (A.id === B.id) continue
    const [a, b] = [A.box, B.box]
    if (overlap1(a[0], a[3], b[0], b[3], gap) && overlap1(a[1], a[4], b[1], b[4], gap) && overlap1(a[2], a[5], b[2], b[5], gap))
      throw new Error(`the work regions of ${A.id} [${a.join(', ')}] and ${B.id} [${b.join(', ')}] ${gap ? `are within ${gap} blocks of each other` : 'overlap'}`)
  }
  return list
}

// every record a player leaves is its own. agents: [{ id, username, uuid, player }] (the runner's agents). records: { id: { state, memory, inventory, score } }, each part optional:
//   state     { username?, player?, stateDir? }          what the bot's own folder says it is
//   memory    memorySummary(...)                         its world memory: filed under its own player, and no other player's file beside it
//   inventory { owner, counts }                          a bag read: owner is the uuid or account name it was read from
//   score     players[id] of a result                    its username, and no check carrying another player's id
// Returns every problem at once; a record for a player not in the run is a problem, a missing part is not checked (say which parts a stage requires with o.require).
function checkCrossTalk(agents, records, o = {}) {
  const problems = [], ids = (agents || []).map(a => a.id), byId = Object.fromEntries((agents || []).map(a => [a.id, a]))
  const req = o.require || []
  const low = (v) => v == null ? null : String(v).toLowerCase()
  if (!records || typeof records !== 'object') return { ok: false, problems: ['no records'] }
  for (const id of Object.keys(records)) if (!byId[id]) problems.push(`a record for ${id}, who is not a player of this run`)
  const owners = new Map(), stateDirs = new Map(), memFiles = new Map()
  const once = (map, key, id, what) => { if (key == null) return; const k = low(key); if (map.has(k) && map.get(k) !== id) problems.push(`${map.get(k)} and ${id} share ${what} ${key}`); else map.set(k, id) }
  for (const id of ids) {
    const a = byId[id], r = records[id] || {}
    for (const part of req) if (r[part] == null) problems.push(`${id}: no ${part} record`)
    if (r.state) {
      if (r.state.username != null && r.state.username !== a.username) problems.push(`${id}: its state names the account ${r.state.username}, not ${a.username}`)
      if (r.state.player != null && a.player != null && low(r.state.player) !== low(a.player)) problems.push(`${id}: its state names the player ${r.state.player}, not ${a.player}`)
      once(stateDirs, r.state.stateDir, id, 'the state folder')
    }
    if (r.memory) {
      const m = r.memory
      if (m.player != null && a.player != null && low(m.player) !== low(a.player)) problems.push(`${id}: its world memory is filed under ${m.player}, not ${a.player}`)
      if (Array.isArray(m.otherPlayers) && m.otherPlayers.length) problems.push(`${id}: its memory folder holds another player's file (${[...new Set(m.otherPlayers)].join(', ')})`)
      if (m.file != null && r.state && r.state.stateDir) once(memFiles, require('path').resolve(r.state.stateDir, m.file), id, 'the memory file')
    }
    if (r.inventory) {
      const owner = r.inventory.owner
      if (owner == null) problems.push(`${id}: its bag read names no owner`)
      else if (owner !== a.uuid && owner !== a.username) problems.push(`${id}: its bag was read from ${owner}, not ${a.username}`)
      once(owners, owner, id, 'the bag of')
      const c = r.inventory.counts
      if (c != null && (typeof c !== 'object' || Array.isArray(c) || !Object.values(c).every(v => Number.isSafeInteger(v) && v >= 0))) problems.push(`${id}: its bag counts are malformed`)
    }
    if (r.score) {
      const sc = r.score
      if (sc.username != null && sc.username !== a.username) problems.push(`${id}: its score names the account ${sc.username}, not ${a.username}`)
      if (sc.player != null && a.player != null && low(sc.player) !== low(a.player)) problems.push(`${id}: its score names the player ${sc.player}, not ${a.player}`)
      for (const c of sc.checks || []) for (const other of ids.filter(x => x !== id)) if (typeof c.id === 'string' && (c.id.startsWith(other + ': ') || c.id.startsWith('world: '))) problems.push(`${id}: its score holds the check "${c.id}"`)
    }
  }
  return { ok: !problems.length, problems }
}

// the bed's own budget for one offline run (conservative; a person may lower or raise it, never a run): one server, then each bot process and its folder
const RESOURCE_BUDGET = Object.freeze({ serverRamMB: 2048, botRamMB: 512, minFreeDiskMB: 4096, botDiskMB: 512, maxMeanMspt: 40, maxP95Mspt: 50, minTps: 19 })
function resourceNeed(bots, budget = RESOURCE_BUDGET) {
  if (!Number.isSafeInteger(bots) || bots < 1) throw new Error(`the number of players must be a whole number above zero, got ${bots}`)
  return { bots, ramMB: budget.serverRamMB + bots * budget.botRamMB, diskMB: budget.minFreeDiskMB + bots * budget.botDiskMB }
}
// measured: { freeRamMB, freeDiskMB, tick: { meanMspt, p95Mspt, tps, bots } }; the tick health must come from a run with at least this many players (a quieter one proves nothing)
function qualifyResources(bots, measured, budget = RESOURCE_BUDGET) {
  const need = resourceNeed(bots, budget), problems = [], unobserved = [], m = measured || {}, t = m.tick || {}
  const num = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0
  const at = (what, v, ok, msg) => { if (!num(v)) unobserved.push(what); else if (!ok(v)) problems.push(msg(v)) }
  at('free RAM', m.freeRamMB, v => v >= need.ramMB, v => `free RAM ${v} MB is below the ${need.ramMB} MB ${bots} players need`)
  at('free disk', m.freeDiskMB, v => v >= need.diskMB, v => `free disk ${v} MB is below the ${need.diskMB} MB ${bots} players need`)
  at('mean tick time', t.meanMspt, v => v <= budget.maxMeanMspt, v => `the mean tick took ${v} ms (at most ${budget.maxMeanMspt})`)
  at('p95 tick time', t.p95Mspt, v => v <= budget.maxP95Mspt, v => `the 95th-percentile tick took ${v} ms (at most ${budget.maxP95Mspt})`)
  at('ticks per second', t.tps, v => v >= budget.minTps, v => `the server ran ${v} ticks per second (at least ${budget.minTps})`)
  if (!Number.isSafeInteger(t.bots)) unobserved.push('players during the tick measurement')
  else if (t.bots < bots) problems.push(`the tick health was measured with ${t.bots} players, not ${bots}`)
  return { ok: !problems.length && !unobserved.length, need, problems, unobserved }
}

// one stage's qualification: regions, cross-talk and resources together. Never throws on a failed check: the record says what failed.
function qualify({ agents, regions, records, measured, budget, gap, require: req } = {}) {
  const bots = (agents || []).length, problems = []
  let regionsOk = true
  try { assertDisjointRegions(regions, { gap }); for (const a of agents || []) if (!regions || !Object.hasOwn(regions, a.id)) { regionsOk = false; problems.push(`${a.id}: no work region`) } } catch (e) { regionsOk = false; problems.push(e.message) }
  const crossTalk = checkCrossTalk(agents, records, { require: req || ['state', 'memory', 'inventory', 'score'] })
  const resources = bots ? qualifyResources(bots, measured, budget) : { ok: false, problems: ['no players'], unobserved: [] }
  return { bots, ok: bots > 0 && regionsOk && crossTalk.ok && resources.ok, regions: regionsOk, crossTalk, resources, problems: [...problems, ...crossTalk.problems, ...resources.problems, ...resources.unobserved.map(u => `unobserved: ${u}`)] }
}

// two before four: one or two players are today's runs and need nothing; any more need a passing qualification at the stage below (the largest power of two
// under the request: 3 and 4 need 2, 5 to 8 need 4). history: earlier qualify() records. Pure: it reads records, it starts nothing.
function stagingCheck(bots, history = []) {
  if (!Number.isSafeInteger(bots) || bots < 1) return { ok: false, bots, requires: null, reason: `the number of players must be a whole number above zero, got ${bots}` }
  if (bots <= 2) return { ok: true, bots, requires: null, reason: 'one or two players: the runs the bed already makes' }
  let below = 2; while (below * 2 < bots) below *= 2
  const passed = (history || []).some(q => q && q.ok === true && q.bots === below)
  return { ok: passed, bots, requires: below, reason: passed ? `a passing qualification with ${below} players stands` : `${bots} players need a passing qualification with ${below} players first` }
}
function assertStaging(bots, history) { const s = stagingCheck(bots, history); if (!s.ok) throw new Error(s.reason); return s }

module.exports = { assertDisjointRegions, checkCrossTalk, RESOURCE_BUDGET, resourceNeed, qualifyResources, qualify, stagingCheck, assertStaging, playerOf, findSecrets, restartEvidence, KNOWN, OFFLINE_NAMES, SINGLE_NAME, LIVE, offlineUuid, parseBots, roster, botFolders, stateDirOf, sharedDirOf, assertIsolated, memoryFile, memorySummary, mergePlayers, PRIVATE_KEYS, CREDENTIAL_KEY }
