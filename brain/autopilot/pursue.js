// brain/autopilot/pursue.js: long goals by recipe tree (Walter 2026-11-04: plain iron pickaxes are inefficient -> enchanting).
// A goal is an item. Its recipe tree comes from minecraft-data, so nothing per item is hard-coded except how raw things are obtained
// (SOURCES: which ore at which depth, which mob drops it, which plant). The step picks the first missing raw material it can get now,
// gets it with the existing primitives (tunnel at the ore's depth, hunt, gather), and crafts upward whenever a level becomes craftable.
// Goals live in brain/state/goals.json: ["enchanting_table", "diamond_pickaxe", ...] (first unmet one is pursued).
const fs = require('fs')
const { altIngredients } = require('./plankvariants')
const DEFER_MS = 10 * 60000          // a deferral from the forward model (brain/autopilot/forward.js) is a cooldown like the other waits below
// free bag slots a run needs (physics lab, Wave 19C): a kill drops leather and beef, and a craft at the bag's own crafting table needs the
// table's slot back beside its product. With a full bag the drops and the portable table were left lying on the ground (rule 4: no item piles).
const BAG_ROOM = 3
const PLANKS_RE = /_planks$/

const SOURCES = {
  diamond: { ore: /^(deepslate_)?diamond_ore$/, y: -54, tool: 3 },
  lapis_lazuli: { ore: /^(deepslate_)?lapis_ore$/, y: -2, tool: 2 },
  redstone: { ore: /^(deepslate_)?redstone_ore$/, y: -54, tool: 3 },
  raw_iron: { ore: /^(deepslate_)?iron_ore$/, y: 16, tool: 2 },
  raw_gold: { ore: /^(deepslate_)?gold_ore$/, y: -16, tool: 3 },
  coal: { ore: /^(deepslate_)?coal_ore$/, y: 48, tool: 1 },
  emerald: { ore: /^(deepslate_)?emerald_ore$/, y: 100, tool: 3 },
  obsidian: { ore: /^obsidian$/, y: -40, tool: 4 },            // found by lava pools deep down; needs a diamond pickaxe
  leather: { mob: /^cow$/ }, feather: { mob: /^chicken$/ }, string: { mob: /^(spider|cave_spider)$/ }, white_wool: { mob: /^sheep$/ },
  sugar_cane: { plant: /^sugar_cane$/ }, wheat: { plant: /^wheat$/ }
}
const SMELT = { iron_ingot: 'raw_iron', gold_ingot: 'raw_gold' }

function getParsedRecipes(mc, name) {
  const it = mc.itemsByName[name]
  const rs = it ? mc.recipes[it.id] : null
  if (!rs || !rs.length) return null
  const parsed = new Array(rs.length)
  for (let ri = 0; ri < rs.length; ri++) {
    const r = rs[ri]
    const m = {}
    const add = (id) => {
      if (id == null || id === -1) return
      const i = typeof id === 'object' ? (id.id ?? id[0]) : id
      const n = mc.items[i] && mc.items[i].name
      if (n) m[n] = (m[n] || 0) + 1
    }
    if (r.inShape) for (let row = 0; row < r.inShape.length; row++) for (let col = 0; col < r.inShape[row].length; col++) add(r.inShape[row][col])
    if (r.ingredients) for (let j = 0; j < r.ingredients.length; j++) add(r.ingredients[j])
    parsed[ri] = { m, keys: Object.keys(m), out: (r.result && r.result.count) || 1 }
  }
  return parsed
}

