// brain/expansion/engine.js: the bot work of the underground expansion (CIV-14, #734). From the home chamber a human made, dig one corridor and one room
// on the same floor, light every floor cell as it opens, stop before any hazard or protected thing, then verify the result from the world and walk home.
// Only natural blocks inside the plan's own cells are ever dug; the only block ever placed is a torch on the plan's floor. See README.md.
'use strict'
const { Vec3 } = require('vec3')
const P = require('./plan')
const common = require('../routines/common')
const makeMover = require('../routines/move')
const makeLos = require('../routines/los')
const { within } = require('../ledger/scope')

const UP = new Vec3(0, 1, 0)
const v = (x, y, z) => new Vec3(x, y, z)
const TIER = (n) => /^stone_/.test(n) ? 1 : /^iron_/.test(n) ? 2 : /^diamond_/.test(n) ? 3 : /^netherite_/.test(n) ? 4 : /^golden_/.test(n) ? 5 : /^wooden_/.test(n) ? 6 : 9

class Danger extends Error { constructor(why) { super(why); this.why = why } }
class Capped extends Error { constructor(why) { super(why); this.why = why } }
class Hazard extends Error { constructor(why, at) { super(why); this.why = why; this.at = at || null } }
class Needs extends Error { constructor(what) { super(`needs ${what}`); this.what = what } }
class Full extends Error { constructor() { super('bag full') } }
const abortError = () => { const e = new Error('stopped'); e.name = 'AbortError'; return e }
const wait = (ms) => new Promise(r => setTimeout(r, ms))

