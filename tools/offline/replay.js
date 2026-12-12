#!/usr/bin/env node
// Bounded, redacted capture of a documented failure and its offline replay (issue #466, roadmap #439 R5). Opt-in, standalone, and it needs no Minecraft, no server and no
// network: the replay runs the bot's REAL step picker on a rebuilt plain-object world with a fake clock. See docs/FAILURE-REPLAY.md for the design, the limits and the gaps.
//
//   node tools/offline/replay.js demo [--kind repeat-failure|cycle] [--no-physics] [--repeats 5] [--minimize] [--json FILE] [--keep DIR]     the whole pipeline on SYNTHETIC local fixtures
//   node tools/offline/replay.js capture --symptom JSON|@FILE --steps FILE --snapshot FILE [--trace FILE] [--flags FILE] [--results FILE.json] [--memory FILE]
//                                        [--checkpoint-manifest FILE] [--state-dir DIR] [--step-list FILE.json] [--evaluator FILE.json] [--at EPOCH_MS] [--commit SHA]
//   node tools/offline/replay.js run ID [--repeats 5] [--seed 1] [--needed 1] [--minimize] [--no-controls] [--json FILE]       replay a stored capture; exit 1 when it is rejected
//   node tools/offline/replay.js list | show ID | verify ID | remove ID | cleanup [--dry-run] | purge --confirm purge-all
// --root DIR (default <bed>/replays; --dir-bed or MC_OFFLINE_DIR moves the bed folder). Exit codes: 0 done / reproduced, 1 rejected or a check failed, 2 refused or could not run.
// Sources are only read: a link, a credential file, or a path inside Walter's live game or bot folders is refused. The store lives outside every checkout and live save.
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const Cap = require('./lib/replay-capture')
const Sc = require('./lib/replay-scenario')
const St = require('./lib/store')

const argv = process.argv.slice(2), cmd = argv[0]
const opt = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 && argv[i + 1] != null && !argv[i + 1].startsWith('--') ? argv[i + 1] : d }
const flag = (k) => argv.includes('--' + k)
const int = (k, d) => { const v = opt(k); if (v == null) return d; const n = Number(v); if (!Number.isSafeInteger(n)) throw new Error(`--${k} must be an integer`); return n }
const out = (...a) => console.log(...a)
const jsonArg = (v) => { if (v == null) return undefined; const t = v.startsWith('@') ? fs.readFileSync(v.slice(1), 'utf8') : v; return JSON.parse(t) }
const fileJson = (k) => { const f = opt(k); return f ? JSON.parse(fs.readFileSync(f, 'utf8')) : undefined }
const bedDir = path.resolve(opt('dir-bed', St.defaultDir()))
const rootDir = path.resolve(opt('root', Cap.defaultRoot(bedDir)))

const min = (ms) => (ms == null ? '-' : (ms / 60000).toFixed(1) + ' min')
function render(r) {
  const L = []
  L.push(`# Replay of ${r.captureId || '(unsaved capture)'}: ${r.verdict.toUpperCase()}`)
  if (r.symptom) L.push(`symptom   ${r.symptom.kind} ${JSON.stringify(r.symptom.declared)}`)
  if (r.reasons.length) for (const x of r.reasons) L.push(`  ${x.severity === 'note' ? 'note' : 'reason'}: ${x.code}: ${x.detail}`)
  if (r.scenario) {
    L.push(`scenario  ${r.scenario.digest}, ${r.scenario.steps.length} steps (${r.scenario.steps.join(', ')}), horizon ${min(r.scenario.horizonMs)}, retry ${r.scenario.config.retry}`)
    L.push(`          steps ${r.scenario.provenance.steps}, physics ${r.scenario.provenance.physics}${r.scenario.provenance.cycle ? ', cycle ' + r.scenario.provenance.cycle : ''}`)
    for (const n of r.scenario.notes) L.push(`          - ${n}`)
  }
  if (r.runs.length) {
    L.push(`replays   ${r.shown} of ${r.repeats} showed the symptom (seeds ${r.runs.map((x) => x.seed).join(', ')})`)
    const o = r.runs[0].observed
    L.push(`  captured ${JSON.stringify(r.symptom.captured && r.symptom.captured.observed)}`)
    L.push(`  replayed ${JSON.stringify(o)}`)
  }
  if (r.stateDiff) {
    L.push(`state differences at the start: ${r.stateDiff.initial.length}${r.stateDiff.initial.length ? ' ' + JSON.stringify(r.stateDiff.initial) : ''}`)
    if (r.stateDiff.knownLoss.length) L.push(`known loss at capture (bounds): ${JSON.stringify(r.stateDiff.knownLoss)}`)
    L.push(`state differences at the end (first replay vs the capture): ${r.stateDiff.final.length}${r.stateDiff.final.length ? ' ' + JSON.stringify(r.stateDiff.final) : ''}`)
  }
  for (const c of r.controls) L.push(`control   ${c.name}: ${c.verdict === 'rejected' ? 'symptom absent' : 'symptom present'} (${c.shown}/${c.repeats})${c.behaved === true ? ' as required' : c.behaved === false ? ' AGAINST THE RULE' : ' [informational]'}: ${c.what}`)
  if (r.boundary) L.push(`boundary  ${r.boundary.crossings} values crossed to the player side, ${r.boundary.leaks} carried the evaluator's canary`)
  if (r.evaluator && r.evaluator.truthSource) L.push(`evaluator (ground truth, never shown to the bot): source ${r.evaluator.truthSource}${r.evaluator.cause ? '; cause: ' + r.evaluator.cause : ''}`)
  if (r.minimized) L.push(`smallest   ${r.minimized.steps.length} steps (${r.minimized.steps.join(', ')}), bag ${r.minimized.bag.join(', ') || 'empty'}, ${r.minimized.cells} fixture cells, horizon ${min(r.minimized.horizonMs)}; ${r.minimized.log.probes} probes; confirmed ${r.minimized.shown}/${r.minimized.repeats}; removed ${r.minimized.log.removed.join(', ') || 'nothing'}`)
  if (r.gaps && r.gaps.length) { L.push('gaps'); for (const g of r.gaps) L.push(`  - ${g}`) }
  return L.join('\n')
}

