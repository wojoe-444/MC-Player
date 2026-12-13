'use strict'

// One short, voluntary coal survey per two-player board. Board facts are
// directions only. The only memory input below is a fresh local observation.
const fs = require('fs')
const { canon, sha } = require('./model')
const { Vec3 } = require('vec3')
const { PRIORITY } = require('../scheduler')
const { eyeOf, blockVisibleFrom } = require('../los')
const { normDim, parseCell, isPos } = require('../memory/world/ids')
const { classify } = require('../memory/world/rules')

const lead = 'ozo/coal-sighting'
const reply = 'smeo/coal-check'
const topic = 'teaching.coal'
const dim = 'overworld'
const point = p => p && [p.x, p.y, p.z].every(Number.isSafeInteger) &&
  Math.abs(p.x) < 30000000 && Math.abs(p.z) < 30000000 && p.y >= -64 && p.y < 320
const vec = p => new Vec3(p.x, p.y, p.z)
const publicCell = r => !r || ((!r.o || r.o === 'world') && !r.a)
const read = file => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))

// Match the horizontal privacy buffer used for personal interests. Even
// unknown containers are excluded. A public survey area cannot override it.
function exclusions(api, mem) {
  const zones = [...(api.privateZones ? api.privateZones() : [])]
  for (const key of Object.keys(mem.data.containers)) zones.push(parseCell(key))
  for (const [name, p] of Object.entries(mem.data.places)) {
    if (!publicCell(p) || /private|room|vault|home|base/i.test(name + ' ' + p.kind)) zones.push(p)
  }
  return zones
}

