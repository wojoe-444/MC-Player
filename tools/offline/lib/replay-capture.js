// Offline failure replay, part 3 of 4 (issue #466): CAPTURE and the capture STORE. At a failure it keeps, bounded and redacted, what the bot could observe (its step history, its
// own attempts and their reasons, its telemetry flags, the bag, the nearby blocks it had loaded, the policies and traps it had written down) and, in a SEPARATE file, what only
// the evaluator knows (what a step really does to the world, hidden state, the cause, the canary). Pure functions where they can be; the only writer is `saveCapture`.
//
//   <root>/.mc-replay-captures.json          the marker: the store deletes only inside a root that carries it, and never adopts a folder somebody else filled
//   <root>/rc-<12 hex>/capture.json          header: ids, symptom summary, limits, what was cut or redacted, gaps, sha256 + size of the two other files
//                        player.json         PLAYER side: observations only. Nothing in it may be needed from the evaluator; replay-sim hands the bot copies of it
//                        oracle.json         EVALUATOR side: ground truth. Never read by the bot side; its canary must not appear in player.json
//   <root>/.tmp-<id>-<hex>/                  a save in progress or killed: removed by cleanup
//
// Sources are read-only, bounded (tail of each file, row caps), and refused when they are links, secrets, or inside Walter's live game or bot folders.
'use strict'
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const C = require('../../../brain/contracts')
const F = require('./campaign-fs')
const O = require('./replay-oracle')
const Lock = require('./campaign-lock')

const MARK = 'mc-replay-captures'
const VERSION = 1
const ID_RE = /^rc-[0-9a-f]{12}$/
const LIMITS = {
  maxCaptureBytes: 192 * 1024,          // player.json + oracle.json + capture.json of one capture
  maxCaptures: 12,                      // the oldest are evicted past this
  maxTotalBytes: 4 * 1024 * 1024,       // the whole store
  minFreeBytes: 1024 * 1024 * 1024,     // a save is refused under this much free disk
  maxSourceBytes: 512 * 1024,           // the tail of one log that is read
  maxRows: 400,                         // rows kept from one log
  maxHistory: 200, maxAttempts: 200, maxFlags: 20, maxChains: 12, maxMemories: 8, maxBag: 40, maxMobs: 10, maxRadius: 6, maxStepList: 30,
}
const DEFAULT_ROOT_DIRNAME = 'replays'

const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex')
const fail = (code, reason) => ({ ok: false, code, reason })

// ------------------------------------------------------------------ redaction (on top of brain/contracts: secrets in values, secret and private keys, chat-like text)
const EXTRA = [
  [/[A-Za-z]:\\(?:[^\s\\"']+\\)*[^\s\\"']*/g, '<path>'], [/\/(?:home|Users)\/[^\s"']+/g, '<path>'],
  [/\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b/g, '<ip>'], [/\b(?:OzoGo444|Smeo444|OzoOffline|SmeoOffline)\b/gi, '<bot>'],
]
function text(s, max, ctx) {
  let t = C.redact(s, max, ctx)
  for (const [re, to] of EXTRA) t = t.replace(re, () => { ctx.replaced++; return to })
  return t
}
function deepText(v, ctx, max = 80) {
  if (typeof v === 'string') return text(v, max, ctx)
  if (Array.isArray(v)) return v.map((x) => deepText(x, ctx, max))
  if (v && typeof v === 'object') { const o = {}; for (const [k, x] of Object.entries(v)) o[k] = deepText(x, ctx, max); return o }
  return v
}
// a free-form object -> bounded, secrets/chat keys removed (contracts' clean), then paths, addresses and live account names replaced
function scrubObject(o, ctx, opts) {
  const c = C.clean(o, ctx, 0, opts)
  return deepText(c, ctx, (opts && opts.maxStr) || 80)
}

// ------------------------------------------------------------------ bounded, refusing readers
function checkSource(file) {
  const abs = path.resolve(String(file))
  if (F.isLivePath(abs)) return fail('live-source', `${path.basename(abs)} is inside a live game or bot folder`)
  if (F.SECRET.test(F.posix(abs))) return fail('secret-source', `${path.basename(abs)} looks like an account or credential file`)
  let st
  try { st = fs.lstatSync(abs) } catch { return fail('missing-source', `${path.basename(abs)} does not exist`) }
  if (st.isSymbolicLink()) return fail('link-source', `${path.basename(abs)} is a link`)
  if (!st.isFile()) return fail('not-a-file', `${path.basename(abs)} is not a file`)
  return { ok: true, abs, size: st.size }
}
function readTail(file, max) {
  const c = checkSource(file)
  if (!c.ok) return c
  const fd = fs.openSync(c.abs, 'r')
  try {
    const n = Math.min(c.size, max), buf = Buffer.alloc(n)
    fs.readSync(fd, buf, 0, n, c.size - n)
    let t = buf.toString('utf8')
    const cut = c.size > max
    if (cut) { const i = t.indexOf('\n'); t = i >= 0 ? t.slice(i + 1) : '' }     // the first line is probably half a line
    return { ok: true, text: t, cut, size: c.size }
  } finally { fs.closeSync(fd) }
}
function jsonl(text, maxRows) {
  const rows = []
  let bad = 0
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    try { const r = JSON.parse(line); if (r && typeof r === 'object') rows.push(r); else bad++ } catch { bad++ }
  }
  return { rows: rows.slice(-maxRows), bad, total: rows.length }
}

