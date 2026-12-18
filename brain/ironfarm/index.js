// brain/ironfarm: opt-in renewable iron (issue #735, CIV-20). Walter declares a villager pod and a walled pit (the spawning half of an iron golem
// farm, human-built); the bot checks both by looking, builds the kill-and-collect floor under the pit (a double chest, four hoppers, four
// campfires) from a stocked materials chest, then collects the drops now and then and stores the iron in an output chest.
//   chat: "iron farm floor X Y Z" (north-west corner of the 2x2 golem floor, the campfire layer) | "iron farm pod X Y Z" (where the villagers are)
//         "iron farm materials X Y Z" (naming it is permission to take its chests, hoppers and campfires) | "iron farm output X Y Z"
//         "iron farm plan" (what it would place, nothing done) | "iron farm start" | "iron farm status" | "iron farm stop" (closes the job)
//   state: brain/state/ironfarm.json   loop: ./cycle.js   geometry: ./plan.js
// Off by default: nothing runs and nothing is placed until "iron farm start". Rules kept: goto with digging off (this job never digs or
// breaks anything: a wrong block stops it), the work zone for every position, reach and line of sight for every chest and placement,
// private chests refused by S.fetch, nothing dropped, the bot never attacks a golem, its own iron and blocks are never used or credited.
'use strict'
const fs = require('fs')
const { Vec3 } = require('vec3')
const { runIronFarm, normalizeConfig, report, KEEP_OPEN } = require('./cycle')
const P = require('./plan')
const los = require('../los')

const CHESTS = /(^|_)(chest|barrel)$/
const INTERVAL_MS = 10 * 60000        // an open, commissioned job collects again after this long (idle only)
const keepsOpen = (status) => KEEP_OPEN.has(status)

