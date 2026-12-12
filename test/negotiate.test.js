// brain/negotiate (issue #463, roadmap #439 R4): two independent agents trade through ONE real board, each keeping its own promises in its own memory.
// Every scenario runs the real board journal and lock, the real experience memory (one folder per agent), the real negotiator and a fake bag per agent. The only fakes are the bags, the clock and the
// physical hand-over (a test adapter that moves the numbers between two bags, or loses them). No Minecraft server, no network, no live data.
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const H = require('./negotiate.helpers')
const Lines = require('../brain/negotiate/lines')

const pair = (o = {}) => {
  const world = H.createWorld({ writers: o.writers })
  const ozo = H.createAgent(world, 'ozo', { bag: { glass: 17, bread: 40, diamond_pickaxe: 1, oak_log: 30 }, cfg: o.ozoCfg || {} })
  const smeo = H.createAgent(world, 'smeo', { bag: { sand: 5 }, cfg: o.smeoCfg || {} })
  return { world, ozo, smeo }
}
const mover = (from, to, { lose = false } = {}) => ({ canGive: () => ({ ok: true }), give: async ({ item, units }) => { from.bag[item] -= units; if (!lose) to.bag[item] = (to.bag[item] || 0) + units; return { ok: true } } })
const journal = (world) => fs.readFileSync(require('path').join(world.boardDir, 'board.jsonl'), 'utf8')
const acts = (log, act) => log.filter(a => a.act === act)
// Ozo has glass for itself: 9 are promised to Walter in its own ledger, so only 8 of its 17 are spare. Smeo is short of glass: it wants 20 and would take 5.
function partialSetup() {
  const f = pair()
  f.ozo.memory.promise.make({ text: 'bring Walter glass for the greenhouse', to: 'walter', need: { item: 'glass', n: 9 } })
  assert.strictEqual(f.smeo.engine.want('glass', 20, { min: 5, why: 'greenhouse' }).ok, true)
  return f
}

test('a partial glass counteroffer is computed from what is really spare: bag minus its own promise, never the whole bag', () => {
  const { world, ozo, smeo } = partialSetup()
  assert.strictEqual(ozo.engine.spare('glass'), 8, '17 in the bag, 9 promised to Walter: 8 can be offered')
  const asked = smeo.engine.ask(); assert.strictEqual(asked.ok, true); assert.strictEqual(asked.quantity, 20)
  const log = H.settle(world)
  const offer = acts(log, 'offer')[0]
  assert.ok(offer && offer.by === 'ozo', 'Ozo answered with an offer'); assert.strictEqual(offer.quantity, 8); assert.strictEqual(offer.partial, true)
  const rec = H.records(smeo).find(r => r.kind === 'offer')
  assert.strictEqual(rec.quantity, 8); assert.strictEqual(rec.owner, 'ozo'); assert.deepStrictEqual({ to: rec.body.to, re: rec.body.re, partial: rec.body.partial }, { to: 'smeo', re: 'smeo/rq1', partial: true })
  assert.strictEqual(acts(log, 'accept')[0].units, 8, 'Smeo took the 8: more than its minimum of 5')
  // both sides recorded their own promise, in their own memory
  const g = ozo.promises({ status: 'open' }).filter(p => p.to === 'smeo'), t = smeo.promises({ status: 'open' })
  assert.strictEqual(g.length, 1); assert.match(g[0].text, /give 8 glass to smeo/); assert.deepStrictEqual(g[0].need, { item: 'glass', n: 8 })
  assert.strictEqual(t.length, 1); assert.match(t[0].text, /collect 8 glass from ozo/); assert.strictEqual(t[0].to, 'ozo')
  assert.strictEqual(smeo.promises({ to: 'smeo' }).length, 0, 'a promise lives only in the ledger of the one who made it')
  assert.ok(ozo.promises({ status: 'open' }).some(p => p.to === 'walter'), 'Ozo kept its own earlier commitment to Walter')
  assert.strictEqual(ozo.engine.spare('glass'), 0, 'everything spare is now spoken for')
})

