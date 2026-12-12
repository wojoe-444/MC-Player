// Issue #445: the retry policy on the REAL picker (brain/autopilot/goals.js G.pick / G.step with retries.js, commit.js, missions.js). The world is a plain object and a fake clock;
// the skill contract is a stand-in that holds the results a step "produced". No bot, no server, no live state, no network.
//   acceptance 1: unchanged retries and longer cycles across steps are detected; a distinct approach is tried or the step is suspended with a reason
//   acceptance 2: a route, inventory or terrain change reopens it; retries are bounded and do not starve unrelated work, survival or free time
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs'), path = require('path')
const { rig, MIN, T0 } = require('./autopilot.retry.helpers')

// every rig patches the global Date.now to its own clock: run one at a time (the counts stay readable after it closes)
const solo = async (opts, f) => { const r = rig(opts); try { await f(r) } finally { r.close() } return r }
const abort = () => Object.assign(new Error('aborted'), { name: 'AbortError' })
// iron wants a stone pickaxe that nothing in this world makes: the loop the policy exists for
const ironNeedsPickaxe = ({ step, w, reject }) => [
  step('eat', () => w.food <= 4, () => { w.food = 12 }, { cost: 4000 }),
  step('iron', () => w.tier >= 1 && (w.bag.raw_iron || 0) < 32, () => {
    if (!w.bag.stone_pickaxe) { reject('gather', 'missing-tool', { need: ['stone_pickaxe'], recover: { kind: 'craft', item: 'stone_pickaxe' }, why: 'needs one of stone_pickaxe' }); return false }
    w.bag.raw_iron += 2; return true
  }, { cool: 15000, cost: 30000 }),
  step('torches', () => w.bag.torch < 12, () => { w.bag.torch = 24 }),
  step('storage', () => !!w.store, () => { w.bag.cobblestone++ }, { cool: 60000, cost: 30000 }),
  step('whimsy', () => !!w.free, () => { w.freeRuns = (w.freeRuns || 0) + 1 }, { cool: 20 * MIN, cost: 30000 }),
]

test('without the opt-in nothing changes: same picks, no checkpoint, nothing read', async () => {
  const r = rig({ steps: ironNeedsPickaxe })
  try {
    r.w.store = true
    for (let i = 0; i < 8; i++) { const plain = r.G.pickPlain(); assert.equal(r.G.pick(), plain); await r.G.step() }
    assert.equal(r.file(), null); assert.equal(r.retry.status().ready, false); assert.equal(r.retry.status().mode, 'off')
    assert.ok(r.count('iron') >= 1)
  } finally { r.close() }
})

test('a step whose contract says "missing tool" is held until the tool arrives: a few tries in three hours, not one every five minutes; unrelated work runs as before', async () => {
  const until = T0 + 3 * 60 * MIN
  const plain = await solo({ steps: ironNeedsPickaxe }, async (r) => { r.w.store = true; r.w.free = true; await r.play(until, { max: 2000 }) })
  const held = rig({ steps: ironNeedsPickaxe })
  try {
    held.w.store = true; held.w.free = true; held.on()
    await held.play(until + 3000, { max: 2000 })
    assert.ok(plain.count('iron') >= 20, `plain retries as the loop detector allows: ${plain.count('iron')}`)
    assert.ok(held.count('iron') <= 8, `held: ${held.count('iron')}`)
    assert.ok(held.count('storage') >= plain.count('storage') - 1, `storage ${held.count('storage')} vs ${plain.count('storage')}`)
    assert.ok(held.count('whimsy') >= plain.count('whimsy') - 1, 'free time is not touched')
    const st = held.retry.status()
    assert.equal(st.held.length, 1); assert.equal(st.held[0].step, 'iron'); assert.match(st.held[0].reason, /iron cannot run \(missing-tool: needs one of stone_pickaxe\)/)
  } finally { held.close() }
})

test('the tool arriving reopens the step at once: the held step runs again on the next pick and succeeds', async () => {
  const r = rig({ steps: ironNeedsPickaxe })
  try {
    r.on(); await r.G.step()
    assert.equal(r.count('iron'), 1); assert.equal(r.retry.status().held.length, 1)
    r.clock.t += 40000                                               // the step's own cooldown is over; the hold is not
    assert.notEqual(r.G.pick() && r.G.pick().id, 'iron')
    r.w.bag.stone_pickaxe = 1; r.clock.t += 2000
    assert.equal(r.G.pick().id, 'iron', 'the named tool is in the bag')
    await r.G.step(); assert.equal(r.w.bag.raw_iron, 2); assert.equal(r.retry.status().held.length, 0)
    assert.equal(r.retry.status().stats.reopenedBy.inventory, 1)
  } finally { r.close() }
})

