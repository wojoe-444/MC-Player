'use strict'
// tools/offline/lib/client-loss: why did a saved two-player run lose clients? Pure functions over the small records the bed keeps for every run
// (server.log, players/<id>/join-tail.log, players/<id>/samples.jsonl, result.json). Reads nothing itself, writes nothing, starts nothing.
//
// What it lines up, per server-side disconnect:
//   - life: seconds from that player's login to the disconnect. Vanilla 1.21 sends a keep-alive every 15 s and drops a client that has not answered the
//     previous one 15 s later, so a life of about 30 s means the very first keep-alive of a fresh client went unanswered.
//   - noticed: seconds from the server's "lost connection" line to the client process exiting (supervisor start + "exited after Ns"; integer seconds, so
//     plus or minus 0.5 s). A client whose event loop runs notices a closed socket at once; a large value means the client was still not running its loop.
//   - lateTimer: the client printed its 6 s startup STATUS line only after its socket had closed (join.js prints it from a setTimeout after spawn).
//   - startup: seconds from the supervisor spawning the next client to the server logging its login (server log has 1 s resolution).
//   - overloadAfter: a "Can't keep up" warning within 30 s after the disconnect (the stall it reports started about lagMs before the warning).
//   - pre-window [-35 s, 0] from the bed's RCON samples (one row per bed loop: sleep 3 s, then RCON queries on the server thread):
//       tickLoss: ticks the server skipped (20 * elapsed - daytime advance); > 40 means the server thread itself stalled.
//       canary:   a bed-loop interval that ran more than 3 s long while the server kept ticking and the bed's own 30 s process guard was not due:
//                 the bed's Node process did not get to run. It is a third Node process with no game logic, so it stands in for host-wide starvation.
// Base rates: the same window tests at every 5 s of the run, so "16 of 20 timeouts" can be compared with "45% of all moments".

const TO_WINDOW = [-35000, 0], OVERLOAD_AFTER_MS = 30000, CANARY_EXCESS_S = 3, GUARD_EPS_S = 0.2, SHORT_LIFE_S = 60, LOST_STALL = 40

const sod = (h, m, s) => (+h * 3600 + +m * 60 + +s) * 1000

