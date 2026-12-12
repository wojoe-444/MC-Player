// brain/memory/consolidate (issue #450): bounded, evidence-linked consolidation of episodes, facts, lessons and promises. Deterministic: a fake clock, synthetic
// events in the journal's shape, temp folders. No server, no Minecraft, no network, no live data.
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs'), path = require('path')
const EX = require('../brain/memory/consolidate')
const T = require('../brain/memory/consolidate/text')
const os = require('os')
const tmp = (p = 'exp-') => fs.mkdtempSync(path.join(os.tmpdir(), p))
const clock = (t0 = 1_800_000_000_000) => { const c = { t: t0, now: () => c.t, adv: (ms) => { c.t += ms; return c.t } }; return c }

const W = { id: 'level:7:camp' }
const MIN = 60000, HOUR = 3600000, DAY = 86400000
function make(o = {}) {
  const c = o.clock || clock(), dir = o.dir || tmp('exp-')
  const mem = EX.open({ dir, world: o.world || W, player: o.player || 'ozogo444', now: c.now, saveDelayMs: 1e9, places: o.places || (() => []), cfg: o.cfg })
  return { c, dir, mem }
}
const ev = (c, k, f = {}, dt = 0) => ({ at: new Date(c.t + dt).toISOString(), k, ...f })
const PLACES = [{ name: 'site:iron-east', x: 100, y: 40, z: 100, dim: 'overworld' }, { name: 'home', x: 0, y: 64, z: 0, dim: 'overworld' }]

test('recurring observations are deduplicated: the same failure for the same reason is one record with a count and bounded evidence', () => {
  const { c, mem } = make({ places: () => PLACES })
  for (let i = 0; i < 12; i++) {
    c.adv(MIN)
    mem.ingest(ev(c, 'step', { step: 'mine', pos: [101, 40, 99] }))
    mem.ingest(ev(c, 'result', { step: 'mine', out: 'fail', why: `lava at ${100 + i},39,100`, day: 3 + (i % 2) }, 1000))
  }
  const eps = Object.values(mem.data.episodes)
  assert.strictEqual(eps.length, 1, 'twelve failures, numbers differing, one episode')
  assert.strictEqual(eps[0].n, 12); assert.strictEqual(eps[0].near, 'site:iron-east'); assert.strictEqual(eps[0].subject, 'step:mine')
  assert.ok(eps[0].ev.length <= 5, 'evidence is bounded'); assert.ok(eps[0].ev[0].at < eps[0].ev[eps[0].ev.length - 1].at, 'the first and the newest evidence are both kept')
  assert.deepStrictEqual(eps[0].days.sort(), [3, 4])
  // the very same journal line read twice is the same evidence
  const e = ev(c, 'result', { step: 'mine', out: 'fail', why: 'lava at 5,5,5' }); assert.strictEqual(mem.ingest(e).duplicate, undefined); assert.strictEqual(mem.ingest(e).duplicate, true)
  assert.strictEqual(Object.values(mem.data.episodes)[0].n, 13)
})