// ------------------------------------------------------------------ player side
const TIER = { wooden_pickaxe: 1, golden_pickaxe: 1, stone_pickaxe: 2, iron_pickaxe: 3, diamond_pickaxe: 4, netherite_pickaxe: 5 }
const tierOf = (bag) => Math.max(0, ...Object.keys(bag).map((k) => TIER[k] || 0))
const num = (v, d = 0) => (Number.isFinite(v) ? v : d)

function bagOf(snapshotBag, ctx, trunc) {
  const bag = {}
  for (const it of snapshotBag || []) if (it && typeof it.name === 'string' && /^[a-z][a-z0-9_]{0,47}$/.test(it.name) && Number.isFinite(it.count) && it.count > 0) bag[it.name] = (bag[it.name] || 0) + Math.round(it.count)
  const names = Object.keys(bag).sort((a, b) => bag[b] - bag[a] || (a < b ? -1 : 1))
  if (names.length > LIMITS.maxBag) { trunc.push({ field: 'state.bag', kept: LIMITS.maxBag, total: names.length }); ctx.cut += names.length - LIMITS.maxBag }
  return Object.fromEntries(names.slice(0, LIMITS.maxBag).sort().map((k) => [k, bag[k]]))
}
// the nearby blocks the bot had loaded (brain/snapshot's encoding), cropped to `maxRadius` around the bot: cells a short walk away, not the loaded world
function nearbyOf(snap, trunc) {
  if (!snap || !snap.world || !Array.isArray(snap.world.runs) || !Array.isArray(snap.world.palette) || !Array.isArray(snap.world.origin) || !Number.isInteger(snap.world.size) || snap.world.size > 33) return null
  const w = snap.world, size = w.size, R = LIMITS.maxRadius
  const cx = Math.floor(num(snap.bot && snap.bot.x)), cy = Math.floor(num(snap.bot && snap.bot.y)), cz = Math.floor(num(snap.bot && snap.bot.z))
  const cells = {}
  let pos = 0, kept = 0, total = 0
  for (let r = 0; r + 1 < w.runs.length; r += 2) {
    const s = w.palette[w.runs[r]]
    for (let k = 0; k < w.runs[r + 1]; k++, pos++) {
      if (s === '?' || typeof s !== 'string') continue
      const x = w.origin[0] + (pos % size), z = w.origin[2] + (Math.floor(pos / size) % size), y = w.origin[1] + Math.floor(pos / (size * size))
      total++
      if (Math.abs(x - cx) > R || Math.abs(y - cy) > R || Math.abs(z - cz) > R) continue
      if (/^(air|cave_air|void_air)$/.test(s)) continue                             // air is the default: only solid or notable cells are stored
      if (!/^[a-z][a-z0-9_]{0,47}(\[[^\]]{0,60}\])?$/.test(s)) continue
      cells[`${x},${y},${z}`] = s.replace(/\[.*$/, ''); kept++
    }
  }
  if (total > kept) trunc.push({ field: 'nearby', kept, total, note: `cropped to ${R} blocks around the bot, air omitted` })
  return { radius: R, center: [cx, cy, cz], cells }
}
function stepsFrom(rows, win, ctx) {
  const out = []
  for (const r of rows) {
    if (!r || typeof r.t !== 'number' || typeof r.step !== 'string' || !O.STEP_ID.test(r.step)) continue
    if (r.t < win.from || r.t > win.to) continue
    out.push({ ms: r.t - win.from, step: r.step, prev: typeof r.prev === 'string' && O.STEP_ID.test(r.prev) ? r.prev : null })
  }
  return out
}
// the bot's own account of each attempt: one per step change, widened by the skill-contract results (and failed trace outcomes) that fall inside it
function attemptsFrom(history, results, traceRows, win, ctx) {
  const fails = []
  for (const r of results || []) {
    if (!r || !Number.isFinite(r.at) || r.at < win.from || r.at > win.to) continue
    if (r.ok === false || r.status === 'failure') fails.push({ ms: r.at - win.from, code: typeof r.code === 'string' ? text(r.code, 40, ctx) : 'failure', need: Array.isArray(r.need) ? r.need.filter((x) => typeof x === 'string' && O.ITEM.test(x)).slice(0, 4) : [], skill: typeof r.skill === 'string' ? text(r.skill, 40, ctx) : null })
  }
  const attempts = []
  for (let i = 0; i < history.length; i++) {
    const a = history[i], end = i + 1 < history.length ? history[i + 1].ms : win.to - win.from
    const inside = fails.filter((f) => f.ms >= a.ms && f.ms < end)
    if (inside.length) { const per = Math.max(1000, Math.round((end - a.ms) / inside.length)); for (const f of inside) attempts.push({ ms: f.ms, step: a.step, durMs: per, failed: f.code, need: f.need, gained: null }) }
    else attempts.push({ ms: a.ms, step: a.step, durMs: Math.max(0, end - a.ms), failed: null, need: [], gained: null })
  }
  // a failure outcome in the trace, when the contract kept no result for that interval
  for (const t of traceRows || []) {
    if (t.ev !== 'outcome' || t.status !== 'failure' || typeof t.action !== 'string') continue
    const at = Date.parse(t.at); if (!Number.isFinite(at) || at < win.from || at > win.to) continue
    const ms = at - win.from, a = attempts.find((x) => x.step === t.action && ms >= x.ms && ms <= x.ms + x.durMs)
    if (a && !a.failed) a.failed = 'failure'
  }
  attempts.sort((a, b) => a.ms - b.ms)
  return attempts
}
// attempts -> a ledger of the same shape the simulator writes, so ONE oracle reads both
const ledgerOf = (attempts) => attempts.map((a, i) => ({ i, step: a.step, t: a.ms, ms: a.durMs, failed: a.failed, claimed: !a.failed, gained: a.gained }))

