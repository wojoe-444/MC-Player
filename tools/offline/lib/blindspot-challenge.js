// Benchmark blind spots, part 2 of 3 (issue #469, roadmap #439 R5): CHALLENGES. A blind spot found by the scan (blindspot-scan.js) becomes a versioned, quarantined
// regression challenge: a scenario for the bot's real step picker (tools/offline/lib/replay-sim.js), a check read from the evaluator's ledger (the #466 oracle), a short and a
// campaign horizon, and controls. A challenge is trusted only after CALIBRATION shows, on every development seed, that its positive controls (variants known to be bad) fail it
// and its negative controls (variants known to be good) pass it; anything else keeps it in quarantine with the reason. An independent review is then required before it is
// called reviewed, and even a reviewed challenge changes no verdict: adopting it into scoring is a separate, reviewed change to tools/offline/lib/score.js. Nothing here
// imports or edits the scoring code.
//
// Calibration also tests the scan's reasons by ABLATION of the test conditions (not of the bot's decisions; choosing among decisions is #467): the campaign is replayed with
// one difference from the short test removed at a time (its horizon cut to the test's, its restarts dropped). A reason is "necessary" when the failure disappears without it.
//
// Held-out seeds stay out: calibration seeds must be development worlds (tools/offline/worlds.js DEV); an acceptance world id or seed is refused.
'use strict'
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const O = require('./replay-oracle')
const Sim = require('./replay-sim')
const F = require('./campaign-fs')
const Lock = require('./campaign-lock')

const SCHEMA = 'mc-blindspot-challenge'
const SCHEMA_V = 1
const GENERATOR_VERSION = '1.0.0'
const MIN = 60000, HOUR = 60 * MIN
const LIMITS = Object.freeze({ maxHorizonMs: 48 * HOUR, minSeeds: 3, maxSeeds: 10, maxControls: 4, maxFileBytes: 256 * 1024, maxChallenges: 64, maxCalibrations: 12 })
const STATUS = Object.freeze(['quarantined', 'calibrated', 'reviewed'])
const ID_RE = /^bc-[0-9a-f]{12}$/
const NAME = /^[a-z][a-z0-9-]{0,39}$/
const WHO = /^[A-Za-z0-9][A-Za-z0-9._ -]{1,39}$/
const ROOT = path.join(__dirname, '..', '..', '..')
// the production files a calibration runs (the picker and the layers it consults) plus the harness: their hash says which code a calibration speaks for
const CODE_FILES = ['brain/autopilot/goals.js', 'brain/autopilot/retries.js', 'brain/autopilot/retry.js', 'brain/autopilot/commit.js', 'brain/autopilot/missions.js', 'brain/autopilot/mission.js',
  'brain/autopilot/skills.js', 'brain/autopilot/timber.js', 'brain/autopilot/projectsolo.js', 'brain/memory/brief.js', 'tools/offline/lib/replay-sim.js', 'tools/offline/lib/replay-oracle.js', 'tools/offline/lib/blindspot-challenge.js']

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex')
const canon = (o) => JSON.stringify(o, (k, v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map((x) => [x, v[x]])) : v))
const clone = (o) => JSON.parse(JSON.stringify(o))
const fail = (code, why) => { const e = new Error(why); e.code = code; return e }

function codeFingerprint(root = ROOT) {
  // line endings are normalised: a checkout with CRLF (core.autocrlf on Windows) must give the same fingerprint as one with LF
  const parts = CODE_FILES.map((f) => { try { return f + ':' + sha(fs.readFileSync(path.join(root, f), 'utf8').replace(/\r\n/g, '\n')) } catch { return f + ':missing' } })
  return sha(parts.join('\n')).slice(0, 16)
}

