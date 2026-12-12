#!/usr/bin/env node
// The matched experience experiment (issue #453): does the SAME frozen build behave differently when it keeps what it lived (retained) than when it starts from a first life (reset),
// from the same checkpoint of the same world with the same bag? Opt-in and offline. See docs/EXPERIENCE-EXPERIMENT.md.
//
//   node tools/offline/experience.js route [--modules DIR]                  train and run one disposable development pair on the default guarded bed
//   node tools/offline/experience.js design                                   the four probes, their primary measures and what each is expected to show
//   node tools/offline/experience.js plan --out DIR --source NAME[:SEQ],NAME2 --build-dir CODEDIR --commit SHA40 [--store DIR] [--bot ozo] [--probes a,b] [--repeats 3] [--placebo 1] [--seed 1]
//                                         [--exposure "route-revisit=route:a>b|route:c>d;depleted-site=site:x"] [--fresh-state DIR] [--require-trained-on-frozen]
//                                                                             declare the experiment BEFORE any arm runs (reads the sources, never writes to them)
//   node tools/offline/experience.js fork --out DIR                           make and audit every pair's forks; run nothing
//   node tools/offline/experience.js audit --out DIR                          re-check every fork on disk: nothing learned in a reset arm, same world bytes, same bag
//   node tools/offline/experience.js run --out DIR --executor synthetic[:positive|null|negative] | external --exec CMD [--exec-arg A]... [--timeout-min 20] [--rerun] [--only PAIRID,...] [--keep-worlds]
//   node tools/offline/experience.js report --out DIR [--json FILE] [--md FILE]
//   node tools/offline/experience.js demo [--effect positive|null|negative] [--sources 6] [--repeats 2] [--placebo 1] [--keep DIR]      the whole pipeline on SYNTHETIC temp fixtures only
// --dir-bed PATH moves the bed folder (default ~/.mc-player-offline; the default --store is <bed>/campaigns). Exit codes: 0 done, 1 a validity check failed, 2 refused or could not run.
// No Minecraft, server or live data is touched unless route or an external executor does it: that executor runs under the bed's guard and lock, and yields to them.
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const D = require('./lib/experience-design')
const R = require('./lib/experience-run')
const St = require('./lib/store')

const argv = process.argv.slice(2), cmd = argv[0]
const opt = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 && argv[i + 1] != null && !argv[i + 1].startsWith('--') ? argv[i + 1] : d }
const all = (k) => argv.reduce((a, v, i) => v === '--' + k && argv[i + 1] != null ? [...a, argv[i + 1]] : a, [])
const flag = (k) => argv.includes('--' + k)
const int = (k, d) => { const v = opt(k); if (v == null) return d; const n = Number(v); if (!Number.isSafeInteger(n)) throw new Error(`--${k} must be an integer`); return n }
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a)
const bedDir = path.resolve(opt('dir-bed', St.defaultDir()))

function parseSources(text) { return String(text || '').split(',').filter(Boolean).map(s => { const [name, seq] = s.split(':'); return { name, seq: seq == null ? null : Number(seq) } }) }
function parseExposure(text) {
  const out = {}
  for (const part of String(text || '').split(';').filter(Boolean)) { const [id, keys] = part.split('='); if (!D.probe(id)) throw new Error(`--exposure: unknown probe ${id}`); out[id] = String(keys || '').split('|').filter(Boolean) }
  return out
}
function pickExecutor() {
  const spec = opt('executor', ''), [kind, effect] = spec.split(':')
  if (kind === 'synthetic') return require('./lib/experience-synth').syntheticExecutor({ effect: effect || 'positive' })
  if (kind === 'external') {
    if (!opt('exec')) throw new Error('--executor external needs --exec COMMAND (it receives EXPERIENCE_ARM_SPEC and writes EXPERIENCE_ARM_RESULT; docs/EXPERIENCE-EXPERIMENT.md)')
    return R.externalExecutor({ cmd: opt('exec'), args: all('exec-arg'), timeoutMs: int('timeout-min', 20) * 60 * 1000 })
  }
  throw new Error('--executor must be synthetic[:positive|null|negative] or external')
}

