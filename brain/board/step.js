'use strict'

// One ordinary forward step. A general pathfinder goal cannot constrain
// replanning, recovery or scaffolding to the two cells we checked.
const fs = require('fs')
const { Vec3 } = require('vec3')
const { canon, sha } = require('./model')
const { eyeOf, blockVisibleFrom } = require('../los')

const centre = p => p.offset(0.5, 0, 0.5)
const controls = ['back', 'left', 'right', 'jump', 'sprint', 'sneak']
module.exports = function createStep({ api, read, cell, willing, verify, observe }) {
  const { bot, scheduler, reflexes } = api
  const file = api.statePath('coal-vantage.json')
  const lease = reflexes?.register({ name: 'board.teaching', claims: ['body'], priority: 1 })

  function clear(feet, allowed) {
    const floor = feet.offset(0, -1, 0), head = feet.offset(0, 1, 0)
    const S = bot._ap.S
    if (![floor, feet, head].every(p => allowed(p) && !S.zoneRefuses(p))) return false
    const b = bot.blockAt(floor)
    return ['stone', 'dirt', 'grass_block'].includes(b?.name) && b.boundingBox === 'block' &&
      !S.isEstablished(b, true) && !S.placedLog?.at(floor, b.name) &&
      [feet, head].every(p => bot.blockAt(p)?.name === 'air')
  }

  function remember(saved) {
    const allowed = willing(true), pos = bot.entity.position, at = pos.floored()
    if (allowed && bot.entity.onGround && pos.distanceTo(centre(at)) < 0.08 && clear(at, allowed)) {
      fs.writeFileSync(file, JSON.stringify({ proof: sha(canon({ saved, at })), at }))
    }
  }

  function free(owned) {
    const nav = api.nav.nav, pf = bot.pathfinder, e = bot.entity
    return lease && (owned ? lease.holds('body') : !reflexes.holder('body')) &&
      !reflexes.holder('danger') && !reflexes.holder('hands') &&
      !nav.current && !nav.digDepth && !nav.guard.escaping && !nav.guard.inDanger() && !nav.stuck.maneuvering &&
      !pf.goal && pf.movements.canDig === false && !pf.isMoving() && !pf.isMining() && !pf.isBuilding() &&
      !bot.targetDigBlock && !bot.vehicle && e.onGround && !e.isInWater && !e.isInLava &&
      !Object.keys(e.effects).length && !scheduler.focuses.length &&
      !controls.some(k => bot.getControlState(k)) &&
      Object.values(bot.entities).every(other => other === e || other.position.distanceTo(e.position) > 6)
  }

  function safe({ from, to }, allowed) {
    const { yaw, position, velocity } = bot.entity
    const d = to.minus(from), delta = position.minus(centre(from))
    const along = delta.dot(d)
    return along >= -0.08 && along <= 1.1 && delta.minus(d.scaled(along)).norm() < 0.09 &&
      position.y === from.y && Math.hypot(velocity.x, velocity.z) < 0.16 &&
      new Vec3(-Math.sin(yaw), 0, -Math.cos(yaw)).distanceTo(d) < 0.025 &&
      clear(from, allowed) && clear(to, allowed)
  }

  function route(job, allowed) {
    if (!allowed?.(job.p) || !free(false) || bot.getControlState('forward')) return
    const { at, proof } = read(file)
    const saved = read(api.statePath('coal-publication.json'))
    if (proof !== sha(canon({ saved, at }))) return
    const from = bot.entity.position.floored(), to = new Vec3(at.x, at.y, at.z)
    const v = bot.entity.velocity
    if (![at.x, at.y, at.z].every(Number.isSafeInteger) || from.y !== to.y || from.distanceTo(to) !== 1 ||
        bot.entity.position.distanceTo(centre(from)) >= 0.08 || Math.hypot(v.x, v.z) > 0.005 ||
        !safe({ from, to }, allowed)) return
    return { from, to, proof }
  }

  async function walk(ctx, job) {
    ctx.checkpoint()
    const claim = { ...job.receipt, approach: job.route, attempted: true }
    fs.writeFileSync(job.file, JSON.stringify(claim), { flag: 'wx' })
    const log = (event, detail) => fs.appendFileSync(job.file + '.jsonl',
      JSON.stringify({ event, age: bot.time.age, detail }) + '\n')
    let pressed = false
    function valid() {
      if (ctx.aborted || scheduler.running !== ctx.task || scheduler.tasks.some(t => t !== ctx.task &&
          !(t.name === 'autopilot' && t.status === 'paused')) || !free(true) ||
          bot.getControlState('forward') !== pressed) return false
      const gate = scheduler.gate?.check(ctx.task, { running: true })
      if (gate === false || gate?.ok === false) return false
      const allowed = willing(true)
      return allowed && canon(read(job.file)) === canon(claim) &&
        canon(read(file)) === canon({ at: job.route.to, proof: job.route.proof }) && verify(job, allowed) &&
        safe(job.route, allowed)
    }
    function release() {
      const nav = api.nav.nav
      if (pressed && lease.holds('body') && !nav.current && !nav.guard.escaping &&
          !nav.stuck.maneuvering && !bot.pathfinder.goal && !bot.pathfinder.isMoving()) {
        bot.setControlState('forward', false)
      }
      pressed = false
    }
    // The watchdog below releases even if physics stops. Don't let a stalled
    // event loop expire ownership while our forward control is still down.
    if (reflexes.holder('body') || !lease.claim('body', Infinity, 'one public coal survey step')) return
    try {
      if (!valid() || blockVisibleFrom(bot, eyeOf(bot), job.p)) return
      const arrived = await new Promise((resolve, reject) => {
        let ticks = 0
        const finish = ok => {
          clearTimeout(timer)
          bot.removeListener('physicsTick', tick)
          off()
          try { release(); resolve(ok) } catch (err) { reject(err) }
        }
        function tick() {
          try {
            if (!valid()) return finish(false)
            if (bot.entity.position.distanceTo(centre(job.route.to)) <= 0.32) return finish(true)
            if (++ticks >= 7) finish(false)
          } catch { finish(false) }
        }
        const timer = setTimeout(() => finish(false), 750)
        const off = ctx.onAbort(() => finish(false))
        bot.on('physicsTick', tick)
        try {
          pressed = true
          bot.setControlState('forward', true)
          if (!bot.getControlState('forward')) return finish(false)
          log('dispatched')
        } catch { finish(false) }
      })
      const r = cell(job.p)
      if (r && (r.t !== claim.seenAt || r.n !== claim.count || r.k !== 'coal_ore' || r.st !== 'p')) {
        log('intervening-observation', { source: r.s, seenAt: r.t, count: r.n, block: r.dk || r.k })
        return
      }
      if (!arrived || !valid() || bot.entity.position.distanceTo(centre(job.route.to)) > 0.32) return log('stopped')
      const result = observe(job.p)
      log(result ? 'direct-sight' : 'unverified', result)
    } finally {
      try { release() } finally { lease.release('body') }
    }
  }
  return { remember, route, walk }
}