// ------------------------------------------------------------------ seeds: development worlds only
function resolveSeeds(ids) {
  const W = require('../worlds')
  if (!Array.isArray(ids) || ids.length < LIMITS.minSeeds || ids.length > LIMITS.maxSeeds) throw fail('bad-seeds', `give ${LIMITS.minSeeds} to ${LIMITS.maxSeeds} development world ids (dev-01 ... dev-10)`)
  let heldOut = new Set()
  try { heldOut = new Set(W.loadAcceptance().map((w) => w.seed)) } catch { /* the pinned file is checked by its own test; the id rule below still refuses acc-* */ }
  const out = []
  for (const id of ids) {
    if (typeof id !== 'string' || /^acc-/i.test(id)) throw fail('held-out', `${id} is a held-out acceptance world: never used to calibrate or tune`)
    const w = W.DEV.find((x) => x.id === id)
    if (!w) throw fail('bad-seeds', `${id} is not a development world (dev-01 ... dev-10)`)
    if (heldOut.has(w.seed)) throw fail('held-out', `${id}'s seed is in the acceptance set`)
    if (!out.some((x) => x.id === id)) out.push({ id, seed: w.seed })
  }
  if (out.length < LIMITS.minSeeds) throw fail('bad-seeds', `at least ${LIMITS.minSeeds} distinct development worlds`)
  return out
}

// ------------------------------------------------------------------ the closed vocabulary of a control's change to the scenario
//   retry: 'on' | 'off' | 'shadow'     the retry layer's switch (#445)
//   dropSteps: [ids]                  remove steps from the list (never the checked step)
//   succeed: [ids]                    the step's failure is taken out of the world's physics
function validatePatch(p, checkedStep, steps) {
  const e = []
  if (!p || typeof p !== 'object' || Array.isArray(p)) return ['a patch is an object']
  for (const k of Object.keys(p)) if (!['retry', 'dropSteps', 'succeed'].includes(k)) e.push(`unknown patch key ${k}`)
  if (p.retry !== undefined && !['on', 'off', 'shadow'].includes(p.retry)) e.push('retry must be on, off or shadow')
  for (const k of ['dropSteps', 'succeed']) {
    if (p[k] === undefined) continue
    if (!Array.isArray(p[k]) || !p[k].length || p[k].length > 8) { e.push(`${k} must list 1 to 8 steps`); continue }
    for (const id of p[k]) if (!steps.some((s) => s.id === id)) e.push(`${k}: ${id} is not a step of the scenario`)
  }
  if ((p.dropSteps || []).includes(checkedStep)) e.push('a control may not drop the checked step')
  if (!Object.keys(p).length) e.push('an empty patch is the candidate itself, not a control')
  return e
}
function applyPatch(scenario, p) {
  const s = clone(scenario)
  if (p.retry) s.config = { ...(s.config || {}), retry: p.retry }
  if (p.dropSteps) { s.steps = s.steps.filter((x) => !p.dropSteps.includes(x.id)); for (const id of p.dropSteps) delete s.physics[id] }
  if (p.succeed) for (const id of p.succeed) if (s.physics[id]) delete s.physics[id].fail
  return s
}

// ------------------------------------------------------------------ the check: the oracle's symptom, read after the settling time
// -> { present, onsetMs, observed }. onsetMs: when the threshold was first crossed (the moment a test running that long could have seen it), null when absent or unknown.
function measureSettled(check, ledger) {
  const rows = ledger.filter((r) => r.t >= (check.settleMs || 0))
  const m = O.measure(check.symptom, rows)
  return { present: m.present, onsetMs: m.present ? onsetOf(check.symptom, rows) : null, observed: m.observed }
}
function onsetOf(sym, rows) {
  if (sym.kind !== 'repeat-failure') return null
  const mine = rows.filter((r) => r.step === sym.step)
  let best = null
  for (let a = 0; a < mine.length; a++) {
    let n = 0
    for (let b = a; b < mine.length; b++) {
      if (mine[b].t - mine[a].t > sym.windowMs) break
      if (O.productive(mine[b], sym.progress) === true) break
      if (++n >= sym.minRuns) { if (best == null || mine[b].t < best) best = mine[b].t; break }
    }
  }
  return best
}

async function runOne(scenario, check, { seed, horizonMs, restartEveryMs = 0, maxSteps }) {
  const scn = { ...clone(scenario), horizonMs }
  const r = await Sim.play(scn, { seed, restartEveryMs, maxSteps: maxSteps || Math.max(4000, Math.ceil(horizonMs / MIN) * 40) })
  const note = r.notes.find((x) => x && 'reachedHorizon' in x) || {}
  return { seed, ...measureSettled(check, r.ledger), reachedHorizon: !!note.reachedHorizon, restarts: note.restarts || 0, runs: r.ledger.length, leaks: r.boundary.leaks.length }
}
const tally = (runs) => ({ present: runs.filter((r) => r.present).length, of: runs.length })
const brief = (r) => ({ seed: r.seed, present: r.present, onsetMs: r.onsetMs, runs: r.observed && r.observed.runs, reachedHorizon: r.reachedHorizon, restarts: r.restarts })