function memoriesFrom(file, relevant, ctx, trunc, gaps) {
  const r = readTail(file, 64 * 1024)
  if (!r.ok) { gaps.push(`memory: ${r.code}`); return [] }
  const out = []
  let section = ''
  for (const line of r.text.split('\n')) {
    const h = /^#{1,3}\s*(.+?)\s*$/.exec(line)
    if (h) { section = h[1].toLowerCase(); continue }
    if (!/^(policies|traps)\b/.test(section) || !/^\s*([-*]|\d+\.)\s+/.test(line)) continue     // the bot's own projects and wishes are never copied
    if (!relevant.some((id) => line.toLowerCase().includes(id))) continue
    out.push({ section: section.startsWith('policies') ? 'policies' : 'traps', text: text(line.replace(/^\s*([-*]|\d+\.)\s+/, ''), 160, ctx) })
  }
  if (out.length > LIMITS.maxMemories) { trunc.push({ field: 'memories', kept: LIMITS.maxMemories, total: out.length }); out.length = LIMITS.maxMemories }
  return out
}

function configFrom(stateDir, given) {
  const cfg = { retry: 'off', missions: false, ...(given || {}) }
  if (stateDir && !given) {
    const has = (f) => { try { return fs.lstatSync(path.join(stateDir, f)).isFile() } catch { return false } }
    cfg.retry = has('retry-off') ? 'off' : has('retry-on') ? 'on' : has('retry-shadow') ? 'shadow' : 'off'
  }
  if (!['off', 'shadow', 'on'].includes(cfg.retry)) cfg.retry = 'off'
  cfg.missions = cfg.missions === true
  return cfg
}

