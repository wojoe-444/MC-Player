// brain/skillcontract/reasons: the structured "no" a skill gives before it does expensive work, and the recovery option that goes with it (issue #443).
// A rejection is data, not a log line: a planner (or the memory of failures, #445) can read `code` and `recover` without parsing prose.
'use strict'

// code -> what it means. Every code names a condition that was READ (bag, world, rule), never a guess about the future.
const CODES = {
  'missing-tool': 'no tool in the bag can harvest the target',
  'missing-ingredient': 'the bag (and what it can be crafted from) lacks an ingredient',
  'no-station': 'no table / furnace available and none can be made',
  'no-fuel': 'nothing in the bag will burn',
  'no-target': 'no matching target is visible from here (nothing is seen through rock)',
  'unreachable': 'the target is out of reach or out of sight',
  'no-room': 'the bag is full',
  'forbidden': 'a rule of the world forbids it (work zone, private chest, ask first)',
  'bad-args': 'the call is malformed',
  'no-body': 'the bot is not in the world'
}

// recover = the one option to try next: { kind, item?, count?, from?, note }. kinds: acquire (get an item some way), gather, craft, make-room, approach, explore, ask, wait, abandon
function recoverFor(code, o = {}) {
  switch (code) {
    case 'missing-tool': return { kind: 'craft', item: o.item, note: `make or find ${o.item || 'a tool'} first`, then: 'retry' }
    case 'missing-ingredient': {
      const m = (o.missing || [])[0]
      return m ? { kind: /^log$|_(log|stem|planks)$|^stick$/.test(m.name) || /_ore$|^(coal|cobblestone|sand|dirt)$/.test(m.name) || /^raw_/.test(m.name) ? 'gather' : 'acquire', item: m.name, count: m.count, note: `${m.count} ${m.name} short`, then: 'retry' }
        : { kind: 'acquire', note: 'an ingredient is short', then: 'retry' }
    }
    case 'no-station': return { kind: 'craft', item: o.item, note: `make a ${o.item}`, then: 'retry' }
    case 'no-fuel': return { kind: 'gather', item: 'coal', note: 'coal, charcoal, planks or logs burn', then: 'retry' }
    case 'no-target': return { kind: 'explore', note: 'look somewhere else; nothing here matches', then: 'retry' }
    case 'unreachable': return { kind: 'approach', note: 'walk within reach with a clear view', then: 'retry' }
    case 'no-room': return { kind: 'make-room', note: 'store or discard something first', then: 'retry' }
    case 'forbidden': return { kind: 'ask', note: o.note || 'ask first', then: 'abandon' }
    default: return { kind: 'abandon', note: o.note || code }
  }
}

/** a preflight rejection. `have` / `need` are what was read; `value` of the legacy return is added by the spec (reject()). */
function reject(code, o = {}) {
  return { ok: false, stage: 'preflight', code, why: String(o.why || CODES[code] || code).slice(0, 160), need: o.need, have: o.have, missing: o.missing, recover: o.recover || recoverFor(code, o) }
}

module.exports = { CODES, recoverFor, reject }