// floor: the declared floor corner [x, y, z]. The pit above it and the cells of the floor itself are never a place to stand: a player in the
// 2x2 pit cannot climb out (the ring is 2 high over the hoppers), so the walks below never end there.
function makeIo({ bot, S, ctx, api, floor = null }) {
  const vec = (p) => new Vec3(p[0], p[1], p[2])
  const world = () => { try { const w = los.fastRayWorld(bot); return w && w.raycast ? w : null } catch { return null } }
  const sameCell = (p, q) => !!p && p.x === q.x && p.y === q.y && p.z === q.z
  // a ray from the eye toward `to` (and a little past it, into the shape) that first hits the block at `pos`
  const rayHits = (w, eye, to, pos) => {
    const d = to.minus(eye), len = d.norm()
    if (len < 1e-6) return true
    const hit = w.raycast(eye, d.scaled(1 / len), len + 0.6)
    return !!hit && sameCell(hit.position, pos)
  }
  // The crosshair on the block itself: a ray that first hits this block, aimed at the middle of its shape or 0.4 in from the middle of a
  // face of its shape. brain/los.js aims at points 0.45 from the CELL centre and counts a ray that ends in empty air as a view: next to a
  // chest (14/16 high, 1/16 in from each side) those points are air, so S.canSee passed for the collection chest from a spot where chest-e
  // and the hoppers hide all of it, and the bot opened it through them (physics lab, ironfarm 1). An open cell keeps the los rule.
  const sees = (eye, pos) => {
    const b = S.block(pos); if (!b) return false
    const w = world()
    if (!w) return S.canSee(b)                                          // no world to cast in (unit stubs)
    if (b.boundingBox === 'empty' || !Array.isArray(b.shapes) || !b.shapes.length) return los.blockVisibleFrom(bot, eye, pos)
    const lo = [0, 1, 2].map(i => Math.min(...b.shapes.map(s => s[i]))), hi = [3, 4, 5].map(i => Math.max(...b.shapes.map(s => s[i])))
    const mid = [0, 1, 2].map(i => (lo[i] + hi[i]) / 2), half = [0, 1, 2].map(i => (hi[i] - lo[i]) / 2)
    return [[0, 0, 0], [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]].some(([x, y, z]) =>
      rayHits(w, eye, pos.offset(mid[0] + x * half[0] * 0.8, mid[1] + y * half[1] * 0.8, mid[2] + z * half[2] * 0.8), pos))
  }
  const near = (pos) => {
    if (!S.inZone(vec(pos))) return null
    const b = S.block(vec(pos)); if (!b) return null
    const d = S.eye().distanceTo(vec(pos).offset(0.5, 0.5, 0.5))
    return d <= 4.5 && sees(S.eye(), vec(pos)) ? b : null
  }
  const walkTo = async (goal) => { try { await S.goto(goal, { dig: false, escalate: false, ms: 60000 }) } catch (e) { if (S.isAbort(e)) throw e } }
  const walk = (pos) => walkTo(S.lookAtGoal(vec(pos), 3.5))
  const inPit = (c) => !!floor && c.x >= floor[0] && c.x <= floor[0] + 1 && c.z >= floor[2] && c.z <= floor[2] + 1 && c.y >= floor[1] - 2 && c.y <= floor[1] + 2
  // The face a placement clicks must be in view, not just its block: the eye on the outer side of the face and a clear ray to the face (its
  // centre or a point 0.4 in from an edge) that ends in the block clicked. Seeing the block was enough before, so the campfires went onto the
  // hopper tops from the room BELOW them: the server takes that click, a player could never make it (physics lab, ironfarm 1).
  const faceCentre = (ref, face) => ref.offset(0.5 + face.x * 0.5, 0.5 + face.y * 0.5, 0.5 + face.z * 0.5)
  const faceInView = (eye, ref, face) => {
    const c = faceCentre(ref, face)
    if (eye.minus(c).dot(face) <= 0.05) return false
    const w = world()
    if (!w) { const b = S.block(ref); return !!b && S.canSee(b) }       // no world to cast in (unit stubs): the side test and S.canSee
    const inner = c.minus(face.scaled(0.01))
    const axes = face.y !== 0 ? [[1, 0, 0], [0, 0, 1]] : face.x !== 0 ? [[0, 1, 0], [0, 0, 1]] : [[1, 0, 0], [0, 1, 0]]
    const points = [inner]
    for (const s of [0.4, -0.4]) for (const a of axes) points.push(inner.offset(a[0] * s, a[1] * s, a[2] * s))
    return points.some(p => rayHits(w, eye, p, ref))
  }
  // Standable cells (solid floor, two open cells) from which test(eye) holds wherever in the cell the walk stops (its centre and 0.2 off it
  // each way: the pathfinder stops within 0.2 of a cell centre, and 0.18 off centre turned a clear view into none in the lab), never in the
  // pit or the target cell, nearest the bot first.
  // GoalLookAtBlock picks its own end by the block centre and cannot end at all for an open cell (the floor corner before the campfires go
  // in): its walk to the floor always ran out as "no path" and stopped where the partial path happened to end.
  const standSpots = (around, test, { avoid = null, max = 8 } = {}) => {
    const me = bot.entity ? bot.entity.position : around, out = []
    const open = (b) => !!b && b.boundingBox === 'empty'
    for (let dx = -5; dx <= 5; dx++) for (let dz = -5; dz <= 5; dz++) for (let dy = -5; dy <= 4; dy++) {
      const f = around.offset(dx, dy, dz)
      if (inPit(f) || (avoid && (avoid.equals(f) || avoid.equals(f.offset(0, 1, 0))))) continue
      const below = S.block(f.offset(0, -1, 0))
      if (!below || below.boundingBox !== 'block' || !open(S.block(f)) || !open(S.block(f.offset(0, 1, 0)))) continue
      if (!S.inZone(f) || ![[0.5, 0.5], [0.3, 0.3], [0.7, 0.3], [0.3, 0.7], [0.7, 0.7]].every(([ox, oz]) => test(f.offset(ox, 1.62, oz)))) continue
      out.push({ f, d: f.offset(0.5, 0, 0.5).distanceTo(me) })
    }
    return out.sort((a, b) => a.d - b.d).slice(0, max).map(o => o.f)
  }
  const walkToSpots = async (spots) => {
    if (!spots.length) return false
    const g = spots.length === 1 ? new goals.GoalBlock(spots[0].x, spots[0].y, spots[0].z) : new goals.GoalCompositeAny(spots.map(f => new goals.GoalBlock(f.x, f.y, f.z)))
    await walkTo(g)
    return true
  }
  const goals = api && api.goals ? api.goals : require('mineflayer-pathfinder').goals
  const openBox = async (b) => { let t; try { return await Promise.race([bot.openContainer(b), new Promise((_, rej) => { t = setTimeout(() => rej(new Error('open timeout')), 8000) })]) } finally { clearTimeout(t) } }
  const facingOf = (b) => { try { const p = b.getProperties && b.getProperties(); return p && p.facing ? String(p.facing) : undefined } catch { return undefined } }
  return {
    now: () => (api.now ? api.now() : Date.now()),
    checkpoint: () => ctx.checkpoint(),
    count: (name) => S.count(name),
    freeSlots: () => bot.inventory.emptySlotCount(),
    blockAt: (pos) => {
      const block = S.block(vec(pos))
      if (!block) return null
      const fullCube = block.shapes?.some(shape => shape.join(',') === '0,0,0,1,1,1') === true
      return { name: block.name, facing: facingOf(block), fullCube }
    },
    goto: async (pos) => {
      if (!S.inZone(vec(pos))) return false
      if (near(pos)) return true
      // stand where the same check holds (in reach and in view), never in the pit; with no stand spot found (unit stubs) it walks as before
      const at = vec(pos)
      if (!(await walkToSpots(standSpots(at, (eye) => eye.distanceTo(at.offset(0.5, 0.5, 0.5)) <= 4.3 && sees(eye, at))))) await walk(pos)
      return !!near(pos)
    },
    // villagers seen (line of sight) within `radius` of the pod; walks towards the pod first when it is far
    villagers: async (pod, radius) => {
      const at = vec(pod)
      if (!S.inZone(at)) return { seen: 0 }
      if (bot.entity.position.distanceTo(at) > radius) await walk(pod)
      let seen = 0
      for (const e of Object.values(bot.entities || {})) {
        if (!e || e.name !== 'villager' || !e.position || e.position.distanceTo(at) > radius) continue
        let ok = false; try { ok = !!(api.canSee ? api.canSee(e) : S.canSee(e)) } catch {}
        if (ok) seen++
      }
      return { seen }
    },
    readChest: async (pos) => {
      const b = near(pos)
      if (!b) return { error: 'not in reach or not in view' }
      if (!CHESTS.test(b.name)) return { error: `expected a chest, found ${b.name}` }
      S.closeWindows()
      let w
      try {
        w = await openBox(b)
        const items = w.containerItems()
        return { stacks: items.map(i => ({ name: i.name, count: i.count })), free: Math.max(0, w.inventoryStart - items.length), size: w.inventoryStart }
      } catch (e) { return { error: e.message } } finally { try { w && w.close() } catch {} }
    },
    fetch: (pos, name, n) => near(pos) ? S.fetch(pos, [{ name, count: n }], { allowed: true }) : 0,
    store: (pos, name, n) => near(pos) ? S.store(pos, [{ name, count: n }]) : 0,
    // place one plan step against its ref face; hoppers, chests and campfires open a window when clicked, so the bot sneaks
    place: async (step) => {
      const pos = vec(step.pos), refPos = vec(step.ref)
      if (!S.inZone(pos) || !S.inZone(refPos)) return false
      const ref0 = S.block(refPos)
      if (!ref0) return false
      const face = new Vec3(step.face[0], step.face[1], step.face[2])
      // usable: the clicked face within reach (4.5 from the eye to its centre) and in view; the walk ends where that holds, with a margin
      const usable = () => { if (!S.inZone(refPos)) return null; const r = S.block(refPos); return r && S.eye().distanceTo(faceCentre(refPos, face)) <= 4.5 && faceInView(S.eye(), refPos, face) ? r : null }
      if (!usable()) await walkToSpots(standSpots(refPos, (eye) => eye.distanceTo(faceCentre(refPos, face)) <= 4.3 && faceInView(eye, refPos, face), { avoid: pos }))
      const ref = usable()
      if (!ref) return false
      try { S.closeWindows() } catch {}
      if (step.sneak) bot.setControlState('sneak', true)
      try { return await S.placeAgainst(ref, face, step.block) } finally {
        if (step.sneak) bot.setControlState('sneak', false)
        await S.wait(250)
      }
    }
  }
}

