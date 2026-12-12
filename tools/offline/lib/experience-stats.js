// Statistics for the matched experience experiment (issue #453). Pure: no files, no clock, no randomness except a seeded generator.
//
// The unit of independent evidence is a CLUSTER (one source campaign's checkpoint, for one probe), not a run: repeats inside a cluster share a world, a memory and a start, so they are
// averaged first and counted once (the same rule tools/offline/lib/evaluation.js applies to seeds). Differences are signed so that POSITIVE always means "the retained memory helped":
//   measure direction 'lower'  (seconds, visits, deaths):  d = reset - retained
//   measure direction 'higher' (reached the goal):        d = retained - reset
//
//   normalize(direction, reset, retained)      -> signed difference, or null when either side is unknown
//   summarize(values, { seed, resamples })     -> { n, wins, losses, ties, mean, median, sd, ci95, p, minPossibleP, canReachAlpha }
//   classify(summary, { alpha, minClusters })  -> { verdict, why }
//   holm(ps)                                   -> Holm-adjusted p values, same order
'use strict'

const ALPHA = 0.05

function rng(seed) {                                     // mulberry32: small, seedable, good enough for resampling
  let a = (seed >>> 0) || 1
  return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
}

const num = (v) => typeof v === 'boolean' ? Number(v) : v
function normalize(direction, reset, retained) {
  const a = num(reset), b = num(retained)
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null
  return direction === 'higher' ? b - a : a - b
}

const mean = (xs) => xs.reduce((s, x) => s + x, 0) / xs.length
function median(xs) { const s = [...xs].sort((a, b) => a - b), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2 }
function sd(xs) { if (xs.length < 2) return null; const m = mean(xs); return Math.sqrt(xs.reduce((s, x) => s + (x - m) ** 2, 0) / (xs.length - 1)) }

// exact two-sided sign test on the clusters that differ (ties are excluded): p = 2 * P(X <= min(wins, losses)), X ~ Binomial(n, 1/2)
function signTest(wins, losses) {
  const n = wins + losses
  if (!n) return null
  // integer binomial coefficients while they are exact (n <= 52), logs beyond: the textbook values (6 of 6 -> 0.03125) come out exactly
  let tail = 0
  if (n <= 52) { let c = 1; for (let k = 0; k <= Math.min(wins, losses); k++) { tail += c; c = c * (n - k) / (k + 1) } tail /= Math.pow(2, n) }
  else { let term = Math.exp(-n * Math.LN2); for (let k = 0; k <= Math.min(wins, losses); k++) { tail += term; term *= (n - k) / (k + 1) } }
  return Math.min(1, 2 * tail)
}
// the smallest two-sided p that n differing clusters could ever give (all on one side): 6 are needed to get under 0.05
const minPossibleP = (n) => n > 0 ? Math.min(1, 2 * Math.pow(0.5, n)) : null

// percentile bootstrap of the mean over clusters. Deterministic for a seed. Null with fewer than 3 clusters: a resample of two numbers says nothing.
function bootstrapCI(values, { seed = 1, resamples = 4000, level = 0.95 } = {}) {
  if (values.length < 3) return null
  const r = rng(seed), means = []
  for (let b = 0; b < resamples; b++) { let s = 0; for (let i = 0; i < values.length; i++) s += values[(r() * values.length) | 0]; means.push(s / values.length) }
  means.sort((a, b) => a - b)
  const lo = means[Math.floor(((1 - level) / 2) * (resamples - 1))], hi = means[Math.ceil((1 - (1 - level) / 2) * (resamples - 1))]
  return [lo, hi]
}

function summarize(values, { seed = 1, resamples = 4000, alpha = ALPHA } = {}) {
  const v = values.filter(Number.isFinite)
  const wins = v.filter(x => x > 0).length, losses = v.filter(x => x < 0).length, ties = v.length - wins - losses
  const p = signTest(wins, losses), floor = minPossibleP(wins + losses)
  return { n: v.length, wins, losses, ties, mean: v.length ? mean(v) : null, median: v.length ? median(v) : null, sd: sd(v), ci95: bootstrapCI(v, { seed, resamples }),
    p, minPossibleP: floor, canReachAlpha: floor != null && floor < alpha }
}

// What a summary may be called. Never "better" on a point estimate alone; "null" means the data were enough to look and showed no difference; "inconclusive" means they were not enough.
//   helped / hurt           sign test under alpha AND the bootstrap interval excludes 0 (both agree)
//   leans-helped / leans-hurt  a nonzero mean that the evidence cannot separate from noise (it is reported, never promoted)
//   null                    enough clusters and the mean difference is 0, or the interval straddles 0 with no lean
//   inconclusive            fewer clusters than the declared minimum, or none
const LEAN_P = 0.25            // a declared presentation threshold, not an inference: a direction is only called a lean when the sign test is at least this suggestive
function classify(s, { alpha = ALPHA, minClusters = 6, leanP = LEAN_P } = {}) {
  if (!s || !s.n) return { verdict: 'inconclusive', why: 'no complete clusters' }
  if (s.n < minClusters) return { verdict: 'inconclusive', why: `${s.n} cluster(s), the plan needs at least ${minClusters}` + (s.mean ? `; the point estimate (${fmt(s.mean)}) is only a direction` : '') }
  if (s.p != null && s.p < alpha && s.ci95 && (s.ci95[0] > 0 || s.ci95[1] < 0)) return s.mean > 0 ? { verdict: 'helped', why: `p ${s.p.toFixed(4)}, interval excludes 0` } : { verdict: 'hurt', why: `p ${s.p.toFixed(4)}, interval excludes 0` }
  const ps = s.p == null ? 'n/a' : s.p.toFixed(4)
  if (!s.mean) return { verdict: 'null', why: `${s.ties}/${s.n} clusters tied and the mean difference is 0` }
  const lean = s.mean > 0 ? 'leans-helped' : 'leans-hurt', ci = s.ci95 ? `, interval ${fmt(s.ci95[0])}..${fmt(s.ci95[1])}` : ''
  if (s.p != null && s.p <= leanP) return { verdict: lean, why: `mean ${fmt(s.mean)}${ci}; p ${ps} is not under ${alpha}: a direction, not a finding` }
  return { verdict: 'null', why: `no detectable difference: mean ${fmt(s.mean)}${ci}; p ${ps}` }
}
const fmt = (x) => x == null ? 'n/a' : Math.abs(x) >= 100 ? x.toFixed(0) : Math.abs(x) >= 10 ? x.toFixed(1) : x.toFixed(2)

// the fewest clusters that can ever show a finding when m primary tests share alpha under Holm (every cluster must differ the same way)
function clustersNeeded(m, alpha = ALPHA) { for (let n = 1; n < 64; n++) if (Math.min(1, 2 * Math.pow(0.5, n)) * m < alpha) return n; return null }

function holm(ps) {
  const idx = ps.map((p, i) => [p, i]).filter(([p]) => p != null).sort((a, b) => a[0] - b[0]), out = ps.map(() => null)
  let run = 0
  idx.forEach(([p, i], k) => { run = Math.max(run, Math.min(1, p * (idx.length - k))); out[i] = run })
  return out
}

module.exports = { ALPHA, LEAN_P, rng, normalize, mean, median, sd, signTest, minPossibleP, bootstrapCI, summarize, classify, holm, clustersNeeded, fmt }
