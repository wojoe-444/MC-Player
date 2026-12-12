// brain/negotiate/lines: the only words a negotiating bot ever says about a trade, and the budget that keeps them rare (issue #463, roadmap #439 R4).
// Every line is a template about the speaker's OWN act ("I can spare ...", "I'll take ...", "I've handed over ..."). The teammate's name only addresses the line ("Smeo, ...", "thanks Smeo"):
// no template says what the teammate wants, decided, accepted, refused or promised. The board is where the teammate speaks for itself; chat is a courtesy on top of it.
// Chat rules (CLAUDE.md rule 5): short, kind, one message per second at most, never spam. api.say already queues at one line per 1.2 s and drops duplicates; this adds a gap, an hourly cap and a
// memory of what was said, so a loop can never talk. A line that is held back changes nothing: the act it announces already happened on the board.
'use strict'

const nice = (item) => String(item).replace(/_/g, ' ')
const cap = (s) => String(s).charAt(0).toUpperCase() + String(s).slice(1)
const WHY = {                                     // the only reasons a refusal or a cancellation can give: fixed words, so a reason can never leak what is in the bag
  unavailable: "I can't spare any",
  declined: "I'd rather not trade",
  'too-little': 'that is too few for me',
  busy: 'one trade of that is already open',
  changed: 'my stock changed',
  cancelled: 'I called it off',
  stale: 'it ran out of time',
}

const L = {
  ask: ({ mate, item, n }) => `${mate}, I could use ${n} ${nice(item)} if you can spare any.`,
  offerFull: ({ mate, item, n }) => `${mate}, I can spare ${n} ${nice(item)} for you.`,
  offerPartial: ({ mate, item, n, wants }) => `${mate}, I can only spare ${n} of the ${wants} ${nice(item)}.`,
  offerFree: ({ mate, item, n }) => `${mate}, I can spare ${n} ${nice(item)} if you want them.`,
  refuse: ({ mate, item, why }) => `${mate}, ${why === 'unavailable' ? `I can't spare any ${nice(item)} right now` : why === 'busy' ? `I already have a ${nice(item)} trade open with you` : `I'd rather not trade ${nice(item)} right now`}.`,
  accept: ({ mate, item, n }) => `Thanks ${mate}, I'll take ${n} ${nice(item)}.`,
  declinePartial: ({ mate, item, n }) => `${mate}, ${n} ${nice(item)} is too few for me, no thanks.`,
  gave: ({ mate, item, n }) => `${mate}, I've handed over ${n} ${nice(item)}.`,
  got: ({ mate, item, n }) => `Got the ${n} ${nice(item)}, thanks ${mate}.`,
  cancel: ({ mate, item, why }) => `${mate}, I'm calling off the ${nice(item)} trade: ${WHY[why] || WHY.cancelled}.`,
  dispute: ({ mate, item }) => `${mate}, the ${nice(item)} you handed over has not reached me.`,
}

// Speaking is checked, not trusted: lines come from templates only, are short, ASCII, never a command.
function compose(kind, args) {
  const f = L[kind]; if (!f) return null
  const t = f(args).replace(/\s+/g, ' ').trim()
  if (!t || t.length > 120 || /^\//.test(t) || /[^\x20-\x7e]/.test(t)) return null
  return t
}

// the budget: at most one trade line per gapMs, perHour per hour, and the same words are not said again within dupMs. now() is wall time (chat is wall time).
function createBudget({ now = Date.now, gapMs = 8000, perHour = 12, dupMs = 10 * 60000 } = {}) {
  const said = [], recent = new Map(); let held = 0
  return {
    take(text) {
      const t = now()
      while (said.length && t - said[0] > 3600000) said.shift()
      for (const [k, at] of recent) if (t - at > dupMs) recent.delete(k)
      const last = said.length ? said[said.length - 1] : -Infinity
      const why = t - last < gapMs ? 'gap' : said.length >= perHour ? 'hour' : recent.has(text) ? 'duplicate' : null
      if (why) { held++; return { ok: false, why } }
      said.push(t); recent.set(text, t); return { ok: true }
    },
    stats: () => ({ sentLastHour: said.length, held, gapMs, perHour })
  }
}

module.exports = { compose, createBudget, nice, cap, WHY, LINE_KINDS: Object.keys(L) }