module.exports = function pursue(G, S, M, api, log, helpers) {
  const bot = S.bot, { goals } = S, v = S.v
  const st = G.state
  const mc = require('minecraft-data')(bot.version)
  const note = (m) => { try { G.note(m) } catch { log('PURSUE', m) } }
  const file = api.statePath('goals.json')
  const goalList = () => { try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return [] } }
  const cnt = (n) => S.count(n)
  // planks the bag holds or can make: the planks and 4 for every block of that species' wood, the plain log (the 1.21.6 data's only planks
  // recipe) and the stripped logs and woods of the Earth map too (plankvariants.js). Counting plain logs only, a bag of oak_wood planned a chest
  // from cherry_log (the first of the twelve planks recipes) and blamed a pickaxe (physics lab PR1a/PR1b, Wave 19C).
  const woodOf = (name) => { const rs = getParsedRecipes(mc, name); return [...new Set([...(rs ? rs.flatMap(r => r.keys) : []), ...altIngredients(name)])] }
  const haveOf = (name, countCache) => {
    let c = countCache ? countCache.get(name) : undefined
    if (c === undefined) {
      c = cnt(name)
      if (PLANKS_RE.test(name)) for (const w of woodOf(name)) c += 4 * cnt(w)
      if (countCache) countCache.set(name, c)
    }
    return c
  }
  // The forward model (issue #455, docs/FORWARD-MODEL.md): off unless AUTOPILOT_FORWARD=shadow|on (or brain/state/forward-shadow|forward-on). With it off `FW.consider` returns null at once
  // (nothing is read, written or changed) and this step is what it always was. A missing or broken module is the same: pursue runs its own path.
  const FW = (helpers && helpers.forward !== undefined) ? helpers.forward : (() => { try { return require('./forwards')(G, S, M, api, log) } catch (e) { log('PURSUE', 'forward model not loaded: ' + e.message); return null } })()
  // The project graph (issue #456, docs/PROJECTS.md): off unless AUTOPILOT_PROJECTS=shadow|on (or brain/state/projects-shadow|projects-on). With it off `PJ.pursueGoal()` returns null at once and `current()` is what it always was.
  // On, a project's next ready stock leaf that this step can source comes first, as a goal like any other; nothing else about the step changes.
  const PJ = (helpers && helpers.projects !== undefined) ? helpers.projects : (() => { try { return require('./projects')(G, S, M, api, log) } catch (e) { log('PURSUE', 'project graph not loaded: ' + e.message); return null } })()
  if (PJ && G) G.projects = PJ          // always the current instance: a hot reload builds a new one, and the old one must not keep answering hand control
  // the step's reason, which the journal's result line carries (goals.js stepEnd reads G.stepWhy): what pursue is waiting on, or why the run failed
  const why = (w) => { G.stepWhy = w }
  // mobs a chase must not pick: an animal standing in one of our built pens is livestock (skills.js S.penned, which S.animals skips too), and a
  // mob a chase left alive is dropped for 10 min (no path to it: the next run would chase the same one again and stall)
  const livestock = (x) => !!(S.penned && S.penned(x))
  const dropped = new Map()
  // a walk pursue waits on: the reason names it while it runs, and the goal log says how it ended (a walk that times out is not silent)
  async function walk(g, ms, what, plain = false) {
    why(`walking to the ${what}`)
    const w = await S.goto(g, { dig: false, ms, ...(plain ? { escalate: false } : {}) }), ok = !!(w && w.ok), err = (w && (w.err || w.why)) || 'no reason'
    if (!ok) why(`walk to the ${what} failed (${err})`)
    note(`pursue: walk to the ${what} ${ok ? 'arrived' : 'failed (' + err + ')'}`)
    return ok
  }

  // the cheapest recipe for an item (fewest distinct ingredients, prefer ones we already hold)
  function recipeOf(name, countCache) {
    const rs = getParsedRecipes(mc, name)
    if (!rs) return null
    let best = null, bestScore = Infinity
    for (let i = 0; i < rs.length; i++) {
      const r = rs[i], keys = r.keys
      let score = 0
      for (let j = 0; j < keys.length; j++) {
        const c = haveOf(keys[j], countCache)
        if (!c) {
          score++
          if (score >= bestScore) break
        }
      }
      if (score < bestScore) {
        best = { m: r.m, out: r.out, score }
        bestScore = score
        if (bestScore === 0) break
      }
    }
    return best
  }
  // walk the tree: returns the raw materials still missing, as [{name, n}]
  function missing(name, n, depth = 0, seen = new Set(), countCache = new Map()) {
    const have = haveOf(name, countCache)
    if (have >= n) return []
    const short = n - have
    if (SMELT[name]) return missing(SMELT[name], short, depth + 1, seen, countCache)
    if (SOURCES[name] || depth > 6 || seen.has(name)) return [{ name, n: short }]
    const r = recipeOf(name, countCache); if (!r) return [{ name, n: short }]
    seen = new Set([...seen, name])
    const times = Math.ceil(short / r.out), out = []
    for (const [k, c] of Object.entries(r.m)) out.push(...missing(k, c * times, depth + 1, seen, countCache))
    return out
  }
  // craft upward: try the goal, then its intermediates, whenever ingredients are present
  // `above`: the items higher up this tree. A recipe that eats one of them is a cycle (iron_nugget <- iron_ingot while short of iron_ingot):
  // following it unpacked a needed ingot into nine nuggets (physics lab PR1c, Wave 19C), so such an intermediate is not crafted.
  async function craftUp(name, n, depth = 0, above = new Set()) {
    if (cnt(name) >= n || depth > 6) return cnt(name) >= n
    if (SMELT[name] && cnt(SMELT[name])) {
      const k = Math.min(cnt(SMELT[name]), n - cnt(name)), w = `smelting ${k} ${SMELT[name]} for ${name} in a furnace`
      why(w); note(`pursue: ${w}`); await S.smelt(SMELT[name], k)
    }
    // planks one wood block at a time: S.craft makes a batch from one log or wood variant, and an Earth-map bag mixes them (1 oak_wood +
    // 1 stripped_oak_wood made no 8 planks for a chest, physics lab PR1a, Wave 19C)
    if (PLANKS_RE.test(name)) {
      for (let i = 0; i < 64 && cnt(name) < n; i++) { const b = cnt(name); await S.craft(name, b + 1); if (cnt(name) <= b) break }
      return cnt(name) >= n
    }
    const r = recipeOf(name)
    if (r && Object.keys(r.m).some(k => above.has(k))) return cnt(name) >= n
    const up = new Set(above).add(name)
    if (r) for (const [k, c] of Object.entries(r.m)) await craftUp(k, c * Math.ceil((n - cnt(name)) / r.out), depth + 1, up)
    if (r) await S.craft(name, n)
    return cnt(name) >= n
  }
  const ironUnitsLow = () => (cnt('raw_iron') + cnt('iron_ingot') + cnt('iron_block') * 9) < 32   // the iron step mines while below this
  // can this step get the item at all? a raw source it knows, a smelt of one, or a recipe whose every ingredient it can get (the project graph plans with this, it never asks the step to try)
  function canSource(name, depth = 0, countCache = new Map()) {
    if (SOURCES[name] || (SMELT[name] && canSource(SMELT[name], depth + 1, countCache))) return true
    if (depth > 6) return false
    const r = recipeOf(name, countCache); return !!r && Object.keys(r.m).length > 0 && Object.keys(r.m).every(k => canSource(k, depth + 1, countCache))
  }
  if (PJ && PJ.bind) PJ.bind({ supports: (item) => canSource(item) })
  function current(pj = PJ ? PJ.pursueGoal() : null) { if (pj) return { name: pj[0], n: pj[1], project: true }; for (const g of goalList()) { const [name, n] = Array.isArray(g) ? g : [g, 1]; if (cnt(name) < n && !(st.goalsDone || []).includes(name)) return { name, n } } return null }

  // the pickaxe each tool tier needs (SOURCES[..].tool): a goal blocked by tier pursues that pickaxe first
  const TIER_PICK = { 2: 'stone_pickaxe', 3: 'iron_pickaxe', 4: 'diamond_pickaxe' }
  function need() {
    // Even shadow projects refresh their graph and record offers on each poll.
    const pj = PJ ? PJ.pursueGoal() : null
    return helpers.daylightOk() && S.toolTier('pickaxe') >= 2 && S.count('torch') >= 12 && S.foodPoints() >= 6 && !!current(pj)
  }
  const step = { id: 'pursue', forward: FW, budget: 600000, cool: 120000, need, run: async () => { try { return await work(current(), 0) } finally { try { if (FW) FW.sweep() } catch { /* an observer */ } } } }
  async function work(goal, depth) {
    if (!goal) { why('no goal left to pursue'); return false }
    if (S.freeSlots() < BAG_ROOM) { why(`bag full (${S.freeSlots()} free slots): nothing gathered, hunted or crafted until it is emptied`); note(`pursue ${goal.name}: bag full, ${S.freeSlots()} free slots`); return false }
    if (await craftUp(goal.name, goal.n)) return made(goal, depth)
    const miss = missing(goal.name, goal.n)
    const plan = miss.map(m => ({ ...m, src: SOURCES[m.name] })).filter(m => m.src)
    note(`pursue ${goal.name}: missing ${miss.map(m => m.n + ' ' + m.name).join(', ') || 'nothing raw'}`)
    // the first raw material we can get with the tools we have now
    // iron-tier ores are searched for with the stone pickaxe: the iron one is made in the tunnel only when such an ore is in sight (Walter 2026-11-06)
    // (what the tunnel needs to make it there, mining.js: 3 ingots and a stick, and the bag's own table to craft the 3x3 recipe at, deep
    // under any table; with raw iron or no table it dug a 30-block diamond tunnel past a diamond it could not mine, physics lab PR3a/PR3e, Wave 19C)
    const ironPickInTunnel = () => S.count('iron_ingot') >= 3 && S.has('stick') && S.has('crafting_table')
    const next = plan.find(m => !m.src.tool || S.toolTier('pickaxe') >= m.src.tool || (m.src.tool === 3 && S.toolTier('pickaxe') >= 2 && ironPickInTunnel()))
    if (!next) {
      // nothing missing that this step can source (wood, say): say so, never "needs a better pickaxe for" an empty list (physics lab PR1b, Wave 19C)
      if (!plan.length) { const w = `no source for ${miss.map(m => m.n + ' ' + m.name).join(', ')}`; why(w); note(`pursue ${goal.name}: ${w}`); return false }
      const tierNeed = Math.min(...plan.map(m => m.src.tool || 0)), pick = TIER_PICK[tierNeed]
      if (pick && depth < 2 && pick !== goal.name && cnt(pick) === 0) { note(`pursue ${goal.name}: needs a ${pick} first`); return work({ name: pick, n: 1 }, depth + 1) }
      why(`blocked: needs a better pickaxe for ${plan.map(m => m.name).join(', ')}`)
      note(`pursue ${goal.name}: blocked (needs a better pickaxe for ${plan.map(m => m.name).join(', ')})`); return false
    }
    const src = next.src, before = cnt(next.name)
    // an ore in sight within 12 blocks, above its depth with no mine on record, is mined from where the bot stands: it needs no shaft and no descent.
    // The wait for the shaft and the descent below are for ore out of sight (physics lab PR1c keeps that case waiting). Work order step-pursue.
    const inSight = !!src.ore && Math.floor(bot.entity.position.y) > src.y + 6 && !(st.mine && st.mine.bottom) && (S.seen?.(src.ore, { radius: 12 }) || []).length > 0
    let fx = null, fxT0 = Date.now()
    if (src.ore && !inSight) {
      // with a mine, ores come from the iron step's trips (its stairs, its dusk and dawn rules, its 20-block tunnels): pursue's own walk
      // down by a cave route and 48-block tunnel kept it below at nightfall, and creepers at the shaft entry killed it (14:42)
      if (st.mine && st.mine.bottom && (st.mine.path || []).length > 3 && ironUnitsLow()) { why(`${next.name} comes from the mine trips`); note(`pursue ${goal.name}: ${next.name} comes from the mine trips`); G.cool.pursue = Date.now() + 20 * 60000; return false }
      // ores come through the one established shaft (the iron step digs it); without it, digging down from wherever the bot stands breached
      // new holes and ran into water
      if (!(st.mine && st.mine.bottom) && Math.floor(bot.entity.position.y) > src.y + 6) { why('waiting for the mine shaft'); note(`pursue ${goal.name}: waiting for the mine shaft`); G.cool.pursue = Date.now() + 10 * 60000; return false }
      // The forward model compares retrieving stock, revisiting a remembered mine, starting a branch (the default below) and deferring. In shadow mode it only records what it would do;
      // in on mode a decision that differs from the default is followed: one leg (a retrieve, a revisit, a deferral), then the next pick plans again from what that found.
      fx = FW ? FW.consider({ goal: goal.name, item: next.name, need: next.n, src }) : null
      if (fx && fx.act) { const r = await followForward(fx, goal, next, src, before); if (r !== undefined) return r }
      fxT0 = Date.now()
      const handoff = st.mine?.ladder && !!G.ironRoute?.trip()
      if (handoff) {
        const shaft = M.LD.shafts().find(q => q.id === st.mine.shaft)
        if (!shaft?.bottom || shaft.digging || shaft.by !== bot.username) {
          why('waiting for the expedition shaft')
          return false
        }
      }
      // through the established shaft first (no new surface breach), then deeper from its bottom
      if (st.mine && st.mine.bottom && Math.floor(bot.entity.position.y) > 56) { const e = v(...st.mine.entry), b = v(...st.mine.bottom); await walk(new goals.GoalNear(e.x, e.y, e.z, 2), 120000, 'shaft entry'); await walk(new goals.GoalNear(b.x, b.y, b.z, 2), 150000, 'shaft bottom') }
      if (Math.floor(bot.entity.position.y) > src.y + 6) {
        // Walter's taste (2026-11-10): one laddered shaft per area, no staircases. With a laddered shaft the way down to the ore's depth is the shaft
        // itself, extended with ladders from its bottom (the reviewer's HIGH finding: a 30-step stair from y46 to y14 at 07:55)
        const sh = st.mine && st.mine.ladder && M.LD ? M.LD.shafts().find(q => q.id === st.mine.shaft) : null
        if (sh && sh.bottom) {
          const bottom = v(...sh.bottom)
          if ((sh.digging && (handoff || sh.by !== bot.username || sh.targetY != null)) ||
              (handoff && sh.by !== bot.username)) { why('shaft in use'); return false }
          await M.LD.clearPlug(handoff ? { ...sh, expedition: true } : sh).catch(() => 0)
          if (Math.floor(bot.entity.position.y) > sh.bottom[1] + 1) { why(`riding the shaft down to y${sh.bottom[1]}`); const ride = await M.LD.down(sh).catch(() => false); note(`pursue: ride to the shaft bottom y${sh.bottom[1]} ${ride ? 'reached' : 'not reached'} from y${Math.floor(bot.entity.position.y)}`) }
          if (S.dist(bottom.offset(0.5, 0, 0.5)) < 4) {
            why(`digging the shaft down for ${next.name}`)
            if (handoff) {
              const current = M.LD.shafts().find(q => q.id === sh.id)
              if (!current?.bottom || current.digging || current.by !== bot.username || !bottom.equals(v(...current.bottom)) ||
                  !M.LD.inColumn(sh) || Math.floor(bot.entity.position.y) !== bottom.y || S.block(bottom)?.name !== 'ladder') {
                why('unverified expedition shaft bottom')
                return false
              }
            }
            const d = await M.LD.dig(bottom, src.y, handoff ? { into: sh, expedition: true, handoff } : { into: sh })
            note(`pursue: the shaft goes down to y${sh.bottom[1]} for ${next.name} (${d && d.end || 'done'})`)
            if (handoff) {
              const foot = d?.bottom && v(...d.bottom)
              if (!foot || d.digging || !M.LD.inColumn(sh) || Math.floor(bot.entity.position.y) !== foot.y || S.block(foot)?.name !== 'ladder') {
                why('expedition shaft interrupted: ' + (d?.end || 'missing rung'))
                await M.LD.up({ ...sh, expedition: true })
                return false
              }
              st.mine.bottom = d.bottom
              G.save()
            }
          }
          else { why('could not reach the shaft bottom, no stairs'); note(`pursue ${goal.name}: could not reach the shaft bottom, no stairs`); G.cool.pursue = Date.now() + 10 * 60000; return false }
          if (Math.floor(bot.entity.position.y) > src.y + 6) { why(`still above y${src.y + 6} after the shaft ride`); G.cool.pursue = Date.now() + 10 * 60000; return false }
        } else if (handoff) { why('missing expedition shaft'); return false }
        else { why(`stairs down to y${src.y} for ${next.name}`); const r = await M.descend(src.y, { maxSteps: 200 }); note(`pursue: down to y${Math.floor(bot.entity.position.y)} for ${next.name} ${JSON.stringify(r)}`) }
      }
      st.pursueDir = ((st.pursueDir || 0) + 1) % 4
      why(`tunnelling at y${Math.floor(bot.entity.position.y)} for ${next.name}`)
      const t = await M.tunnel(st.pursueDir, 48, { targets: src.ore, torchEvery: 6, stop: () => S.freeSlots() <= 4 || S.count('torch') < 4 || bot.food <= 8 || cnt(next.name) >= before + next.n })
      why(`tunnel ${t.reason} after ${t.len} blocks, +${cnt(next.name) - before} ${next.name}`)
      note(`pursue: tunnel ${t.len} for ${next.name}, +${cnt(next.name) - before} (${t.reason})`)
    } else if (inSight) {
      // mined from here by a plain walk (dig off, no escalating walk): no hole is dug to reach it, the way the remembered-site leg takes its ore
      why(`mining ${next.name} in sight`)
      await S.gather(src.ore, next.n, { radius: 12, ms: 90000, dig: false, escalate: false, stopWhen: () => cnt(next.name) - before >= next.n })
      await S.pickup(8, 4000)
      why(`gathered ${Math.max(0, cnt(next.name) - before)} of ${next.n} ${next.name} in sight`)
      note(`pursue ${goal.name}: ${next.name} in sight within 12 blocks, +${cnt(next.name) - before}`)
    } else if (src.mob) {
      const e = Object.values(bot.entities).filter(x => x && x.name && src.mob.test(x.name) && !livestock(x) && !(dropped.get(x.id) > Date.now()) && x.position.distanceTo(bot.entity.position) < 48).sort((a, b) => a.position.distanceTo(bot.entity.position) - b.position.distanceTo(bot.entity.position))[0]
      // (the log says why a run ends here: no such mob in sight, or a chase that left it alive, e.g. a mob in a pen with no path to it)
      if (!e) { why(`no ${next.name} mob in sight within 48 blocks`); note(`pursue ${goal.name}: no ${next.name} mob (${src.mob.source}) in sight within 48 blocks`); return false }
      const t0 = Date.now(); why(`chasing ${e.name} for ${next.name}`); note(`pursue ${goal.name}: chasing ${e.name} for up to 25 s`)
      await S.kill(e); await S.pickup(8, 4000)
      if (bot.entities[e.id]) dropped.set(e.id, Date.now() + 10 * 60000)
      const w = `${e.name} ${bot.entities[e.id] ? 'still alive' : 'down'} after ${Math.round((Date.now() - t0) / 1000)} s, ${next.name} +${cnt(next.name) - before}`
      why(w); note(`pursue ${goal.name}: ${w}`)
    } else if (src.plant) {
      why(`gathering ${next.name} within 40 blocks`)
      // only ripe wheat (a young plant drops seeds and the crop is lost) and never the bottom cane of a column (the plant regrows from it)
      // (physics lab PR2a/PR2b, Wave 19C)
      const ripe = (b) => b.name !== 'wheat' || Number(b.getProperties().age) === 7
      const regrows = (b) => b.name !== 'sugar_cane' || S.name(b.position.offset(0, -1, 0)) === 'sugar_cane'
      const plantOk = (b) => b.position.y > (st.home ? st.home[1] - 15 : 0) && ripe(b) && regrows(b)
      // one plant column at a time, taken from beside its foot (where its drops land) after a plain walk there; a column no plain walk reaches
      // is left for 10 minutes. The gather's own escalating walk towered over Walter's garden wall and set cobblestone in it, and a cane top in
      // reach over the wall dropped its cane inside, where no walk goes (physics lab PR2c/PR2g, Wave 19C)
      const footOf = (b) => { let f = b.position; while (S.name(f.offset(0, -1, 0)) === b.name) f = f.offset(0, -1, 0); return f }
      const t0 = Date.now()
      for (let round = 0; round < next.n + 6 && cnt(next.name) - before < next.n && Date.now() - t0 < 120000; round++) {
        const b = (S.seen?.(src.plant, { radius: 40 }) || []).find(plantOk)
        if (!b) break
        const foot = footOf(b)
        const w = await S.goto(new goals.GoalNear(foot.x, foot.y, foot.z, 1), { dig: false, escalate: false, ms: 30000 })
        if (!w.ok) { for (let p = foot; S.name(p) === b.name; p = p.offset(0, 1, 0)) S.ban('b' + S.key(p), 10 * 60000); continue }
        await S.gather(src.plant, next.n - (cnt(next.name) - before), { radius: 8, ms: 60000, filter: (x) => plantOk(x) && footOf(x).equals(foot) })
      }
      const got = Math.max(0, cnt(next.name) - before)
      why(`gathered ${got} of ${next.n} ${next.name}`)
      note(`pursue ${goal.name}: gathered ${got} of ${next.n} ${next.name} within 40 blocks`)
      await S.pickup(8, 4000)
    }
    // the default path ran to its end: what it brought in is compared with what the model forecast for it (shadow and on alike)
    if (fx && !fx.done) fx.settle({ units: Math.max(0, cnt(next.name) - before), ms: Date.now() - fxT0, why: G.stepWhy || '' })
    // the run that brings in the last of it and crafts the goal is a success, even when the craft ate every unit it brought in (6 cane made
    // 6 paper and the run reported a failure, the goal never marked done: physics lab PR2a, Wave 19C)
    const gained = cnt(next.name) > before
    if (await craftUp(goal.name, goal.n)) return made(goal, depth)
    if (gained) why(null); else if (!G.stepWhy) why(`no ${next.name} gained`)
    return gained
  }
  function made(goal, depth) { why(null); note(`pursue: made ${goal.name}`); if (!depth && !goal.project) { st.goalsDone = (st.goalsDone || []).concat([goal.name]); G.save() } return true }
  // One leg of a forward-model decision that is not the default (on mode only). Returns undefined when there is nothing to do (the default runs), else the step's result.
  // The skills are the ones the step always used (walk with dig off, gather, fetch): their own preflights and the rules stay in force; a refusal is an outcome of 0, not a bypass.
  async function followForward(fx, goal, next, src, before) {
    const d = fx.decision, t0 = Date.now()
    if (d.advice === 'defer') { why('forward model: ' + d.why); note(`pursue ${goal.name}: forward model defers (${d.why})`); G.cool.pursue = Date.now() + DEFER_MS; return false }
    const s = fx.site, ask = fx.forecast ? fx.forecast.ask : next.n
    if (!s || !s.pos) { fx.abandon('no site to go to'); return undefined }
    const stock = fx.kind === 'retrieve'
    const at = new goals.GoalNear(s.pos.x, s.pos.y, s.pos.z, stock ? 2 : 3)
    const arrived = await walk(at, stock ? 120000 : 150000, stock ? 'remembered chest' : `remembered ${next.name} site`, true)
    if (arrived) {
      if (stock && !FW.canFetch(s.pos, next.name, ask)) { fx.abandon('stock or permission changed'); why('remembered stock no longer confirmed'); return false }
      if (stock) { why(`taking ${next.name} from the remembered chest`); await S.fetch(s.pos, [{ name: next.name, count: ask }], { allowed: !!(s.access && s.access.mode === 'free'), shared: false }) }
      else { why(`taking ${next.name} at the remembered site`); await S.gather(src.ore, ask, { radius: 12, ms: 90000, escalate: false }); await S.pickup(8, 4000) }
    }
    const got = Math.max(0, cnt(next.name) - before)
    note(`pursue ${goal.name}: forward ${fx.kind} ${arrived ? 'arrived' : 'did not arrive'}, ${next.name} +${got} (forecast ${fx.forecast ? fx.forecast.units : '?'})`)
    if (!got) fx.cool(s, arrived ? 'visited, nothing taken' : 'walk failed', arrived ? undefined : 15 * 60000, arrived && !stock)
    fx.settle({ units: got, ms: Date.now() - t0, why: arrived ? '' : 'walk failed' })
    await craftUp(goal.name, goal.n)
    const gained = cnt(next.name) > before
    if (gained) why(null); else if (!G.stepWhy) why(`no ${next.name} gained`)
    return gained
  }
  return step
}