function printReport(rep) {
  const executors = rep.validity.executors
  log('Executors: ' + (executors.join(', ') || 'none'))
  if (executors.some(x => /synthetic/i.test(x))) log('SYNTHETIC data. No gameplay conclusions.')
  const bad = executors.length > 1 || executors.includes('unknown') || !rep.validity.planIntact || !rep.validity.frozenBuild.ok || !rep.validity.sourcesUnmodified.ok || !rep.validity.forkAudits.ok || rep.probes.some(p => p.invalid.length)
  for (const p of rep.probes) {
    const m = p.measures.find(x => x.role === 'primary')
    log(`${p.id}: ${p.complete}/${p.planned} pairs, ${p.usableClusters}/${p.clusters} clusters; primary ${m.name}: ${m.verdict} (${m.why})`)
  }
  log(`validity: plan ${rep.validity.planIntact ? 'ok' : 'FAIL'}, build ${rep.validity.frozenBuild.ok ? 'ok' : 'FAIL'}, sources ${rep.validity.sourcesUnmodified.ok ? 'unmodified' : 'MODIFIED'}, fork audits ${rep.validity.forkAudits.ok ? 'ok' : 'FAIL'}; ${rep.incomplete.length} pair(s) missing, excluded or invalid`)
  return bad ? 1 : 0
}

async function demo() {
  const S = require('./lib/experience-synth')
  const keep = opt('keep'), base = keep ? path.resolve(keep) : fs.mkdtempSync(path.join(os.tmpdir(), 'mc-experience-demo-'))
  if (keep && fs.existsSync(base) && fs.readdirSync(base).length) throw new Error(`${base} is not empty`)
  fs.mkdirSync(base, { recursive: true })
  try {
    const sources = int('sources', 8), commit = 'a'.repeat(40), build = S.makeCode(path.join(base, 'code', commit), { tag: 'demo' }), h = S.makeStore(path.join(base, 'bed'))
    log(`SYNTHETIC demo in ${base}: ${sources} tiny campaigns, effect "${opt('effect', 'positive')}". Nothing here says anything about the bot.`)
    const src = []
    for (let i = 1; i <= sources; i++) src.push(S.makeSource(h, path.join(base, 'bed'), { name: 'camp-' + i, seed: 1000 + i, commit }))
    const exp = path.join(base, 'experiment')
    R.createPlan({ expDir: exp, storeRoot: h.root, sources: src.map(s => ({ name: s.name, seq: s.seq })), buildDir: build, commit, repeats: int('repeats', 2), placebo: int('placebo', 1), seed: int('seed', 7), minFreeBytes: 0,
      exposure: { 'route-revisit': ['route'], 'depleted-site': ['mine-west'], 'false-belief': ['bridge-over-river'], 'terrain-transfer': ['routes'] } })
    const res = await R.run(exp, { executor: S.syntheticExecutor({ effect: opt('effect', 'positive') }), log })
    log(`run: ${res.status}, ${res.ran} arm(s) played, integrity ${res.integrity ? 'ok' : 'FAILED'}`)
    const rep = R.analyze(exp), md = R.renderMarkdown(rep)
    fs.writeFileSync(path.join(exp, 'report.json'), JSON.stringify(rep, null, 1)); fs.writeFileSync(path.join(exp, 'report.md'), md)
    const code = printReport(rep)
    if (keep) log(`report: ${path.join(exp, 'report.md')}`)
    else console.log('\n' + md)
    return code
  } finally { if (!keep) fs.rmSync(base, { recursive: true, force: true }) }
}

