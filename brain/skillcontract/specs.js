// brain/skillcontract/specs: the contract of each core skill used on an iron trip (issue #443, roadmap #439): goto, gather, craft, smelt, store, fetch.
// A spec is plain data plus pure functions over an `env` (the readers the host supplies: autopilot/skills.js builds one from S and the bot; tests build one from a fixture):
//
//   check(args)                      PRECONDITIONS, read from the world before any expensive work -> { ok: true, ctx? } | a rejection (reasons.reject). Cheap and side-effect free.
//   predict(args, before, ctx)       PREDICTION: what the world should show if it works (recorded in the `skill` record as `expect`; kept small)
//   claim(value, args)               what the code that acted said, read from its return value: { ok, amount? }
//   verify({ args, before, after, delta, notes, ctx, claim })   the post-condition, read from the world -> { fraction 0..1|null, measuredAmount, channels, evidence }
//   reject(pre, args)                the legacy-shaped return value for a rejected call (0 / false / { ok: false }): callers written before the contract keep working
//   reconcile(value, verdict, ...)   optional: the value a caller should get when the world disagrees with the claim (smelt); default = the legacy value unchanged
//   diagnose / recover               in run.js (shared): cause and the one next option
//
// A check FAILS OPEN: when the host cannot read something, the spec says ok (the skill runs as it always did) and the gap is visible as `verified: 'self'`.
// The env readers used (all optional): mc, inv, freeSlots, pos, recipesOf, tableOk, furnaceOk, fuelPlan, smeltOf, blocksMatching, visibleTargets, goalTarget, zoneRefuses, arrived,
// container, isPrivate. Their meaning is documented where they are built (autopilot/skills.js `contractEnv`).
'use strict'
const { planCraft } = require('./craftplan')
const { reject } = require('./reasons')
const { gained } = require('./delta')

const TIER = { wooden: 1, golden: 1, stone: 2, iron: 3, diamond: 4, netherite: 5 }
const tierOf = (n) => TIER[String(n).split('_')[0]] || 9
const CONTAINER = /(^|_)(chest|barrel|shulker_box)$|^trapped_chest$/
// "Taking from shared chests is fine for common crop food; for anything else ask first" (CLAUDE.md, rules of the shared world)
const { CROP_FOOD } = require('../memory/world/rules')
const clamp01 = (x) => Math.max(0, Math.min(1, x))
const sum = (o) => Object.values(o || {}).reduce((s, x) => s + x, 0)

