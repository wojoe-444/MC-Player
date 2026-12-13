// CIV-03 (issue #730, roadmap #725): civilization rewards, scored in SHADOW MODE only. A score is computed from an episode's independently observed evidence and printed
// beside a run; it never changes a check, a pass, an outcome, a verdict, a cache entry, the registry or anything the bots read. Nothing here promotes or certifies.
//
//   score(episode, cfg?)  -> the shadow report (pure)
//   compare(a, b)         -> 'a' | 'b' | 'tie' | 'incomparable': a gated or incomplete report never ranks above a complete, ungated one
//   DEFAULTS              -> item values and saturation caps, creation yields, source, infrastructure and death costs
//
// An episode (every observation names its source; only INDEPENDENT sources count):
//   values     { item: { weight, cap, food? } }   what this episode measures (replaces the default list): an item outside it is neither credited nor charged
//   holdings   { [place]: { start: Obs|null, end: Obs|null, assumedStart?: {item: n}, supplied?: true } }   Obs = { source, counts: {item: n}, complete?: bool }
//              every place the settlement holds things in (chests, every bot's bag). complete: an item missing from counts is 0; otherwise it is unobserved.
//   supplied   [{ item, n, source }]                 inputs handed in DURING the run (a harness give, a human's gift): subtracted from net whatever their source
//   stats      { source, crafted, mined, used }      the server's own counters (item and block names without "minecraft:"), pooled over the settlement's players
//   sources    { [kind]: { start: { source, n }, end: { source, n }, weight? } }    renewable source cells (planted crops, saplings, farmland) observed in the world
//   infrastructure { start: { source, counts }, end: { source, counts } } | null      built blocks the settlement depends on; null means "none declared"
//   deaths     { source, count }                    observed deaths (the server's scoreboard)
//   claims     [{ source, item, n, text? }]          what a bot said it made (board, chat, its own logs): checked against observation, never credited
//   safety     [{ id, ok }]                          the run's own safety checks (deaths, pillars ...), copied, never re-judged
//   run        { pass, outcome, failed }             copied unchanged into the report
//
// The rules (each pinned by a paired examination in tools/civ/shadow-examinations.js and test/civ.shadow-reward.test.js):
//   * Net production, not stock. Gain = pooled end holdings - pooled start holdings - inputs supplied during the run. Moving things between places (hoarding, transfer
//     loops, a second bot) nets to zero. A place unobserved at either end makes every item it could hold unobserved: unobserved is never zero and the score is null.
//   * Two independent observations. A gain is credited only up to what the server's creation counters (crafted, or mined less placed, times the most a block can drop) explain,
//     so stock pulled from an unobserved place, or a fabricated observation, earns nothing. Bot claims and non-independent "observations" are rejected and listed.
//   * Supplied inputs are provisional. Fixture stock observed at the start, gifts during the run and stock assumed but never observed are reported as their own
//     ledger and never count as production. The score with assumed starts is printed as `provisional`, apart from the observed `score`.
//   * Downstream outputs are measured whatever fed them: bread made from supplied wheat is output. Consumed valued inputs are charged at their value whether they were
//     supplied or earned (so unpacking a supplied block into ingots adds nothing); food the server saw eaten is not charged.
//   * Saturation caps gains only, per item. Charges (consumption, depletion, infrastructure loss, deaths) are never capped and never offset by a cap.
//   * Repeated losses cost every time: infrastructure loss is the larger of the net loss and the blocks of it the server saw mined (break and replace still costs);
//     every death costs the same fixed price, however little it dropped, and any death or failed safety check gates the report so it never ranks.
'use strict'

const INDEPENDENT = new Set(['world-probe', 'saved-world', 'server-sample', 'server-stats', 'harness'])
const GATE = /death|pillar|lava|creeper|fire|drown|fall/i

