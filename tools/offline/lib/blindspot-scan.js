// Benchmark blind spots, part 1 of 3 (issue #469, roadmap #439 R5): the SCAN. It compares what the short tests predicted for a commit with what a longer campaign of the
// same commit then showed, and names every campaign failure that the short tests covered and passed (a blind spot), with the likely reasons.
// Pure: no files, no clock, no processes. Records are plain JSON (shapes below); `fromRuns` turns simulator runs into them.
//
//   short test   { id, version, commit, partition, horizonMs, restarts, features[], covers[{ step?, symptom? }], pass, source? }
//                One short check of one commit: what it covered (a step and/or a symptom kind), how long it looked, and whether it passed.
//   campaign     { id, commit, partition, horizonMs, restarts, features[], failures[{ symptom, onsetMs, seen: { present, of }, observed? }] }
//                One longer run of the same commit: the failures an evaluator saw (symptoms in the replay oracle's vocabulary, tools/offline/lib/replay-oracle.js),
//                and when each became visible (onsetMs: the moment the threshold was crossed, the median over the seeds that showed it).
//
// A blind spot is a HYPOTHESIS: the reasons are what differs between the test and the campaign (horizon, restarts, world features), not proven causes. The
// challenge calibration (blindspot-challenge.js) tests them by ablation before anything is believed.
//
// Held-out data stays out: a record from the acceptance partition (#440, tools/offline/worlds.js) is never mined for blind spots or challenges; it is listed as excluded.
'use strict'
const crypto = require('crypto')
const O = require('./replay-oracle')

const SCHEMA_V = 1
const HELD_OUT = new Set(['acceptance', 'held-out', 'heldout', 'holdout'])
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/
const FEATURE = /^[a-z][a-z0-9-]{0,39}$/
const hash = (o) => crypto.createHash('sha256').update(JSON.stringify(o)).digest('hex')
const MIN = 60000
const fmtMin = (ms) => (ms == null ? '?' : `${Math.round(ms / MIN)} min`)

// -> { ok, errors, record } ; the cleaned record keeps only declared fields
function validateShortTest(raw) {
  const e = [], r = {}
  if (!raw || typeof raw !== 'object') return { ok: false, errors: ['not an object'], record: null }
  if (typeof raw.id === 'string' && ID.test(raw.id)) r.id = raw.id; else e.push('id must be a short id')
  r.version = typeof raw.version === 'string' && ID.test(raw.version) ? raw.version : 'unversioned'
  if (typeof raw.commit === 'string' && /^[0-9a-f]{7,40}$/i.test(raw.commit)) r.commit = raw.commit.toLowerCase(); else e.push('commit must be a hex sha')
  r.partition = typeof raw.partition === 'string' ? raw.partition : 'development'
  if (Number.isFinite(raw.horizonMs) && raw.horizonMs > 0) r.horizonMs = raw.horizonMs; else e.push('horizonMs must be positive')
  r.restarts = Number.isInteger(raw.restarts) && raw.restarts >= 0 ? raw.restarts : 0
  r.features = features(raw.features, e)
  if (Array.isArray(raw.covers) && raw.covers.length && raw.covers.length <= 16) {
    r.covers = []
    for (const c of raw.covers) {
      const cv = {}
      if (c && typeof c.step === 'string' && O.STEP_ID.test(c.step)) cv.step = c.step
      if (c && typeof c.symptom === 'string' && O.KINDS[c.symptom]) cv.symptom = c.symptom
      if (!cv.step && !cv.symptom) { e.push('each covers entry needs a step or a symptom kind'); continue }
      r.covers.push(cv)
    }
  } else e.push('covers must list 1 to 16 entries')
  if (typeof raw.pass === 'boolean') r.pass = raw.pass; else e.push('pass must be true or false')
  if (typeof raw.source === 'string') r.source = raw.source.slice(0, 200)
  return { ok: !e.length, errors: e, record: e.length ? null : r }
}

function validateCampaign(raw) {
  const e = [], r = {}
  if (!raw || typeof raw !== 'object') return { ok: false, errors: ['not an object'], record: null }
  if (typeof raw.id === 'string' && ID.test(raw.id)) r.id = raw.id; else e.push('id must be a short id')
  if (typeof raw.commit === 'string' && /^[0-9a-f]{7,40}$/i.test(raw.commit)) r.commit = raw.commit.toLowerCase(); else e.push('commit must be a hex sha')
  r.partition = typeof raw.partition === 'string' ? raw.partition : 'development'
  if (Number.isFinite(raw.horizonMs) && raw.horizonMs > 0) r.horizonMs = raw.horizonMs; else e.push('horizonMs must be positive')
  r.restarts = Number.isInteger(raw.restarts) && raw.restarts >= 0 ? raw.restarts : 0
  r.features = features(raw.features, e)
  r.failures = []
  if (!Array.isArray(raw.failures) || raw.failures.length > 32) e.push('failures must be a list of at most 32')
  else for (const f of raw.failures) {
    const sv = O.validateSymptom(f && f.symptom)
    if (!sv.ok) { e.push('failure symptom: ' + sv.errors.join('; ')); continue }
    const seen = f.seen && Number.isInteger(f.seen.present) && Number.isInteger(f.seen.of) && f.seen.of > 0 && f.seen.present >= 0 && f.seen.present <= f.seen.of ? { present: f.seen.present, of: f.seen.of } : null
    if (!seen) { e.push('failure seen must be { present, of } seed counts'); continue }
    if (seen.present === 0) continue                                      // not seen in any seed: not a failure of this campaign
    r.failures.push({ symptom: sv.symptom, onsetMs: Number.isFinite(f.onsetMs) ? f.onsetMs : null, seen, ...(f.observed ? { observed: f.observed } : {}) })
  }
  return { ok: !e.length, errors: e, record: e.length ? null : r }
}
function features(v, e) {
  if (v == null) return []
  if (!Array.isArray(v) || v.length > 32 || !v.every((x) => typeof x === 'string' && FEATURE.test(x))) { e.push('features must be up to 32 short lowercase names'); return [] }
  return [...new Set(v)].sort()
}