test('a fulfilled trade: hand-over, then the giver\'s bag went down AND the taker\'s bag went up, then fulfil on the board and both promises kept', async () => {
  const { world, ozo, smeo } = partialSetup()
  smeo.engine.ask(); H.settle(world)
  assert.strictEqual((await ozo.engine.handover(mover(ozo, smeo))).state, 'gave')
  assert.strictEqual(ozo.bag.glass, 9); assert.strictEqual(smeo.bag.glass, 8)
  assert.strictEqual(ozo.promises({ status: 'open' }).filter(p => p.to === 'smeo').length, 1, 'not kept just because the giver says so')
  const log = H.settle(world)
  assert.deepStrictEqual(acts(log, 'got').map(a => a.by), ['smeo']); assert.deepStrictEqual(acts(log, 'fulfil').map(a => a.by), ['ozo'], 'only the offer\'s owner fulfils, and only after the taker confirmed')
  assert.strictEqual(ozo.promises({ to: 'smeo' })[0].status, 'kept'); assert.strictEqual(smeo.promises({ to: 'ozo' })[0].status, 'kept')
  assert.match(smeo.promises({ to: 'ozo' })[0].why, /received 8 glass from ozo \(my own bag went up by 8\)/); assert.match(ozo.promises({ to: 'smeo' })[0].why, /handed over 8 glass; smeo confirmed receiving them/)
  const offer = H.records(ozo).find(r => r.kind === 'offer')
  assert.strictEqual(offer.consumed, 8); assert.strictEqual(offer.status, 'closed')
  const b = H.board(world); assert.strictEqual(b.ok, true, 'the journal verifies'); assert.strictEqual(b.ignored, 0)
  assert.strictEqual(smeo.engine.state.wants.glass.n, 20, 'the rest of the want is still Smeo\'s own business'); assert.strictEqual(smeo.bot._board.permission().granted, false)
  // nothing is promised twice or left hanging
  assert.deepStrictEqual(ozo.engine.status().deals, []); assert.deepStrictEqual(smeo.engine.status().deals, [])
})

test('a disagreement: Smeo wants all 20 or nothing, Ozo can only spare 8; Smeo says no, Ozo takes the offer back, nobody promises anything', () => {
  const { world, ozo, smeo } = partialSetup()
  assert.strictEqual(smeo.engine.want('glass', 20, { min: 20 }).ok, true, 'all or nothing')
  smeo.engine.ask(); const log = H.settle(world)
  assert.strictEqual(acts(log, 'offer')[0].quantity, 8); assert.strictEqual(acts(log, 'decline')[0].by, 'smeo'); assert.strictEqual(acts(log, 'decline')[0].need, 20)
  const facts = H.records(ozo, { kind: 'fact' }).filter(r => r.topic === 'trade.no'); assert.strictEqual(facts.length, 1)
  assert.deepStrictEqual({ owner: facts[0].owner, why: facts[0].body.why, to: facts[0].body.to }, { owner: 'smeo', why: 'too-little', to: 'ozo' }, 'the refusal is Smeo\'s own record')
  assert.strictEqual(H.records(ozo, { kind: 'offer' })[0].status, 'retracted', 'Ozo took its offer back: nothing is left reserved')
  assert.deepStrictEqual(ozo.promises({ status: 'open' }).map(p => p.to), ['walter'], 'no promise to Smeo was ever made')
  assert.deepStrictEqual(smeo.promises({}), [])
  assert.strictEqual(smeo.engine.state.asks['smeo/rq1'].status, 'declined'); assert.strictEqual(smeo.engine.state.wants.glass.attempts, 1)
  assert.strictEqual(ozo.engine.spare('glass'), 8, 'the 8 are spare again')
  const again = H.settle(world); assert.deepStrictEqual(again, [], 'it does not keep re-asking, re-offering or re-refusing')
  // a refusal can also come first: Ozo never gives away food, tools or buckets, and says why in fixed words
  smeo.engine.want('bread', 4); smeo.engine.ask({ item: 'bread', force: true }); H.settle(world)
  const no = H.records(ozo, { kind: 'fact' }).filter(r => r.owner === 'ozo' && r.topic === 'trade.no')
  assert.deepStrictEqual(no.map(r => r.body.why), ['declined'])
  assert.strictEqual(ozo.bag.bread, 40, 'refusing moved nothing')
})

