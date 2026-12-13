// brain/memory/world/model: the persistent map of what ONE player has observed in ONE world (issue #448, roadmap #439 "R2 Experience").
//
// A handle holds exactly one world and one player. It only ever knows what was handed to observeX() by a producer that has a fair way of knowing (a ray from the eye,
// an opened container, a dug block, a walked leg, a person's word, an older record file) and it never reads the game. Nothing here asks the world a question,
// so a query can not reveal terrain nobody looked at.
//
//   observeBlock / observeContainer / observeHazard / observeTravel / setPlace / told      intake (strict: unfair or malformed input is refused with a code and counted)
//   recall / stock / hazardsNear / travelCost / place / explored                            queries (status words below)
//   sweep / digest / dispose                                                                 housekeeping
//
// Status of a remembered resource site (recall) and of a remembered stock (stock):
//   available   last seen present, fresh enough to trust, and allowed
//   stale       last seen present but the belief has aged out: go and look again before relying on it
//   unloaded    last seen present, and the chunk is not loaded now, so it can not be confirmed from here (a lead, not a fact)
//   depleted    seen gone (mined out, taken, replaced); kept for a week so nobody walks back for it
//   forbidden   not ours to take: Walter's property, an owner who is not us, a reserved chest, or "ask first" (askable: true)
//   unseen      (verdict only) no record at all: this player has never observed it in this world. It says nothing about whether the world has any.
'use strict'
const R = require('./rules')
const I = require('./ids')
const { CAPS, VERSION } = require('./store')

const DEFAULTS = { sightRange: 32, reachRange: 8, hazardRadius: 6, clusterGap: 2, walkSpeed: 4.3, detour: 1.4, correctionsKeep: 100, sweepEveryMs: 10 * 60000, maxQtyItems: 120 }

