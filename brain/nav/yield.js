// Corridor yield: two players meet head-on in a passage one body wide, and neither can get by.
//
// On a real server players are 0.6 x 1.8 boxes that push each other; in a 1-wide tunnel two of them walking at each other simply stall, and
// mineflayer-pathfinder (which only prices the cell another entity stands in) keeps pressing forward. Without help both bots then climb the
// stuck ladder (jump, sidestep, back up...), re-plan the same corridor and meet again: a deadlock until both give up, and with the production
// default (escalate: true) a 'stuck' go-to escalates to the digging planner, which would tunnel round a person.
//
// What this does instead, using only what a player could know (the positions of the players in bot.entities and the blocks next to the bot):
//   1. detect   the pathfinder is walking, the bot has not moved for a few ticks, and a player's body touches it and covers one of the next
//               path cells; and there is no way round that body in the blocks nearby (a tight passage). Nothing else ever starts an episode,
//               so a bot that walks through another one in a lab without body collision, or past one in an open room, is left alone.
//   2. decide   deterministically, the same way on both bots: a player that has stood still for a while (a person waiting, a bot at work) is
//               an obstacle, not a partner: wait for it in place. Otherwise the player whose name sorts LAST yields and the other holds
//               (both bots see both names, so they always agree; swap the names and the other one yields).
//   3. yield    walk (plain pathfinder, no digging, no placing) to the nearest pocket on its own side: a standing cell whose body does not cut
//               the other player off from anything (an alcove, a passing bay, a cell of a wider room), then wait there until the way to its own
//               next stretch of path is free of the other player, and carry on with the original goal.
//      hold     stop pressing, wait until the way ahead is free, carry on. Live re-check: if the other player has not backed off after holdTicks
//               (a person, a bot without this code, a bot with no pocket), the holder yields itself if it has a pocket.
//   4. bounds   every wait has a cap; when it runs out the go-to ends with err 'blocked by player'. That error is not one reach.js retries, so
//               even an escalating go-to never digs round a player. A stuck monitor that gives up with a player's body in the way reports the
//               same error, for the same reason.
// The navigator owns the effects (pause, walk to the pocket, resume, fail); this module only decides. Cost when no player is near: one scan
// of bot.entities every scanTicks ticks.
const { Vec3 } = require('vec3')
const B = require('./blocks')

const BAD = /lava|fire|cactus|magma|campfire|powder_snow|berry|cobweb|portal|sculk|pointed_dripstone|tripwire|water/
const DEFAULTS = {
  enabled: true,
  near: 8,              // players further than this are not tracked
  scanTicks: 10,        // re-list the nearby players this often (every tick during an episode)
  contactGap: 0.35,     // body to body gap (blocks) that counts as touching
  stallTicks: 8,        // the bot has moved less than stallMove over this many ticks of walking...
  stallMove: 0.15,
  lookahead: 3,         // ...and the other body covers one of the next path cells
  targetNodes: 16,      // how far along the saved path the "way ahead" target may lie
  box: 14,              // half size of the local block graph, around where the episode began
  maxRetreat: 16,       // pocket search depth (steps)
  stillTicks: 40,       // a player that has not moved this long before the encounter is standing still
  stillMove: 0.1,
  stillMin: 10,         // ...or has not moved at all since it was first seen, this many ticks ago or more
  holdTicks: 40,        // holder's live re-check: the other has backed off by retreatGain blocks by now, or the holder yields
  retreatGain: 0.5,
  clearTicks: 4,        // the way must stay free this long before going on
  checkEvery: 2,
  waitTicks: 400,       // longest hold / wait in a pocket (20 s)
  stillWaitTicks: 200,  // longest wait behind a player standing still (10 s)
  retreatTicks: 300,    // longest walk to a pocket
  maxEpisodes: 6,       // per go-to
  cooldownTicks: 20,    // no new episode right after one ended
  partnerTicks: 1200    // a player met moving is never taken for one standing still for this long after
}
const K = (x, y, z) => `${x},${y},${z}`
const N4 = [[1, 0], [-1, 0], [0, 1], [0, -1]]
const isPlayer = (e) => e && (e.type === 'player' || e.name === 'player')