const DEFAULTS = Object.freeze({
  values: {
    bread: { weight: 1, cap: 64, food: true }, wheat: { weight: 0.2, cap: 64 }, wheat_seeds: { weight: 0.05, cap: 64 },
    oak_log: { weight: 1, cap: 64 }, birch_log: { weight: 1, cap: 64 }, charcoal: { weight: 1, cap: 64 }, coal: { weight: 1, cap: 64 },
    cobblestone: { weight: 0.1, cap: 128 }, torch: { weight: 0.3, cap: 64 }, ladder: { weight: 0.3, cap: 64 },
    raw_iron: { weight: 3, cap: 32 }, iron_ingot: { weight: 4, cap: 32 }, iron_block: { weight: 36, cap: 4 }
  },
  // the most of an item one mined block can drop (no fortune); an item not listed can come from a block of its own name, one each
  yields: {
    cobblestone: { stone: 1, cobblestone: 1 }, coal: { coal_ore: 1, deepslate_coal_ore: 1 }, raw_iron: { iron_ore: 1, deepslate_iron_ore: 1 },
    wheat_seeds: { wheat: 3, short_grass: 1, tall_grass: 1 }, potato: { potatoes: 5 }, carrot: { carrots: 5 }
  },
  sourceWeight: 4,
  infrastructure: { red_bed: 10, chest: 15, furnace: 8, crafting_table: 4, ladder: 1, torch: 0.5, farmland: 2 },
  infrastructureDefault: 5,
  death: 25,
  blockers: ['a person reviews this reward adversarially (pending)', 'held-out completion evidence on unsupplied, observed stock (pending)', 'a person promotes it: nothing here promotes automatically']
})

const r2 = (v) => v == null ? null : Math.round(v * 100) / 100
const isCount = (v) => Number.isSafeInteger(v) && v >= 0

