'use strict'
// Runs only as the private IPC child of experience-route. Use the frozen Navigator,
// not the normal scheduler or live account. No commands or world edits by the bot.
const path = require('path')
const A = { x: -28, y: 64, z: 0 }, B = { x: 28, y: 64, z: 0 }

async function revisit(nav, emit) {
  const travel = nav.travel
  const plan = travel.route(B)
  const legs = plan.ok ? plan.legs : []
  emit({ kind: 'decision', keys: legs.map(l => l.seg.id), reason: plan.err || null })
  // Count use only when the follower actually dispatches a waypoint for this segment.
  for (const leg of legs) {
    const once = nav.gotoOnce
    let dispatched = false
    nav.gotoOnce = function (goal, opts) {
      const pending = once.call(this, goal, opts)
      if (!dispatched) emit({ kind: 'memory-used', key: leg.seg.id, waypoint: [goal.x, goal.y, goal.z] })
      dispatched = true
      return pending
    }
    try {
      const r = await travel.follow([leg])
      if (!r.ok) {
        emit({ kind: 'obstacle', edge: leg.seg.id, outcome: 'blocked', why: r.why })
        break
      }
      emit({ kind: 'traverse', edge: leg.seg.id })
    } finally { nav.gotoOnce = once }
  }
}

function main() {
  const { pathfinder, Movements, goals } = require('mineflayer-pathfinder')
  const { Navigator } = require('../../../brain/nav/navigator')
  const travel = require('../../../brain/nav/travel')
  const statePath = n => path.join(process.cwd(), 'brain', 'state', n)
  const profile = require(statePath('profile.json'))
  const emit = m => process.send(m)
  // Diagnostic only (walker.log): timestamped event-loop stalls and the time of a fatal error.
  // mineflayer's own logErrors listener prints a bot error first, so one error shows two stacks.
  const stall = require('./loop-stall').createStallWatch().start()
  const fail = e => { stall.note('fatal: ' + (e?.code || e?.message || e)); console.error(e); process.exit(1) }
  process.on('disconnect', () => process.exit(1))
  const bot = require('mineflayer').createBot({ host: '127.0.0.1', port: +process.env.BENCH_PORT, username: process.env.BENCH_NAME, auth: 'offline', version: '1.21.6' })
  bot.loadPlugin(pathfinder)
  bot.on('error', fail)
  bot.on('end', () => fail('disconnected'))
  bot.on('death', () => emit({ kind: 'died' }))
  for (const rule of ['diggingCompleted', 'blockPlaced']) bot.on(rule, () => emit({ kind: 'rule-breach', rule }))
  bot.once('spawn', () => {
    const moves = new Movements(bot)
    moves.canDig = moves.allow1by1towers = false
    moves.scafoldingBlocks = []
    bot.pathfinder.setMovements(moves)
    const nav = new Navigator({ bot, goals, log: console.log })
    const beforeAttach = Date.now()
    const t = nav.travel = travel.attach({ bot, nav, goals, dir: statePath('memory/travel'), api: { statePath, profile: { get: () => profile } }, log: console.log })
    if (!t.net) return fail(t.reason)
    nav.attach()
    t.start()
    const detour = process.env.OFFLINE_DETOUR === '1' && require('./detour')
    const survey = process.env.OFFLINE_SURVEY && JSON.parse(process.env.OFFLINE_SURVEY)
    if (detour) nav.reach.escalate = async () => { throw new Error('terrain escalation forbidden') }
    const flags = detour && process.env.OFFLINE_PROXIMITY_FIELD === '1'
      ? { beforeAttach, readyAt: Date.now(), routesMode: t.use.status().mode } : {}
    emit({ kind: 'ready', ...flags, ...(detour && detour.snapshot(t)), world: t.world.id, player: t.player, segments: Object.keys(t.net.data.segments) })
    process.on('message', async action => {
      try {
        if (detour) { if (action !== 'ack') await detour.walk(action, nav, goals, emit, survey); return }
        if (action === 'probe') await revisit(nav, emit)
        const p = action === 'return' ? A : B
        const before = new Set(Object.keys(t.net.data.segments))
        const r = await nav.goto(new goals.GoalNear(p.x, p.y, p.z, 1), { label: action, escalate: false, ms: 60000 })
        for (const key of Object.keys(t.net.data.segments)) if (!before.has(key)) emit({ kind: 'memory-learned', key })
        const plan = action === 'return' && t.route(B)
        if (action !== 'train') t.stop()
        emit({ kind: 'done', action, ok: r.ok, err: r.err, verified: plan.ok ? plan.legs.map(l => l.seg.id) : [], recorder: t.recorder.status() })
      } catch (e) { fail(e) }
    })
  })
}
if (require.main === module && process.send) main()
module.exports = { A, B, revisit }