// ------------------------------------------------------------------ the capture itself
// opts: { symptom, at (ms), sources: { stepsFile, traceFile, flagsFile, snapshot (object|file), results[], memoryFile, checkpointManifest, stateDir, stepList[], config },
//         evaluator: { physics, hidden, cause, truthSource, notes }, commit, now }
// -> { ok, player, oracle, header, gaps } (nothing is written here) or a refusal
function buildCapture(opts) {
  const sv = O.validateSymptom(opts.symptom)
  if (!sv.ok) return fail('bad-symptom', sv.errors.join('; '))
  const sym = sv.symptom, src = opts.sources || {}
  const ctx = { dropped: 0, replaced: 0, cut: 0 }, trunc = [], gaps = []
  const at = Number.isFinite(opts.at) ? opts.at : null
  // --- logs
  const read = (file, label) => {
    if (!file) { gaps.push(`${label}: not given`); return { rows: [], bad: 0, total: 0 } }
    const r = readTail(file, LIMITS.maxSourceBytes)
    if (!r.ok) return Object.assign(fail(r.code, r.reason), { label })
    if (r.cut) trunc.push({ field: label, note: `only the last ${LIMITS.maxSourceBytes} bytes of ${r.size} were read` })
    const j = jsonl(r.text, LIMITS.maxRows)
    if (j.total > LIMITS.maxRows) trunc.push({ field: label, kept: LIMITS.maxRows, total: j.total })
    if (j.bad) gaps.push(`${label}: ${j.bad} unreadable line(s) skipped`)
    return j
  }
  const stepsLog = read(src.stepsFile, 'steps.jsonl'); if (stepsLog.ok === false) return fail(stepsLog.code, `steps.jsonl: ${stepsLog.reason}`)
  const traceLog = read(src.traceFile, 'trace.jsonl'); if (traceLog.ok === false) return fail(traceLog.code, `trace.jsonl: ${traceLog.reason}`)
  const flagsLog = read(src.flagsFile, 'flags.jsonl'); if (flagsLog.ok === false) return fail(flagsLog.code, `flags.jsonl: ${flagsLog.reason}`)
  if (!stepsLog.rows.length) return fail('no-steps', 'no step history: nothing to rebuild a failure from')
  const end = at != null ? at : Math.max(...stepsLog.rows.map((r) => num(r.t)))
  const win = { from: end - Math.round(sym.windowMs * 1.5), to: end }
  // --- snapshot (the state at the failure)
  let snap = src.snapshot
  if (typeof snap === 'string') {
    const r = readTail(snap, 1024 * 1024)
    if (!r.ok) return fail(r.code, `snapshot: ${r.reason}`)
    if (r.cut) return fail('snapshot-too-big', 'snapshot is over 1 MiB')
    try { snap = JSON.parse(r.text) } catch { return fail('snapshot-unreadable', 'snapshot is not JSON') }
  }
  if (!snap || typeof snap !== 'object') return fail('no-snapshot', 'a snapshot of the bag and position at the failure is required')
  const bag = bagOf(snap.bag, ctx, trunc)
  const b = snap.bot || {}
  const state = { pos: [num(b.x), num(b.y), num(b.z)], dim: typeof b.dimension === 'string' ? text(b.dimension, 24, ctx) : 'overworld', hp: num(b.health, 20), food: num(b.food, 20), tod: num(snap.timeOfDay, 6000), held: typeof snap.held === 'string' ? text(snap.held, 40, ctx) : null, tier: Number.isInteger(snap.tier) ? snap.tier : tierOf(bag), bag }
  const mobs = (Array.isArray(snap.mobs) ? snap.mobs : []).slice(0, LIMITS.maxMobs).filter((m) => m && typeof m.name === 'string').map((m) => ({ name: text(m.name, 32, ctx), x: num(m.x), y: num(m.y), z: num(m.z) }))
  if (Array.isArray(snap.mobs) && snap.mobs.length > LIMITS.maxMobs) trunc.push({ field: 'mobs', kept: LIMITS.maxMobs, total: snap.mobs.length })
  const nearby = nearbyOf(snap, trunc)
  if (!nearby) gaps.push('nearby: no usable block snapshot; the replay world has no terrain fixture')
  // --- history, attempts, the symptom AS IT STANDS IN THE SOURCE
  const history = stepsFrom(stepsLog.rows, win, ctx).slice(-LIMITS.maxHistory)
  if (!history.length) return fail('no-history-in-window', 'no step history falls inside the failure window')
  const attempts = attemptsFrom(history, src.results, traceLog.rows, win, ctx).slice(-LIMITS.maxAttempts)
  if (!Array.isArray(src.results) || !src.results.length) gaps.push('results: no skill-contract results given; failures are only those the trace recorded')
  gaps.push('gains: the logs do not record what each attempt put in the bag, so "nothing gained" is only known from failure reasons (false successes cannot be seen in a capture)')
  gaps.push('steps.jsonl records a step change, not every run: runs of one step back to back share a row and are expanded only from the results inside it')
  const captured = O.measure(sym, ledgerOf(attempts))
  if (!captured.present) return fail('symptom-not-in-source', `the captured logs do not show the ${sym.kind} symptom (${JSON.stringify(captured.observed)}), so there is nothing to reproduce`)
  // --- flags, chains, memories
  const flags = flagsLog.rows.filter((f) => f && typeof f.kind === 'string' && Date.parse(f.at) >= win.from && Date.parse(f.at) <= win.to).slice(-LIMITS.maxFlags)
    .map((f) => ({ ms: Date.parse(f.at) - win.from, kind: text(f.kind, 40, ctx), sev: ['high', 'med', 'low'].includes(f.sev) ? f.sev : 'low', msg: text(f.msg || '', 160, ctx), n: num(f.data && f.data.n, 1) }))
  let chains = []
  try {
    const recs = traceLog.rows.filter((r) => { const t = Date.parse(r.at); return Number.isFinite(t) && t >= win.from && t <= win.to })
    const rec = C.reconstruct(recs, {})
    chains = (rec.chains || []).slice(-LIMITS.maxChains).map((c) => ({ action: text(c.action || '', 60, ctx), by: text(c.by || '', 40, ctx), status: c.status, interruptions: (c.interruptions || []).length, gaps: (c.gaps || []).slice(0, 4).map((g) => text(String(g), 40, ctx)) }))
  } catch { gaps.push('trace: could not be reconstructed') }
  const relevant = [...new Set([sym.step, ...(sym.steps || []), sym.goal, ...history.map((h) => h.step)].filter(Boolean))].slice(0, 40)
  const memories = src.memoryFile ? memoriesFrom(src.memoryFile, relevant, ctx, trunc, gaps) : (gaps.push('memory: not given'), [])
  // --- checkpoint reference (hashes and counters only, never world files)
  let checkpoint = null
  if (src.checkpointManifest) {
    const r = readTail(src.checkpointManifest, 1024 * 1024)
    if (r.ok && !r.cut) {
      try { const m = JSON.parse(r.text); checkpoint = scrubObject({ seq: m.seq, epoch: m.epoch, createdAt: m.createdAt, label: m.label, digest: m.digest, bytes: m.bytes, clock: m.clock, campaign: typeof m.campaign === 'string' ? m.campaign : m.campaignId }, ctx, { maxStr: 80, maxKeys: 12, maxArr: 4, maxDepth: 2 }) } catch { gaps.push('checkpoint: manifest is not JSON') }
    } else gaps.push('checkpoint: manifest could not be read')
  }
  // --- step list the picker had (supplied: the player's own code knowledge) and the config it ran with
  let stepList = null
  if (Array.isArray(src.stepList)) {
    stepList = []
    for (const s of src.stepList.slice(0, LIMITS.maxStepList)) {
      if (!s || !O.STEP_ID.test(String(s.id))) continue
      const e = { id: s.id }
      if (s.due !== undefined) e.due = s.due
      if (Number.isFinite(s.cool)) e.cool = Math.max(0, Math.min(3600000, Math.round(s.cool)))
      stepList.push(e)
    }
  } else gaps.push('stepList: not given; the picker\'s step list is inferred from the step history')
  const config = configFrom(src.stateDir, src.config)

  const player = {
    v: VERSION, at: end, window: { fromMs: win.from, toMs: win.to },
    commit: typeof opts.commit === 'string' ? text(opts.commit, 40, ctx) : null,
    state, mobs, nearby, history, attempts, flags, chains, memories, stepList, config, checkpoint,
  }
  // --- evaluator side
  const ev = opts.evaluator || {}
  const canary = 'ORACLE-' + crypto.randomBytes(8).toString('hex')
  const oracle = {
    v: VERSION, canary, symptom: sym, truthSource: ev.physics ? (ev.truthSource || 'evaluator-supplied') : 'inferred-from-attempts',
    physics: ev.physics && typeof ev.physics === 'object' ? ev.physics : null, flags: ev.flags && typeof ev.flags === 'object' ? ev.flags : null, hidden: ev.hidden && typeof ev.hidden === 'object' ? ev.hidden : null,
    cause: typeof ev.cause === 'string' ? ev.cause.slice(0, 240) : null, notes: typeof ev.notes === 'string' ? ev.notes.slice(0, 400) : null,
    capturedSymptom: { present: true, observed: captured.observed, threshold: captured.threshold },
  }
  if (!ev.physics) gaps.push('physics: no evaluator ground truth; what each step does to the world is inferred from the attempts, so the replay tests a model of the failure')
  const header = {
    v: VERSION, marker: MARK, createdAt: new Date(typeof opts.now === 'number' ? opts.now : Date.now()).toISOString(),
    symptom: { kind: sym.kind, step: sym.step || null, goal: sym.goal || null }, commit: player.commit,
    redaction: { dropped: ctx.dropped, replaced: ctx.replaced, cutByBound: ctx.cut }, truncated: trunc, gaps, limits: { ...LIMITS },
  }
  return { ok: true, player, oracle, header, gaps }
}

