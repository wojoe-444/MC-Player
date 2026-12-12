'use strict'
const fs = require('fs')
const { randomBytes } = require('crypto')
const { plan, bid, split, phases, project, footprint } = require('./plan')
const field = require('./farm')
const act = require('./actions')

const topic = 'joint.bakery'
const ttl = 480000
function must(r) {
  if (r.broken || r.ignored) throw Error('damaged board')
  if (!r.ok) throw Error(r.code + ': ' + r.reason)
  return r
}
function install(api, engine, settlement) {
  const { bot, scheduler, statePath } = api
  const board = bot._board
  if (!scheduler || !statePath || board.unit !== 'tick' || !board.world.startsWith('campaign:')) return
  const path = statePath('joint-bakery.json')
  if (!fs.existsSync(path)) return
  const config = () => JSON.parse(fs.readFileSync(path, 'utf8').replace(/^\uFEFF/, ''))
  const players = Object.keys(must(board.summary()).writers).sort()
  const proposal = plan({ ...config(), players })
  const { id, scope } = proposal
  const cells = footprint(scope)
  const me = board.writer
  const site = players[0] + '/' + id
  const read = () => must(board.view({ topic, includeDead: true }))
  const get = (view, who, key) => view.records.find(r => r.id === who + '/' + id + '.' + key && r.kind === 'fact')
  const post = (key, body) => {
    const lid = id + '.' + key
    must(board.fact({ lid, topic, body, op: lid, ttl }))
  }
  let stopped = false, busy = false, status = { id, state: 'waiting' }
  function approved() {
    if (!fs.existsSync(path)) return false
    const cfg = config()
    if (scope.farm) {
      const zone = statePath('zone.json')
      if (fs.existsSync(zone)) {
        const { workZone, noDig = [] } = JSON.parse(fs.readFileSync(zone, 'utf8'))
        if (!Object.values(cells).every(([x, , z]) => {
          const distance = c => Math.hypot(x - c.x, z - c.z)
          return (!workZone || distance(workZone) <= workZone.r) && noDig.every(c => distance(c) > c.r)
        })) return false
      }
    }
    return cfg.approved === id && scope.world === board.world && plan({ ...cfg, players }).id === id
  }
  function available(ctx) {
    if (settlement && (!settlement.ready() || !settlement.workTime())) return false
    const time = bot.time?.timeOfDay
    return !stopped && !ctx.aborted && Number.isFinite(time) && (time < 2000 || time > 9000) &&
      (!scope.farm || (!bot._nearMobFarm?.() && bot.heldItem?.name !== 'lava_bucket')) &&
      !api.safehand?.holdingLava?.() && bot.game?.dimension === scope.dimension &&
      bot.health >= 14 && bot.food > 14 && !!bot._memory?.experience?.promise && !bot.isSleeping && !bot._combat?.engaged?.() && !api.reflexes?.heldByOther?.('hands', topic)
  }
  const cancelled = v => players.find(w => get(v, w, 'stop'))
  const offer = v => v.records.find(r => r.id === site && r.status === 'open')
  function exclusive(v) {
    // Board views are in journal order. A later overlapping proposal cannot win
    // even if it uses a different run id or shifts the footprint by one block.
    const closed = new Set(v.records.filter(r => r.kind === 'fact' && /\.(stop|inspect)$/.test(r.id))
      .map(r => r.id.split('/')[1].split('.')[0]))
    return v.records.find(r => r.kind === 'offer' && r.status === 'open' && !closed.has(r.body.id) &&
      Object.values(r.body.pos).some(a => Object.values(cells).some(b => b.every((n, i) => n === a[i]))))?.id === site
  }
  async function step(ctx) {
    const v = read()
    const bids = Object.fromEntries(players.map(w => [w, get(v, w, 'bid')?.body]))
    const roles = players.every(w => bids[w]) && split(players, bids)
    const jobs = roles && phases(roles, scope)
    const jobFor = key => field.task(scope, key, jobs[key] === roles.baker)
    const receipt = key => {
      const fact = get(v, jobs[key], key)
      if (!fact) return
      const job = jobFor(key)
      if (!(job.station ? act.validate(job.station, scope.pos, fact.body) : field.validate(job, fact.body))) throw Error('invalid receipt for ' + key)
      return fact
    }
    const record = v.records.find(r => r.id === site)
    let phase
    if (jobs) {
      let previous = v.records.indexOf(record)
      for (const key of Object.keys(jobs)) {
        const fact = receipt(key)
        if (!fact) { phase ||= key; continue }
        const index = v.records.indexOf(fact)
        if (phase || previous < 0 || index <= previous) throw Error('out-of-order receipt')
        previous = index
      }
    }
    const node = phase === 'barrel' ? 'barrel' : phase === 'crafting_table' ? 'crafting-table' : 'bread'
    const lease = offer(v)?.holders[0]
    function end(state, why, at = v.clock) {
      if (state !== 'done' && !cancelled(v)) post('stop', { why })
      if (offer(v) && me === players[0]) must(board.retract({ id: site, op: id + '.close' }))
      return { id, state, why, graph: project(proposal, roles, receipt, null, { status: state, why, at }) }
    }
    const stop = cancelled(v)
    if (stop) return end('cancelled', get(v, stop, 'stop').body.why)
    if (jobs && !phase) return end('done', scope.farm ? 'verified ' + scope.bread + ' farm batches' : 'crafted one bread from transferred wheat', receipt('inspect').createdAt)
    if (!approved()) return bids[me] ? end('cancelled', 'scope revoked') : { id, state: 'awaiting approval' }
    const cfg = config()
    if (cfg.willing !== true || !engine.status().enabled) return end('declined', 'I am unavailable for this job')
    if ((record && !offer(v)) || players.some(w => get(v, w, 'bid')?.status === 'expired')) return end('cancelled', 'agreement expired')
    if (!bids[me]) {
      const scores = bid(bot, engine, cfg)
      if (!Object.keys(scores).length) return end('declined', 'no suitable role or spare materials')
      post('bid', scores)
      return { id, state: 'proposed' }
    }
    if (!players.every(w => bids[w])) return { id, state: 'awaiting bid' }
    if (!roles) return end('declined', 'no mutually acceptable division')
    if (!get(v, me, 'agree')) {
      post('agree', roles)
      return { id, state: 'agree', roles }
    }
    if (!players.every(w => get(v, w, 'agree')?.body.supplier === roles.supplier && get(v, w, 'agree')?.body.baker === roles.baker)) return { id, state: 'awaiting agreement' }
    if (!record) {
      if (me === players[0]) must(board.offer({ lid: id, item: 'bakery_site', common: true, quantity: 1, op: id, topic, body: { id, pos: cells }, ttl }))
      return { id, state: 'reserving' }
    }
    if (!exclusive(v)) return end('cancelled', 'overlapping site')
    const waiting = { id, state: 'waiting', phase, roles, graph: project(proposal, roles, receipt, lease && { ...lease, node, createdAt: v.clock }) }
    if (jobs[phase] !== me || lease || bot.currentWindow || !available(ctx)) return waiting
    const lid = id + '.' + randomBytes(6).toString('hex')
    const hold = must(board.hold({ target: site, lid, ttl: 400, op: lid })).id
    try {
      const graph = project(proposal, roles, receipt, { owner: me, node, createdAt: v.clock })
      if (graph.claims[node]?.agent !== me) throw Error('project claim refused')
      function guard() {
        const live = read()
        if (!available(ctx) || !approved() || config().willing !== true || cancelled(live) ||
          get(live, me, phase) || offer(live)?.holders[0]?.id !== hold || !exclusive(live)) throw Error('work interrupted')
      }
      guard()
      const key = 'start.' + phase
      const job = jobFor(phase)
      if (scope.farm) await field.approach(bot, job.stand, guard)
      guard()
      const perform = job.station ? act : field.work
      const proof = await perform({
        bot, job, scope, phase: job.station, pos: scope.pos, file: statePath(id + '.' + phase + '.json'),
        guard, started: !!get(v, me, key), begin: () => post(key, { node }),
        toolSpare: k => engine.spare(k) >= 1,
        spare: k => engine.never(k) ? 0 : engine.spare(k)
      })
      guard()
      if (!proof) {
        revisit = v.clock + 600
        return { id, state: 'growing', phase, revisit }
      }
      post(phase, proof)
      return { id, state: 'verified', phase, proof }
    } finally { board.release({ hold, op: lid + '.release' }) }
  }
  let revisit = 0
  const terminal = () => ['cancelled', 'declined', 'done'].includes(status.state)
  async function run(ctx) {
    if (busy || terminal() || !available(ctx)) return status
    busy = true
    try {
      settlement?.log('turn')
      status = await step(ctx)
    }
    catch (err) { status = { id, state: 'blocked', why: err.message } }
    finally {
      busy = false
      settlement?.log('result', { state: status.state, phase: status.phase, why: status.why })
    }
    return status
  }
  scheduler.routine({ name: topic, priority: 10, idleOnly: true, intervalMs: 5000, defaultEnabled: true,
    due: () => !terminal() && available({}) && scheduler.idle() && (!revisit || bot.time.age >= revisit || !fs.existsSync(path)), make: () => ({ outdoor: true, run }) })
  return { status: () => status, stop() { stopped = true } }
}
module.exports = { install }
