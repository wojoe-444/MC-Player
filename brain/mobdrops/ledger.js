// brain/mobdrops/ledger: where every mob drop the job handles came from (issue #736, CIV-21). Pure bookkeeping, no world access.
//
// Four sources, kept apart from the first read to the last store:
//   old           in the collection chest when the job was commissioned (old stock; moved and sorted, never credited)
//   fixture       arrivals a person declared as supplied by hand ("mob drops supplied 4 bone"); a declaration only ever lowers credit
//   unattributed  units whose origin the job cannot know: the collector changed while nobody was watching it (a read failed), or it held fewer
//                 than the job last saw (someone took some, so what is left is a mix of old, new and unknown)
//   fresh         new deliveries: units that arrived between two observed reads of the collector, beyond any declared supply
// Units move collector -> bag -> output chest. A unit keeps its source the whole way, and every partial step settles the uncredited sources
// first (old, fixture, unattributed, then fresh), so a short store can never turn old stock into credit. Credit is fresh units an output
// chest was seen to gain.
'use strict'

const ORDER = ['old', 'fixture', 'unattributed', 'fresh']
const sum = (c) => ORDER.reduce((n, k) => n + ((c && c[k]) || 0), 0)
const inc = (m, k, n) => { if (n > 0) m[k] = (m[k] || 0) + n }

function init(st) {
  st.coll = st.coll || {}                      // kind -> { old, fixture, unattributed, fresh }: the collector as last observed
  st.bag = st.bag || {}                        // kind -> the same, for job units in the bag
  st.supplied = { declared: {}, pending: {}, matched: {}, ...(st.supplied || {}) }
  st.stored = st.stored || { old: {}, fixture: {}, unattributed: {}, fresh: {} }
  for (const k of ORDER) st.stored[k] = st.stored[k] || {}
  st.arrived = st.arrived || {}                // kind -> units seen arriving between observed reads (fresh + fixture)
  st.events = st.events || { gaps: 0, disturbances: 0, removed: {}, outputExtra: {}, unverified: {} }
  return st
}

// first read at commissioning: everything there is old stock
function commission(st, obs) {
  init(st)
  st.coll = {}
  for (const [kind, n] of Object.entries(obs)) if (n > 0) st.coll[kind] = { old: n }
  st.collObserved = true
  st.baseline = { ...obs }
}

// a read of the collector. Returns per kind { arrived, fresh, fixture, fromEmpty } for this window. Unobserved carry or fewer units than
// last seen make the kind's whole content unattributed.
function observe(st, obs, kinds) {
  init(st)
  const out = {}
  const all = new Set([...Object.keys(obs), ...Object.keys(st.coll)].filter(k => kinds.has(k)))
  for (const kind of all) {
    const o = obs[kind] || 0, c = st.coll[kind] || {}, tot = sum(c)
    const w = { arrived: 0, fresh: 0, fixture: 0, fromEmpty: false }
    if (!st.collObserved) {
      if (o > 0) { st.coll[kind] = { unattributed: o }; w.gap = true } else delete st.coll[kind]
    } else if (o < tot) {
      st.events.disturbances++
      inc(st.events.removed, kind, tot - o)
      if (o > 0) st.coll[kind] = { unattributed: o }; else delete st.coll[kind]
      w.disturbed = tot - o
    } else if (o > tot) {
      const a = o - tot, f = Math.min(a, st.supplied.pending[kind] || 0)
      if (f) { st.supplied.pending[kind] -= f; inc(st.supplied.matched, kind, f) }
      w.fromEmpty = tot === 0
      w.arrived = a; w.fixture = f; w.fresh = a - f
      inc(st.arrived, kind, a)
      st.coll[kind] = { ...c, fixture: (c.fixture || 0) + f, fresh: (c.fresh || 0) + (a - f) }
    }
    out[kind] = w
  }
  if (!st.collObserved) st.events.gaps++
  st.collObserved = true
  return out
}

// a read that failed: the next read cannot tell arrivals from anything else
function lose(st) { init(st); st.collObserved = false }

// n units of a kind left the collector into the bag: the uncredited sources go first
function take(st, kind, n) {
  init(st)
  const c = st.coll[kind] || {}, b = st.bag[kind] = st.bag[kind] || {}
  let left = n
  for (const src of ORDER) { const m = Math.min(left, c[src] || 0); if (m) { c[src] -= m; b[src] = (b[src] || 0) + m; left -= m } }
  // more came out than the ledger knew of (it arrived between the read and the take): no observation says where from
  if (left > 0) b.unattributed = (b.unattributed || 0) + left
  if (sum(c) === 0) delete st.coll[kind]
}

// the bag holds fewer job units than the ledger: drop the fresh ones first, so vanished units are never credited
function trimBag(st, kind, actual) {
  const b = st.bag[kind]; if (!b) return 0
  // the bag may hold more (the bot's own units of the kind): those are never the job's, so only ever trim, never grow
  let over = sum(b) - Math.max(0, actual)
  if (over <= 0) return sum(b)
  for (const src of [...ORDER].reverse()) { const m = Math.min(over, b[src] || 0); if (m) { b[src] -= m; over -= m } }
  if (sum(b) === 0) delete st.bag[kind]
  return sum(st.bag[kind])
}

// n units of a kind were seen arriving in an output chest: settle the bag in ORDER, returns how many were fresh (credited)
function settle(st, kind, n) {
  const b = st.bag[kind] || {}
  let left = n, fresh = 0
  for (const src of ORDER) {
    const m = Math.min(left, b[src] || 0)
    if (!m) continue
    b[src] -= m; left -= m
    inc(st.stored[src], kind, m)
    if (src === 'fresh') fresh += m
  }
  if (sum(b) === 0) delete st.bag[kind]
  return fresh
}

const held = (st, kind) => sum(st.bag && st.bag[kind])

module.exports = { ORDER, sum, init, commission, observe, lose, take, trimBag, settle, held }
