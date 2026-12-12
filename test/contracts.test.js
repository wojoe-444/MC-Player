// brain/contracts (issue #441): the typed records, their validation, and one correlation id from what was seen to how it ended through the real runlog and journal modules.
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs'), os = require('os'), path = require('path')
const EventEmitter = require('events')
const C = require('../brain/contracts')
const runlog = require('../brain/runlog')
const journal = require('../brain/journal')

const T0 = Date.parse('2026-12-11T10:00:00Z')
const good = (over = {}) => ({ v: 1, ev: 'outcome', cid: 'c-1-1', at: '2026-12-11T10:00:00.000Z', status: 'success', ...over })

test('validate: a good record passes; malformed ones say what is wrong; nothing throws', () => {
  assert.strictEqual(C.validate(good()).ok, true)
  assert.strictEqual(C.validate(good({ extra: 1 })).ok, true, 'an extra field is allowed (readers are tolerant)')
  assert.deepStrictEqual(C.validate(good({ extra: 1 })).extra, ['extra'])
  const bad = [null, 'x', [], {}, good({ v: 'one' }), good({ v: 0 }), good({ cid: 'a b' }), good({ cid: undefined }), good({ at: 'yesterday' }), good({ status: 'great' }), good({ status: undefined }), good({ ms: 'slow' }), good({ evidence: [1] }), { v: 1, ev: 'decision', cid: 'c-1-1', at: good().at, by: 'x' }]
  for (const b of bad) { const r = C.validate(b); assert.strictEqual(r.ok, false, JSON.stringify(b)); assert.ok(r.errors.length) }
  assert.match(C.validate({ v: 1, ev: 'decision', cid: 'c-1-1', at: good().at, by: 'x' }).errors.join(), /action: missing/)
})

test('unknown versions and kinds are skipped by readers with a reason, never guessed at', () => {
  assert.strictEqual(C.read(good({ v: 2 })).status, 'unknown-version')
  assert.strictEqual(C.read(good({ v: 2 })).rec, null)
  assert.strictEqual(C.read(good({ ev: 'telepathy' })).status, 'unknown-ev')
  assert.strictEqual(C.read('{not json').status, 'malformed')
  assert.strictEqual(C.read('{"v":1}').status, 'invalid')
  assert.strictEqual(C.read(JSON.stringify(good())).status, 'ok')
})

test('upgrade: an older record goes up one version at a time; a missing step leaves it unread', () => {
  const m = { 1: (r) => ({ ...r, v: 2, status: r.status === 'success' ? 'success' : 'failure' }), 2: (r) => ({ ...r, v: 3 }) }
  assert.strictEqual(C.upgrade({ v: 1, a: 1 }, m, 3).v, 3)
  assert.strictEqual(C.upgrade({ v: 1 }, { 1: (r) => ({ ...r, v: 2 }) }, 3), null)
  assert.strictEqual(C.upgrade({ v: 1 }, { 1: () => { throw new Error('x') } }, 2), null)
  assert.strictEqual(C.upgrade({ v: 1 }, { 1: (r) => r }, 2), null, 'a migration that does not raise v is refused')
  assert.strictEqual(C.upgrade(good()).v, 1, 'current version: unchanged')
})

test('scrub: only declared fields survive; secrets, chat, private messages and reasoning are removed; sizes are bounded', () => {
  const { rec, dropped } = C.scrub({
    v: 1, ev: 'decision', cid: 'c-1-1', at: good().at, by: 'autopilot', action: 'iron', why: 'bag has a pickaxe; Bearer abcdef0123456789xyz and mail me at walter@example.com',
    thinking: 'step by step I should ...', reasoning: 'x',
    args: { password: 'hunter2', apiKey: 'sk-ant-api03-ABCDEFGHIJKLMNOP', whisper: 'hi', msg: 'hello', chat: 'hello', ok: 'fine', nested: { authToken: 't', depth: { deeper: { deepest: 1 } } }, text: 'meet at base', note: '<Smeojy> come here' }
  })
  assert.deepStrictEqual(Object.keys(rec).sort(), ['action', 'args', 'at', 'by', 'cid', 'ev', 'v', 'why'])
  assert.strictEqual(rec.args.ok, 'fine'); assert.strictEqual(rec.args.note, '[private]')
  for (const k of ['password', 'apiKey', 'whisper', 'msg', 'chat', 'text']) assert.ok(!(k in rec.args), k)
  assert.deepStrictEqual(rec.args.nested, { depth: {} })
  assert.doesNotMatch(JSON.stringify(rec), /hunter2|sk-ant|abcdef0123|walter@example|step by step|meet at base/)
  assert.ok(dropped >= 8)
  const big = C.scrub({ v: 1, ev: 'observation', cid: 'c-1-1', at: good().at, source: 's', facts: Object.fromEntries(Array.from({ length: 40 }, (_, i) => ['k' + i, 'x'.repeat(500)])) })
  assert.ok(Object.keys(big.rec.facts).length <= 20); assert.ok(Object.values(big.rec.facts).every(s => s.length <= 80))
  assert.deepStrictEqual(C.scrub(null).rec, {})
})