class CorridorYield {
  constructor({ bot, log = () => {}, config = {} }) {
    this.bot = bot
    this.log = log
    this.cfg = { ...DEFAULTS, ...(config === false ? { enabled: false } : (config || {})) }
    this.t = 0
    this.seen = new Map()        // entity id -> { pos, movedAt, firstAt, seenAt }: when each nearby player last moved
    this.partners = new Map()    // entity id -> tick of the last head-on meeting with it while it was moving
    this.near = []
    this.trail = []              // the bot's own positions while the pathfinder walks (stall test)
    this.ep = null               // the episode in progress
    this.pocketGoal = null       // the pathfinder goal of a walk to a pocket (the navigator lets it through)
    this.pausing = false         // set while this module clears the pathfinder goal
    this.cooldownUntil = 0
    this.history = []            // the last episodes, for status and tests
    this.stats = { episodes: 0, held: 0, yielded: 0, flipped: 0, blocked: 0, resumed: 0, failed: 0, bypass: 0 }
  }
  get enabled() { return this.cfg.enabled !== false }
  get active() { return !!this.ep }
  owns(goal) { return !!goal && goal === this.pocketGoal }

  // ---------- per tick (called by the navigator) ----------
  // c = the go-to in flight (or null); io = { path, maneuvering, pause(), walkTo(x, y, z), resume(), fail(err) }.
  // Returns true while an episode owns the go-to (the navigator then leaves the pathfinder alone this tick).
  tick(c, io) {
    if (!this.enabled) return false
    this.t++
    this.track()
    if (!c || c.dynamic) { if (this.ep) this.end('no go-to'); return false }
    if (this.ep && this.ep.c !== c) this.end('new go-to')
    if (!this.ep) return this.detect(c, io)
    return this.run(c, io)
  }

  track() {
    const me = this.bot.entity
    if (!me || !me.position) return
    if (this.ep || this.t % this.cfg.scanTicks === 0) {
      const near = []
      for (const e of Object.values(this.bot.entities || {})) {
        if (!e || e === me || e.id === me.id || !e.position || !isPlayer(e)) continue
        if (e.position.distanceTo(me.position) <= this.cfg.near) near.push(e)
      }
      this.near = near
      if (this.seen.size) for (const [id, s] of this.seen) if (this.t - s.seenAt > 400) this.seen.delete(id)
    }
    for (const e of this.near) {
      const s = this.seen.get(e.id)
      if (!s) { this.seen.set(e.id, { pos: e.position.clone(), movedAt: this.t, firstAt: this.t, seenAt: this.t }); continue }
      s.seenAt = this.t
      if (s.pos.distanceTo(e.position) > this.cfg.stillMove) { s.pos = e.position.clone(); s.movedAt = this.t }
    }
  }