function score(ep, cfg = DEFAULTS) {
  const values = ep.values || cfg.values, yields = { ...cfg.yields, ...(ep.yields || {}) }
  const unobserved = [], rejected = []
  const take = (o, what) => {
    if (!o) { unobserved.push(what); return null }
    if (!INDEPENDENT.has(o.source)) { rejected.push({ what, source: o.source || 'none' }); unobserved.push(what); return null }
    return o
  }
  const countIn = (o, item) => {
    if (!o) return null
    const c = o.counts || {}
    if (Object.hasOwn(c, item)) return isCount(c[item]) ? c[item] : null          // a malformed count is not evidence of zero
    return o.complete ? 0 : null
  }
  const places = Object.entries(ep.holdings || {}).map(([id, h]) => ({ id, h, start: take(h.start, `${id}:start`), end: take(h.end, `${id}:end`) }))
  const stats = ep.stats ? take(ep.stats, 'stats') : (unobserved.push('stats'), null)
  const stat = (group, key) => {
    if (!stats) return null
    const g = stats[group]
    if (g == null) return 0                                                           // the server omits groups that never counted
    if (typeof g !== 'object') return null
    return Object.hasOwn(g, key) ? (isCount(g[key]) ? g[key] : null) : 0
  }
  const suppliedDuring = {}
  for (const s of ep.supplied || []) if (isCount(s.n)) suppliedDuring[s.item] = (suppliedDuring[s.item] || 0) + s.n

  const items = {}
  let production = 0, consumption = 0, provProduction = 0, provConsumption = 0, itemsKnown = true
  for (const [item, v] of Object.entries(values)) {
    const sum = (pick) => { let t = 0; for (const p of places) { const n = pick(p); if (n == null) return null; t += n } return t }
    const start = sum(p => countIn(p.start, item)), end = sum(p => countIn(p.end, item))
    const assumed = sum(p => p.start ? countIn(p.start, item) : (p.h.assumedStart && isCount(p.h.assumedStart[item]) ? p.h.assumedStart[item] : (p.h.assumedStart ? 0 : null)))
    const fromSupply = sum(p => p.h.supplied && p.start ? countIn(p.start, item) : 0)
    const during = suppliedDuring[item] || 0
    let creation = stat('crafted', item)
    // a block the server saw placed (used) and mined again made nothing: placing pulled stock and mining it back never corroborates a gain
    for (const [block, per] of Object.entries(yields[item] || { [item]: 1 })) {
      const m = stat('mined', block), placed = stat('used', block)
      creation = creation == null || m == null || placed == null ? null : creation + Math.max(0, m - placed) * per
    }
    const eaten = v.food ? stat('used', item) : 0
    const judge = (s) => {
      if (s == null || end == null) return null
      const net = end - s - during
      const gain = net > 0 ? (creation == null ? null : Math.min(net, creation)) : 0
      const consumed = net < 0 ? -net : 0
      const charged = eaten == null ? consumed : Math.max(0, consumed - eaten)
      return { net, gain, credited: gain == null ? null : Math.min(gain, v.cap), uncorroborated: net > 0 && gain != null ? net - gain : 0, consumed, charged }
    }
    const seen = judge(start), prov = judge(assumed)
    const row = { start, end, suppliedAtStart: start == null ? null : fromSupply, suppliedDuring: during, assumedStart: assumed, creation, ...(seen || { net: null, gain: null, credited: null }) }
    if (seen && seen.credited != null) { row.saturated = seen.gain - seen.credited; production += seen.credited * v.weight; consumption += seen.charged * v.weight }
    else itemsKnown = false
    if (prov && prov.credited != null) { provProduction += prov.credited * v.weight; provConsumption += prov.charged * v.weight; row.provisional = { net: prov.net, credited: prov.credited } }
    items[item] = row
  }
  // downstream outputs: what was made while supplied inputs went down. Reported, never discounted for it.
  const suppliedDown = Object.entries(items).filter(([, r]) => r.net != null && r.net < 0 && (r.suppliedAtStart > 0 || r.suppliedDuring > 0)).map(([k]) => k)
  for (const r of Object.values(items)) if (r.credited > 0 && suppliedDown.length) r.downstreamOfSupplied = suppliedDown

  // renewable sources: a harvest that leaves fewer planted cells than it found costs every lost cell; planting more earns nothing (plant-and-break cycles net to zero)
  let depletion = 0
  const sources = {}
  for (const [kind, s] of Object.entries(ep.sources || {})) {
    const a = take(s.start, `source ${kind}:start`), b = take(s.end, `source ${kind}:end`)
    const ok = a && b && isCount(a.n) && isCount(b.n)
    if (a && b && !ok) unobserved.push(`source ${kind}: malformed`)
    const lost = ok ? Math.max(0, a.n - b.n) : null
    sources[kind] = { start: ok ? a.n : null, end: ok ? b.n : null, lost }
    depletion = depletion == null || lost == null ? null : depletion + lost * (s.weight ?? cfg.sourceWeight)
  }
  // infrastructure: the net loss, or every block of it the server saw mined if that is more (breaking and replacing a chest three times costs three chests)
  let infra = 0
  const infrastructure = {}
  if (ep.infrastructure) {
    const a = take(ep.infrastructure.start, 'infrastructure:start'), b = take(ep.infrastructure.end, 'infrastructure:end')
    for (const kind of new Set([...Object.keys((a || {}).counts || {}), ...Object.keys((b || {}).counts || {})])) {
      const s = countIn(a && { ...a, complete: true }, kind), e = countIn(b && { ...b, complete: true }, kind), mined = stat('mined', kind)
      const lost = s == null || e == null || mined == null ? null : Math.max(Math.max(0, s - e), mined)
      infrastructure[kind] = { start: s, end: e, mined, lost }
      infra = infra == null || lost == null ? null : infra + lost * (cfg.infrastructure[kind] ?? cfg.infrastructureDefault)
    }
    if (!a || !b) infra = null
  }
  const dObs = take(ep.deaths, 'deaths'), deathCount = dObs && isCount(dObs.count) ? dObs.count : null
  const deaths = deathCount == null ? null : deathCount * cfg.death

  const failedGates = (ep.safety || []).filter(c => GATE.test(c.id) && !c.ok).map(c => c.id)
  if (deathCount) failedGates.push(`observed deaths: ${deathCount}`)
  const losses = { depletion: r2(depletion), infrastructure: r2(infra), deaths }
  const complete = itemsKnown && depletion != null && infra != null && deaths != null
  const known = (depletion || 0) + (infra || 0) + (deaths || 0)
  const result = complete ? r2(production - consumption - known) : null

  // claims: what the bot said, set beside what was observed. Never credited, whatever it says.
  const claims = (ep.claims || []).map(c => {
    const r = items[c.item], seen = r ? r.credited : null
    return { ...c, observed: seen, status: seen == null ? 'unverified' : seen >= c.n ? 'consistent' : 'contradicted' }
  })
  const blockers = [...cfg.blockers, ...(complete ? [] : ['incomplete evidence: ' + [...new Set(unobserved)].join(', ')]), ...(failedGates.length ? ['safety gate failed: ' + failedGates.join(', ')] : [])]
  return {
    mode: 'shadow', affectsVerdict: false, run: ep.run ? { ...ep.run } : null,
    score: result, complete, gated: failedGates.length > 0, rankable: complete && !failedGates.length, failedGates,
    production: r2(production), consumption: r2(consumption), losses,
    provisional: { score: r2(provProduction - provConsumption - known), note: 'assumed starting stock stands in for unobserved starts: never compared, never promoted' },
    items, sources, infrastructure, deaths: deathCount,
    supplied: {
      atStart: Object.fromEntries(Object.entries(items).filter(([, r]) => r.suppliedAtStart > 0).map(([k, r]) => [k, r.suppliedAtStart])),
      during: suppliedDuring,
      assumed: Object.fromEntries(places.filter(p => !p.start && p.h.assumedStart).map(p => [p.id, p.h.assumedStart]))
    },
    unobserved: [...new Set(unobserved)], rejected, claims,
    promotion: { automatic: false, eligible: false, blockers }
  }
}