test('a distinct approach first: the step that supplies the missing tool is promoted over incidental work; survival still goes first', async () => {
  const list = ({ step, w, reject }) => [
    step('eat', () => w.food <= 4, () => { w.food = 12 }, { cost: 4000 }),
    step('iron', () => w.tier >= 1, () => { reject('gather', 'missing-tool', { need: ['stone_pickaxe'], recover: { kind: 'craft', item: 'stone_pickaxe' } }); return false }, { cool: 15000 }),
    step('storage', () => true, () => {}, { cool: 1000 }),
    step('stone-tools', () => !w.bag.stone_pickaxe, () => { w.bag.stone_pickaxe = 1 }),
  ]
  await solo({ steps: list }, async (plain) => { await plain.G.step(); assert.equal(plain.G.pick().id, 'storage', 'plain: the next step in the list') })
  const r = rig({ steps: list })
  try {
    r.on(); await r.G.step()
    assert.equal(r.G.pick().id, 'stone-tools', 'the step that makes the pickaxe comes before storage')
    r.w.food = 3; assert.equal(r.G.pick().id, 'eat', 'never over a survival step')
    r.w.food = 12; await r.G.step(); assert.equal(r.w.bag.stone_pickaxe, 1)
    assert.equal(r.G.pick().id, 'iron', 'and the tool reopens iron')
  } finally { r.close() }
})

test('a place-dependent failure tries one walk somewhere new, then waits: bounded explores and attempts over three hours', async () => {
  const list = ({ step, w, reject }) => [
    step('wood', () => (w.bag.log || 0) < 4, () => { reject('gather', 'no-target', { why: 'none of the matching blocks is in view' }); return false }, { cool: 20000, cost: 20000 }),
    step('torches', () => w.bag.torch < 12, () => { w.bag.torch = 24 }),
  ]
  const until = T0 + 3 * 60 * MIN
  const plain = await solo({ steps: list }, (r) => r.play(until, { max: 2000 }))
  const r = rig({ steps: list })
  try {
    r.on(); await r.play(until + 3000, { max: 2000 })
    assert.ok(plain.count('wood') >= 15, `plain: ${plain.count('wood')}`)
    assert.ok(r.count('wood') <= 12, `with the policy: ${r.count('wood')}`)
    const ex0 = r.retry.status().counters.explored; assert.ok(ex0 >= 1 && ex0 <= 9, `explores: ${ex0}`)
    const ex = r.gotos.filter(g => g.z != null && g.y == null)
    assert.ok(ex.length >= 1, 'the walk really went somewhere (a GoalXZ)')
  } finally { r.close() }
})

test('a retry after a route change is allowed, an unchanged one is not (the same failure, the bot has not moved)', async () => {
  const list = ({ step, w, reject }) => [step('wood', () => true, () => { reject('gather', 'no-target'); return false }, { cool: 1000, cost: 1000 })]
  const r = rig({ steps: list })
  try {
    r.on(); await r.G.step()
    r.clock.t += 5000
    r.w.night = true
    assert.equal(r.retry.approachFor('wood'), null)
    r.w.night = false
    const role = r.G.role
    r.G.role = 'assistant'
    r.G.roleSteps = new Set(['wood'])
    assert.equal(r.G.pick(), null, 'an assistant cannot be sent on a synthetic exploration')
    r.G.role = role
    r.G.roleSteps = null
    assert.equal(r.G.pick().id, 'retry-explore', 'the distinct approach is offered first (and only once)'); r.retry._policy().takeApproach('wood')
    assert.equal(r.G.pick(), null, 'held: nothing changed'); assert.match(r.retry.status().held[0].reason, /route \/ terrain to change/)
    r.w.pos = { x: 12, y: 64, z: 5 }; r.clock.t += 2000; assert.equal(r.G.pick(), null, '13 blocks: the same route')
    r.w.pos = { x: 30, y: 64, z: 5 }; r.clock.t += 2000; assert.equal(r.G.pick().id, 'wood', '30 blocks away')
  } finally { r.close() }
})