  detect(c, io) {
    const bot = this.bot, me = bot.entity
    const walking = bot.pathfinder && bot.pathfinder.goal && bot.pathfinder.isMoving()
    if (!walking || !this.near.length || io.maneuvering) { this.trail.length = 0; return false }
    this.trail.push(me.position.clone())
    if (this.trail.length > this.cfg.stallTicks) this.trail.shift()
    if (this.trail.length < this.cfg.stallTicks || this.t < this.cooldownUntil) return false
    const a = this.trail[0], p = me.position
    if (Math.hypot(p.x - a.x, p.z - a.z) >= this.cfg.stallMove) return false
    const path = io.path || []
    const hit = this.obstructor(path, this.cfg.contactGap)
    if (!hit) return false
    const { other, index } = hit
    // the way ahead: the furthest cell of the path past the other body that the bot could walk to if nobody were there
    const anchor = this.standCell(p)
    if (!anchor) return false
    const box = this.boxAround(anchor)
    const free = this.bfs(anchor, { box })
    let target = null
    for (let i = index; i < path.length && i < index + this.cfg.targetNodes; i++) {
      const n = path[i], cell = { x: Math.floor(n.x), y: Math.floor(n.y + 1e-3), z: Math.floor(n.z) }
      if (free.has(K(cell.x, cell.y, cell.z)) && !this.occupies(other)(cell.x, cell.y, cell.z)) target = cell
    }
    if (!target) return false
    if (this.reachable(anchor, target, other, box)) {           // there is a way round that body: not a corridor matter
      this.stats.bypass++
      this.cooldownUntil = this.t + this.cfg.cooldownTicks
      return false
    }
    c.yieldEpisodes = (c.yieldEpisodes || 0) + 1
    if (c.yieldEpisodes > this.cfg.maxEpisodes) { this.trail.length = 0; io.fail('blocked by player'); this.stats.failed++; return true }
    // standing still: no move for stillTicks, or never seen to move at all in stillMin ticks of watching it
    // A player this bot met head-on a moment ago is a partner that stopped because of it, not a person standing about.
    const s = this.seen.get(other.id)
    const partner = this.partners.has(other.id) && this.t - this.partners.get(other.id) < this.cfg.partnerTicks
    const still = !partner && !!s && (this.t - s.movedAt >= this.cfg.stillTicks || (s.movedAt === s.firstAt && this.t - s.firstAt >= this.cfg.stillMin))
    this.stats.episodes++
    this.ep = { c, id: other.id, name: other.username || String(other.id), anchor, box, target, t0: this.t, stateT: this.t, startPos: other.position.clone(), startDist: other.position.distanceTo(p), clearRun: 0, walks: 0, flipped: false, role: null, state: null, pocket: null }
    this.trail.length = 0
    if (!still) this.partners.set(other.id, this.t)
    if (still) return this.become('blocked', io, `${this.ep.name} has been standing in the way for ${((this.t - s.movedAt) / 20).toFixed(1)}s; waiting for it`)
    if (this.yieldsTo(other)) return this.retreat(io, 'yield')
    return this.become('hold', io, `holding: ${this.ep.name} yields (name order)`)
  }

  // deterministic and the same on both bots: the name that sorts last yields (entity id on a tie)
  yieldsTo(other) {
    const mine = String(this.bot.username || ''), theirs = String(other.username || '')
    if (mine !== theirs) return mine > theirs
    return (this.bot.entity.id || 0) > (other.id || 0)
  }

  become(state, io, why) {
    const ep = this.ep
    ep.state = state; ep.stateT = this.t; ep.clearRun = 0
    if (!ep.role) ep.role = state
    if (state === 'hold') this.stats.held++
    if (state === 'blocked') this.stats.blocked++
    io.pause()
    this.log(`yield: ${why}`)
    return true
  }

  retreat(io, why) {
    const ep = this.ep, other = this.bot.entities[ep.id]
    const pocket = other ? this.findPocket(other) : null
    if (!pocket) return this.become('hold', io, `no pocket to step into on my side; holding for ${ep.name}`)
    ep.pocket = pocket; ep.state = 'retreat'; ep.stateT = this.t; ep.clearRun = 0
    if (!ep.role) ep.role = 'yield'
    if (why === 'flip') { ep.flipped = true; this.stats.flipped++ }
    this.stats.yielded++
    ep.walks++
    this.pocketGoal = io.walkTo(pocket.x, pocket.y, pocket.z)
    this.log(`yield: ${why === 'flip' ? ep.name + ' did not back off; ' : ''}stepping into ${pocket.x},${pocket.y},${pocket.z} (${pocket.d} steps) to let ${ep.name} by`)
    return true
  }

