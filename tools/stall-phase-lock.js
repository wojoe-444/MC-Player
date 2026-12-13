#!/usr/bin/env node
'use strict'
// Read-only: do the two clients' event-loop stalls line up with each other, with the host canary,
// with the server tick, and with the harness sample loop (whose 30 s process guard blocks it)?
//   node tools/stall-phase-lock.js <runDir> [<runDir> ...]
// Reads result.json (clientLag, seconds), host-canary.jsonl, server-lifecycle.json (t0, optional)
// and players/<id>/samples.jsonl (only the fields t and day). Writes nothing. Prints only timings,
// relative source locations and the roster ids already in result.json; no messages, names or paths.
const fs = require('node:fs')
const path = require('node:path')

const readJsonl = (f) => { try { return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map(l => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean) } catch { return [] } }
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')) } catch { return null } }
const s = (ms) => (ms / 1000).toFixed(3)

// play start: the lifecycle t0 when present; older runs have no lifecycle file, so take an explicit
// --t0=<runId>:<ms> (for example derived from a published stall table's interval and end time).
function t0For(dir, args) {
  const life = readJson(path.join(dir, 'server-lifecycle.json'))
  if (life && Number.isSafeInteger(life.t0)) return { t0: life.t0, from: 'server-lifecycle.json' }
  const a = args.find(x => x.startsWith('--t0=' + path.basename(dir) + ':'))
  if (a) return { t0: +a.split(':').pop(), from: 'argument' }
  return { t0: null, from: 'missing' }
}