test('a terrain change at the same place and a new kind of item both reopen a "no effect" step; junk and eating do not', async () => {
  const list = ({ step, w }) => [step('tidy', () => true, () => false, { cool: 1000, cost: 1000 })]
  const r = rig({ steps: list })
  try {
    r.S.canSee = b => !['hidden_ore', 'other_hidden'].includes(b.name)
    r.w.blocks['2,64,0'] = 'hidden_ore'
    r.on(); await r.G.step(); r.clock.t += 5000
    assert.ok(r.G.pick(), 'one free retry'); await r.G.step(); r.clock.t += 20000
    r.retry._policy().takeApproach('tidy')
    assert.equal(r.G.pick(), null, 'held after the second unchanged failure'); assert.match(r.retry.status().held[0].reason, /ran 2 time/)
    r.w.bag.cobblestone = 30; r.w.bag.torch -= 3; r.clock.t += 2000; assert.equal(r.G.pick(), null, 'junk and a spent torch change nothing that matters')
    r.w.blocks['2,64,0'] = 'other_hidden'
    r.clock.t += 2000
    assert.equal(r.G.pick(), null, 'a change behind a wall cannot reopen a hold')
    r.clock.t += 2000; r.w.blocks['1,64,0'] = 'oak_log'; r.clock.t += 2000
    assert.equal(r.G.pick().id, 'tidy', 'a block next to it changed')
    await r.G.step(); r.clock.t += 20000
    assert.ok(r.G.pick(), 'a changed world earns a fresh free retry'); await r.G.step(); r.clock.t += 20000; r.retry._policy().takeApproach('tidy')
    assert.equal(r.G.pick(), null, 'and then the hold again'); r.clock.t += 2000; r.w.bag.diamond = 1; r.clock.t += 2000
    assert.equal(r.G.pick().id, 'tidy', 'a new kind of item')
  } finally { r.close() }
})

test('interruptions are not failures: two aborts leave the step free; a held step stays held through unrelated aborts', async () => {
  let n = 0
  const list = ({ step, w, reject }) => [
    step('iron', () => true, () => { if (n++ < 2) throw abort(); reject('gather', 'no-target'); return false }, { cool: 1000, cost: 5000 }),
    step('torches', () => w.bag.torch < 12, () => { w.bag.torch = 24 }),
  ]
  const r = rig({ steps: list })
  try {
    r.on()
    for (let i = 0; i < 2; i++) { await assert.rejects(r.G.step(), (e) => e.name === 'AbortError'); r.clock.t += 5000 }      // (a step picked four times in a row with the bag unchanged is parked by G.step's own loop detector)
    assert.equal(r.retry.status().held.length, 0); assert.equal(r.retry.status().stats.transient, 2)
    assert.equal(r.G.pick().id, 'iron'); await r.G.step()
    assert.equal(r.retry.status().held.length, 1, 'a real failure after the aborts is held')
    r.w.bag.torch = 3; await r.G.step()                              // torches ran in between
    assert.equal(r.retry.status().held.length, 1)
  } finally { r.close() }
})

test('survival and free time are never held, never displaced, and run as often as without the policy', async () => {
  const list = ({ step, w, reject }) => [
    step('eat', () => w.food <= 4, () => { w.food = w.food + 0; return false }, { cost: 3000, cool: 2000 }),
    step('iron', () => true, () => { reject('gather', 'no-target'); return false }, { cool: 1000, cost: 3000 }),
    step('whimsy', () => true, () => false, { cool: 1000, cost: 3000 }),
  ]
  const plain = await solo({ steps: list }, async (x) => { x.w.food = 3; await x.play(T0 + 30 * MIN, { max: 400 }) })
  const r = rig({ steps: list })
  try {
    r.w.food = 3; r.on()
    await r.play(T0 + 30 * MIN + 3000, { max: 400 })
    assert.equal(r.retry.status().held.filter(h => h.step !== 'iron').length, 0, 'eat and whimsy fail every time and are never held')
    assert.ok(r.count('eat') >= plain.count('eat') - 2 && r.count('whimsy') >= plain.count('whimsy') - 2, `eat ${r.count('eat')}/${plain.count('eat')} whimsy ${r.count('whimsy')}/${plain.count('whimsy')}`)
    assert.ok(r.count('iron') < plain.count('iron'), `iron ${r.count('iron')} vs ${plain.count('iron')}`)
  } finally { r.close() }
})

