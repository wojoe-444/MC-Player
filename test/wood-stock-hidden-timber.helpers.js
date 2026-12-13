'use strict'
// Copy of the setup() rig in test/autopilot-movement-waste.test.js with a
// wider optional world (wide: true), used by test/wood-stock-hidden-timber.test.js.
const assert = require('node:assert/strict')
const { Vec3 } = require('vec3')
const { rig, goals } = require('./nav.helpers')
const makeSkills = require('../brain/autopilot/skills')

// Real production skills, navigator, pathfinder, prismarine-block and player physics.
// Measures actual walks, distances, reversals, timeouts, yield and protection invariants.
function buildOak(s, x, z, h = 5) {
  const top = 64 + h - 1
  s.fill(x, 64, z, x, top, z, 'oak_log')
  for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) for (let y = top - 1; y <= top; y++) {
    if (dx === 0 && dz === 0) continue
    s.set(x + dx, y, z + dz, 'oak_leaves')
  }
  for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) {
    if (s.blockName(x + dx, top + 1, z + dz) === 'air') s.set(x + dx, top + 1, z + dz, 'oak_leaves')
  }
}

async function setup(t, { pos = [0.5, 64, 0.5], build = () => {}, homeBox = null, noDig = null, wide = false } = {}) {
  const r = await rig({ pos, bounds: wide ? { x0: -110, x1: 24, y0: 36, y1: 80, z0: -24, z1: 24 } : { x0: -20, x1: 24, y0: 36, y1: 80, z0: -20, z1: 20 } }, s => {
    s.floor(wide ? -108 : -18, wide ? -22 : -18, 22, wide ? 22 : 18, 63, "grass_block")
    build(s)
  })
  const { sim, bot, nav } = r
  t.after(() => r.close())
  const startWall = Date.now()
  t.mock.method(Date, 'now', () => startWall + sim.now())
  bot.clickWindow = async () => {}
  bot.inventory.emptySlotCount = () => 20

  let nextDropId = 100
  const drops = []
  const dug = []
  const placed = []

  function spawnDrop(x, y, z, itemName) {
    const id = nextDropId++
    const e = { id, name: 'item', position: new Vec3(x, y, z), vy: 0, isValid: true, itemName }
    bot.entities[id] = e
    drops.push(e)
    return e
  }

  bot.dig = async (block) => {
    await new Promise(resolve => {
      let left = 8
      const fn = () => { if (--left <= 0) { bot.off('physicsTick', fn); resolve() } }
      bot.on('physicsTick', fn)
    })
    const p = block.position
    dug.push({ tick: sim.ticks, name: block.name, pos: [p.x, p.y, p.z] })
    sim.clear(p.x, p.y, p.z)
    if (/_log$/.test(block.name)) spawnDrop(p.x + 0.5, p.y + 0.25, p.z + 0.5, block.name)
  }

  bot.placeBlock = async (ref, face) => {
    const p = ref.position.plus(face)
    const held = bot.heldItem ? bot.heldItem.name : 'air'
    bot.heldItem.count--
    sim.set(p.x, p.y, p.z, held)
    placed.push({ name: held, pos: [p.x, p.y, p.z] })
  }

  const walks = []
  const logs = []
  const handle = {
    nav, reach: nav.reach,
    async goto(g, opts) {
      const t0 = sim.ticks
      const res = await nav.goto(g, opts)
      walks.push({
        pickup: !!opts.pickupSignal,
        target: g.pos ? [g.pos.x, g.pos.y, g.pos.z] : [g.x, g.y, g.z],
        ok: res.ok,
        err: res.err,
        start: t0,
        escalate: opts.escalate
      })
      return res
    }
  }
  const api = { nav: handle, say() {}, log(tag, msg) { logs.push({ tag, msg, tick: sim.ticks }) } }
  const S = makeSkills({ bot, api, log: api.log })
  bot._lastResyncAt = Infinity // simulated inventory is always up to date
  clearInterval(bot._resyncTimer)
  clearInterval(bot._hotbarTimer)
  S.ctx = {
    checkpoint() {},
    sleep(ms) {
      return new Promise(resolve => {
        const end = Date.now() + ms
        const tick = () => { if (Date.now() >= end) { bot.off('physicsTick', tick); resolve() } }
        bot.on('physicsTick', tick)
      })
    }
  }
  if (homeBox) {
    S.isEstablished = (block) => {
      if (!block || !block.position) return false
      const p = block.position
      return p.x >= homeBox.x0 && p.x <= homeBox.x1 && p.y >= homeBox.y0 && p.y <= homeBox.y1 && p.z >= homeBox.z0 && p.z <= homeBox.z1 && block.boundingBox === 'block'
    }
  }
  if (noDig) {
    S.noDigAt = (p) => noDig(p)
  }

  async function run(fn, maxTicks = 4000) {
    let done = false, val, err
    let distXZ = 0, reversals = 0
    let prevPos = sim.at().clone(), prevDir = null
    const path = new Map()
    fn().then(v => { val = v }, e => { err = e }).finally(() => { done = true })
    await sim.run(() => {
      for (const d of drops) {
        if (!d.isValid) continue
        const below = bot.blockAt(d.position.offset(0, -0.1, 0))
        if (!below || below.boundingBox === 'empty') {
          d.vy = Math.max(-0.8, d.vy - 0.04)
          d.position.y = Math.max(64, d.position.y + d.vy)
        } else {
          d.vy = 0
        }
        if (sim.at().distanceTo(d.position) < 1.6) {
          d.isValid = false
          bot.emit('playerCollect', bot.entity, d)
          sim.give(d.itemName, 1)
          delete bot.entities[d.id]
        }
      }
      const cur = sim.at()

      const dx = cur.x - prevPos.x, dz = cur.z - prevPos.z
      const step = Math.hypot(dx, dz)
      distXZ += step
      path.set(sim.ticks, distXZ)
      if (step > 0.05) {
        const ux = dx / step, uz = dz / step
        if (prevDir && ux * prevDir[0] + uz * prevDir[1] < -0.5) reversals++
        prevDir = [ux, uz]
      }
      prevPos = cur.clone()
      return done
    }, maxTicks)
    assert.ok(done, 'action did not finish within virtual tick budget')
    if (err) throw err
    return { val, distXZ, reversals, path }
  }

  return { ...r, api, S, walks, dug, placed, logs, drops, spawnDrop, run }
}
module.exports = { setup, buildOak }
