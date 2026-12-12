#!/usr/bin/env node
// Benchmark blind spots and regression challenges (issue #469, roadmap #439 R5). docs/BLINDSPOTS.md is the long version.
//
//   node tools/offline/blindspots.js demo [--commit SHA] [--seeds dev-01,dev-02,...] [--short-min 120] [--campaign-min 720] [--restart-min 45] [--root DIR] [--json FILE]
//   node tools/offline/blindspots.js scan --short FILE --campaign FILE [--json FILE]           records as a JSON array or JSON lines (shapes in lib/blindspot-scan.js)
//   node tools/offline/blindspots.js generate --spec FILE [--root DIR]                       a quarantined challenge from a blind spot (shape in lib/blindspot-challenge.js)
//   node tools/offline/blindspots.js calibrate ID [--seeds dev-01,...] [--by NAME] [--root DIR]
//   node tools/offline/blindspots.js review ID --reviewer NAME --verdict accept|reject [--notes TEXT] [--root DIR]
//   node tools/offline/blindspots.js list | show ID [--root DIR]
//
// Exit codes: 0 done (demo: the blind spot was confirmed and its challenge calibrated; scan: no blind spot); 1 a blind spot was found, or a calibration left the challenge
// quarantined; 2 refused (bad input, held-out seeds, not independent, no store).
// Offline and local: it starts no Minecraft, no server and no bot, reads no live data, opens no network connection and never edits scoring. The store defaults to
// <bed>/blindspots (~/.mc-player-offline/blindspots, MC_OFFLINE_DIR to move it). `demo` keeps nothing unless --root is given.
'use strict'
const fs = require('fs')
const path = require('path')
const Scan = require('./lib/blindspot-scan')
const C = require('./lib/blindspot-challenge')
const { defaultDir } = require('./lib/store')

const MIN = 60000
function args(argv) {
  const a = { _: [] }
  for (let i = 0; i < argv.length; i++) {
    const x = argv[i]
    if (x.startsWith('--')) { const k = x.slice(2); const v = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true; a[k] = v } else a._.push(x)
  }
  return a
}
function readRecords(file) {
  const text = fs.readFileSync(file, 'utf8').trim()
  if (!text) return []
  if (text.startsWith('[')) return JSON.parse(text)
  return text.split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l))
}
const fmt = (ms) => (ms == null ? '-' : `${Math.round(ms / MIN)} min`)
const store = (a, create) => C.openStore(a.root ? path.resolve(a.root) : C.defaultRoot(a['dir-bed'] ? path.resolve(a['dir-bed']) : defaultDir()), { create })
const seedsOf = (a) => (typeof a.seeds === 'string' ? a.seeds.split(',').map((s) => s.trim()).filter(Boolean) : undefined)
function headCommit() { try { return require('child_process').execFileSync('git', ['rev-parse', 'HEAD'], { cwd: path.join(__dirname, '..', '..'), encoding: 'utf8', timeout: 10000 }).trim() } catch { return '0000000' } }

function printScan(r) {
  console.log(`blind spots: ${r.blindSpots.length}   caught by a short test: ${r.caught.length}   uncovered: ${r.uncovered.length}   excluded (held out): ${r.excluded.length}   invalid: ${r.invalid.length}`)
  for (const b of r.blindSpots) {
    console.log(`  ${b.id}  ${b.symptom.kind} ${b.symptom.step || (b.symptom.steps || []).join('/')}  campaign ${b.campaign} @ ${b.commit.slice(0, 8)}  seen ${b.seen.present}/${b.seen.of}  onset ${fmt(b.onsetMs)}`)
    console.log(`    passed: ${b.tests.map((t) => `${t.id} (${fmt(t.horizonMs)})`).join(', ')}`)
    for (const x of b.reasons) console.log(`    reason? ${x.code}: ${x.why}`)
  }
  for (const u of r.uncovered) console.log(`  uncovered: ${u.symptom.kind} ${u.symptom.step || ''} in ${u.campaign}: ${u.why}`)
  for (const x of r.excluded) console.log(`  excluded: ${x.kind} ${x.id}: ${x.why}`)
  for (const x of r.invalid) console.log(`  invalid: ${x.kind} ${x.id || '?'}: ${x.errors.join('; ')}`)
}
function printCalibration(cal, ch) {
  const c = cal.candidate
  console.log(`calibration ${cal.id} on ${cal.seeds.join(', ')} (code ${cal.codeFingerprint})`)
  console.log(`  candidate: short run shows it in ${c.short.present}/${c.short.of} seeds, campaign in ${c.campaign.present}/${c.campaign.of}  -> blind spot ${cal.blindSpot}`)
  for (const x of cal.attribution) console.log(`  ablation ${x.reason}: ${x.ablation}: ${x.present}/${x.of} -> ${x.necessary === true ? 'necessary' : x.necessary === false ? 'not necessary' : 'unknown (the campaign does not show the failure on every seed, or the ablation is mixed)'}`)
  for (const side of ['positive', 'negative']) for (const x of cal.controls[side]) console.log(`  ${side} control ${x.name}: fails the check in ${x.present}/${x.of} seeds (worst window: ${x.perSeed.map((p) => p.runs).join(' ')} runs)`)
  for (const p of cal.problems) console.log(`  PROBLEM ${p.code}: ${p.why}`)
  console.log(`  status: ${ch.status} (${ch.statusWhy})`)
}

