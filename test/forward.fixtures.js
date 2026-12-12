// Deterministic evidence for the forward model (issue #455): `node test/forward.fixtures.js` prints the tables docs/FORWARD-MODEL.md quotes. Seeded, fake clock, invented worlds; no server, no
// Minecraft, no network, no live data. THE WORLDS ARE MADE UP BY THE AUTHOR: the tables show that the mechanism reacts to what it measures and says why, NOT that it plays better on a real map.
'use strict'
const F = require('../brain/autopilot/forward')
const { createLedger } = require('../brain/autopilot/forwardledger')
const { createModel } = require('../brain/skilllearn/model')
const { bucket } = require('../brain/skilllearn/adapt')
const H = require('./forward.helpers')

const rng = (seed) => { let a = seed >>> 0; return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296 } }
const { MIN, T0 } = H

// ------------------------------------------------------------------ table 1: one set of facts, four things that change, four changed choices
function scenarios() {
  const rows = []
  const w = H.wired()
  const run = (label, f, deps = w.deps, cfg) => { const d = F.decide(f, deps, cfg); rows.push({ label, advice: d.advice, choice: d.choice.id, score: d.ranked[0] ? d.ranked[0].score : null, dflt: d.default.score, why: d.why }); return d }
  run('baseline: a remembered mine, walked and gathered at before', H.facts({ sites: [H.mine()] }))
  run('  depleted: the memory saw the vein gone', H.facts({ sites: [H.mine({ status: 'depleted', conf: 0.95 })] }))
  run('  low confidence: the same mine, a stale lead (belief 0.2)', H.facts({ sites: [H.mine({ status: 'stale', conf: 0.2 })] }))
  run('  deadline: 4 minutes left', H.facts({ sites: [H.mine()], deadlineMs: 4 * MIN }))
  run('  deadline: 3 minutes left', H.facts({ sites: [H.mine()], deadlineMs: 3 * MIN }))
  run('  travel cost: the walk now takes 7 minutes', H.facts({ sites: [H.mine({ travel: H.walked(420) })], deadlineMs: 40 * MIN }))
  run('  travel cost: ... but a verified route covers it in 56 s', H.facts({ sites: [H.mine({ travel: H.walked(420), route: { ticks: 1123, worst: 1403, reliability: 0.81 } })], deadlineMs: 40 * MIN }))
  run('  reserve: 10 torches (the tunnel needs 8 and keeps 4)', H.facts({ sites: [H.mine()], reserve: { food: 16, torches: 10, freeSlots: 20 } }))
  run('  rule: the mine is inside a no-dig area', H.facts({ sites: [H.mine({ access: { mode: 'forbidden', reason: 'property' } })] }))
  run('  rule: lava beside the vein', H.facts({ sites: [H.mine({ hazard: 'lava' })] }))
  run('  rule: a chest that is not ours holds the iron', H.facts({ stocks: [H.stock({ access: { mode: 'ask', reason: 'ask-first' } })] }))
  return rows
}

// ------------------------------------------------------------------ table 2: forecasts against outcomes over seeded episodes, and a paired comparison with the default
// The truth of each made-up world: how a tunnel really goes, how many ore each remembered mine really holds, how long walks really take. The model is told none of it.
const WORLDS = {
  'memory is right': { branch: { mean: 1.4, ms: 170000 }, sites: [{ x: 60, left: 24 }, { x: 110, left: 24 }], memoryRight: true, walkFactor: 1.0 },
  'memory is stale (half the veins are gone)': { branch: { mean: 1.4, ms: 170000 }, sites: [{ x: 60, left: 0 }, { x: 110, left: 24 }, { x: 150, left: 0 }, { x: 190, left: 24 }], memoryRight: false, walkFactor: 1.0 },
  'tunnels are rich, remembered mines are far': { branch: { mean: 3.4, ms: 90000 }, sites: [{ x: 140, left: 24 }], memoryRight: true, walkFactor: 2.2 }
}