module.exports = function register(api) {
  const { bot, scheduler, PRIORITY } = api
  const file = api.statePath('ironfarm.json')
  const log = (m) => api.log('ironfarm', m)
  const say = (t) => { try { api.say(String(t).slice(0, 230)) } catch {} }
  const now = () => (api.now ? api.now() : Date.now())
  // open: Walter started the job; active: a run is queued or going
  let st = { open: false, active: false, config: {}, run: {}, checkedAt: 0 }
  try { const saved = JSON.parse(fs.readFileSync(file, 'utf8')); st = { ...st, ...saved, config: { ...(saved.config || {}) } } } catch {}
  // the farm's iron and poppies still in the bag (booked in st.run.held, capped by what the bag really holds): a closed job says so, so
  // Walter knows where the iron is and that "iron farm start" stores it (lab: a shut corridor or a stop mid-walk left them unmentioned)
  function carried() {
    const S = bot._ap && bot._ap.S, h = (st.run && st.run.held) || {}
    const n = (name) => { const b = Math.max(0, h[name] || 0); try { return S ? Math.min(b, S.count(name)) : b } catch { return b } }
    const iron = n('iron_ingot'), pop = n('poppy')
    if (iron + pop <= 0) return ''
    const parts = [iron && `${iron} iron`, pop && `${pop} ${pop === 1 ? 'poppy' : 'poppies'}`].filter(Boolean)
    const one = iron + pop === 1
    return ` ${parts.join(' and ')} from the farm ${one ? 'is' : 'are'} in my bag; "iron farm start" stores ${one ? 'it' : 'them'}.`
  }
  const save = () => { try { const tmp = file + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(st, null, 1)); fs.renameSync(tmp, file) } catch (e) { log('save failed: ' + e.message) } }

  async function run(ctx, { quiet = false } = {}) {
    const S = bot._ap && bot._ap.S
    if (!S) { st.active = false; save(); say('Iron farm: my body skills are not loaded, so I cannot run it.'); return { status: 'done' } }
    const unlocked0 = !!st.run.unlocked, last0 = st.run.lastStop && st.run.lastStop.status
    let r
    try {
      r = await S.withCtx(ctx, () => runIronFarm(makeIo({ bot, S, ctx, api, floor: P.isPos(st.config.floor) ? st.config.floor : null }), st.config, st.run, { save, log, resumed: !!ctx.resumed }))
    } catch (e) {
      save()
      if (e && e.name === 'AbortError') throw e
      st.active = false; st.open = false; st.checkedAt = now(); save(); log('error ' + (e && e.stack || e)); say(`Iron farm stopped: ${e.message}. Job closed.${carried()}`); return { status: 'done' }
    } finally { try { S.closeWindows(); S.stopMoving() } catch {} }
    st.active = false; st.checkedAt = now()
    if (!keepsOpen(r.status)) st.open = false
    save()
    if (!unlocked0 && st.run.unlocked) say(`Renewable iron: the farm refilled ${st.run.unlocked.renewals} times after I emptied it, ${st.run.unlocked.ingots} new ingots stored.`)
    // the idle collections speak only when something changes; Walter's own runs always answer
    if (quiet && st.open && r.status === last0 && r.status !== 'collected') return { status: 'done' }
    if (quiet && r.status === 'collected') return { status: 'done' }
    const t = st.run.totals || {}
    say(`Iron farm ${r.status}: ${r.why}. ${t.credited || 0} new iron stored in all.${st.open ? '' : ' Job closed.' + carried()}`)
    return { status: 'done' }
  }
  function submit(opts = {}) {
    scheduler.submit({ name: 'ironfarm', key: 'ironfarm', priority: PRIORITY.FURNACE, onUserStop: 'park', run: (ctx) => run(ctx, opts), abort: () => { try { bot._ap.S.stopMoving() } catch {} } })
    try { scheduler.resumeParked && scheduler.resumeParked('ironfarm') } catch {}
  }
  const due = () => !!(st.open && !st.active && st.run.lastStop && keepsOpen(st.run.lastStop.status) && now() - (st.checkedAt || 0) >= INTERVAL_MS)
  try {
    scheduler.routine({
      name: 'ironfarm', priority: PRIORITY.FURNACE_IDLE, idleOnly: true, intervalMs: 60000, enabledFn: () => !!st.open, due,
      make: () => ({ name: 'ironfarm', key: 'ironfarm', abort: () => { try { bot._ap.S.stopMoving() } catch {} }, run: (ctx) => run(ctx, { quiet: true }) })
    })
  } catch (e) { log('routine not added: ' + e.message) }

  const POSRE = /\biron\s+farm\s+(floor|pod|materials|output)\s+(?:chest\s+)?(?:at\s+)?(-?\d+)[ ,]+(-?\d+)[ ,]+(-?\d+)/i
  const STARTRE = /^\W*iron\s+farm\s+(?:start|run|resume|build)\b/i
  const STOPRE = /^\W*iron\s+farm\s+(?:stop|cancel|pause)\b/i
  const STATUSRE = /^\W*iron\s+farm\s+status\b/i
  const PLANRE = /^\W*iron\s+farm\s+plan\b/i
  const KEYS = ['floor', 'pod', 'materials', 'output']
  function status() {
    const rep = report(st.run, st.config), m = rep.measured, last = st.run.lastStop
    return `Iron farm ${st.open ? 'open' : 'closed'}${st.active ? ', running' : ''}: ${m.commissioned ? 'built' : 'not built'}, ${m.collections} collections, ` +
      `${m.creditedIron} new iron stored, ${m.renewals} renewals${m.unlocked ? ' (renewable)' : ''}${last ? `; last stop ${last.status} (${last.why})` : ''}` +
      `${KEYS.filter(k => !P.isPos(st.config[k])).map(k => `; no ${k}`).join('')}.`
  }
  function planText() {
    if (!P.isPos(st.config.floor)) return 'Iron farm: say "iron farm floor X Y Z" first (the north-west corner of the 2x2 golem floor).'
    const steps = P.steps(st.config.floor), m = P.materials(steps)
    return `Iron farm floor at ${st.config.floor.join(' ')}: ${Object.entries(m).map(([k, n]) => `${n} ${k}`).join(', ')}; chest two below, hoppers one below, campfires on the floor. I never dig.`
  }
  try {
    api.commands.add({ name: 'ironfarm', help: 'iron farm floor|pod|materials|output X Y Z | iron farm plan | iron farm start | iron farm status | iron farm stop', risk: 'low',
      match: (u, t) => POSRE.test(t) || STARTRE.test(t) || STOPRE.test(t) || STATUSRE.test(t) || PLANRE.test(t),
      run(user, raw, norm) {
        const text = norm || String(raw || '').toLowerCase()
        const pm = POSRE.exec(text)
        if (pm) { const k = pm[1].toLowerCase(); st.config[k] = [Number(pm[2]), Number(pm[3]), Number(pm[4])]; save(); return say(`Iron farm ${k} set to ${st.config[k].join(' ')}.`) }
        if (STATUSRE.test(text)) return say(status())
        if (PLANRE.test(text)) return say(planText())
        if (STOPRE.test(text)) { st.open = false; st.active = false; save(); try { scheduler.cancel('ironfarm', 'cancelled') } catch {} return say('Iron farm job closed. Say "iron farm start" to open it again.' + carried()) }
        if (STARTRE.test(text)) {
          const gap = KEYS.filter(k => !P.isPos(st.config[k]))
          if (gap.length) return say(`Iron farm needs positions first: say "iron farm ${gap[0]} X Y Z".`)
          st.open = true; st.active = true; save(); submit()
          return say(st.run.commissioned ? 'Iron farm open: I collect the drops now and then and store the iron.' : 'Iron farm: checking the villagers and the pit, then building the collection floor.')
        }
      } })
  } catch (e) { log('command not added: ' + e.message) }

  return {
    name: 'ironfarm',
    start() { if (st.open && st.active) submit() },
    status: () => ({ open: st.open, active: st.active, config: st.config, ...report(st.run, st.config), lastStop: st.run.lastStop }),
    state: () => st,
    due
  }
}
module.exports.meta = require('./meta.json')
module.exports.makeIo = makeIo
module.exports.INTERVAL_MS = INTERVAL_MS
module.exports.normalizeConfig = normalizeConfig