module.exports = function createEngine({ bot, say, goals, tryGoto, safehand, stopNav = () => {}, canSee = null, config, state, save, rulesFn = () => null, now = Date.now, log = () => {} }) {
  const C = config
  // Every walk of this job is a plain one: api.tryGoto is nav.goto, which ESCALATES a go-to the plain planner cannot solve (digs, bridges,
  // pillars: brain/nav/reach.js) unless told not to. This job digs only its own plan's cells; a blocked walk must fail, not tunnel.
  const plainGoto = (goal, label, ms, opts = {}) => tryGoto(goal, label, ms, { ...opts, escalate: false })
  const mover = makeMover({ bot, goals, tryGoto: plainGoto, safehand, stopNav })
  const los = makeLos({ bot, goals, mover, canSee, log })
  let running = false, stopFlag = false, last = null, rulesCache = null
  let openSet = new Set(state.opened)
  const note = (m) => { last = { at: now(), msg: m }; log(m) }
  const have = (n) => bot.inventory.items().filter(i => i.name === n).reduce((s, i) => s + i.count, 0)
  const at = (x, y, z) => { try { return bot.blockAt(v(x, y, z)) } catch { return null } }
  const get = (x, y, z) => {
    const b = at(x, y, z)
    if (!b) return null
    let props = {}
    try { props = (b.getProperties && b.getProperties()) || {} } catch {}
    return { name: b.name, props }
  }
  const plan = () => state.plan
  const Y = () => state.plan.y
  const markOpen = (k) => { if (!openSet.has(k)) { openSet.add(k); state.opened.push(k) } }
  // another job's space: the food plot's cells, or a space the provenance ledger files under someone else's id
  const foreign = (x, y, z) => {
    const p = v(x, y, z)
    try { if (bot._foodplot && bot._foodplot.owns(p)) return 'the food plot' } catch {}
    try { const id = bot._ledger && typeof bot._ledger.spaceAt === 'function' && bot._ledger.spaceAt(p); if (id && !String(id).startsWith(state.plan.id)) return String(id) } catch {}
    return null
  }
  const checkOpts = () => ({ opened: openSet, rules: rulesCache || rulesFn(), foreign, protectedBoxes: C.protectedBoxes, extra: C.extraDiggable })
  const check = (c) => P.checkCell(plan(), get, c.x, c.y, c.z, checkOpts())

  // ---------- tools ----------
  const durLeft = (it) => { const max = bot.registry.items[it.type] && bot.registry.items[it.type].maxDurability; return max ? max - (it.durabilityUsed || 0) : 999 }
  const pickaxe = () => bot.inventory.items().filter(i => /_pickaxe$/.test(i.name) && durLeft(i) >= 3).sort((a, b) => TIER(a.name) - TIER(b.name))[0] || null
  const torchesLeft = () => plan().torches.filter(t => { const b = at(t.x, Y(), t.z); return !(b && /^(torch|wall_torch)$/.test(b.name)) }).length

  // ---------- small steps ----------
  function guard(ctx, sum) {
    ctx.checkpoint()
    if (stopFlag) throw abortError()
    const d = common.danger(bot, { minHealth: C.minHealth, radius: C.dangerRadius })
    if (d) throw new Danger(d)
    if (sum.actions >= C.maxActionsPerRun) throw new Capped(`${sum.actions} actions`)
    if (now() - sum.t0 > C.maxRunMs) throw new Capped('the time budget')
  }
  const insidePlan = () => { try { return P.owns(plan(), bot.entity.position) } catch { return false } }
  const standingIn = (x, z) => { const p = bot.entity.position; return Math.floor(p.x) === x && Math.floor(p.z) === z && Math.abs(p.y - Y()) < 0.6 }
  async function standAt(ctx, x, z) {
    if (standingIn(x, z)) return true
    const r = await mover.goto(ctx, new goals.GoalBlock(x, Y(), z), 'the underground room', 20000)
    if (stopFlag) throw abortError()
    return !!(r && r.ok) && standingIn(x, z)
  }
  // a cell is somewhere to stand when its feet and head are open and the floor is solid (the home chamber, or an opened column of the plan)
  const standable = (x, z) => { const y = Y(); return P.isOpen(get(x, y, z)) && P.isOpen(get(x, y + 1, z)) && P.isSolidFloor(get(x, y - 1, z)) }
  // Drops: walk onto each item lying in the plan or the home chamber near `p`. Nothing is left on the ground that can be reached.
  async function collect(ctx, p, radius = 4) {
    if (C.dropWaitMs) await wait(C.dropWaitMs)
    const tried = new Set()
    for (let i = 0; i < 8; i++) {
      ctx.checkpoint()
      const it = bot.nearestEntity && bot.nearestEntity(e => common.isItem(e) && !tried.has(e.id) && e.position.distanceTo(p) < radius)
      if (!it) return
      tried.add(it.id)
      // stand on the item, or next to it when its own cell is not open to head height yet (a player picks up items about a block away)
      const x = Math.floor(it.position.x), z = Math.floor(it.position.z)
      const spot = [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]].map(([dx, dz]) => ({ x: x + dx, z: z + dz }))
        .find(s => (P.inVolume(plan(), s.x, Y(), s.z) || P.inHome(plan(), s.x, Y(), s.z)) && standable(s.x, s.z))
      if (spot) await standAt(ctx, spot.x, spot.z)
    }
  }
  async function collectAll(ctx) {
    const pl = plan(), r = pl.room, hb = pl.home.box
    const cx = (Math.min(r.x0, hb.x0) + Math.max(r.x1, hb.x1)) / 2, cz = (Math.min(r.z0, hb.z0) + Math.max(r.z1, hb.z1)) / 2
    const rad = Math.hypot(Math.max(r.x1, hb.x1) - Math.min(r.x0, hb.x0), Math.max(r.z1, hb.z1) - Math.min(r.z0, hb.z0)) / 2 + 2
    await collect(ctx, v(cx + 0.5, Y(), cz + 0.5), rad)
  }

  // bot.dig(block, true) looks at the block's centre (mineflayer digFace 'auto'): the ray from the eye to that centre must hit this block first,
  // not the stone in front of it. A visible corner alone is not enough: the crosshair would rest on another block (acting through a wall).
  function crosshairOn(b) {
    try {
      const eye = bot.entity.position.offset(0, bot.entity.eyeHeight ?? 1.62, 0), c = b.position.offset(0.5, 0.5, 0.5), d = c.minus(eye), n = d.norm()
      const hit = bot.world && typeof bot.world.raycast === 'function' ? bot.world.raycast(eye, d.scaled(1 / n), n + 0.01) : null
      return !!hit && hit.position.equals(b.position)
    } catch { return false }
  }
  // Dig order inside a column: the head-height block first, then the feet block (so the feet block's centre is in plain view from the parent
  // column, as a player tunnels), then any higher blocks (from the parent or from inside the column).
  const digOrder = (cells) => { const y = Y(); return [...cells].sort((a, b) => (a.y === y + 1 ? -1 : 0) - (b.y === y + 1 ? -1 : 0) || a.y - b.y) }

  // Dig one cell of a column. The bottom two are dug from the parent column (already open); higher ones from the parent if it is tall enough,
  // else from inside the column. The safety check runs again right before the dig: the world may have changed during the walk.
  async function digCell(ctx, sum, col, cell) {
    let r = check(cell)
    if (r.ok && r.done) { if (r.adopt) { for (const k of r.cells || [cell.k]) markOpen(k); sum.adopted++; save() } return }
    if (!r.ok) throw new Hazard(r.why, r.at)
    guard(ctx, sum)
    if (bot.inventory.emptySlotCount() < C.minFreeSlots) throw new Full()
    const tool = pickaxe()
    if (!tool) throw new Needs('a pickaxe')
    const stands = cell.y <= Y() + 1 ? [col.parent] : [col.parent, col]
    let block = null
    for (const s of stands) {
      if (!standable(s.x, s.z) || !(await standAt(ctx, s.x, s.z))) continue
      const b = at(cell.x, cell.y, cell.z)
      if (b && los.canSee(b) && crosshairOn(b)) { block = b; break }
    }
    if (!block) throw new Hazard('no clear line of sight from a safe spot', [cell.x, cell.y, cell.z])
    if (!bot.heldItem || bot.heldItem.name !== tool.name) await bot.equip(tool, 'hand')
    guard(ctx, sum)
    rulesCache = rulesFn()
    if (rulesCache?.unavailable) throw new Hazard('cannot verify zone rules', null)
    if (P.outsideWorkZone(rulesCache, state.plan)) throw new Hazard('the edge of my agreed work zone', null)
    r = check(cell)
    if (!r.ok) throw new Hazard(r.why, r.at)
    if (r.done) { if (r.adopt) for (const k of r.cells || [cell.k]) markOpen(k); save(); return }
    sum.actions++
    try { await bot.dig(block, true) } catch (e) { if (stopFlag) throw abortError(); ctx.checkpoint(); log(`dig ${cell.k}: ${e.message}`) }
    const after = get(cell.x, cell.y, cell.z)
    if (!after || !P.isOpen(after)) throw new Hazard(`a block that did not break (${after ? after.name : 'unloaded'})`, [cell.x, cell.y, cell.z])
    markOpen(cell.k); sum.dug++; save()
    await collect(ctx, v(cell.x + 0.5, Y() + 0.5, cell.z + 0.5))
  }

  // Light: a torch on the floor of each torch cell, placed from a neighbour (never from inside the cell), as soon as its column is open.
  async function light(ctx, sum, col) {
    if (!P.isTorchCell(plan(), col.x, col.z)) return
    const y = Y(), b = at(col.x, y, col.z)
    if (b && /^(torch|wall_torch)$/.test(b.name)) return
    if (!b || !P.isOpen(get(col.x, y, col.z))) return
    const floor = at(col.x, y - 1, col.z)
    if (!P.isSolidFloor(get(col.x, y - 1, col.z))) throw new Hazard('no floor to stand a torch on', [col.x, y - 1, col.z])
    const torch = bot.inventory.items().find(i => i.name === 'torch')
    if (!torch) throw new Needs('torches')
    guard(ctx, sum)
    const spots = [col.parent, ...[[1, 0], [-1, 0], [0, 1], [0, -1]].map(([dx, dz]) => ({ x: col.x + dx, z: col.z + dz }))]
    let seen = false
    for (const s of spots) {
      if (s.x === col.x && s.z === col.z) continue
      if (!(P.inVolume(plan(), s.x, y, s.z) || P.inHome(plan(), s.x, y, s.z)) || !standable(s.x, s.z)) continue
      if (!(await standAt(ctx, s.x, s.z))) continue
      if (los.canSee(floor)) { seen = true; break }
    }
    if (!seen) throw new Hazard('no clear line to the floor for a torch', [col.x, y - 1, col.z])
    await bot.equip(torch, 'hand')
    sum.actions++
    try { await bot.placeBlock(floor, UP) } catch (e) { if (stopFlag) throw abortError(); log(`torch ${col.k}: ${e.message}`) }   // a timeout often means it worked: the world decides
    const after = at(col.x, y, col.z)
    if (!(after && /^(torch|wall_torch)$/.test(after.name))) throw new Hazard('a torch that did not stand', [col.x, y, col.z])
    if (!state.torches.includes(col.k)) state.torches.push(col.k)
    sum.torches++; save()
  }

  async function walkHome(ctx) {
    const a = plan().home.anchor
    try { await mover.goto(ctx, new goals.GoalBlock(a[0], a[1], a[2]), 'home', 60000) } catch (e) { if (e && e.name === 'AbortError') throw e; return false }
    const p = bot.entity.position
    return Math.hypot(p.x - (a[0] + 0.5), p.z - (a[2] + 0.5)) <= C.homeReach && Math.abs(p.y - a[1]) < 1.1
  }

  async function work(ctx, sum) {
    const pl = plan()
    const pv = P.preview(pl, get, checkOpts())
    if (pv.toDig && !pickaxe()) throw new Needs('a pickaxe')
    const tl = torchesLeft()
    if (have('torch') < tl) throw new Needs(`${tl} torches (I have ${have('torch')})`)
    await collectAll(ctx)                                  // drops a stopped run may have left
    for (const col of pl.columns) {
      const cells = P.cellsOf(pl, col)
      // the whole column is checked before any block of it is opened: with the head block first, a hazard beside the feet block must not
      // leave a half-open column (and its drop) against the lava or cave. Each cell is checked again right before its own dig.
      for (const cell of cells) { const r = check(cell); if (!r.ok) throw new Hazard(r.why, r.at) }
      for (const cell of digOrder(cells)) await digCell(ctx, sum, col, cell)
      await light(ctx, sum, col)
    }
    await collectAll(ctx)
    sum.complete = true
    const ok = await walkHome(ctx)
    state.verified = { ...P.verify(pl, get, C), walkedHome: ok, at: now() }
    state.verified.ok = state.verified.ok && ok
    save()
  }

  // ---------- the job ----------
  async function run(ctx, { manual = false } = {}) {
    if (running) return { status: 'done' }
    if (!state.plan) { if (manual) say('I have no underground room planned. Say "underground home from x1 y1 z1 to x2 y2 z2", then "underground room from x1 y z1 to x2 z2".'); return { status: 'done' } }
    if (common.dimOf(bot) !== 'overworld') { if (manual) say('I only dig the underground room in the overworld.'); return { status: 'done' } }
    running = true; stopFlag = false
    const sum = { t0: now(), actions: 0, dug: 0, adopted: 0, torches: 0, capped: null, needs: null, hazard: null, complete: false }
    rulesCache = rulesFn()
    try {
      if (rulesCache?.unavailable) throw new Hazard('cannot verify zone rules', null)
      if (P.outsideWorkZone(rulesCache, state.plan)) throw new Hazard('the edge of my agreed work zone', null)
      await safehand.stow()
      state.halt = null; state.lastRun = now(); save()
      await within({ id: state.plan.id, kind: 'room', label: 'Underground room' }, () => work(ctx, sum))
      if (ctx.state) { ctx.state.dangerRetries = 0; ctx.state.continues = 0 }
      return finish(sum, manual)
    } catch (e) {
      if (e && e.name === 'AbortError') throw e
      if (e instanceof Capped) {
        sum.capped = e.why
        finish(sum, manual)
        const st = ctx.state || {}
        st.continues = (st.continues || 0) + 1
        if (st.continues <= C.maxContinues) return { status: 'retry', afterMs: C.continueAfterMs }
        say('Pausing the underground room: that was a long stretch. Say "dig the underground room" to go on.')
        return { status: 'done' }
      }
      if (e instanceof Danger) {
        const st = ctx.state || {}
        st.dangerRetries = (st.dangerRetries || 0) + 1
        if (st.dangerRetries > C.dangerRetries) { say(`Stopping the underground room: ${e.why}.`); finish(sum, false); return { status: 'done' } }
        if (st.dangerRetries === 1) say(`Pausing the underground room: ${e.why}. I will pick it up again shortly.`)
        return { status: 'retry', afterMs: C.dangerRetryMs }
      }
      if (e instanceof Hazard) {
        sum.hazard = { why: e.why, at: e.at }; state.halt = { why: e.why, at: e.at, t: now() }
        try { await collectAll(ctx) } catch (err) { if (err && err.name === 'AbortError') throw err }   // no item piles left behind at the stop
        // the stop leaves the bot in the dead end it dug, beside the lava or cave it stopped before: it walks back to the home anchor
        if (insidePlan()) {
          let home = false
          try { home = await walkHome(ctx) } catch (err) { if (err && err.name === 'AbortError') throw err }
          state.halt.walkedHome = home
        }
        return finish(sum, manual)
      }
      if (e instanceof Needs) { sum.needs = e.what; return finish(sum, manual) }
      if (e instanceof Full) { sum.needs = 'free bag space (I will not drop anything)'; return finish(sum, manual) }
      log(`EXPANSION_ERROR ${e && e.stack || e}`)
      say(`Underground room stopped: ${e && e.message}`.slice(0, 200))
      return { status: 'done' }
    } finally {
      running = false; rulesCache = null
      save()
      try { await safehand.stow() } catch {}
    }
  }

  function finish(sum, manual) {
    const pl = state.plan, total = P.allCells(pl).length, vf = sum.complete ? state.verified : null
    state.lastResult = { at: now(), dug: sum.dug, adopted: sum.adopted, torches: sum.torches, opened: openCount(), total, capped: sum.capped, needs: sum.needs, hazard: sum.hazard, complete: sum.complete, verifiedOk: vf ? vf.ok : null }
    note(`EXPANSION ${JSON.stringify(state.lastResult)}`)
    save()
    if (sum.hazard) {
      const p = sum.hazard.at ? ` at ${sum.hazard.at.join(' ')}` : ''
      say(`I stopped the underground room before ${sum.hazard.why}${p}. Nothing past it is dug (${openCount()}/${total} cells open). Say "dig the underground room" once it is safe, or plan it elsewhere.`.slice(0, 235))
    } else if (sum.needs) say(`The underground room needs ${sum.needs} to go on (${openCount()}/${total} cells open).`.slice(0, 230))
    else if (vf) {
      const d = vf.dims
      if (vf.ok) say(`Underground room done: ${d.width}x${d.length}, ${d.height} tall, corridor ${d.corridor} long, ${vf.torches} torches, every floor cell lit; walked back home (${vf.route.length} steps).`.slice(0, 230))
      else say(`Underground room dug, but the check failed: ${[!d && 'size', vf.closed.length && `${vf.closed.length}+ closed cells`, vf.floorMissing && `${vf.floorMissing} floor holes`, vf.dark && `${vf.dark} dark cells`, !vf.route && 'no walkable route home', !vf.walkedHome && 'I did not get home'].filter(Boolean).join(', ')}.`.slice(0, 230))
    } else if (manual && sum.capped) say(`Underground room: ${openCount()}/${total} cells open, ${state.torches.length} torches. Carrying on shortly.`)
    return { status: 'done' }
  }
  const openCount = () => { const pl = state.plan; return pl ? P.allCells(pl).filter(c => openSet.has(c.k)).length : 0 }

  function abort() { stopFlag = true; try { stopNav() } catch {} try { bot.stopDigging && bot.stopDigging() } catch {} }

  // ---------- planning ----------
  function setHome(box, anchor = null) {
    const b = P.toBox(box)
    if (!b) return { ok: false, why: 'I could not read that: "underground home from x1 y1 z1 to x2 y2 z2" (the inside of the room).' }
    if (b.y1 - b.y0 < 1) return { ok: false, why: 'the home chamber needs to be at least 2 blocks tall inside.' }
    state.home = { box: b, anchor: anchor ? anchor.map(Math.floor) : null }
    if (state.plan) { state.plan = null; openSet = new Set(); state.opened = []; state.torches = []; state.halt = null; state.verified = null }
    save()
    return { ok: true, home: state.home }
  }
  function define(roomSpec) {
    if (!state.home) return { ok: false, why: 'I need the home chamber first: "underground home from x1 y1 z1 to x2 y2 z2".' }
    const r = P.makePlan({ home: state.home, room: roomSpec }, C)
    if (!r.ok) return r
    const pl = r.plan, rules = rulesFn()
    if (rules?.unavailable) return { ok: false, why: 'cannot verify zone rules' }
    if (P.outsideWorkZone(rules, pl)) return { ok: false, why: 'part of it is outside my agreed work zone.' }
    const cells = P.allCells(pl)
    const ruled = cells.find(c => rules && Array.isArray(rules.noDig) && rules.noDig.some(n => Math.hypot(c.x - n.x, c.z - n.z) <= n.r) &&
      !(rules.allow || []).some(a => c.x >= a.x0 && c.x <= a.x1 && c.y >= a.y0 && c.y <= a.y1 && c.z >= a.z0 && c.z <= a.z1))
    if (ruled) return { ok: false, why: `it crosses a no-dig zone at ${ruled.x} ${ruled.y} ${ruled.z}.` }
    const boxed = cells.find(c => (C.protectedBoxes || []).some(b => c.x >= b.x0 && c.x <= b.x1 && c.y >= b.y0 && c.y <= b.y1 && c.z >= b.z0 && c.z <= b.z1))
    if (boxed) return { ok: false, why: `it crosses a protected box at ${boxed.x} ${boxed.y} ${boxed.z}.` }
    const same = !!state.plan && state.plan.id === pl.id && JSON.stringify(state.plan.room) === JSON.stringify(pl.room)
    state.plan = pl
    if (!same) { openSet = new Set(); state.opened = []; state.torches = []; state.halt = null; state.verified = null; state.lastResult = null }
    const claimed = cells.map(c => ({ c, o: foreign(c.x, c.y, c.z) })).find(x => x.o)
    if (claimed) { state.plan = null; save(); return { ok: false, why: `it crosses space claimed by ${claimed.o} at ${claimed.c.x} ${claimed.c.y} ${claimed.c.z}.` } }
    save()
    try {
      if (bot._ledger && typeof bot._ledger.claim === 'function') {
        const rm = pl.room
        bot._ledger.claim({ id: pl.id, kind: 'room', label: 'Underground room', box: { x0: rm.x0, x1: rm.x1, y0: rm.y, y1: rm.y + rm.h - 1, z0: rm.z0, z1: rm.z1 } })
        pl.corridor.forEach((c, i) => bot._ledger.claim({ id: `${pl.id}-corridor`, kind: 'room', label: 'Underground corridor', box: { x0: c.x, x1: c.x, y0: pl.y, y1: pl.y + 1, z0: c.z, z1: c.z } }, i > 0))
      }
    } catch (e) { log(`ledger claim: ${e.message}`) }
    const pv = P.preview(pl, get, checkOpts())
    return { ok: true, plan: pl, kept: same, preview: pv }
  }
  function forget() { const had = !!state.plan; state.plan = null; openSet = new Set(); state.opened = []; state.torches = []; state.halt = null; state.verified = null; save(); return had }
  const owns = (p) => !!state.plan && P.owns(state.plan, p)
  const preview = () => (state.plan ? P.preview(state.plan, get, checkOpts()) : null)
  const verify = () => (state.plan ? P.verify(state.plan, get, C) : null)

  function snapshot() {
    const pl = state.plan
    return {
      running, home: state.home, plan: pl && { id: pl.id, room: pl.room, corridor: pl.corridor.length, torches: pl.torches.length, door: pl.home.door },
      opened: openCount(), total: pl ? P.allCells(pl).length : 0, torchesPlaced: state.torches.length, halt: state.halt, verified: state.verified,
      lastResult: state.lastResult, lastRunAgoS: state.lastRun ? Math.round((now() - state.lastRun) / 1000) : null, last: last && { agoS: Math.round((now() - last.at) / 1000), msg: last.msg }
    }
  }

  return { run, abort, setHome, define, forget, owns, preview, verify, snapshot, isRunning: () => running }
}
module.exports.Hazard = Hazard