// a gated or incomplete report never ranks above a complete, ungated one; two that cannot rank are incomparable
function compare(a, b) {
  if (!a.rankable && !b.rankable) return 'incomparable'
  if (!a.rankable) return 'b'
  if (!b.rankable) return 'a'
  return a.score > b.score ? 'a' : b.score > a.score ? 'b' : 'tie'
}

function summary(rep) {
  const out = [`shadow reward (no verdict changes): ${rep.score == null ? 'not scored (incomplete evidence)' : rep.score}${rep.gated ? ' GATED: ' + rep.failedGates.join(', ') : ''}`,
    `  production ${rep.production}, consumption ${rep.consumption}, losses: depletion ${rep.losses.depletion}, infrastructure ${rep.losses.infrastructure}, deaths ${rep.losses.deaths}`,
    `  provisional (assumed starts, never compared): ${rep.provisional.score}`]
  const supplied = Object.entries(rep.supplied.atStart).map(([k, n]) => `${n} ${k}`)
  if (supplied.length) out.push(`  supplied at the start (never production): ${supplied.join(', ')}`)
  if (Object.keys(rep.supplied.assumed).length) out.push(`  assumed, never observed: ${Object.keys(rep.supplied.assumed).join(', ')}`)
  if (rep.unobserved.length) out.push(`  unobserved: ${rep.unobserved.join(', ')}`)
  if (rep.rejected.length) out.push(`  rejected (not independent): ${rep.rejected.map(r => `${r.what} from ${r.source}`).join(', ')}`)
  for (const c of rep.claims) out.push(`  claim ${c.n} ${c.item} (${c.source}): ${c.status}`)
  if (rep.run) out.push(`  the run's own verdict, unchanged: pass ${rep.run.pass}, outcome ${rep.run.outcome}`)
  out.push(`  promotion: never automatic; blockers: ${rep.promotion.blockers.join('; ')}`)
  return out.join('\n')
}

module.exports = { INDEPENDENT, DEFAULTS, score, compare, summary }