// ------------------------------------------------------------------ generate
// spec: { title, by, blindSpot (a scan result entry), scenario, check: { symptom, settleMs }, horizons: { shortMs, campaignMs }, restartEveryMs, controls: { positive[], negative[] },
//         seeds: ['dev-01', ...], features? }        -> the challenge (status quarantined), or throws with a code
function generate(spec, { codeFp = codeFingerprint(), now = Date.now } = {}) {
  const e = []
  const bs = spec && spec.blindSpot
  if (!bs || typeof bs.id !== 'string' || !/^bs-[0-9a-f]{12}$/.test(bs.id) || typeof bs.commit !== 'string') e.push('blindSpot must be an entry of a scan result (bs-... id, commit)')
  const sv = O.validateSymptom(spec && spec.check && spec.check.symptom)
  if (!sv.ok) e.push('check.symptom: ' + sv.errors.join('; '))
  const settleMs = spec && spec.check && Number.isFinite(spec.check.settleMs) && spec.check.settleMs >= 0 ? spec.check.settleMs : 0
  const H = (spec && spec.horizons) || {}
  if (!(Number.isFinite(H.shortMs) && Number.isFinite(H.campaignMs) && H.shortMs >= MIN && H.shortMs < H.campaignMs && H.campaignMs <= LIMITS.maxHorizonMs)) e.push(`horizons: 1 minute <= shortMs < campaignMs <= ${LIMITS.maxHorizonMs / HOUR} h`)
  if (settleMs >= ((H && H.shortMs) || 0)) e.push('check.settleMs must end before the short horizon, or the short run checks nothing')
  const scn = spec && spec.scenario
  if (!scn || !scn.world || !Array.isArray(scn.steps) || !scn.steps.length || !scn.physics || typeof scn.physics !== 'object') e.push('scenario must be a replay-sim scenario (world, steps, physics)')
  const steps = (scn && Array.isArray(scn.steps)) ? scn.steps : []
  const checked = sv.ok ? sv.symptom.step : null
  if (sv.ok && checked && !steps.some((s) => s.id === checked)) e.push(`the checked step ${checked} is not in the scenario`)
  const restartEveryMs = spec && Number.isFinite(spec.restartEveryMs) && spec.restartEveryMs >= MIN ? spec.restartEveryMs : 0
  const controls = { positive: [], negative: [] }
  for (const side of ['positive', 'negative']) {
    const list = spec && spec.controls && spec.controls[side]
    if (!Array.isArray(list) || !list.length || list.length > LIMITS.maxControls) { e.push(`controls.${side}: 1 to ${LIMITS.maxControls}`); continue }
    for (const c of list) {
      if (!c || !NAME.test(c.name || '')) { e.push(`controls.${side}: each needs a short name`); continue }
      const pe = validatePatch(c.patch, checked, steps); if (pe.length) { e.push(`control ${c.name}: ${pe.join('; ')}`); continue }
      controls[side].push({ name: c.name, patch: clone(c.patch), why: String(c.why || '').slice(0, 200) })
    }
  }
  let seeds = null
  try { seeds = resolveSeeds(spec && spec.seeds) } catch (x) { if (x.code === 'held-out') throw x; e.push(x.message) }
  const by = spec && typeof spec.by === 'string' && WHO.test(spec.by) ? spec.by : null
  if (!by) e.push('by: who generated it (a short name), so a review can be independent of it')
  if (e.length) throw fail('bad-spec', e.join('\n'))
  const content = {
    scenario: clone(scn), check: { symptom: sv.symptom, settleMs }, horizons: { shortMs: H.shortMs, campaignMs: H.campaignMs }, restartEveryMs,
    controls, seeds: { partition: 'development', worlds: seeds.map((s) => s.id) },
  }
  const id = 'bc-' + sha(canon({ schema: SCHEMA, v: SCHEMA_V, generator: GENERATOR_VERSION, content })).slice(0, 12)
  return {
    schema: SCHEMA, schemaVersion: SCHEMA_V, generator: { name: 'tools/offline/blindspots.js', version: GENERATOR_VERSION }, id, lineage: bs.id, version: 1,
    title: String(spec.title || `${sv.symptom.kind} of ${checked || 'steps'} beyond the short horizon`).slice(0, 120),
    createdAt: new Date(now()).toISOString(), generatedBy: by,
    source: { blindSpot: bs.id, campaign: bs.campaign, commit: bs.commit, tests: (bs.tests || []).map((t) => t.id), reasons: (bs.reasons || []).map((r) => r.code), codeFingerprint: codeFp },
    ...content,
    scoring: { affectsVerdicts: false, adoption: 'a reviewed challenge may be proposed for the suite in a separate, independently reviewed change to tools/offline/lib/score.js; this tool never edits scoring' },
    status: 'quarantined', statusWhy: 'new: not calibrated yet', calibrations: [], reviews: [],
  }
}