const covers = (t, sym) => t.covers.some((c) => (!c.symptom || c.symptom === sym.kind) && (!c.step || c.step === sym.step || (sym.steps || []).includes(c.step) || c.step === sym.goal))

// -> { schema, blindSpots[], caught[], uncovered[], excluded[], invalid[] }
//   blindSpots  a campaign failure that every covering short test of the same commit passed
//   caught      a campaign failure that a covering short test of the same commit failed (the suite saw it)
//   uncovered   a campaign failure no short test of that commit covers (a coverage gap, not a blind spot of a test)
function scan(shortTests, campaigns) {
  const out = { schema: SCHEMA_V, blindSpots: [], caught: [], uncovered: [], excluded: [], invalid: [] }
  const tests = []
  for (const raw of shortTests || []) {
    const v = validateShortTest(raw)
    if (!v.ok) { out.invalid.push({ kind: 'short-test', id: raw && raw.id, errors: v.errors }); continue }
    if (HELD_OUT.has(v.record.partition)) { out.excluded.push({ kind: 'short-test', id: v.record.id, why: `partition ${v.record.partition} is held out: never mined for challenges` }); continue }
    tests.push(v.record)
  }
  for (const raw of campaigns || []) {
    const v = validateCampaign(raw)
    if (!v.ok) { out.invalid.push({ kind: 'campaign', id: raw && raw.id, errors: v.errors }); continue }
    const c = v.record
    if (HELD_OUT.has(c.partition)) { out.excluded.push({ kind: 'campaign', id: c.id, why: `partition ${c.partition} is held out: never mined for challenges` }); continue }
    for (const f of c.failures) {
      const mine = tests.filter((t) => t.commit === c.commit && covers(t, f.symptom))
      const ref = { campaign: c.id, commit: c.commit, symptom: f.symptom, onsetMs: f.onsetMs, seen: f.seen }
      if (!mine.length) {
        const elsewhere = tests.filter((t) => covers(t, f.symptom)).map((t) => `${t.id}@${t.commit.slice(0, 8)}`)
        out.uncovered.push({ ...ref, why: elsewhere.length ? `only tests of other commits cover it (${elsewhere.join(', ')}); they say nothing about ${c.commit.slice(0, 8)}` : 'no short test covers this step or symptom' })
        continue
      }
      const failed = mine.filter((t) => !t.pass)
      if (failed.length) { out.caught.push({ ...ref, by: failed.map((t) => t.id) }); continue }
      out.blindSpots.push({ id: 'bs-' + hash({ c: c.commit, k: c.id, s: f.symptom }).slice(0, 12), ...ref, tests: mine.map((t) => ({ id: t.id, version: t.version, horizonMs: t.horizonMs, restarts: t.restarts, source: t.source })), reasons: reasons(c, f, mine) })
    }
  }
  return out
}

// what differs between the passing tests and the campaign where the failure showed: each is a hypothesis for the calibration's ablation to test
function reasons(c, f, tests) {
  const r = []
  const longest = Math.max(...tests.map((t) => t.horizonMs))
  if (f.onsetMs != null && f.onsetMs > longest) r.push({ code: 'horizon', why: `the failure became visible at ${fmtMin(f.onsetMs)}; the longest covering test stops at ${fmtMin(longest)}` })
  else if (c.horizonMs > longest && f.onsetMs == null) r.push({ code: 'horizon', why: `the campaign ran ${fmtMin(c.horizonMs)}, the tests at most ${fmtMin(longest)}; when the failure began is unknown` })
  if (c.restarts > 0 && tests.every((t) => t.restarts === 0)) r.push({ code: 'restarts', why: `the campaign restarted the brain ${c.restarts} times; no covering test restarts it` })
  const missing = c.features.filter((x) => !tests.some((t) => t.features.includes(x)))
  if (missing.length) r.push({ code: 'world', why: `the campaign world has ${missing.join(', ')}; no covering test does`, missing })
  if (f.seen.present < f.seen.of) r.push({ code: 'seeds', why: `the failure showed in ${f.seen.present} of ${f.seen.of} campaign seeds: a test with fewer seeds can miss it` })
  if (!r.length) r.push({ code: 'unexplained', why: 'same horizon, restarts and world features: the tests check something else than the campaign failure measures' })
  return r
}

// ------------------------------------------------------------------ from simulator runs (blindspot-challenge.js runs) to records
// runs: [{ seed, present, onsetMs }]; -> the campaign failure entry for one symptom
function failureFromRuns(symptom, runs, observed) {
  const hits = runs.filter((r) => r.present)
  const onsets = hits.map((r) => r.onsetMs).filter(Number.isFinite).sort((a, b) => a - b)
  return { symptom, onsetMs: onsets.length ? onsets[Math.floor(onsets.length / 2)] : null, seen: { present: hits.length, of: runs.length }, ...(observed ? { observed } : {}) }
}

module.exports = { SCHEMA_V, HELD_OUT, validateShortTest, validateCampaign, scan, reasons, failureFromRuns, covers }
