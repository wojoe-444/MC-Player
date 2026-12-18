'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { Vec3 } = require('vec3')
const ladder = require('../brain/autopilot/ladder')
const v = (...args) => new Vec3(...args)
const shaft = { entry: [0, 64, 0], bottom: [0, 16, 0], expedition: true }

function fixture (t) {
  let now = 0
  const writes = [], walks = []
  const bot = Object.assign(new EventEmitter(), {
    entity: { position: v(0.5, 16, 0.5), yaw: 0 }, controlState: {},
    async lookAt () {},
    clearControlStates () { writes.push('clear'); bot.controlState = {} },
    setControlState (k, value) { writes.push([k, value]); bot.controlState[k] = value }
  })
  t.mock.method(Date, 'now', () => now)
  t.mock.method(global, 'setTimeout', (done, ms) => {
    now += ms
    bot.tick?.(now)
    done()
  })
  const S = {
    ctx: {}, flo: p => p.floored(), dist: p => bot.entity.position.distanceTo(p), isLiquid: () => false,
    block: p => p.y === 15 ? { name: 'stone', boundingBox: 'block' } : { name: 'ladder', boundingBox: 'empty' },
    async goto (goal) { walks.push(goal); bot.entity.position = goal.offset(0.5, 0, 0.5) }
  }
  const L = ladder(bot, S, { GoalBlock: Vec3 }, v, () => {})
  function takeover () {
    bot.emit('goal_updated', {})
    bot.emit('goal_updated', null)
    bot.controlState = { forward: true, sneak: true }
    writes.length = 0
  }
  t.after(() => assert.equal(bot.listenerCount('goal_updated'), 0))
  return { bot, S, L, writes, walks, takeover, ride: opts => L.rideTo(shaft, 20, 15000, opts) }
}

for (const phase of ['centre', 'repair', 'aim', 'tick', 're-entry', 'settle']) {
  test('transient safety goal keeps controls during ' + phase, async t => {
    const { bot, L, writes, takeover, ride } = fixture(t)
    if (phase === 'centre') bot.entity.position.x = 0.25
    if (phase === 'repair') L.repair = async () => takeover()
    bot.lookAt = async () => {
      if (phase === 'aim' || phase === 'centre' || (phase === 're-entry' && !L.inColumn(shaft))) takeover()
    }
    bot.tick = now => {
      if (phase === 'tick' && now === 50) takeover()
      if (phase === 're-entry' && now === 50) bot.entity.position.x = -0.5
      if (phase === 'settle') {
        bot.entity.position.y = 20.1
        if (bot.controlState.sneak) takeover()
      }
    }
    await assert.rejects(ride(), { name: 'AbortError' })
    assert.deepEqual(writes, [])
    assert.deepEqual(bot.controlState, { forward: true, sneak: true })
  })
}

for (const name of ['AbortError', 'StepTimeout']) {
  test(name + ' during stalled re-entry stops after one walk', async t => {
    const { bot, S, walks, ride } = fixture(t)
    const error = Object.assign(new Error('stop'), { name })
    bot.tick = now => { if (now === 50) bot.entity.position.x = -2.5 }
    S.goto = async goal => { walks.push(goal); throw error }
    assert.equal(await ride().catch(e => e), error)
    assert.equal(walks.length, 1)
    assert.deepEqual(bot.controlState, {})
  })
}

test('step deadline releases owned keys on the first expired tick', async t => {
  const { S, bot, ride } = fixture(t)
  S.check = () => { if (Date.now() >= 100) throw Object.assign(new Error(), { name: 'StepTimeout' }) }
  await assert.rejects(ride(), { name: 'StepTimeout' })
  assert.equal(Date.now(), 100)
  assert.deepEqual(bot.controlState, {})
})