test('a held step does not make the picker wait for it: a committed step that is held releases the step it was holding back', async () => {
  const list = ({ step, w, reject }) => [
    step('storage', () => true, () => {}, { cool: 1000 }),
    step('stash', () => true, () => { reject('store', 'forbidden', { why: 'ask first' }); return false }, { cool: 1000 }),
  ]
  const r = rig({ steps: list })
  try {
    r.on()
    for (const id of ['storage', 'stash', 'storage', 'stash']) r.G.commit.note(id)
    assert.equal(r.G.commit.active.id, 'stash'); assert.equal(r.G.commit.active.over, 'storage')
    assert.equal(r.G.pickPlain().id, 'stash', 'committed: storage is passed over while stash wants to run')
    await r.G.step(); r.clock.t += 5000
    assert.equal(r.retry.status().held[0].step, 'stash')
    assert.equal(r.G.pickPlain().id, 'storage', 'stash is held, so it does not want to run, and storage is not kept waiting')
  } finally { r.close() }
})

test('a cycle across three steps, each walking the bot far away and finding nothing, is found after two passes and the steps are held with the sequence', async () => {
  let k = 0
  const walk = (x) => ({ step, w }) => 0
  const list = ({ step, w }) => ['wood', 'stone', 'coal'].map((id, i) => step(id, () => true, () => { w.pos = { x: 60 * (i + 1), y: 64, z: 0 }; return false }, { cool: 1000, cost: 5000 }))
  const plain = await solo({ steps: list }, (x) => x.play(T0 + 40 * MIN, { max: 300 }))
  const r = rig({ steps: list })
  try {
    r.on(); await r.play(T0 + 40 * MIN + 3000, { max: 300 })
    const total = (x) => x.count('wood') + x.count('stone') + x.count('coal')
    assert.ok(total(plain) >= 40, `plain loops: ${total(plain)}`)
    assert.ok(total(r) <= 15 && total(r) * 2 <= total(plain), `with the policy: ${total(r)} (plain ${total(plain)})`)
    const held = r.retry.status().held
    assert.ok(held.length >= 1 && held.every(h => /cycle|nothing changing|attempts/.test(h.reason)), JSON.stringify(held))
    assert.ok(r.retry.status().stats.cycles + r.retry.status().stats.suspended >= 1)
  } finally { r.close() }
})

test('shadow mode records what it would hold and changes nothing: the picks are the plain ones', async () => {
  const plain = await solo({ steps: ironNeedsPickaxe }, (x) => x.play(T0 + 60 * MIN, { max: 600 }))
  const r = rig({ steps: ironNeedsPickaxe })
  try {
    r.on('shadow'); await r.play(T0 + 60 * MIN + 3000, { max: 600 })
    assert.ok(Math.abs(r.count('iron') - plain.count('iron')) <= 1, `${r.count('iron')} vs ${plain.count('iron')}`)
    assert.ok(r.retry.status().counters.shadow >= 1, 'it saw what it would have held'); assert.equal(r.retry.holds('iron'), null)
    assert.ok(r.G.log.some(l => /would hold iron/.test(l)))
  } finally { r.close() }
})

test('"off" wins over "on": the file, the environment, and three errors in a row all return the plain picker', async () => {
  const r = rig({ steps: ironNeedsPickaxe })
  try {
    r.on(); await r.G.step(); assert.equal(r.retry.status().held.length, 1)
    fs.writeFileSync(path.join(r.dir, 'retry-off'), ''); r.clock.t += 3000
    assert.equal(r.retry.status().mode, 'off'); r.clock.t += 40000; assert.equal(r.G.pick().id, 'iron', 'the hold is not applied')
    fs.unlinkSync(path.join(r.dir, 'retry-off')); r.clock.t += 3000; assert.equal(r.retry.status().mode, 'on')
    r.retry.fault(new Error('1')); r.retry.fault(new Error('2')); r.retry.fault(new Error('3'))
    assert.equal(r.retry.status().tripped, true); assert.equal(r.retry.status().mode, 'off'); assert.equal(r.G.pick().id, 'iron')
  } finally { r.close() }
})

