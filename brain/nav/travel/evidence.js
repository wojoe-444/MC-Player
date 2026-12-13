// brain/nav/travel/evidence: an opt-in, offline-only, write-only record of what the BOT_ROUTES decision (use.js prefer) actually did, one line per opportunity.
// It exists so an evaluator can tell apart, without guessing from scores:
//   no opportunity      prefer() was never asked (no plain go-to failed toward a dig): the file has a header and no episode
//   opportunity         reach.js was about to dig and asked; with the mode off nothing is read (read: false)
//   memory read         the obstacle memory was consulted (hits), and whether that obstacle was already in the network when this process loaded it
//   considered          a route was planned over the network
//   altered choice      mode on and a verified route was chosen instead of digging (shadow: would have, did not)
//   dispatched          the route was actually handed to the pathfinder (nav.gotoOnce calls made by follow.js)
//   arrival / failure   the closed outcome code
// and, for every leg the decision chose, whether that segment was in the network at the session baseline. Segment ids (s1, s2, ...) are local counters: a reset arm that learns
// a route in the run gets the same ids a retained arm loaded from disk, and a file rebuilt after a quarantine restarts them. So provenance is a salted fingerprint of the segment's
// content (mode, end node cells, creation time), never its id. The evaluator re-checks provenance against the FIRST header of the arm (a restart mid-arm writes a new header whose
// baseline already holds what the arm learned): tools/offline/lib/route-evidence.js.
//
// What it never does: change a decision (every call is wrapped; a failure here is swallowed and counted), read any file (the bot never sees evaluator data, not even its own
// evidence), write anywhere but the one file it was given, or write coordinates, names, labels, chat or free text: positions and node cells only leave as salted hashes, reasons
// only as codes from a closed list. It is on only when ALL of these hold: BOT_ROUTE_EVIDENCE=1, an absolute BOT_ROUTE_EVIDENCE_FILE outside the bot's state folder, BENCH_PORT set
// and BOT_WORLD_ID naming an offline world (campaign:... or offline:...). Anything else: off, and use.js behaves byte for byte as without it.
'use strict'
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')

const VERSION = 1
const MAX_EPISODES = 500                     // per process: a long run cannot grow the file without bound
const OUTCOMES = new Set(['mode-off', 'not-recurring', 'cooling', 'missing', 'no-route', 'late', 'shadow', 'arrived', 'route-failed', 'last-step-failed', 'aborted', 'error'])
const NOOP = Object.freeze({ on: false, stage() {}, legs() {}, dispatch() {}, close() {} })

function offlineGate(env = {}, statePath = null) {
  if (String(env.BOT_ROUTE_EVIDENCE || '') !== '1') return { on: false, why: 'not requested' }
  const file = env.BOT_ROUTE_EVIDENCE_FILE
  if (!file || !path.isAbsolute(file)) return { on: false, why: 'no absolute BOT_ROUTE_EVIDENCE_FILE' }
  if (!env.BENCH_PORT) return { on: false, why: 'not an offline run (no BENCH_PORT)' }
  if (!/^(campaign|offline):/.test(String(env.BOT_WORLD_ID || ''))) return { on: false, why: 'not an offline world id' }
  // never inside the bot's own state: checkpoints and forks copy that folder, and the bot must not carry its evaluator's notes into the next arm
  let state = null
  try { state = statePath ? path.dirname(path.resolve(statePath('x'))) : null } catch { state = null }
  if (!state) return { on: false, why: 'unknown state folder' }
  const rel = path.relative(state, path.resolve(file))
  if (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel)) return { on: false, why: 'evidence file inside the bot state folder' }
  return { on: true, file: path.resolve(file) }
}

// Fingerprints are pure functions of the network DATA and the salt, so an evaluator holding the arm's starting travel-network.json (the checkpoint) can compute the arm
// baseline itself instead of trusting a header the bot wrote (tools/offline/lib/route-evidence.js baselineOf).
const hasher = (salt) => (...parts) => crypto.createHash('sha256').update(String(salt) + '\u0000' + parts.join('|')).digest('hex').slice(0, 16)
function fingerprints(data, salt) {
  const h = hasher(salt)
  const cell = (nid) => { const n = data && data.nodes && data.nodes[nid]; return n ? `${n.dim}:${n.x},${n.y},${n.z}` : 'gone' }
  return { seg: (s) => h('seg', s.mode, cell(s.a), cell(s.b), s.first), obs: (k, o) => h('obs', k, o.first) }
}
function baselineOf(data, salt) {
  const F = fingerprints(data, salt)
  return { segmentFps: Object.values((data && data.segments) || {}).map(F.seg), obstacleFps: Object.entries((data && data.obstacles) || {}).map(([k, o]) => F.obs(k, o)) }
}