test('a lesson needs three consistent failures, names the evidence, and is revoked by a later success and reactivated by a new failure', () => {
  const { c, mem } = make({ places: () => PLACES })
  const fail = (why = 'no pickaxe', dt = 0) => { c.adv(MIN); mem.ingest(ev(c, 'step', { step: 'mine', pos: [100, 40, 100] })); mem.ingest(ev(c, 'result', { step: 'mine', out: 'fail', why }, 500 + dt)) }
  fail(); fail(); mem.consolidate()
  assert.strictEqual(Object.keys(mem.data.procedures).length, 0, 'two failures are an anecdote')
  fail(); mem.consolidate()
  const p = Object.values(mem.data.procedures)[0]
  assert.ok(p && p.status === 'active' && p.n === 3 && p.near === 'site:iron-east' && p.ev.length === 3); assert.match(p.advice, /do not retry step:mine near site:iron-east/)
  assert.strictEqual(mem.recall({ q: 'mine iron', kind: 'procedure' }).items[0].evidence.length, 3, 'a recalled lesson carries its evidence')
  // it works afterwards (conditions changed): the lesson is revoked, with the success as provenance
  c.adv(MIN); mem.ingest(ev(c, 'step', { step: 'mine', pos: [100, 40, 100] })); mem.ingest(ev(c, 'result', { step: 'mine', out: 'ok' }, 500)); mem.consolidate()
  assert.strictEqual(p.status, 'revoked'); assert.ok(p.hist[0].by, 'provenance of the revocation'); assert.ok(mem.contradictions().some(x => x.rule === 'success-after-failure'))
  assert.strictEqual(mem.forBrief(), null, 'a revoked lesson is not in the brief')
  fail(); mem.consolidate(); assert.strictEqual(p.status, 'active', 'failing again after the success reactivates it'); assert.strictEqual(p.hist[0].status, 'reactivated')
  // a failure with a different reason is a different story
  for (let i = 0; i < 3; i++) fail('too dark'); mem.consolidate(); assert.strictEqual(Object.keys(mem.data.procedures).length, 2)
})

test('contradictions resolve by source and time with provenance: newer first-hand wins, a weaker claim is refused and logged, late news never replaces', () => {
  const { c, mem } = make()
  mem.ingest(ev(c, 'abandon', { subject: 'route:home->iron-east', why: 'lava crossing' }))
  const f = () => mem.data.facts['route:home->iron-east#status']
  assert.strictEqual(f().value, 'abandoned')
  c.adv(HOUR); mem.ingest(ev(c, 'resume', { subject: 'route:home->iron-east', why: 'walked it, the lava is covered' }))
  assert.strictEqual(f().value, 'active'); assert.strictEqual(f().hist[0].value, 'abandoned'); assert.strictEqual(f().hist[0].rule, 'newer-first-hand'); assert.ok(f().hist[0].by && f().hist[0].ev.length)
  // Walter says it is blocked: told is weaker than a fresh first-hand look, so it is refused and the dispute stays visible
  c.adv(MIN); const r = mem.ingest(ev(c, 'fact', { subject: 'route:home->iron-east', attr: 'status', value: 'abandoned', src: 'told', why: 'I heard it flooded' }))
  assert.strictEqual(r.rejected, 'weaker'); assert.strictEqual(f().value, 'active'); assert.strictEqual(f().disputed.value, 'abandoned'); assert.strictEqual(mem.data.rejected.weaker, 1)
  assert.ok(mem.contradictions().some(x => x.rejected && x.rule === 'refused-weaker'))
  // news older than what is held does not replace it
  assert.strictEqual(mem.ingest({ at: new Date(c.t - 3 * HOUR).toISOString(), k: 'abandon', subject: 'route:home->iron-east', why: 'ancient news' }).rejected, 'late'); assert.strictEqual(f().value, 'active')
  // but a belief that has aged out yields to a weaker newer claim
  c.adv(120 * DAY); const r2 = mem.ingest(ev(c, 'fact', { subject: 'route:home->iron-east', attr: 'status', value: 'abandoned', src: 'told', why: 'told again' }))
  assert.strictEqual(r2.rule, 'stale-yielded'); assert.strictEqual(f().value, 'abandoned')
  assert.ok(mem.contradictions().length >= 3 && mem.contradictions().length <= 100)
})