async function main() {
  const a = args(process.argv.slice(2))
  const cmd = a._[0]
  if (cmd === 'demo') {
    const D = require('./lib/blindspot-demo')
    const o = { commit: a.commit || headCommit(), seeds: seedsOf(a) || D.DEFAULTS.seeds }
    if (a['short-min']) o.shortMs = Number(a['short-min']) * MIN
    if (a['campaign-min']) o.campaignMs = Number(a['campaign-min']) * MIN
    if (a['restart-min'] !== undefined) o.restartEveryMs = Number(a['restart-min']) * MIN
    if (a.root) o.store = C.openStore(path.resolve(a.root), { create: true })
    const r = await D.run(o)
    console.log(`short test ${r.shortTest.id}: ${r.shortTest.pass ? 'PASS' : 'FAIL'} on ${r.seeds.length} seeds (worst hour after settling: ${r.shortRuns.map((x) => x.maxRunsPerWindow).join(' ')} wood runs, limit ${r.check.symptom.minRuns - 1})`)
    const f = r.campaign.failures[0]
    console.log(`campaign ${r.campaign.id}: ${f ? `${f.symptom.kind} of ${f.symptom.step} in ${f.seen.present}/${f.seen.of} seeds, onset ${fmt(f.onsetMs)} (worst hour: ${r.campaignRuns.map((x) => x.maxRunsPerWindow).join(' ')} runs), ${r.campaign.restarts} restarts` : 'no failure'}`)
    printScan(r.scan)
    if (r.calibration) { console.log(`challenge ${r.challenge.id} v${r.challenge.version}: generated ${r.challenge.generatedStatus}`); printCalibration(r.calibration, r.challengeDoc) }
    if (a.root) console.log(`stored under ${path.resolve(a.root)}`)
    if (a.json) fs.writeFileSync(path.resolve(a.json), JSON.stringify(r, null, 1))
    return r.calibration && r.calibration.blindSpot === 'confirmed' && r.challenge.status === 'calibrated' ? 0 : 1
  }
  if (cmd === 'scan') {
    if (!a.short || !a.campaign) { console.error('scan needs --short FILE and --campaign FILE'); return 2 }
    const r = Scan.scan(readRecords(a.short), readRecords(a.campaign))
    printScan(r)
    if (a.json) fs.writeFileSync(path.resolve(a.json), JSON.stringify(r, null, 1))
    return r.invalid.length && !r.blindSpots.length ? 2 : r.blindSpots.length ? 1 : 0
  }
  if (cmd === 'generate') {
    if (!a.spec) { console.error('generate needs --spec FILE'); return 2 }
    const ch = C.generate(JSON.parse(fs.readFileSync(path.resolve(a.spec), 'utf8')))
    const s = store(a, true)
    const had = s.load(ch.id)
    const res = had ? { status: had.status, file: s.find(ch.id).file, version: had.version } : s.save(ch)
    console.log(`${had ? 'already stored' : 'generated'} ${ch.id} v${res.version} (${res.status}) -> ${res.file}`)
    return 0
  }
  if (cmd === 'calibrate') {
    const s = store(a, false), ch = s.load(String(a._[1] || ''))
    if (!ch) { console.error('no such challenge'); return 2 }
    const { challenge, calibration } = await C.calibrate(ch, { seeds: seedsOf(a), by: typeof a.by === 'string' ? a.by : 'calibrator' })
    s.save(challenge)
    printCalibration(calibration, challenge)
    return challenge.status === 'calibrated' ? 0 : 1
  }
  if (cmd === 'review') {
    const s = store(a, false), ch = s.load(String(a._[1] || ''))
    if (!ch) { console.error('no such challenge'); return 2 }
    const next = C.review(ch, { reviewer: a.reviewer, verdict: a.verdict, notes: typeof a.notes === 'string' ? a.notes : '' })
    s.save(next)
    console.log(`${next.id}: ${next.status} (${next.statusWhy})`)
    return 0
  }
  if (cmd === 'list') { const s = store(a, false); for (const x of s.list()) console.log(`${x.id} v${x.version} ${x.status.padEnd(11)} ${x.title}  [${x.statusWhy}]`); return 0 }
  if (cmd === 'show') { const s = store(a, false), ch = s.load(String(a._[1] || '')); if (!ch) { console.error('no such challenge'); return 2 } console.log(JSON.stringify(ch, null, 1)); return 0 }
  console.error('usage: blindspots.js demo | scan | generate | calibrate ID | review ID | list | show ID   (see the header of this file)')
  return 2
}

if (require.main === module) main().then((code) => { process.exitCode = code }, (e) => { console.error(e.code ? `refused (${e.code}): ${e.message}` : (e.stack || e.message)); process.exitCode = 2 })
module.exports = { main, args, readRecords }
