// Offline campaigns (issue #452): an OPTIONAL named, long-running world that the offline bed can stop and resume. A checkpoint is the world folder, each agent's state
// folder, the clock and the configuration, saved as one unit under <bed>/campaigns/<name>/. Without a campaign name nothing here runs: the bed stays disposable.
//
//   const store = createStore({ root?, bedDir?, limits?, worldUp?, freeBytes?, now? })
//   store.create(name, { world: { seed, gameVersion, levelName? }, agents: [{ id, username }], config?, agentStateVersion?, limits? })
//   store.save(name, { worldDir, agents: { <id>: dir }, clock?, config?, provenance?, label?, pin? })
//   store.restore(name, { worldDir?, agents?: { <id>: dir }, seq?, config?, allowConfigChange? })
//   store.latest / info / list / verify / pin / unpin / prune / recover / cleanup / reset / destroy / usage
//
// Every method returns { ok: true, ... } or { ok: false, code, reason, ... } and never throws for an expected refusal (locked, suspended, incompatible, too large).
// Rules it keeps (details and gaps: docs/OFFLINE-CAMPAIGN.md):
//   * all data lives under the store root, never in Walter's game folders; the root, every source and every restore target are refused when they sit in one;
//   * one writer per campaign (campaign-lock.js); a save is copied into .tmp-*, hashed, and only then renamed into place, so a crash leaves the last good checkpoint;
//   * a world and an agent are checked against the identity recorded when the campaign was created (seed, game version, account name), and against level.dat itself;
//   * nothing is deleted unless it is inside the root and has a name this module gives its own leftovers; a restore overwrites only folders it made itself or empty ones;
//   * every operation that writes stops, and says so, when Walter's game or a live bot appears (guard.worldUp), including between files of a copy.
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const F = require('./campaign-fs')
const L = require('./campaign-lock')
const I = require('./campaign-identity')

const SCHEMA = 1, MIN_SCHEMA = 1
const CAMPAIGN_MARK = 'mc-offline-campaign', CHECKPOINT_MARK = 'mc-offline-checkpoint'
const SHARED_NAME = /^[a-z][a-z0-9-]{0,30}$/
const ROOT_MARKER = '.mc-offline-campaigns.json', TARGET_MARKER = '.campaign-target.json'
const GiB = 1024 ** 3
// Disk: MIN_DISK_MB in guard.js is 5000; a checkpoint must leave at least that much free, like a scenario run.
const DEFAULT_LIMITS = { keep: 5, maxPins: 3, maxCheckpointBytes: 2 * GiB, maxCampaignBytes: 4 * GiB, maxTotalBytes: 16 * GiB, minFreeBytes: 5000 * 1048576 }
const DEFAULT_EXCLUDE = [/(^|\/)session\.lock$/, /(^|\/)\.campaign-target\.json$/]
const MAX_JSON = 256 * 1024
const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)$/i

const fail = (code, reason, extra) => ({ ok: false, code, reason, ...extra })
const validName = (n) => typeof n === 'string' && /^[a-z0-9][a-z0-9_-]{0,47}$/.test(n) && !RESERVED.test(n)
const validAgent = (n) => typeof n === 'string' && /^[A-Za-z0-9_-]{1,32}$/.test(n) && !RESERVED.test(n)
const validUser = (n) => typeof n === 'string' && /^[A-Za-z0-9_]{3,16}$/.test(n)
const pad = (n) => String(n).padStart(6, '0')
const rand = () => crypto.randomBytes(4).toString('hex')
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex')
function canonical(v) { return Array.isArray(v) ? '[' + v.map(canonical).join(',') + ']' : v && typeof v === 'object' ? '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}' : JSON.stringify(v === undefined ? null : v) }
const fingerprint = (config) => sha(canonical(config || {}))
const jsonSafe = (v, max = MAX_JSON) => { try { const s = JSON.stringify(v === undefined ? null : v); return s.length <= max ? JSON.parse(s) : undefined } catch { return undefined } }

function cleanClock(c) {
  if (!c || typeof c !== 'object') return null
  const g = Number(c.gameTime), d = Number(c.dayTime), w = c.wallMs == null ? null : Number(c.wallMs)
  if (!Number.isFinite(g) || g < 0 || !Number.isFinite(d) || d < 0 || (w != null && (!Number.isFinite(w) || w < 0))) return null
  return { gameTime: Math.floor(g), dayTime: Math.floor(d), wallMs: w == null ? null : Math.floor(w) }
}
const sameWorld = (a, b) => !!a && !!b && String(a.seed) === String(b.seed) && a.gameVersion === b.gameVersion && (a.levelName == null || b.levelName == null || a.levelName === b.levelName)