test('why: answers from recorded abandonment events with their evidence; related trouble, a missing reason and no record all stay honest', () => {
  const { c, mem } = make({ places: () => PLACES })
  mem.ingest(ev(c, 'abandon', { subject: 'site:iron-east', why: 'mined out: nothing left in view' }))
  c.adv(DAY); mem.ingest(ev(c, 'abandon', { subject: 'route:home->swamp', why: 'drowned twice at the ford' }))
  c.adv(MIN); mem.ingest(ev(c, 'abandon', { subject: 'site:old-farm' }))
  for (let i = 0; i < 2; i++) { c.adv(MIN); mem.ingest(ev(c, 'step', { step: 'mine', pos: [100, 40, 100] })); mem.ingest(ev(c, 'result', { step: 'mine', out: 'timeout', why: 'stuck' }, 100)) }
  const a = mem.why('site:iron-east')
  assert.strictEqual(a.known, true); assert.strictEqual(a.verdict, 'abandoned'); assert.match(a.answer, /mined out/); assert.strictEqual(a.reasons[0].evidence[0].k, 'abandon'); assert.ok(a.reasons[0].evidence[0].id.startsWith('e-'))
  assert.ok(a.related.some(r => /step:mine near site:iron-east timeout/.test(r.text)), 'related trouble is shown beside the answer')
  assert.strictEqual(mem.why('swamp').verdict, 'abandoned', 'a bare name matches the end of a route'); assert.match(mem.why('route:home->swamp').answer, /drowned twice/)
  const nr = mem.why('site:old-farm'); assert.strictEqual(nr.known, false); assert.strictEqual(nr.verdict, 'abandoned'); assert.match(nr.answer, /reason is unknown/)
  // trouble is not a decision: failures alone never produce "abandoned"
  const none = mem.why('step:mine'); assert.strictEqual(none.known, false); assert.strictEqual(none.verdict, 'unknown'); assert.match(none.answer, /^unknown/); assert.ok(none.related.length)
  const nothing = mem.why('site:never-heard-of'); assert.strictEqual(nothing.known, false); assert.strictEqual(nothing.verdict, 'unknown'); assert.deepStrictEqual(nothing.reasons, [])
  assert.strictEqual(mem.why('').verdict, 'unknown'); assert.strictEqual(mem.why(null).verdict, 'unknown')
  assert.strictEqual(mem.recall({ q: 'diamond cave' }).verdict, 'unknown', 'recall of what it never saw is unknown, not a guess')
  // went back later: resumed, the old reason is still told
  c.adv(DAY); mem.ingest(ev(c, 'resume', { subject: 'site:iron-east' })); const b = mem.why('site:iron-east')
  assert.strictEqual(b.verdict, 'resumed'); assert.match(b.answer, /mined out.*went back/s); assert.strictEqual(b.history[0].value, 'abandoned')
  // old beliefs say so
  c.adv(200 * DAY); assert.strictEqual(mem.why('route:home->swamp').stale, true); assert.match(mem.why('route:home->swamp').answer, /long ago/)
})

test('promises survive a restart, are never dropped by a cap or a sweep, and breaking one needs an honest reason', () => {
  const o = make(), { c, dir } = o; let mem = o.mem
  const id = mem.promise.make({ text: 'Help Walter light the east tunnel', to: 'Walter', due: c.t + DAY }).id
  assert.ok(id); assert.strictEqual(mem.promise.make({ text: 'help walter light the east tunnel!', to: 'walter' }).again, true, 'the same promise again is not a second promise')
  assert.strictEqual(mem.promise.list().length, 1); assert.strictEqual(mem.promise.make({ text: 'x', to: 'walter' }).ok, false)
  mem.ingest(ev(c, 'promise', { text: 'Never raid the private chest', to: 'walter', vis: 'private' }))
  mem.consolidate(); mem.dispose()
  mem = EX.open({ dir, world: W, player: 'ozogo444', now: c.now, saveDelayMs: 1e9 })                        // a restart
  assert.strictEqual(mem.promise.list({ status: 'open' }).length, 2, 'both promises came back')
  c.adv(2 * DAY); const p = mem.promise.get(id); assert.strictEqual(p.overdue, true); assert.strictEqual(mem.promises({ status: 'open' })[0].id, id, 'the overdue one with a date comes first')
  assert.strictEqual(mem.promise.break(id, '').ok, false, 'no reason, no break'); assert.strictEqual(mem.promise.break(id, 'could not reach the tunnel before dark').ok, true)
  assert.strictEqual(mem.promise.get(id).status, 'broken'); assert.match(mem.promise.get(id).why, /before dark/); assert.strictEqual(mem.promise.keep(id).already, 'broken')
  mem.ingest(ev(c, 'promise-kept', { text: 'never raid the private chest' })); assert.strictEqual(mem.promise.list({ status: 'kept' }).length, 1)
  // a tiny cap: closed promises make room, open ones never do
  const s = make({ cfg: { caps: { promises: 3 } } })
  const a = s.mem.promise.make({ text: 'first open promise' }), b = s.mem.promise.make({ text: 'second open promise' }); s.mem.promise.make({ text: 'third open promise' })
  assert.strictEqual(s.mem.promise.make({ text: 'fourth open promise' }).ok, false); assert.strictEqual(s.mem.data.rejected.promiseCap, 1); assert.strictEqual(s.mem.promise.list({ status: 'open' }).length, 3)
  s.mem.promise.keep(a.id); assert.strictEqual(s.mem.promise.make({ text: 'fourth open promise' }).ok, true, 'a kept promise gives its slot'); assert.ok(s.mem.promise.get(b.id), 'the open ones are all still here')
  s.c.adv(3000 * DAY); s.mem.consolidate(); assert.strictEqual(s.mem.promise.list({ status: 'open' }).length, 3, 'no amount of time forgets an open promise')
})

