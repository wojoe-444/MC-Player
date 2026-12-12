// brain/skilllearn/stats: the few numeric tools the learner needs (issue #451). Pure; no clock, no files.
// A "stat" is a weighted running mean with a weighted variance: { w: weight (an evidence count that decays), m: mean, M2: weighted sum of squares }.
'use strict'

const clamp01 = (x) => Math.max(0, Math.min(1, x))
const num = (x) => typeof x === 'number' && Number.isFinite(x)
const round = (x, d = 3) => { const k = Math.pow(10, d); return Math.round(x * k) / k }

const stat = () => ({ w: 0, m: 0, M2: 0 })
// West's weighted incremental update
function add(s, x, wx = 1) {
  if (!num(x) || !(wx > 0)) return s
  const w = s.w + wx, d = x - s.m
  s.m += wx * d / w
  s.M2 += wx * d * (x - s.m)
  s.w = w
  return s
}
const variance = (s) => s.w > 0 ? Math.max(0, s.M2 / s.w) : 0
const decayStat = (s, f) => { s.w *= f; s.M2 *= f; if (s.w < 1e-6) { s.w = 0; s.M2 = 0 } return s }
const copyStat = (s) => ({ w: s.w, m: s.m, M2: s.M2 })
// a stat read back from a file: anything that is not finite becomes empty (a hand-edited or torn file must never produce NaN estimates)
const cleanStat = (s) => s && num(s.w) && num(s.m) && num(s.M2) && s.w >= 0 && s.M2 >= 0 ? { w: s.w, m: s.m, M2: s.M2 } : stat()

// symmetric relative error of two positive amounts, 0 (equal) to 2 (one of them zero)
const smape = (a, b) => { const d = (Math.abs(a) + Math.abs(b)) / 2; return d > 0 ? Math.abs(a - b) / d : 0 }

module.exports = { clamp01, num, round, stat, add, variance, decayStat, copyStat, cleanStat, smape }