function createWorldMemory(opts) {
  const { store, world, player, now = () => Date.now(), log = () => {}, verifySight = null, loaded = null, dimension = null, cfg: cfgIn } = opts
  const cfg = Object.assign({}, DEFAULTS, cfgIn || {})
  const D = store.data
  let policy = { noDig: null, reserved: null }
  let lastSweep = now()
  const idx = new Map()                                   // chunk key -> Set(cell key): where the known cells are, for "what do I know near here"
  const indexAdd = (key) => { const c = I.parseCell(key); const ck = I.chunkKey(c.dim, c.x, c.z); let s = idx.get(ck); if (!s) idx.set(ck, s = new Set()); s.add(key) }
  const indexDel = (key) => { const c = I.parseCell(key); const s = idx.get(I.chunkKey(c.dim, c.x, c.z)); if (s) s.delete(key) }
  for (const k of Object.keys(D.cells)) indexAdd(k)

  const touch = () => store.touch()
  const reject = (kind, via, why) => { const r = D.rejected || (D.rejected = { unfair: 0, invalid: 0, last: null }); r[kind]++; r.last = { via: String(via).slice(0, 24), why, t: now() }; return { ok: false, code: kind, why } }
  const correction = (c) => { D.corrections.push(c); if (D.corrections.length > cfg.correctionsKeep) D.corrections.splice(0, D.corrections.length - cfg.correctionsKeep) }

  // ---------- the door ----------
  // Every observation passes here. Returns { ok: true, dim, pos, t, via } or { ok: false, code: 'unfair' | 'invalid' | 'wrong-world' | 'wrong-player', why }.
  function intake(o, op) {
    if (!o || typeof o !== 'object') return reject('invalid', '?', 'no observation')
    if (store.status.readOnly) return reject('invalid', o.via, 'memory is read-only (newer format)')
    if (o.world !== undefined && o.world !== world.id) return { ok: false, code: 'wrong-world', why: 'observation belongs to another world' }
    if (o.player !== undefined && o.player !== player) return { ok: false, code: 'wrong-player', why: 'observation belongs to another player' }
    const via = o.via
    if (typeof via !== 'string' || !via) return reject('invalid', via, 'no source (via)')
    if (R.UNFAIR_VIA.test(via)) return reject('unfair', via, `"${via}" is not a way a player can look`)
    if (!R.SOURCES.includes(via)) return reject('invalid', via, 'unknown source')
    if (!I.isPos(o.pos)) return reject('invalid', via, 'no position')
    const t = o.t == null ? now() : o.t
    if (!I.num(t) || t > now() + 60000) return reject('invalid', via, 'bad time')
    const out = { ok: true, dim: I.normDim(o.dim != null ? o.dim : dimension ? dimension() : null), pos: I.flo(o.pos), t, via }
    if (via === 'sight') {
      if (!I.isPos(o.eye)) return reject('unfair', via, 'sight without an eye position')
      if (I.dist(o.eye, o.pos) > cfg.sightRange) return reject('unfair', via, 'beyond sight range')
      if (verifySight && !verifySight({ eye: o.eye, pos: out.pos, dim: out.dim })) return reject('unfair', via, 'no clear line of sight')
    } else if ((via === 'opened' || via === 'mined') && I.isPos(o.eye) && I.dist(o.eye, o.pos) > cfg.reachRange) {
      return reject('unfair', via, 'beyond reach')
    }
    if (op === 'block' && (via === 'walked' || via === 'inferred')) return reject('invalid', via, `a block is not learned by "${via}"`)
    return out
  }

  // does a newer claim from `via` at time t replace the current record? A stronger or equal source wins; a weaker one only replaces a belief that has aged out.
  function wins(cur, via, t, cls) {
    if (t < cur.t - 1000) return false                      // older news than what we hold
    if (R.RANK[via] >= 3 && R.RANK[cur.s] >= 3) return true  // two first-hand looks: the newer one is simply the state of the world now
    if (R.RANK[via] >= R.RANK[cur.s]) return true
    return R.effConf(cur.cf, cur.t, now(), R.halfLifeOf(cls)) < R.STALE_CONF
  }
  const confirm = (cf, via) => Math.min(0.99, Math.max(cf, 0) + (1 - cf) * 0.3, Math.max(R.BASE_CONF[via], cf))

  // ---------- blocks ----------
  // o: { pos, dim?, name (block name seen there; null/'air' = nothing), via, eye?, t?, own? }
  function observeBlock(o) {
    const g = intake(o, 'block'); if (!g.ok) return g
    const key = I.cellKey(g.dim, g.pos), name = R.isAir(o.name) ? null : String(o.name)
    const cls = name ? R.classify(name) : null
    const cur = D.cells[key]
    if (!cls) {                                              // air or nothing worth remembering: only matters when we believed something was here
      if (!cur) return { ok: true, noop: true }
      const curCls = R.classify(cur.k)
      if (cur.st === 'd') { if (g.t >= cur.t) { cur.t = g.t; cur.n++ ; touch() } return { ok: true, same: true, status: 'depleted' } }
      if (!wins(cur, g.via, g.t, curCls)) { correction({ key, was: cur.k, now: name || 'air', by: g.via, t: g.t, rejected: true, why: 'weaker or older than what is held' }); touch(); return { ok: true, rejected: true } }
      correction({ key, was: cur.k, now: name || 'air', by: g.via, t: g.t, kind: 'gone', beforeBy: cur.s })
      cur.st = 'd'; cur.dk = name || 'air'; cur.t = g.t; cur.s = g.via; cur.cf = R.BASE_CONF[g.via]; cur.n = 1
      if (curCls && curCls.cat === 'container' && D.containers[key]) D.containers[key].gone = g.t
      touch(); return { ok: true, corrected: 'gone' }
    }
    if (!cur) {
      D.cells[key] = { k: name, r: cls.r, c: cls.cat, t0: g.t, t: g.t, s: g.via, cf: R.BASE_CONF[g.via], st: 'p', n: 1 }
      if (o.own && R.OWNERS.includes(o.own)) D.cells[key].o = o.own
      else if (g.via === 'placed') D.cells[key].o = 'self'
      indexAdd(key); ensureContainer(key, cls, g); maybeSweep(); touch(); return { ok: true, created: true }
    }
    if (cur.st === 'p' && cur.k === name) {                 // seen again: confirms, and refreshes the clock
      if (g.t >= cur.t) { cur.t = g.t; cur.cf = confirm(cur.cf, g.via); cur.n++; if (R.RANK[g.via] > R.RANK[cur.s]) cur.s = g.via }
      if (o.own && R.OWNERS.includes(o.own)) cur.o = o.own
      ensureContainer(key, cls, g); touch(); return { ok: true, confirmed: true }
    }
    // contradiction: it was something else, or it was gone and is here again
    if (!wins(cur, g.via, g.t, cls)) { correction({ key, was: cur.st === 'd' ? 'gone' : cur.k, now: name, by: g.via, t: g.t, rejected: true, why: 'weaker or older than what is held' }); touch(); return { ok: true, rejected: true } }
    correction({ key, was: cur.st === 'd' ? 'gone' : cur.k, now: name, by: g.via, t: g.t, kind: cur.st === 'd' ? 'returned' : 'changed', beforeBy: cur.s })
    Object.assign(cur, { k: name, r: cls.r, c: cls.cat, t: g.t, s: g.via, cf: R.BASE_CONF[g.via], st: 'p', n: 1 }); delete cur.dk
    if (o.own && R.OWNERS.includes(o.own)) cur.o = o.own
    ensureContainer(key, cls, g); touch(); return { ok: true, corrected: 'changed' }
  }
  function ensureContainer(key, cls, g) {
    if (cls.cat !== 'container') return
    const c = D.containers[key]
    if (c) { delete c.gone; return }
    D.containers[key] = { items: null, slots: null, t: g.t, s: g.via, cf: R.BASE_CONF[g.via], o: D.cells[key].o || 'unknown' }
  }

  // ---------- containers ----------
  // o: { pos, dim?, items: { name: count }, slots?, via: 'opened'|'legacy'|'told'|'placed', own?, block?, t? }
  function observeContainer(o) {
    const g = intake(o, 'container'); if (!g.ok) return g
    if (!o.items || typeof o.items !== 'object') return reject('invalid', g.via, 'a container record needs its items')
    const items = {}; let n = 0
    for (const [name, c] of Object.entries(o.items)) {
      if (!/^[a-z0-9_:.]{1,64}$/.test(name) || !I.num(c) || c < 0) continue
      if (++n > cfg.maxQtyItems) break
      if (c > 0) items[name.replace(/^minecraft:/, '')] = Math.min(Math.floor(c), 1e6)
    }
    const key = I.cellKey(g.dim, g.pos)
    const cur = D.containers[key]
    if (cur && cur.items && !cur.gone && g.t < cur.t - 1000 && R.RANK[g.via] <= R.RANK[cur.s]) return { ok: true, rejected: true }
    if (cur && R.RANK[g.via] < R.RANK[cur.s] && g.t <= cur.t && cur.items && R.effConf(cur.cf, cur.t, now(), R.halfLifeOf({ cat: 'container' })) >= R.STALE_CONF) return { ok: true, rejected: true }
    const changed = {}
    if (cur && cur.items) for (const k of new Set([...Object.keys(cur.items), ...Object.keys(items)])) { const a = cur.items[k] || 0, b = items[k] || 0; if (a !== b) changed[k] = [a, b] }
    for (const [k, [a, b]] of Object.entries(changed)) if (a > 0 && b === 0) correction({ key, was: `${k} x${a}`, now: 'none', by: g.via, t: g.t, kind: 'emptied' })
    const out = Object.assign({}, cur && cur.out)
    for (const [k, [a, b]] of Object.entries(changed)) { if (a > 0 && b === 0) out[k] = g.t; else if (b > 0) delete out[k] }
    for (const k of Object.keys(items)) delete out[k]
    for (const k of Object.keys(out).slice(0, Math.max(0, Object.keys(out).length - 30))) delete out[k]
    D.containers[key] = { items, slots: I.num(o.slots) ? o.slots : (cur && cur.slots) || null, t: g.t, t0: (cur && cur.t0) || g.t, s: g.via, cf: confirm(cur ? cur.cf : 0, g.via), o: R.OWNERS.includes(o.own) ? o.own : (cur && cur.o) || 'unknown' }
    if (Object.keys(out).length) D.containers[key].out = out
    if (cur && cur.a) D.containers[key].a = cur.a
    if (cur && cur.name) D.containers[key].name = cur.name
    if (typeof o.name === 'string') D.containers[key].name = o.name.slice(0, 40)
    if (!D.cells[key]) {                                     // opening a chest is also seeing it
      D.cells[key] = { k: R.classify(o.block || '') ? o.block : 'chest', r: 'container', c: 'container', t0: g.t, t: g.t, s: g.via, cf: R.BASE_CONF[g.via], st: 'p', n: 1, o: D.containers[key].o }
      indexAdd(key)
    } else if (D.cells[key].st === 'd' && g.t >= D.cells[key].t) { Object.assign(D.cells[key], { st: 'p', t: g.t, s: g.via, cf: R.BASE_CONF[g.via], n: 1 }); delete D.cells[key].dk }
    else if (g.t >= D.cells[key].t) { D.cells[key].t = g.t }
    maybeSweep(); touch()
    return { ok: true, changed }
  }

  // ---------- hazards (things that are dangerous HERE, not blocks) ----------
  // h: 'death' | 'mob:<name>' | 'drop' | 'lava' | ... ; ttlMs: how long the sighting counts (default by kind)
  function observeHazard(o) {
    const g = intake(o, 'hazard'); if (!g.ok) return g
    const h = String(o.h || '').slice(0, 40)
    if (!/^[a-z0-9_:.-]+$/.test(h)) return reject('invalid', g.via, 'bad hazard name')
    const mob = /^mob:/.test(h)
    const key = `${g.dim}|${h}|${g.pos.x >> 2}|${g.pos.y >> 2}|${g.pos.z >> 2}`
    const cur = D.hazards[key]
    if (cur) { if (g.t >= cur.t) { Object.assign(cur, { x: g.pos.x, y: g.pos.y, z: g.pos.z, t: g.t, n: cur.n + 1, cf: confirm(cur.cf, g.via) }); if (o.note) cur.note = String(o.note).slice(0, 80) } }
    else D.hazards[key] = { h, dim: g.dim, x: g.pos.x, y: g.pos.y, z: g.pos.z, t0: g.t, t: g.t, s: g.via, cf: R.BASE_CONF[g.via], n: 1, ttl: I.num(o.ttlMs) ? o.ttlMs : (mob ? 3 * R.MIN : null), note: o.note ? String(o.note).slice(0, 80) : undefined }
    maybeSweep(); touch(); return { ok: true }
  }
  const hazardHalfLife = (h) => /^mob:/.test(h.h) ? R.HALF_LIFE.mob : h.h === 'death' ? R.HALF_LIFE.death : R.HALF_LIFE.hazard

  // ---------- travel ----------
  // o: { dim?, from: {x,y,z}, to: {x,y,z}, ms: how long the walk took, ok?: reached it, via: 'walked' }
  function observeTravel(o) {
    const g0 = intake({ ...o, pos: o && o.to }, 'travel'); if (!g0.ok) return g0
    if (!I.isPos(o.from) || !I.num(o.ms) || o.ms <= 0) return reject('invalid', g0.via, 'a leg needs from, to and a duration')
    if (g0.via !== 'walked' && g0.via !== 'told' && g0.via !== 'legacy') return reject('invalid', g0.via, 'a leg is learned by walking it')
    const a = I.flo(o.from), b = g0.pos, d = I.dist(a, b), ok = o.ok !== false
    const near = (p, q) => Math.hypot(p[0] - q.x, p[1] - q.y, p[2] - q.z) <= 8
    let leg = D.legs.find(l => l.dim === g0.dim && near(l.a, a) && near(l.b, b))
    if (!leg) { leg = { dim: g0.dim, a: [a.x, a.y, a.z], b: [b.x, b.y, b.z], n: 0, ok: 0, secs: 0, min: null, max: null, dist: Math.round(d), t: g0.t }; D.legs.push(leg); if (D.legs.length > CAPS.legs) D.legs.shift() }
    leg.n++; leg.t = Math.max(leg.t, g0.t)
    // Count corrected successes alongside the pooled times, including across mode changes.
    if (ok && o.slideIdleStart === true) leg.slidingOk = (leg.slidingOk || 0) + 1
    if (ok) { const s = o.ms / 1000; leg.secs = (leg.secs * leg.ok + s) / (leg.ok + 1); leg.ok++; leg.min = leg.min == null ? s : Math.min(leg.min, s); leg.max = leg.max == null ? s : Math.max(leg.max, s) }
    touch(); return { ok: true, leg: { n: leg.n, ok: leg.ok, secs: Math.round(leg.secs * 10) / 10 } }
  }
  // what a trip from -> to costs: the mean of the walks we have made (either way), else a labelled guess from distance alone (never from terrain we did not see)
  function travelCost(from, to, q = {}) {
    if (!I.isPos(from) || !I.isPos(to)) return { known: false, secs: null, basis: 'no-position', conf: 0 }
    const dim = I.normDim(q.dim != null ? q.dim : dimension ? dimension() : null)
    const near = (p, c) => Math.hypot(p[0] - c.x, p[1] - c.y, p[2] - c.z) <= 8
    let best = null
    for (const l of D.legs) {
      if (l.dim !== dim || !l.ok) continue
      const fwd = near(l.a, from) && near(l.b, to), rev = near(l.b, from) && near(l.a, to)
      if ((fwd || (rev && !q.forwardOnly)) && (!best || l.ok > best.l.ok)) best = { l, rev: !fwd }
    }
    const d = I.dist(from, to)
    if (best) {
      const l = best.l, ageMs = now() - l.t, c = R.effConf(R.BASE_CONF.walked, l.t, now(), R.HALF_LIFE.leg)
      return { known: true, secs: Math.round(l.secs), samples: l.ok, successRate: Math.round((l.ok / l.n) * 100) / 100, range: [Math.round(l.min), Math.round(l.max)], basis: best.rev ? 'walked-reverse' : 'walked', conf: Math.round(c * 100) / 100, ageMs, stale: c < R.STALE_CONF }
    }
    return { known: false, secs: Math.round(d * cfg.detour / cfg.walkSpeed), basis: 'straight-line-estimate', conf: 0.2, note: 'no walked leg; distance only, terrain unknown' }
  }

  // ---------- places and what people told us ----------
  function setPlace(name, pos, o = {}) {
    const g = intake({ ...o, pos, via: o.via || 'told' }, 'place'); if (!g.ok) return g
    const n = String(name || '').toLowerCase().trim().slice(0, 60); if (!n) return reject('invalid', g.via, 'a place needs a name')
    const cur = D.places[n]
    if (cur && g.t < cur.t - 1000 && R.RANK[g.via] <= R.RANK[cur.s]) return { ok: true, rejected: true }
    if (cur && R.RANK[g.via] < R.RANK[cur.s] && R.effConf(cur.cf, cur.t, now(), R.HALF_LIFE.place) >= R.STALE_CONF) return { ok: true, rejected: true }
    if (cur && (cur.x !== g.pos.x || cur.y !== g.pos.y || cur.z !== g.pos.z)) correction({ key: 'place:' + n, was: `${cur.x},${cur.y},${cur.z}`, now: `${g.pos.x},${g.pos.y},${g.pos.z}`, by: g.via, t: g.t, kind: 'moved' })
    D.places[n] = { x: g.pos.x, y: g.pos.y, z: g.pos.z, dim: g.dim, kind: String(o.kind || 'custom').slice(0, 24), s: g.via, t: g.t, cf: R.BASE_CONF[g.via], o: R.OWNERS.includes(o.own) ? o.own : undefined, a: cur && cur.a }
    if (!D.places[n].a) delete D.places[n].a
    touch(); return { ok: true }
  }
  function place(name, dim) {
    const n = String(name || '').toLowerCase().trim(); if (!n) return null
    const d = dim == null ? null : I.normDim(dim)
    const hit = D.places[n] ? n : Object.keys(D.places).find(k => k.includes(n) || n.includes(k))
    if (!hit || (d && D.places[hit].dim !== d)) return null
    const p = D.places[hit]
    return { name: hit, ...p, conf: Math.round(R.effConf(p.cf, p.t, now(), R.HALF_LIFE.place) * 100) / 100 }
  }
  // Somebody with the say-so (Walter) states who owns a thing or what may be done with it. Overrides the default policy, never what was seen.
  //   told({ kind: 'cell'|'container'|'place', pos, dim?, name?, access?: 'free'|'ask'|'forbidden', own?, why?, by? })
  function told(o) {
    const g = intake({ ...o, via: 'told' }, 'told'); if (!g.ok) return g
    if (o.access && !['free', 'ask', 'forbidden'].includes(o.access)) return reject('invalid', 'told', 'access must be free, ask or forbidden')
    const key = I.cellKey(g.dim, g.pos)
    const rec = o.kind === 'container' ? D.containers[key] : o.kind === 'place' ? D.places[String(o.name || '').toLowerCase()] : D.cells[key]
    if (!rec) return { ok: false, code: 'unknown', why: 'nothing remembered there to attach it to' }
    if (o.access) rec.a = { mode: o.access, why: String(o.why || 'told').slice(0, 60), by: String(o.by || 'walter').slice(0, 24), t: g.t }
    if (R.OWNERS.includes(o.own)) rec.o = o.own
    correction({ key, was: 'rule', now: `${o.access || ''} ${o.own || ''}`.trim(), by: 'told', t: g.t, kind: 'rule' })
    touch(); return { ok: true }
  }

  // ---------- travel-independent helpers for the observer ----------
  function cellsNear(dim, center, range, limit = 50, pred = null) {
    const d = I.normDim(dim), out = []
    const x0 = (Math.floor(center.x - range)) >> 4, x1 = (Math.floor(center.x + range)) >> 4, z0 = (Math.floor(center.z - range)) >> 4, z1 = (Math.floor(center.z + range)) >> 4
    for (let cx = x0; cx <= x1; cx++) for (let cz = z0; cz <= z1; cz++) {
      const s = idx.get(`${d}|${cx}|${cz}`); if (!s) continue
      for (const key of s) {
        const rec = D.cells[key]; if (!rec) continue
        const c = I.parseCell(key); const dd = I.dist(c, center)
        if (dd > range || (pred && !pred(rec, c))) continue
        out.push({ key, pos: { x: c.x, y: c.y, z: c.z }, rec, d: dd })
      }
    }
    return out.sort((a, b) => a.rec.t - b.rec.t).slice(0, limit)           // the longest-unconfirmed first: those are the ones worth looking at again
  }
  function breadcrumb(dim, pos, t) {
    const f = I.flo(pos), key = `${I.normDim(dim)}|${f.x >> 3}|${f.y >> 3}|${f.z >> 3}`, c = D.trail[key]
    if (c) { c.n++; c.t = t == null ? now() : t } else { if (Object.keys(D.trail).length >= CAPS.trail) return; D.trail[key] = { n: 1, t: t == null ? now() : t } }
    touch()
  }
  const explored = (dim, pos, radius = 8) => { const f = I.flo(pos), d = I.normDim(dim); let n = 0; for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) if (D.trail[`${d}|${(f.x >> 3) + dx}|${(f.y >> 3) + dy}|${(f.z >> 3) + dz}`]) n++; return { visitedCells: n, of: 27, radius } }

  // ---------- recall: where is a resource, how much, in what state ----------
  const STATUS_ORDER = { available: 0, unloaded: 1, stale: 2, forbidden: 3, depleted: 4 }
  const isLoaded = (dim, x, y, z) => { if (!loaded) return null; try { const v = loaded(dim, x, y, z); return v == null ? null : !!v } catch { return null } }
  const polCtx = () => ({ noDig: policy.noDig, reserved: policy.reserved ? safeSet(policy.reserved) : null })
  const safeSet = (f) => { try { return typeof f === 'function' ? f() : f } catch { return null } }

  function cellStatus(key, rec, cls, action, nowMs, c) {
    if (rec.st === 'd') return { status: 'depleted', conf: rec.cf }
    const eff = R.effConf(rec.cf, rec.t, nowMs, R.halfLifeOf(cls))
    if (eff < R.EXPIRE_CONF) return { status: 'expired', conf: eff }
    const acc = R.cellAccess({ ...rec, pos: c }, cls, action, polCtx())
    if (acc.mode !== 'free') return { status: 'forbidden', conf: eff, access: acc, askable: acc.mode === 'ask' }
    if (isLoaded(c.dim, c.x, c.y, c.z) === false) return { status: 'unloaded', conf: eff, access: acc }
    if (eff < R.STALE_CONF) return { status: 'stale', conf: eff, access: acc }
    return { status: 'available', conf: eff, access: acc }
  }

  // q: { resource: 'iron' | 'iron_ore' | 'raw_iron' | 'wood' | 'water' | 'lava' | 'chest' ..., from?: {x,y,z}, dim?, action?: 'dig'|'use'|'enter' (default 'dig'), max?: 8, includeExpired? }
  function recall(q = {}) {
    const nowMs = now(), dim = I.normDim(q.dim != null ? q.dim : dimension ? dimension() : null), want = R.family(q.resource), exact = String(q.resource || '').toLowerCase().replace(/^minecraft:/, ''), action = q.action || 'dig'
    const from = I.isPos(q.from) ? q.from : null
    const members = []
    for (const [key, rec] of Object.entries(D.cells)) {
      if (rec.r !== want && rec.k !== exact && rec.k !== want) continue
      const c = I.parseCell(key); if (c.dim !== dim) continue
      const cls = { cat: rec.c, r: rec.r }
      const s = cellStatus(key, rec, cls, action, nowMs, c)
      if (s.status === 'expired' && !q.includeExpired) continue
      members.push({ key, rec, c, s, cls })
      if (members.length >= 5000) break
    }
    const clusters = clusterize(members)
    const sites = clusters.map(m => siteOf(m, from, nowMs, dim, action))
    sites.sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || (a.dist == null ? 0 : a.dist - b.dist) || b.conf - a.conf)
    const counts = { available: 0, unloaded: 0, stale: 0, forbidden: 0, depleted: 0 }
    const quantity = { available: 0, olderThanTtl: 0, unloaded: 0, stale: 0, forbidden: 0, depleted: 0, atLeast: true }
    for (const m of members) {
      const st = m.s.status === 'expired' ? 'stale' : m.s.status
      if (st === 'available') { if (nowMs - m.rec.t <= R.QTY_TTL.resource) quantity.available++; else quantity.olderThanTtl++ } else quantity[st]++
    }
    for (const s of sites) counts[s.status === 'expired' ? 'stale' : s.status]++
    const verdict = !sites.length ? 'unseen' : counts.available ? 'available' : counts.unloaded ? 'unloaded' : counts.stale ? 'stale' : counts.forbidden ? 'forbidden' : 'depleted'
    const note = verdict === 'unseen' ? 'never observed by this player in this world; says nothing about what exists' : verdict === 'depleted' ? 'every known site was seen empty' : verdict === 'forbidden' ? 'known, but not ours to take' : verdict === 'stale' ? 'known from long ago: look again before relying on it' : verdict === 'unloaded' ? 'known, but the area is not loaded so it cannot be confirmed from here' : undefined
    return { resource: want, dim, asOf: nowMs, verdict, counts, quantity, sites: sites.slice(0, q.max || 8), total: sites.length, note }
  }
  function clusterize(members) {
    const byKey = new Map(members.map((m, i) => [m.key, i])), seen = new Array(members.length).fill(false), out = [], g = cfg.clusterGap
    for (let i = 0; i < members.length; i++) {
      if (seen[i]) continue
      const grp = [], stack = [i]; seen[i] = true
      while (stack.length) {
        const j = stack.pop(); grp.push(members[j]); const c = members[j].c
        for (let dx = -g; dx <= g; dx++) for (let dy = -g; dy <= g; dy++) for (let dz = -g; dz <= g; dz++) {
          const n = byKey.get(`${c.dim}|${c.x + dx}|${c.y + dy}|${c.z + dz}`)
          if (n !== undefined && !seen[n]) { seen[n] = true; stack.push(n) }
        }
      }
      out.push(grp)
    }
    return out
  }
  function siteOf(m, from, nowMs, dim, action) {
    const present = m.filter(x => x.s.status !== 'depleted')
    const pool = present.length ? present : m
    const best = m.slice().sort((a, b) => STATUS_ORDER[a.s.status] - STATUS_ORDER[b.s.status])[0]
    const status = best.s.status === 'expired' ? 'stale' : best.s.status
    const lead = (from ? pool.slice().sort((a, b) => I.dist(a.c, from) - I.dist(b.c, from)) : pool.slice().sort((a, b) => b.rec.t - a.rec.t))[0]
    const cx = pool.reduce((s, x) => s + x.c.x, 0) / pool.length, cy = pool.reduce((s, x) => s + x.c.y, 0) / pool.length, cz = pool.reduce((s, x) => s + x.c.z, 0) / pool.length
    const names = {}; for (const x of pool) names[x.rec.k] = (names[x.rec.k] || 0) + 1
    const newest = Math.max(...m.map(x => x.rec.t)), srcBest = m.reduce((b, x) => (R.RANK[x.rec.s] > R.RANK[b] ? x.rec.s : b), m[0].rec.s)
    const access = (best.s.access) || lead.s.access || null
    const out = {
      pos: { x: lead.c.x, y: lead.c.y, z: lead.c.z }, center: { x: Math.round(cx), y: Math.round(cy), z: Math.round(cz) }, status,
      cells: present.length, block: Object.entries(names).sort((a, b) => b[1] - a[1])[0][0], blocks: names,
      conf: Math.round(Math.max(...m.map(x => x.s.conf)) * 100) / 100, ageMs: nowMs - newest, lastSeenAt: newest, src: srcBest, own: lead.rec.o || 'world',
      quantity: { observed: present.length, atLeast: true, olderThanTtl: present.filter(x => nowMs - x.rec.t > R.QTY_TTL.resource).length }
    }
    if (access) out.access = access
    if (status === 'forbidden') { out.askable = !!best.s.askable; out.reason = access && access.reason }
    if (from) { out.dist = Math.round(I.dist(from, lead.c)); out.travel = travelCost(from, lead.c, { dim }) }
    return out
  }

  // ---------- stock: what was in the containers when they were last opened ----------
  // q: { item: 'iron_ingot' | 'iron' (a family) | /regex/, from?, dim?, max? }. Counts are what was in the container when it was last OPENED, never a guess.
  function stock(q = {}) {
    const nowMs = now(), dim = I.normDim(q.dim != null ? q.dim : dimension ? dimension() : null), from = I.isPos(q.from) ? q.from : null
    const wanted = q.item instanceof RegExp ? q.item : String(q.item || '').toLowerCase().replace(/^minecraft:/, '')
    const fam = typeof wanted === 'string' ? R.family(wanted) : null
    const match = (n) => wanted instanceof RegExp ? wanted.test(n) : (n === wanted || (fam === wanted && R.family(n) === wanted))
    const sites = [], totals = { available: 0, stale: 0, unloaded: 0, forbidden: 0 }
    for (const [key, c] of Object.entries(D.containers)) {
      const p = I.parseCell(key); if (p.dim !== dim || !c.items) continue
      let had = 0, hit = null
      for (const [n, k] of Object.entries(c.items)) if (match(n)) { had += k; hit = hit || n }
      const emptiedName = !had && c.out ? Object.keys(c.out).find(match) : null
      if (!had && !emptiedName) continue                      // opened, and never seen holding it: not a site for this item
      const gone = !!c.gone || (D.cells[key] && D.cells[key].st === 'd')
      const acc = R.containerAccess({ ...c, key: `${p.x},${p.y},${p.z}` }, hit || emptiedName, { reserved: polCtx().reserved })
      const ageMs = nowMs - c.t
      const status = gone || !had ? 'depleted' : acc.mode !== 'free' ? 'forbidden' : isLoaded(p.dim, p.x, p.y, p.z) === false ? 'unloaded' : ageMs > R.QTY_TTL.container ? 'stale' : 'available'
      sites.push({ pos: { x: p.x, y: p.y, z: p.z }, status, count: had, item: hit || emptiedName, ageMs, lastSeenAt: c.t, src: c.s, own: c.o || 'unknown', access: acc, askable: acc.mode === 'ask', conf: Math.round(R.effConf(c.cf, c.t, nowMs, R.HALF_LIFE.container) * 100) / 100, ...(status === 'depleted' && emptiedName ? { emptiedAt: c.out[emptiedName] } : {}), ...(from ? { dist: Math.round(I.dist(from, p)), travel: travelCost(from, p, { dim }) } : {}) })
      if (status !== 'depleted') totals[status] += had
    }
    sites.sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || (a.dist == null ? 0 : a.dist - b.dist))
    const has = (st) => sites.some(s => s.status === st)
    const verdict = !sites.length ? 'unseen' : has('available') ? 'available' : has('unloaded') ? 'unloaded' : has('stale') ? 'stale' : has('forbidden') ? 'forbidden' : 'depleted'
    return { item: String(q.item), dim, asOf: nowMs, verdict, totals, sites: sites.slice(0, q.max || 8), total: sites.length, note: verdict === 'unseen' ? 'no opened container has been seen holding it' : undefined }
  }

  // ---------- hazards ----------
  // everything dangerous this player knows within `radius` of `from` (lava and other hazard blocks, deaths, mobs sighted): never anything unseen
  function hazardsNear(from, radius = 30, q = {}) {
    const nowMs = now(), dim = I.normDim(q.dim != null ? q.dim : dimension ? dimension() : null), out = []
    for (const h of Object.values(D.hazards)) {
      if (h.dim !== dim) continue
      const age = nowMs - h.t
      if (h.ttl != null && age > h.ttl) continue
      const eff = R.effConf(h.cf, h.t, nowMs, hazardHalfLife(h)); if (eff < R.EXPIRE_CONF) continue
      const d = I.dist(h, from); if (d > radius) continue
      out.push({ kind: h.h, pos: { x: h.x, y: h.y, z: h.z }, dist: Math.round(d), conf: Math.round(eff * 100) / 100, ageMs: age, times: h.n, src: h.s, note: h.note })
    }
    for (const c of cellsNear(dim, from, radius, 400, (r) => r.c === 'hazard' && r.st === 'p')) {
      const eff = R.effConf(c.rec.cf, c.rec.t, nowMs, R.HALF_LIFE.hazard); if (eff < R.EXPIRE_CONF) continue
      out.push({ kind: c.rec.k, pos: c.pos, dist: Math.round(c.d), conf: Math.round(eff * 100) / 100, ageMs: nowMs - c.rec.t, src: c.rec.s })
    }
    return out.sort((a, b) => a.dist - b.dist).slice(0, q.max || 40)
  }

  // ---------- housekeeping ----------
  function maybeSweep() { if (now() - lastSweep >= cfg.sweepEveryMs) sweep() }
  function sweep() {
    lastSweep = now(); const nowMs = lastSweep, gone = { cells: 0, containers: 0, hazards: 0, legs: 0, trail: 0 }
    for (const [k, r] of Object.entries(D.cells)) {
      const cls = { cat: r.c, r: r.r }
      if (r.st === 'd' ? nowMs - r.t > R.DEPLETED_KEEP_MS : R.effConf(r.cf, r.t, nowMs, R.halfLifeOf(cls)) < R.EXPIRE_CONF) { delete D.cells[k]; indexDel(k); delete D.containers[k]; gone.cells++ }
    }
    const over = Object.keys(D.cells).length - CAPS.cells
    if (over > 0) {
      const order = Object.entries(D.cells).sort((a, b) => (b[1].st === 'd') - (a[1].st === 'd') || a[1].t - b[1].t).slice(0, over)
      for (const [k] of order) { delete D.cells[k]; indexDel(k); delete D.containers[k]; gone.cells++ }
    }
    for (const [k, c] of Object.entries(D.containers)) if (c.gone && nowMs - c.gone > R.DAY) { delete D.containers[k]; gone.containers++ }
    for (const k of Object.keys(D.containers).slice(0, Math.max(0, Object.keys(D.containers).length - CAPS.containers))) { delete D.containers[k]; gone.containers++ }
    for (const [k, h] of Object.entries(D.hazards)) if ((h.ttl != null && nowMs - h.t > h.ttl * 4) || R.effConf(h.cf, h.t, nowMs, hazardHalfLife(h)) < R.EXPIRE_CONF) { delete D.hazards[k]; gone.hazards++ }
    const before = D.legs.length; D.legs = D.legs.filter(l => R.effConf(R.BASE_CONF.walked, l.t, nowMs, R.HALF_LIFE.leg) >= R.EXPIRE_CONF); gone.legs = before - D.legs.length
    for (const [k, t] of Object.entries(D.trail)) if (nowMs - t.t > 90 * R.DAY) { delete D.trail[k]; gone.trail++ }
    touch(); return gone
  }
  function digest() {
    const byRes = {}
    for (const r of Object.values(D.cells)) { if (r.c === 'container') continue; const e = byRes[r.r] || (byRes[r.r] = { present: 0, depleted: 0 }); r.st === 'd' ? e.depleted++ : e.present++ }
    return { v: VERSION, world: world.id, worldSource: world.source || null, player, cells: Object.keys(D.cells).length, resources: byRes, containers: Object.keys(D.containers).length, hazards: Object.keys(D.hazards).length, places: Object.keys(D.places).length, legs: D.legs.length, corrections: D.corrections.length, rejected: D.rejected, file: store.file, loaded: store.status.loaded, readOnly: store.status.readOnly, quarantined: store.status.quarantined }
  }

  // a few lines for the dawn brief (brain/memory asks the laptop planner what to do today): what this player knows about the main resources, nothing more
  function forBrief(from, resources = ['iron', 'coal', 'wood', 'water', 'diamond']) {
    const out = {}
    for (const r of resources) { const q = recall({ resource: r, from, max: 1 }); const s = q.sites[0]; out[r] = s ? { verdict: q.verdict, status: s.status, dist: s.dist, at: [s.pos.x, s.pos.y, s.pos.z], observed: s.quantity.observed, ageMin: Math.round(s.ageMs / 60000) } : { verdict: q.verdict } }
    return { resources: out, hazardsWithin30: from ? hazardsNear(from, 30).length : null, containers: Object.keys(D.containers).length, places: Object.keys(D.places).length }
  }

  return {
    world, player, data: D, store, forBrief,
    observeBlock, observeContainer, observeHazard, observeTravel, setPlace, told,
    recall, stock, hazardsNear, travelCost, place, explored, cellsNear, breadcrumb,
    setPolicy(p) { policy = Object.assign({ noDig: null, reserved: null }, p || {}) },
    sweep, digest, save: () => store.save(), dispose: () => store.dispose(), corrections: () => D.corrections.slice(),
    query(q) { switch (q && q.what) { case 'resource': return recall(q); case 'stock': return stock(q); case 'hazards': return hazardsNear(q.from, q.radius, q); case 'travel': return travelCost(q.from, q.to, q); case 'place': return place(q.name, q.dim); default: return null } }
  }
}

module.exports = { createWorldMemory, DEFAULTS }
