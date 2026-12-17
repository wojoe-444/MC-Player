// brain/coord/engine: demand-based coordination over the shared plan (issue #739, CIV-24). See README.md.
'use strict'
const { isPos, KEEP_CLOSED } = require('./plan')

const DEFAULTS = { maxBatches: 4, cycles: 2 }
const tally = (read, name) => (read.stacks || []).filter(s => s.name === name).reduce((a, s) => a + s.count, 0)

class Revoked extends Error {
  constructor(why) { super(why); this.name = 'CoordRevoked' }
}

// the stock of a target read from its chest: the count of its item, or the job's own measure of the read (a kit: every line capped at its count)
async function observe(io, t, job) {
  if (!(await io.goto(t.chest, 'target chest'))) return { error: 'cannot reach the target chest' }
  const r = await io.readChest(t.chest)
  if (!r || r.error) return { error: `target chest: ${r ? r.error : 'no read'}` }
  return { count: job && job.measure ? job.measure(t, r) : tally(r, t.item) }
}

// a position as [x, y, z] from { x, y, z } (a Vec3) or [x, y, z]; null when it is not three finite numbers
function toPos(p) {
  if (!p) return null
  const xyz = Array.isArray(p) ? p : [p.x, p.y, p.z]
  return xyz.length === 3 && xyz.every(Number.isFinite) ? xyz : null
}
// where the bot stands, from the io's optional here(); null when the io has none, it throws or it gives no position
function whereIs(io) {
  if (!io || typeof io.here !== 'function') return null
  try { return toPos(io.here()) } catch { return null }
}
// squared distance from a position to the middle of a target's chest block
const away = (at, t) => (isPos(t.chest) ? t.chest.reduce((sum, c, i) => sum + (c + 0.5 - at[i]) ** 2, 0) : Infinity)

// highest priority first, always; among equal priorities the nearest chest first when the bot's position is known, then the target id
function rank(targets, here = null) {
  const at = toPos(here)
  const ranked = targets.map(t => ({ t, d: at ? away(at, t) : 0 }))
  ranked.sort((a, z) => (z.t.priority || 0) - (a.t.priority || 0) || (a.d - z.d) || String(a.t.id).localeCompare(String(z.t.id)))
  return ranked.map(r => r.t)
}

function positionsOf(t, job) {
  return [t.chest, ...((job.positions && job.positions(t)) || [])].filter(Boolean)
}

async function wrapUp(io, t, job, cycles, log) {
  if (!job.settle || !job.pending || !job.pending(t)) return null
  const r = await job.settle(t, { checkpoint: () => io.checkpoint(), cycles })
  log(`${t.id}: handed back what I carried for it (${r.status})`)
  return r
}

async function work(io, plan, by, t, job, claim, before, cycles, log) {
  const guard = () => {
    io.checkpoint()
    if (!plan.hold(claim.id)) throw new Revoked('my claim was cancelled or ran out')
  }
  try {
    let r, revoked = false
    try {
      r = before >= t.level && job.settle ? await job.settle(t, { checkpoint: guard, cycles }) : await job.run(t, { checkpoint: guard, cycles, level: t.level })
    } catch (e) {
      if (e && e.name === 'AbortError') throw e
      if (e && e.name === 'CoordRevoked') { revoked = true; r = { status: 'revoked', why: e.message } } else r = { status: 'error', why: (e && e.message) || String(e) }
    }
    if (revoked) await wrapUp(io, t, job, cycles, log)
    const o = await observe(io, t, job)
    const after = o.error ? null : o.count
    const gain = after === null ? null : after - before
    const blocked = !revoked && ((job.blocked && job.blocked(r.status)) || r.status === 'error')
    const idle = !revoked && after !== null && after < t.level && gain <= 0
    const cool = blocked || idle
    const coolWhy = blocked ? `${r.status}: ${r.why}` : idle ? `no observed gain (${r.status})` : undefined
    plan.finish(claim.id, { status: r.status, why: r.why, before, after, cool, coolWhy })
    log(`${t.id}: ${r.status}, chest ${before} -> ${after === null ? '?' : after}${cool ? `; paused: ${coolWhy}` : ''}`)
    return { target: t.id, job: t.job, status: r.status, why: r.why, before, after, gain, cooled: cool, revoked }
  } catch (e) {
    if (e && e.name === 'AbortError') {
      // the claim goes back at once, so the other bot can take the target over; so do the warehouse reservations this bot made for it and
      // never took. Kept, they would stand between the other bot and that stock until this bot restarts or they expire (10 minutes): on tight
      // stock its batch comes back short and the target is paused for every bot. What this bot carries stays booked as carried.
      plan.release(by, 'interrupted', c => c.id === claim.id)
      if (job.interrupted) { try { const n = job.interrupted(t); if (n) log(`${t.id}: interrupted; gave back ${n} reservation(s) I had not taken`) } catch (err) { log(`${t.id}: could not give back my reservations: ${err.message}`) } }
    }
    throw e
  }
}

