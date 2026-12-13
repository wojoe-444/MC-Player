'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { goals } = require('./nav.helpers')
const { setup } = require('./reach.helpers')

// Test an upstream change in memory only. No installed files or module cache entries change.
function candidate() {
  const entry = require.resolve('mineflayer-pathfinder')
  let source = require('node:fs').readFileSync(entry, 'utf8')
  function insert(anchor, extra) {
    assert.equal(source.split(anchor).length, 2, anchor)
    source = source.replace(anchor, anchor + '\n' + extra)
  }
  insert('let digging = false', '  let pendingDig = null, pendingPlace = null')
  insert('function resetPath (reason, clearStates = true) {',
    '    if (pendingDig) digging = false\n    pendingDig = pendingPlace = null')
  insert('const digBlock = () => {',
    '          if (pendingDig !== attempt) return\n          pendingDig = null')
  insert('const tool = bot.pathfinder.bestHarvestTool(block)', '        const attempt = pendingDig = {}')
  insert('if (!lockEquipItem.tryAcquire()) return', '        const attempt = pendingPlace = {}')
  source = source.replace(/(bot\.equip\(block, 'hand'\)\s+\.then\(function \(\) \{)/,
    '$1\n            if (pendingPlace !== attempt) return\n            pendingPlace = null')
  assert.ok(source.includes('pendingPlace !== attempt'))
  const mod = { exports: {} }
  new Function('require', 'module', 'exports', source)(require('node:module').createRequire(entry), mod, mod.exports)
  return mod.exports.pathfinder
}

// Pause the real planner at equipment selection. No server or player state.
for (const edit of ['dig', 'placeBlock']) {
  for (const variant of ['installed', 'candidate', 'replacement', 'uninterrupted']) test(variant + ' ' + edit + ' during equip', async t => {
    const dig = edit === 'dig'
    const r = await setup(sim => {
      if (dig) {
        sim.floor(-5, -5, 12, 5, 63)
        sim.fill(2, 64, -5, 9, 69, 5, 'stone')
        sim.clear(7, 64, 0)
        sim.clear(7, 65, 0)
      } else {
        sim.floor(-5, -5, 1, 5, 63)
        sim.floor(6, -5, 12, 5, 63)
      }
    }, { installPathfinder: variant === 'installed' ? undefined : candidate(), items: dig ? { iron_pickaxe: 1 } : { cobblestone: 16 } })
    t.after(() => r.close())
    const { nav, bot, sim } = r
    const events = []
    const equip = bot.equip
    let release
    const gate = new Promise(resolve => { release = resolve })
    let resumeNext
    const nextGate = new Promise(resolve => { resumeNext = resolve })
    bot.equip = async (...args) => {
      events.push([nav.reach.phase, args[0].name])
      await (events.length === 1 ? gate : nextGate)
      return equip(...args)
    }
    bot[edit] = async () => { events.push(edit) }
    const walk = nav.goto(new goals.GoalBlock(7, 64, 0), { startAtDig: true })
    await sim.run(() => events.length, 120)
    const start = ['plan', dig ? 'iron_pickaxe' : 'cobblestone']
    assert.deepEqual(events, [start])
    if (variant !== 'uninterrupted') {
      nav.stop('cutoff')
      events.push('stop')
    }
    if (variant === 'replacement') {
      await sim.settle(4)
      // Re-stage the same approach after stopping on the lip of the gap.
      bot.entity.position.set(0.5, 64, 0.5)
      bot.entity.velocity.set(0, 0, 0)
      await sim.settle(5)
      const next = nav.goto(new goals.GoalBlock(7, 64, 0), { startAtDig: true })
      await sim.run(() => events.length === 3, 120)
      assert.deepEqual(events, [start, 'stop', start])
      release()
      await new Promise(resolve => setImmediate(resolve))
      assert.deepEqual(events, [start, 'stop', start])
      resumeNext()
      await new Promise(resolve => setImmediate(resolve))
      assert.deepEqual(events, [start, 'stop', start, edit])
      nav.stop('cleanup')
      await sim.settle(5)
      await Promise.all([walk, next])
      return
    }
    release()
    await new Promise(resolve => setImmediate(resolve))
    if (variant === 'uninterrupted') {
      assert.deepEqual(events, [start, edit])
      nav.stop('cleanup')
    } else {
      assert.deepEqual(events, variant === 'installed' ? [start, 'stop', edit] : [start, 'stop'])
    }
    await sim.settle(5)
    assert.equal((await walk).ok, false)
  })
}