function createEvidence({ env = process.env, net, statePath = null, now = Date.now, salt = null, write = null } = {}) {
  const gate = offlineGate(env, statePath)
  const status = { on: gate.on, why: gate.why || null, episodes: 0, dropped: 0, errors: 0 }
  if (!gate.on || !net) return { ...NOOP, status: () => ({ ...status, on: false }), open: () => NOOP }
  const key = String(salt || env.BOT_ROUTE_EVIDENCE_SALT || crypto.randomBytes(16).toString('hex'))
  const append = write || ((line) => fs.appendFileSync(gate.file, line + '\n'))
  const emit = (rec) => { try { append(JSON.stringify(rec)) } catch { status.errors++ } }
  const F = fingerprints(net.data, key)
  const paired = env.BOT_ROUTE_OBSTACLE_DIAGNOSTICS === '1'
  const keyFp = hasher(key)
  const segFp = F.seg, obsFp = F.obs
  const session = crypto.randomBytes(6).toString('hex')
  const t0 = now()

  // the baseline: what the network held when this process loaded it, as fingerprints only
  const base = { seg: new Map(), obs: new Set(), ids: new Set() }
  try {
    for (const s of net.segments()) { base.seg.set(segFp(s), { verified: !!s.verified }); base.ids.add(s.id) }
    for (const [k, o] of Object.entries(net.data.obstacles || {})) base.obs.add(obsFp(k, o))
  } catch { status.errors++ }
  emit({ v: VERSION, kind: 'route-evidence-header', session, loaded: String((net.store && net.store.status && net.store.status.loaded) || 'unknown'),
    ...(paired ? { obstacleDiagnostics: { proximity: net.cfg.obstacleProximity === true, cellSize: Number.isFinite(net.cfg.obstacleCell) ? net.cfg.obstacleCell : null } } : {}),
    baseline: { segments: base.seg.size, verified: [...base.seg.values()].filter(x => x.verified).length, obstacles: base.obs.size, segmentFps: [...base.seg.keys()], obstacleFps: [...base.obs] } })

  function open() {
    if (status.episodes >= MAX_EPISODES) { status.dropped++; return NOOP }
    const seq = ++status.episodes, started = now()
    const rec = { v: VERSION, kind: 'route-evidence', session, seq, at: started - t0, mode: null, opportunity: false, read: false, hits: null, obstacle: null,
      considered: false, routeFound: false, altered: false, wouldAlter: false, legs: [], replans: 0, dispatches: 0, outcome: null }
    let closed = false
    const guard = (fn) => (...a) => { if (closed) return; try { fn(...a) } catch { status.errors++ } }
    const E = {
      on: true,
      stage: guard((name, o = {}) => {
        if (name === 'opportunity') { rec.opportunity = true; rec.mode = ['on', 'shadow', 'off'].includes(o.mode) ? o.mode : 'off' }
        else if (name === 'before-obstacle' && paired) {
          const { cell, proximity, relation } = net.obstaclePair(o.from, o.to)
          const redact = ({ key, hits, cooling }) => ({ keyFp: keyFp('obstacle-key', key), hits, cooling })
          rec.obstaclePair = { relation, cell: redact(cell), proximity: redact(proximity) }
        } else if (name === 'read') {
          rec.read = true; rec.hits = Number.isFinite(o.hits) ? o.hits : null
          const k = o.from && o.to && net.obstacleKey ? net.obstacleKey(o.from, o.to) : null
          const ob = k ? net.data.obstacles[k] : null
          if (ob) { const fp = obsFp(k, ob); rec.obstacle = { fp, atBaseline: base.obs.has(fp) } }
        } else if (name === 'considered') rec.considered = true
        else if (name === 'route') { rec.routeFound = true; if (o.shadow) rec.wouldAlter = true; else rec.altered = true }
        else if (name === 'replan') rec.replans++
      }),
      legs: guard((legs) => {
        for (const l of legs || []) {
          const s = l.seg || l
          const fp = segFp(s)
          if (rec.legs.some(x => x.fp === fp)) continue
          const b = base.seg.get(fp)
          // idAtBaseline is kept only so a test can show that the local id would have lied; provenance is atBaseline
          rec.legs.push({ fp, dispatches: 0, mode: String(s.mode), atBaseline: !!b, verifiedAtBaseline: !!(b && b.verified), idAtBaseline: base.ids.has(s.id) })
        }
      }),
      dispatch: guard(seg => {
        rec.dispatches++
        if (seg) {
          const fp = segFp(seg)
          const leg = rec.legs.find(l => l.fp === fp)
          if (leg) leg.dispatches++
        }
      }),
      close: guard((code) => {
        rec.outcome = OUTCOMES.has(code) ? code : 'error'
        rec.ms = now() - started
        closed = true
        emit(rec)
      })
    }
    return E
  }

  return { on: true, open, status: () => ({ ...status }), session }
}

module.exports = { createEvidence, offlineGate, fingerprints, baselineOf, NOOP, OUTCOMES, VERSION, MAX_EPISODES }
