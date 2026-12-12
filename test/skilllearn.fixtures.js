// Deterministic fixtures for skill learning (issue #451): a fake clock, a seeded random source, and three "mines" whose true behaviour differs.
// No server, no Minecraft, no network, no live data. `node test/skilllearn.fixtures.js` prints the evidence table that docs/SKILL-LEARNING.md quotes.
const SL = require('../brain/skilllearn')

const DAY = 86400000
const clock = (t0 = Date.UTC(2026, 0, 1)) => { const c = { t: t0, now: () => c.t, tick: (ms) => { c.t += ms; return c.t } }; return c }
// mulberry32: a small seeded generator, so a scenario is the same on every machine
const rng = (seed) => { let a = seed >>> 0; return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296 } }

// What each place is really like (the truth the learner has to find out from measured attempts). Asked for 3 iron ore each time.
const TRUTH = {
  level: { skill: 'gather', subject: 'iron_ore', terrain: 'level', richness: 'rich', p: 0.9, msPerUnit: 18000, partialFrac: 0.7 },
  sloped: { skill: 'gather', subject: 'iron_ore', terrain: 'sloped', richness: 'rich', p: 0.6, msPerUnit: 34000, partialFrac: 0.5 },
  depleted: { skill: 'gather', subject: 'iron_ore', terrain: 'level', richness: 'depleted', p: 0.2, msPerUnit: 30000, partialFrac: 0.25 }
}

// one attempt as the adapter would hand it to the model: a measured (checked) result of a gather of 3
function attemptOf(truth, r, extra = {}) {
  const units = 3, ok = r() < truth.p
  const frac = ok ? 1 : r() < 0.4 ? 0 : truth.partialFrac * r() * 1.5
  const gain = ok ? units : Math.min(units - 1, Math.floor(frac * units))
  return {
    skill: truth.skill, subject: truth.subject, terrain: truth.terrain, richness: truth.richness, units,
    status: ok ? 'success' : gain > 0 ? 'partial' : 'failure', verified: 'checked', ran: true,
    ms: Math.round(truth.msPerUnit * units * (0.8 + 0.4 * r())), gain, asked: units, ...extra
  }
}

// feed n attempts of one place into a model; returns each attempt's prediction error as the model measured it BEFORE learning from it
function feed(model, truth, n, r, { siteId, gapMs = 0, clk = null } = {}) {
  const errs = []
  for (let i = 0; i < n; i++) {
    const res = model.record(attemptOf(truth, r, { siteId }))
    errs.push(res.error)
    if (clk && gapMs) clk.tick(gapMs)
  }
  return errs
}

const mean = (a) => a.reduce((s, x) => s + x, 0) / (a.length || 1)

function evidence({ seed = 451, n = 30 } = {}) {
  const clk = clock(), r = rng(seed)
  const model = SL.createModel({ now: clk.now })
  const errs = {}
  // interleaved: the bot visits the three places in turn, a minute apart
  const names = Object.keys(TRUTH)
  for (const nm of names) errs[nm] = []
  for (let i = 0; i < n; i++) for (const nm of names) { errs[nm].push(feed(model, TRUTH[nm], 1, r, { siteId: nm + '-site' })[0]); clk.tick(60000) }
  const rows = names.map(nm => {
    const t = TRUTH[nm], e = model.estimate({ skill: t.skill, subject: t.subject, terrain: t.terrain, richness: t.richness, units: 3 })
    return { place: nm, truthP: t.p, p: e.successProb, pLow: e.successLow, ms: e.expectedMs, msHigh: e.expectedMsHigh, yieldFrac: e.yieldFrac, n: e.samples.context.n, brierFirst5: mean(errs[nm].slice(0, 5).map(x => x.brier)), brierLast10: mean(errs[nm].slice(-10).map(x => x.brier)), brierAll: e.error.brier, brierDefault: e.error.baselineBrier, timeErr: e.error.timeError, yieldErr: e.error.yieldError, basis: e.basis, confidence: e.confidence }
  })
  const unseen = model.estimate({ skill: 'gather', subject: 'iron_ore', terrain: 'steep', richness: 'rich', units: 3 })
  return { seed, n, rows, unseen, model, clk }
}

if (require.main === module) {
  const ev = evidence()
  const f = (x, d = 2) => (x == null ? '-' : Number(x).toFixed(d))
  console.log(`skill learning evidence: gather iron_ore x3, seed ${ev.seed}, ${ev.n} measured attempts per place (fake clock, no server)`)
  console.log('place     true p | est p  (cautious) | time s  (cautious) | yield | n  | Brier first5 -> last10 | Brier all vs default | time err | yield err')
  for (const r of ev.rows) console.log(`${r.place.padEnd(9)} ${f(r.truthP)}   | ${f(r.p)}   (${f(r.pLow)})      | ${f(r.ms / 1000, 0).padStart(4)}  (${f(r.msHigh / 1000, 0).padStart(4)})     | ${f(r.yieldFrac)}  | ${String(r.n).padStart(2)} | ${f(r.brierFirst5)} -> ${f(r.brierLast10)}           | ${f(r.brierAll)} vs ${f(r.brierDefault)}        | ${f(r.timeErr)}     | ${f(r.yieldErr)}`)
  const u = ev.unseen
  console.log(`unseen steep site: basis ${u.basis}, n ${u.samples.context.n}, p ${f(u.successProb)} (cautious ${f(u.successLow)}), time ${f(u.expectedMs / 1000, 0)} s (cautious ${f(u.expectedMsHigh / 1000, 0)} s), confidence ${u.confidence}`)
}

module.exports = { DAY, clock, rng, TRUTH, attemptOf, feed, mean, evidence, SL }