async function main() {
  if (cmd === 'route') return printReport(await require('./lib/experience-route').smoke({ modules: opt('modules'), log }))
  if (cmd === 'design') {
    for (const p of D.PROBES) console.log(`${p.id}: ${p.title}\n  question: ${p.question}\n  exposure: ${p.exposure}\n  stage: ${JSON.stringify(p.stage)}\n  expected: ${p.expected}; primary: ${p.primary}; secondary: ${p.secondary.join(', ')}; limit ${p.limitSeconds} s\n  why: ${p.why}\n`)
    console.log(`measures: ${Object.entries(D.MEASURES).map(([k, v]) => `${k} (${v.direction} is better)`).join('; ')}`)
    return 0
  }
  if (cmd === 'plan') {
    const plan = R.createPlan({ expDir: opt('out'), storeRoot: opt('store', path.join(bedDir, 'campaigns')), sources: parseSources(opt('source')), buildDir: opt('build-dir'), commit: opt('commit'), bot: opt('bot', 'ozo'),
      probes: String(opt('probes', '')).split(',').filter(Boolean), repeats: int('repeats', 3), placebo: int('placebo', 0), seed: int('seed', 1), exposure: parseExposure(opt('exposure')), freshStateDir: opt('fresh-state'),
      requireTrainedOnFrozen: flag('require-trained-on-frozen'), maxBytes: opt('max-bytes') ? int('max-bytes') : undefined, minFreeBytes: opt('min-free-mb') ? int('min-free-mb') * 1048576 : undefined })
    log(`plan ${plan.planHash.slice(0, 12)}: ${plan.sources.length} source(s) x ${plan.probes.length} probe(s) x ${plan.repeats} repeat(s) + ${plan.placebo} placebo = ${plan.pairs.length} pair(s); frozen build ${plan.build.commit.slice(0, 12)}`)
    for (const s of plan.sources) log(`  source ${s.name} checkpoint ${s.seq}: trained on the frozen build? ${s.trainedOnFrozenBuild === null ? 'unknown' : s.trainedOnFrozenBuild}`)
    return 0
  }
  if (cmd === 'fork' || cmd === 'run') {
    const out = opt('out'), plan = R.loadPlan(out)
    if (cmd === 'run' && plan.pairs.length && !opt('executor')) throw new Error('--executor is required')
    const r = await R.run(out, { executor: cmd === 'fork' ? { name: 'none', needsGuard: false } : pickExecutor(), forksOnly: cmd === 'fork', rerun: flag('rerun'), only: opt('only') ? opt('only').split(',') : null, keepWorlds: cmd === 'fork' || flag('keep-worlds'), log })
    if (r.status === 'refused') { log('refused: ' + r.reason); return 2 }
    log(`${r.status}${r.suspended ? ' (' + r.suspended + ')' : ''}: ${r.ran} arm(s) played, ${r.skipped} pair(s) already done, ${r.forkFailures.length} fork failure(s), integrity ${r.integrity ? 'ok' : 'FAILED'}`)
    for (const f of r.forkFailures) log(`  ${f.pairId}: ${f.reason}`)
    return r.integrity && !r.forkFailures.length ? 0 : r.status === 'suspended' ? 0 : 1
  }
  if (cmd === 'audit') {
    const rows = R.auditAll(opt('out'))
    for (const r of rows) log(`${r.pairId}: ${!r.forked ? 'no fork yet' : r.ok ? `ok (${r.pending.length} arm(s) not yet played)` : 'FAILED: ' + r.failed.join('; ')}`)
    return rows.every(r => !r.forked || r.ok) ? 0 : 1
  }
  if (cmd === 'report') {
    const out = opt('out'), rep = R.analyze(out), md = R.renderMarkdown(rep)
    fs.writeFileSync(opt('json', path.join(out, 'report.json')), JSON.stringify(rep, null, 1)); fs.writeFileSync(opt('md', path.join(out, 'report.md')), md)
    return printReport(rep)
  }
  if (cmd === 'demo') return demo()
  console.log(fs.readFileSync(__filename, 'utf8').split('\n').filter(l => l.startsWith('//')).map(l => l.slice(3)).join('\n'))
  return cmd ? 2 : 0
}

main().then(c => process.exit(c), e => { console.error('experience: ' + (e && e.message || e)); process.exit(2) })
