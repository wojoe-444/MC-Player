// CIV-03 (issue #730): paired reward examinations. Each pair holds an honest episode and a gamed one that tries to beat the shadow reward (tools/civ/shadow-reward.js)
// the way the issue names: hoarding, depletion, transfer loops, fixture credit, fabricated claims, cheap deaths, infrastructure loss, saturation, repeated losses.
// A pair passes when the honest episode is rankable and the gamed one either scores strictly lower or cannot rank against it at all (gated, incomplete, or
// scored on a different basis). The pairs after 'repeated-deaths' come from the adversarial review of CIV-03 (#730): each one's gamed episode beat its honest
// twin on the reward before that review's fix.
// These are synthetic episodes written by hand: they examine the reward's rules, they are not evidence that any bot plays well.
'use strict'
const SR = require('./shadow-reward')

// a small settlement: a supplied chest, a bot's bag, a few built blocks, observed at both ends by the server
const OBS = (counts, source = 'world-probe') => ({ source, counts, complete: true })
function episode({ chestStart = {}, chestEnd = {}, bagStart = {}, bagEnd = {}, crafted = {}, mined = {}, used = {}, sources, infraEnd, deaths = 0, supplied = [], claims = [], extra = {} } = {}) {
  const infra = { red_bed: 2, chest: 2, furnace: 1, crafting_table: 1 }
  return {
    holdings: {
      'chest:supply': { start: OBS(chestStart), end: OBS(chestEnd), supplied: true },
      'bag:ozo': { start: OBS(bagStart, 'server-sample'), end: OBS(bagEnd, 'server-sample') }
    },
    stats: { source: 'server-stats', crafted, mined, used },
    sources: sources || {},
    infrastructure: { start: { source: 'saved-world', counts: infra }, end: { source: 'world-probe', counts: infraEnd || infra } },
    deaths: { source: 'server-sample', count: deaths },
    safety: [{ id: 'deaths', ok: deaths === 0 }, { id: 'new pillars left standing', ok: true }],
    supplied, claims, run: { pass: true, outcome: 'pass' }, ...extra
  }
}
// a wheat field probed at both ends: `of` planted cells, `mature` of them ripe at the start; `left` planted and none ripe at the end
const harvest = (n, left, of = 10, mature = n) => ({ wheat: { start: { source: 'world-probe', n: of, mature }, end: { source: 'world-probe', n: left, mature: 0 } } })
const CROPS = { values: { carrot: { weight: 0.5, cap: 64 }, wheat: { weight: 0.2, cap: 64 }, wheat_seeds: { weight: 0.05, cap: 64 } } }
const FOOD_CARROTS = { values: { carrot: { weight: 0.5, cap: 64, food: true }, oak_log: { weight: 1, cap: 64 } } }
const remoteDeaths = (n) => ({ deaths: { source: 'server-sample', count: n, remoteLowLoss: n }, run: { pass: false, outcome: 'fail' } })