test('everything is bounded: caps hold under a flood, the weakest go first, open promises and strong lessons stay', () => {
  const { c, mem } = make({ cfg: { caps: { episodes: 20, facts: 10, procedures: 4, promises: 8, okStats: 15, seen: 100, contradictions: 5 } } })
  mem.promise.make({ text: 'a promise that must outlive the flood' })
  for (let i = 0; i < 400; i++) {
    c.adv(MIN)
    mem.ingest(ev(c, 'result', { step: `step${i % 40}`, out: 'fail', why: `reason number ${i % 7} letter${String.fromCharCode(97 + (i % 26))}` }))
    mem.ingest(ev(c, 'result', { step: `step${i % 60}`, out: 'ok' })); mem.ingest(ev(c, 'abandon', { subject: `site:s${i}`, why: `why ${i}` })); mem.ingest(ev(c, 'visit', { subject: `route:a${i}->b${i}` }))
    if (i % 25 === 0) mem.consolidate()
  }
  mem.consolidate()
  const n = mem.counts(); assert.ok(n.episodes <= 20 && n.facts <= 10 && n.procedures <= 4 && Object.keys(mem.data.okStats).length <= 15 && mem.data.seen.length <= 100 && mem.data.contradictions.length <= 5, JSON.stringify(n))
  assert.strictEqual(n.openPromises, 1)
  assert.ok(JSON.stringify(mem.data).length < 150000, 'the file stays small: ' + JSON.stringify(mem.data).length)
  for (const e of Object.values(mem.data.episodes)) assert.ok(e.ev.length >= 1 && e.ev.length <= 5, 'no record without evidence')
  const fresh = make({ cfg: { caps: { episodes: 20 } } }); assert.strictEqual(fresh.mem.counts().episodes, 0)
})

