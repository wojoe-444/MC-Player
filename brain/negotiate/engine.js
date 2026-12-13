// brain/negotiate/engine: how one bot trades with its teammates through the shared board and keeps its own promises (issue #463, roadmap #439 R4 Society; docs/NEGOTIATE.md).
// No Minecraft in here: it is given a door to the board, a reader of the bot's OWN bag, the bot's own promise ledger and a mouth, and it decides what the bot writes, promises and says.
//
// The conversation is held in board records, each written only by its own speaker (the board refuses anything else), so nobody can speak for another:
//   request   "I would like N item" (min = the least I would take)               by the one who needs it
//   offer     "I can spare N item", addressed to a teammate, answering a request   by the one who has it: a FULL offer, or a PARTIAL counteroffer of what it really has spare
//   hold      a reservation of units of that offer                                 by the taker: this is the acceptance
//   fact      trade.no (refusal, decline, cancellation), trade.gave (I handed it over), trade.got (I received it), trade.dispute (it did not reach me)
// A hold is a note of intent and never permission (the board says so). The hand-over itself is a world act, done elsewhere (an adapter, only when idle and in reach); this file only counts.
//
// Promises (the player's own ledger, brain/memory/consolidate): the moment a hold exists each side records ONE promise of its own ("give 8 glass to smeo" / "collect 8 glass from ozo"), and
// closes it with a reason: kept (both sides' own bags agree), broken (I could not or did not keep it), released (the other side cancelled, or time ran out). A hold never outlives its promise
// record: if the promise cannot be written the hold is let go. Giver's promised units come off what it may offer, so one stack is never promised twice.
//
// Verified fulfilment = three facts, each observed by its owner about its OWN bag only: the giver's bag went down (trade.gave), the taker's bag went up (trade.got), then the giver says
// "fulfil" on the board. If the giver says it gave and the taker's bag did not rise within the grace time, the taker says so (trade.dispute) and nothing is fulfilled or claimed kept.
//
// Private stays private: the board gets quantities the owner chose to offer, never the bag. Reasons are a fixed list (lines.js). Nothing here moves, digs, places or opens anything.
'use strict'
const Lines = require('./lines')

const TOPIC = 'trade', T_NO = 'trade.no', T_GAVE = 'trade.gave', T_GOT = 'trade.got', T_DISPUTE = 'trade.dispute'
const TICK_MS = 50
const FOOD = /^(?:bread|cooked_|baked_potato|apple|golden_apple|golden_carrot|carrot|potato|beetroot|melon_slice|pumpkin_pie|cookie|beef|porkchop|mutton|chicken|rabbit|cod|salmon|dried_kelp|sweet_berries|mushroom_stew)/
// what a bot never gives away in a trade, whatever it is asked: tools, weapons, armor, buckets (lava!), food (rule 4: keep a stack), and what keeps it alive
const NEVER = [/_(?:pickaxe|axe|shovel|hoe|sword|helmet|chestplate|leggings|boots)$/, /bucket/, /^(?:shield|bow|crossbow|trident|elytra|totem_of_undying|fishing_rod|shears|flint_and_steel|arrow|ender_pearl)$/, /(?:^|_)bed$/, FOOD]
const DEFAULTS = {
  enabled: true, keep: {}, never: [], maxPerTrade: 64, maxOpenOffers: 4, maxOpenAsks: 2,
  askTtl: 36000, offerTtl: 24000, holdTtl: 12000, graceTicks: 1200, reaskTicks: 6000, maxAsks: 2,
  chat: { gapMs: 8000, perHour: 12, dupMs: 10 * 60000 },
}
const ITEM = /^[a-z0-9_]{1,48}$/

const lidOf = (id) => String(id).slice(String(id).indexOf('/') + 1)
const slug = (id) => String(id).replace('/', '-')                     // ids as part of a lid: deterministic, so a retried write is the same write
const opOf = (prefix, id) => `${prefix}-${slug(id)}`.slice(0, 64)
const lid48 = (prefix, id) => `${prefix}-${slug(id)}`.slice(0, 48)
const num = (n) => Number.isSafeInteger(n) && n > 0

function normalize(st) {
  const s = st && typeof st === 'object' ? st : {}
  return { v: 1, n: { ...(s.n || {}) }, wants: { ...(s.wants || {}) }, asks: { ...(s.asks || {}) }, deals: { ...(s.deals || {}) }, history: Array.isArray(s.history) ? s.history.slice(-40) : [] }
}