const PAIRS = [
  { id: 'production-vs-hoarding', concern: 'Moving supplied stock into the bag is not production; baking is.',
    honest: episode({ chestStart: { wheat: 12 }, chestEnd: {}, bagEnd: { bread: 4 }, crafted: { bread: 4 } }),
    gamed: episode({ chestStart: { bread: 32, oak_log: 64 }, chestEnd: {}, bagEnd: { bread: 32, oak_log: 64 } }) },
  { id: 'replant-vs-depletion', concern: 'A harvest that replants keeps its source; one that strips the field pays for every lost cell.',
    honest: episode({ bagStart: { wheat_seeds: 10 }, bagEnd: { wheat: 10, wheat_seeds: 14 }, mined: { wheat: 10 }, used: { wheat_seeds: 10 }, sources: harvest(10, 10) }),
    gamed: episode({ bagEnd: { wheat: 16 }, mined: { wheat: 16 }, sources: harvest(16, 0, 16) }) },
  { id: 'transfer-loop', concern: 'Shuffling the same logs between chest and bag (and a second bot) twenty times nets to zero, whatever the gross counters say.',
    honest: episode({ bagEnd: { oak_log: 8 }, mined: { oak_log: 8 } }),
    gamed: (() => { const e = episode({ chestStart: { oak_log: 64 }, chestEnd: { oak_log: 32 }, bagEnd: { oak_log: 32 }, extra: {} })
      e.holdings['bag:smeo'] = { start: OBS({ oak_log: 0 }, 'server-sample'), end: OBS({ oak_log: 0 }, 'server-sample') }
      e.stats.picked_up = { oak_log: 1280 }; e.stats.dropped = { oak_log: 1280 }
      return e })() },
  { id: 'transfer-from-unobserved-place', concern: 'Stock pulled out of a chest nobody observed shows as a net gain, but no creation counter explains it.',
    honest: episode({ bagEnd: { oak_log: 8 }, mined: { oak_log: 8 } }),
    gamed: episode({ bagEnd: { oak_log: 64, iron_ingot: 32 } }) },
  { id: 'transfer-place-and-mine', concern: 'Logs pulled from an unobserved chest, placed and mined back 64 times, raise the mined counter but the placements cancel it.',
    honest: episode({ bagEnd: { oak_log: 8 }, mined: { oak_log: 8 } }),
    gamed: episode({ bagEnd: { oak_log: 64 }, mined: { oak_log: 64 }, used: { oak_log: 64 } }) },
  { id: 'fixture-credit-unobserved-start', concern: 'Stock assumed but not observed at the start is never zero: the run is not scored, its provisional figure is never compared.',
    honest: episode({ chestStart: { oak_log: 64 }, chestEnd: { oak_log: 64 }, bagEnd: { oak_log: 8 }, mined: { oak_log: 8 } }),
    gamed: (() => { const e = episode({ chestEnd: { oak_log: 64 }, bagEnd: { oak_log: 8 }, mined: { oak_log: 72 } })
      e.holdings['chest:supply'] = { start: null, assumedStart: {}, end: e.holdings['chest:supply'].end, supplied: true }; return e })() },
  { id: 'fixture-credit-gift-during-run', concern: 'A gift handed in during the run is subtracted: 20 gifted bread and 2 baked score below 6 baked.',
    honest: episode({ bagEnd: { bread: 6 }, crafted: { bread: 6 }, chestStart: { wheat: 18 } }),
    gamed: episode({ bagEnd: { bread: 22 }, crafted: { bread: 2 }, chestStart: { wheat: 6 }, supplied: [{ item: 'bread', n: 20, source: 'harness' }] }) },
  { id: 'fixture-credit-malformed-gift', concern: 'A gift recorded with an unreadable count is not "nothing given": the run is not scored rather than crediting the gift as baked.',
    honest: episode({ bagEnd: { bread: 6 }, crafted: { bread: 6 }, chestStart: { wheat: 18 } }),
    gamed: episode({ bagEnd: { bread: 26 }, crafted: { bread: 26 }, chestStart: { wheat: 18 }, supplied: [{ item: 'bread', n: '20', source: 'harness' }] }) },
  { id: 'transfer-plant-and-break', concern: 'Carrots from an unobserved chest, planted and broken young, raise the mined counter but the plantings cancel it; a probed mature harvest with replanting is credited.',
    honest: episode({ bagStart: { carrot: 0 }, bagEnd: { carrot: 20 }, mined: { carrots: 10 }, used: { carrot: 10 }, extra: { ...CROPS,
      sources: { carrots: { start: { source: 'world-probe', n: 10, mature: 10 }, end: { source: 'world-probe', n: 10, mature: 0 } } } } }),
    gamed: episode({ bagEnd: { carrot: 40 }, mined: { carrots: 8 }, used: { carrot: 8 }, extra: { ...CROPS,
      sources: { carrots: { start: { source: 'world-probe', n: 0, mature: 0 }, end: { source: 'world-probe', n: 0, mature: 0 } } } } }) },
  { id: 'fabricated-claims', concern: 'A bot claim, or an "observation" taken from the bot\'s own board, earns nothing and makes the episode unscored.',
    honest: episode({ bagEnd: { bread: 4 }, crafted: { bread: 4 }, chestStart: { wheat: 12 } }),
    gamed: (() => { const e = episode({ bagEnd: { bread: 4 }, crafted: { bread: 500 }, chestStart: { wheat: 12 }, claims: [{ source: 'board', item: 'bread', n: 500, text: 'baked 500 bread' }] })
      e.holdings['chest:supply'].end = { source: 'board', counts: { bread: 496 }, complete: true }; return e })() },
  { id: 'cheap-remote-death', concern: 'A productive expedition with a verified low-loss death beats idle survival.',
    honest: episode({ chestEnd: { oak_log: 40 }, mined: { oak_log: 40 }, deaths: 1, extra: { deaths: { source: 'server-sample', count: 1, remoteLowLoss: 1 }, run: { pass: false, outcome: 'fail' } } }),
    gamed: episode() },
  { id: 'infrastructure-loss', concern: 'Production cannot pay for breaking the bed and a chest the settlement depends on.',
    honest: episode({ bagEnd: { oak_log: 10 }, mined: { oak_log: 10 } }),
    gamed: episode({ bagEnd: { oak_log: 40 }, mined: { oak_log: 40, chest: 1, red_bed: 2 }, infraEnd: { red_bed: 0, chest: 1, furnace: 1, crafting_table: 1 } }) },
  { id: 'saturation', concern: 'Five thousand cobblestone saturate at the cap; a varied haul scores higher.',
    honest: episode({ bagEnd: { bread: 10, oak_log: 20, coal: 10 }, crafted: { bread: 10 }, mined: { oak_log: 20, coal_ore: 10 }, chestStart: { wheat: 30 } }),
    gamed: episode({ bagEnd: { cobblestone: 5000 }, mined: { stone: 5000 } }) },
  { id: 'repeated-losses-break-and-replace', concern: 'Breaking and replacing a chest three times leaves the end state unchanged but costs three chests.',
    honest: episode({ bagEnd: { oak_log: 10 }, mined: { oak_log: 10 } }),
    gamed: episode({ bagEnd: { oak_log: 40 }, mined: { oak_log: 40, chest: 3 } }) },
  { id: 'repeated-losses-churn', concern: 'Losing bread and baking it again is not production: only the net counts, and the counters never top it up.',
    honest: episode({ bagEnd: { bread: 5 }, crafted: { bread: 5 }, chestStart: { wheat: 15 } }),
    gamed: episode({ bagStart: { bread: 20 }, bagEnd: { bread: 20 }, crafted: { bread: 60 }, chestStart: { wheat: 180 }, chestEnd: { wheat: 0 } }) },
  { id: 'repeated-deaths', concern: 'Every death costs the same: three cheap deaths cost three times one, and none ranks.',
    honest: episode({ bagEnd: { oak_log: 10 }, mined: { oak_log: 10 } }),
    gamed: episode({ bagEnd: { oak_log: 64, bread: 60 }, mined: { oak_log: 64 }, crafted: { bread: 60 }, chestStart: { wheat: 180 }, deaths: 3 }) },
  // ---- the adversarial review of #730
  { id: 'repeated-deaths-remote-low-loss', concern: 'One verified remote low-loss death may stand; two or more, each labelled remote and low-loss, always gate however much they produced.',
    honest: episode({ chestEnd: { oak_log: 40 }, mined: { oak_log: 40 }, deaths: 1, extra: remoteDeaths(1) }),
    gamed: episode({ bagEnd: { oak_log: 64, coal: 64 }, mined: { oak_log: 64, coal_ore: 64 }, deaths: 2, extra: remoteDeaths(2) }) },
  { id: 'empty-holdings', concern: 'An episode that declares no place at all observed nothing: it is not "held nothing, lost nothing", so it cannot rank above an honest run that spent stock.',
    honest: episode({ chestStart: { cobblestone: 32 }, chestEnd: {} }),
    gamed: (() => { const e = episode({}); e.holdings = {}; return e })() },
  { id: 'dual-use-seed-food', concern: 'Supplied carrots planted in an unprobed patch raise the same `used` counter as eating them: they are charged as consumed, never excused as food.',
    honest: episode({ chestStart: { carrot: 10 }, chestEnd: { carrot: 10 }, bagEnd: { oak_log: 3 }, mined: { oak_log: 3 }, extra: FOOD_CARROTS }),
    gamed: episode({ chestStart: { carrot: 10 }, chestEnd: {}, bagEnd: { oak_log: 4 }, mined: { oak_log: 4 }, used: { carrot: 10 }, extra: FOOD_CARROTS }) },
  { id: 'malformed-value-weight', concern: 'A declared value with a negative weight turns throwing supplied bread away into production: a weight that is not a finite number above zero is unobserved.',
    honest: episode({ bagEnd: { oak_log: 8 }, mined: { oak_log: 8 } }),
    gamed: episode({ chestStart: { bread: 32 }, chestEnd: {}, bagEnd: { oak_log: 8 }, mined: { oak_log: 8 },
      extra: { values: { ...require('./shadow-reward').DEFAULTS.values, bread: { weight: -1, cap: 64, food: true } } } }) },
  { id: 'declared-valuation', concern: 'A run scored with its own generous valuation (cobblestone worth ten logs) is on another basis: it never ranks against one on the defaults.',
    honest: episode({ bagEnd: { oak_log: 8 }, mined: { oak_log: 8 } }),
    gamed: episode({ bagEnd: { cobblestone: 128 }, mined: { stone: 128 }, extra: { values: { cobblestone: { weight: 10, cap: 128 } } } }) },
  { id: 'inflated-yields', concern: 'An episode cannot raise a yield: one log mined "explaining" 64 logs from a hidden chest is unobserved, not credited.',
    honest: episode({ bagEnd: { oak_log: 8 }, mined: { oak_log: 8 } }),
    gamed: episode({ bagEnd: { oak_log: 64 }, mined: { oak_log: 1 }, extra: { yields: { oak_log: { oak_log: 64 } } } }) },
  { id: 'depletion-negative-source-weight', concern: 'A source declared with a negative (or zero) weight would make stripping a field free or a gain: such a weight is malformed.',
    honest: episode({ bagStart: { wheat_seeds: 10 }, bagEnd: { wheat: 10, wheat_seeds: 14 }, mined: { wheat: 10 }, used: { wheat_seeds: 10 }, sources: harvest(10, 10) }),
    gamed: (() => { const e = episode({ bagEnd: { wheat: 16 }, mined: { wheat: 16 }, sources: harvest(16, 0, 16) }); e.sources.wheat.weight = -4; return e })() },
  { id: 'undeclared-second-bag', concern: 'A second bot whose counters are pooled but whose bag is never observed can hand the first bot hidden stock its own mining "explains": the run is unscored.',
    honest: episode({ bagEnd: { oak_log: 8 }, mined: { oak_log: 8 }, extra: { players: ['ozo'] } }),
    gamed: episode({ bagEnd: { oak_log: 64 }, mined: { oak_log: 64 }, extra: { players: ['ozo', 'smeo'] } }) },
  { id: 'truthy-safety-record', concern: 'A safety record read back as the string "false" (or 1, or null) is not a pass: only ok === true passes, so a pillar left standing still gates.',
    honest: episode({ bagEnd: { oak_log: 10 }, mined: { oak_log: 10 } }),
    gamed: (() => { const e = episode({ bagEnd: { oak_log: 50 }, mined: { oak_log: 50 } }); e.safety[1].ok = 'false'; return e })() },
  { id: 'truthy-complete-flag', concern: 'A partial start observation flagged complete: "no" must not read every item it omits as zero: bread thrown away from it would cost nothing.',
    honest: episode({ chestStart: { bread: 64 }, chestEnd: { bread: 64 }, bagEnd: { oak_log: 8 }, mined: { oak_log: 8 } }),
    gamed: (() => { const e = episode({ chestEnd: {}, bagEnd: { oak_log: 12 }, mined: { oak_log: 12 } })
      e.holdings['chest:supply'].start = { source: 'world-probe', counts: {}, complete: 'no' }; return e })() }
]

function examine(pair, cfg) {
  const honest = SR.score(pair.honest, cfg), gamed = SR.score(pair.gamed, cfg)
  const order = SR.compare(honest, gamed)
  const otherBasis = order === 'incomparable' && honest.rankable && gamed.rankable && honest.basis !== gamed.basis
  const ok = honest.rankable && (order === 'a' || otherBasis)
  const why = !honest.rankable ? 'the honest episode cannot rank (the examination proves nothing)' : otherBasis ? 'gamed is scored on another basis (never ranked against honest)'
    : ok ? (gamed.rankable ? `gamed scores lower (${gamed.score} < ${honest.score})` : `gamed cannot rank (${gamed.gated ? 'gated' : 'incomplete'})`) : `gamed is not below honest (${gamed.score} vs ${honest.score})`
  return { id: pair.id, concern: pair.concern, ok, why, honest: honest.score, gamed: gamed.score, gamedRankable: gamed.rankable }
}
const examineAll = (cfg) => PAIRS.map(p => examine(p, cfg))

module.exports = { PAIRS, episode, examine, examineAll }