  run(c, io) {
    const ep = this.ep, bot = this.bot
    const other = bot.entities[ep.id]
    if (!other || !other.position) return this.resume(io, `${ep.name} is gone`)
    if (io.maneuvering) return true
    const elapsed = this.t - ep.stateT
    if (ep.state !== 'retreat' && (this.t - ep.t0) % this.cfg.checkEvery === 0) {
      const here = this.standCell(bot.entity.position)
      ep.clearRun = here && this.reachable(here, ep.target, other, ep.box) ? ep.clearRun + this.cfg.checkEvery : 0
    }
    switch (ep.state) {
      case 'retreat': {
        const p = bot.entity.position, q = ep.pocket
        const there = Math.floor(p.x) === q.x && Math.floor(p.z) === q.z && Math.abs(Math.floor(p.y + 1e-3) - q.y) <= 1
        const walking = bot.pathfinder.goal === this.pocketGoal && bot.pathfinder.isMoving()
        if (there && !walking) { this.pocketGoal = null; return this.become('wait', io, `in the pocket at ${q.x},${q.y},${q.z}; waiting for ${ep.name} to pass`) }
        if (elapsed > this.cfg.retreatTicks) return this.fail(io, 'could not reach the pocket')
        ep.idle = walking || there ? 0 : (ep.idle || 0) + 1
        if (ep.idle > 20) {                                    // the walk ended short of the pocket (or found no path): try again, a few times
          if (ep.walks >= 3) return this.fail(io, 'the pocket walk keeps stopping')
          ep.walks++; ep.idle = 0
          this.pocketGoal = io.walkTo(q.x, q.y, q.z)
        }
        return true
      }
      case 'hold':
        if (ep.clearRun >= this.cfg.clearTicks) return this.resume(io, `the way past ${ep.name} is free`)
        if (!ep.rechecked && elapsed >= this.cfg.holdTicks) {
          ep.rechecked = true
          const gain = other.position.distanceTo(bot.entity.position) - ep.startDist
          if (gain < this.cfg.retreatGain) return this.retreat(io, 'flip')
        }
        if (elapsed > this.cfg.waitTicks) return this.fail(io, `held ${(elapsed / 20).toFixed(0)}s`)
        return true
      case 'wait':
        if (ep.clearRun >= this.cfg.clearTicks) return this.resume(io, `${ep.name} has passed`)
        if (elapsed > this.cfg.waitTicks) return this.fail(io, `waited ${(elapsed / 20).toFixed(0)}s in the pocket`)
        return true
      case 'blocked':
        if (ep.clearRun >= this.cfg.clearTicks) return this.resume(io, `${ep.name} moved out of the way`)
        if (other.position.distanceTo(ep.startPos) > 0.6) {          // it started moving but is still in the way: a meeting after all
          ep.startPos = other.position.clone(); ep.startDist = other.position.distanceTo(bot.entity.position)
          if (this.yieldsTo(other)) return this.retreat(io, 'yield')
          return this.become('hold', io, `${ep.name} is moving now; holding (name order)`)
        }
        if (elapsed > this.cfg.stillWaitTicks) return this.fail(io, `${ep.name} stood in the only way for ${(elapsed / 20).toFixed(0)}s`)
        return true
    }
    return true
  }

  resume(io, why) {
    this.record('resumed')
    this.stats.resumed++
    this.log(`yield: ${why}; going on`)
    this.end()
    this.cooldownUntil = this.t + this.cfg.cooldownTicks
    this.trail.length = 0
    io.resume()
    return false
  }

  fail(io, why) {
    this.record('failed: ' + why)
    this.stats.failed++
    this.log(`yield: giving up (${why}); nothing dug, nothing placed`)
    io.fail('blocked by player')
    this.end()
    return true
  }