// warm: the bot has been to every remembered mine before (earlier trips taught the learner, and the world memory holds the walks); cold: it has not
function episodes(name, world, { n = 40, seed = 455, policy = 'forward', warm = false } = {}) {
  const r = rng(seed)
  const c = H.clock(), model = createModel({ now: c.now }), ledger = createLedger({ now: c.now })
  const sites = world.sites.map((s, i) => ({ ...s, key: `m${i}`, pos: { x: s.x, y: 20, z: 0 }, believed: true, seen: false, cool: 0 }))
  if (warm) for (const s of sites) { s.seen = true; for (let i = 0; i < 6; i++) model.record({ skill: 'gather', subject: 'iron_ore', terrain: 'level', richness: 'rich', siteId: bucket([s.pos.x, 20, 0]), dim: 'overworld', units: 4, status: 'success', verified: 'checked', ran: true, ms: 60000, gain: 4, asked: 4 }) }
  const out = { name, policy, warm, episodes: 0, minutes: 0, ore: 0, forecastErr: [], units: [], legs: { branch: 0, revisit: 0, retrieve: 0, defer: 0 } }
  for (let ep = 0; ep < n; ep++) {
    let need = 4, spent = 0, got = 0, legs = 0
    while (got < need && legs < 4) {
      legs++
      let kind = 'branch', site = null, fid = null
      if (policy === 'forward') {
        const facts = H.facts({
          now: c.t, need: need - got, bias: { branch: ledger.bias('branch') }, deadlineMs: 30 * MIN,
          sites: sites.filter(s => s.believed).map(s => {
            const cool = ledger.coolOf('mine:' + s.key)
            return { key: s.key, kind: 'mine', probes: ledger.visits(s.key), pos: s.pos, status: 'available', conf: 0.9, ageMs: 10 * MIN, lastSeenAt: c.t - 10 * MIN, observed: 6, access: { mode: 'free' }, travel: s.seen ? { known: true, secs: (s.x / 4.3) * 1.4 * world.walkFactor, samples: 3, successRate: 1, range: [1, 1], basis: 'walked', conf: 0.7 } : { known: false, secs: (s.x / 4.3) * 1.4, basis: 'straight-line-estimate', conf: 0.2 }, coolUntil: cool ? cool.until : undefined, failedAt: cool ? cool.at : undefined, coolWhy: cool ? cool.why : undefined }
          })
        })
        const d = F.decide(facts, { estimate: (q) => model.estimate(q) })
        kind = d.advice === 'defer' ? 'defer' : d.next.kind
        if (kind === 'defer') { out.legs.defer++; break }
        site = d.next.site ? sites.find(s => s.key === d.next.site.key) : null
        fid = ledger.open(d.next, { mode: 'on' })
      }
      out.legs[kind]++
      let ms, gain
      if (kind === 'revisit') {
        const walk = (site.x / 4.3) * 1.4 * world.walkFactor * 1000 * (0.9 + 0.2 * r()), want = Math.min(need - got, 6)
        gain = Math.min(want, site.left); site.left -= gain; site.seen = true
        ms = 2 * walk + Math.max(1, gain) * 15000
        model.record({ skill: 'gather', subject: 'iron_ore', terrain: 'level', richness: 'rich', siteId: bucket([site.pos.x, 20, 0]), dim: 'overworld', units: want, status: gain >= want ? 'success' : gain > 0 ? 'partial' : 'failure', verified: 'checked', ran: true, ms: Math.max(1, gain) * 15000, gain, asked: want })
        if (!gain) { ledger.coolSite('mine:' + site.key, c.t + 30 * MIN, 'visited, nothing taken', c.t); model.siteChanged(bucket([site.pos.x, 20, 0]), { skill: 'gather' }); if (!world.memoryRight) site.believed = false }
      } else {
        gain = Math.max(0, Math.round(world.branch.mean + (r() - 0.5) * 2.2)); ms = world.branch.ms * (0.8 + 0.4 * r())
      }
      if (fid) { const e = ledger.close(fid, { units: gain, ms }); out.forecastErr.push(e.error.units); out.units.push([e.forecast.units, gain]) }
      c.adv(ms); got += gain; spent += ms
    }
    out.episodes++; out.minutes += spent / MIN; out.ore += got
    c.adv(5 * MIN)
  }
  out.ledger = ledger.summary()
  return out
}

function compare() {
  const rows = []
  for (const [name, world] of Object.entries(WORLDS)) {
    for (const warm of [false, true]) rows.push(row(name, world, warm))
  }
  return rows
  function row(name, world, warm) {
    const a = episodes(name, world, { policy: 'default', warm }), b = episodes(name, world, { policy: 'forward', warm })
    const early = b.forecastErr.slice(0, 10), late = b.forecastErr.slice(-10), mean = (x) => x.reduce((s, v) => s + v, 0) / (x.length || 1)
    return ({ world: name + (warm ? ' [warm: been there before]' : ' [cold: never measured]'), defaultMinPerOre: a.minutes / a.ore, forwardMinPerOre: b.minutes / b.ore, defaultOre: a.ore, forwardOre: b.ore, legs: b.legs, errEarly: mean(early), errLate: mean(late), belowLow: b.ledger.belowCautiousUnits, closed: b.ledger.closed })
  }
}

if (require.main === module) {
  const f = (x, d = 2) => (x == null ? '-' : Number(x).toFixed(d))
  console.log('\n## Table 1: one remembered mine, what changes the choice (decide() on synthetic facts; default = start a branch)\n')
  console.log('| situation | advice | choice | best score (units/min) | default score |'); console.log('| --- | --- | --- | --- | --- |')
  for (const s of scenarios()) console.log(`| ${s.label} | ${s.advice} | ${s.choice} | ${f(s.score)} | ${f(s.dflt)} |`)
  console.log('\n## Table 2: 40 seeded episodes per world, paired (same seed) with the default (always branch); forecast error = |forecast units - actual units| / units asked\n')
  console.log('| world | default min/ore | forward min/ore | ore (default / forward) | legs (branch / revisit / defer) | forecast error first 10 -> last 10 | actuals below the cautious forecast |'); console.log('| --- | --- | --- | --- | --- | --- | --- |')
  for (const r of compare()) console.log(`| ${r.world} | ${f(r.defaultMinPerOre)} | ${f(r.forwardMinPerOre)} | ${r.defaultOre} / ${r.forwardOre} | ${r.legs.branch} / ${r.legs.revisit} / ${r.legs.defer} | ${f(r.errEarly)} -> ${f(r.errLate)} | ${r.belowLow} of ${r.closed} |`)
}

module.exports = { scenarios, episodes, compare, WORLDS }
