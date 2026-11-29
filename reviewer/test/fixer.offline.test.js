// lib/fixer.js offlineCheck: the fixer asks the offline test bed (tools/offline/bed.js in its working copy) to judge the change against main, and writes what it
// said into the pull request. No bed in the code, or a bed that cannot run, changes nothing but a line in the pull request.
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs'), os = require('os'), path = require('path')
const F = require('../lib/fixer')

const order = { key: 'flag-stuck', title: 'Stuck after a goto' }
test('offlineCheck: no bed in the working copy -> unavailable, and the run is never called', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fxoff-'))
  let called = false
  const r = F.offlineCheck(dir, order, () => { called = true; return { code: 0, out: '' } })
  assert.strictEqual(r.status, 'unavailable'); assert.match(r.reason, /no offline test bed/); assert.strictEqual(called, false)
})

test('offlineCheck: runs compare on the working copy against origin/main for this order, and reads its JSON answer; no answer -> unavailable with the output', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fxoff-'))
  fs.mkdirSync(path.join(dir, 'tools', 'offline'), { recursive: true }); fs.writeFileSync(path.join(dir, 'tools', 'offline', 'bed.js'), '')
  let seen = null
  const run = (cmd, args, o) => { seen = { cmd, args, o }; const out = args[args.indexOf('--json') + 1]; fs.writeFileSync(out, JSON.stringify({ status: 'worse', verdict: 'worse', why: ['2 scenarios went from pass to fail'], table: '| t |' })); return { code: 1, out: '' } }
  const r = F.offlineCheck(dir, order, run)
  assert.strictEqual(r.verdict, 'worse')
  assert.deepStrictEqual(seen.args.slice(1, 6), ['compare', '--candidate-dir', dir, '--baseline', 'origin/main'])
  assert.match(seen.args[seen.args.indexOf('--for-order') + 1], /flag-stuck/)
  assert.ok(seen.o.timeout >= 30 * 60000); assert.ok(!Object.keys(seen.o.env).some(k => /^GH_|TOKEN/.test(k)))
  const none = F.offlineCheck(dir, order, () => ({ code: 2, out: 'offline bed: boom' }))
  assert.strictEqual(none.status, 'unavailable'); assert.match(none.reason, /boom/)
})

test('prBody: the offline result is in the pull request, "not run" with its reason when the bed could not run', () => {
  const checked = { failedOnMain: ['test/x.test.js'], tests: ['test/x.test.js'], files: ['brain/a.js'], lines: 4 }
  const a = F.prBody({ o: order, answer: { rootCause: 'c', summary: 's' }, checked: { ...checked, offline: { status: 'unavailable', reason: "Walter's world is up" } }, hold: [] })
  assert.match(a, /## Offline scenarios/); assert.match(a, /Not run: Walter's world is up/)
  const b = F.prBody({ o: order, answer: { rootCause: 'c', summary: 's' }, checked: { ...checked, offline: { status: 'ok', verdict: 'ok', table: 'Verdict: **ok**' } }, hold: [] })
  assert.match(b, /Verdict: \*\*ok\*\*/)
  assert.doesNotMatch(F.prBody({ o: order, answer: {}, checked, hold: [] }), /Offline scenarios/)
})
