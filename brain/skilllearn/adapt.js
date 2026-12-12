// brain/skilllearn/adapt: turns what the skill contract measured (brain/skillcontract run.js result + the call's arguments) into the flat attempt the model learns from (issue #451). Pure.
// Context is read from the world and the measurement, never from what the skill claimed:
//   terrain   'level' | 'sloped' | 'steep' | 'unknown'   the ground the work started on (height range of the columns around the bot) or, for a walk, rise over run
//   richness  'rich' | 'thin' | 'depleted' | 'unknown'   how many matching blocks were in view when a gather began (the same rule the skill's own check uses)
//   siteId    a 16 x 8 x 16 cell of where the work is (the nearest target, the destination, or else where the bot stood)
'use strict'
const S = require('./stats')

const bucket = (p) => Array.isArray(p) && p.length >= 3 && p.every(S.num) ? `${Math.floor(p[0] / 16)},${Math.floor(p[1] / 8)},${Math.floor(p[2] / 16)}` : null

/** @param {{relief?:number|null, slope?:number|null}} o  relief = height range (blocks) of the ground columns around the start; slope = |rise| / run of a walk */
function classifyTerrain({ relief = null, slope = null } = {}) {
  if (S.num(relief)) return relief <= 1 ? 'level' : relief <= 4 ? 'sloped' : 'steep'
  if (S.num(slope)) return slope < 0.12 ? 'level' : slope < 0.6 ? 'sloped' : 'steep'
  return 'unknown'
}

// matching blocks in view when a gather began. A gather with nothing in view is refused before it starts (and never reaches the learner), so 'depleted' here means "one left".
function richnessOf(seen) {
  if (!S.num(seen) || seen < 0) return 'unknown'
  return seen <= 1 ? 'depleted' : seen <= 4 ? 'thin' : 'rich'
}

const whatName = (w) => w instanceof RegExp ? w.source.replace(/\\b|\^|\$|\(\?:|[()\\]/g, '').slice(0, 40) : Array.isArray(w) ? w.slice(0, 4).join('+').slice(0, 40) : String(w == null ? 'any' : w).slice(0, 40)
function subjectOf(skill, args = {}) {
  switch (skill) {
    case 'gather': return whatName(args.what)
    case 'craft': return String(args.name || 'any').slice(0, 40)
    case 'smelt': return String(args.input || 'any').slice(0, 40)
    case 'store': case 'fetch': return (args.items || []).map(i => i && i.name).filter(Boolean).sort().slice(0, 3).join('+').slice(0, 40) || 'any'
    default: return 'any'
  }
}

/** What is known when the call starts: skill, subject, where, the ground, how rich. `helpers.relief()` reads the ground (null when it cannot); `helpers.dim()` the dimension. */
function beginFields({ skill, args, before, ctx }, helpers = {}) {
  const anchor = (ctx && (ctx.anchor || (ctx.tg && [ctx.tg.x, ctx.tg.y, ctx.tg.z]))) || (before && before.pos) || null
  let relief = null
  if (skill !== 'goto') { try { relief = helpers.relief ? helpers.relief() : null } catch { relief = null } }
  let dim; try { dim = helpers.dim ? helpers.dim() : undefined } catch { dim = undefined }
  return {
    skill, subject: subjectOf(skill, args), siteId: bucket(Array.isArray(anchor) ? anchor : null) || undefined, dim: dim || 'overworld',
    terrain: classifyTerrain({ relief }), richness: skill === 'gather' ? richnessOf(ctx && ctx.seen) : 'unknown'
  }
}

/** What is known when it ends: the outcome and the measured amounts, from the contract's result (`res`). */
function endFields({ result: res, args = {}, delta = null }) {
  if (!res) return null
  const ev = res.evidence || {}, f = { skill: res.skill, ran: res.ran !== false, status: res.status, verified: res.verified, cause: res.cause || res.code, ms: res.ms }
  const n = (x) => S.num(x) ? x : null
  switch (res.skill) {
    case 'goto': {
      const from = n(ev.from), left = n(ev.left), walked = n(ev.walked)
      f.units = Math.max(1, from != null ? from : walked != null ? walked : 1)
      f.asked = from; f.gain = from != null && left != null ? Math.max(0, from - left) : null
      if (walked != null && walked >= 4) f.terrain = classifyTerrain({ slope: Math.abs(S.num(ev.dy) ? ev.dy : 0) / walked })
      f.trivial = (from != null ? from : walked != null ? walked : 0) < 3
      break
    }
    case 'gather': f.units = args.count; f.gain = n(ev.gain); f.asked = n(ev.asked) || args.count; break
    case 'craft': f.units = n(ev.need) || args.count; f.gain = n(ev.gain); f.asked = n(ev.need) || args.count; break
    case 'smelt': f.units = n(ev.want) || args.n; f.gain = n(ev.gain); f.asked = n(ev.want) || args.n; break
    case 'store': case 'fetch': f.units = 1; f.gain = n(ev.moved); f.asked = n(ev.want); break
    default: f.units = 1; f.gain = null; f.asked = null
  }
  f.units = Math.max(1, S.num(f.units) ? f.units : 1)
  return f
}

module.exports = { classifyTerrain, richnessOf, subjectOf, beginFields, endFields, bucket }