// ------------------------------------------------------------------ the store
function openStore(root, { create = false, limits = {}, freeBytes = null } = {}) {
  const L = { ...LIMITS, ...limits }
  const abs = path.resolve(String(root))
  const markFile = path.join(abs, '.mc-replay-captures.json')
  function ensure() {
    if (F.isLivePath(abs)) return fail('live-path', 'the capture store may not live inside a live game or bot folder')
    let st = null
    try { st = fs.lstatSync(abs) } catch { /* new */ }
    if (st && st.isSymbolicLink()) return fail('unsafe-root', 'the store root is a link')
    if (st && !st.isDirectory()) return fail('unsafe-root', 'the store root is not a folder')
    if (!st) { if (!create) return fail('no-store', 'no capture store at ' + abs); fs.mkdirSync(abs, { recursive: true }) }
    const m = F.readJson(markFile)
    if (m && m.marker === MARK) return { ok: true }
    if (fs.readdirSync(abs).length) return fail('not-ours', 'the folder is not empty and is not a capture store; nothing was touched')
    if (!create) return fail('no-store', 'no capture store at ' + abs)
    F.atomicWriteJson(markFile, { marker: MARK, v: VERSION, createdAt: new Date().toISOString() })
    return { ok: true }
  }
  const dirOf = (id) => path.join(abs, id)
  const temporary = /^\.tmp-rc-[0-9a-f]{12}-[0-9a-f]{6}$/
  function readHeader(id) {
    if (!ID_RE.test(id) && !temporary.test(id)) return null
    try {
      const dir = dirOf(id), st = fs.lstatSync(dir)
      if (st.isSymbolicLink() || !st.isDirectory()) return null
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!['capture.json', 'oracle.json', 'player.json'].includes(entry.name) || !entry.isFile() || entry.isSymbolicLink()) return null
      }
      const file = path.join(dir, 'capture.json')
      if (fs.lstatSync(file).size > LIMITS.maxCaptureBytes) return null
      const h = F.readJson(file)
      return h && h.marker === MARK ? h : null
    } catch { return null }
  }
  function entries() {
    const out = { captures: [], leftovers: [], unknown: [] }
    let names = []
    try { names = fs.readdirSync(abs).sort() } catch { return out }
    for (const n of names) {
      if (n === '.mc-replay-captures.json' || n === '.store.lock' || n === '.store.lock.recovery') continue
      const header = readHeader(n)
      if (header && temporary.test(n)) { out.leftovers.push(n); continue }
      if (header && ID_RE.test(n)) { out.captures.push({ id: n, header, bytes: F.dirBytes(dirOf(n)) }); continue }
      out.unknown.push(n)
    }
    out.captures.sort((a, b) => String(a.header && a.header.createdAt).localeCompare(String(b.header && b.header.createdAt)) || (a.id < b.id ? -1 : 1))
    return out
  }
  const usage = () => { const e = entries(); return { captures: e.captures.length, bytes: e.captures.reduce((s, c) => s + c.bytes, 0), leftovers: e.leftovers.length, unknown: e.unknown } }

  // one writer at a time (the same exclusive lock the campaign store uses: a dead owner's lock is recovered, an unknown owner's is respected)
  function locked(fn) {
    const ok = ensure(); if (!ok.ok) return ok
    const g = Lock.acquire(path.join(abs, '.store.lock'), { purpose: 'replay capture store', waitMs: 3000 })
    if (!g.ok) return fail('locked', 'another process is writing to this capture store' + (g.holder ? ' (pid ' + g.holder.pid + ')' : ''))
    try { return fn() } finally { g.release() }
  }
  function saveUnlocked(built) {
    const ok = ensure(); if (!ok.ok) return ok
    const files = { 'player.json': Buffer.from(JSON.stringify(built.player)), 'oracle.json': Buffer.from(JSON.stringify(built.oracle)) }
    // the evaluator's marker must not be in what the player half holds: refuse rather than write a bundle that already leaks
    if (files['player.json'].toString().includes(built.oracle.canary)) return fail('canary-in-player', 'the evaluator canary is inside the player half')
    const id = 'rc-' + sha(Buffer.concat([files['player.json'], Buffer.from(JSON.stringify(built.oracle.symptom))])).slice(0, 12)
    const header = { ...built.header, id, files: Object.fromEntries(Object.entries(files).map(([k, b]) => [k, { bytes: b.length, sha256: sha(b) }])) }
    const headerBuf = Buffer.from(JSON.stringify(header, null, 1))
    const size = headerBuf.length + files['player.json'].length + files['oracle.json'].length
    if (size > L.maxCaptureBytes) return fail('too-large', `this capture is ${size} bytes; the limit is ${L.maxCaptureBytes}`)
    let free = null
    try { free = freeBytes != null ? (typeof freeBytes === 'function' ? freeBytes(abs) : freeBytes) : Number(fs.statfsSync(abs).bavail) * Number(fs.statfsSync(abs).bsize) } catch { free = null }
    if (free == null || !Number.isFinite(free)) return fail('disk-unknown', 'free disk space could not be read; nothing was written')
    if (free < L.minFreeBytes + size) return fail('disk-low', `${Math.round(free / 1048576)} MB free, a save needs ${Math.round((L.minFreeBytes + size) / 1048576)} MB`)
    if (fs.existsSync(dirOf(id))) {
      const existing = load(id)
      return existing.ok ? { ok: true, id, dir: dirOf(id), duplicate: true, header: existing.header, evicted: [] } : existing
    }
    // retention: make room by evicting the oldest, never the capture being saved, and only when that is enough
    const e = entries(), evict = []
    let count = e.captures.length, bytes = e.captures.reduce((s, c) => s + c.bytes, 0)
    for (const c of e.captures) { if (count + 1 <= L.maxCaptures && bytes + size <= L.maxTotalBytes) break; evict.push(c); count--; bytes -= c.bytes }
    if (count + 1 > L.maxCaptures || bytes + size > L.maxTotalBytes) return fail('store-budget', `the store holds ${count} captures, ${bytes} bytes; this one needs room that eviction cannot give`)
    const tmp = path.join(abs, `.tmp-${id}-${crypto.randomBytes(3).toString('hex')}`)
    try {
      fs.mkdirSync(tmp)
      fs.writeFileSync(path.join(tmp, 'capture.json'), headerBuf)
      fs.writeFileSync(path.join(tmp, 'player.json'), files['player.json']); fs.writeFileSync(path.join(tmp, 'oracle.json'), files['oracle.json'])
      F.renameRetry(tmp, dirOf(id))
      for (const c of evict) F.removeInside(abs, dirOf(c.id))        // only after the new capture is safely in place: a failed save never costs an old one
    } catch (err) { try { F.removeInside(abs, tmp) } catch { /* cleanup will find it */ } return fail('write-failed', err.message) }
    return { ok: true, id, dir: dirOf(id), header, evicted: evict.map((c) => c.id), bytes: size }
  }
  const save = (built) => locked(() => saveUnlocked(built))
  // -> { ok, header, player, oracle } with every file checked against the header's size and hash
  function load(id) {
    const ok = ensure(); if (!ok.ok) return ok
    if (!ID_RE.test(String(id))) return fail('invalid-id', 'not a capture id')
    const h = readHeader(id)
    if (!h || h.marker !== MARK) return fail('no-capture', `${id} is not in the store`)
    const out = { ok: true, id, header: h }
    for (const f of ['player.json', 'oracle.json']) {
      const p = path.join(dirOf(id), f)
      let st; try { st = fs.lstatSync(p) } catch { return fail('corrupt', `${f} is missing`) }
      if (st.isSymbolicLink() || !st.isFile()) return fail('corrupt', `${f} is not a plain file`)
      const buf = fs.readFileSync(p), want = h.files && h.files[f]
      if (!want || want.bytes !== buf.length || want.sha256 !== sha(buf)) return fail('corrupt', `${f} does not match the hash in its header`)
      try { out[f === 'player.json' ? 'player' : 'oracle'] = JSON.parse(buf.toString('utf8')) } catch { return fail('corrupt', `${f} is not JSON`) }
    }
    if (out.player.v > VERSION || out.oracle.v > VERSION) return fail('schema-newer', 'written by newer code')
    if (JSON.stringify(out.player).includes(out.oracle.canary)) return fail('boundary-broken', 'the evaluator canary is inside the player half')
    return out
  }
  function list() { const ok = ensure(); if (!ok.ok) return ok; const e = entries(); return { ok: true, captures: e.captures.map((c) => ({ id: c.id, bytes: c.bytes, createdAt: c.header && c.header.createdAt, symptom: c.header && c.header.symptom })), leftovers: e.leftovers, unknown: e.unknown } }
  const remove = (id) => locked(() => { if (!ID_RE.test(String(id)) || !readHeader(id)) return fail('no-capture', `${id} is not in the store`); F.removeInside(abs, dirOf(id)); return { ok: true, removed: id } })
  // removes killed saves and captures that no longer verify; reports (never removes) anything it did not create
  const cleanup = (o) => locked(() => cleanupUnlocked(o))
  function cleanupUnlocked({ dryRun = false } = {}) {
    const e = entries(), removed = [], corrupt = []
    for (const n of e.leftovers) { if (!dryRun) F.removeInside(abs, path.join(abs, n)); removed.push(n) }
    for (const c of e.captures) { const r = load(c.id); if (!r.ok && r.code !== 'schema-newer') { corrupt.push({ id: c.id, why: r.reason }); if (!dryRun) F.removeInside(abs, dirOf(c.id)); removed.push(c.id) } }
    return { ok: true, dryRun, removed, corrupt, unknown: e.unknown }
  }
  const purge = ({ confirm } = {}) => (confirm !== 'purge-all' ? fail('confirm', 'purge needs confirm: "purge-all"') : locked(() => purgeUnlocked()))
  function purgeUnlocked() {
    const e = entries(), removed = []
    for (const c of e.captures) { F.removeInside(abs, dirOf(c.id)); removed.push(c.id) }
    for (const n of e.leftovers) { F.removeInside(abs, path.join(abs, n)); removed.push(n) }
    return { ok: true, removed, unknown: e.unknown }
  }
  return { root: abs, limits: L, save, load, list, remove, cleanup, purge, usage, ensure }
}

const defaultRoot = (bedDir) => path.join(bedDir, DEFAULT_ROOT_DIRNAME)

module.exports = { MARK, VERSION, ID_RE, LIMITS, buildCapture, openStore, defaultRoot, ledgerOf, tierOf, checkSource, readTail }
