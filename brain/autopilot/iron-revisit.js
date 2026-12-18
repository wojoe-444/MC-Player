'use strict'

// Only plan from the bot's own completed branch observations. A visible
// side face is a proposal. It must still be rock when we get there.
const dirs = [[1, 0], [0, 1], [-1, 0], [0, -1]]
const ore = /^(deepslate_)?iron_ore$/
const rock = /^(stone|deepslate|tuff|granite|andesite|diorite|dirt|(deepslate_)?(iron|coal|copper|redstone|diamond|gold|emerald|lapis)_ore)$/
const open = /^(air|cave_air|torch|wall_torch)$/
const ttl = 30 * 60000

function choose(shaft, history, log, now) {
  const [x, bottom, z] = shaft.bottom
  const used = log.filter(a => a.id === shaft.id)
  if (used.length >= 4 || used.some(a => a.bottom === bottom)) return
  let best
  for (const r of history) {
    const { y, dir, level } = r, rise = y - bottom, age = now - r.at
    if (!(Number.isInteger(y) && rise >= 4 && rise <= 16 && y <= shaft.entry[1] - 4 &&
        age >= 0 && age < ttl && r.pickup > 0 && r.ores?.length && dirs[dir] &&
        level === JSON.stringify([shaft.id, x, y, z]))) continue
    const [dx, dz] = dirs[dir]
    if (dx === shaft.wall[0] && dz === shaft.wall[1]) continue
    const line = history.filter(a => a.level === level && a.dir === dir)
    if (line.some(a => !['length', 'stop'].includes(a.reason) || a.floor?.some(e => e.cut))) continue
    const recent = line.filter(a => now >= a.at && now - a.at < ttl)
    const prefix = Math.max(...recent.map(a => a.len))
    const faces = new Set(recent.flatMap(a => a.views))
    const harvested = new Set(line.filter(a => a.pickup > 0).flatMap(a => a.ores))
    for (const turn of [(dir + 1) % 4, (dir + 3) % 4]) {
      if (used.some(a => a.y === y && a.dir === dir && a.turn === turn)) continue
      const [tx, tz] = dirs[turn]
      for (let n = 4; n <= Math.min(12, prefix); n++) {
        const fx = x + dx * n + tx, fz = z + dz * n + tz
        const side = [y, y + 1].map(h => [fx, h, fz].join(','))
        if (!side.some(key => faces.has(key)) || side.some(key => harvested.has(key))) continue
        const distance = Math.min(...r.ores.map(key => {
          const [ox, oy, oz] = key.split(',').map(Number)
          return Math.hypot(ox - fx, oy - y, oz - fz)
        }))
        // Charge both walks through old space, even on the best level.
        const value = (1 - age / ttl) * Math.min(3, r.pickup) / (1 + distance / 6) - (2 * n + rise) / 80
        if (value > (best?.value ?? 0)) best = { id: shaft.id, bottom, y, dir, turn, n, value, source: r.at }
      }
    }
  }
  return best
}