async function main() {
  if (cmd === 'demo') {
    const D = require('./lib/replay-demo')
    const keep = opt('keep'), dir = keep ? path.resolve(keep) : fs.mkdtempSync(path.join(os.tmpdir(), 'replay-demo-'))
    fs.mkdirSync(dir, { recursive: true })
    const kind = opt('kind', 'repeat-failure')
    const fx = D.makeSources(path.join(dir, 'sources'), { kind, withPhysics: !flag('no-physics') })
    const built = Cap.buildCapture(fx.opts)
    if (!built.ok) { out(`capture refused: ${built.code}: ${built.reason}`); return 1 }
    const store = Cap.openStore(path.join(dir, 'captures'), { create: true })
    const saved = store.save(built)
    if (!saved.ok) { out(`save refused: ${saved.code}: ${saved.reason}`); return 2 }
    out(`captured ${saved.id}: ${saved.bytes} bytes, redacted ${built.header.redaction.dropped} value(s) and replaced ${built.header.redaction.replaced}; ${built.header.truncated.length} cut(s)`)
    const rep = await Sc.reproduce(store.load(saved.id), { repeats: int('repeats', 5), seed0: int('seed', 1), doMinimize: flag('minimize'), needed: Number(opt('needed', 1)) })
    out(render(rep))
    if (opt('json')) fs.writeFileSync(opt('json'), JSON.stringify(rep, null, 1))
    if (!keep) { try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* the OS cleans its temp folder */ } } else out(`kept ${dir}`)
    return rep.verdict === 'reproduced' ? 0 : 1
  }
  if (cmd === 'capture') {
    const sources = {
      stepsFile: opt('steps'), traceFile: opt('trace'), flagsFile: opt('flags'), snapshot: opt('snapshot'), results: fileJson('results'), memoryFile: opt('memory'),
      checkpointManifest: opt('checkpoint-manifest'), stateDir: opt('state-dir'), stepList: fileJson('step-list'),
    }
    const built = Cap.buildCapture({ symptom: jsonArg(opt('symptom')), at: opt('at') ? int('at') : undefined, sources, evaluator: fileJson('evaluator'), commit: opt('commit') })
    if (!built.ok) { out(`refused: ${built.code}: ${built.reason}`); return 2 }
    const saved = Cap.openStore(rootDir, { create: true }).save(built)
    if (!saved.ok) { out(`refused: ${saved.code}: ${saved.reason}`); return 2 }
    out(JSON.stringify({ id: saved.id, dir: saved.dir, bytes: saved.bytes, duplicate: !!saved.duplicate, evicted: saved.evicted, redaction: built.header.redaction, truncated: built.header.truncated, gaps: built.header.gaps }, null, 1))
    return 0
  }
  const store = Cap.openStore(rootDir, { create: false })
  if (cmd === 'list') { const l = store.list(); if (!l.ok) { out(l.reason); return 2 } for (const c of l.captures) out(`${c.id}  ${c.createdAt}  ${c.bytes} bytes  ${JSON.stringify(c.symptom)}`); if (l.leftovers.length) out(`leftovers: ${l.leftovers.join(', ')} (cleanup removes them)`); if (l.unknown.length) out(`not ours, untouched: ${l.unknown.join(', ')}`); out(`${l.captures.length} capture(s) in ${store.root}`); return 0 }
  if (cmd === 'show' || cmd === 'verify') {
    const l = store.load(argv[1]); if (!l.ok) { out(`${l.code}: ${l.reason}`); return 2 }
    if (cmd === 'verify') { out(`${l.id}: both files match their hashes and the evaluator canary is absent from the player half`); return 0 }
    out(JSON.stringify({ header: l.header, player: l.player }, null, 1)); out('(oracle.json is evaluator-only and is not printed)'); return 0
  }
  if (cmd === 'run') {
    const l = store.load(argv[1]); if (!l.ok) { out(`${l.code}: ${l.reason}`); return 2 }
    const rep = await Sc.reproduce(l, { repeats: int('repeats', 5), seed0: int('seed', 1), doMinimize: flag('minimize'), controls: !flag('no-controls'), needed: Number(opt('needed', 1)) })
    out(render(rep)); if (opt('json')) fs.writeFileSync(opt('json'), JSON.stringify(rep, null, 1))
    return rep.verdict === 'reproduced' ? 0 : 1
  }
  if (cmd === 'remove') { const r = store.remove(argv[1]); out(r.ok ? `removed ${r.removed}` : `${r.code}: ${r.reason}`); return r.ok ? 0 : 2 }
  if (cmd === 'cleanup') { const r = store.cleanup({ dryRun: flag('dry-run') }); out(r.ok ? JSON.stringify(r) : `${r.code}: ${r.reason}`); return r.ok ? 0 : 2 }
  if (cmd === 'purge') { const r = store.purge({ confirm: opt('confirm') }); out(r.ok ? JSON.stringify(r) : `${r.code}: ${r.reason}`); return r.ok ? 0 : 2 }
  out(fs.readFileSync(__filename, 'utf8').split('\n').slice(1, 11).map((l) => l.replace(/^\/\/ ?/, '')).join('\n'))
  return cmd ? 2 : 0
}
main().then((c) => { process.exitCode = c }, (e) => { console.error(e && e.stack || e); process.exitCode = 2 })
