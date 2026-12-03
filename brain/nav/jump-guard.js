// JumpGuard: no repeated hop that clears nothing. A hop that was walking forward and comes down in the cell it went up from, at the same height, has
// got over nothing: a block over the step is in the way (a block the bot cannot see, a ghost, or one the planner does not have). mineflayer-pathfinder
// asks for the jump again on every landing, so the bot hops at the foot of the step about every 0.7 s (88 a minute: the telemetry flag "bunny-hopping")
// until the stuck monitor moves it, and then the planner brings it back to the same foot. This guard counts those hops. After two from one cell,
// jumps from that cell, facing the same way, are dropped for a minute, so the stuck monitor gives the walk up or re-routes it instead of hopping again.
// Pillaring (looking straight down at the feet) is left alone. A hop that gains height, or leaves its cell, does not count.
//
// It wraps bot.setControlState (every caller, the pathfinder included) and reads the ground state at each physics tick and at each jump request,
// so a landing in the same tick as the request is seen. It owns no timers: time is counted in physics ticks.
const FAILS = 2                  // hops from one cell that come down in it, at the same height, before jumps from it are dropped
const BAN_TICKS = 1200           // how long (60 s of game time) they stay dropped
const SAME_HEADING = Math.PI / 4 // a jump is dropped only when the bot faces within this many radians of the heading it hopped on (a turn away is a new jump)

// the size of the turn from heading a to heading b, in radians (0..pi)
function turn(a, b) { let d = (a - b) % (2 * Math.PI); if (d > Math.PI) d -= 2 * Math.PI; if (d < -Math.PI) d += 2 * Math.PI; return Math.abs(d) }

class JumpGuard {
  constructor({ bot, log = () => {} }) {
    this.bot = bot
    this.log = log
    this.stats = { dropped: 0, hops: 0 }
    this._orig = null
    this._mine = null
    this.t = 0                   // physics ticks seen
    this.wasGround = true
    this.ground = null           // the cell the bot last stood in on the ground
    this.takeoff = null          // the cell a jump left from, until it lands
    this.takeoffFwd = false      // whether forward was held when it left
    this.takeoffYaw = 0          // the heading it left on
    this.same = new Map()        // cell -> forward hops that came down in it at the same height
    this.blocked = new Map()     // cell -> { until: the tick the drop ends, yaw: the heading of the hops }
    this._onTick = () => this.tick()
  }

  attach() {
    const bot = this.bot
    if (this._mine || typeof bot.setControlState !== 'function') return this
    const orig = bot.setControlState, self = this
    const mine = function (control, state, ...rest) {
      if (control === 'jump' && state && self.holdsJump()) { self.stats.dropped++; return orig.call(this, 'jump', false, ...rest) }
      return orig.call(this, control, state, ...rest)
    }
    this._orig = orig; this._mine = mine
    bot.setControlState = mine
    bot.on('physicsTick', this._onTick)
    return this
  }

  detach() {
    const bot = this.bot
    bot.removeListener('physicsTick', this._onTick)
    if (this._mine && bot.setControlState === this._mine) bot.setControlState = this._orig
    this._mine = null; this._orig = null
  }

  cellOf(p) { return `${Math.floor(p.x)},${Math.floor(p.y + 1e-3)},${Math.floor(p.z)}` }

  // the ground and air state as of now: a takeoff is noted when the bot leaves the ground upwards, a landing is judged when it is back on it
  observe() {
    const e = this.bot.entity
    if (!e || !e.position) return
    const g = !!e.onGround
    if (g) {
      if (!this.wasGround && this.takeoff !== null) {
        const here = this.cellOf(e.position)
        if (here === this.takeoff) {
          if (this.takeoffFwd) {
            this.stats.hops++
            const n = (this.same.get(here) || 0) + 1
            this.same.set(here, n)
            if (n === FAILS) {
              this.blocked.set(here, { until: this.t + BAN_TICKS, yaw: this.takeoffYaw })
              this.log(`hop: jumped from ${here} twice walking forward and came down in it at the same height (nothing cleared); no more jumps from there facing that way for a minute`)
            }
          }
        } else this.same.delete(this.takeoff)                              // gained height or moved on: that cell's count starts again
        this.takeoff = null
      }
      this.ground = this.cellOf(e.position)
    } else if (this.wasGround && e.velocity && e.velocity.y > 0.1) {
      this.takeoff = this.ground
      this.takeoffFwd = !!(this.bot.controlState || {}).forward
      this.takeoffYaw = typeof e.yaw === 'number' ? e.yaw : 0
    }
    this.wasGround = g
  }

  tick() {
    this.t++
    if (this.t % 200 === 0) for (const [k, b] of this.blocked) if (b.until <= this.t) this.blocked.delete(k)
    this.observe()
  }

  // True when a jump requested now would be another hop, on the heading of the blocked ones, from a cell where two forward hops came down at the
  // same height (not pillaring, and not a turn away: a jump away from the obstacle has a reason of its own)
  holdsJump() {
    this.observe()
    const e = this.bot.entity
    if (!e || !e.position || !e.onGround) return false
    if (typeof e.pitch === 'number' && e.pitch <= -0.9) return false                     // looking down at the feet (mineflayer: negative pitch is down): pillaring, the jump is the job
    const b = this.blocked.get(this.cellOf(e.position))
    if (!b || b.until <= this.t) return false
    return turn(typeof e.yaw === 'number' ? e.yaw : 0, b.yaw) < SAME_HEADING
  }
}

module.exports = { JumpGuard, FAILS, BAN_TICKS }