// ------------------------------------------------------------------ calibrate
// The verdict on the controls, pure: every positive control shows the symptom in every seed, every negative in none.
function judgeControls(controls) {
  const problems = []
  for (const c of controls.positive) {
    if (c.present === 0) problems.push({ code: 'vacuous', why: `positive control ${c.name} passed the check in every seed: the check cannot tell a known-bad variant` })
    else if (c.present < c.of) problems.push({ code: 'unstable', why: `positive control ${c.name} failed the check in ${c.present} of ${c.of} seeds` })
  }
  for (const c of controls.negative) {
    if (c.present === c.of) problems.push({ code: 'oversensitive', why: `negative control ${c.name} failed the check in every seed: the check flags a known-good variant` })
    else if (c.present > 0) problems.push({ code: 'unstable', why: `negative control ${c.name} failed the check in ${c.present} of ${c.of} seeds` })
  }
  return problems
}

async function calibrate(ch, { seeds, by = 'calibrator', now = Date.now, codeFp = codeFingerprint() } = {}) {
  if (!ch || ch.schema !== SCHEMA || !ID_RE.test(ch.id)) throw fail('bad-challenge', 'not a challenge')
  const S = resolveSeeds(seeds || ch.seeds.worlds)
  const H = ch.horizons, rs = ch.restartEveryMs || 0
  const runAll = async (scenario, horizonMs, restartEveryMs) => { const out = []; for (const s of S) out.push(await runOne(scenario, ch.check, { seed: s.seed, horizonMs, restartEveryMs })); return out }
  const problems = []
  // the candidate itself: the short test's conditions and the campaign's
  const short = await runAll(ch.scenario, H.shortMs, 0)
  const campaign = await runAll(ch.scenario, H.campaignMs, rs)
  // ablations of the scan's reasons (test conditions only)
  // a reason is necessary when the failure, shown on every seed of the campaign, disappears on every seed without it; mixed is unknown (null), and so is every reason when
  // the campaign itself does not show the failure on every seed (nothing to explain)
  const attribution = [], shown = campaign.every((x) => x.present)
  const necessary = (r) => (!shown ? null : r.every((x) => !x.present) ? true : r.every((x) => x.present) ? false : null)
  if (ch.source.reasons.includes('horizon')) { const r = await runAll(ch.scenario, H.shortMs, rs); attribution.push({ reason: 'horizon', ablation: `the campaign cut to the short horizon (${H.shortMs / MIN} min)`, ...tally(r), necessary: necessary(r) }) }
  if (ch.source.reasons.includes('restarts') && rs) { const r = await runAll(ch.scenario, H.campaignMs, 0); attribution.push({ reason: 'restarts', ablation: 'the campaign without restarts', ...tally(r), necessary: necessary(r) }) }
  const controls = { positive: [], negative: [] }
  const all = [...short, ...campaign]
  for (const side of ['positive', 'negative']) for (const c of ch.controls[side]) {
    const r = await runAll(applyPatch(ch.scenario, c.patch), H.campaignMs, rs); all.push(...r)
    controls[side].push({ name: c.name, ...tally(r), perSeed: r.map(brief) })
  }
  const cut = all.filter((r) => !r.reachedHorizon).length
  if (cut) problems.push({ code: 'run-cut-short', why: `${cut} run(s) stopped at the step cap before the horizon: silence may only mean "too short"` })
  if (all.some((r) => r.leaks)) problems.push({ code: 'oracle-leak', why: 'evaluator ground truth reached the player side' })
  problems.push(...judgeControls(controls))
  const tc = tally(campaign), ts = tally(short)
  let blindSpot
  if (tc.present === tc.of && ts.present === 0) blindSpot = 'confirmed'
  else if (tc.present === 0) blindSpot = 'absent'
  else if (tc.present < tc.of || (ts.present > 0 && ts.present < ts.of)) blindSpot = 'unstable'
  else blindSpot = 'short-run-sees-it'
  if (blindSpot === 'absent' && codeFp === ch.source.codeFingerprint) problems.push({ code: 'not-reproduced', why: 'the campaign run of the code the challenge was generated from does not show the failure' })
  if (blindSpot === 'unstable') problems.push({ code: 'unstable', why: `the candidate showed the failure in ${tc.present} of ${tc.of} campaign seeds and ${ts.present} of ${ts.of} short seeds` })
  // a challenge whose control outcomes changed between calibrations of the same code and seeds is flaky: quarantined whatever this run says
  const sig = (cal) => canon({ p: cal.controls.positive.map((c) => [c.name, c.present]), n: cal.controls.negative.map((c) => [c.name, c.present]) })
  const cal0 = { controls }
  const flaky = (ch.calibrations || []).some((c) => c.codeFingerprint === codeFp && canon(c.seeds) === canon(S.map((s) => s.id)) && sig(c) !== sig(cal0))
  if (flaky) problems.push({ code: 'flaky-history', why: 'an earlier calibration of the same code and seeds gave different control outcomes' })
  const at = new Date(now()).toISOString()
  const calibration = {
    id: 'cal-' + sha(canon({ ch: ch.id, at, codeFp, seeds: S })).slice(0, 10), at, by: String(by).slice(0, 40), codeFingerprint: codeFp, generatorVersion: GENERATOR_VERSION, seeds: S.map((s) => s.id),
    candidate: { short: { ...ts, perSeed: short.map(brief) }, campaign: { ...tc, perSeed: campaign.map(brief) } }, blindSpot, attribution, controls,
    verdict: problems.length ? problems[0].code : 'calibrated', problems,
  }
  const next = clone(ch)
  next.calibrations = [...(ch.calibrations || []), calibration].slice(-LIMITS.maxCalibrations)
  if (problems.length) { next.status = 'quarantined'; next.statusWhy = problems.map((p) => p.code).join(', ') }
  else { next.status = 'calibrated'; next.statusWhy = `calibrated ${at} on ${S.length} development seeds; awaiting an independent review` }
  next.reviews = ch.reviews || []
  return { challenge: next, calibration }
}

