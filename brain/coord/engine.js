// brain/coord/engine: demand-based coordination over the shared plan (issue #739, CIV-24). See README.md.
'use strict'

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

function rank(targets) {
  return [...targets].sort((a, z) => (z.priority || 0) - (a.priority || 0) || String(a.id).localeCompare(String(z.id)))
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
    const mine = rank(plan.open().filter(t => jobs[t.job]))
    if (!mine.length) return done('idle', 'no open targets for jobs I can do')
    let worked = false, again = false
    skipped = {}
    for (const t of mine) {
      io.checkpoint()
      const job = jobs[t.job]
      const pending = !!(job.pending && job.pending(t))
      if (job.busy && job.busy()) { skipped[t.id] = `my own ${t.job} order is running`; continue }
      if (t.coolUntil > now() && !pending) { skipped[t.id] = `paused: ${t.coolWhy || 'cooling down'}`; continue }
      const outside = positionsOf(t, job).find(p => !io.inZone(p))
      if (outside) { skipped[t.id] = `outside the work zone at ${outside.join(' ')}`; continue }
      const holder = plan.claims().find(c => c.target === t.id && c.by !== by)
      if (holder) { skipped[t.id] = `${holder.by} is working it`; continue }
      const seq = plan.seq()
      const o = await observe(io, t, job)
      if (o.error) { skipped[t.id] = o.error; continue }
      if (o.count >= t.level && !pending) { skipped[t.id] = `saturated ${o.count}/${t.level}`; continue }
      const c = plan.claim({ by, target: t.id, readSeq: seq, before: o.count })
      if (!c.ok) { skipped[t.id] = c.why; if (c.stale) again = true; continue }
      delete skipped[t.id]
      batches++
      results.push(await work(io, plan, by, t, job, c.claim, o.count, cycles, log))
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

module.exports = { runCoord, observe, rank, tally, DEFAULTS }
