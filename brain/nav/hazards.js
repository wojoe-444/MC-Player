// Runtime hazard handling that complements the planner's avoidance (see movements.js):
//   HazardGuard   - if the bot ends up in lava/fire anyway (pushed, block changed under it), climb out the shortest safe way
//   MotionMonitor - watches per-tick displacement, so "no teleport-like jumps" is something we can assert and report
// Both are driven by `physicsTick` and own no timers.
const { Vec3 } = require('vec3')
const B = require('./blocks')
const los = require('../los')

const BURNING = new Set(['lava', 'fire', 'soul_fire', 'magma_block', 'campfire', 'soul_campfire', 'cactus'])
const EXIT_DIRS = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]]
const EXIT_DY = [0, 1, -1]

class HazardGuard {
  constructor({ bot, penalties, log = () => {}, onHazard = () => {} }) {
    this.bot = bot
    this.pen = penalties
    this.log = log
    this.onHazard = onHazard
    this.escape = null            // { left, dir:{x,z} }
    this.t = 0
    this.lastReport = -1e9
    this.stats = { escapes: 0 }
    this._onTick = () => this.tick()
  }
  attach() { this.bot.on('physicsTick', this._onTick); return this }
  detach() { this.bot.removeListener('physicsTick', this._onTick); this.escape = null }

  nameAt(x, y, z) {
    const defAt = los.fastDefReader(this.bot)
    if (defAt) { const d = defAt(Math.floor(x), Math.floor(y), Math.floor(z)); return d ? d.name : null }
    const b = this.bot.blockAt(new Vec3(Math.floor(x), Math.floor(y), Math.floor(z)))
    return b ? b.name : null
  }
  inDanger() {
    const p = this.bot.entity.position
    if (this.bot.entity.isInLava) return 'lava'
    const fx = Math.floor(p.x), fz = Math.floor(p.z)
    const defAt = los.fastDefReader(this.bot)
    const readName = defAt
      ? (y) => { const d = defAt(fx, Math.floor(y), fz); return d ? d.name : null }
      : (y) => { const b = this.bot.blockAt(new Vec3(fx, Math.floor(y), fz)); return b ? b.name : null }
    const n0 = readName(p.y)
    if (n0 === 'lava' || n0 === 'fire' || n0 === 'soul_fire') return n0
    const n1 = readName(p.y + 1)
    if (n1 === 'lava' || n1 === 'fire' || n1 === 'soul_fire') return n1
    const under = readName(p.y - 0.2)
    if (under === 'magma_block' || under === 'campfire' || under === 'soul_campfire') return under
    return null
  }

  // best direction to leave: nearest horizontal neighbour cell that is not hazardous and has something to stand on
  pickExit() {
    const p = this.bot.entity.position
    const fx = Math.floor(p.x), fy = Math.floor(p.y + 1e-3), fz = Math.floor(p.z)
    const defAt = los.fastDefReader(this.bot)
    const read = defAt ? (x, y, z) => defAt(x, y, z) : (x, y, z) => this.bot.blockAt(new Vec3(x, y, z))
    let best = null
    for (let r = 1; r <= 3 && !best; r++) {
      for (let i = 0; i < EXIT_DIRS.length; i++) {
        const dx = EXIT_DIRS[i][0], dz = EXIT_DIRS[i][1]
        for (let j = 0; j < EXIT_DY.length; j++) {
          const dy = EXIT_DY[j]
          const x = fx + dx * r, y = fy + dy, z = fz + dz * r
          const bf = read(x, y, z)
          if (!bf || bf.boundingBox !== 'empty' || BURNING.has(bf.name)) continue
          const bh = read(x, y + 1, z)
          if (!bh || bh.boundingBox !== 'empty' || BURNING.has(bh.name)) continue
          const bg = read(x, y - 1, z)
          if (!bg || bg.boundingBox !== 'block' || BURNING.has(bg.name)) continue
          const d = Math.hypot(x + 0.5 - p.x, z + 0.5 - p.z) + Math.abs(dy) * 0.5
          if (!best || d < best.d) best = { d, x: x + 0.5, y, z: z + 0.5 }
        }
      }
    }
    return best
  }

  tick() {
    this.t++
    const bot = this.bot
    if (!bot.entity || !bot.entity.position) return
    if (this.escape) return this.runEscape()
    const danger = this.inDanger()
    if (!danger) return
    const exit = this.pickExit()
    this.stats.escapes++
    const p = bot.entity.position
    this.log(`in ${danger} at ${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}; ${exit ? 'leaving towards ' + Math.floor(exit.x) + ',' + exit.y + ',' + Math.floor(exit.z) : 'no safe neighbour found'}`)
    const report = this.t - this.lastReport > 200
    if (report) this.lastReport = this.t
    this.onHazard({ kind: danger, pos: p.clone(), exit, report })
    this.pausing = true
    try { bot.pathfinder?.setGoal(null) } finally { this.pausing = false }
    this.escape = { left: 60, exit }
  }

  runEscape() {
    const bot = this.bot, e = this.escape
    const p = bot.entity.position
    if (--e.left <= 0 || (!this.inDanger() && bot.entity.onGround && e.left < 50)) {
      bot.clearControlStates(); this.escape = null; return
    }
    if (e.exit) {
      const dx = e.exit.x - p.x, dz = e.exit.z - p.z
      bot.look(Math.atan2(-dx, -dz), 0)
      bot.setControlState('forward', true)
      bot.setControlState('sprint', false)
    }
    bot.setControlState('jump', true)                    // swim up / hop out
  }
  get escaping() { return !!this.escape }
}

class MotionMonitor {
  constructor({ bot, log = () => {}, config = {} }) {
    this.bot = bot
    this.log = log
    this.cfg = { jumpBlocks: 3.0, graceTicks: 60, ...config }
    this.prev = null
    this.grace = 40
    this.maxStep = 0
    this.anomalies = []
    this._onTick = () => this.tick()
    this._grace = () => { this.grace = this.cfg.graceTicks; this.prev = null }
  }
  attach() {
    this.bot.on('physicsTick', this._onTick)
    for (const ev of ['forcedMove', 'respawn', 'spawn']) this.bot.on(ev, this._grace)
    return this
  }
  detach() {
    this.bot.removeListener('physicsTick', this._onTick)
    for (const ev of ['forcedMove', 'respawn', 'spawn']) this.bot.removeListener(ev, this._grace)
  }
  tick() {
    const p = this.bot.entity && this.bot.entity.position
    if (!p) return
    if (this.grace > 0) this.grace--
    if (this.prev && this.grace === 0) {
      const d = p.distanceTo(this.prev)
      if (d > this.maxStep) this.maxStep = d
      if (d > this.cfg.jumpBlocks) {
        this.anomalies.push({ from: this.prev.clone(), to: p.clone(), d })
        if (this.anomalies.length > 10) this.anomalies.shift()
        this.log(`sudden jump of ${d.toFixed(1)} blocks (nav itself never writes the position)`)
      }
    }
    this.prev = p.clone()
  }
  status() { return { maxStepPerTick: +this.maxStep.toFixed(2), anomalies: this.anomalies.length } }
}

module.exports = { HazardGuard, MotionMonitor, BURNING }