function rig({ pid = 1000, limits, day = 4 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'contracts-'))
  const bot = new EventEmitter(); bot.username = 'OzoGo444'; bot.time = { day }
  bot.entity = { position: { x: 10.5, y: 64, z: 20.5 } }; bot.health = 20; bot.heldItem = null
  bot._ap = { G: { lastStep: null } }
  let clock = T0
  const api = { bot, statePath: (rel) => path.join(dir, rel), now: () => clock, log() {}, readCommit: () => 'aaaaaaaaa', readSubject: () => 's', registryFile: path.join(dir, 'none.json'), botNames: new Set(), traceLimits: limits }
  return {
    dir, bot, api, tick: (ms) => { clock += ms }, G: () => bot._ap.G,
    runlog: () => { const m = runlog(api); m.start(); return m }, journal: () => { const m = journal(api); m.start(); return m },
    trace: () => { try { return fs.readFileSync(path.join(dir, 'runlog', 'trace.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) } catch { return [] } },
    events: () => { try { return fs.readFileSync(path.join(dir, 'journal', '2026-12-11.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) } catch { return [] } }
  }
}

test('one correlation id carries an observation through the selected step to its outcome, in the trace file and in the journal', () => {
  const r = rig(), rl = r.runlog(), jr = r.journal()
  r.G().lastStep = 'iron'; rl._tick.hook()                         // the autopilot picks a step (runlog observes the property)
  r.tick(60000)
  r.G().onStepEnd({ step: 'iron', out: 'ok', ms: 60000 })          // goals.js reports how it ended (journal's hook closes the chain)
  const rows = r.trace()
  assert.deepStrictEqual(rows.map(x => x.ev), ['observation', 'decision', 'outcome'])
  assert.strictEqual(new Set(rows.map(x => x.cid)).size, 1, 'one cid')
  assert.deepStrictEqual(rows[0].facts, { pos: [10, 64, 20], hp: 20, day: 4 })
  assert.deepStrictEqual([rows[1].by, rows[1].action], ['runlog', 'iron'])
  assert.deepStrictEqual([rows[2].status, rows[2].verified, rows[2].ms], ['success', 'self', 60000], 'the step said ok: self-reported, not checked')
  assert.ok(rows.every(x => C.validate(x).ok))
  jr._tick.collect()
  const ev = r.events().filter(e => e.k === 'trace')
  assert.deepStrictEqual(ev.map(e => e.ev), ['observation', 'decision', 'outcome'])
  assert.ok(ev.every(e => e.cid === rows[0].cid))
  assert.strictEqual(r.events().filter(e => e.k === 'result').length, 1, 'the existing result event is still written')
  jr._tick.rollDate('2026-12-11')
  const day = JSON.parse(fs.readFileSync(path.join(r.dir, 'journal', '2026-12-11.day.json'), 'utf8'))
  assert.deepStrictEqual([day.trace.chains, day.trace.outcomes, day.trace.verified], [1, { success: 1 }, { self: 1 }])
  rl.stop(); jr.stop()
})

test('a failed step is salient; a step that never reports an end is closed as superseded when the next step starts', () => {
  const r = rig(), rl = r.runlog(), jr = r.journal()
  r.G().lastStep = 'iron'; rl._tick.hook()
  r.G().onStepEnd({ step: 'iron', out: 'timeout', ms: 240000, why: 'no path to the ore' })
  r.G().lastStep = 'craft'; r.G().lastStep = 'smelt'
  const out = r.trace().filter(x => x.ev === 'outcome')
  assert.deepStrictEqual(out.map(x => [x.action, x.status, x.verified]), [['iron', 'failure', 'self'], ['craft', 'unknown', 'none']])
  assert.match(out[1].why, /superseded by smelt/)
  jr._tick.collect()
  const sal = r.events().filter(e => e.k === 'trace' && e.sal)
  assert.deepStrictEqual(sal.map(e => e.why), ['no path to the ore'])
  rl.stop(); jr.stop()
})

test('hot reload: a reloaded runlog keeps the open chain, so the step still gets its outcome', () => {
  const r = rig(), rl = r.runlog(), jr = r.journal()
  r.G().lastStep = 'iron'; rl._tick.hook()
  const cid = r.trace()[0].cid
  rl.stop(); jr.stop()                                              // what brain/index.js reload does: stop, drop the require cache of the folder, register again
  for (const k of Object.keys(require.cache)) if (k.includes(path.join('brain', 'runlog') + path.sep) || k.includes(path.join('brain', 'journal') + path.sep)) delete require.cache[k]
  const rl2 = require('../brain/runlog')(r.api); rl2.start(); const jr2 = require('../brain/journal')(r.api); jr2.start()
  r.G().onStepEnd({ step: 'iron', out: 'ok', ms: 1000 })
  assert.deepStrictEqual(r.trace().filter(x => x.cid === cid).map(x => x.ev), ['observation', 'decision', 'outcome'])
  rl2.stop(); jr2.stop()
})

test('compatibility: a bot whose log has no trace file, an old journal reader and a bad trace line all keep working', () => {
  const r = rig(), jr = r.journal()
  fs.mkdirSync(path.join(r.dir, 'runlog'), { recursive: true })
  const lines = [JSON.stringify(good({ v: 2 })), '{torn', JSON.stringify(good({ ev: 'future-kind' })), JSON.stringify({ v: 1, ev: 'outcome' }), JSON.stringify(good({ at: new Date(T0).toISOString() }))]
  fs.writeFileSync(path.join(r.dir, 'runlog', 'trace.jsonl'), lines.join('\n') + '\n')
  jr._tick.collect()
  assert.deepStrictEqual(r.events().filter(e => e.k === 'trace').map(e => e.cid), ['c-1-1'])
  assert.deepStrictEqual(jr.status().traceSkipped, { 'unknown-version': 1, 'unknown-ev': 1, invalid: 1 })
  jr.stop()
})

test('the step hooks never throw into play, and an unhooked journal (no runlog module) just skips the outcome', () => {
  const r = rig(), jr = r.journal()
  assert.doesNotThrow(() => r.G().onStepEnd({ step: 'iron', out: 'ok', ms: 5 }))
  assert.doesNotThrow(() => r.G().onStepEnd(null))
  jr.stop()
})