test('the checkpoint: a restart does not hand the held step a fresh try; another bot\'s or a corrupt file is ignored safely', async () => {
  const a = rig({ steps: ironNeedsPickaxe })
  let dir, clock
  try { a.on(); await a.G.step(); assert.equal(a.file().policy.keys[0].step, 'iron'); assert.equal(a.file().bot, 'OzoGo444'); dir = a.dir; clock = a.clock } finally { a.close() }
  const b = rig({ steps: ironNeedsPickaxe, dir, clock, pid: 200 })
  try {
    b.on(); clock.t += 40000
    for (let i = 0; i < 3; i++) await b.G.step()
    assert.equal(b.count('iron'), 0, 'held across the restart'); assert.equal(b.retry.status().lastLoad.restored, 1)
    b.w.bag.stone_pickaxe = 1; await b.G.step(); assert.equal(b.count('iron'), 1)
  } finally { b.close() }
  const c = rig({ steps: ironNeedsPickaxe, dir, clock, name: 'Smeo444' })
  try { c.on(); clock.t += 40000; fs.writeFileSync(path.join(dir, 'autopilot-retry.json'), JSON.stringify({ v: 1, bot: 'OzoGo444', saved: clock.t, policy: { v: 1, keys: [{ step: 'iron', cls: 'unavailable', code: 'missing-tool', since: clock.t, at: clock.t, until: clock.t + 900000, blocked: true }] } })); await c.G.step(); assert.equal(c.count('iron'), 1, 'another bot\'s holds are not ours'); assert.match(c.retry.status().lastLoad.discarded, /another bot/) } finally { c.close() }
  const d = rig({ steps: ironNeedsPickaxe, dir, clock })
  try { fs.writeFileSync(path.join(dir, 'autopilot-retry.json'), '{not json'); d.on(); await d.G.step(); assert.ok(fs.existsSync(path.join(dir, 'autopilot-retry.json.corrupt'))); assert.equal(d.count('iron'), 1) } finally { d.close() }
})

test('missions: a mission whose only step is held ends, naming the step and the reason, instead of idling to its budget; the explore for it is the mission\'s own work', async () => {
  const list = ({ step, w, reject }) => [
    step('eat', () => w.food <= 4, () => { w.food = 12 }, { cost: 4000 }),
    step('iron', () => (w.bag.raw_iron || 0) < 32, () => { reject('gather', 'no-target', { why: 'no ore in view' }); return false }, { cool: 15000, cost: 30000 }),
    step('torches', () => w.bag.torch < 12, () => { w.bag.torch = 24 }),
    step('whimsy', () => !!w.free, () => {}, { cool: 20 * MIN }),
  ]
  const r = rig({ steps: list })
  try {
    r.on(); r.missionsOn()
    assert.equal(r.mission.begin('iron-expedition').ok, true)
    await r.play(T0 + 90 * MIN, { max: 800, stop: () => !r.mission.status().active })
    const st = r.mission.status()
    assert.equal(st.active, null, 'the mission ended')
    const h = st.history[st.history.length - 1]
    assert.ok(/held|without progress|failures/.test(h.why) || /held/.test(h.why), h.why)
    assert.ok(r.count('iron') <= 8, `iron ran ${r.count('iron')} times`)
    assert.equal(st.ledger.allowed, 0, 'no incidental turn was spent on the policy\'s own explore')
    assert.ok(r.clock.t - T0 < 60 * MIN, 'bounded')
  } finally { r.close() }
})

