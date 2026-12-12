'use strict'
// Offline solo experiment only. No talker, credentials, evaluator or model-authored coordinates.
const fs = require('fs')
const { walkGuessMs } = require('./forward')
const { createProposals } = require('../pilot/proposals')
const arms = ['deterministic','prediction','model']
const limits = { maxCalls: 12, reserveMicros: 10000, timeoutMs: 1500 }
const xyz = p => [p.x,p.y,p.z]
const fake = { propose({ id, user }) {
  const place = JSON.parse(user).options.at(-1).place
  return { ok: true, costUsd: 0, content: { id, actions: [{ action: 'goto', args: { place } }] } }
} }

function offline(S, api) {
  const arm = process.env.OFFLINE_PROJECT_ARM
  if (!arms.includes(arm) || process.env.OFFLINE_PROJECT_TRIAL !== '1' ||
      process.env.BENCH_NAME !== 'OzoOffline' || S.bot.username !== 'OzoOffline' ||
      !process.env.BOT_WORLD_ID?.startsWith('offline:')) return null
  const file = api.statePath('project-decisions.jsonl')
  return policy({ arm, bot: S.bot, file, provider: api.projectTestProvider || fake })
}

function policy({ arm, bot, file, provider, now = Date.now }) {
  let calls = 0, pending, blocked = false
  try {
    const rows = fs.readFileSync(file,'utf8').trim().split('\n').map(s => JSON.parse(s))
    const charges = rows.filter(r => r.event === 'reserve')
    calls = charges.length
    blocked = rows.some(r => r.arm !== arm || !['reserve','dispatch','choice','provider'].includes(r.event)) ||
      charges.some((r,i) => r.call !== i+1 || r.micros !== limits.reserveMicros)
  } catch (e) { blocked = e.code !== 'ENOENT' }
  function record(event, fields) {
    try {
      fs.appendFileSync(file, JSON.stringify({ event, arm, pid: process.pid, at: now(), ...fields }) + '\n')
    } catch { blocked = true }
  }
  const proposals = arm === 'model' && createProposals({ now,
    provider: { propose(request) {
      record('dispatch', { id: request.id })
      if (blocked) throw Error('ledger unavailable')
      return provider.propose(request)
    } },
    config: { enabled: true, minGapMs: { event: 0 }, timeoutMs: { event: limits.timeoutMs },
      maxCallsPerDay: limits.maxCalls, maxCostUsdPerCall: limits.reserveMicros / 1e6 },
    log(r) {
      if (r.ev === 'ready' || r.ev === 'fallback') record('provider', { id: r.id, status: r.reason || r.ev, ms: r.ms })
    } })

  function choose(kind, points, target) {
    const start = performance.now(), pos = bot.entity.position.floored()
    const options = points.map(p => ({
      place: kind + '_' + xyz(p).join('_'), pos: xyz(p),
      ms: Math.round(walkGuessMs(pos.distanceTo(p) + p.distanceTo(target)))
    }))
    const key = JSON.stringify([xyz(pos),xyz(target),options])
    const predicted = options.reduce((best,o,i) => o.ms < options[best].ms ? i : best, 0)
    let index = arm === 'deterministic' ? 0 : predicted
    let fallback, waitMs = 0
    if (proposals) {
      const facts = { pos: xyz(pos), hp: bot.health, dim: bot.game.dimension, mission: { id: kind, phase: key } }
      if (!pending && calls < limits.maxCalls && !blocked) {
        // Reserve the full cap before dispatch. Restart, timeout and lost receipts never refund it.
        record('reserve', { call: ++calls, micros: limits.reserveMicros, kind })
        if (!blocked) {
          const req = proposals.request('event', { trigger: 'mission', key, facts,
            context: { options, instruction: 'Choose one listed place with exactly one goto action.' } })
          if (req.ok) {
            pending = { id: req.id, at: now(), key }
            return null // give control back to the scheduler; never wait on I/O
          }
          fallback = req.reason
        }
      }
      if (pending) {
        waitMs = now() - pending.at
        const reply = proposals.take('event', { facts, blocked: (action,args) =>
          action === 'goto' && options.some(o => o.place === args.place) ? null : 'outside choices' })
        if (pending.key !== key) fallback = 'changed'
        else if (!reply?.ok || reply.id !== pending.id) fallback = reply?.reason || 'not-ready'
        else if (reply.proposal.actions.length !== 1) fallback = 'multiple'
        else index = options.findIndex(o => o.place === reply.proposal.actions[0].args.place)
        pending = null
      } else fallback ||= blocked ? 'ledger' : 'cap'
    }
    record('choice', { kind, options, predicted, index, fallback, waitMs, decisionMs: performance.now() - start })
    return index
  }
  return { choose }
}
module.exports = { arms, limits, offline, policy }