test('re-entry can walk to the shaft and resume the same climb', async t => {
  const { bot, S, walks, ride } = fixture(t)
  const walk = S.goto
  S.goto = async goal => {
    bot.emit('goal_updated', goal)
    await walk(goal)
    bot.emit('goal_updated', null)
  }
  bot.tick = now => {
    if (now === 50) bot.entity.position.x = -2.5
    if (!walks.length || !bot.controlState.forward) return
    if (!bot.controlState.jump) bot.entity.position.x = 0.5
    else bot.entity.position.y = 20.1
  }
  assert.equal(await ride(), true)
  assert.equal(walks.length, 1)
  assert.deepEqual(bot.controlState, {})
})

test('existing-only ascent losing contact skips repair and re-entry', async t => {
  const { bot, L, ride } = fixture(t)
  const attempts = []
  L.repair = async () => attempts.push('repair')
  L.enterColumn = async () => attempts.push('entry')
  bot.tick = () => { bot.entity.position.x = -0.5 }
  assert.equal(await ride({ existingOnly: true }), false)
  assert.deepEqual(attempts, [])
  assert.deepEqual(bot.controlState, {})
})

test('replacement context never runs its deadline check or loses its keys', async t => {
  const { S, bot, writes, ride } = fixture(t)
  let checks = 0
  bot.lookAt = async () => {
    S.ctx = {}
    S.check = () => { checks++ }
    bot.controlState = { back: true }
    writes.length = 0
  }
  await assert.rejects(ride(), { name: 'AbortError' })
  assert.equal(checks, 0)
  assert.deepEqual(writes, [])
})

test('a repair that uses the remaining ride budget leaves no climb to start', async t => {
  const { L, bot, writes, ride } = fixture(t)
  L.repair = () => new Promise(resolve => setTimeout(resolve, 15000))
  bot.lookAt = async () => writes.push('aim')
  assert.equal(await ride(), false)
  assert.deepEqual(writes, [['forward', false], ['sneak', false], 'clear'])
})

test('a body reflex takes the keys mid-climb without a pathfinder goal', async t => {
  const { bot, writes, ride } = fixture(t)
  bot._reflexes = require('../brain/reflexes').createReflexes()
  bot._reflexes.register({ name: 'breath', priority: 100, claims: ['body'] })
  bot.tick = now => {
    if (now !== 50) return
    bot._reflexes.claim('breath', 'body', 20000)
    bot.controlState = { jump: true, back: true }
    writes.length = 0
  }
  await assert.rejects(ride(), { name: 'AbortError' })
  assert.deepEqual(writes, [])
  assert.deepEqual(bot.controlState, { jump: true, back: true })
})