test('missions: when the policy holds the leaf and nothing else changes, the mission ends after ten minutes with the hold\'s reason', async () => {
  const list = ({ step, w, reject }) => [
    step('iron', () => (w.bag.raw_iron || 0) < 32, () => { reject('gather', 'missing-tool', { need: ['stone_pickaxe'], why: 'needs one of stone_pickaxe' }); return false }, { cool: 15000, cost: 30000 }),
    step('torches', () => w.bag.torch < 12, () => { w.bag.torch = 24 }),
  ]
  const r = rig({ steps: list })
  try {
    r.on(); r.missionsOn(); r.mission.begin('iron-expedition')
    await r.play(T0 + 60 * MIN, { max: 800, stop: () => !r.mission.status().active })
    const h = r.mission.status().history.pop()
    assert.match(h.why, /its step iron is held: iron cannot run \(missing-tool/); assert.equal(h.status, 'failed')
    assert.equal(r.count('iron'), 1, 'one real attempt, then the hold')
    const mins = (r.clock.t - T0) / MIN; assert.ok(mins >= 9 && mins <= 20, `ended after ${mins.toFixed(1)} min`)
    assert.ok(r.G.pick() === null || r.G.pick().id !== 'mission-hold', 'the plain picker is back')
  } finally { r.close() }
})

test('the trace tells why: the step the picker wanted, the exclusion with its rule, the reason, and the evidence (only existing record kinds, at most a few a minute)', async () => {
  const r = rig({ steps: ironNeedsPickaxe, trace: true })
  try {
    r.on(); await r.G.step()
    const rows = r.traceRows(), kinds = rows.map(x => x.ev)
    for (const k of ['observation', 'decision', 'candidate', 'exclusion', 'selection', 'outcome']) assert.ok(kinds.includes(k), `${k} in ${kinds.join(',')}`)
    const ex = rows.find(x => x.ev === 'exclusion'), sel = rows.find(x => x.ev === 'selection'), out = rows.filter(x => x.ev === 'outcome').pop()
    assert.equal(ex.rule, 'unavailable'); assert.match(String(ex.why), /missing-tool/); assert.equal(sel.basis, 'retry-unavailable')
    assert.equal(out.verified, 'self'); assert.equal(out.status, 'failure')
  } finally { r.close() }
  const noTrace = rig({ steps: ironNeedsPickaxe })
  try { noTrace.on(); await noTrace.G.step(); assert.equal(noTrace.retry.status().held.length, 1, 'with no recorder the policy is the same') } finally { noTrace.close() }
})

test('wood recovers at the next eligible pick after a visible log or a wood gain during a long hold', async () => {
  for (const [source, name] of [['sighting', 'birch_log'], ['bag', 'oak_log'], ['sighting', 'crimson_stem'], ['bag', 'stripped_warped_hyphae']]) {
    let available = false
    const steps = ({ step, w, reject }) => [
      step('wood', () => !w.done, () => {
        if (!available) { reject('gather', 'no-target'); return false }
        w.done = true; w.bag.oak_log = 8
      }, { cool: 20000 }),
      step('storage', () => true, () => {}, { cool: 60000 }),
    ]
    await solo({ steps }, async r => {
      r.on()
      await r.play(T0 + 180 * MIN, { max: 4000 })
      assert.ok(r.clock.t >= T0 + 180 * MIN)
      assert.ok(r.retry.holds('wood')?.escalated)
      assert.ok(r.retry.status().counters.explored <= 3)
      const key = [r.w.pos.x, r.w.pos.y, r.w.pos.z].map(Math.floor).join(',')
      r.w.blocks[key] = 'birch_log'
      r.S.canSee = b => b.name !== 'birch_log'
      r.w.bag.apple = 1
      r.clock.t += 3000
      assert.ok(r.retry.blocks('wood'), 'hidden logs and fruit cannot reopen')
      for (const stem of ['pumpkin_stem', 'melon_stem', 'attached_pumpkin_stem', 'attached_melon_stem', 'mushroom_stem', 'big_dripleaf_stem']) {
        r.w.blocks[key] = stem
        if (stem === 'mushroom_stem') r.w.bag[stem] = 1
        r.clock.t += 3000
        assert.notEqual(r.G.pick()?.id, 'wood', stem)
        assert.ok(r.retry.holds('wood')?.escalated, stem)
      }
      available = true
      if (source === 'sighting') { r.S.canSee = () => true; r.w.blocks[key] = name }
      else r.w.bag[name] = 1
      r.clock.t += 3000
      assert.equal(r.G.pick().id, 'wood', source)
      await r.G.step()
      assert.equal(r.w.done, true)
      assert.equal(r.retry.holds('wood'), null)
    })
  }
})

const dryWood = ({ step, w, reject }) => [
  step('wood', () => !w.done, () => {
    if (!w.available) { reject('gather', 'unreachable'); return false }
    w.done = true; w.bag.oak_log = 8
  }, { cool: 20000 }),
  step('storage', () => true, () => {}, { cool: 60000 }),
]

test('an overdue checkpoint admits one wood probe and keeps escalation on failure', async () => {
  const a = await solo({ steps: dryWood }, async r => {
    r.on()
    await r.play(T0 + 180 * MIN, { max: 4000 })
    const held = r.retry.holds('wood')
    assert.ok(held?.escalated)
    r.clock.t = held.until
  })
  await solo({ steps: dryWood, dir: a.dir, world: a.w, clock: a.clock }, async r => {
    r.on()
    r.w.pos.x += 50
    r.w.bag.apple = 1
    assert.equal(r.G.pick()?.id, 'wood')
    assert.equal(r.retry.status().stats.reopenedBy.expired, 1)
    await r.G.step()
    assert.equal(r.count('wood'), 1)
    const held = r.retry.holds('wood')
    assert.ok(held?.escalated)
    assert.equal(held.until, r.clock.t + 45 * MIN)
    r.clock.t += MIN
    r.w.pos.x += 50
    assert.notEqual(r.G.pick()?.id, 'wood')
  })
})

test('a failed sighting stays spent through expiry and restart, even when the next view comes with planks', async () => {
  const a = await solo({ steps: dryWood }, async r => {
    r.on()
    await r.play(T0 + 180 * MIN, { max: 4000 })
    const held = r.retry.holds('wood')
    assert.ok(held?.escalated)
    const since = held.since
    const key = [r.w.pos.x, r.w.pos.y, r.w.pos.z].map(Math.floor).join(',')
    r.w.blocks[key] = 'birch_log'
    r.clock.t += MIN
    assert.equal(r.G.pick()?.id, 'wood')
    await r.G.step()
    assert.ok(r.retry.holds('wood')?.escalated)
    assert.equal(r.retry.holds('wood').since, since)
    delete r.w.blocks[key]
    r.clock.t = r.retry.holds('wood').until
    await r.G.step()
    assert.equal(r.retry.holds('wood').fp.visibleLog, false)
  })
  await solo({ steps: dryWood, dir: a.dir, world: a.w, clock: a.clock }, async r => {
    r.on()
    const key = [r.w.pos.x, r.w.pos.y, r.w.pos.z].map(Math.floor).join(',')
    r.w.blocks[key] = 'birch_log'
    r.clock.t += MIN
    assert.notEqual(r.G.pick()?.id, 'wood')
    assert.ok(r.retry.holds('wood')?.escalated)
    r.w.bag.oak_planks++
    r.w.available = true
    r.clock.t += 3000
    assert.equal(r.G.pick()?.id, 'wood')
    await r.G.step()
    assert.ok(r.w.done)
    assert.equal(r.retry.holds('wood'), null)
  })
})

test('a persistent checkpoint read error leaves the original intact, including on dispose', async () => {
  const a = await solo({ steps: ironNeedsPickaxe }, async r => { r.on(); await r.G.step() })
  const file = a.api.statePath('autopilot-retry.json'), original = fs.readFileSync(file)
  const read = fs.readFileSync
  let attempts = 0
  try {
    fs.readFileSync = function (src, ...args) {
      if (src === file) { attempts++; throw Object.assign(new Error('locked'), { code: 'EACCES' }) }
      return read(src, ...args)
    }
    await solo({ steps: ironNeedsPickaxe, dir: a.dir, clock: a.clock }, async r => {
      r.on(); await r.G.step()
      assert.equal(r.count('iron'), 1, 'the picker fails open')
      assert.deepEqual(r.retry.status().lastLoad, { readError: 'EACCES' })
    })
  } finally { fs.readFileSync = read }
  assert.equal(attempts, 2)
  assert.deepEqual(fs.readFileSync(file), original)
  assert.ok(!fs.existsSync(file + '.corrupt'))
})

test('one sharing violation during checkpoint replacement does not lose the new hold', async () => {
  await solo({ steps: ironNeedsPickaxe }, async r => {
    const rename = fs.renameSync
    let attempts = 0
    try {
      fs.renameSync = function (src, dest) {
        if (dest === r.api.statePath('autopilot-retry.json') && ++attempts === 1) throw Object.assign(new Error('busy'), { code: 'EPERM' })
        return rename(src, dest)
      }
      r.on(); await r.G.step()
      assert.equal(attempts, 2)
      assert.equal(r.file().policy.keys[0].step, 'iron')
    } finally { fs.renameSync = rename }
  })
})
