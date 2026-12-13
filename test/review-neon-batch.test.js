// Regression coverage for changed chunks and isolated replay dependencies.
'use strict'
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const path = require('path')
const { Vec3 } = require('vec3')

const ROOT = path.join(__dirname, '..')

function rig () {
  const reg = require('prismarine-registry')('1.21.6')
  const Chunk = require('prismarine-chunk')(reg)
  const World = require('prismarine-world')(reg)
  const bot = { registry: reg, world: new World(null).sync, game: { minY: -64, height: 384 } }
  const put = (fillTo) => {
    const c = new Chunk({ minY: -64, worldHeight: 384 })
    for (let x = 0; x < 16; x++) for (let z = 0; z < 16; z++) for (let y = -64; y <= fillTo; y++) c.setBlockStateId(new Vec3(x, y, z), reg.blocksByName.stone.defaultState)
    bot.world.setColumn(0, 0, c)
  }
  const makeWorld = require('../brain/lightup/world')
  const w = makeWorld(bot, Vec3, { cost: () => 1 }, { level: () => 0 })
  return { reg, bot, put, w }
}

test('control: an in-place block change during a scan is seen by the lightup world', () => {
  const { reg, bot, put, w } = rig()
  put(60)
  assert.strictEqual(w.open(1, 61, 1), true)
  bot.world.setBlockStateId(new Vec3(1, 61, 1), reg.blocksByName.stone.defaultState)
  assert.strictEqual(w.open(1, 61, 1), false)
})

test('a column re-sent during a scan is read live, as before the batch', () => {
  const { bot, put, w } = rig()
  put(60)
  assert.strictEqual(w.open(1, 61, 1), true)
  assert.equal(w.sky(1, 61, 1), true)
  bot.world.unloadColumn(0, 0)
  assert.equal(w.loaded(1, 1), false)
  assert.equal(w.open(1, 61, 1), false)
  assert.equal(w.sky(1, 61, 1), false)
  put(70)
  assert.equal(w.sky(1, 61, 1), false)                                       // the server sends the chunk again, now solid up to y=70
  assert.strictEqual(w.open(1, 61, 1), false, 'the planner still sees the old air at y=61')
})

test('the retry-validation copy list holds every module its copied files require at load time', () => {
  const { COPY } = require('./retry-validation.lib')
  const have = new Set(COPY.map(f => path.normalize(f)))
  const missing = []
  for (const f of COPY) {
    if (!f.endsWith('.js')) continue
    const text = fs.readFileSync(path.join(ROOT, f), 'utf8')
    for (const m of text.matchAll(/^const [^\n]*?require\(\s*'(\.{1,2}\/[^']+)'\s*\)/gm)) {      // load-time requires only (lazy ones sit in functions)
      let rel = path.normalize(path.join(path.dirname(f), m[1]))
      if (!/\.(js|json)$/.test(rel)) rel += fs.existsSync(path.join(ROOT, rel + '.js')) ? '.js' : '.json'
      if (!have.has(rel)) missing.push(`${f} -> ${m[1]}`)
    }
  }
  assert.deepStrictEqual(missing, [])
})

test('a passage opening during a planning yield exposes a protected dark cell', async () => {
  const { plan } = require('../brain/lightup/plan')
  const dark = Array.from({ length: 21 }, (_, x) => [x, 64, 0])
  let closed = true
  const w = {
    torchFloor: () => true,
    cost: (x, y, z) => y !== 64 || z !== 0 || (closed && x === 21) ? 99 : 1
  }
  const result = await plan(w, dark, {
    tick: async () => { closed = false },
    keepDark: (x, y, z) => x === 22 && y === 64 && z === 0
  })
  assert.equal(result.rejected.leak, 1)
})