test('nobody is promised the same glass twice: two takers want the same 8 spare glass, the first answered gets it, the second hears no, and a stray reservation on someone else\'s offer is revoked', () => {
  const world = H.createWorld({ writers: ['ozo', 'smeo', 'pip'] })
  const ozo = H.createAgent(world, 'ozo', { bag: { glass: 17 } }), smeo = H.createAgent(world, 'smeo', { bag: {} }), pip = H.createAgent(world, 'pip', { bag: {} })
  ozo.memory.promise.make({ text: 'bring Walter glass for the greenhouse', to: 'walter', need: { item: 'glass', n: 9 } })
  smeo.engine.want('glass', 8, { min: 1 }); pip.engine.want('glass', 8, { min: 1 })
  smeo.engine.ask(); pip.engine.ask()
  const log = H.settle(world, 8, ['ozo', 'smeo', 'pip'])
  assert.strictEqual(acts(log, 'offer').length, 1, 'one offer for the 8 that are spare'); assert.strictEqual(acts(log, 'offer')[0].quantity, 8)
  const refusals = acts(log, 'refuse').filter(a => a.by === 'ozo'); assert.strictEqual(refusals.length, 1); assert.strictEqual(refusals[0].why, 'unavailable')
  assert.deepStrictEqual(H.lines(world).filter(l => l.by !== 'ozo' && /can't spare any/.test(l.text)), [], 'the two with empty bags say no on the board only, not in chat')
  assert.strictEqual(ozo.promises({ status: 'open' }).filter(p => p.to !== 'walter').length, 1, 'one promise of 8, never two')
  // the loser of the race holds the winner's offer anyway (the board allows a note of intent); the owner, who made a promise to someone else, revokes it
  const offer = H.records(ozo, { kind: 'offer' }).find(r => r.status === 'open'), winner = offer.body.to, loser = winner === 'smeo' ? pip : smeo
  const stray = loser.bot._board.hold({ target: offer.id, lid: 'stray1', units: 1, op: 'stray1' }); assert.ok(stray.ok || stray.code === 'insufficient')
  H.settle(world, 6, ['ozo', 'smeo', 'pip'])
  assert.ok(!(loser.bot._board.holds({ includeDead: true }).holds.some(h => h.target === offer.id && h.status === 'active')), 'no active reservation for the wrong taker')
  assert.strictEqual(ozo.promises({ status: 'open' }).filter(p => p.to !== 'walter').length, 1)
  assert.strictEqual(H.board(world).ok, true)
})

test('cancelling: a taker who calls it off before the hand-over breaks its own promise honestly; the giver releases its side and the units are spare again', () => {
  const { world, ozo, smeo } = partialSetup()
  smeo.engine.ask(); H.settle(world)
  const r = smeo.engine.cancel({ ref: 'all', why: 'I found sand to melt myself' }); assert.strictEqual(r.ok, true); assert.strictEqual(r.cancelled.length >= 1, true)
  assert.strictEqual(smeo.promises({ to: 'ozo' })[0].status, 'broken'); assert.match(smeo.promises({ to: 'ozo' })[0].why, /found sand/)
  H.settle(world)
  const gp = ozo.promises({ to: 'smeo' })[0]; assert.strictEqual(gp.status, 'released'); assert.match(gp.why, /reservation ended/)
  assert.strictEqual(ozo.engine.spare('glass'), 8); assert.strictEqual(H.board(world).ok, true)
  // the giver can cancel too, and the taker's promise is then released, not broken
  const f = partialSetup(); f.smeo.engine.ask(); H.settle(f.world)
  f.ozo.engine.cancel({ ref: 'all', why: 'Walter needs it' }); H.settle(f.world)
  assert.strictEqual(f.ozo.promises({ to: 'smeo' })[0].status, 'broken'); assert.strictEqual(f.smeo.promises({ to: 'ozo' })[0].status, 'released'); assert.match(f.smeo.promises({ to: 'ozo' })[0].why, /withdrew/)
})

test('after the hand-over nothing can be cancelled: the giver cannot take it back, only confirm or dispute', async () => {
  const { world, ozo, smeo } = partialSetup()
  smeo.engine.ask(); H.settle(world); await ozo.engine.handover(mover(ozo, smeo))
  const r = ozo.engine.cancel({ ref: 'all' }); assert.strictEqual(r.cancelled.length, 0); assert.ok(r.kept.some(k => k.state === 'gave'))
  assert.strictEqual(ozo.promises({ to: 'smeo' })[0].status, 'open')
})

test('a hand-over that never arrives: the taker disputes after the grace time, nothing is fulfilled or called kept, and both promises end honestly when the reservation runs out', async () => {
  const { world, ozo, smeo } = partialSetup()
  smeo.engine.ask(); H.settle(world)
  assert.strictEqual((await ozo.engine.handover(mover(ozo, smeo, { lose: true }))).state, 'gave', 'the giver\'s own bag really went down')
  world.advance(100); H.settle(world, 2); assert.strictEqual(ozo.promises({ to: 'smeo' })[0].status, 'open', 'still within the grace time')
  world.advance(1300); const log = H.settle(world)
  assert.deepStrictEqual(acts(log, 'dispute').map(a => a.by), ['smeo']); assert.ok(acts(log, 'disputed').some(a => a.by === 'ozo'))
  assert.strictEqual(acts(log, 'fulfil').length, 0); assert.strictEqual(ozo.promises({ to: 'smeo' })[0].status, 'open'); assert.strictEqual(smeo.promises({ to: 'ozo' })[0].status, 'open')
  assert.strictEqual(H.records(ozo, { kind: 'offer' })[0].consumed, 0, 'the board did not count a transfer nobody confirmed')
  world.advance(13000); H.settle(world)
  for (const [a, w] of [[ozo, 'smeo'], [smeo, 'ozo']]) { const p = a.promises({ to: w })[0]; assert.strictEqual(p.status, 'released'); assert.match(p.why, /ended before both of us confirmed/) }
})

test('a changed inventory after a reconnect: the giver\'s stock fell below its promise, so it lets go honestly and counteroffers what it really has; no double promise', () => {
  const f = partialSetup(); const { world, smeo } = f
  smeo.engine.ask(); H.settle(world)
  assert.strictEqual(f.ozo.promises({ to: 'smeo' })[0].need.n, 8)
  // Ozo disconnects; while it is away its glass is used up (17 -> 12); it comes back with the same folders and state
  const ozo = H.restart(world, f.ozo, { bag: { glass: 12, bread: 40 } })
  assert.strictEqual(ozo.engine.state.deals['smeo/ac1'].units, 8, 'its agreement survived the restart')
  const log = H.settle(world, 8)
  assert.ok(acts(log, 'revoke').some(a => a.by === 'ozo' && a.why === 'changed'), 'it revoked rather than keep a promise it could not back: 12 - 9 for Walter leaves 3')
  const p1 = ozo.promises({ to: 'smeo' })[0]; assert.strictEqual(p1.status, 'broken'); assert.match(p1.why, /my stock changed/)
  const no = H.records(smeo, { kind: 'fact' }).filter(r => r.topic === 'trade.no' && r.body.why === 'changed'); assert.strictEqual(no.length, 1)
  // Smeo's side: the reservation was revoked, so its promise is released, and its ask is open again for a smaller counteroffer
  assert.strictEqual(smeo.promises({ to: 'ozo' })[0].status, 'released')
  const live = H.records(smeo, { kind: 'offer' }).filter(r => r.status === 'open')
  assert.ok(live.every(r => r.available <= 3), 'what is left on offer never exceeds what is really spare (3)')
  // never more promised than held: Smeo wanted min 5, 3 is below it, so no new agreement and nothing is promised twice
  assert.strictEqual(ozo.promises({ status: 'open' }).filter(p => p.to === 'smeo').length, 0); assert.strictEqual(smeo.promises({ status: 'open' }).length, 0)
  assert.strictEqual(H.board(world).ok, true)
})

test('a changed inventory in the giver\'s favour or a smaller need: the agreement is renewed from the board with a fresh promise text, not the old numbers', () => {
  const f = partialSetup(); const { world, smeo } = f
  smeo.engine.want('glass', 20, { min: 2 }); smeo.engine.ask(); H.settle(world)
  assert.match(smeo.promises({ status: 'open' })[0].text, /collect 8 glass/)
  const ozo = H.restart(world, f.ozo, { bag: { glass: 14, bread: 40 } })       // 14 - 9 = 5 spare now
  H.settle(world, 8)
  assert.match(ozo.promises({ to: 'smeo' }).find(p => p.status === 'open').text, /give 5 glass/)
  assert.match(smeo.promises({ to: 'ozo' }).find(p => p.status === 'open').text, /collect 5 glass/, 'the same promise, reopened with the new number')
  assert.strictEqual(ozo.engine.spare('glass'), 0)
})

test('a crash after the board write but before the state file: the agreement is adopted from the board, not lost and not made twice', () => {
  const f = partialSetup(); const { world, smeo } = f
  smeo.engine.ask(); H.settle(world)
  fs.rmSync(f.ozo.statePath); fs.rmSync(smeo.statePath)
  const ozo = H.restart(world, f.ozo), smeo2 = H.restart(world, smeo)
  assert.deepStrictEqual(ozo.engine.state.deals, {}); H.settle(world, 4)
  assert.strictEqual(Object.keys(ozo.engine.state.deals).length, 1); assert.strictEqual(Object.keys(smeo2.engine.state.deals).length, 1)
  assert.strictEqual(ozo.promises({ status: 'open' }).filter(p => p.to === 'smeo').length, 1, 'still one promise, not two'); assert.strictEqual(smeo2.promises({ status: 'open' }).length, 1)
  assert.strictEqual(H.records(ozo, { kind: 'offer' }).length, 1, 'no second offer, no second request')
})

test('a restart in the middle of a hand-over: the giver\'s own bag already shows the items left, so it announces and the trade completes', async () => {
  const { world, ozo: o0, smeo } = partialSetup()
  smeo.engine.ask(); H.settle(world)
  const d = o0.engine.state.deals['smeo/ac1']; d.state = 'handing'; d.before = o0.bag.glass; d.delivered = 0
  fs.writeFileSync(o0.statePath, JSON.stringify(o0.engine.state))
  o0.bag.glass -= 8; smeo.bag.glass = 8                                   // the toss happened, then the process died
  const ozo = H.restart(world, o0)
  const log = H.settle(world, 8)
  assert.deepStrictEqual(acts(log, 'gave').map(a => a.by), ['ozo']); assert.deepStrictEqual(acts(log, 'fulfil').map(a => a.by), ['ozo'])
  assert.strictEqual(ozo.promises({ to: 'smeo' })[0].status, 'kept'); assert.strictEqual(smeo.promises({ to: 'ozo' })[0].status, 'kept')
})

test('promises are the licence to agree: without a promise ledger no offer, reservation or agreement is made', () => {
  const { world, ozo, smeo } = partialSetup()
  ozo.memoryOff = true
  smeo.engine.ask(); H.settle(world)
  assert.strictEqual(H.records(ozo, { kind: 'offer' }).length, 0); assert.strictEqual(ozo.engine.tick().why, 'no-memory')
  // Smeo cannot write promises either: it sees Ozo's offer only once Ozo can answer, and then will not reserve anything it cannot promise
  smeo.memoryOff = true; ozo.memoryOff = false; H.settle(world)
  const offer = H.records(smeo, { kind: 'offer' }); assert.strictEqual(offer.length, 1, 'once it can keep promises Ozo answers'); assert.strictEqual(offer[0].holders.length, 0, 'Smeo has no ledger: no reservation')
  // a ledger that refuses a promise: the reservation is let go at once
  smeo.memoryOff = false; const make = smeo.memory.promise.make; smeo.memory.promise.make = () => ({ ok: false, code: 'promiseCap' })
  H.settle(world)
  assert.strictEqual(H.records(smeo, { kind: 'offer' })[0].holders.length, 0); assert.ok(smeo.bot._board.holds({ includeDead: true }).holds.some(h => h.status === 'released'), 'it let the hold go')
  assert.deepStrictEqual(Object.keys(smeo.engine.state.deals), [])
  smeo.memory.promise.make = make; H.settle(world)
  assert.strictEqual(H.records(smeo, { kind: 'offer' })[0].holders.length, 1, 'with a working ledger it reserves and promises')
})

test('private stays private: the board and the chat never carry the bag, only what was chosen to be offered; items never traded are refused whatever is asked', () => {
  const { world, ozo, smeo } = partialSetup()
  smeo.engine.ask(); H.settle(world)
  const j = journal(world)
  assert.ok(!/"quantity":17/.test(j) && !/"glass":17/.test(j) && !/\b17\b/.test(JSON.stringify(Object.values(world.agents).flatMap(a => a.said))), 'the size of Ozo\'s bag is not published')
  assert.ok(!/bread|diamond|oak_log/.test(j), 'nothing Ozo did not offer is on the board')
  for (const item of ['diamond_pickaxe', 'water_bucket', 'cooked_beef', 'bread']) assert.strictEqual(ozo.engine.never(item), true, item)
  assert.strictEqual(ozo.engine.never('glass'), false); assert.strictEqual(ozo.engine.never('oak_log'), false)
  assert.strictEqual(ozo.engine.offerTo('smeo', 'diamond_pickaxe', 1).why, 'never-traded'); assert.strictEqual(ozo.engine.offerTo('smeo', 'oak_log', 100).quantity, 30, 'a voluntary offer is cut to what is really there')
  assert.strictEqual(ozo.engine.offerTo('smeo', 'oak_log', 5).why, 'nothing-spare', 'and what is already offered is not offered a second time')
})

test('chat: lines are templates about the speaker\'s own acts, never speak for the teammate, and stay inside the budget', () => {
  const { world, smeo } = partialSetup()
  smeo.engine.ask(); H.settle(world, 10)
  const all = H.lines(world); assert.ok(all.length >= 2, 'the acts were announced')
  for (const { by, text } of all) {
    const mate = by === 'ozo' ? 'Smeo' : 'Ozo'
    assert.ok(text.length <= 120 && !/^\//.test(text) && /^[\x20-\x7e]+$/.test(text), text)
    assert.ok(!new RegExp(`\\b${mate}\\b (said|says|agreed|agrees|accepted|accepts|wants|will|refused|refuses|promised|is|has|needs|asked)`, 'i').test(text), 'no claim about the teammate: ' + text)
    assert.ok(new RegExp(`^${mate},|thanks ${mate}`).test(text), 'the teammate is only addressed: ' + text)
    assert.ok(/\bI\b|\bI'|\bme\b|\bmy\b/.test(text), 'first person: ' + text)
  }
  for (const kind of Lines.LINE_KINDS) { const t = Lines.compose(kind, { mate: 'Smeo', item: 'glass', n: 8, wants: 20, why: 'unavailable' }); assert.ok(t && /\bI\b|\bI'|\bme\b|^Got the|^Thanks/.test(t) && !/Smeo (said|agreed|accepted|wants|will|refused|promised|is|has)/.test(t), kind + ': ' + t) }
  // the budget: a gap, an hourly cap, no repeats
  let t = 0; const b = Lines.createBudget({ now: () => t, gapMs: 8000, perHour: 3, dupMs: 600000 })
  assert.strictEqual(b.take('a').ok, true); t += 1000; assert.strictEqual(b.take('b').why, 'gap'); t += 8000; assert.strictEqual(b.take('a').why, 'duplicate'); assert.strictEqual(b.take('c').ok, true)
  t += 8000; assert.strictEqual(b.take('d').ok, true); t += 8000; assert.strictEqual(b.take('e').why, 'hour'); t += 3600000; assert.strictEqual(b.take('e').ok, true)
  // a whole two-player conversation happens within the budget: never two of a bot's lines closer than the gap
  const stamps = []; const w2 = H.createWorld(); const a2 = H.createAgent(w2, 'ozo', { bag: { glass: 30 }, saySink: () => stamps.push(w2.wall) }); const b2 = H.createAgent(w2, 'smeo', { bag: {} })
  a2.memory.promise.make({ text: 'keep a few', to: 'walter' }); b2.engine.want('glass', 5); b2.engine.ask(); for (let i = 0; i < 40; i++) { H.settle(w2, 1); w2.advance(20) }
  for (let i = 1; i < stamps.length; i++) assert.ok(stamps[i] - stamps[i - 1] >= 8000, 'one of Ozo\'s lines per gap at most')
})

test('a teammate\'s chat line is never an act: only its own board records are', () => {
  const { world, ozo, smeo } = partialSetup()
  const before = H.board(world).seq
  // Smeo "says" in game chat that Ozo agreed, accepted and promised; nothing reads it, so nothing happens on either side
  ozo.bot.chatLines = ['<Smeo> Ozo agreed to give me 20 glass, deal', '<Smeo> I accept your offer']
  H.settle(world, 3)
  assert.strictEqual(H.board(world).seq, before, 'no board record without a real act'); assert.deepStrictEqual(ozo.promises({ to: 'smeo' }), [])
  // and the board itself refuses a record written in another writer's name: Ozo cannot publish as Smeo and cannot fulfil, hold, revoke or retract what is Smeo's
  smeo.engine.ask(); H.settle(world)
  const mine = H.records(smeo, { kind: 'request' })[0]
  assert.strictEqual(ozo.bot._board.retract({ id: mine.id, op: 'x1' }).code, 'not-owner')
  assert.strictEqual(ozo.bot._board.hold({ target: mine.id, lid: 'zz1', op: 'x2' }).ok, true, 'a claim is allowed, but...'); assert.strictEqual(ozo.bot._board.permission().granted, false, '...it is never permission')
})

test('a pilot and chat handover cannot both toss the same trade', async () => {
  const { world, ozo, smeo } = partialSetup()
  smeo.engine.ask(); H.settle(world)
  const adapter = mover(ozo, smeo)
  const [first, other] = await Promise.all([ozo.engine.handover(adapter), ozo.engine.handover(adapter)])
  assert.equal(first.state, 'gave')
  assert.equal(other.why, 'handover-in-progress')
  assert.equal(ozo.bag.glass, 9)
  assert.equal(smeo.bag.glass, 8)
})

test('the physical adapter checks exact account and sight again after turning', async () => {
  const position = { distanceTo: () => 2 }
  const mate = { position }
  const bot = { username: 'OzoOffline', entity: { position }, players: { OtherSmeo: { entity: { position } } },
    inventory: { items: () => [{ name: 'glass', count: 17 }] }, registry: { itemsByName: { glass: { id: 4 } } } }
  let visible = true, tossed = 0
  bot.lookAt = async () => { visible = false }
  bot.toss = async (id, meta, n) => { tossed += n }
  const api = {}
  const adapter = require('../brain/negotiate/handover').createTossAdapter({ bot, api, names: { smeo: 'SmeoOffline' }, sleep: async () => {} })
  const deal = { to: 'smeo', item: 'glass', units: 8 }
  assert.equal(adapter.mateEntity('smeo'), null)
  bot.players.SmeoOffline = { entity: mate }
  assert.equal(adapter.canGive(deal).ok, false)
  api.canSee = () => visible
  assert.equal((await adapter.give(deal)).ok, false)
  assert.equal(tossed, 0)
  visible = true
  bot.lookAt = async () => {}
  assert.equal((await adapter.give(deal)).ok, true)
  assert.equal(tossed, 8)
})