  record(outcome) {
    const ep = this.ep
    if (!ep) return
    this.history.push({ other: ep.name, role: ep.role, flipped: ep.flipped, state: ep.state, pocket: ep.pocket ? [ep.pocket.x, ep.pocket.y, ep.pocket.z] : null, pocketSteps: ep.pocket ? ep.pocket.d : null, ticks: this.t - ep.t0, outcome })
    if (this.history.length > 20) this.history.shift()
  }

  // the navigator calls this when the go-to ends (any reason)
  end() { this.ep = null; this.pocketGoal = null }

  // A player's body touching the bot that covers one of the next path cells (the stuck monitor asks too, to report 'blocked by player').
  obstructor(path, gap = this.cfg.contactGap) {
    for (const e of this.near) {
      if (this.gap(e) > gap) continue
      const occ = this.occupies(e)
      for (let i = 0; i < path.length && i < this.cfg.lookahead; i++) {
        const n = path[i]
        if (occ(Math.floor(n.x), Math.floor(n.y + 1e-3), Math.floor(n.z))) return { other: e, index: i }
      }
    }
    return null
  }
  playerAhead(path) { return this.enabled && (!!this.ep || !!this.obstructor(path || [], 0.5)) }

  // ---------- geometry ----------
  gap(e) {
    const p = this.bot.entity.position, q = e.position
    const w = ((this.bot.entity.width || 0.6) + (e.width || 0.6)) / 2
    if (Math.abs(q.y - p.y) >= Math.max(this.bot.entity.height || 1.8, e.height || 1.8)) return Infinity
    return Math.max(Math.abs(q.x - p.x) - w, Math.abs(q.z - p.z) - w)
  }
  // (x, y, z) -> does a body standing in that cell (feet y, head y + 1) overlap the player's box?
  occupies(e) {
    const h = (e.width || 0.6) / 2, q = e.position, eps = 1e-3
    const x0 = Math.floor(q.x - h + eps), x1 = Math.floor(q.x + h - eps), z0 = Math.floor(q.z - h + eps), z1 = Math.floor(q.z + h - eps)
    const yLo = q.y, yHi = q.y + (e.height || 1.8)
    return (x, y, z) => x >= x0 && x <= x1 && z >= z0 && z <= z1 && y < yHi - eps && y + 2 > yLo + eps
  }
  boxAround(c) { const r = this.cfg.box; return { x0: c.x - r, x1: c.x + r, z0: c.z - r, z1: c.z + r, y0: c.y - 4, y1: c.y + 4 } }