// Only retain typed fields from the vanilla server thread. In particular, a
// disconnect reason can contain arbitrary text, addresses or paths.
function scanServerLog(text, names = null) {
  const events = []
  let day = 0, prev = null, ready = false, stopped = false, truncated = false
  for (const match of String(text).matchAll(/^\[([01]\d|2[0-3]):([0-5]\d):([0-5]\d)\] \[Server thread\/(?:INFO|WARN)\]: (.*)$/gm)) {
    const ms = sod(match[1], match[2], match[3])
    if (prev != null && ms < prev - 12 * 3600000) day++
    prev = ms
    const msg = match[4], local = day * 86400000 + ms
    if (msg.startsWith('Done (')) { ready = !events.some(e => e.who); continue }
    if (msg === 'Stopping server') { stopped = true; continue }
    let x, event
    if ((x = /^(\w{1,16})\[\/[^\]]*\] logged in with entity id/.exec(msg))) event = { local, k: 'join', who: x[1] }
    else if ((x = /^(\w{1,16}) lost connection: (.*)$/.exec(msg))) {
      const reason = x[2].trim()
      event = { local, k: reason === 'Timed out' ? 'timeout' : 'disconnect', who: x[1], reason: ['Timed out', 'Disconnected'].includes(reason) ? reason : 'Other' }
    } else if ((x = /^Can't keep up! .*Running (\d{1,12})ms or (\d{1,12}) ticks behind/.exec(msg))) event = { local, k: 'overload', lagMs: +x[1], ticks: +x[2] }
    if (!event || (event.who && names && !names.includes(event.who))) continue
    if (events.length >= 4096) { truncated = true; break }
    events.push(event)
  }
  return { events, ready, stopped, truncated }
}

// A quarter-hour offset is ambiguous on a rotated suffix. Saved runs need
// startup evidence and the initial roster, before the play clock starts.
function align(record, t0, names) {
  const { events, ready, stopped, truncated } = record
  const first = events.find(e => e.who)
  const offset = first && Math.round((t0 - first.local) / 900000) * 900000
  const initial = names || [...new Set(events.map(e => e.who).filter(Boolean))]
  // The runner waits up to three minutes for both players, then checks the
  // fixture. Bare parser fixtures without startup only support a near-t0 join.
  const leadMs = ready ? 240000 : 2000
  const issues = []
  if (!Number.isFinite(t0)) issues.push('missing-play-clock')
  if (names && !ready) issues.push('missing-startup')
  if (!first || initial.some(name => {
    const e = events.find(e => e.who === name)
    return e?.k !== 'join' || e.local + offset < t0 - leadMs || e.local + offset > t0 + 2000
  })) issues.push('missing-initial-login')
  if (events.some((e, i) => i && e.local < events[i - 1].local)) issues.push('clock-reversal')
  const anchored = !issues.length
  if (truncated) issues.push('truncated')
  if (!stopped) issues.push('missing-shutdown')
  const online = new Set()
  for (const e of events) {
    if (!e.who) continue
    if ((e.k === 'join') === online.has(e.who)) { issues.push('unmatched-lifecycle'); break }
    if (e.k === 'join') online.add(e.who)
    else online.delete(e.who)
  }
  if (online.size) issues.push('missing-disconnect')
  const server = events.map(e => ({ ...e, at: anchored ? e.local + offset : null }))
  return { server, coverage: { complete: !issues.length, anchored, issues } }
}

function parseServerLog(text, t0) {
  return align(scanServerLog(text), t0).server
}

// a join.js supervisor tail: one entry per client process (run.js restarts join.js in place)
function parseJoinTail(text) {
  const lives = []
  let cur = null
  for (const line of String(text).split(/\r?\n/)) {
    let x
    if ((x = /^SUPERVISOR started join\.js pid (\d+) at (\S+)/.exec(line))) { cur = { pid: +x[1], start: Date.parse(x[2]), exitAfterS: null, restartDelayS: null, code: null, kicked: false, reset: false, closed: false, lateTimer: false, requested: false }; lives.push(cur) }
    else if (!cur) continue
    else if ((x = /^SUPERVISOR join\.js exited \(code (-?\d+|null)\) after (\d+)s; restarting in ([\d.]+)s/.exec(line))) { cur.code = x[1] === 'null' ? null : +x[1]; cur.exitAfterS = +x[2]; cur.restartDelayS = +x[3] }
    else if (/^SUPERVISOR restart requested/.test(line)) cur.requested = true
    else if (/^KICKED /.test(line)) cur.kicked = true
    else if (/^ERROR .*ECONNRESET/.test(line)) cur.reset = true
    else if (/^END /.test(line)) cur.closed = true
    else if (/^STATUS /.test(line) && cur.closed) cur.lateTimer = true
  }
  return lives
}

const parseSamples = (text) => String(text).split('\n').filter(Boolean).map(l => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)

// bed-loop intervals: which ones the 30 s process guard ran in (the runner checks it after sampling), how long each took, how many ticks the server skipped
function intervals(samples, t0, { guardEveryMs = 30000 } = {}) {
  const out = []
  let lastGuard = 0
  const rates = []
  for (let k = 1; k < samples.length; k++) { const a = samples[k - 1], b = samples[k]; if (a.day != null && b.day != null && b.t > a.t) rates.push(((b.day - a.day + 24000) % 24000) / (b.t - a.t)) }
  rates.sort((p, q) => p - q)
  const cycling = rates.length > 10 && rates[Math.floor(rates.length / 2)] > 10            // daytime advances ~20/s: the daylight cycle is on, so skipped ticks can be counted
  for (let k = 0; k < samples.length - 1; k++) {
    const a = samples[k], b = samples[k + 1], dt = b.t - a.t
    let guard = false
    if (a.t + GUARD_EPS_S - lastGuard > guardEveryMs / 1000) { guard = true; lastGuard = a.t + GUARD_EPS_S }
    const dd = cycling && a.day != null && b.day != null ? (b.day - a.day + 24000) % 24000 : null
    out.push({ from: t0 + a.t * 1000, to: t0 + b.t * 1000, dt, guard, lost: dd == null ? null : Math.round(dt * 20 - dd) })
  }
  return { list: out, cycling }
}

const median = (a) => { if (!a.length) return null; const s = [...a].sort((p, q) => p - q); return s[Math.floor((s.length - 1) / 2)] }
const isCanary = (iv) => !iv.guard && iv.dt - 3 > CANARY_EXCESS_S && (iv.lost == null || iv.lost < 20)
const isServerStall = (iv) => iv.lost != null && iv.lost > LOST_STALL

function spearman(a, b) {
  const rank = (v) => { const s = v.map((x, i) => [x, i]).sort((p, q) => p[0] - q[0]), r = Array(v.length); let i = 0
    while (i < s.length) { let j = i; while (j + 1 < s.length && s[j + 1][0] === s[i][0]) j++; for (let k = i; k <= j; k++) r[s[k][1]] = (i + j) / 2 + 1; i = j + 1 }
    return r }
  const ra = rank(a), rb = rank(b), m = (a.length + 1) / 2
  let n = 0, da = 0, db = 0
  for (let i = 0; i < a.length; i++) { n += (ra[i] - m) * (rb[i] - m); da += (ra[i] - m) ** 2; db += (rb[i] - m) ** 2 }
  return da && db ? +(n / Math.sqrt(da * db)).toFixed(2) : null
}

// players: [{ id, username, lives: parseJoinTail(...) }]; server: parseServerLog(...); samples: one player's parsed samples (the bed samples all players each loop)
// Include a gap spanning the disconnect even if the worker logged it later.
function hostWindow(host, at) {
  if (!host?.length || !Number.isFinite(at) || host[0].atMs > at - 30000 || host.at(-1).atMs < at) return null
  let maxGapMs = 0, minFreeMiB = null
  for (const row of host) {
    if (row.atMs < at - 30000) continue
    if (row.atMs - row.gapMs >= at) break
    if (row.atMs > at - 30000) maxGapMs = Math.max(maxGapMs, row.gapMs)
    if (row.atMs <= at && row.freeMiB != null) minFreeMiB = Math.min(minFreeMiB ?? Infinity, row.freeMiB)
  }
  return { maxGapMs, minFreeMiB }
}

function analyze({ coverage, host, t0, seconds, server, players, samples, guardEveryMs = 30000 }) {
  if (!Number.isFinite(t0)) {
    t0 = 0 // relative sample intervals only
    server = server.map(e => ({ ...e, at: null }))
  }
  const end = t0 + (seconds || (samples.length ? samples[samples.length - 1].t : 0)) * 1000
  const { list: ivs, cycling } = intervals(samples, t0, { guardEveryMs })
  const inWin = (at, f) => ivs.filter(iv => iv.to >= at + TO_WINDOW[0] && iv.to <= at + TO_WINDOW[1]).filter(f)
  const byUser = Object.fromEntries(players.map(p => [p.username, p]))
  const overloads = server.filter(e => e.k === 'overload')
  const rows = []
  for (const e of server.filter(e => e.k === 'timeout' || e.k === 'disconnect')) {
    const p = byUser[e.who]; if (!p) continue
    if (!Number.isFinite(e.at)) {
      rows.push({ id: p.id, kind: e.k, reason: e.reason, at: null, t: null, lifeS: null, pid: null, noticedS: null,
        kicked: null, reset: null, lateTimer: null, nextStartupS: null, offlineS: null, overloadAfter: null,
        host: null, clientLag: null, pre: { maxLoopS: null, tickLoss: null, serverStall: null, canaryS: null } })
      continue
    }
    const joins = server.filter(j => j.k === 'join' && j.who === e.who)
    const login = joins.filter(j => j.at <= e.at).pop()
    const i = p.lives.findIndex((l, ix) => l.start <= e.at + 2000 && (!p.lives[ix + 1] || p.lives[ix + 1].start > e.at))
    const life = p.lives[i], next = p.lives[i + 1]
    const nextLogin = next && joins.find(j => j.at >= next.start - 1000)
    const ov = overloads.find(o => o.at >= e.at && o.at - e.at <= OVERLOAD_AFTER_MS)
    const pre = inWin(e.at, () => true)
    rows.push({
      host: hostWindow(host, e.at),
      clientLag: require('./client-lag').overlap(p.lag, e.at, life),
      id: p.id, kind: e.k, reason: e.reason, at: e.at, t: +((e.at - t0) / 1000).toFixed(0),
      lifeS: login ? Math.round((e.at - login.at) / 1000) : null,
      pid: life ? life.pid : null,
      noticedS: life && life.exitAfterS != null && e.k === 'timeout' ? +((life.start + life.exitAfterS * 1000 - e.at) / 1000).toFixed(1) : null,
      kicked: life ? life.kicked : null, reset: life ? life.reset : null, lateTimer: life ? life.lateTimer : null,
      nextStartupS: next && nextLogin ? +((nextLogin.at - next.start) / 1000).toFixed(1) : null,
      offlineS: nextLogin ? Math.round((nextLogin.at - e.at) / 1000) : null,
      overloadAfter: ov ? { afterS: Math.round((ov.at - e.at) / 1000), lagMs: ov.lagMs } : null,
      pre: { maxLoopS: pre.length ? +Math.max(...pre.map(v => v.dt)).toFixed(1) : null, tickLoss: cycling ? pre.reduce((s, v) => s + Math.max(0, v.lost || 0), 0) : null,
        serverStall: cycling ? pre.some(isServerStall) : null, canaryS: +Math.max(0, ...pre.filter(isCanary).map(v => v.dt - 3)).toFixed(1) }
    })
  }
  const allTO = rows.filter(r => r.kind === 'timeout'), TO = allTO.filter(r => Number.isFinite(r.at))
  // base rates: the same window test at every 5 s of the run (the first and last minute left out)
  const base = (f) => { let n = 0, hit = 0; for (let c = t0 + 60000; c < end - 60000; c += 5000) { n++; if (inWin(c, f).length) hit++ } return n ? +(hit / n).toFixed(3) : null }
  const covered = (() => { let ms = 0, last = -Infinity; for (const r of [...TO].sort((a, b) => a.at - b.at)) { const s = Math.max(r.at, last); ms += Math.max(0, r.at + OVERLOAD_AFTER_MS - s); last = r.at + OVERLOAD_AFTER_MS } return ms })()
  // 15-minute bins: canary stall seconds against timeouts
  const nb = Math.max(1, Math.ceil((end - t0) / 900000)), stall = Array(nb).fill(0), tos = Array(nb).fill(0)
  for (const iv of ivs) if (isCanary(iv)) stall[Math.min(nb - 1, Math.floor((iv.from - t0) / 900000))] += iv.dt - 3
  for (const r of TO) tos[Math.min(nb - 1, Math.max(0, Math.floor((r.at - t0) / 900000)))]++
  const ids = players.map(p => p.id), pairs = {}
  if (ids.length === 2) {
    const [a, b] = ids.map(id => TO.filter(r => r.id === id)), span = (end - t0) / 1000
    for (const w of [60, 120]) pairs[w + 's'] = { observed: a.reduce((s, x) => s + b.filter(y => Math.abs(y.at - x.at) <= w * 1000).length, 0), expectedIfIndependent: +(a.length * b.length * 2 * w / span).toFixed(2) }
  }
  const nonGuard = ivs.filter(v => !v.guard), guard = ivs.filter(v => v.guard)
  const summary = {
    coverage: coverage ?? { anchored: server.length > 0 && server.every(e => Number.isFinite(e.at)), complete: null },
    timeouts: allTO.length, otherDisconnects: rows.length - allTO.length,
    byPlayer: Object.fromEntries(ids.map(id => { const r = allTO.filter(x => x.id === id), p = players.find(q => q.id === id)
      return [id, { timeouts: r.length, processes: p.lives.length, medianLifeS: median(r.map(x => x.lifeS).filter(v => v != null)), shortLives: r.filter(x => x.lifeS != null && x.lifeS < SHORT_LIFE_S).length,
        offlineS: r.reduce((s, x) => s + (x.offlineS || 0), 0), medianStartupS: median(r.map(x => x.nextStartupS).filter(v => v != null)) }] })),
    clientSide: {
      noticedMedianS: median(TO.map(r => r.noticedS).filter(v => v != null)), noticedMaxS: Math.max(...TO.map(r => r.noticedS).filter(v => v != null), -Infinity),
      noticedOver5s: TO.filter(r => r.noticedS != null && r.noticedS > 5).length, lateTimer: TO.filter(r => r.lateTimer).length,
      shortLives: TO.filter(r => r.lifeS != null && r.lifeS < SHORT_LIFE_S).length, kicked: TO.filter(r => r.kicked).length, resetOnly: TO.filter(r => r.reset && !r.kicked).length,
      startupOver8s: TO.filter(r => r.nextStartupS != null && r.nextStartupS > 8).length, startupMaxS: Math.max(...TO.map(r => r.nextStartupS).filter(v => v != null), -Infinity) },
    serverSide: {
      daylightCycling: cycling, overloads: overloads.length, overloadSeconds: Math.round(overloads.reduce((s, o) => s + o.lagMs, 0) / 1000),
      overloadsWithin30sAfterTimeout: overloads.filter(o => TO.some(r => o.at >= r.at && o.at - r.at <= OVERLOAD_AFTER_MS)).length,
      overloadsExpectedByChance: +(overloads.length * covered / Math.max(1, end - t0)).toFixed(1),
      preTimeoutServerStall: cycling ? TO.filter(r => r.pre.serverStall).length : null, preServerStallBaseRate: cycling ? base(isServerStall) : null },
    host: {
      loopIntervals: ivs.length, nonGuardMedianS: median(nonGuard.map(v => v.dt)), canaryIntervals: nonGuard.filter(isCanary).length,
      canarySeconds: Math.round(nonGuard.filter(isCanary).reduce((s, v) => s + v.dt - 3, 0)), guardMedianExtraS: median(guard.map(v => +(v.dt - 3).toFixed(1))),
      preTimeoutCanary: TO.filter(r => r.pre.canaryS > 0).length, preCanaryBaseRate: base(isCanary),
      bins15min: { canaryS: stall.map(Math.round), timeouts: tos, spearman: spearman(stall, tos) } },
    crossPlayerPairs: pairs
  }
  if (!summary.coverage.anchored) {
    for (const p of Object.values(summary.byPlayer)) p.offlineS = p.shortLives = null
    summary.clientSide = null
    summary.serverSide.overloadsWithin30sAfterTimeout = summary.serverSide.overloadsExpectedByChance = null
    summary.serverSide.preTimeoutServerStall = summary.host.preTimeoutCanary = null
    summary.host.bins15min.timeouts = summary.host.bins15min.spearman = null
    summary.crossPlayerPairs = null
  }
  return { rows, summary }
}

module.exports = { scanServerLog, align, hostWindow, parseServerLog, parseJoinTail, parseSamples, intervals, analyze, spearman, SHORT_LIFE_S }
