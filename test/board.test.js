// brain/board, the shared board's rules and its journal (issue #462): ownership, races between real processes for the last material, expiry, idempotent retries, crash and tamper
// handling, and the promise that a reservation is never permission. Local temp folders and child processes only: no Minecraft, no server, no network, no live data.
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs'), os = require('os'), path = require('path')
const { spawn, spawnSync } = require('child_process')
const Store = require('../brain/board/store')
const M = require('../brain/board/model')

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'board-test-'))
test.after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }) } catch { /* os cleans it */ } })
let n = 0
const fresh = (label = 'b') => { const d = path.join(TMP, `${label}-${++n}`); fs.mkdirSync(d, { recursive: true }); return d }
const WORLD = 'campaign:cid:1'
const WORKER = path.join(__dirname, 'board.worker.js')

// a board with writers; each handle has its own clock variable (the test moves it)
function setup(writers = ['ozo', 'smeo'], o = {}) {
  const dir = fresh(), r = Store.init({ dir, world: WORLD, writers, unit: 'tick', limits: o.limits })
  assert.ok(r.ok, JSON.stringify(r))
  const clock = { t: 1000 }, h = {}
  for (const w of writers) { const x = Store.open({ dir, writer: w, world: WORLD, now: () => clock.t }); assert.ok(x.ok, JSON.stringify(x)); h[w] = x.board }
  return { dir, clock, h }
}
const runWorker = (spec) => new Promise((resolve, reject) => {
  const p = spawn(process.execPath, [WORKER, JSON.stringify(spec)], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  let out = '', err = ''; p.stdout.on('data', d => { out += d }); p.stderr.on('data', d => { err += d })
  p.on('close', code => { try { resolve(JSON.parse(out.trim().split('\n').pop())) } catch { reject(new Error(`worker ${spec.writer} exited ${code}: ${err || out}`)) } })
})
const lines = (dir) => fs.readFileSync(path.join(dir, Store.FILE), 'utf8').split('\n').filter(Boolean)

// ======== a board belongs to one world and names its writers
test('a board is created by the runner, bound to a world and a list of writers; a writer opens it and never creates it', () => {
  const dir = fresh()
  assert.strictEqual(Store.open({ dir, writer: 'ozo' }).code, 'no-board', 'a writer never creates a board')
  assert.strictEqual(Store.init({ dir, world: 'unknown', writers: ['ozo', 'smeo'] }).code, 'invalid', 'never an "unknown" world')
  assert.strictEqual(Store.init({ dir, world: WORLD, writers: ['ozo', 'ozo'] }).code, 'invalid')
  const a = Store.init({ dir, world: WORLD, writers: ['ozo', 'smeo'] }); assert.ok(a.ok && a.created)
  const again = Store.init({ dir, world: WORLD, writers: ['ozo', 'smeo'] }); assert.ok(again.ok && !again.created, 'init is idempotent for the same board')
  assert.strictEqual(Store.init({ dir, world: 'campaign:other:1', writers: ['ozo', 'smeo'] }).code, 'wrong-world')
  assert.strictEqual(Store.init({ dir, world: WORLD, writers: ['ozo', 'smeo', 'x'] }).code, 'header-mismatch')
  assert.strictEqual(Store.open({ dir, writer: 'ozo', world: 'campaign:cid:2', now: () => 1 }).code, 'wrong-world', 'a bot of another world (a reset campaign has a new epoch) is refused')
  assert.strictEqual(Store.open({ dir, writer: 'stranger', world: WORLD, now: () => 1 }).code, 'unknown-writer')
})

// ======== ownership
test('ownership: only the owner changes, retracts or fulfils what it published; only the holder renews or releases a hold; only the target\'s owner revokes one', () => {
  const { h, clock } = setup()
  const offer = h.ozo.offer({ lid: 'coal', item: 'coal', quantity: 10, op: 'p1' }); assert.ok(offer.ok)
  const fact = h.ozo.fact({ lid: 'iron-here', topic: 'resource', item: 'iron_ore', body: { x: 10, y: 12, z: -4 }, op: 'p2' }); assert.ok(fact.ok)
  assert.strictEqual(offer.id, 'ozo/coal', 'the owner is part of the id')
  assert.strictEqual(h.smeo.retract({ id: 'ozo/coal', op: 'x1' }).code, 'not-owner')
  assert.strictEqual(h.smeo.adjust({ id: 'ozo/coal', quantity: 99, op: 'x2' }).code, 'not-owner')
  const hold = h.smeo.hold({ target: 'ozo/coal', lid: 'mine', units: 4, op: 'h1' }); assert.ok(hold.ok); assert.strictEqual(hold.kind, 'reservation')
  assert.strictEqual(h.ozo.renew({ hold: 'smeo/mine', op: 'x3' }).code, 'not-owner', 'the owner of the offer cannot renew the other\'s hold')
  assert.strictEqual(h.ozo.release({ hold: 'smeo/mine', op: 'x4' }).code, 'not-owner')
  assert.strictEqual(h.smeo.revoke({ hold: 'smeo/mine', op: 'x5' }).code, 'not-owner', 'a holder cannot revoke itself with the owner\'s power')
  assert.strictEqual(h.smeo.fulfil({ hold: 'smeo/mine', op: 'x6' }).code, 'not-owner', 'a holder cannot declare its own reservation delivered')
  assert.strictEqual(h.smeo.hold({ target: 'ozo/iron-here', lid: 'f', op: 'x7' }).code, 'not-holdable', 'a fact is information, not stock')
  assert.strictEqual(h.ozo.hold({ target: 'ozo/coal', lid: 'self', op: 'x8' }).code, 'own-record')
  assert.strictEqual(h.smeo.adjust({ id: 'ozo/coal', quantity: 5, op: 'x9' }).code, 'not-owner')
  assert.strictEqual(h.ozo.adjust({ id: 'ozo/coal', quantity: 3, op: 'a1' }).code, 'held', 'the owner cannot cut stock below what others hold without revoking first')
  assert.ok(h.ozo.revoke({ hold: 'smeo/mine', op: 'r1' }).ok, 'the owner can say no to a holder')
  assert.ok(h.ozo.adjust({ id: 'ozo/coal', quantity: 3, op: 'a2' }).ok)
  assert.strictEqual(h.smeo.renew({ hold: 'smeo/mine', op: 'x10' }).code, 'expired', 'a revoked hold cannot be renewed')
  assert.ok(h.ozo.retract({ id: 'ozo/coal', op: 'r2' }).ok)
  assert.strictEqual(h.smeo.hold({ target: 'ozo/coal', lid: 'again', op: 'h2' }).code, 'not-open')
  // the journal names who wrote every line, and a line is attributed to the handle that wrote it
  for (const l of lines(Object.values(h)[0].dir).slice(1)) { const e = JSON.parse(l); assert.ok(['ozo', 'smeo'].includes(e.w)) }
  clock.t += 1
})
test('a record id cannot be taken over: the same lid twice is refused, a retract frees nothing for someone else to reuse under the owner\'s name', () => {
  const { h } = setup()
  assert.ok(h.ozo.offer({ lid: 'a', item: 'oak_log', quantity: 1, op: 'o1' }).ok)
  assert.strictEqual(h.ozo.offer({ lid: 'a', item: 'oak_log', quantity: 2, op: 'o2' }).code, 'exists')
  assert.ok(h.smeo.offer({ lid: 'a', item: 'oak_log', quantity: 2, op: 'o3' }).ok, 'smeo/a is smeo\'s own id, a different record')
})

// ======== idempotency
test('idempotent retries: the same op returns the first answer and writes nothing; a different payload under the same op is refused; retries from another process too', async () => {
  const { dir, h } = setup()
  h.ozo.offer({ lid: 'iron', item: 'iron_ingot', quantity: 2, op: 'o' })
  const first = h.smeo.hold({ target: 'ozo/iron', lid: 'mine', units: 1, op: 'claim-1' }); assert.ok(first.ok && !first.duplicate)
  const before = lines(dir).length
  for (let i = 0; i < 3; i++) { const r = h.smeo.hold({ target: 'ozo/iron', lid: 'mine', units: 1, op: 'claim-1' }); assert.ok(r.ok && r.duplicate && r.id === first.id && r.expiresAt === first.expiresAt) }
  assert.strictEqual(lines(dir).length, before, 'three retries wrote nothing')
  assert.strictEqual(h.smeo.holds({}).holds.length, 1, 'one hold, not four')
  assert.strictEqual(h.smeo.hold({ target: 'ozo/iron', lid: 'mine', units: 2, op: 'claim-1' }).code, 'op-conflict')
  // a different op for the same target is a different request: one active hold per writer per target
  assert.strictEqual(h.smeo.hold({ target: 'ozo/iron', lid: 'second', units: 1, op: 'claim-2' }).code, 'already-holding')
  // the same retry from a fresh process (the bot restarted and does not remember it asked)
  const w = await runWorker({ dir, writer: 'smeo', now: 1000, calls: [{ verb: 'hold', args: { target: 'ozo/iron', lid: 'mine', units: 1, op: 'claim-1' } }] })
  assert.ok(w.results[0].ok && w.results[0].duplicate)
  assert.strictEqual(lines(dir).length, before)
  // a publish retry, and a release retry (nothing to do the second time)
  assert.ok(h.ozo.offer({ lid: 'iron', item: 'iron_ingot', quantity: 2, op: 'o' }).duplicate)
  assert.ok(h.smeo.release({ hold: 'smeo/mine', op: 'r' }).ok); const n1 = lines(dir).length
  assert.ok(h.smeo.release({ hold: 'smeo/mine', op: 'r2' }).noop); assert.strictEqual(lines(dir).length, n1)
})

// ======== expiry
test('expiry: a reservation releases when its time is up (the unit is free again), a record expires, renew extends only a live hold, and the clock never runs backwards', () => {
  const { h, clock } = setup()
  h.ozo.offer({ lid: 'last', item: 'diamond', quantity: 1, ttl: 5000, op: 'o' })
  assert.ok(h.smeo.hold({ target: 'ozo/last', lid: 'a', ttl: 100, op: 'a' }).ok)
  clock.t = 1099
  assert.strictEqual(h.ozo.view().records[0].available, 0, 'still held at 1099')
  assert.ok(h.smeo.renew({ hold: 'smeo/a', ttl: 200, op: 'renew-1' }).ok, 'the holder renews in time: now until 1299')
  clock.t = 1298; assert.strictEqual(h.ozo.view().records[0].available, 0)
  clock.t = 1299
  const v = h.ozo.view().records[0]; assert.strictEqual(v.available, 1, 'the hold ran out at 1299: the unit is free'); assert.deepStrictEqual(v.holders, [])
  assert.strictEqual(h.smeo.holds({ includeDead: true }).holds[0].status, 'expired')
  assert.strictEqual(h.smeo.renew({ hold: 'smeo/a', op: 'renew-2' }).code, 'expired', 'too late to renew: hold again')
  const again = h.smeo.hold({ target: 'ozo/last', lid: 'b', ttl: 100, op: 'b' }); assert.ok(again.ok, 'the freed unit can be reserved again')
  // a writer whose clock is behind cannot resurrect anything: events are stamped with the board's clock, which only moves forward
  clock.t = 1050
  const stale = h.ozo.view(); assert.ok(stale.clock >= 1299)
  assert.strictEqual(h.smeo.hold({ target: 'ozo/last', lid: 'c', op: 'c' }).code, 'already-holding', 'smeo still holds the unit it re-reserved')
  // the record itself expires
  clock.t = 1000 + 5000; assert.deepStrictEqual(h.ozo.view().records, [], 'an expired record is gone from the view')
  assert.strictEqual(h.smeo.hold({ target: 'ozo/last', lid: 'd', op: 'd' }).code, 'not-open')
  assert.strictEqual(h.smeo.holds().holds.length, 0, 'a hold on an expired record is void')
  assert.strictEqual(h.ozo.offer({ lid: 'x', item: 'dirt', quantity: 1, ttl: 5, op: 'short' }).code, 'invalid', 'ttl below the board\'s minimum')
  assert.strictEqual(h.ozo.offer({ lid: 'x', item: 'dirt', quantity: 1, ttl: 99999999, op: 'long' }).code, 'invalid', 'ttl above the board\'s maximum')
  assert.strictEqual(h.ozo.offer({ lid: 'x', item: 'dirt', quantity: 1, op: 'ok' }).expiresAt, 6000 + 72000, 'the default ttl counts from the board\'s clock')
})

// ======== the race for the last material, between real processes
test('race: three processes begin together and each reserve the last unit of 12 offers: exactly one wins each, and a loser is told insufficient', async () => {
  const writers = ['owner', 'ozo', 'smeo', 'third'], { dir, h } = setup(writers)
  const OFFERS = 12
  for (let i = 0; i < OFFERS; i++) assert.ok(h.owner.offer({ lid: `iron-${i}`, item: 'iron_ingot', quantity: 1, op: `o${i}` }).ok)
  const go = path.join(dir, 'GO'), calls = Array.from({ length: OFFERS }, (_, i) => ({ verb: 'hold', args: { target: `owner/iron-${i}`, lid: `c${i}`, ttl: 6000, op: `claim-${i}` } }))
  const ps = ['ozo', 'smeo', 'third'].map(w => runWorker({ dir, writer: w, now: 1000, go, calls }))
  await new Promise(r => setTimeout(r, 400)); fs.writeFileSync(go, 'go')
  const res = await Promise.all(ps), wins = {}
  for (const r of res) for (let i = 0; i < OFFERS; i++) { const c = r.results[i]; if (c.ok) (wins[i] = wins[i] || []).push(r.writer); else assert.strictEqual(c.code, 'insufficient', `${r.writer} #${i}: ${JSON.stringify(c)}`) }
  for (let i = 0; i < OFFERS; i++) assert.strictEqual((wins[i] || []).length, 1, `offer ${i}: exactly one winner, got ${JSON.stringify(wins[i])}`)
  const view = h.owner.view({ kind: 'offer' }).records
  for (const o of view) { assert.strictEqual(o.available, 0); assert.strictEqual(o.reserved, 1); assert.strictEqual(o.holders.length, 1) }
  // the winner of each offer is whoever the journal put first, and the journal verifies
  const ins = Store.inspect(dir); assert.ok(ins.ok, JSON.stringify(ins)); assert.strictEqual(ins.ignored, 0)
  assert.strictEqual(ins.activeHolds, OFFERS)
  const tally = {}; for (const w of Object.values(wins)) tally[w[0]] = (tally[w[0]] || 0) + 1
  console.log('# race winners per writer:', JSON.stringify(tally))
})
test('race: a quantity is never over-reserved: three processes each want 2 of 5, two get theirs, the third hears there is 1 left', async () => {
  const { dir, h } = setup(['owner', 'ozo', 'smeo', 'third'])
  h.owner.offer({ lid: 'coal', item: 'coal', quantity: 5, op: 'o' })
  const go = path.join(dir, 'GO'), ps = ['ozo', 'smeo', 'third'].map(w => runWorker({ dir, writer: w, now: 1000, go, calls: [{ verb: 'hold', args: { target: 'owner/coal', lid: 'c', units: 2, op: 'c' } }] }))
  await new Promise(r => setTimeout(r, 300)); fs.writeFileSync(go, 'go')
  const res = await Promise.all(ps), won = res.filter(r => r.results[0].ok), lost = res.filter(r => !r.results[0].ok)
  assert.strictEqual(won.length, 2); assert.strictEqual(lost.length, 1)
  assert.strictEqual(lost[0].results[0].code, 'insufficient'); assert.strictEqual(lost[0].results[0].available, 1)
  const o = h.owner.view().records[0]; assert.strictEqual(o.reserved, 4); assert.strictEqual(o.available, 1)
})
test('race: two independent writers (Ozo and Smeo) race for the last unit of a COMMON offer, the one who published it included: one wins, the loser can take it once the winner\'s time runs out', async () => {
  const { dir, h, clock } = setup(['ozo', 'smeo'])
  assert.ok(h.ozo.offer({ lid: 'chest-iron', item: 'iron_ingot', quantity: 1, common: true, op: 'o' }).ok)
  const go = path.join(dir, 'GO'), ps = ['ozo', 'smeo'].map(w => runWorker({ dir, writer: w, now: 1000, go, calls: [{ verb: 'hold', args: { target: 'ozo/chest-iron', lid: `${w}-want`, ttl: 100, op: `want-${w}` } }] }))
  await new Promise(r => setTimeout(r, 300)); fs.writeFileSync(go, 'go')
  const res = await Promise.all(ps), won = res.filter(r => r.results[0].ok)
  assert.strictEqual(won.length, 1, JSON.stringify(res)); const winner = won[0].writer, loser = winner === 'ozo' ? 'smeo' : 'ozo'
  assert.strictEqual(res.find(r => r.writer === loser).results[0].code, 'insufficient')
  assert.strictEqual(h[loser].hold({ target: 'ozo/chest-iron', lid: 'retry', ttl: 100, op: `want-${loser}-2` }).code, 'insufficient')
  clock.t = 1100
  const late = h[loser].hold({ target: 'ozo/chest-iron', lid: 'retry', ttl: 100, op: `want-${loser}-2` }); assert.ok(late.ok, 'the winner never took it: its hold expired and the loser may now reserve')
  clock.t = 1101
  assert.strictEqual(h[winner].hold({ target: 'ozo/chest-iron', lid: 'again', ttl: 100, op: `want-${winner}-3` }).code, 'insufficient')
  // on a common offer the holder says "taken" itself; that closes the offer
  assert.ok(h[loser].fulfil({ hold: `${loser}/retry`, op: 'taken' }).ok)
  assert.strictEqual(h.ozo.view().records.length, 0, 'the last unit is used up: the offer is closed')
})
test('race: two claims on one request: one claimant at a time, the other is told it is claimed, and the claim expires and frees the request', () => {
  const { h, clock } = setup(['asker', 'ozo', 'smeo'])
  h.asker.request({ lid: 'need-wool', item: 'white_wool', quantity: 3, op: 'r' })
  assert.ok(h.ozo.hold({ target: 'asker/need-wool', lid: 'c', ttl: 300, op: 'c1' }).ok)
  const lost = h.smeo.hold({ target: 'asker/need-wool', lid: 'c', ttl: 300, op: 'c1' }); assert.strictEqual(lost.code, 'insufficient'); assert.match(lost.reason, /already claimed/)
  assert.strictEqual(h.smeo.hold({ target: 'asker/need-wool', lid: 'c', units: 2, op: 'c2' }).code, 'invalid', 'a request is claimed whole')
  assert.strictEqual(h.asker.view().records[0].claimed, true)
  clock.t += 300; assert.strictEqual(h.asker.view().records[0].claimed, false); assert.ok(h.smeo.hold({ target: 'asker/need-wool', lid: 'c', ttl: 300, op: 'c3' }).ok)
  assert.ok(h.asker.fulfil({ hold: 'smeo/c', op: 'f' }).ok, 'the asker says it was received'); assert.deepStrictEqual(h.asker.view().records, [])
})
test('a lock left by a process that died is recovered; one held by a live process is respected; a torn last line is repaired before the next write', async () => {
  const { dir, h } = setup()
  h.ozo.offer({ lid: 'a', item: 'dirt', quantity: 1, op: 'o' })
  const dead = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }).stdout.trim()
  fs.writeFileSync(path.join(dir, Store.LOCK), JSON.stringify({ pid: +dead, host: os.hostname(), token: 'dead', at: 1 }))
  const r = h.smeo.hold({ target: 'ozo/a', lid: 'x', op: 'x' }); assert.ok(r.ok, JSON.stringify(r))
  assert.ok(!fs.existsSync(path.join(dir, Store.LOCK)), 'the lock was released')
  // a live holder is never broken: a short wait gives `locked`
  const short = Store.open({ dir, writer: 'smeo', now: () => 1000, lockWaitMs: 200 }).board
  fs.writeFileSync(path.join(dir, Store.LOCK), JSON.stringify({ pid: process.pid, host: os.hostname(), token: 'live', at: Date.now() }))
  assert.strictEqual(short.release({ hold: 'smeo/x', op: 'rel' }).code, 'locked')
  fs.unlinkSync(path.join(dir, Store.LOCK))
  // torn tail: half a line, no newline
  fs.appendFileSync(path.join(dir, Store.FILE), '{"seq":99,"at":1000,"w":"smeo","op":"half')
  const ins = Store.inspect(dir); assert.ok(ins.ok); assert.ok(ins.tornBytes > 0, 'the tail is seen as torn, not as a record')
  assert.ok(h.smeo.view().ok, 'a reader ignores the torn tail')
  const w = h.ozo.fact({ lid: 'after-crash', topic: 'note', op: 'f' }); assert.ok(w.ok, JSON.stringify(w))
  assert.strictEqual(Store.inspect(dir).tornBytes, 0, 'the writer removed the torn tail under the lock'); assert.ok(Store.inspect(dir).ok)
  assert.strictEqual(Store.recoverLock(dir).removed.length, 0)
  fs.writeFileSync(path.join(dir, Store.LOCK), JSON.stringify({ pid: +dead, host: os.hostname(), token: 't', at: 1 })); assert.deepStrictEqual(Store.recoverLock(dir).removed, ['board.lock'])
})
test('tamper and damage: an edited line breaks the hash chain, the board can be read up to it and nothing more is written; a forged event that the rules refuse is counted, not applied', () => {
  const { dir, h } = setup()
  h.ozo.offer({ lid: 'a', item: 'dirt', quantity: 1, op: 'o' }); h.smeo.hold({ target: 'ozo/a', lid: 'x', op: 'x' }); h.ozo.fact({ lid: 'f', topic: 'note', op: 'f' })
  const good = fs.readFileSync(path.join(dir, Store.FILE), 'utf8')
  // someone edits the offer's quantity in the file
  fs.writeFileSync(path.join(dir, Store.FILE), good.replace('"quantity":1', '"quantity":99'))
  const ins = Store.inspect(dir); assert.strictEqual(ins.ok, false); assert.match(ins.broken.why, /hash chain/)
  assert.strictEqual(h.smeo.release({ hold: 'smeo/x', op: 'rel' }).code, 'corrupt', 'nothing more is written to a broken board')
  assert.ok(h.smeo.view().ok, 'what came before the break is still readable')
  fs.writeFileSync(path.join(dir, Store.FILE), good)
  // a writer that bypasses the service and appends a line with a valid chain but a forbidden act (smeo "fulfils" its own hold): the rules decide, not the line
  const r = Store.replay(good), st = r.state
  const body = { seq: st.seq + 1, at: 2000, w: 'smeo', op: 'forged', t: 'fulfil', hold: 'smeo/x', res: {}, prev: st.head }
  const crypto = require('crypto'), hash = crypto.createHash('sha256').update((body.prev || '') + '\n' + M.canon(body)).digest('hex')
  fs.appendFileSync(path.join(dir, Store.FILE), JSON.stringify({ ...body, h: hash }) + '\n')
  const after = Store.inspect(dir); assert.strictEqual(after.ignored, 1, 'the forged act was not applied'); assert.strictEqual(after.ok, false, 'and the board says so')
  assert.strictEqual(h.ozo.view().records.find(x => x.id === 'ozo/a').consumed, 0)
})