  passable(b) { return !!b && (b.boundingBox === 'empty' || B.isHandOpenable(b.name)) && !BAD.test(b.name) }
  floor(b) { return !!b && b.boundingBox === 'block' && !BAD.test(b.name) && !B.isHandOpenable(b.name) }
  standable(x, y, z, memo) {
    const k = K(x, y, z)
    let v = memo.get(k)
    if (v !== undefined) return v
    const at = (dy) => this.bot.blockAt(new Vec3(x, y + dy, z))
    v = this.floor(at(-1)) && this.passable(at(0)) && this.passable(at(1))
    memo.set(k, v)
    return v
  }
  clearAt(x, y, z, memo) {
    const k = 'c' + K(x, y, z)
    let v = memo.get(k)
    if (v === undefined) { v = this.passable(this.bot.blockAt(new Vec3(x, y, z))); memo.set(k, v) }
    return v
  }
  // the cell a body at `pos` stands in (its feet cell, or the one below while it is in the air)
  standCell(pos) {
    const memo = new Map(), x = Math.floor(pos.x), z = Math.floor(pos.z), y = Math.floor(pos.y + 1e-3)
    for (const dy of [0, -1, 1]) if (this.standable(x, y + dy, z, memo)) return { x, y: y + dy, z }
    return null
  }
  // breadth-first over standing cells (4 neighbours, a step up or down of one), inside `box`, never into a cell `blocked` says no to.
  // Returns a Map key -> { x, y, z, d } in visiting order.
  bfs(start, { box, blocked = null, maxDepth = Infinity, stopAt = null, memo = new Map() } = {}) {
    const seen = new Map()
    if (!start) return seen                                                    // the start is never blocked: at contact the other box reaches into it
    seen.set(K(start.x, start.y, start.z), { x: start.x, y: start.y, z: start.z, d: 0 })
    const queue = [seen.get(K(start.x, start.y, start.z))]
    for (let qi = 0; qi < queue.length; qi++) {
      const n = queue[qi]
      if (stopAt && K(n.x, n.y, n.z) === stopAt) break
      if (n.d >= maxDepth) continue
      for (const [dx, dz] of N4) {
        const x = n.x + dx, z = n.z + dz
        if (box && (x < box.x0 || x > box.x1 || z < box.z0 || z > box.z1)) continue
        for (const dy of [0, 1, -1]) {
          const y = n.y + dy
          if (box && (y < box.y0 || y > box.y1)) continue
          const k = K(x, y, z)
          if (seen.has(k)) break
          if (!this.standable(x, y, z, memo)) continue
          if (dy === 1 && !this.clearAt(n.x, n.y + 2, n.z, memo)) continue           // head room to step up
          if (dy === -1 && !this.clearAt(x, y + 2, z, memo)) continue                  // room to walk over the edge
          if (blocked && blocked(x, y, z)) break
          const m = { x, y, z, d: n.d + 1 }
          seen.set(k, m); queue.push(m)
          break
        }
      }
    }
    return seen
  }
  reachable(from, to, other, box) {
    const occ = this.occupies(other)
    if (!to || occ(to.x, to.y, to.z)) return false
    return this.bfs(from, { box, blocked: occ, stopAt: K(to.x, to.y, to.z) }).has(K(to.x, to.y, to.z))
  }
  // The nearest cell on the bot's own side (not through the other body) where a body cuts the other player off from nothing:
  // every cell the other player can reach now, it can still reach with the bot standing there.
  // Among the pockets a few steps deeper than the nearest one, the one least in the passer's line wins: a cell next to a cell that would cut
  // the passage (the corridor mouth) costs 2 more steps, a cell on the corridor's own axis 1 more (the passer walks straight out of it).
  findPocket(other) {
    const ep = this.ep, me = this.standCell(this.bot.entity.position), H = this.standCell(other.position)
    if (!me || !H) return null
    const box = ep.box, occ = this.occupies(other), memo = new Map()
    const mine = this.bfs(me, { box, blocked: occ, maxDepth: this.cfg.maxRetreat, memo })
    const all = this.bfs(H, { box, memo }).size
    const verdict = new Map()
    const valid = (n) => {
      const k = K(n.x, n.y, n.z)
      if (!verdict.has(k)) verdict.set(k, this.bfs(H, { box, memo, blocked: (x, y, z) => x === n.x && y === n.y && z === n.z }).size >= all - 1)
      return verdict.get(k)
    }
    const alongX = Math.abs(me.x - H.x) >= Math.abs(me.z - H.z)
    let best = null, firstD = Infinity
    for (const n of mine.values()) {
      if (n.d > firstD + 3) break
      if (occ(n.x, n.y, n.z) || !valid(n)) continue                           // never a cell the other body is in (the bot's own, at contact)
      if (firstD === Infinity) firstD = n.d
      let score = n.d + ((alongX ? n.z === me.z : n.x === me.x) ? 1 : 0)
      for (const [dx, dz] of N4) {
        const m = mine.get(K(n.x + dx, n.y, n.z + dz))
        if (m && !valid(m)) { score += 2; break }
      }
      if (!best || score < best.score) best = { ...n, score }
    }
    return best
  }

  status() { return { enabled: this.enabled, active: this.ep ? { other: this.ep.name, state: this.ep.state, ticks: this.t - this.ep.t0, pocket: this.ep.pocket } : null, ...this.stats } }
}

module.exports = { CorridorYield, DEFAULTS }