function install(api, publication) {
  const { bot, scheduler, statePath } = api
  const board = bot._board
  if (board.unit !== 'tick' || !scheduler || !statePath ||
      Object.keys(board.summary().writers || {}).sort().join(',') !== 'ozo,smeo') return
  const teacher = board.writer === 'ozo'
  const feedback = teacher && process.env.BOT_TEACH_COAL_FEEDBACK === '1'
  const approach = feedback && process.env.BOT_TEACH_COAL_APPROACH === '1' &&
    /^campaign:[^:]+:\d+$/.test(board.world) && process.env.BOT_WORLD_ID === board.world &&
    process.env.BENCH_NAME === 'OzoOffline' && bot.username === process.env.BENCH_NAME
  const policy = statePath('teaching.json')
  const receipt = statePath('coal-check.json')
  const memory = () => bot._memory?.world
  const cell = p => memory().cellsNear(dim, p, 0, 1)[0]?.rec
  const name = 'board.teaching'
  const quiet = () => scheduler.now() - Math.max(scheduler.lastChatAt, scheduler.lastTalkAt) >= scheduler.idleAfterMs

  // Read consent again on dispatch, during navigation and before disclosure.
  function willing(moving = false) {
    const ap = bot._ap, mem = memory(), t = bot.time?.timeOfDay
    if (!ap?.active() || ap.keepTaskOff || ap.settlement || ap.dangerUntil > Date.now() ||
        ap.S.nightHold || ap.S.isNight?.() || ap.S.inProjectField?.() ||
        !scheduler.isEnabled(name) || !quiet() ||
        !(t >= 0 && (t < 1800 || (t > 9000 && t < 11000))) ||
        !(bot.health >= 18 && bot.food > 14) || bot.isSleeping || bot.currentWindow ||
        bot._combat?.engaged?.() || !bot.entity || !bot.game?.dimension ||
        normDim(bot.game.dimension) !== dim || !Number.isSafeInteger(bot.time.age) ||
        mem?.world.id !== board.world || mem.store.status.readOnly ||
        mem.player !== (api.profile?.get()?.name || bot.username).toLowerCase() ||
        bot._memory.brief?.()?.holds?.some(h => h.step === 'coal')) return
    let c
    try { c = read(policy) } catch { return }
    if ((moving && c.approach !== true) || c.world !== board.world || c.writer !== board.writer ||
        c.choice !== (teacher ? 'share' : 'follow') || !point(c.publicCentre) ||
        !Number.isInteger(c.radius) || c.radius < 1 || c.radius > 32) return
    const zones = exclusions(api, mem)
    const inside = p => vec(c.publicCentre).distanceTo(p) <= c.radius &&
      ap.S.inZone(p) && !ap.S.noDigAt(p) && !ap.T?.mem?.noDig(p) &&
      !zones.some(z => !isPos(z) || Math.hypot(p.x - z.x, p.z - z.z) <= (z.r ?? 16))
    if (!inside(bot.entity.position)) return
    return p => point(p) && inside(p) && publicCell(cell(p)) && !mem.hazardsNear(p, 5).length
  }

  function fuel() {
    return bot.inventory.items().reduce((n, i) => n + (/^(coal|charcoal)$/.test(i.name) ? i.count : 0), 0)
  }
  const needsFuel = () => fuel() === 0 && !bot._ap.S.skipCoal &&
    bot.inventory.items().some(i => i.name.endsWith('_pickaxe'))

  function facts() {
    const v = board.view({ kind: 'fact', topic, includeDead: true })
    if (!v.ok || v.broken || v.clock > bot.time.age + 20) return
    return v.records
  }
  function current(records) {
    const active = records.filter(r => r.status === 'open' && r.owner === 'ozo')
    const r = active[0], b = r?.body
    if (active.length !== 1 || r.id !== lead || r.expiresAt - r.createdAt !== 6000 ||
        b?.dim !== dim || b.block !== 'coal_ore' || !point(b) ||
        Object.keys(b).sort().join(',') !== 'block,dim,x,y,z') return
    return vec(b)
  }
  function identity() {
    return bot.username?.toLowerCase() === 'ozooffline' && ['ozo', 'ozooffline'].includes(memory().player)
  }
  // Only a successful local publication can arm a look. Memory uses local
  // milliseconds, unrelated to board ticks. Even a same-ms repeat changes n.
  function snapshot(p, expiresAt) {
    const r = cell(p), source = publication(lead)
    if (!source || !identity() || r?.k !== 'coal_ore' || r.st !== 'p' || r.s !== 'sight' ||
        !Number.isSafeInteger(r.t) || !Number.isSafeInteger(r.n) || r.t > (api.now?.() ?? Date.now())) return
    return { world: board.world, player: memory().player, writer: board.writer, lead, dim, p,
      ...source, expiresAt, seenAt: r.t, count: r.n }
  }
  function recheck(records, check, allowed, claimed = false) {
    const p = current(records), sighting = records.find(r => r.id === lead)
    if (!p || !allowed(p) || fuel() < 6 || eyeOf(bot).distanceTo(p) > 6 ||
        api.nav?.nav?.current || api.nav?.nav?.digDepth || bot.pathfinder?.goal || bot.pathfinder?.movements?.canDig ||
        check.owner !== 'smeo' || check.status !== 'open' || check.item !== undefined || sighting.item !== undefined ||
        check.body?.lead !== lead || check.body.result !== 'corrected' || Object.keys(check.body).length !== 2 ||
        check.createdAt < sighting.createdAt || check.createdAt > bot.time.age ||
        check.createdAt >= sighting.expiresAt || check.expiresAt - check.createdAt !== 72000) return
    const saved = snapshot(p, sighting.expiresAt), answer = publication(reply)
    if (!saved || !answer || answer.seq <= saved.seq) return
    const file = statePath('coal-feedback-' + sha(canon(saved)) + '.json')
    if ((!claimed && fs.existsSync(file)) || canon(read(statePath('coal-publication.json'))) !== canon(saved)) return
    return { action: 'recheck', p, file, receipt: { ...saved, reply, replySeq: answer.seq, repliedAt: check.createdAt } }
  }
  function plan() {
    const allowed = willing()
    if (!allowed) return
    const records = facts()
    if (!records) return
    const check = records.find(r => r.id === reply)
    if (check) {
      const job = feedback && recheck(records, check, allowed)
      if (!job || !approach || blockVisibleFrom(bot, eyeOf(bot), job.p)) return job
      const route = step.route(job, willing(true))
      if (route) return { ...job, action: 'approach', route }
      return
    }
    if (teacher) {
      if (records.some(r => r.owner === 'ozo') || fuel() < 6) return
      const seen = memory().cellsNear(dim, bot.entity.position, 6, 64,
        r => r.k === 'coal_ore' && r.st === 'p' && r.s === 'sight')
      const candidate = seen.find(s => allowed(s.pos))
      if (candidate) return { action: 'share', p: vec(candidate.pos) }
      return
    }
    const p = current(records)
    if (!p || !allowed(p)) return
    if (fs.existsSync(receipt)) {
      const saved = read(receipt)
      if (saved.world === board.world && saved.player === memory().player &&
          saved.created === records.find(r => r.id === lead).createdAt && point(saved.p) && p.equals(saved.p)) {
        if (['confirmed', 'corrected'].includes(saved.result)) return { action: 'report', result: saved.result }
        return
      }
    }
    // A peer never overrides my own evidence, including a depletion.
    if (cell(p) || !needsFuel() || !api.nav?.goto || api.nav.nav?.current || api.nav.nav?.digDepth ||
        bot.pathfinder?.goal || bot.pathfinder?.movements?.canDig || bot.entity.position.distanceTo(p) > 32 ||
        memory().recall({ resource: 'coal', dim }).sites.some(s => s.status === 'available')) return
    return { action: 'follow', p, created: records.find(r => r.id === lead).createdAt }
  }

  function observe(p, coalOnly = false) {
    const eye = eyeOf(bot)
    if (eye.distanceTo(p) > 6 || !blockVisibleFrom(bot, eye, p)) return
    const name = bot.blockAt(p)?.name
    if (!name || (coalOnly && name !== 'coal_ore') ||
        ['container', 'station', 'bed'].includes(classify(name)?.cat)) return
    // World memory independently checks the ray, dimension, range and light.
    const m = memory()
    const r = m.observeBlock({ via: 'sight', eye, pos: p, dim, name })
    if (r.ok && !r.rejected && m.save()) return name
  }
  function report(result) {
    return board.fact({ lid: 'coal-check', topic, op: 'coal-check', body: { lead, result } })
  }
  const step = approach && require('./step')({
    api, cell, observe, read, willing,
    verify(job, allowed) {
      const records = facts(), check = records?.find(r => r.id === reply)
      const fresh = check && recheck(records, check, allowed, true)
      return fresh && canon(fresh.receipt) === canon(job.receipt)
    }
  })
  async function run(ctx) {
    ctx.checkpoint()
    const job = plan()
    if (!job) return
    if (job.action === 'report') return report(job.result)
    const { p } = job
    if (job.action === 'approach') return step.walk(ctx, job)
    if (job.action === 'recheck') {
      // Claim before looking. A hidden cell, failed save or crash spends
      // this opportunity too. No navigation, retry or public response.
      ctx.checkpoint()
      fs.writeFileSync(job.file, JSON.stringify(job.receipt), { flag: 'wx' })
      observe(p)
      return
    }
    if (job.action === 'share') {
      if (!observe(p, true)) return
      const result = board.fact({ lid: 'coal-sighting', topic, ttl: 6000, op: 'coal-sighting',
        body: { dim, block: 'coal_ore', x: p.x, y: p.y, z: p.z } })
      if (feedback && result.ok && !result.duplicate) {
        const saved = snapshot(p, result.expiresAt)
        if (saved && saved.seq === result.seq) {
          fs.writeFileSync(statePath('coal-publication.json'), JSON.stringify(saved))
          if (approach) step.remember(saved)
        }
      }
      return result
    }
    const valid = () => {
      try {
        const records = facts()
        return !ctx.aborted && willing()?.(p) && needsFuel() && records &&
          !records.some(r => r.id === reply) && current(records)?.equals(p)
      } catch { return false }
    }
    const goal = new api.goals.GoalNear(p.x, p.y, p.z, 2)
    const controller = new AbortController()
    const off = ctx.onAbort(() => controller.abort())
    let walk
    try {
      walk = await api.nav.goto(goal, {
        label: 'check coal sighting', ms: 15000, escalate: false, noLadders: true,
        pickupSignal: controller.signal, isAborted: () => !valid()
      })
    } catch { walk = null } finally { off() }
    ctx.checkpoint()
    if (!valid()) return
    const name = walk?.ok && observe(p)
    const result = !name ? 'unverified' : name === 'coal_ore' ? 'confirmed' : 'corrected'
    // A failed trip is private and terminal. A verified reply survives a busy
    // board or restart without claiming another look or repeating the walk.
    fs.writeFileSync(receipt + '.tmp', JSON.stringify({ world: board.world, player: memory().player, p, created: job.created, result }))
    fs.renameSync(receipt + '.tmp', receipt)
    if (name) return report(result)
  }

  // One admission path for both an empty scheduler and continuous autonomy.
  // Rate-limit even a stale sighting, busy board or unreadable private file.
  let nextCheck = 0
  function ready() {
    if (scheduler.now() < nextCheck) return false
    nextCheck = scheduler.now() + 3000
    try { return !!plan() } catch { return false }
  }
  async function attempt(ctx) {
    if (ctx.resumed) return
    // Tasks start inside pump. Let that pump finish before a walk
    // can itself trigger chat, a reflex or another scheduler submission.
    await Promise.resolve()
    try { await run(ctx) } catch (e) {
      if (ctx.aborted) throw e
      api.log?.('board', 'coal survey skipped')
    } finally {
      nextCheck = scheduler.now() + 3000
      // Preempted tasks normally resume. This offer was for one gap only.
      if (ctx.aborted) setImmediate(() => {
        if (ctx.task.status === 'paused') scheduler.cancel(ctx.task.key)
      })
    }
  }
  const task = { name, priority: PRIORITY.IDLE, idleOnly: true, outdoor: true, run: attempt }
  scheduler.routine({ ...task, intervalMs: 3000, defaultEnabled: true,
    due: () => scheduler.idle() && ready(), make: () => task })

  api.offerTeaching = ctx => {
    if (!ctx || ctx.aborted || ctx.task !== scheduler.running || ctx.task.name !== 'autopilot' ||
        scheduler.tasks.length !== 1 || scheduler.focuses.length || !ready()) return false

    // Keep autopilot in the queue so ensureTask cannot duplicate it and stop
    // still parks it. Its retry is a backstop if navigation never settles.
    const parent = ctx.task
    const wake = () => {
      if (parent.status === 'paused' && !ctx.aborted) parent.notBefore = 0
    }
    const survey = scheduler.submit({ ...task, run: async child => {
      const cancelled = t => { if (t === parent) scheduler.cancel(child.task.key) }
      scheduler.on('ended', cancelled)
      try {
        if (parent.status === 'paused' && !ctx.aborted) await attempt(child)
      } finally {
        scheduler.off('ended', cancelled)
        wake()
      }
    } })
    ctx.idleRetry = { status: 'retry', afterMs: 17000 }
    // Once the loop returns, let the scheduler apply all its ordinary gates.
    // A blocked offer expires here instead of waiting to displace later work.
    setImmediate(() => {
      scheduler.pump()
      if (scheduler.running === survey) return
      if (survey.status === 'queued') scheduler.cancel(survey.key)
      wake()
      scheduler.pump()
    })
    return true
  }
}
module.exports = { install }
