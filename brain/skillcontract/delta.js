// brain/skillcontract/delta: what changed between two readings of the world, and what that says about a skill's outcome (issue #443). Pure.
// A reading ("snapshot") has three channels, each null when it could not be read: inventory (item counts), position, and the opened container (the `world` channel of storage).
// An outcome may only be called `checked` for a channel that was read BOTH before and after; otherwise it is at most `self` (the code that acted said so).
'use strict'

const round1 = (n) => Math.round(n * 10) / 10

/** @param {{ inv?: ()=>Object<string,number>|null, pos?: ()=>number[]|null }} view  readers; a reader that throws or returns nothing leaves that channel null */
function snapshot(view = {}, at = Date.now()) {
  const safe = (f) => { try { return typeof f === 'function' ? f() : null } catch { return null } }
  const inv = safe(view.inv), pos = safe(view.pos)
  return {
    at,
    inv: inv && typeof inv === 'object' ? { ...inv } : null,
    pos: Array.isArray(pos) && pos.length >= 3 && pos.every(Number.isFinite) ? pos.slice(0, 3) : null
  }
}

// what changed. inv: only items that differ; moved: blocks walked (straight line), dy; box: the container channel, when notes carry before/after
function diff(a, b, notes = {}) {
  const d = { inv: null, moved: null, dy: null, box: null, readable: { inventory: false, position: false, world: false } }
  if (a && b && a.inv && b.inv) {
    d.readable.inventory = true; d.inv = {}
    // Snapshots are plain count maps. Visit old keys first, then additions,
    // preserving evidence order without building a union Set on every read.
    for (const k of Object.keys(a.inv)) { const x = (b.inv[k] || 0) - (a.inv[k] || 0); if (x) d.inv[k] = x }
    for (const k of Object.keys(b.inv)) {
      if (Object.hasOwn(a.inv, k)) continue
      const x = (b.inv[k] || 0) - (a.inv[k] || 0)
      if (x) d.inv[k] = x
    }
  }
  if (a && b && a.pos && b.pos) {
    d.readable.position = true
    d.moved = round1(Math.hypot(b.pos[0] - a.pos[0], b.pos[2] - a.pos[2])); d.dy = round1(b.pos[1] - a.pos[1])
  }
  if (notes && notes.box && notes.box.before && notes.box.after) {
    d.readable.world = true; d.box = {}
    for (const k of new Set([...Object.keys(notes.box.before), ...Object.keys(notes.box.after)])) { const x = (notes.box.after[k] || 0) - (notes.box.before[k] || 0); if (x) d.box[k] = x }
  }
  return d
}

// the sum of the positive changes of the named items (what came into the bag)
const gained = (d, names) => d && d.inv ? names.reduce((s, n) => s + Math.max(0, d.inv[n] || 0), 0) : null
const lost = (d, names) => d && d.inv ? names.reduce((s, n) => s + Math.max(0, -(d.inv[n] || 0)), 0) : null

/**
 * Turn a measured fraction of the prediction into an outcome.
 * @param {Object} o
 * @param {number|null} o.fraction   how much of the prediction the world shows (0..1); null = nothing could be measured
 * @param {{ok:boolean, amount?:number|null}} [o.claim]   what the code that acted said (its return value read as ok / how many)
 * @param {number|null} [o.measuredAmount]   the same amount as the world shows it (to compare with claim.amount)
 * @param {boolean} [o.cancelled]    the run was cut short (abort / time box)
 * @param {boolean} [o.threw]        the executor threw something that was not a cancellation
 * @param {string[]} [o.channels]    the channels the spec verifies and that were read both times
 * @returns {{ status: 'success'|'failure'|'partial'|'aborted'|'unknown', verified: 'none'|'self'|'checked', falseSuccess: boolean, fraction: number|null }}
 */
function judge({ fraction, claim = null, measuredAmount = null, cancelled = false, threw = false, channels = [] }) {
  const measured = fraction != null && channels.length > 0
  const f = measured ? Math.max(0, Math.min(1, fraction)) : null
  const met = f != null && f >= 0.999
  const falseSuccess = !!(claim && claim.ok && measured && !met &&
    (claim.amount == null || measuredAmount == null || measuredAmount < claim.amount))
  let status
  if (cancelled) status = met ? 'success' : 'aborted'
  else if (threw) status = met ? 'success' : f > 0 ? 'partial' : 'failure'
  else if (measured) status = met ? 'success' : f > 0 ? 'partial' : 'failure'
  else status = claim ? (claim.ok ? 'success' : 'failure') : 'unknown'
  // `checked` only for what a read of the world supports; an unmeasured outcome is the actor's word (`self`), a rejection that never ran has no outcome to verify (`none`, set by the caller)
  const verified = measured ? 'checked' : claim ? 'self' : 'none'
  return { status, verified, falseSuccess, fraction: f }
}

module.exports = { snapshot, diff, gained, lost, judge, round1 }
