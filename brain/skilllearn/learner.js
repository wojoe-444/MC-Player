// brain/skilllearn/learner: the model + one world's and one player's file + the calls that were in flight when the process stopped (issue #451).
//
//   begin(fields)  -> token      a skill call started (kept in memory, and in the file at the next debounced save)
//   finish(token, fields)        it ended: the measured outcome is recorded (rejected, unmeasured and blocked calls are counted, not learned from)
//   an in-flight call found in the file at load time is an INTERRUPTION (a restart or a crash): counted, never a failure and never a success
//
// It observes. It never moves the bot, never gives or takes a lease, never touches the world, and every entry point returns instead of throwing: a broken learner means no estimates, not a broken skill.
'use strict'
const { createModel } = require('./model')
const { openStore } = require('./store')
const { validId } = require('../memory/world/ids')
const rules = require('./rules')
const adapt = require('./adapt')

const MAX_INFLIGHT = 32
const STALE_INFLIGHT_MS = 60 * 60000          // a call that "started" an hour ago and never ended was lost (a leak or a hot reload), not slow

/**
 * @param {Object} o
 * @param {string|null} [o.dir]       state folder; with no dir, no world or no player the learner works in memory only and writes nothing
 * @param {{id:string}|null} [o.world]
 * @param {string|null} [o.player]
 * @param {()=>number} [o.now]
 * @param {()=>boolean} [o.enabled]   the rollback switch, read on every call
 * @param {number} [o.halfLifeMs]
 */
function createLearner({ dir = null, world = null, player = null, now = Date.now, log = () => {}, enabled = () => true, halfLifeMs, saveDelayMs = 4000 } = {}) {
  let store = null, persist = { mode: 'memory', why: !dir ? 'no-state-dir' : 'no-identity' }
  if (dir && world && validId(world.id) && validId(player)) {
    try { store = openStore({ dir, world, player, now, log, saveDelayMs, body: () => body() }); persist = { mode: 'file', why: null } } catch (e) { persist = { mode: 'memory', why: 'store-error: ' + e.message } }
  }
  const loaded = store && store.body
  const model = createModel({ now, halfLifeMs, data: loaded })
  const inflight = new Map()
  let closed = false, seq = 0
  const boot = `${now().toString(36)}`

  const body = () => ({ ...model.toJSON(), halfLifeMs: model.summary().halfLifeMs, inflight: [...inflight.entries()].map(([id, f]) => ({ id, skill: f.skill, subject: f.subject, terrain: f.terrain, richness: f.richness, siteId: f.siteId, dim: f.dim, at: f.at })).slice(-MAX_INFLIGHT) })
  const dirty = () => { if (store) store.touch() }

  // calls that were running when the last process stopped
  let recovered = 0
  if (loaded && Array.isArray(loaded.inflight)) {
    for (const f of loaded.inflight.slice(0, MAX_INFLIGHT)) { if (model.noteInterrupted(f)) recovered++ }
    if (recovered) dirty()
  }

  const safe = (f, dflt) => { try { return f() } catch (e) { log('skill learning: ' + (e && e.message)); return dflt } }
  const on = () => !closed && safe(enabled, false)

  function sweep(t) { for (const [id, f] of inflight) if (t - f.at > STALE_INFLIGHT_MS) { inflight.delete(id); model.noteInterrupted(f) } }

  function begin(fields) {
    return safe(() => {
      if (!on() || !fields || !fields.skill) return null
      const t = now(); sweep(t)
      const token = `${boot}-${++seq}`
      inflight.set(token, { ...fields, at: t })
      while (inflight.size > MAX_INFLIGHT) { const [id, f] = inflight.entries().next().value; inflight.delete(id); model.noteInterrupted(f) }
      dirty()
      return token
    }, null)
  }

  function finish(token, fields) {
    return safe(() => {
      const start = token != null && inflight.has(token) ? inflight.get(token) : null
      if (token != null) inflight.delete(token)
      if (closed || !fields) return null
      if (!safe(enabled, false)) return { kind: 'off' }
      // the second lock at the door: an attempt that names another world or player is refused, never merged
      if ((fields.world != null && world && fields.world !== world.id) || (fields.player != null && player && fields.player !== player)) { model.noteRefused(); return { kind: 'refused' } }
      if (fields.trivial) { model.noteTrivial(); return { kind: 'ignored', why: 'trivial' } }
      const a = { ...(start || {}), ...fields }
      if (fields.terrain === undefined || fields.terrain === 'unknown') a.terrain = (start && start.terrain) || fields.terrain
      const r = model.record(a)
      dirty()
      return r
    }, null)
  }

  /** The two hooks brain/skillcontract's run() calls. `helpers`: { relief(), dim() } read the bot's world; both optional. */
  function observer(helpers = {}) {
    return {
      start: (info) => begin(adapt.beginFields(info, helpers)),
      end: (token, info) => {
        const f = info && info.rejected ? { skill: info.result && info.result.skill, ran: false } : adapt.endFields(info || {})
        return finish(token, f)
      }
    }
  }

  const estimate = (q) => safe(() => model.estimate(q), null)
  const recommend = (candidates, { check = null } = {}) => rules.recommend(candidates, { estimate: (c) => model.estimate(c), check, enabled: on() })
  const reset = (o = {}) => safe(() => { const n = model.reset(o); dirty(); if (store) store.save(); return n }, 0)
  const siteChanged = (siteId, o) => safe(() => { const n = model.siteChanged(siteId, o); if (n) dirty(); return n }, 0)
  const flush = () => (store ? store.save() : false)
  function dispose() {
    if (closed) return
    // a call still running when the learner is torn down stays in the file as in-flight, so the next load counts it as interrupted
    if (store) store.dispose()
    closed = true
  }
  const status = () => ({
    enabled: on(), persist: { ...persist, ...(store ? store.status : {}) }, world: world ? world.id : null, player: player || null,
    ...model.summary(), inflight: inflight.size, recoveredInterruptions: recovered
  })

  return { begin, finish, observer, estimate, recommend, reset, siteChanged, flush, dispose, status, model, store }
}

module.exports = { createLearner, MAX_INFLIGHT, STALE_INFLIGHT_MS }