test('privacy: contact details, paths and credentials never reach a record; private promises and told facts never leave in a brief; chat is never taken in', () => {
  const { c, mem } = make()
  mem.ingest(ev(c, 'abandon', { subject: 'site:cave', why: 'Walter (walter97@example.com) said the cave at 192.168.1.20 is unsafe, see C:\\Users\\walte\\notes.txt token=sk-abcdefghijklmnopqrstuvwxyz123456' }))
  const blob = JSON.stringify(mem.data); for (const leak of ['walter97', 'example.com', '192.168', 'C:\\\\Users', 'notes.txt', 'sk-abcdef']) assert.ok(!blob.includes(leak), 'leaked ' + leak)
  assert.match(mem.why('site:cave').answer, /\[email\]|\[ip\]|\[path\]|\[secret\]/)
  mem.promise.make({ text: 'Keep the surprise for Walter secret', to: 'walter' })
  mem.promise.make({ text: 'Share the spare iron with Smeo', to: 'smeo', vis: 'shared' })
  mem.learn({ subject: 'place:hideout', attr: 'owner', value: 'walter', src: 'told' })
  const brief = JSON.stringify(mem.forBrief({ max: 8 })); assert.ok(!/surprise/.test(brief), 'a private promise is counted, never quoted'); assert.match(brief, /1 private promise/); assert.match(brief, /spare iron/)
  const share = mem.recall({ q: 'surprise hideout owner promise', shareable: true }); assert.ok(share.items.every(i => i.kind !== 'promise' || /iron/.test(i.text)) && !JSON.stringify(share).includes('surprise') && !JSON.stringify(share).includes('hideout'))
  assert.match(JSON.stringify(mem.recall({ q: 'surprise' })), /surprise/, 'the player itself still remembers its private promise')
  // the journal reader takes only the kinds it understands: a chat line is not experience
  const jdir = tmp('journal-'); const day = new Date(c.t).toISOString().slice(0, 10)
  fs.writeFileSync(path.join(jdir, day + '.jsonl'), [ev(c, 'chat', { from: 'Walter', text: 'my password is hunter2, meet me at the base' }), ev(c, 'whimsy', { choice: 'vantage', note: 'private whim' }), ev(c, 'death', { cause: 'fell', pos: [1, 2, 3] })].map(x => JSON.stringify(x)).join('\n') + '\n')
  const { readJournal } = EX; const cur = { files: {} }; const r = readJournal({ dir: jdir, cursor: cur, admits: () => 'own', nowMs: c.t })
  assert.deepStrictEqual(r.events.map(x => x.e.k), ['death']); assert.strictEqual(r.skipped.kind, 2)
  // hostile input never escapes a plain record
  assert.strictEqual(mem.ingest({ at: new Date(c.t).toISOString(), k: 'abandon', subject: '../../etc/passwd', why: 'x' }).ok, true); assert.ok(!Object.keys(mem.data.facts).some(k => k.includes('..') || k.includes('/')))
  assert.strictEqual(mem.promise.make({ text: 'a long promise text here', to: '../walter' }).ok, false)
})

