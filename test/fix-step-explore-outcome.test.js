// Work order step-explore, reopened after #391: 169 explore runs in a day and no run recorded an ok, fail or timeout. The explore run is the idle
// branch of G.step (brain/autopilot/goals.js, "nothing to do: exploring"): it calls explore() and never reports how it ended, so no stepEnd call
// reached the journal's result line. The same gap was closed for the idle walk home (#346, test/fix-step-home.test.js). This drives the real
// G.step with a made-up bot on open ground; only the navigator (S.goto) is a stub.
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs'), os = require('os'), path = require('path')
const { EventEmitter } = require('events')

// walk: what each go-to answers. abort: the go-to throws an abort, as a task cancelled by the scheduler does.
function rig({ walk = { ok: true }, abort = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fix-explore-out-'))
  const bot = new EventEmitter()
  bot.time = { day: 3, timeOfDay: 6000 }; bot.health = 20; bot.food = 20
  bot.entity = { position: { x: 985.5, y: 64, z: 2557.5 } }
  const walks = []
  const base = {
    bot, goals: { GoalXZ: function (x, z) { Object.assign(this, { x, z }) }, GoalNear: function () {} }, v: (x, y, z) => ({ x, y, z }),
    isNight: () => false, nightHold: false, skyVisible: () => true, dist: () => 99, check() {}, wait: async () => {}, count: () => 0,
    isAbort: (e) => !!(e && e.name === 'Abort'),
    goto: async (goal) => {
      walks.push({ x: goal.x, z: goal.z })
      if (abort) throw Object.assign(new Error('aborted'), { name: 'Abort' })
      return { ...walk }
    },
  }
  const S = new Proxy(base, { get: (t, k) => (k in t ? t[k] : () => 0) })
  const api = { statePath: (f) => path.join(dir, f), profile: { get: () => ({ role: 'hillclimber', steps: null }) } }
  const G = require('../brain/autopilot/goals')(S, {}, api, () => {})
  G.steps.length = 0                                  // no routine step is due: the idle branch runs
  const ended = []
  G.onStepEnd = (r) => ended.push(r)
  return { G, walks, ended }
}

test('the idle explore run reports ok when its walk arrives', async () => {
  const r = rig({ walk: { ok: true } })
  await r.G.step()
  assert.equal(r.G.lastStep, 'explore', 'the idle branch did not run explore')
  assert.equal(r.walks.length, 1, 'explore did not walk')
  assert.deepStrictEqual(r.ended.map(x => [x.step, x.out]), [['explore', 'ok']],
    'the idle explore run never reported how it ended (the journal shows 0 ok and 0 fail for step explore)')
})

test('the idle explore run reports fail, with the reason, when no heading can be walked', async () => {
  const r = rig({ walk: { ok: false, err: 'nopath' } })
  await r.G.step()
  assert.equal(r.walks.length, 8, 'explore did not try all 8 headings')
  assert.deepStrictEqual(r.ended.map(x => [x.step, x.out]), [['explore', 'fail']],
    'a run that walked nowhere was not reported as a failure')
  assert.match(String(r.ended[0] && r.ended[0].why), /nopath/, 'the reason no heading was walked is not recorded: ' + (r.ended[0] && r.ended[0].why))
})

test('an idle explore run that is aborted reports aborted and lets the abort through', async () => {
  const r = rig({ abort: true })
  await assert.rejects(r.G.step(), { name: 'Abort' }, 'the abort was swallowed')
  assert.deepStrictEqual(r.ended.map(x => [x.step, x.out]), [['explore', 'aborted']], 'the aborted explore run was not reported')
})