for (const outcome of ['near', 'away', 'blocked', 'preempted', 'timeout', 'body']) {
  test('repair crafts missing rungs with a table walk - ' + outcome, async t => {
    const { bot, S, walks, writes, takeover, ride } = fixture(t)
    bot.clickWindow = bot.equip = async () => {}
    bot.version = '1.21.6'
    bot.registry = require('minecraft-data')(bot.version)
    const { ladder, stick } = bot.registry.itemsByName
    const recipe = require('prismarine-recipe')(bot.version).Recipe.find(ladder.id)[0]
    let stock = 0, placed = 0
    bot.inventory = {
      slots: [], items: () => [{ name: 'stick', count: 14 }, { name: 'ladder', count: stock }],
      count: id => id === stick.id ? 14 : 0
    }
    bot.recipesAll = id => id === ladder.id ? [recipe] : []
    bot.recipesFor = bot.recipesAll
    bot.craft = async (r, times) => { stock += times * r.result.count }
    const table = { name: 'crafting_table', position: v(5, 17, 0) }
    bot.findBlock = ({ maxDistance }) => bot.entity.position.distanceTo(table.position) <= maxDistance ? table : null
    const skills = require('../brain/autopilot/skills')({ bot, api: {}, log () {} })
    clearInterval(bot._resyncTimer)
    clearInterval(bot._hotbarTimer)
    S.count = skills.count
    S.craft = skills.craft
    S.isWaterish = () => false
    S.isAir = b => b.name === 'air'
    S.canSee = skills.canSee = () => true
    const gap = outcome === 'body' ? 17 : 18
    S.block = position => {
      if (position.x === 1) return { name: 'stone', boundingBox: 'block', position }
      return { name: position.y === gap && !placed ? 'air' : 'ladder', boundingBox: 'empty', position }
    }
    S.placeAgainst = async () => { placed++; return true }
    skills.lookAtGoal = position => ({ position })
    S.goto = skills.goto = async goal => {
      walks.push(goal)
      bot.emit('goal_updated', goal)
      if (outcome === 'preempted') takeover()
      bot.emit('goal_updated', null)
      if (outcome === 'timeout') throw Object.assign(new Error('expired'), { name: 'StepTimeout' })
      if (outcome === 'blocked') return { ok: false }
      bot.entity.position.x = outcome === 'away' ? 8 : 0.95
      return { ok: true }
    }
    bot.tick = () => { if (bot.controlState.jump) bot.entity.position.y = 20.1 }
    if (outcome === 'body') {
      bot.lookAt = async () => {
        bot._reflexes = { holder: resource => resource === 'body' ? 'breath' : null }
        bot.controlState = { back: true }
        writes.length = 0
      }
    }
    if (outcome === 'preempted' || outcome === 'body') {
      await assert.rejects(ride(), { name: 'AbortError' })
      assert.deepEqual(writes, [])
    } else if (outcome === 'timeout') {
      await assert.rejects(ride(), { name: 'StepTimeout' })
    } else {
      assert.equal(await ride(), outcome !== 'away')
    }
    assert.equal(stock, ['near', 'away', 'body'].includes(outcome) ? 6 : 0)
    // one walk also when blocked: the failed walk bans that table for 10 minutes, so the skill contract's retry of S.craft does not walk
    // back to it (Wave 13D, test/live-unreachable-table.test.js); before that ban the retry walked to the same table a second time
    assert.equal(walks.length, 1)
    assert.equal(placed, outcome === 'near' ? 1 : 0)
    if (outcome === 'away') assert.ok(!writes.some(w => w[0] === 'jump'))
  })
}
for (const phase of ['initial repair', 'exit aim', 'exit walk']) {
  test('full ascent yields during ' + phase, async t => {
    const { bot, L, S, takeover, writes, walks } = fixture(t)
    L.repair = async () => { if (phase === 'initial repair') takeover() }
    L.exits = () => [v(1, 64, 0)]
    L.rideTo = async () => { bot.entity.position.y = 64; return true }
    bot.lookAt = async () => { if (phase === 'exit aim') takeover() }
    S.goto = async goal => {
      walks.push(goal)
      if (phase === 'exit walk') throw Object.assign(new Error('expired'), { name: 'StepTimeout' })
    }
    await assert.rejects(L.up(shaft), { name: phase === 'exit walk' ? 'StepTimeout' : 'AbortError' })
    assert.equal(walks.length, phase === 'exit walk' ? 1 : 0)
    if (phase !== 'exit walk') assert.deepEqual(writes, [])
  })
}

for (const condition of ['cap', 'partial', 'unknown', 'near surface', 'ordinary shaft']) {
  test('failed ascent exit controls under ' + condition, async t => {
    const { bot, L, S, writes, walks } = fixture(t)
    L.repair = async () => 0
    L.exits = () => [v(1, 64, 0)]
    L.rideTo = async () => {
      if (condition === 'near surface') bot.entity.position.y = 62
      return false
    }
    S.block = () => condition === 'unknown' ? null : {
      shapes: [[0, 0, 0, 1, condition === 'partial' ? 0.5 : 1, 1]]
    }
    S.goto = async (goal, opts) => {
      walks.push(goal)
      assert.deepEqual(opts, { dig: false, ms: 20000, escalate: false })
      bot.entity.position = goal.offset(0.5, 0, 0.5)
      bot.entity.onGround = true
    }
    assert.equal(await L.up({ ...shaft, expedition: condition !== 'ordinary shaft' }), true)
    assert.equal(writes.some(w => w[0] === 'jump'), condition !== 'cap')
    assert.deepEqual(walks, [v(1, 64, 0)])
  })
}