function makeSpecs(env = {}) {
  const inv = () => { try { return (env.inv && env.inv()) || {} } catch { return {} } }
  const recipesOf = (n) => { try { return env.recipesOf ? env.recipesOf(n) : null } catch { return null } }

  // ---------------------------------------------------------------- goto
  const goto = {
    id: 'goto', version: 1, owner: 'autopilot/skills', trace: 'notable',
    requires: ['body', 'target:reachable', 'rule:work-zone'],
    predicts: 'the bot stands within the goal (or nearer than it began) when the call ends',
    verifies: ['position'],
    check({ goal }) {
      if (env.pos && !env.pos()) return reject('no-body')
      const tg = env.goalTarget && env.goalTarget(goal)
      if (tg) {
        if (!Number.isFinite(tg.x) || !Number.isFinite(tg.z) || (tg.y != null && !Number.isFinite(tg.y))) return reject('bad-args', { why: 'the goal has no usable coordinates' })
        if (tg.y != null && (tg.y < -64 || tg.y > 320)) return reject('unreachable', { why: `y ${tg.y} is outside the world` })
        if (env.zoneRefuses && env.zoneRefuses(tg)) return reject('forbidden', { why: 'outside work zone', note: 'the work zone (brain/state/zone.json) forbids it' })       // the legacy refusal's own words: callers and tests match them
      }
      return { ok: true, ctx: { tg } }
    },
    predict({ opts }, before, ctx) { return { arrive: ctx && ctx.tg ? [Math.round(ctx.tg.x), ctx.tg.y != null ? Math.round(ctx.tg.y) : null, Math.round(ctx.tg.z)] : 'goal', ms: opts && opts.ms || undefined } },
    claim: (value) => ({ ok: !!(value && value.ok) }),
    verify({ args, before, after, ctx }) {
      const tg = ctx && ctx.tg, arrived = env.arrived ? env.arrived(args.goal) : null
      if (!before.pos || !after.pos || (arrived == null && !tg)) return { fraction: null, channels: [], evidence: {} }
      const dist = (p) => tg ? Math.hypot(tg.x - p[0], tg.z - p[2]) : null
      const d0 = dist(before.pos), d1 = dist(after.pos)
      let fraction
      if (arrived === true) fraction = 1
      else if (d0 != null && d0 > 0.5 && d1 < d0 - 1) fraction = clamp01((d0 - d1) / d0) * 0.95 + 0.01       // nearer, not there: partial
      else fraction = 0
      return { fraction, channels: ['position'], evidence: { arrived: arrived === null ? undefined : arrived, from: d0 != null ? Math.round(d0) : undefined, left: d1 != null ? Math.round(d1) : undefined } }
    },
    // the legacy shape of a refusal ({ ok: false, why }): callers print `r.err || r.why`. The code is on r.contract (not enumerable) and S.contract.last('goto')
    reject: (pre) => ({ ok: false, why: pre.why }),
    traceArgs: (a) => ({ ms: a.opts && a.opts.ms, dig: !!(a.opts && a.opts.dig) })
  }

  // ---------------------------------------------------------------- gather
  const dropsOf = (blocks) => {
    const out = new Set()
    for (const b of blocks) for (const id of b.drops || []) { const it = env.mc && env.mc.items && env.mc.items[id]; if (it) out.add(it.name) }
    return [...out]
  }
  const gather = {
    id: 'gather', version: 1, owner: 'autopilot/skills', trace: 'live',
    requires: ['tool:harvest', 'bag:room', 'target:visible'],
    predicts: 'the bag gains the matching blocks\' drops, one per block, up to the count asked',
    verifies: ['inventory'],
    check({ what, count, opts }) {
      if (!what || !(count > 0)) return { ok: true, skip: true }
      try { if (opts && typeof opts.stopWhen === 'function' && opts.stopWhen()) return { ok: true, skip: true } } catch { /* the caller's own condition: leave it to the skill */ }
      const blocks = env.blocksMatching ? env.blocksMatching(what) : null
      const have = inv()
      const free = env.freeSlots ? env.freeSlots() : null
      let seenN, anchor      // context for the learner (brain/skilllearn, #451): how many matching blocks are in view, and where the nearest one is
      if (free != null && free <= 1) return reject('no-room', { have: { freeSlots: free }, need: { freeSlots: 2 } })
      if (env.visibleTargets) {
        const seen = env.visibleTargets(what, opts || {})
        if (seen) { seenN = seen.length; const p = seen[0] && seen[0].position; if (p && [p.x, p.y, p.z].every(Number.isFinite)) anchor = [Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)] }
        if (seen && !seen.length) return reject('no-target', { why: 'none of the matching blocks is in view' })
        // tool: the rule S.mine applies to each block (a block with a harvest list drops nothing without one of those tools), applied to what is actually in view before the walk, not after it
        if (seen && seen.length) {
          const canMine = (b) => env.canMine ? env.canMine(b) : !b.harvestTools || !Object.keys(b.harvestTools).length || Object.keys(b.harvestTools).some(id => env.mc && env.mc.items[id] && have[env.mc.items[id].name] > 0)
          if (!seen.some(canMine)) {
            const want = new Set()
            for (const b of seen) for (const id of Object.keys(b.harvestTools || {})) { const it = env.mc && env.mc.items[id]; if (it) want.add(it.name) }
            const list = [...want].sort((x, y) => tierOf(x) - tierOf(y))
            return reject('missing-tool', { need: list.slice(0, 6), have: Object.keys(have).filter(n => /_(pickaxe|axe|shovel|hoe)$/.test(n)).slice(0, 8), item: list[0], why: list.length ? `needs one of ${list.slice(0, 3).join(', ')}` : 'no tool in the bag can harvest it' })
          }
        }
      }
      return { ok: true, ctx: { drops: dropsOf(blocks || []), seen: seenN, anchor } }
    },
    predict({ count }, before, ctx) { const d = ctx && ctx.drops || []; return d.length ? { gain: { [d.slice(0, 3).join('|')]: count } } : { gain: 'drops unknown' } },
    claim: (value) => ({ ok: value > 0, amount: Number(value) || 0 }),
    verify({ args, delta, ctx }) {
      const drops = ctx && ctx.drops || []
      if (!drops.length || !delta.readable.inventory) return { fraction: null, channels: [], evidence: {} }
      const got = gained(delta, drops)
      return { fraction: clamp01(got / args.count), measuredAmount: got, channels: ['inventory'], evidence: { gain: got, asked: args.count } }
    },
    reject: () => 0,
    traceArgs: (a) => ({ count: a.count, what: a.what instanceof RegExp ? a.what.source.slice(0, 40) : Array.isArray(a.what) ? a.what.slice(0, 4).join('|') : String(a.what).slice(0, 40) })
  }

  // ---------------------------------------------------------------- craft
  const craft = {
    id: 'craft', version: 1, owner: 'autopilot/skills', trace: 'live',
    requires: ['recipe', 'ingredients', 'station:table'],
    predicts: 'the bag holds the count asked of the item',
    verifies: ['inventory'],
    check({ name, count, opts }) {
      if (!name || !(count > 0)) return { ok: true, skip: true }
      const have = inv()
      if ((have[name] || 0) >= count) return { ok: true, skip: true }
      if (!recipesOf(name)) return { ok: true, ctx: { had: have[name] || 0 } }      // no recipe source: cannot judge, let it run
      const plan = planCraft({ item: name, count, have, recipesOf: (n) => recipesOf(n), tableOk: !!(env.tableOk && env.tableOk()), allowTable: !(opts && opts.noTable) })
      if (plan.noRecipe) return reject('bad-args', { why: `no recipe makes ${name}`, missing: plan.missing })
      if (!plan.ok) {
        const m = plan.missing[0]
        return reject('missing-ingredient', { missing: plan.missing.slice(0, 6), need: Object.fromEntries(plan.missing.slice(0, 6).map(x => [x.name, x.count])), have: { [m.name]: have[m.name] || 0 }, why: `${m.count} ${m.name} short for ${count} ${name}` })
      }
      return { ok: true, ctx: { had: have[name] || 0, table: plan.needsTable } }
    },
    predict({ name, count }, before, ctx) { return { gain: { [name]: Math.max(0, count - (ctx && ctx.had || 0)) } } },
    claim: (value) => ({ ok: value === true }),
    verify({ args, before, delta }) {
      if (!delta.readable.inventory) return { fraction: null, channels: [], evidence: {} }
      const need = Math.max(1, args.count - (before.inv[args.name] || 0)), got = Math.max(0, delta.inv[args.name] || 0)
      return { fraction: clamp01(got / need), measuredAmount: got, channels: ['inventory'], evidence: { gain: got, need } }
    },
    reject: () => false,
    traceArgs: (a) => ({ name: a.name, count: a.count })
  }

  // ---------------------------------------------------------------- smelt
  const smelt = {
    id: 'smelt', version: 1, owner: 'autopilot/skills', trace: 'live',
    requires: ['input', 'fuel', 'station:furnace'],
    predicts: 'the bag gains one smelted item per input, and the input is gone',
    verifies: ['inventory'],
    check({ input, n, opts }) {
      const have = inv(), want = Math.min(n, have[input] || 0)
      if (!input || !(n > 0)) return { ok: true, skip: true }
      const out = env.smeltOf && env.smeltOf[input]
      if (env.smeltOf && !out) return reject('bad-args', { why: `${input} does not smelt` })
      if (want <= 0) return reject('missing-ingredient', { missing: [{ name: input, count: n }], need: { [input]: n }, have: { [input]: have[input] || 0 }, why: `no ${input} in the bag` })
      if (env.fuelPlan && !env.fuelPlan(want, opts || {})) return reject('no-fuel', { have: {}, why: 'nothing in the bag burns' })
      if (env.furnaceOk && !env.furnaceOk()) {
        const plan = recipesOf('furnace') ? planCraft({ item: 'furnace', count: 1, have, recipesOf, tableOk: !!(env.tableOk && env.tableOk()) }) : { ok: true }
        if (!plan.ok) return reject('no-station', { item: 'furnace', missing: plan.missing, why: 'no furnace known or in the bag, and one cannot be made' })
      }
      return { ok: true, ctx: { want, out, had: have[out] || 0 } }
    },
    predict({ input }, before, ctx) { return { gain: { [ctx && ctx.out || '?']: ctx && ctx.want || 0 }, loss: { [input]: ctx && ctx.want || 0 }, ms: (ctx && ctx.want || 0) * 10500 } },
    claim: (value) => ({ ok: value > 0, amount: Number(value) || 0 }),
    verify({ args, delta, ctx }) {
      if (!ctx || !ctx.out || !delta.readable.inventory) return { fraction: null, channels: [], evidence: {} }
      const got = Math.max(0, delta.inv[ctx.out] || 0, args?.receipt?.collected || 0)
      return { fraction: clamp01(got / Math.max(1, ctx.want)), measuredAmount: got, channels: ['inventory'], evidence: { gain: got, want: ctx.want, out: ctx.out } }
    },
    // the furnace said N and the bag shows fewer (takeOutput failed after the count was read): the caller gets what is really in the bag. Not when the output is also burnt as fuel.
    reconcile(value, verdict, args, ctx, fuelNames) {
      if (!verdict.falseSuccess || !ctx || !ctx.out || (fuelNames || []).includes(ctx.out)) return value
      return Math.max(0, verdict.measuredAmount || 0)
    },
    reject: () => 0,
    traceArgs: (a) => ({ input: a.input, n: a.n })
  }

  // ---------------------------------------------------------------- storage
  const boxCheck = (pos, verb) => {
    const c = env.container ? env.container(pos) : undefined
    if (c === undefined) return null
    if (!c) return reject('unreachable', { why: 'the chest is not loaded or not there', have: {} })
    if (!CONTAINER.test(c.name)) return reject('bad-args', { why: `${c.name} is not a container` })
    if (!c.inReach || !c.canSee) return reject('unreachable', { why: !c.inReach ? `${c.name} is ${Math.round(c.dist || 0)} blocks away` : `no clear view of the ${c.name}`, have: { dist: c.dist != null ? Math.round(c.dist * 10) / 10 : undefined } })
    return null
  }
  const wantedOf = (items, have) => {
    const out = {}
    for (const it of items || []) { if (!it || !it.name) continue; const n = it.count > 0 ? Math.min(it.count, have[it.name] || 0) : (have[it.name] || 0); if (n > 0) out[it.name] = n }
    return out
  }
  const boxVerify = (sign) => ({ args, delta, ctx }) => {
    const want = sum(ctx && ctx.want)
    if (!want) return { fraction: null, channels: [], evidence: {} }
    // the container is the independent read; the bag is the second
    const names = Object.keys(ctx.want)
    let moved, channels
    if (delta.readable.world) { moved = names.reduce((s, n) => s + Math.max(0, sign * (delta.box[n] || 0)), 0); channels = ['world'] }
    else if (delta.readable.inventory) { moved = names.reduce((s, n) => s + Math.max(0, -sign * (delta.inv[n] || 0)), 0); channels = ['inventory'] }
    else return { fraction: null, channels: [], evidence: {} }
    return { fraction: clamp01(moved / want), measuredAmount: moved, channels, evidence: { moved, want } }
  }
  const store = {
    id: 'store', version: 1, owner: 'autopilot/skills', trace: 'live',
    requires: ['container:reachable', 'bag:items'],
    predicts: 'the container gains the items and the bag loses them',
    verifies: ['world', 'inventory'],
    check({ pos, items }) {
      const bad = boxCheck(pos, 'store'); if (bad) return bad
      const want = wantedOf(items, inv())
      if (!sum(want)) return reject('missing-ingredient', { why: 'none of the items is in the bag', missing: (items || []).slice(0, 4).map(i => ({ name: i.name, count: i.count || 1 })), need: {}, have: {} })
      return { ok: true, ctx: { want } }
    },
    predict(args, before, ctx) { return { loss: ctx && ctx.want } },
    claim: (value) => ({ ok: value > 0, amount: Number(value) || 0 }),
    verify: boxVerify(1),
    reject: () => 0,
    traceArgs: (a) => ({ items: (a.items || []).slice(0, 6).map(i => i.name) })
  }
  const fetch = {
    id: 'fetch', version: 1, owner: 'autopilot/skills', trace: 'live',
    requires: ['container:reachable', 'permission:take'],
    predicts: 'the bag gains the items and the container loses them',
    verifies: ['world', 'inventory'],
    check({ pos, items, allowed, shared }) {
      const names = (items || []).map(i => i && i.name).filter(Boolean)
      if (!names.length) return { ok: true, skip: true }
      // never a private chest; and only common crop food from a shared one unless the caller holds a permission (Walter's rule 4 and "ask first")
      if (env.isPrivate && env.isPrivate(pos)) return reject('forbidden', { why: 'a private chest is never taken from', note: 'private chest: never' })
      if (allowed !== true && !names.every(n => CROP_FOOD.test(n))) return reject('forbidden', { why: 'only common crop food may be taken from a shared chest unasked', note: `ask before taking ${names.filter(n => !CROP_FOOD.test(n)).slice(0, 3).join(', ')}` })
      if (allowed !== true && shared !== true) return reject('forbidden', { why: 'confirm the chest is shared before taking food' })
      const bad = boxCheck(pos, 'fetch'); if (bad) return bad
      const want = {}
      for (const it of items) if (it && it.name) want[it.name] = it.count > 0 ? it.count : 1
      const room = env.freeSlots ? env.freeSlots() : null
      if (room != null && room < 1) return reject('no-room', { have: { freeSlots: room }, need: { freeSlots: 1 } })
      return { ok: true, ctx: { want } }
    },
    predict(args, before, ctx) { return { gain: ctx && ctx.want } },
    claim: (value) => ({ ok: value > 0, amount: Number(value) || 0 }),
    verify: boxVerify(-1),
    reject: () => 0,
    traceArgs: (a) => ({ items: (a.items || []).slice(0, 6).map(i => i.name) })
  }

  return { goto, gather, craft, smelt, store, fetch }
}

// a spec as the contract's SkillSpec (brain/contracts/schema.js): what a planner's menu shows. `v` is the contract version of that type.
function toSkillSpec(spec, v = 1) {
  return { v, id: spec.id, version: spec.version, requires: spec.requires.slice(), predicts: { text: spec.predicts }, verifies: spec.verifies.slice(), owner: spec.owner }
}

module.exports = { makeSpecs, toSkillSpec, CROP_FOOD, CONTAINER, tierOf }