function analyse(dir, args) {
  const r = readJson(path.join(dir, 'result.json'))
  if (!r || !r.clientLag) return console.log(`${path.basename(dir)}: no clientLag`)
  const { t0, from } = t0For(dir, args)
  const play = (at) => t0 == null ? NaN : (at - t0) / 1000
  const ids = Object.keys(r.clientLag)
  const rows = {}
  for (const id of ids) rows[id] = (r.clientLag[id].rows || []).filter(x => x.kind !== 'startup').map(x => ({ ...x, start: x.at - x.ms }))
  const canary = readJsonl(path.join(dir, 'host-canary.jsonl'))
  const canaryIn = (a, b) => { let gap = 0, minFree = Infinity, maxFree = -Infinity
    for (const c of canary) { if (c.atMs < a - 1000 || c.atMs - (c.gapMs || 0) > b + 1000) continue
      gap = Math.max(gap, c.gapMs || 0); if (c.freeMiB != null) { minFree = Math.min(minFree, c.freeMiB); maxFree = Math.max(maxFree, c.freeMiB) } }
    return { gap, freeSpread: Number.isFinite(minFree) ? maxFree - minFree : null } }
  // the harness loop: sleep 3000, then one RCON sample per bot; t is play seconds, day is the server's time of day
  const samples = readJsonl(path.join(dir, 'players', ids[0], 'samples.jsonl')).map(x => ({ t: x.t, day: x.day }))
  const loop = []
  for (let i = 1; i < samples.length; i++) {
    const dt = samples[i].t - samples[i - 1].t
    let dd = samples[i].day - samples[i - 1].day; if (dd < 0) dd += 24000
    loop.push({ a: samples[i - 1].t, b: samples[i].t, dt, tps: dd / dt })
  }
  const dts = loop.map(x => x.dt).sort((a, b) => a - b), med = dts[dts.length >> 1]
  const slowLoop = loop.filter(x => x.dt > med + 0.5)
  console.log(`\n== ${path.basename(dir)}  t0 from ${from}; play ${r.seconds}s; canary rows ${canary.length}, max gap ${Math.max(...canary.map(c => c.gapMs || 0))} ms`)
  console.log(`harness sample loop: ${loop.length} steps, median ${med.toFixed(1)} s, ${slowLoop.length} steps > median+0.5 s`)
  if (slowLoop.length) {
    const starts = slowLoop.map(x => x.a)
    const diffs = starts.slice(1).map((v, i) => +(v - starts[i]).toFixed(1))
    console.log(`  slow steps start at play s: ${starts.map(v => v.toFixed(1)).join(' ')}`)
    console.log(`  spacing between slow steps (s): ${diffs.join(' ')}`)
    console.log(`  slow step lengths (s): ${slowLoop.map(x => x.dt.toFixed(1)).join(' ')}`)
  }
  // the 30 s process guard (spawnSync powershell) runs right after a sample; a chain of slow steps >= 29 s apart
  const guards = []
  for (const x of slowLoop) if (x.a >= 29 && (!guards.length || x.a - guards[guards.length - 1].a >= 29)) guards.push(x)
  const offGrid = slowLoop.filter(x => !guards.includes(x))
  console.log(`  guard-like steps: ${guards.length}, extra guard time (s): ${guards.map(x => (x.dt - med).toFixed(1)).join(' ')}`)
  console.log(`  slow steps off the guard chain at play s: ${offGrid.map(x => `${x.a.toFixed(1)}(+${(x.dt - med).toFixed(1)})`).join(' ') || 'none'}`)
  const sinceGuard = (p) => { const g = guards.filter(x => x.a <= p).pop(); return g ? (p - g.a).toFixed(1) : '-' }
  const tpsAll = loop.map(x => x.tps).sort((a, b) => a - b)
  console.log(`server tick rate per step (ticks/s): min ${tpsAll[0].toFixed(1)}, median ${tpsAll[tpsAll.length >> 1].toFixed(1)}, max ${tpsAll[tpsAll.length - 1].toFixed(1)}`)

  // pairing: each lag row in one client against the nearest row end in the other
  const [A, B] = ids
  const pairs = []
  for (const x of rows[A]) {
    let best = null
    for (const y of rows[B]) { const d = Math.abs(y.at - x.at); if (!best || d < best.d) best = { y, d } }
    pairs.push({ x, y: best && best.y, d: best ? best.d : Infinity })
  }
  console.log(`\n${A} lag rows vs nearest ${B} row (end times; play s)`)
  console.log('kind   | A end     | A ms  | A source                      | B kind | B ms  | |dEnd| ms | |dStart| ms | canary gap | A start - guard s | loop step overlapping (dt s, ticks/s)')
  for (const p of pairs) {
    const st = p.y ? Math.abs(p.y.start - p.x.start) : NaN
    const lo = loop.filter(l => l.b >= play(p.x.start) && l.a <= play(p.x.at))
    const c = canaryIn(p.x.start, p.x.at)
    console.log([p.x.kind.padEnd(6), play(p.x.at).toFixed(3).padStart(9), String(p.x.ms).padStart(5), String(p.x.source || p.x.task || '').padEnd(29),
      (p.y ? p.y.kind : '-').padEnd(6), String(p.y ? p.y.ms : '-').padStart(5), String(p.d).padStart(9), String(st).padStart(11),
      String(c.gap).padStart(10), sinceGuard(play(p.x.start)).padStart(17), lo.map(l => `${l.dt.toFixed(1)},${l.tps.toFixed(1)}`).join(' ')].join(' | '))
  }
  // null model: how often would a row end fall within W ms of some peer row end if the peer's rows were
  // shifted by a random offset (circularly within play)? Deterministic offsets, 1 s to play-1 s.
  const T = r.seconds * 1000
  for (const W of [50, 300]) {
    const hit = (shift) => rows[A].filter(x => rows[B].some(y => { let e = ((y.at - t0 + shift) % T + T) % T + t0; return Math.abs(e - x.at) <= W })).length
    const observed = hit(0)
    let sum = 0, ge = 0, n = 0
    for (let k = 1000; k < T - 1000; k += 997) { const h = hit(k); sum += h; if (h >= observed) ge++; n++ }
    console.log(`ends within ${W} ms: observed ${observed}/${rows[A].length}; shifted mean ${(sum / n).toFixed(2)}; shifts with >= observed: ${ge}/${n}`)
  }
  const solo = rows[B].filter(y => !rows[A].some(x => x.start <= y.at && y.start <= x.at))
  console.log(`${B} rows with no overlapping ${A} row: ${solo.map(y => `${play(y.at).toFixed(1)}(${y.kind} ${y.ms})`).join(' ') || 'none'}`)
  const soloA = rows[A].filter(x => !rows[B].some(y => x.start <= y.at && y.start <= x.at))
  console.log(`${A} rows with no overlapping ${B} row: ${soloA.map(x => `${play(x.at).toFixed(1)}(${x.kind} ${x.ms})`).join(' ') || 'none'}`)
}

const args = process.argv.slice(2)
for (const d of args.filter(a => !a.startsWith('--'))) analyse(path.resolve(d), args)