// ======== permission
test('a reservation or a claim is never permission: every answer says so, fulfilling is the owner\'s statement and not an access right, and permission() is always no', () => {
  const { h } = setup(['ozo', 'smeo'])
  h.ozo.offer({ lid: 'food', item: 'bread', quantity: 8, op: 'o' }); h.ozo.request({ lid: 'need', item: 'coal', quantity: 4, op: 'q' })
  const res = h.smeo.hold({ target: 'ozo/food', lid: 'bread', units: 8, op: 'h' }); assert.ok(res.ok); assert.strictEqual(res.permission, false)
  const claim = h.smeo.hold({ target: 'ozo/need', lid: 'claim', op: 'h2' }); assert.ok(claim.ok); assert.strictEqual(claim.permission, false); assert.strictEqual(claim.kind, 'claim')
  for (const x of h.smeo.holds({ includeDead: true }).holds) assert.strictEqual(x.permission, false)
  assert.strictEqual(h.smeo.permission().granted, false); assert.match(h.smeo.permission().reason, /never permission/)
  assert.ok(h.ozo.fulfil({ hold: 'smeo/bread', op: 'f' }).ok)
  assert.strictEqual(h.smeo.permission().granted, false, 'even a fulfilled hold grants nothing: it is a record of what the owner said')
  assert.strictEqual(h.ozo.permission().granted, false)
  // the library is made of pure rules and files: it has no door to a bag, a chest, a memory or the world
  for (const f of ['model.js', 'store.js']) {
    const src = fs.readFileSync(path.join(__dirname, '..', 'brain', 'board', f), 'utf8')
    const reqs = [...src.matchAll(/require\(['"]([^'"]+)['"]\)/g)].map(m => m[1]).sort()
    assert.deepStrictEqual(reqs.filter(r => !['fs', 'os', 'path', 'crypto', './model'].includes(r)), [], f + ' requires only fs, os, path, crypto and its own model')
  }
})
test('no credential and nothing oversized goes on the board; limits hold', () => {
  const { h } = setup(['ozo', 'smeo'], { limits: { ...M.defaultLimits('tick'), maxOpenRecordsPerWriter: 3 } })
  assert.strictEqual(h.ozo.fact({ lid: 'k', topic: 'note', body: { password: 'hunter2' }, op: 'k1' }).code, 'invalid')
  assert.strictEqual(h.ozo.fact({ lid: 'k', topic: 'note', body: { note: 'x'.repeat(2000) }, op: 'k2' }).code, 'invalid')
  assert.strictEqual(h.ozo.fact({ lid: 'k', topic: 'Bad Topic', op: 'k3' }).code, 'invalid')
  assert.strictEqual(h.ozo.offer({ lid: 'o', item: 'Iron Ingot!', quantity: 1, op: 'k4' }).code, 'invalid')
  assert.strictEqual(h.ozo.offer({ lid: 'o', item: 'dirt', quantity: 0, op: 'k5' }).code, 'invalid')
  assert.strictEqual(h.ozo.offer({ lid: 'o', item: 'dirt', quantity: 1.5, op: 'k6' }).code, 'invalid')
  for (let i = 0; i < 3; i++) assert.ok(h.ozo.offer({ lid: `o${i}`, item: 'dirt', quantity: 1, op: `m${i}` }).ok)
  assert.strictEqual(h.ozo.offer({ lid: 'o9', item: 'dirt', quantity: 1, op: 'm9' }).code, 'too-many')
  assert.strictEqual(h.ozo.hold({ target: 'smeo/none', lid: 'x', op: 'n' }).code, 'no-such-record')
})
test('a board without a clock refuses to write instead of guessing the time', () => {
  const dir = fresh(); Store.init({ dir, world: WORLD, writers: ['ozo', 'smeo'] })
  const b = Store.open({ dir, writer: 'ozo', world: WORLD, now: () => null }).board
  assert.strictEqual(b.fact({ lid: 'a', topic: 'note', op: 'a' }).code, 'no-clock')
  assert.ok(b.view().ok, 'reading needs no clock')
})

test('direct writes cannot override the writer or journal metadata', () => {
  const { h } = setup()
  const args = { kind: 'offer', lid: 'coal', item: 'coal', quantity: 1, op: 'p1' }
  for (const [k, v] of Object.entries({ w: 'smeo', at: 90000, seq: 7, t: 'hello', prev: 'x', res: {}, h: 'x' })) {
    assert.strictEqual(h.ozo.write('publish', { ...args, [k]: v }).code, 'invalid')
  }
  assert.strictEqual(h.ozo.summary().seq, 0)
  assert.ok(h.ozo.offer(args).ok)
})