async function run({ S, G, LD, M, shaft, route, trip, ready, badHeading, pending, injured, retreat }) {
  const st = G.state, { bot, v } = S
  const log = st.ironRevisits ||= []
  const a = pending || choose(shaft, st.ironViews, log, Date.now())
  if (!a || (!pending && !ready())) return
  if (!Number.isInteger(a.n) || a.n < 4 || a.n > 12 || !dirs[a.dir] || !dirs[a.turn] ||
      Math.abs(a.turn - a.dir) % 2 !== 1) return route.fail('invalid revisit route')
  const [x, bottom, z] = shaft.bottom, [wx, wz] = shaft.wall
  const [dx, dz] = dirs[a.dir], [tx, tz] = dirs[a.turn]
  const rung = v(x, a.y, z)
  const prefix = Array.from({ length: a.n }, (_, i) => rung.offset(dx * (i + 1), 0, dz * (i + 1)))
  const fork = prefix.at(-1)
  const cell = i => fork.offset(tx * i, 0, tz * i)
  const here = () => S.flo(bot.entity.position)
  const standing = p => bot.entity.onGround && here().equals(p) && Math.abs(bot.entity.position.y - p.y) < 0.02
  const dry = p => {
    const h = S.hazardNear(p, 1)
    return !h.water && !h.lava && !h.sculk
  }
  const stable = p => { const b = S.block(p); return rock.test(b?.name) && S.solid(b) }
  const tread = p => stable(p.offset(0, -1, 0)) && open.test(S.block(p)?.name) &&
    open.test(S.block(p.offset(0, 1, 0))?.name) && dry(p) && dry(p.offset(0, 1, 0))
  const path = prefix.slice()
  function accessible(target) {
    S.check()
    const shafts = LD.shafts(), sh = shafts.find(s => s.id === shaft.id)
    if (!sh || sh.digging || sh.by !== bot.username || !shaft.expedition ||
        !['entry', 'bottom', 'wall'].every(k => JSON.stringify(sh[k]) === JSON.stringify(shaft[k])) ||
        x !== shaft.entry[0] || z !== shaft.entry[2] || Math.abs(wx) + Math.abs(wz) !== 1 ||
        !stable(v(x, bottom - 1, z)) || badHeading(a.dir, rung) || badHeading(a.turn, fork, true)) return false
    const rooms = LD.rooms()
    const allowed = p => S.inZone(p) && !S.zoneRefuses(p) && !S.noDigAt(p) &&
      !(st.avoidMines || []).some(q => Math.hypot(p.x - q[0], p.z - q[2]) < (q[3] || 48)) &&
      !rooms.some(({ box: b }) => !b || (p.x >= b.x0 && p.x <= b.x1 && p.z >= b.z0 && p.z <= b.z1 && p.y + 1 >= b.y0 && p.y - 1 <= b.y1)) &&
      !shafts.some(s => s.id !== sh.id && Math.abs(s.entry[0] - p.x) + Math.abs(s.entry[2] - p.z) <= 1)
    for (let y = bottom; y < shaft.entry[1]; y++) {
      const p = v(x, y, z)
      if (!allowed(p) || S.block(p)?.name !== 'ladder' || !S.solid(S.block(p.offset(wx, 0, wz))) || !dry(p)) return false
    }
    return path.every(p => allowed(p) && tread(p)) && (!target || (allowed(target) &&
      Math.abs(target.x - x) + Math.abs(target.z - z) > 1 && target.y >= a.y && dry(target)))
  }
  const fail = reason => { a.reason = reason; G.save(); return route.fail('revisit ' + reason) }
  const mark = stage => { a.stage = stage; G.save() }
  // No repair, excavation or pathfinder fallback to get off or onto a rung.
  async function cross(out) {
    const goal = out ? prefix[0] : rung
    try {
      await bot.lookAt(goal.offset(0.5, 1.6, 0.5), true)
      bot.setControlState('forward', true)
      for (let i = 0; i < 36; i++) {
        await S.wait(50)
        S.check()
        if (out ? standing(goal) : LD.inColumn(shaft) && here().equals(rung)) return true
        if (Math.abs(bot.entity.position.y - a.y) > 0.85 || !tread(prefix[0])) return false
      }
      return false
    } finally { bot.clearControlStates() }
  }
  async function walk(p) {
    if (!accessible()) return false
    await S.goto(new S.goals.GoalBlock(p.x, p.y, p.z), { dig: false, escalate: false, ms: 10000, maxMs: 10000, _closer: true })
    S.check()
    return standing(p) && accessible()
  }
  // On restart only retrace the occupied segment, including a step that
  // may have completed immediately before interruption. Never resume a cut.
  if (pending) {
    if (!prefix.some(standing)) {
      const n = here().distanceTo(fork)
      if (!Number.isInteger(n) || n > 12 || !standing(cell(n))) return fail('off path')
      for (let i = 1; i <= n; i++) path.push(cell(i))
    }
    return retrace()
  }
  if (!LD.inColumn(shaft) || !here().equals(v(...shaft.bottom)) || !accessible() ||
      S.nearSpawner(st, fork, 12) || S.nearSpawner(st, rung, 12)) {
    st.ironRevisitDecline = { ...a, at: Date.now(), reason: 'unsafe access' }
    return
  }
  // Charge the attempt before movement. Neither an abort nor a process
  // restart can turn the same old prefix into a fresh decision.
  Object.assign(a, { root: G.mission.status().active.id, at: Date.now(), stage: 'climb', len: 0, walked: 0, views: [], ores: [] })
  log.push(a)
  if (log.length > 24) log.shift()
  G.save()
  if (!await LD.rideTo(shaft, a.y, 15000, { existingOnly: true }) || !LD.inColumn(shaft) || !here().equals(rung) ||
      !accessible()) return fail('landing')
  if (injured?.()) return retreat()
  if (!ready() || !await cross(true)) return fail('landing')
  mark('landed')
  if (injured?.()) return retrace()
  if (!await walk(fork)) return fail('prefix')
  a.walked = a.n
  mark('probe')
  const views = new Set(), ores = new Set()
  const safe = p => ready() && standing(path.at(-1)) && accessible(p) && !S.nearSpawner(st, p, 12)
  let cutAt = -Infinity
  async function cut(b) {
    const p = b.position
    const check = () => safe(p) && S.block(p)?.name === b.name && rock.test(b.name) &&
      !/^(gravel|sand|red_sand|suspicious_gravel|suspicious_sand)$/.test(S.block(p.offset(0, 1, 0))?.name) &&
      !S.noDigAt(p, b.name) && !S.isEstablished(b, true) && !S.placedLog?.at(p, b.name) &&
      S.canSee(b) && S.inReach(b) && S.canHarvest(b)
    if (!check() || !await S.digBlock(b, { beforeDig: check })) return false
    cutAt = Date.now()
    return true
  }
  a.reason = 'length'
  for (let i = 1; i <= 12; i++) {
    S.check()
    S.noteSpawners(st)
    route.pickup(trip)
    if (trip.cargo || !safe(cell(i))) { a.reason = 'stop'; break }
    const p = cell(i), head = p.offset(0, 1, 0)
    if (!stable(head) || !stable(p) || !stable(p.offset(0, -1, 0)) ||
        !stable(p.offset(0, 2, 0)) || !await cut(S.block(head)) || !await cut(S.block(p)) || !tread(p)) {
      a.reason = 'blocked'; break
    }
    path.push(p)
    if (!await walk(p)) { a.reason = 'stuck'; break }
    a.len++
    for (const off of [[tz, 0, tx], [-tz, 0, -tx], [tx, 0, tz], [tz, 1, tx], [-tz, 1, -tx], [tx, 1, tz], [0, 2, 0], [0, -1, 0]]) {
      const b = S.block(p.offset(...off))
      if (!b || !S.solid(b) || !S.canSee(b)) continue
      const key = b.position.toArray().join(',')
      views.add(key)
      if (ore.test(b.name)) {
        ores.add(key)
        if (b.position.y >= a.y && trip.cargo < 4 && await cut(b)) { await S.wait(500); route.pickup(trip) }
      }
    }
    if (i % 6 === 0 && safe(p)) await M.torch()
  }
  // A cell cut but not walked into (the branch stopped right after the cut: hurt, a wet or blocked feet cell) leaves its drop one step
  // ahead. Stand until the pickup delay (10 ticks) has run so it comes along, instead of lying in the half-open cell (physics lab, Wave 15C).
  const settle = 700 - (Date.now() - cutAt)
  if (settle > 0) await S.wait(settle)
  route.pickup(trip)
  Object.assign(a, { views: [...views], ores: [...ores], pickup: trip.cargo })
  G.dayCount('tunnels', 1)
  return retrace()

  async function retrace() {
    mark('return')
    route.pickup(trip)
    if (!path.some(standing) || !accessible() || (!prefix.some(standing) && !await walk(fork)) ||
        !await walk(prefix[0])) return fail('return')
    a.backAtLanding = Date.now()
    if (!await cross(false)) return fail('reentry')
    route.pickup(trip)
    a.pickup = trip.cargo
    mark('column')
    if (trip.cargo) {
      G.dayCount('iron', trip.cargo)
      const ok = await route.exit(trip, shaft)
      if (ok) mark('home')
      return ok
    }
    if (injured?.()) return retreat()
    if (!await LD.rideTo(shaft, bottom, 15000, { existingOnly: true }) ||
        !LD.inColumn(shaft) || !here().equals(v(...shaft.bottom))) return fail('bottom')
    mark('bottom')
    return a.len > 0 || fail(a.reason || 'interrupted')
  }
}

module.exports = { choose, run }