function createStore(opts = {}) {
  const bedDir = opts.bedDir || require('./store').defaultDir()
  const root = path.resolve(opts.root || path.join(bedDir, 'campaigns'))
  if (F.isLivePath(root)) { const e = new Error(`campaign root ${root} is inside a live game folder`); e.code = 'unsafe-root'; throw e }
  const limits = { ...DEFAULT_LIMITS, ...(opts.limits || {}) }
  const now = opts.now || Date.now
  const pollMs = opts.pollMs != null ? opts.pollMs : 1500
  const liveAccounts = ['OzoGo444', 'Smeo444', ...(opts.liveAccounts || [])].map(s => s.toLowerCase())
  const worldUp = opts.worldUp || (() => require('./guard').worldUp({ bedDir }))
  const freeBytes = opts.freeBytes || ((dir) => { try { const s = fs.statfsSync(dir); return s.bavail * s.bsize } catch { return null } })
  const stage = (name, ctx) => { if (opts.onStage) opts.onStage(name, ctx) }           // test hook: throw (or exit) at a named point of a save

  const P = (name) => { const dir = path.join(root, name); return { dir, camp: path.join(dir, 'campaign.json'), status: path.join(dir, 'status.json'), lock: path.join(dir, 'campaign.lock'), cps: path.join(dir, 'checkpoints'), intent: path.join(dir, 'restore-intent.json') } }

  function ensureRoot() {
    const mk = path.join(root, ROOT_MARKER)
    if (fs.existsSync(mk)) return null
    if (fs.existsSync(root) && fs.readdirSync(root).length) return fail('unsafe-root', `${root} is not empty and was not made by the campaign store; refusing to use it`)
    fs.mkdirSync(root, { recursive: true }); F.atomicWriteJson(mk, { marker: 'mc-offline-campaigns', schema: SCHEMA, createdAt: new Date(now()).toISOString() })
    return null
  }
  function readCampaign(name) {
    if (!validName(name)) return fail('invalid-name', 'campaign names are lowercase letters, digits, - and _ (max 48)')
    const p = P(name), c = F.readJson(p.camp)
    if (!c) return fail(fs.existsSync(p.dir) ? 'corrupt-campaign' : 'no-campaign', fs.existsSync(p.dir) ? `${p.camp} is missing or unreadable` : `no campaign named ${name}`)
    if (c.marker !== CAMPAIGN_MARK || c.name !== name) return fail('corrupt-campaign', 'campaign.json is not this campaign\'s')
    if (typeof c.schema !== 'number' || c.schema > SCHEMA) return fail('schema-newer', `campaign was written by a newer format (${c.schema}); this code reads up to ${SCHEMA}`)
    if (c.schema < MIN_SCHEMA) return fail('schema-older', `campaign format ${c.schema} is older than the oldest this code reads (${MIN_SCHEMA}); no migration exists`)
    return { ok: true, camp: c, p }
  }
  const limitsOf = (camp) => ({ ...limits, ...(camp.limits || {}) })
  const writeCamp = (p, camp) => F.atomicWriteJson(p.camp, camp)

  // ---- suspension: Walter's game or a live bot is up
  const upReason = () => { let w; try { w = worldUp() } catch (e) { return `could not check for Walter's game: ${e.message}` } return w && w.up ? `Walter's world is up: ${(w.reasons || []).join('; ')}` : null }
  function noteSuspended(name, reason, op) { const p = P(name); if (fs.existsSync(p.dir)) { try { F.atomicWriteJson(p.status, { state: 'suspended', reason, op, at: new Date(now()).toISOString() }) } catch { /* the refusal still stands */ } } }
  function clearSuspension(p) { try { if (F.readJson(p.status, {}).state === 'suspended') F.atomicWriteJson(p.status, { state: 'ready', at: new Date(now()).toISOString() }) } catch { /* ok */ } }
  function stopper() { let last = 0, why = null; return () => { if (why) return why; const t = Date.now(); if (last && t - last < pollMs) return null; last = t; why = upReason(); return why } }

  // run fn under the campaign's lock, after checking the world is closed. fn(lock, camp, p, stop) -> result
  function run(name, op, fn, o = {}) {
    if (!validName(name)) return fail('invalid-name', 'campaign names are lowercase letters, digits, - and _ (max 48)')
    const why = upReason()
    if (why) { noteSuspended(name, why, op); return fail('suspended', why) }
    const p = P(name)
    if (!o.create && !fs.existsSync(p.dir)) return fail('no-campaign', `no campaign named ${name}`)
    if (o.create) { const r = ensureRoot(); if (r) return r }
    fs.mkdirSync(p.dir, { recursive: true })
    const lk = L.acquire(p.lock, { purpose: op, now, waitMs: opts.lockWaitMs || 0 })
    if (!lk.ok) { if (o.create && !fs.readdirSync(p.dir).length) fs.rmdirSync(p.dir); return fail('locked', `campaign ${name} is in use${lk.holder ? ` (pid ${lk.holder.pid}, ${lk.holder.purpose})` : ''}`, { holder: lk.holder }) }
    try {
      let camp = null
      if (!o.create) { const r = readCampaign(name); if (!r.ok) return r; camp = r.camp }
      return fn(lk, camp, p, stopper())
    } catch (e) {
      if (e instanceof F.Stop) { noteSuspended(name, e.stop, op); return fail('suspended', e.stop) }
      return fail('error', e && e.message || String(e))
    } finally { lk.release() }
  }

  // ---- scanning checkpoints
  function readManifest(dir) { const m = F.readJson(path.join(dir, 'manifest.json')); return m && m.marker === CHECKPOINT_MARK && m.files && typeof m.seq === 'number' ? m : null }
  // shallow check (no hashing): the manifest parses, belongs here, and every file it lists exists at its size
  function shallow(dir, camp, seq) {
    const m = readManifest(dir)
    if (!m) return { reason: 'no valid manifest' }
    if (m.seq !== seq) return { reason: 'manifest seq does not match its folder' }
    if (m.campaign !== camp.id) return { reason: 'checkpoint belongs to another campaign' }
    for (const [rel, f] of Object.entries(m.files)) { let st; try { st = fs.lstatSync(path.join(dir, ...rel.split('/'))) } catch { return { reason: `missing ${rel}` } } if (!st.isFile() || st.size !== f.size) return { reason: `wrong size ${rel}` } }
    return { manifest: m }
  }
  function scan(p, camp) {
    const out = { valid: [], corrupt: [], tmp: [], quarantined: [], unknown: [] }
    let names = []; try { names = fs.readdirSync(p.cps) } catch { /* none yet */ }
    for (const n of names.sort()) {
      const full = path.join(p.cps, n)
      if (/^\d{6}$/.test(n)) { const r = shallow(full, camp, +n); if (r.manifest) out.valid.push({ seq: +n, dir: full, manifest: r.manifest }); else out.corrupt.push({ seq: +n, dir: full, name: n, reason: r.reason }) }
      else if (/^\.tmp-\d+-[0-9a-f]+$/.test(n)) out.tmp.push(n)
      else if (/^\.corrupt-\d{6}(-[0-9a-f]+)?$/.test(n)) out.quarantined.push(n)
      else out.unknown.push(n)
    }
    out.valid.sort((a, b) => b.seq - a.seq)                  // newest first
    return out
  }
  function deepVerify(cp) {
    const m = cp.manifest
    if (m.digest !== digestOf(m)) return 'manifest digest does not match'
    const w = F.walk(cp.dir, { exclude: [/^manifest\.json$/] })
    if (w.problems.length) return `unsafe entry ${w.problems[0].rel} (${w.problems[0].code})`
    const listed = new Set(Object.keys(m.files))
    for (const f of w.files) if (!listed.has(f.rel)) return `unlisted file ${f.rel}`
    for (const [rel, f] of Object.entries(m.files)) { let h; try { h = F.hashFile(path.join(cp.dir, ...rel.split('/'))) } catch { return `unreadable ${rel}` } if (h !== f.sha256) return `hash mismatch ${rel}` }
    return null
  }
  const digestOf = (m) => sha(canonical({ files: m.files, dirs: m.dirs, clock: m.clock, campaign: m.campaign, epoch: m.epoch, seq: m.seq, world: m.world, agents: m.agents }))

  const quarantine = (p, cp) => { const to = path.join(p.cps, `.corrupt-${pad(cp.seq)}${fs.existsSync(path.join(p.cps, `.corrupt-${pad(cp.seq)}`)) ? '-' + rand() : ''}`); F.renameRetry(cp.dir, to); return to }
  const summary = (cp, camp) => ({ seq: cp.seq, at: cp.manifest.createdAt, label: cp.manifest.label || null, bytes: cp.manifest.bytes, clock: cp.manifest.clock, pinned: (camp.pins || []).includes(cp.seq), agents: Object.keys(cp.manifest.agents || {}), epoch: cp.manifest.epoch })

  // ---- a restore that did not finish: put the previous folders back
  function rollbackIntent(p) {
    const it = F.readJson(p.intent); if (!it) return false
    const ownsOld = (d) => /\.campaign-(old|stage)-[0-9a-f]+$/.test(d)
    for (const s of (it.swaps || []).slice().reverse()) {
      const m = F.readJson(path.join(s.target, TARGET_MARKER))
      if (fs.existsSync(s.target) && m && m.restoreId === it.id) F.removeInside(path.dirname(s.target), s.target)       // what this restore put there; anything else is left alone
      if (s.old && ownsOld(s.old) && fs.existsSync(s.old) && !fs.existsSync(s.target)) F.renameRetry(s.old, s.target)
      if (s.stage && ownsOld(s.stage) && fs.existsSync(s.stage)) F.removeInside(path.dirname(s.stage), s.stage)
    }
    fs.unlinkSync(p.intent)
    return true
  }
  // repair what a crash leaves; the caller holds the lock. Deletes only our own leftovers; shallow-corrupt checkpoints are moved aside, not deleted.
  function repair(p, camp) {
    const rep = { tmpRemoved: [], rolledBack: false, quarantined: [] }
    rep.rolledBack = rollbackIntent(p)
    const s = scan(p, camp)
    for (const n of s.tmp) { F.removeInside(p.cps, path.join(p.cps, n)); rep.tmpRemoved.push(n) }
    for (const c of s.corrupt) { quarantine(p, c); rep.quarantined.push({ seq: c.seq, reason: c.reason }) }
    return rep
  }

  // what retention drops: everything past the newest `keep` that is not pinned (oldest first), then, while the campaign is over its byte budget, more of the oldest
  // unpinned ones. The newest good checkpoint and every pin are never dropped. -> { drop, bytes (what is left), fits }
  function plannedPrune(p, camp, s, lim, extraBytes = 0, byCount = true) {
    const pins = new Set(camp.pins || []), newest = s.valid[0] && s.valid[0].seq
    const keepSet = new Set([...(byCount ? s.valid.slice(0, Math.max(1, lim.keep)).map(c => c.seq) : s.valid.map(c => c.seq)), ...pins, newest])
    const drop = s.valid.filter(c => !keepSet.has(c.seq)).slice().reverse()
    const dropSet = new Set(drop.map(c => c.seq))
    let bytes = F.dirBytes(p.dir) + extraBytes - drop.reduce((a, c) => a + c.manifest.bytes, 0)
    for (const c of s.valid.slice().reverse()) { if (bytes <= lim.maxCampaignBytes) break; if (dropSet.has(c.seq) || pins.has(c.seq) || c.seq === newest) continue; dropSet.add(c.seq); drop.push(c); bytes -= c.manifest.bytes }
    return { drop, bytes, fits: bytes <= lim.maxCampaignBytes }
  }
  const dropCheckpoints = (p, drop) => drop.map(c => { F.removeInside(p.cps, c.dir); return c.seq })

  // ======== public operations ========

  function create(name, spec = {}) {
    if (!validName(name)) return fail('invalid-name', 'campaign names are lowercase letters, digits, - and _ (max 48)')
    const w = spec.world || {}
    if (w.seed == null || String(w.seed) === '' || typeof w.gameVersion !== 'string' || !w.gameVersion) return fail('invalid', 'world needs a seed and a gameVersion')
    const agents = {}
    for (const a of spec.agents || []) {
      if (!a || !validAgent(a.id) || !validUser(a.username)) return fail('invalid', `agent needs an id (letters, digits, - _) and a username of 3-16 letters, digits or _: ${JSON.stringify(a)}`)
      if (liveAccounts.includes(a.username.toLowerCase())) return fail('live-account', `${a.username} is a live account; campaigns use offline names only`)
      if (agents[a.id]) return fail('invalid', `agent ${a.id} listed twice`)
      agents[a.id] = { username: a.username }
    }
    const names = Object.values(agents).map(a => a.username.toLowerCase())
    if (new Set(names).size !== names.length) return fail('invalid', 'two agents share a username')
    const config = jsonSafe(spec.config || {}); if (config === undefined) return fail('invalid', `config is not JSON or is over ${MAX_JSON} bytes`)
    const lim = {}
    for (const [k, v] of Object.entries(spec.limits || {})) { if (!(k in DEFAULT_LIMITS) || !(Number(v) > 0)) return fail('invalid', `bad limit ${k}`); lim[k] = Number(v) }
    return run(name, 'create', (lk, _c, p) => {
      if (fs.existsSync(p.camp)) return fail('exists', `campaign ${name} already exists`)
      const camp = { marker: CAMPAIGN_MARK, schema: SCHEMA, name, id: crypto.randomBytes(8).toString('hex'), epoch: 1, createdAt: new Date(now()).toISOString(),
        world: { seed: String(w.seed), gameVersion: w.gameVersion, levelName: w.levelName != null ? String(w.levelName) : null, terrain: w.terrain != null ? String(w.terrain) : null },
        agents, agentStateVersion: Number.isInteger(spec.agentStateVersion) ? spec.agentStateVersion : 1, config, configFingerprint: fingerprint(config), limits: lim, pins: [], nextSeq: 1 }
      fs.mkdirSync(p.cps, { recursive: true }); writeCamp(p, camp)
      return { ok: true, name, id: camp.id, epoch: 1, dir: p.dir }
    }, { create: true })
  }

  function save(name, spec = {}) {
    return run(name, 'save', (lk, camp, p, stop) => {
      const lim = limitsOf(camp), exclude = [...DEFAULT_EXCLUDE, ...(spec.exclude || [])]
      // ---- inputs
      if (!spec.worldDir || typeof spec.worldDir !== 'string') return fail('invalid', 'save needs worldDir')
      const dirs = { world: path.resolve(spec.worldDir) }
      for (const [id, d] of Object.entries(spec.agents || {})) {
        if (!camp.agents[id]) return fail('unknown-agent', `agent ${id} is not part of campaign ${name}`)
        dirs['agent:' + id] = path.resolve(d)
      }
      for (const [n, d] of Object.entries(spec.shared || {})) {                 // folders the agents share (issue #462: the shared board): saved and restored with the rest, owned by no agent
        if (!SHARED_NAME.test(n)) return fail('invalid', `shared folder name "${n}" is not allowed`)
        dirs['shared:' + n] = path.resolve(d)
      }
      for (const [k, d] of Object.entries(dirs)) {
        if (F.isLivePath(d)) return fail('live-path', `${k} source ${d} is inside a live game folder`)
        if (F.isInside(root, d) || F.isInside(d, root) || d === root) return fail('invalid', `${k} source ${d} overlaps the campaign store`)
        let st; try { st = fs.lstatSync(d) } catch { return fail('missing-source', `${k} source ${d} does not exist`) }
        if (st.isSymbolicLink() || !st.isDirectory()) return fail('unsafe-source', `${k} source ${d} is not a plain folder`)
      }
      const ids = Object.keys(spec.agents || {}), idn = spec.identity || {}, sharedNames = Object.keys(spec.shared || {})
      for (const id of ids) { const u = idn.agents && idn.agents[id] && idn.agents[id].username; if (u !== camp.agents[id].username) return fail('agent-identity', `agent ${id}: saved as ${u || 'nobody'}, campaign says ${camp.agents[id].username}`) }
      if (spec.pin && (camp.pins || []).length >= lim.maxPins) return fail('too-many-pins', `already ${lim.maxPins} pinned checkpoints`)
      // world identity from the save itself (level.dat), or the caller's word when asked to ('caller' is weaker, and says so in the manifest)
      const mode = spec.identityCheck || 'level-dat'
      let worldId = null, clock = cleanClock(spec.clock)
      if (spec.clock !== undefined && !clock) return fail('invalid-clock', 'the clock must be { gameTime, dayTime } with finite, non-negative numbers')
      if (mode === 'level-dat') {
        const r = I.readLevelDat(dirs.world)
        if (!r.ok) return fail('identity-unreadable', r.reason)
        if (!sameWorld(r.identity, camp.world)) return fail('world-identity', `the world says seed ${r.identity.seed}, ${r.identity.gameVersion}, "${r.identity.levelName}"; the campaign is seed ${camp.world.seed}, ${camp.world.gameVersion}, "${camp.world.levelName}"`)
        worldId = r.identity
        if (!clock && r.clock.gameTime != null) clock = cleanClock({ gameTime: r.clock.gameTime, dayTime: r.clock.dayTime == null ? 0 : r.clock.dayTime })
      } else if (mode === 'caller') worldId = { ...camp.world, trust: 'caller' }
      else return fail('invalid', `unknown identityCheck ${mode}`)
      if (idn.world && !sameWorld(idn.world, camp.world)) return fail('world-identity', 'the identity given with the save is not this campaign\'s world')
      if (mode === 'caller' && !idn.world) return fail('invalid', 'identityCheck "caller" needs identity.world')
      if (!clock) return fail('invalid-clock', 'a checkpoint needs a clock ({ gameTime, dayTime }) that is finite and not negative')
      const config = spec.config === undefined ? camp.config : jsonSafe(spec.config)
      if (config === undefined) return fail('invalid', `config is not JSON or is over ${MAX_JSON} bytes`)
      const provenance = spec.provenance === undefined ? null : jsonSafe(spec.provenance, 64 * 1024)
      if (provenance === undefined) return fail('invalid', 'provenance is not JSON or is over 64 KB')
      const rep = repair(p, camp)
      let s = scan(p, camp)
      const prev = s.valid[0]
      if (prev && prev.manifest.epoch === camp.epoch && clock.gameTime < prev.manifest.clock.gameTime && !spec.allowRewind) return fail('clock-regress', `game time ${clock.gameTime} is before the last checkpoint's ${prev.manifest.clock.gameTime}; this is not the same timeline`)
      // ---- look at what is to be copied
      const walks = {}
      for (const [k, d] of Object.entries(dirs)) { const w = F.walk(d, { exclude }); if (w.problems.length) return fail('unsafe-source', `${k}: ${w.problems.slice(0, 5).map(x => `${x.rel} (${x.code})`).join(', ')}`, { problems: w.problems }); walks[k] = w }
      if (!walks.world.files.some(f => f.rel === 'level.dat')) return fail('not-a-world', 'the world folder has no level.dat')
      const bytes = Object.values(walks).reduce((a, w) => a + F.totalBytes(w), 0)
      if (bytes > lim.maxCheckpointBytes) return fail('too-large', `${bytes} bytes is over the ${lim.maxCheckpointBytes} byte checkpoint limit`)
      const plan = plannedPrune(p, camp, s, lim, bytes, false)           // room for the new one: drop only what the byte budget forces
      if (!plan.fits) return fail('campaign-budget', `${plan.bytes} bytes would be over the ${lim.maxCampaignBytes} byte campaign limit even after dropping every unpinned older checkpoint`)
      const total = list().campaigns.reduce((a, c) => a + (c.name === name ? 0 : c.bytes), 0) + plan.bytes
      if (total > lim.maxTotalBytes) return fail('total-budget', `${total} bytes in all campaigns would be over the ${lim.maxTotalBytes} byte limit`)
      const free = freeBytes(root)
      if (free == null) return fail('disk-unknown', 'could not read the free disk space; refusing to write')
      if (free - bytes < lim.minFreeBytes) return fail('disk-low', `${Math.floor(free / 1048576)} MB free; a ${Math.ceil(bytes / 1048576)} MB checkpoint must leave ${Math.floor(lim.minFreeBytes / 1048576)} MB`)
      // make room (oldest unpinned first; the newest good checkpoint is never dropped before the new one exists)
      const evicted = dropCheckpoints(p, plan.drop)
      // ---- copy, hash, snapshot-check
      const seq = Math.max(camp.nextSeq || 1, ...s.valid.map(c => c.seq + 1), ...s.corrupt.map(c => c.seq + 1), 1)
      const tmp = path.join(p.cps, `.tmp-${seq}-${rand()}`)
      let files = {}, dirsList = [], crash = false
      try {
        fs.mkdirSync(tmp, { recursive: true })
        stage('start', { tmp, seq })
        const put = (key, sub) => {
          const t = F.copyFiles(dirs[key], path.join(tmp, ...sub.split('/')), walks[key], { stop })
          for (const [rel, v] of Object.entries(t)) files[`${sub}/${rel}`] = v
          for (const d of walks[key].dirs) dirsList.push(`${sub}/${d}`)
          stage('copied:' + key, { tmp })
        }
        put('world', 'world')
        for (const id of ids) put('agent:' + id, `agents/${id}`)
        for (const n of sharedNames) put('shared:' + n, `shared/${n}`)
        for (const [k, d] of Object.entries(dirs)) if (!F.sameSnapshot(walks[k], F.walk(d, { exclude }))) return failCleanup(fail('changed-during-save', `${k} changed while it was being copied (is the server still running and saving?)`))
        const agentsM = {}
        for (const id of ids) agentsM[id] = { username: camp.agents[id].username, files: walks['agent:' + id].files.length, bytes: F.totalBytes(walks['agent:' + id]) }
        const m = { marker: CHECKPOINT_MARK, schema: SCHEMA, campaign: camp.id, name, epoch: camp.epoch, seq, createdAt: new Date(now()).toISOString(), label: spec.label ? String(spec.label).slice(0, 120) : null,
          world: { ...worldId }, agents: agentsM, ...(sharedNames.length ? { shared: Object.fromEntries(sharedNames.map(n => [n, { files: walks['shared:' + n].files.length, bytes: F.totalBytes(walks['shared:' + n]) }])) } : {}), agentStateVersion: camp.agentStateVersion, clock, config, configFingerprint: fingerprint(config), provenance, bytes, files, dirs: dirsList.sort() }
        m.digest = digestOf(m)
        F.atomicWriteJson(path.join(tmp, 'manifest.json'), m)
        stage('manifest', { tmp })
        const late = stop(); if (late) throw new F.Stop(late)
        if (!lk.held()) return failCleanup(fail('lock-lost', 'the campaign lock was taken over while saving'))
        stage('before-rename', { tmp })
        F.renameRetry(tmp, path.join(p.cps, pad(seq)))
        stage('renamed', { seq })
        camp.nextSeq = seq + 1; camp.lastSavedAt = m.createdAt
        if (spec.pin) camp.pins = [...new Set([...(camp.pins || []), seq])]
        writeCamp(p, camp)
        s = scan(p, camp)
        const pr = plannedPrune(p, camp, s, lim, 0)
        const pruned = [...evicted, ...dropCheckpoints(p, pr.drop)]
        clearSuspension(p)
        return { ok: true, seq, bytes, files: Object.keys(files).length, pruned, recovered: rep, dir: path.join(p.cps, pad(seq)), clock, overBudget: !pr.fits }
      } catch (e) { if (!e.crash) cleanTmp(); throw e }
      function failCleanup(r) { cleanTmp(); return r }
      function cleanTmp() { try { F.removeInside(p.cps, tmp) } catch { /* the next save's repair removes it */ } }
    })
  }

  function compat(camp, m, spec, ids) {
    if (m.schema > SCHEMA) return fail('schema-newer', `checkpoint ${m.seq} was written by a newer format (${m.schema})`)
    if (m.schema < MIN_SCHEMA) return fail('schema-older', `checkpoint ${m.seq} format ${m.schema} is older than supported (${MIN_SCHEMA})`)
    if (m.campaign !== camp.id) return fail('wrong-campaign', `checkpoint ${m.seq} belongs to another campaign`)
    if (m.epoch !== camp.epoch) return fail('stale-epoch', `checkpoint ${m.seq} is from before the campaign was reset`)
    if (!sameWorld(m.world, camp.world)) return fail('world-identity', `checkpoint ${m.seq} is a different world (seed ${m.world && m.world.seed}, ${m.world && m.world.gameVersion})`)
    if (spec.identity && spec.identity.world && !sameWorld(spec.identity.world, m.world)) return fail('world-identity', 'the expected world identity does not match the checkpoint')
    if (m.agentStateVersion !== camp.agentStateVersion) return fail('agent-state-version', `checkpoint ${m.seq} holds agent state format ${m.agentStateVersion}, the campaign is on ${camp.agentStateVersion}`)
    for (const id of ids) {
      const a = m.agents && m.agents[id]
      if (!a) return fail('agent-missing', `checkpoint ${m.seq} holds no state for agent ${id}`)
      const want = spec.identity && spec.identity.agents && spec.identity.agents[id] && spec.identity.agents[id].username
      if (a.username !== camp.agents[id].username || (want !== undefined && want !== a.username)) return fail('agent-identity', `agent ${id}: checkpoint ${m.seq} was saved as ${a.username}, expected ${want || camp.agents[id].username}`)
    }
    if (spec.config !== undefined && fingerprint(spec.config) !== m.configFingerprint && !spec.allowConfigChange) return fail('config-changed', `the configuration differs from checkpoint ${m.seq}'s (pass allowConfigChange to resume with the new one)`)
    return null
  }

  function checkTarget(camp, p, target, kind, agentId, sharedName) {
    if (F.isLivePath(target)) return fail('live-path', `${kind} target ${target} is inside a live game folder`)
    if (target === root || F.isInside(root, target) || F.isInside(target, root)) return fail('invalid', `${kind} target ${target} overlaps the campaign store`)
    let st; try { st = fs.lstatSync(target) } catch { return null }
    if (st.isSymbolicLink() || !st.isDirectory()) return fail('target-not-ours', `${target} exists and is not a plain folder`)
    if (F.isEmptyDir(target)) return null
    const mk = F.readJson(path.join(target, TARGET_MARKER))
    if (!mk || mk.campaign !== camp.id || mk.kind !== kind || (agentId && mk.agentId !== agentId) || (sharedName && mk.sharedName !== sharedName)) return fail('target-not-ours', `${target} is not empty and was not restored from this ${kind === 'world' ? 'campaign\'s world' : `campaign for agent ${agentId}`}; refusing to overwrite it`)
    return null
  }

  function restore(name, spec = {}) {
    return run(name, 'restore', (lk, camp, p, stop) => {
      const targets = []                                                       // { kind, agentId, target, sub }
      if (spec.worldDir) targets.push({ kind: 'world', target: path.resolve(spec.worldDir), sub: 'world' })
      for (const [id, d] of Object.entries(spec.agents || {})) { if (!camp.agents[id]) return fail('unknown-agent', `agent ${id} is not part of campaign ${name}`); targets.push({ kind: 'agent', agentId: id, target: path.resolve(d), sub: `agents/${id}` }) }
      for (const [n, d] of Object.entries(spec.shared || {})) { if (!SHARED_NAME.test(n)) return fail('invalid', `shared folder name "${n}" is not allowed`); targets.push({ kind: 'shared', sharedName: n, target: path.resolve(d), sub: `shared/${n}` }) }
      if (!targets.length) return fail('invalid', 'restore needs worldDir, agents and/or shared folders')
      for (const a of targets) for (const b of targets) if (a !== b && (a.target === b.target || F.isInside(a.target, b.target))) return fail('target-overlap', `${a.target} and ${b.target} overlap`)
      const rep = repair(p, camp), skipped = []                              // first finish or undo whatever an earlier crash left
      for (const t of targets) { const r = checkTarget(camp, p, t.target, t.kind, t.agentId, t.sharedName); if (r) return r }
      const ids = targets.filter(t => t.kind === 'agent').map(t => t.agentId)
      let s = scan(p, camp)
      let cands = spec.seq != null ? s.valid.filter(c => c.seq === spec.seq) : s.valid
      if (spec.seq != null && !cands.length) return fail('no-such-checkpoint', `no valid checkpoint ${spec.seq}`, { recovered: rep })
      let chosen = null
      for (const cp of cands) {
        const bad = compat(camp, cp.manifest, spec, ids); if (bad) return { ...bad, seq: cp.seq, skipped }
        const why = stop(); if (why) throw new F.Stop(why)
        const dead = deepVerify(cp)
        if (dead) { skipped.push({ seq: cp.seq, reason: dead }); quarantine(p, cp); continue }
        chosen = cp; break
      }
      if (!chosen) return fail(spec.seq != null ? 'corrupt' : 'no-valid-checkpoint', spec.seq != null ? `checkpoint ${spec.seq} failed verification: ${skipped[0] && skipped[0].reason}` : 'no checkpoint verified', { skipped, recovered: rep })
      // ---- stage every target next to where it will live, verify what was copied, then swap them in together
      const id = rand(), swaps = []
      try {
        for (const t of targets) {
          const stageDir = `${t.target}.campaign-stage-${id}`
          fs.mkdirSync(path.dirname(t.target), { recursive: true })
          const prefix = t.sub + '/', rels = Object.keys(chosen.manifest.files).filter(k => k.startsWith(prefix))
          for (const d of chosen.manifest.dirs.filter(d => d.startsWith(prefix))) fs.mkdirSync(path.join(stageDir, ...d.slice(prefix.length).split('/')), { recursive: true })
          fs.mkdirSync(stageDir, { recursive: true })
          for (const k of rels) {
            const why = stop(); if (why) throw new F.Stop(why)
            const to = path.join(stageDir, ...k.slice(prefix.length).split('/'))
            fs.mkdirSync(path.dirname(to), { recursive: true })
            fs.copyFileSync(path.join(chosen.dir, ...k.split('/')), to)
            if (F.hashFile(to) !== chosen.manifest.files[k].sha256) throw Object.assign(new Error(`copy of ${k} does not match its hash`), { corrupt: true })
          }
          F.atomicWriteJson(path.join(stageDir, TARGET_MARKER), { campaign: camp.id, epoch: camp.epoch, kind: t.kind, agentId: t.agentId || null, ...(t.sharedName ? { sharedName: t.sharedName } : {}), seq: chosen.seq, restoreId: id, at: new Date(now()).toISOString() })
          swaps.push({ target: t.target, stage: stageDir, old: fs.existsSync(t.target) ? `${t.target}.campaign-old-${id}` : null })
        }
        if (!lk.held()) throw new Error('the campaign lock was taken over while restoring')
        F.atomicWriteJson(p.intent, { id, seq: chosen.seq, swaps })
        stage('restore-intent', { swaps })
        for (const sw of swaps) { if (sw.old) F.renameRetry(sw.target, sw.old); stage('restore-moved-old', sw); F.renameRetry(sw.stage, sw.target) }
        stage('restore-swapped', { swaps })
      } catch (e) {
        try { if (fs.existsSync(p.intent)) rollbackIntent(p); else for (const sw of swaps) F.removeInside(path.dirname(sw.stage), sw.stage) } catch { /* recover() finishes it */ }
        for (const t of targets) { const d = `${t.target}.campaign-stage-${id}`; try { if (fs.existsSync(d)) F.removeInside(path.dirname(d), d) } catch { /* ok */ } }
        if (e.corrupt) { skipped.push({ seq: chosen.seq, reason: e.message }); quarantine(p, chosen); return fail('corrupt', e.message, { skipped }) }
        throw e
      }
      for (const sw of swaps) if (sw.old) { try { F.removeInside(path.dirname(sw.old), sw.old) } catch { /* left for the user; it is named .campaign-old-* */ } }
      try { fs.unlinkSync(p.intent) } catch { /* ok */ }
      clearSuspension(p)
      const m = chosen.manifest
      return { ok: true, seq: chosen.seq, clock: m.clock, config: m.config, configChanged: spec.config !== undefined && fingerprint(spec.config) !== m.configFingerprint, provenance: m.provenance, label: m.label,
        restored: { world: !!spec.worldDir, agents: ids, shared: targets.filter(t => t.kind === 'shared').map(t => t.sharedName) }, skipped, recovered: rep }
    })
  }

  // ---- read-only views (no lock, no world check: they only read this store)
  function info(name) {
    const r = readCampaign(name); if (!r.ok) return r
    const { camp, p } = r, s = scan(p, camp), lock = F.readJson(p.lock)
    return { ok: true, name, id: camp.id, epoch: camp.epoch, nextSeq: camp.nextSeq || 1, config: camp.config, configFingerprint: camp.configFingerprint, world: camp.world, agents: camp.agents, agentStateVersion: camp.agentStateVersion, limits: limitsOf(camp), pins: camp.pins || [], status: F.readJson(p.status, { state: 'ready' }),
      checkpoints: s.valid.map(c => summary(c, camp)), corrupt: s.corrupt.map(c => ({ seq: c.seq, reason: c.reason })), leftovers: { tmp: s.tmp, quarantined: s.quarantined, unknown: s.unknown }, restoreInterrupted: fs.existsSync(p.intent),
      lock: lock && { pid: lock.pid, purpose: lock.purpose, at: lock.at }, bytes: F.dirBytes(p.dir) }
  }
  function latest(name) { const r = readCampaign(name); if (!r.ok) return r; const s = scan(r.p, r.camp); return s.valid.length ? { ok: true, ...summary(s.valid[0], r.camp) } : fail('no-checkpoint', 'no valid checkpoint yet') }
  function list() {
    let names = []; try { names = fs.readdirSync(root).filter(validName) } catch { /* none */ }
    const campaigns = []
    for (const n of names) { const i = info(n); campaigns.push(i.ok ? { name: n, bytes: i.bytes, checkpoints: i.checkpoints.length, epoch: i.epoch, status: i.status.state } : { name: n, bytes: F.dirBytes(P(n).dir), error: i.code }) }
    return { ok: true, campaigns }
  }
  function usage() { const l = list(); return { ok: true, root, campaigns: l.campaigns, totalBytes: l.campaigns.reduce((a, c) => a + c.bytes, 0), freeBytes: freeBytes(fs.existsSync(root) ? root : path.dirname(root)), limits } }
  function verify(name, o = {}) {
    const r = readCampaign(name); if (!r.ok) return r
    const s = scan(r.p, r.camp), res = []
    for (const cp of s.valid) if (o.seq == null || o.seq === cp.seq) res.push({ seq: cp.seq, error: o.deep === false ? null : deepVerify(cp) })
    for (const c of s.corrupt) if (o.seq == null || o.seq === c.seq) res.push({ seq: c.seq, error: c.reason })
    return { ok: res.every(x => !x.error), results: res.sort((a, b) => b.seq - a.seq) }
  }

  // ---- changes under the lock
  const pinOp = (name, seq, on) => run(name, on ? 'pin' : 'unpin', (lk, camp, p) => {
    const s = scan(p, camp); if (!s.valid.some(c => c.seq === seq)) return fail('no-such-checkpoint', `no valid checkpoint ${seq}`)
    const pins = new Set(camp.pins || [])
    if (on && !pins.has(seq) && pins.size >= limitsOf(camp).maxPins) return fail('too-many-pins', `already ${pins.size} pinned checkpoints`)
    on ? pins.add(seq) : pins.delete(seq); camp.pins = [...pins].sort((a, b) => a - b); writeCamp(p, camp)
    return { ok: true, pins: camp.pins }
  })
  const prune = (name, o = {}) => run(name, 'prune', (lk, camp, p) => {
    const s = scan(p, camp), pr = plannedPrune(p, camp, s, limitsOf(camp), 0)
    return { ok: true, dropped: o.dryRun ? pr.drop.map(c => c.seq) : dropCheckpoints(p, pr.drop), dryRun: !!o.dryRun, overBudget: !pr.fits }
  })
  const recover = (name) => run(name, 'recover', (lk, camp, p) => ({ ok: true, ...repair(p, camp) }))
  // recover, plus delete the quarantined checkpoints and apply retention. Only names this module gives its own leftovers are touched; unknown files are reported, never removed.
  const cleanup = (name) => run(name, 'cleanup', (lk, camp, p) => {
    const rep = repair(p, camp)
    let s = scan(p, camp); const removed = []
    for (const n of s.quarantined) { F.removeInside(p.cps, path.join(p.cps, n)); removed.push(n) }
    const pr = plannedPrune(p, camp, s, limitsOf(camp), 0)
    return { ok: true, ...rep, quarantinedRemoved: removed, pruned: dropCheckpoints(p, pr.drop), unknown: s.unknown, overBudget: !pr.fits }
  })
  // clean reset: forget every checkpoint (the next one starts a new timeline, epoch + 1). `confirm` must be the campaign's name.
  const reset = (name, o = {}) => o.confirm !== name ? fail('confirm', 'reset deletes every checkpoint; pass { confirm: <campaign name> }') : run(name, 'reset', (lk, camp, p) => {
    rollbackIntent(p)
    for (const n of fs.existsSync(p.cps) ? fs.readdirSync(p.cps) : []) if (/^(\d{6}|\.tmp-\d+-[0-9a-f]+|\.corrupt-\d{6}(-[0-9a-f]+)?)$/.test(n)) F.removeInside(p.cps, path.join(p.cps, n))
    camp.epoch += 1; camp.pins = []; camp.nextSeq = 1; camp.lastSavedAt = null
    if (o.world) { const w = o.world; if (w.seed == null || typeof w.gameVersion !== 'string') return fail('invalid', 'a new world needs a seed and gameVersion'); camp.world = { seed: String(w.seed), gameVersion: w.gameVersion, levelName: w.levelName != null ? String(w.levelName) : null, terrain: w.terrain != null ? String(w.terrain) : null } }
    if (o.config !== undefined) { const c = jsonSafe(o.config); if (c === undefined) return fail('invalid', 'config is not JSON'); camp.config = c; camp.configFingerprint = fingerprint(c) }
    writeCamp(p, camp); clearSuspension(p)
    return { ok: true, epoch: camp.epoch }
  })
  // remove the whole campaign folder; only a folder this module made (campaign.json with our marker) inside the root
  function destroy(name, o = {}) {
    if (o.confirm !== name) return fail('confirm', 'destroy deletes the campaign; pass { confirm: <campaign name> }')
    return run(name, 'destroy', (lk, camp, p) => {
      if (!fs.existsSync(path.join(root, ROOT_MARKER))) return fail('unsafe-root', 'the store root has no marker; refusing to delete anything')
      rollbackIntent(p)
      for (const n of fs.readdirSync(p.dir)) if (n !== 'campaign.lock') F.removeInside(p.dir, path.join(p.dir, n))
      lk.release()
      try { fs.rmdirSync(p.dir) } catch (e) { return fail('error', `could not remove the folder: ${e.message}`) }
      return { ok: true }
    })
  }

  return { root, limits, create, save, restore, latest, info, list, usage, verify, pin: (n, s) => pinOp(n, s, true), unpin: (n, s) => pinOp(n, s, false), prune, recover, cleanup, reset, destroy }
}

// `--campaign <name>` or MC_OFFLINE_CAMPAIGN; null means a disposable run exactly as before.
function campaignFromArgs(argv = process.argv.slice(2), env = process.env) {
  const i = argv.indexOf('--campaign'), v = i >= 0 ? argv[i + 1] : env.MC_OFFLINE_CAMPAIGN
  return v && validName(v) ? v : null
}

module.exports = { createStore, campaignFromArgs, validName, fingerprint, canonical, SCHEMA, DEFAULT_LIMITS, TARGET_MARKER, ROOT_MARKER }