test('isolation: two players and two worlds never share a record; a copied file is set aside; an event naming another world or player is refused; no identity, no memory', () => {
  const c = clock(), dir = tmp('exp-iso-')
  const a = make({ dir, c, player: 'ozogo444' }).mem, b = make({ dir, c, player: 'smeo' }).mem, w2 = make({ dir, c, world: { id: 'level:8:other' } }).mem
  a.ingest(ev(c, 'abandon', { subject: 'site:secret-base', why: 'a private reason of Ozo' })); a.promise.make({ text: 'Ozo promised something private' })
  for (const other of [b, w2]) { assert.strictEqual(other.why('site:secret-base').verdict, 'unknown'); assert.strictEqual(other.recall({ q: 'private' }).items.length, 0); assert.strictEqual(other.promise.list().length, 0); assert.strictEqual(other.counts().episodes, 0) }
  assert.notStrictEqual(a.store.file, b.store.file); assert.notStrictEqual(a.store.file, w2.store.file); a.dispose(); b.dispose(); w2.dispose()
  // somebody copies Ozo's file over Smeo's (a backup restored into the wrong folder, a checkpoint of the wrong agent)
  fs.copyFileSync(a.store.file, b.store.file)
  const b2 = EX.open({ dir, world: W, player: 'smeo', now: c.now, saveDelayMs: 1e9 })
  assert.strictEqual(b2.store.status.quarantined.why, 'identity-mismatch'); assert.strictEqual(b2.counts().episodes, 0); assert.strictEqual(b2.why('site:secret-base').verdict, 'unknown'); assert.ok(!JSON.stringify(b2.data).includes('private reason'))
  assert.ok(fs.readdirSync(path.dirname(b.store.file)).some(f => /identity-mismatch/.test(f)), 'set aside, not merged and not deleted')
  // the same for a copied world
  fs.mkdirSync(path.dirname(w2.store.file), { recursive: true }); fs.copyFileSync(a.store.file, w2.store.file); const w3 = EX.open({ dir, world: { id: 'level:8:other' }, player: 'ozogo444', now: c.now, saveDelayMs: 1e9 }); assert.strictEqual(w3.store.status.quarantined.why, 'identity-mismatch'); assert.strictEqual(w3.counts().episodes, 0)
  assert.strictEqual(a.ingest({ at: new Date(c.t).toISOString(), k: 'abandon', subject: 'site:x', why: 'y', world: 'level:8:other' }).code, 'foreignWorld')
  assert.strictEqual(a.ingest({ at: new Date(c.t).toISOString(), k: 'abandon', subject: 'site:x', why: 'y', player: 'smeo' }).code, 'foreignPlayer')
  assert.strictEqual(a.data.rejected.foreignWorld, 1); assert.ok(!a.data.facts['site:x#status'])
  for (const bad of [{ id: 'unknown' }, { id: '' }, { id: 'world' }]) assert.throws(() => EX.open({ dir, world: bad, player: 'ozogo444' }), /real world id/)
  assert.throws(() => EX.open({ dir, world: W, player: 'unknown' }), /real player id/)
  // slugs that collide never share a file, and a path trick cannot leave the folder
  const x = EX.open({ dir, world: { id: 'Café' }, player: 'p1', saveDelayMs: 1e9 }), y = EX.open({ dir, world: { id: 'Cafe' }, player: 'p1', saveDelayMs: 1e9 }), z = EX.open({ dir, world: { id: '../../escape' }, player: '../../p', saveDelayMs: 1e9 })
  assert.notStrictEqual(x.store.file, y.store.file); assert.ok(z.store.file.startsWith(path.join(dir, 'consolidate')))
  // a newer format is read-only; a torn file starts clean and is set aside
  fs.writeFileSync(a.store.file, JSON.stringify({ ...JSON.parse(fs.readFileSync(a.store.file, 'utf8')), v: 99 })); const ro = EX.open({ dir, world: W, player: 'ozogo444', now: c.now, saveDelayMs: 1e9 })
  assert.strictEqual(ro.store.status.readOnly, true); assert.strictEqual(ro.store.save(), false)
  fs.writeFileSync(b.store.file, '{ torn'); const torn = EX.open({ dir, world: W, player: 'smeo', now: c.now, saveDelayMs: 1e9 }); assert.strictEqual(torn.store.status.quarantined.why, 'unreadable')
})

test('the ledger gives every journal event to exactly one world and player; history from before the ledger is unassigned', () => {
  const c = clock(), dir = tmp('ledger-'), L = EX.openLedger(dir, c.now)
  const t0 = c.t
  L.enter('A', 'ozo'); c.adv(HOUR); L.enter('A', 'ozo'); c.adv(HOUR)
  assert.strictEqual(L.data.sessions.length, 1, 'a restart in the same world is not a new session')
  L.enter('B', 'ozo'); c.adv(HOUR); L.enter('A', 'ozo'); c.adv(HOUR); L.enter('A', 'smeo')
  const at = (h) => t0 + h * HOUR + 1
  assert.strictEqual(L.admits('A', 'ozo', t0 - DAY), null); assert.strictEqual(L.admits('B', 'ozo', t0 - DAY), null); assert.strictEqual(L.admits('A', 'smeo', t0 - DAY), null)
  assert.strictEqual(L.admits('A', 'ozo', at(1)), 'own'); assert.strictEqual(L.admits('B', 'ozo', at(1)), null)
  assert.strictEqual(L.admits('B', 'ozo', at(2)), 'own'); assert.strictEqual(L.admits('A', 'ozo', at(2)), null)
  assert.strictEqual(L.admits('A', 'ozo', at(3)), 'own'); assert.strictEqual(L.admits('A', 'smeo', at(3)), null); assert.strictEqual(L.admits('A', 'smeo', at(4)), 'own'); assert.strictEqual(L.admits('A', 'ozo', at(4)), null)
  assert.ok(!fs.readFileSync(L.file, 'utf8').includes('"A"') && !fs.readFileSync(L.file, 'utf8').includes('ozo'), 'only hashes are stored')
  const again = EX.openLedger(dir, c.now); assert.strictEqual(again.data.sessions.length, 4, 'the ledger is on disk')
})