// ------------------------------------------------------------------ review: someone other than the generator and the calibrator looks at the latest calibration
function review(ch, { reviewer, verdict, notes = '', now = Date.now } = {}) {
  if (!ch || ch.schema !== SCHEMA) throw fail('bad-challenge', 'not a challenge')
  if (typeof reviewer !== 'string' || !WHO.test(reviewer)) throw fail('bad-review', 'reviewer: a short name')
  if (!['accept', 'reject'].includes(verdict)) throw fail('bad-review', 'verdict: accept or reject')
  const last = (ch.calibrations || [])[ch.calibrations.length - 1]
  if (ch.status !== 'calibrated' || !last || last.verdict !== 'calibrated') throw fail('not-calibrated', 'only a calibrated challenge can be reviewed; this one is ' + ch.status)
  const same = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase()
  if (same(reviewer, ch.generatedBy) || same(reviewer, last.by)) throw fail('not-independent', `the reviewer must be neither the generator (${ch.generatedBy}) nor the calibrator (${last.by})`)
  const next = clone(ch)
  next.reviews = [...(ch.reviews || []), { at: new Date(now()).toISOString(), reviewer, verdict, calibration: last.id, codeFingerprint: last.codeFingerprint, notes: String(notes).slice(0, 400) }]
  if (verdict === 'accept') { next.status = 'reviewed'; next.statusWhy = `accepted by ${reviewer}; still informational: it changes no verdict until a reviewed scoring change adopts it` }
  else { next.status = 'quarantined'; next.statusWhy = `rejected in review by ${reviewer}${notes ? ': ' + String(notes).slice(0, 120) : ''}` }
  return next
}