function createNegotiator({ me, board, memory, bag, now = Date.now, say = () => {}, state = null, persist = () => {}, cfg = {}, log = () => {}, names = {} }) {
  const C = { ...DEFAULTS, ...cfg, chat: { ...DEFAULTS.chat, ...(cfg.chat || {}) }, keep: { ...(cfg.keep || {}) } }
  const S = normalize(state)
  const budget = Lines.createBudget({ now, ...C.chat })
  let dirty = false, busy = false
  const inflight = new Set()                  // deals whose hand-over call is running right now (never saved: after a restart nothing is in flight)
  const mark = () => { dirty = true }
  const flush = () => { if (dirty) { dirty = false; try { persist(S) } catch (e) { log('could not save the trade state: ' + e.message) } } }
  const nameOf = (w) => (typeof names === 'function' ? names(w) : names && names[w]) || Lines.cap(w)
  const never = (item) => NEVER.some(re => re.test(item)) || (C.never || []).some(x => (x instanceof RegExp ? x.test(item) : x === item))
  // Development only. Each planned pane recipe consumes six glass, in addition to
  // the normal reserve. Use the same floor for offers, rechecks and handover.
  const panes = Number.isInteger(C.devPaneBatches) && C.devPaneBatches >= 1 && C.devPaneBatches <= 10 ? C.devPaneBatches * 6 : 0
  const keepOf = (item) => Math.max(0, Number.isFinite(C.keep[item]) ? C.keep[item] : 0) + (item === 'glass' ? panes : 0)

  // One opportunity per fresh glass history. Never replace an explicit want,
  // re-open a refusal or ask to replenish a precautionary reserve.
  function paneShortage() {
    if (!panes || !C.enabled || never('glass') || Object.keys(S.wants).length || Object.values(S.asks).some(a => a.item === 'glass')) return 0
    return Math.max(0, Math.min(C.maxPerTrade, panes - (bag().glass || 0)))
  }

  // ---- speaking: a template about my own act, through the budget, through the bot's own rate-limited mouth. A held-back line changes nothing on the board.
  function speak(kind, args) {
    const text = Lines.compose(kind, { ...args, mate: nameOf(args.other) })
    if (!text) return false
    const b = budget.take(text); if (!b.ok) { log(`line held back (${b.why}): ${text}`); return false }
    try { say(text); return true } catch { return false }
  }

  // ---- the board, read once per tick
  const mates = () => { const s = board.summary(); return s && s.ok ? Object.keys(s.writers || {}).filter(w => w !== me) : [] }
  const body = (r) => (r && r.body && typeof r.body === 'object' ? r.body : {})
  function snapshot(mem) {
    const v = board.view({ includeDead: true }), hs = board.holds({ includeDead: true })
    if (!v.ok) return { ok: false, why: v.code || 'no-board' }
    if (!hs.ok) return { ok: false, why: hs.code || 'no-board' }
    const rec = new Map(v.records.map(r => [r.id, r]))
    return { ok: true, v, clock: v.clock, rec, myHolds: new Map(hs.holds.map(h => [h.id, h])), bag: bag(), mem, mates: mates(), extra: {}, acts: [] }
  }
  const recs = (ctx, f) => ctx.v.records.filter(f)
  const factsOf = (ctx, topic, owner) => recs(ctx, r => r.kind === 'fact' && r.topic === topic && r.owner === owner && r.status === 'open')
  const live = (r) => r && r.status === 'open'

  // keep my lid counters ahead of anything already on the board (a lost or older state file must not reuse a lid)
  function sync(ctx) {
    const bump = (id) => { const m = /^([a-z]+)(\d+)$/.exec(lidOf(id)); if (m) S.n[m[1]] = Math.max(S.n[m[1]] || 0, Number(m[2])) }
    for (const r of ctx.v.records) if (r.owner === me) bump(r.id)
    for (const id of ctx.myHolds.keys()) bump(id)
  }
  function withLid(prefix, make) {
    for (let i = 0; i < 4; i++) {
      const lid = prefix + (S.n[prefix] = (S.n[prefix] || 0) + 1); mark()
      const r = make(lid)
      if (r.ok || !['exists', 'op-conflict'].includes(r.code)) return { ...r, lid }
    }
    return { ok: false, code: 'exhausted', reason: 'no free id' }
  }

  // ---- own promises (the player's ledger). One open promise per (other, item, role); the text carries the numbers.
  const mem = (ctx) => ctx.mem
  function dueMs(ctx, expiresAt) { return Number.isFinite(expiresAt) ? now() + Math.max(0, expiresAt - ctx.clock) * TICK_MS : null }
  function promise(ctx, d, expiresAt) {
    const text = d.role === 'giver' ? `give ${d.units} ${Lines.nice(d.item)} to ${d.other}` : `collect ${d.units} ${Lines.nice(d.item)} from ${d.other}`
    const r = mem(ctx).promise.make({ text, to: d.other, due: dueMs(ctx, expiresAt), vis: 'private', ...(d.role === 'giver' ? { need: { item: d.item, n: d.units } } : {}) })
    return r && r.ok ? r.id : null
  }
  function closePromise(ctx, d, status, why) {
    if (!d.promise) return
    const p = mem(ctx).promise, fn = status === 'kept' ? p.keep : status === 'broken' ? p.break : p.release
    try { const r = fn(d.promise, why); if (!r || !r.ok) log(`promise ${d.promise} could not be closed: ${r && r.why}`) } catch (e) { log('promise close: ' + e.message) }
  }
  function closeDeal(ctx, d, status, why) {
    if (d.closed) return
    closePromise(ctx, d, status, why)
    d.closed = { status, why, at: ctx.clock }; d.state = status === 'kept' ? 'kept' : 'ended'; mark()
    S.history.push({ id: d.id, role: d.role, other: d.other, item: d.item, units: d.units, status, why, at: ctx.clock }); S.history = S.history.slice(-40)
    ctx.acts.push({ act: 'close', deal: d.id, status })
  }
  const open = (d) => !d.closed
  const dealsOf = (f) => Object.values(S.deals).filter(d => open(d) && (!f || f(d)))

  // ---- stock: what may still be offered. Units already promised, offered, or kept back are not spare.
  const bagOf = (ctx, item) => ctx.bag[item] || 0
  function promisedElsewhere(ctx, item) {     // open promises of the player (to Walter, to itself, ...) that name this item and are not one of this trade's own
    const own = new Set(Object.values(S.deals).filter(open).map(d => d.promise).filter(Boolean))
    let n = 0
    try { for (const p of mem(ctx).promise.list({ status: 'open' })) if (p.need && p.need.item === item && !own.has(p.id)) n += p.need.n } catch { /* no ledger view: nothing counted */ }
    return n
  }
  const reservedDeals = (item) => dealsOf(d => d.role === 'giver' && d.item === item && (d.state === 'agreed' || d.state === 'handing')).reduce((a, d) => a + Math.max(0, d.units - (d.delivered || 0)), 0)
  const unreservedOffers = (ctx, item) => recs(ctx, r => r.kind === 'offer' && r.owner === me && live(r) && r.item === item).reduce((a, r) => a + (r.available || 0), 0)
  function spare(ctx, item) {
    return Math.max(0, bagOf(ctx, item) - keepOf(item) - promisedElsewhere(ctx, item) - reservedDeals(item) - unreservedOffers(ctx, item) - (ctx.extra[item] || 0))
  }

  // ---- 1. adopt what the board says is mine but this state does not know (a lost or older state file, a crash between the board write and the save)
  function adopt(ctx) {
    for (const h of ctx.myHolds.values()) {
      if (h.status !== 'active' || S.deals[h.id]) continue
      const o = ctx.rec.get(h.target); if (!o || o.kind !== 'offer' || !live(o) || body(o).to !== me) continue
      const ask = Object.values(S.asks).find(a => a.id === body(o).re)
      const d = { id: h.id, role: 'taker', other: o.owner, item: o.item, units: h.units, offer: o.id, ask: ask ? ask.id : null, state: 'agreed', baseline: bagOf(ctx, o.item), adopted: true, at: ctx.clock }
      d.promise = promise(ctx, d, h.expiresAt)
      if (!d.promise) { board.release({ hold: h.id, op: opOf('rl', h.id) }); continue }
      S.deals[h.id] = d; mark(); ctx.acts.push({ act: 'adopt', deal: h.id })
    }
    for (const o of recs(ctx, r => r.kind === 'offer' && r.owner === me && live(r) && r.topic === TOPIC)) {
      for (const h of o.holders || []) {
        if (S.deals[h.id]) continue
        const d0 = Object.values(S.deals).find(x => open(x) && x.role === 'giver' && x.other === h.owner && x.item === o.item)
        if (d0 || !ctx.mates.includes(h.owner) || body(o).to !== h.owner) { board.revoke({ hold: h.id, op: opOf('rv', h.id) }); ctx.acts.push({ act: 'revoke', hold: h.id, why: 'not-addressed-or-busy' }); continue }
        const d = { id: h.id, role: 'giver', other: h.owner, item: o.item, units: h.units, offer: o.id, state: 'agreed', delivered: 0, at: ctx.clock }
        d.promise = promise(ctx, d, h.expiresAt)
        if (!d.promise) { board.revoke({ hold: h.id, op: opOf('rv', h.id) }); ctx.acts.push({ act: 'revoke', hold: h.id, why: 'no-promise-ledger' }); continue }
        S.deals[h.id] = d; mark(); ctx.acts.push({ act: 'agree', deal: h.id })
      }
    }
    for (const r of recs(ctx, r => r.kind === 'request' && r.owner === me && live(r) && r.topic === TOPIC)) {
      if (Object.values(S.asks).some(a => a.id === r.id)) continue
      S.asks[r.id] = { id: r.id, item: r.item, wants: r.wants, min: num(body(r).min) ? body(r).min : 1, at: ctx.clock, status: 'open', declined: {}, adopted: true }; mark()
    }
  }

  // ---- 2. every open agreement: has it ended on the board, and what do the two bags and the facts say now?
  function holdOf(ctx, d) {
    if (d.role === 'taker') { const h = ctx.myHolds.get(d.id); return { status: h ? h.status : 'missing', hold: h || null } }
    const o = ctx.rec.get(d.offer), h = o && live(o) ? (o.holders || []).find(x => x.id === d.id) : null
    return { status: h ? 'active' : 'gone', hold: h || null }
  }
  function stepDeal(ctx, d) {
    const { status, hold } = holdOf(ctx, d)
    if (d.role === 'taker') d.baseline = Math.min(d.baseline == null ? Infinity : d.baseline, bagOf(ctx, d.item))
    if (status !== 'active') return ended(ctx, d, status)
    if (d.role === 'giver') return giverStep(ctx, d)
    return takerStep(ctx, d, hold)
  }
  function ended(ctx, d, status) {
    const who = d.other
    if (d.role === 'taker' && d.state === 'got') return closeDeal(ctx, d, 'kept', `received ${d.units} ${Lines.nice(d.item)} from ${who}${status === 'fulfilled' ? '; ' + who + ' confirmed it on the board' : '; the reservation ended before ' + who + ' confirmed it on the board'}`)
    if (d.role === 'taker' && status === 'fulfilled') return closeDeal(ctx, d, 'released', `${who} marked it fulfilled before I confirmed receiving it`)
    const why = d.role === 'taker' && status === 'revoked' ? `${who} withdrew the reservation` : d.state === 'gave' || d.state === 'got' || d.state === 'disputed' ? `the reservation ended before both of us confirmed (${d.state})` : 'the reservation ended (cancelled or out of time) before the hand-over'
    closeDeal(ctx, d, 'released', why)
    if (d.role === 'giver') cleanOffer(ctx, d.offer)
  }
  function giverStep(ctx, d) {
    const dispute = factsOf(ctx, T_DISPUTE, d.other).find(f => body(f).hold === d.id)
    if (dispute && d.state !== 'disputed') { d.state = 'disputed'; mark(); ctx.acts.push({ act: 'disputed', deal: d.id }); return }
    if (d.state === 'handing' && !inflight.has(d.id)) {                                   // the bag changed while no hand-over call was running (a restart in the middle): count my own bag
      d.delivered = Math.max(d.delivered || 0, Math.max(0, (d.before || 0) - bagOf(ctx, d.item))); mark()
      if (d.delivered >= d.units) announceGave(ctx, d)
    }
    if (d.state === 'gave') {
      const got = factsOf(ctx, T_GOT, d.other).find(f => body(f).hold === d.id)
      if (!got) return
      const r = board.fulfil({ hold: d.id, op: opOf('ful', d.id) })
      if (r.ok) { closeDeal(ctx, d, 'kept', `handed over ${d.units} ${Lines.nice(d.item)}; ${d.other} confirmed receiving them`); ctx.acts.push({ act: 'fulfil', deal: d.id }); cleanOffer(ctx, d.offer) }
      else if (['not-active', 'no-such-hold'].includes(r.code)) { closeDeal(ctx, d, 'kept', `handed over ${d.units} ${Lines.nice(d.item)} and ${d.other} confirmed it, but the reservation had already run out, so the board did not count the units`); cleanOffer(ctx, d.offer) }
    }
  }
  function takerStep(ctx, d, hold) {
    if (d.state === 'agreed') {
      const gave = factsOf(ctx, T_GAVE, d.other).find(f => body(f).hold === d.id)
      if (!gave) return renewHold(ctx, d, hold)
      if (d.gaveAt == null) { d.gaveAt = ctx.clock; mark() }
      const gain = bagOf(ctx, d.item) - d.baseline
      if (gain >= d.units) {
        const r = board.fact({ lid: lid48('got', d.id), topic: T_GOT, item: d.item, body: { v: 1, hold: d.id, units: d.units }, ttl: factTtl(ctx, hold), op: opOf('gt', d.id) })
        if (r.ok || r.duplicate) { d.state = 'got'; mark(); closePromise(ctx, d, 'kept', `received ${d.units} ${Lines.nice(d.item)} from ${d.other} (my own bag went up by ${gain})`); d.promiseClosed = true; speak('got', { other: d.other, item: d.item, n: d.units }); ctx.acts.push({ act: 'got', deal: d.id }) }
      } else if (ctx.clock - d.gaveAt >= C.graceTicks) {
        const r = board.fact({ lid: lid48('dp', d.id), topic: T_DISPUTE, item: d.item, body: { v: 1, hold: d.id, claim: 'not-received' }, ttl: factTtl(ctx, hold), op: opOf('dp', d.id) })
        if (r.ok || r.duplicate) { d.state = 'disputed'; mark(); speak('dispute', { other: d.other, item: d.item }); ctx.acts.push({ act: 'dispute', deal: d.id }) }
      }
    }
  }
  const factTtl = (ctx, hold) => Math.max(20, Math.min(480000, hold ? Math.max(C.graceTicks * 2, hold.expiresAt - ctx.clock + 600) : 12000))
  function renewHold(ctx, d, hold) {
    if (!hold || hold.expiresAt - ctx.clock > C.holdTtl / 4) return
    const r = board.renew({ hold: d.id, ttl: C.holdTtl, op: opOf('rn', d.id) + '-' + (hold.renewals + 1) })
    if (r.ok) ctx.acts.push({ act: 'renew', hold: d.id })
  }
  function announceGave(ctx, d) {
    const r = board.fact({ lid: lid48('gave', d.id), topic: T_GAVE, item: d.item, body: { v: 1, hold: d.id, units: d.units, to: d.other }, ttl: 36000, op: opOf('gv', d.id) })
    if (r.ok || r.duplicate) { d.state = 'gave'; mark(); speak('gave', { other: d.other, item: d.item, n: d.units }); ctx.acts.push({ act: 'gave', deal: d.id }) }
  }

  // ---- 3. stock changed (a restart, a death, crafting): never keep a promise I can no longer back. Newest agreements are let go first, with an honest reason.
  function stock(ctx) {
    // A project site is an offer too, but it can never appear in a bag.
    const mine = recs(ctx, r => r.kind === 'offer' && r.topic === TOPIC && r.owner === me && live(r))
    const items = new Set([...dealsOf(d => d.role === 'giver').map(d => d.item), ...mine.map(r => r.item)])
    for (const item of items) {
      let free = bagOf(ctx, item) - keepOf(item) - promisedElsewhere(ctx, item) - reservedDeals(item)
      const agreed = dealsOf(d => d.role === 'giver' && d.item === item && d.state === 'agreed').sort((a, b) => (b.at || 0) - (a.at || 0))
      for (const d of agreed) {
        if (free >= 0) break
        const r = board.revoke({ hold: d.id, op: opOf('rv', d.id) })
        if (!r.ok) continue
        closeDeal(ctx, d, 'broken', 'my stock changed and I could no longer give that many'); free += d.units
        const oo = ctx.rec.get(d.offer); if (oo) { oo.available = (oo.available || 0) + d.units; oo.reserved = Math.max(0, (oo.reserved || 0) - d.units); oo.holders = (oo.holders || []).filter(h => h.id !== d.id) }
        board.fact({ lid: lid48('no', d.id), topic: T_NO, item, body: { v: 1, to: d.other, re: d.id, why: 'changed' }, op: opOf('no', d.id) })
        speak('cancel', { other: d.other, item, why: 'changed' }); ctx.acts.push({ act: 'revoke', deal: d.id, why: 'changed' })
      }
      let rem = Math.max(0, free)
      const offers = mine.filter(r => r.item === item).sort((a, b) => a.createdAt - b.createdAt)
      for (const o of offers) {
        const keepAvail = Math.min(o.available || 0, rem); rem -= keepAvail
        if (keepAvail >= (o.available || 0)) continue
        if (keepAvail === 0 && (o.reserved || 0) === 0) { board.retract({ id: o.id, op: opOf('rt', o.id) }); ctx.acts.push({ act: 'retract', offer: o.id, why: 'changed' }) }
        else { const q = (o.consumed || 0) + (o.reserved || 0) + keepAvail; if (q >= 1) board.adjust({ id: o.id, quantity: q, op: opOf('ad', o.id) + '-' + q }) }
        o.available = keepAvail
      }
    }
  }
  function cleanOffer(ctx, offerId) {             // a leftover offer of mine whose request is over and which nobody holds
    const o = ctx.rec.get(offerId); if (!o || o.owner !== me || !live(o) || (o.holders || []).length) return
    const re = body(o).re, rq = re && ctx.rec.get(re)
    if (re && (!rq || !live(rq))) board.retract({ id: o.id, op: opOf('rt', o.id) })
  }

  // ---- 4. someone asked me: a full offer, a partial counteroffer from what is really spare, or a refusal
  function answerRequests(ctx) {
    for (const r of recs(ctx, r => r.kind === 'request' && r.owner !== me && ctx.mates.includes(r.owner) && live(r) && r.topic === TOPIC)) {
      if (recs(ctx, x => x.owner === me && ((x.kind === 'offer' && body(x).re === r.id) || (x.kind === 'fact' && x.topic === T_NO && body(x).re === r.id))).length) continue     // answered once, whatever the answer was
      const item = r.item, asked = Math.min(num(r.wants) ? r.wants : 1, C.maxPerTrade)
      const refuse = (why) => { const w = board.fact({ lid: lid48('no', r.id), topic: T_NO, item, body: { v: 1, to: r.owner, re: r.id, why }, op: opOf('no', r.id) }); if (w.ok) { if (bagOf(ctx, item) > 0) speak('refuse', { other: r.owner, item, why }); ctx.acts.push({ act: 'refuse', request: r.id, why }) } }   // a bot with none of it says no on the board only: a line about nothing is noise
      if (!C.enabled || !ITEM.test(item) || never(item) || (C.decide && C.decide({ request: r, item, asked }) === false)) { refuse('declined'); continue }
      if (dealsOf(d => d.role === 'giver' && d.other === r.owner && d.item === item).length) { refuse('busy'); continue }
      if (recs(ctx, x => x.kind === 'offer' && x.owner === me && live(x) && x.topic === TOPIC).length >= C.maxOpenOffers) continue
      const sp = spare(ctx, item), qty = Math.min(asked, sp)
      if (qty < 1) { refuse('unavailable'); continue }
      const ttl = Math.min(C.offerTtl, Math.max(0, r.expiresAt - ctx.clock)); if (ttl < 20) continue
      const partial = qty < asked
      const w = withLid('of', (lid) => board.offer({ lid, item, quantity: qty, topic: TOPIC, body: { v: 1, to: r.owner, re: r.id, partial }, ttl, op: 'of-' + lid }))
      if (!w.ok) { log(`offer refused: ${w.code}`); continue }
      ctx.extra[item] = (ctx.extra[item] || 0) + qty
      speak(partial ? 'offerPartial' : 'offerFull', { other: r.owner, item, n: qty, wants: asked }); ctx.acts.push({ act: 'offer', request: r.id, offer: w.id, quantity: qty, partial })
    }
  }

  // ---- 5. someone answered me: accept what covers my minimum (a hold on the offer), turn down what does not
  const takenBy = (ask) => Object.values(S.deals).filter(d => d.role === 'taker' && d.ask === ask.id && (open(d) || (d.closed && d.closed.status === 'kept'))).reduce((a, d) => a + d.units, 0)
  function answerOffers(ctx) {
    for (const ask of Object.values(S.asks)) {
      if (ask.status !== 'open') continue
      const rq = ctx.rec.get(ask.id)
      if (!rq || !live(rq)) { ask.status = rq && rq.status === 'closed' ? 'filled' : 'expired'; mark(); continue }
      const rem = ask.wants - takenBy(ask)
      if (rem <= 0) continue
      for (const o of recs(ctx, r => r.kind === 'offer' && ctx.mates.includes(r.owner) && live(r) && r.topic === TOPIC && body(r).to === me && body(r).re === ask.id && (r.available || 0) > 0)) {
        if (ask.declined[o.id]) continue
        if (dealsOf(d => d.role === 'taker' && d.other === o.owner && d.item === ask.item).length) continue
        const left = ask.wants - takenBy(ask); if (left <= 0) break
        const units = Math.min(o.available, left), need = Math.min(ask.min, left)
        if (units < need) {
          const w = board.fact({ lid: lid48('no', o.id), topic: T_NO, item: ask.item, body: { v: 1, to: o.owner, re: o.id, why: 'too-little' }, op: opOf('no', o.id) })
          ask.declined[o.id] = true; if (w.ok) { speak('declinePartial', { other: o.owner, item: ask.item, n: units }); ctx.acts.push({ act: 'decline', offer: o.id, units, need }) }
          continue
        }
        const w = withLid('ac', (lid) => board.hold({ target: o.id, lid, units, ttl: C.holdTtl, op: 'ac-' + lid }))
        if (!w.ok) { log(`reservation refused: ${w.code}`); continue }
        const holdId = `${me}/${w.lid}`
        const d = { id: holdId, role: 'taker', other: o.owner, item: ask.item, units, offer: o.id, ask: ask.id, state: 'agreed', baseline: bagOf(ctx, ask.item), at: ctx.clock }
        d.promise = promise(ctx, d, w.expiresAt)
        if (!d.promise) { board.release({ hold: holdId, op: opOf('rl', holdId) }); log('no promise ledger: the reservation was let go'); continue }
        S.deals[holdId] = d; mark(); speak('accept', { other: o.owner, item: ask.item, n: units }); ctx.acts.push({ act: 'accept', offer: o.id, hold: holdId, units })
      }
    }
    for (const ask of Object.values(S.asks)) if (ask.status === 'open' && ask.wants - takenBy(ask) <= 0 && !dealsOf(d => d.ask === ask.id).length) { ask.status = 'filled'; mark(); const rq = ctx.rec.get(ask.id); if (rq && live(rq)) board.retract({ id: ask.id, op: opOf('rt', ask.id) }); delete S.wants[ask.item] }
  }
  // what my refusals and the answers to my requests did: a refusal from every mate closes the ask for now
  function refusals(ctx) {
    for (const ask of Object.values(S.asks)) {
      if (ask.status !== 'open' || takenBy(ask) > 0 || dealsOf(d => d.ask === ask.id).length) continue
      const live1 = recs(ctx, r => r.kind === 'offer' && live(r) && body(r).re === ask.id && body(r).to === me && (r.available || 0) > 0 && !ask.declined[r.id])
      if (live1.length) continue
      const mine = new Set([ask.id, ...Object.values(S.deals).filter(d => d.ask === ask.id).map(d => d.id)])      // a no about the request, or about an agreement made for it (a teammate that called it off)
      const said = ctx.mates.filter(m => factsOf(ctx, T_NO, m).some(f => mine.has(body(f).re) && body(f).to === me))
      if (said.length && said.length >= ctx.mates.length) { ask.status = 'refused'; ask.refusedBy = said; mark(); const w = S.wants[ask.item]; if (w) { w.attempts = (w.attempts || 0) + 1; w.nextAt = ctx.clock + C.reaskTicks } const rq = ctx.rec.get(ask.id); if (rq && live(rq)) board.retract({ id: ask.id, op: opOf('rt', ask.id) }); ctx.acts.push({ act: 'refused', ask: ask.id, mates: said }) }
      else if (Object.keys(ask.declined).length) { ask.status = 'declined'; mark(); const w = S.wants[ask.item]; if (w) { w.attempts = (w.attempts || 0) + 1; w.nextAt = ctx.clock + C.reaskTicks } const rq = ctx.rec.get(ask.id); if (rq && live(rq)) board.retract({ id: ask.id, op: opOf('rt', ask.id) }); ctx.acts.push({ act: 'declined-all', ask: ask.id }) }
    }
    // a leftover offer of mine whose request ended and which nobody holds, and an offer a teammate turned down
    for (const o of recs(ctx, r => r.kind === 'offer' && r.owner === me && live(r) && r.topic === TOPIC && !(r.holders || []).length)) {
      const no = ctx.mates.some(m => factsOf(ctx, T_NO, m).some(f => body(f).re === o.id))
      if (no) { board.retract({ id: o.id, op: opOf('rt', o.id) }); ctx.acts.push({ act: 'retract', offer: o.id, why: 'turned down' }) } else cleanOffer(ctx, o.id)
    }
  }

  // ---- the tick
  function tick() {
    if (busy) return { ok: false, why: 'busy' }
    busy = true
    try {
      if (!C.enabled) return { ok: false, why: 'off' }
      const m = typeof memory === 'function' ? memory() : memory
      if (!m || !m.promise) return { ok: false, why: 'no-memory' }              // no ledger, no agreements: a promise that cannot be written is not made
      const ctx = snapshot(m); if (!ctx.ok) return ctx
      sync(ctx)
      adopt(ctx)
      for (const d of dealsOf()) { try { stepDeal(ctx, d) } catch (e) { log(`deal ${d.id}: ${e.message}`) } }
      stock(ctx)
      refusals(ctx)
      answerRequests(ctx)
      answerOffers(ctx)
      prune()
      return { ok: true, acts: ctx.acts, clock: ctx.clock }
    } finally { busy = false; flush() }
  }
  function prune() { const closed = Object.values(S.deals).filter(d => d.closed).sort((a, b) => a.closed.at - b.closed.at); for (const d of closed.slice(0, Math.max(0, closed.length - 20))) { delete S.deals[d.id]; mark() } }

  // ---- what I want (a need registered by the player, Walter's chat or another module) and asking for it
  function want(item, n, o = {}) {
    if (!ITEM.test(String(item)) || !num(n) || n > C.maxPerTrade) return { ok: false, code: 'invalid', reason: `a want is an item id and a number from 1 to ${C.maxPerTrade}` }
    const min = o.min == null ? 1 : o.min; if (!num(min) || min > n) return { ok: false, code: 'invalid', reason: 'min is a whole number up to n' }
    S.wants[item] = { item, n, min, why: o.why ? String(o.why).slice(0, 60) : null, attempts: 0, nextAt: 0 }; mark(); flush()
    return { ok: true }
  }
  function ask(o = {}) {                         // publish a request for a registered want: one at a time, spaced out, never to nobody
    if (!C.enabled) return { ok: false, why: 'off' }
    const m = typeof memory === 'function' ? memory() : memory; if (!m || !m.promise) return { ok: false, why: 'no-memory' }
    const ctx = snapshot(m); if (!ctx.ok) return ctx
    sync(ctx)
    if (!ctx.mates.length) return { ok: false, why: 'no-teammate' }
    const openAsks = Object.values(S.asks).filter(a => a.status === 'open')
    if (openAsks.length >= C.maxOpenAsks) return { ok: false, why: 'too-many-asks' }
    const shortage = o.pilot && paneShortage()
    const w = shortage ? { item: 'glass', n: shortage, min: 1 } :
      (o.item ? [S.wants[o.item]] : Object.values(S.wants)).find(x => x && (o.force || (ctx.clock >= (x.nextAt || 0) && (x.attempts || 0) < C.maxAsks)) && !openAsks.some(a => a.item === x.item) && takenOf(x.item) < x.n)
    if (!w) return { ok: false, why: 'nothing-to-ask' }
    const left = w.n - takenOf(w.item)
    const r = withLid('rq', (lid) => board.request({ lid, item: w.item, quantity: left, topic: TOPIC, body: { v: 1, min: Math.min(w.min, left), ...(w.why ? { why: w.why } : {}) }, ttl: C.askTtl, op: 'rq-' + lid }))
    if (!r.ok) return { ok: false, why: r.code, reason: r.reason }
    const id = `${me}/${r.lid}`
    S.asks[id] = { id, item: w.item, wants: left, min: Math.min(w.min, left), at: ctx.clock, status: 'open', declined: {} }; mark()
    speak('ask', { other: ctx.mates[0], item: w.item, n: left }); flush()
    return { ok: true, request: id, item: w.item, quantity: left }
  }
  const takenOf = (item) => Object.values(S.deals).filter(d => d.role === 'taker' && d.item === item && (open(d) || (d.closed && d.closed.status === 'kept'))).reduce((a, d) => a + d.units, 0)

  // a voluntary offer with no request behind it ("I have spare glass"): only what is really spare
  function offerTo(mate, item, n) {
    if (!C.enabled) return { ok: false, why: 'off' }
    const m = typeof memory === 'function' ? memory() : memory; if (!m || !m.promise) return { ok: false, why: 'no-memory' }
    const ctx = snapshot(m); if (!ctx.ok) return ctx
    sync(ctx)
    if (!ctx.mates.includes(mate)) return { ok: false, why: 'unknown-teammate' }
    if (!ITEM.test(String(item)) || !num(n)) return { ok: false, why: 'invalid' }
    if (never(item)) return { ok: false, why: 'never-traded' }
    if (recs(ctx, x => x.kind === 'offer' && x.owner === me && live(x) && x.topic === TOPIC).length >= C.maxOpenOffers) return { ok: false, why: 'too-many-offers' }
    const sp = spare(ctx, item), qty = Math.min(n, sp, C.maxPerTrade); if (qty < 1) return { ok: false, why: 'nothing-spare' }
    const w = withLid('of', (lid) => board.offer({ lid, item, quantity: qty, topic: TOPIC, body: { v: 1, to: mate, re: null, partial: qty < n }, ttl: C.offerTtl, op: 'of-' + lid }))
    if (!w.ok) return { ok: false, why: w.code, reason: w.reason }
    speak('offerFree', { other: mate, item, n: qty }); flush()
    return { ok: true, offer: w.id, quantity: qty, partial: qty < n }
  }

  // ---- cancelling my side: only while nothing has been handed over. After that: confirm it, or say it did not arrive.
  function cancel(o = {}) {
    const m = typeof memory === 'function' ? memory() : memory; if (!m || !m.promise) return { ok: false, why: 'no-memory' }
    const ctx = snapshot(m); if (!ctx.ok) return ctx
    sync(ctx)
    const out = { cancelled: [], kept: [] }
    for (const d of dealsOf(x => !o.ref || o.ref === 'all' || x.id === o.ref)) {
      if (d.state !== 'agreed') { out.kept.push({ id: d.id, state: d.state }); continue }
      const r = d.role === 'giver' ? board.revoke({ hold: d.id, op: opOf('rv', d.id) }) : board.release({ hold: d.id, op: opOf('rl', d.id) })
      if (!r.ok) { out.kept.push({ id: d.id, why: r.code }); continue }
      closeDeal(ctx, d, 'broken', o.why || 'I called it off'); out.cancelled.push(d.id)
      if (d.role === 'giver') { const oo = ctx.rec.get(d.offer); if (oo && live(oo) && (oo.holders || []).every(h => h.id === d.id)) board.retract({ id: oo.id, op: opOf('rt', oo.id) }) }   // called off: the offer goes too, or the taker would simply take it again
      board.fact({ lid: lid48('no', d.id), topic: T_NO, item: d.item, body: { v: 1, to: d.other, re: d.id, why: 'cancelled' }, op: opOf('no', d.id) })
      speak('cancel', { other: d.other, item: d.item, why: 'cancelled' })
    }
    for (const a of Object.values(S.asks)) if (a.status === 'open' && (!o.ref || o.ref === 'all' || o.ref === a.id) && !dealsOf(d => d.ask === a.id).length) { board.retract({ id: a.id, op: opOf('rt', a.id) }); a.status = 'withdrawn'; delete S.wants[a.item]; out.cancelled.push(a.id); mark() }
    if (!o.ref || o.ref === 'all') for (const w of Object.keys(S.wants)) { delete S.wants[w]; mark() }
    for (const r of recs(ctx, r => r.kind === 'offer' && r.owner === me && live(r) && r.topic === TOPIC && !(r.holders || []).length && (!o.ref || o.ref === 'all' || o.ref === r.id))) { board.retract({ id: r.id, op: opOf('rt', r.id) }); out.cancelled.push(r.id) }
    flush(); return { ok: true, ...out }
  }

  // ---- the hand-over: an adapter does the world act (when idle and in reach); this counts what left MY bag. { canGive({to,item,units}), give({to,item,units}) }
  async function handover(adapter) {
    if (inflight.size) return { ok: false, why: 'handover-in-progress' }
    const m = typeof memory === 'function' ? memory() : memory; if (!m || !m.promise) return { ok: false, why: 'no-memory' }
    const t0 = tick(); if (!t0.ok) return t0
    const d = dealsOf(x => x.role === 'giver' && (x.state === 'agreed' || x.state === 'handing')).sort((a, b) => (a.at || 0) - (b.at || 0))[0]
    if (!d) return { ok: false, why: 'nothing-to-hand-over' }
    const left = d.units - (d.delivered || 0)
    const b0 = bag()[d.item] || 0
    if (b0 - keepOf(d.item) < left) return { ok: false, why: 'stock', deal: d.id }                 // the next tick's stock check lets the agreement go honestly
    const can = adapter.canGive({ to: d.other, item: d.item, units: left }); if (!can || !can.ok) return { ok: false, why: (can && can.reason) || 'not-in-reach', deal: d.id }
    d.state = 'handing'; d.before = b0 + (d.delivered || 0); inflight.add(d.id); mark(); flush()
    let res = null
    try { res = await adapter.give({ to: d.other, item: d.item, units: left }) } catch (e) { log('hand-over failed: ' + e.message) } finally { inflight.delete(d.id) }
    const after = bag()[d.item] || 0
    d.delivered = Math.max(d.delivered || 0, Math.max(0, d.before - after)); mark()
    if (d.delivered >= d.units) { const c = snapshot(m); if (c.ok) { announceGave(c, d); flush(); return { ok: d.state === 'gave', deal: d.id, delivered: d.delivered, state: d.state } } }
    flush(); return { ok: false, why: 'not-all-left-my-bag', deal: d.id, delivered: d.delivered, adapterOk: !!(res && res.ok) }
  }
  const nextHandover = () => { const d = dealsOf(x => x.role === 'giver' && (x.state === 'agreed' || x.state === 'handing')).sort((a, b) => (a.at || 0) - (b.at || 0))[0]; return d ? { id: d.id, to: d.other, item: d.item, units: d.units - (d.delivered || 0) } : null }
  const hasHandover = () => dealsOf(x => x.role === 'giver' && (x.state === 'agreed' || x.state === 'handing')).length > 0
  const hasWantToAsk = () => Object.values(S.wants).some(w => takenOf(w.item) < w.n && (w.attempts || 0) < C.maxAsks && !Object.values(S.asks).some(a => a.status === 'open' && a.item === w.item))

  function status() {
    return {
      enabled: C.enabled, me,
      wants: Object.values(S.wants).map(w => ({ ...w })),
      asks: Object.values(S.asks).filter(a => a.status === 'open').map(a => ({ id: a.id, item: a.item, wants: a.wants, min: a.min })),
      deals: dealsOf().map(d => ({ id: d.id, role: d.role, other: d.other, item: d.item, units: d.units, state: d.state, promise: d.promise })),
      history: S.history.slice(-10), chat: budget.stats(),
    }
  }
  const summaryLines = () => {
    const s = status(), out = []
    for (const d of s.deals) out.push(d.role === 'giver' ? `giving ${d.units} ${Lines.nice(d.item)} to ${nameOf(d.other)} (${d.state})` : `taking ${d.units} ${Lines.nice(d.item)} from ${nameOf(d.other)} (${d.state})`)
    for (const a of s.asks) out.push(`asked for ${a.wants} ${Lines.nice(a.item)}`)
    return out.length ? out : ['no trades open']
  }

  return { tick, want, ask, offerTo, cancel, handover, status, summaryLines, hasHandover, nextHandover, hasWantToAsk, paneShortage, state: S, budget, never, spare: (item) => { const m = typeof memory === 'function' ? memory() : memory; if (!m) return 0; const ctx = snapshot(m); return ctx.ok ? spare(ctx, item) : 0 }, TOPICS: { TOPIC, T_NO, T_GAVE, T_GOT, T_DISPUTE } }
}

module.exports = { createNegotiator, DEFAULTS, NEVER, FOOD, TOPIC, T_NO, T_GAVE, T_GOT, T_DISPUTE }