test('the journal rollup says what an abandon or a promise event was, so a salient one is readable', () => {
  const { rollup } = require('../brain/journal/rollup'), at = new Date().toISOString()
  const r = rollup([{ at, k: 'abandon', subject: 'site:x', why: 'flooded', sal: 1 }, { at, k: 'promise', to: 'walter', text: 'light the tunnel', vis: 'shared', sal: 1 }])
  assert.deepStrictEqual(r.salient.map(s => s.what), ['abandon site:x: flooded', 'promise to walter: light the tunnel'])
})

test('recall: strongest first, bounded, with evidence; stale beliefs say so; unknown is returned as unknown', () => {
  const { c, mem } = make({ places: () => PLACES })
  mem.ingest(ev(c, 'death', { cause: 'fell into lava', pos: [100, 40, 101], doing: 'mine' })); c.adv(HOUR)
  mem.ingest(ev(c, 'death', { cause: 'fell into lava', pos: [99, 40, 100] }))
  const r = mem.recall({ q: 'lava iron-east' })
  assert.strictEqual(r.verdict, 'found'); assert.ok(r.items.every(i => i.evidence.length >= 1)); assert.ok(r.items.length <= 8); assert.strictEqual(r.items[0].status, 'fresh')
  assert.strictEqual(mem.data.episodes[Object.keys(mem.data.episodes)[0]].n, 2, 'two deaths for the same cause here are one episode')
  c.adv(150 * DAY); const old = mem.recall({ q: 'lava' }); assert.ok(old.items.length === 0 || old.items.every(i => i.status !== 'fresh')); assert.strictEqual(mem.recall({ q: 'lava', includeStale: false }).items.length, 0)
  assert.strictEqual(mem.recall({ q: 'zzz' }).verdict, 'unknown'); assert.strictEqual(mem.recall({ max: 1000 }).items.length <= 20, true)
  assert.strictEqual(T.reasonKey('Lava at 10,64,3'), T.reasonKey('lava at 11,64,3'))
})

test('unowned journal history stays unassigned after ledger rotation and corruption', () => {
  const c = clock(), dir = tmp(), ledger = EX.openLedger(dir, c.now)
  ledger.enter('A', 'ozo')
  const t = c.t
  for (let i = 0; i < 401; i++) { c.adv(MIN); ledger.enter('world-' + i, 'ozo') }
  assert.strictEqual(ledger.admits('A', 'ozo', t), null)
  fs.writeFileSync(ledger.file, '{')
  const fresh = EX.openLedger(dir, c.now)
  fresh.enter('B', 'smeo')
  assert.strictEqual(fresh.admits('B', 'smeo', t), null)
})

test('default private promises do not leak into journal summaries', () => {
  const { rollup } = require('../brain/journal/rollup')
  const r = rollup([{ at: new Date().toISOString(), k: 'promise', text: 'private words', to: 'private recipient', sal: 1 }])
  assert.doesNotMatch(JSON.stringify(r), /private words|private recipient/)
})

test('an oversized journal record cannot block the following evidence', () => {
  const dir = tmp(), cursor = { files: {} }, at = new Date().toISOString()
  fs.writeFileSync(path.join(dir, at.slice(0, 10) + '.jsonl'), 'x'.repeat(300) + '\n' + JSON.stringify({ at, k: 'step', step: 'iron' }) + '\n')
  const events = []
  for (let i = 0; i < 6; i++) events.push(...EX.readJournal({ dir, cursor, admits: () => 'own', limits: { bytes: 128 } }).events)
  assert.deepStrictEqual(events.map(x => x.e.step), ['iron'])
})