async function runCoord(io, plan, { by, jobs, save = () => {}, log = () => {}, now = Date.now, maxBatches = DEFAULTS.maxBatches, cycles = DEFAULTS.cycles } = {}) {
  const results = []
  let skipped = {}
  let batches = 0, passes = 0
  const done = (status, why) => { save(); return { status, why, batches, results, skipped } }
  // targets read at their level during this run (by this bot, or by the other bot right after its batch, recorded in the plan's results), so
  // later passes need not walk to read them again while nothing that could change their chest happened (README: "Saturated targets")
  const runSeq = plan.seq()
  const seen = new Map()
  let snap = null, lastBatch = null
  const view = () => (snap = snap || plan.snapshot())
  const defOf = (t) => JSON.stringify([t.level, t.priority || 0, t.chest, t.params || {}, t.at || null, t.createdAt || null])
  const remember = (t, count, seq) => seen.set(t.id, { count, by, def: defOf(t), priority: t.priority || 0, seq })
  // the latest batch result of this run that read the target at its level, as a read at the close of its claim; none from before this run
  // started, none from a batch that ended before the target was last set (by the clock: equal times count as not after)
  const fromResults = (t) => {
    let best = null
    for (const r of view().results) {
      if (r.target !== t.id || r.status === 'revoked' || !Number.isInteger(r.after) || r.after < t.level || !(r.at > (t.at || 0))) continue
      const c = view().claims.find(x => x.id === r.claim)
      if (c && c.closeSeq > runSeq && (!best || c.closeSeq > best.seq)) best = { count: r.after, by: r.by, def: defOf(t), priority: t.priority || 0, seq: c.closeSeq }
    }
    return best
  }
  // a claim since the read that could have changed this chest: one on the target itself, or a batch of a target whose positions include
  // the chest (it may draw from it or store into it); a claim of a job this bot does not know counts as touching it
  const touched = (t, m) => {
    const closed = view().claims.filter(c => c.state !== 'active')
    if (closed.length >= KEEP_CLOSED && Math.min(...closed.map(c => c.closeSeq || 0)) > m.seq) return true   // older claims were pruned
    const chest = t.chest.join(',')
    return view().claims.some(c => {
      if (!(c.state === 'active' || (c.closeSeq || 0) > m.seq)) return false
      if (c.target === t.id) return true
      const other = view().targets.find(x => x.id === c.target)
      const job = other && jobs[other.job]
      return !job || positionsOf(other, job).some(p => p.join(',') === chest)
    })
  }
  // a target of higher priority than this bot's last batch is read again unless it was read after that batch: a human may have taken stock
  // from it meanwhile, and priority always wins
  const outranks = (m) => lastBatch && m.priority > lastBatch.priority && m.seq < lastBatch.seq
  const stillSaturated = (t, pending) => {
    snap = null                                       // the plan as it is now: the other bot may have claimed or finished work while this bot walked
    const m = seen.get(t.id) || fromResults(t)
    if (!m) return null
    if (pending || m.def !== defOf(t) || outranks(m) || touched(t, m)) { seen.delete(t.id); return null }
    return m
  }

  for (const t of plan.targets()) {
    const job = jobs[t.job]
    if (job && t.cancelled) { io.checkpoint(); await wrapUp(io, t, job, cycles, log) }
  }
  save()

  for (;;) {
    io.checkpoint()
    const danger = io.danger ? io.danger() : null
    if (danger) { plan.release(by, 'danger'); return done('danger', danger) }
    if (batches >= Math.max(1, maxBatches)) return done('budget', `${batches} batches this run`)
    if (++passes > 2 * Math.max(1, maxBatches) + 2) return done('blocked', 'the plan kept changing under me')
    const mine = rank(plan.open().filter(t => jobs[t.job]), whereIs(io))
    if (!mine.length) return done('idle', 'no open targets for jobs I can do')
    let worked = false, again = false
    skipped = {}
    // ranked again from where the bot stands after every target it walked to read (with no position the order stays as ranked)
    for (let left = mine; left.length; left = rank(left.slice(1), whereIs(io))) {
      const t = left[0]
      io.checkpoint()
      const job = jobs[t.job]
      const pending = !!(job.pending && job.pending(t))
      if (job.busy && job.busy()) { skipped[t.id] = `my own ${t.job} order is running`; continue }
      if (t.coolUntil > now() && !pending) { skipped[t.id] = `paused: ${t.coolWhy || 'cooling down'}`; continue }
      const outside = positionsOf(t, job).find(p => !io.inZone(p))
      if (outside) { skipped[t.id] = `outside the work zone at ${outside.join(' ')}`; continue }
      const holder = plan.claims().find(c => c.target === t.id && c.by !== by)
      if (holder) { skipped[t.id] = `${holder.by} is working it`; continue }
      const m = stillSaturated(t, pending)
      if (m) { skipped[t.id] = `saturated ${m.count}/${t.level} (read ${m.by === by ? 'earlier' : `by ${m.by}`} this run)`; continue }
      const seq = plan.seq()
      const o = await observe(io, t, job)
      if (o.error) { skipped[t.id] = o.error; continue }
      if (o.count >= t.level && !pending) { remember(t, o.count, seq); skipped[t.id] = `saturated ${o.count}/${t.level}`; continue }
      const c = plan.claim({ by, target: t.id, readSeq: seq, before: o.count })
      if (!c.ok) { skipped[t.id] = c.why; if (c.stale) again = true; continue }
      delete skipped[t.id]
      batches++
      const r = await work(io, plan, by, t, job, c.claim, o.count, cycles, log)
      results.push(r)
      lastBatch = { priority: t.priority || 0, seq: plan.seq() }
      if (!r.revoked && r.after !== null && r.after >= t.level && !(job.pending && job.pending(t))) remember(t, r.after, plan.seq())
      save()
      worked = true
      break
    }
    if (worked || again) continue
    const all = Object.values(skipped)
    if (all.length && all.every(w => w.startsWith('saturated'))) return done('saturated', 'every target I can reach is at its level')
    return done('blocked', all.join('; ') || 'nothing to do')
  }
}

module.exports = { runCoord, observe, rank, whereIs, tally, DEFAULTS }