// ------------------------------------------------------------------ the store: <root>/{quarantined,calibrated,reviewed}/<id>.json, a marker, one writer at a time
// A consumer that reads only reviewed/ can never pick up a quarantined challenge. A save writes the new file first, then removes the copy under the old status (save, then evict).
const MARK = 'mc-blindspot-challenges'
const defaultRoot = (bedDir) => path.join(bedDir, 'blindspots')
function openStore(root, { create = false } = {}) {
  const abs = path.resolve(String(root))
  const markFile = path.join(abs, '.mc-blindspot-challenges.json')
  if (F.isLivePath(abs)) throw fail('live-path', 'the challenge store may not live inside a live game or bot folder')
  let st = null
  try { st = fs.lstatSync(abs) } catch { /* new */ }
  if (st && (st.isSymbolicLink() || !st.isDirectory())) throw fail('unsafe-root', 'the store root is a link or not a folder')
  if (!st) { if (!create) throw fail('no-store', 'no challenge store at ' + abs); fs.mkdirSync(abs, { recursive: true }) }
  const m = F.readJson(markFile)
  if (!m || m.marker !== MARK) {
    if (fs.readdirSync(abs).length) throw fail('not-ours', 'the folder is not empty and is not a challenge store; nothing was touched')
    if (!create) throw fail('no-store', 'no challenge store at ' + abs)
    F.atomicWriteJson(markFile, { marker: MARK, v: SCHEMA_V, createdAt: new Date().toISOString() })
  }
  const fileOf = (status, id) => path.join(abs, status, id + '.json')
  function find(id) {
    if (!ID_RE.test(id)) return null
    for (const s of STATUS) { const f = fileOf(s, id); try { const l = fs.lstatSync(f); if (l.isFile() && !l.isSymbolicLink() && l.size <= LIMITS.maxFileBytes) return { status: s, file: f } } catch { /* not here */ } }
    return null
  }
  function load(id) {
    const h = find(id); if (!h) return null
    const ch = F.readJson(h.file)
    if (!ch || ch.schema !== SCHEMA || ch.id !== id || ch.status !== h.status) return null
    return ch
  }
  function list() {
    const out = []
    for (const s of STATUS) { let names = []; try { names = fs.readdirSync(path.join(abs, s)) } catch { continue } for (const n of names.sort()) { const id = n.replace(/\.json$/, ''); const ch = ID_RE.test(id) ? load(id) : null; if (ch) out.push({ id, status: s, version: ch.version, lineage: ch.lineage, title: ch.title, statusWhy: ch.statusWhy, calibrations: ch.calibrations.length, reviews: ch.reviews.length }) } }
    return out
  }
  function save(ch) {
    if (!ch || ch.schema !== SCHEMA || !ID_RE.test(ch.id) || !STATUS.includes(ch.status)) throw fail('bad-challenge', 'not a challenge')
    const body = JSON.stringify(ch, null, 1)
    if (Buffer.byteLength(body) > LIMITS.maxFileBytes) throw fail('too-big', `a challenge is at most ${LIMITS.maxFileBytes} bytes`)
    const g = Lock.acquire(path.join(abs, '.store.lock'), { purpose: 'blindspot challenge store', waitMs: 3000 })
    if (!g.ok) throw fail('locked', 'another writer holds the challenge store')
    try {
      const prev = find(ch.id)
      if (!prev && list().length >= LIMITS.maxChallenges) throw fail('store-full', `the store holds ${LIMITS.maxChallenges} challenges; nothing is evicted automatically`)
      if (!prev) { const same = list().filter((x) => x.lineage === ch.lineage); if (same.length) ch.version = Math.max(...same.map((x) => x.version)) + 1 }
      F.atomicWriteJson(fileOf(ch.status, ch.id), ch)
      if (prev && prev.status !== ch.status) try { fs.unlinkSync(prev.file) } catch { /* gone */ }
      return { status: ch.status, file: fileOf(ch.status, ch.id), version: ch.version }
    } finally { g.release() }
  }
  return { root: abs, find, load, list, save }
}

module.exports = { SCHEMA, SCHEMA_V, GENERATOR_VERSION, LIMITS, STATUS, ID_RE, CODE_FILES, codeFingerprint, resolveSeeds, validatePatch, applyPatch, measureSettled, onsetOf, runOne, judgeControls, generate, calibrate, review, openStore, defaultRoot }
