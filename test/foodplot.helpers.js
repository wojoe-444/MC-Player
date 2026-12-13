// Test rig for brain/foodplot: the routines mock bot (crop digging, drops, pickup, seeds on farmland, line of sight) plus dirt placing,
// hoeing, a water bucket, light levels and a chamber a human prepared: a stone floor, the plot zone on it, a chest beside it.
const fs = require('fs')
const os = require('os')
const path = require('path')
const { Vec3 } = require('vec3')
const { mockBot } = require('./mock-bot')
const { extendRoutines, fakeCtx, wait, waitFor } = require('./routines.helpers')
const safehand = require('../brain/safehand')
const stateStore = require('../brain/foodplot/state')
const createEngine = require('../brain/foodplot/engine')
const baseConfig = require('../brain/foodplot/config.json')

const ZONE = { x1: 0, z1: 0, x2: 8, z2: 8, y: 60 }          // 9 x 9, water in the middle at 4,60,4: 80 cells all within 4 of it
const tick = () => new Promise(r => setImmediate(r))

function extendFood(bot) {
  extendRoutines(bot)
  bot.carrotYield = 3
  bot.light = new Map()            // "x,y,z" -> block light (tests: dark cells)
  const baseBlockAt = bot.blockAt
  bot.blockAt = (p) => { const b = baseBlockAt(p); if (b) { const l = bot.light.get(`${p.x},${p.y},${p.z}`); if (l !== undefined) b.light = l } return b }
  const routinesPlace = bot.placeBlock
  bot.placeBlock = async (ref, face) => {
    const held = bot.heldItem
    if (held && held.name === 'dirt') {
      bot.assertLos(ref, 'place on')
      const t = ref.position.offset(face.x, face.y, face.z), p = bot.entity.position
      if (Math.floor(p.x) === t.x && Math.floor(p.z) === t.z && p.y < t.y + 1 - 1e-6 && p.y + 1.8 > t.y) throw new Error('entity in the way')
      if (bot.blockAt(t).name !== 'air') throw new Error('target cell is not empty')
      bot.actions.push(['place', 'dirt', t.x, t.y, t.z]); bot.setBlock(t.x, t.y, t.z, 'dirt'); bot.take('dirt', 1); return
    }
    return routinesPlace(ref, face)
  }
  const baseActivate = bot.activateBlock
  bot.activateBlock = async (block, dir) => {
    if (bot.heldItem && /_hoe$/.test(bot.heldItem.name)) {
      bot.assertLos(block, 'hoe')
      const p = block.position, above = bot.blockAt(p.offset(0, 1, 0)).name
      bot.actions.push(['till', block.name, p.x, p.y, p.z])
      if (/^(dirt|grass_block|dirt_path)$/.test(block.name) && above === 'air') bot.setBlock(p.x, p.y, p.z, 'farmland', { moisture: 0 })
      return
    }
    return baseActivate(block, dir)
  }
  bot.lookAt = async (pt) => { bot.lookPoint = pt }
  bot.activateItem = () => {
    const held = bot.heldItem
    if (!held || held.name !== 'water_bucket' || !bot.lookPoint) return
    const pt = bot.lookPoint, ref = new Vec3(Math.floor(pt.x), Math.floor(pt.y - 0.01), Math.floor(pt.z)), t = ref.offset(0, 1, 0)
    bot.assertLos(bot.blockAt(ref), 'pour on')
    if (bot.blockAt(t).name !== 'air') return
    bot.actions.push(['water', t.x, t.y, t.z]); bot.setBlock(t.x, t.y, t.z, 'water', { level: 0 })
    bot.take('water_bucket', 1); bot.give('bucket', 1)
  }
  const routinesDig = bot.dig
  bot.dig = async (b, force) => {
    if (b.name !== 'carrots') return routinesDig(b, force)
    bot.assertLos(b, 'dig')
    const { x, y, z } = b.position
    bot.actions.push(['dig', b.name, x, y, z]); bot.digs++
    const age = Number(b.getProperties().age)
    bot.setBlock(x, y, z, 'air')
    bot.addItemEntity(x + 0.5, y + 0.2, z + 0.5, 'carrot', age >= 7 ? bot.carrotYield : 1)
    if (bot.onDig) bot.onDig(bot.digs, b)
    await tick()
  }
  return bot
}

// The chamber: stone floor under and round the zone (one below the soil layer), stone walls two blocks out, and the plot's soil layer as asked:
// 'air' (raised beds: the bot fills dirt in), 'dirt' (a dirt floor to hoe). A chest two blocks west of the zone on the floor.
function chamber(bot, { zone = ZONE, soil = 'air', chest = {}, chestAt = [-2, 60, 4] } = {}) {
  const y = zone.y
  for (let x = zone.x1 - 4; x <= zone.x2 + 4; x++) for (let z = zone.z1 - 4; z <= zone.z2 + 4; z++) {
    bot.setBlock(x, y - 1, z, 'stone')
    const inside = x >= zone.x1 && x <= zone.x2 && z >= zone.z1 && z <= zone.z2
    if (inside && soil !== 'air') bot.setBlock(x, y, z, soil)
    const wall = x === zone.x1 - 4 || x === zone.x2 + 4 || z === zone.z1 - 4 || z === zone.z2 + 4
    if (wall) for (const yy of [y, y + 1, y + 2, y + 3]) bot.setBlock(x, yy, z, 'stone')
  }
  bot.addChest(...chestAt, 27, chest)
  return chestAt
}

const carrotsAt = (bot, zone = ZONE) => {
  const out = []
  for (let x = zone.x1; x <= zone.x2; x++) for (let z = zone.z1; z <= zone.z2; z++) { const b = bot.blockAt(new Vec3(x, zone.y + 1, z)); if (b.name === 'carrots') out.push({ x, z, age: b.getProperties().age }) }
  return out
}
// a night of growth: every carrot of the zone is ripe
function grow(bot, zone = ZONE) { for (const c of carrotsAt(bot, zone)) bot.setBlock(c.x, zone.y + 1, c.z, 'carrots', { age: 7 }) }
const groundItems = (bot) => Object.values(bot.entities).filter(e => e.name === 'item')

function rig({ zone = ZONE, soil = 'air', inv = { carrot: 12, dirt: 64, iron_hoe: 1, water_bucket: 1 }, chest = {}, config = {}, pos = [-1, 60, 2], dir: keepDir = null, now = Date.now, rules = null } = {}) {
  const bot = extendFood(mockBot({ pos }))
  const chestAt = chamber(bot, { zone, soil, chest })
  for (const [n, c] of Object.entries(inv)) bot.give(n, c)
  return attach(bot, { zone, config, dir: keepDir, now, rules, chestAt })
}
// a (new) engine on an existing bot and state folder: a restart
function attach(bot, { config = {}, dir = null, now = Date.now, rules = null, chestAt = null } = {}) {
  const d = dir || fs.mkdtempSync(path.join(os.tmpdir(), 'food-'))
  const file = path.join(d, 'foodplot-state.json')
  const state = stateStore.load(file)
  const save = () => stateStore.save(file, state)
  const cfg = { ...baseConfig, dropWaitMs: 0, plantWaitMs: 0, tillWaitMs: 0, waterWaitMs: 0, ...config }
  const said = []
  const engine = createEngine({ bot, say: (t) => said.push(t), goals: bot.goals, tryGoto: bot.tryGoto, safehand: safehand({ bot }), stopNav: () => {}, config: cfg, state, save, rulesFn: () => rules, now })
  return { bot, engine, state, said, dir: d, file, cfg, chestAt }
}

const chestCarrots = (r) => r.bot.chestItems(...r.chestAt).carrot || 0
const outsideZone = (bot, zone = ZONE) => bot.actions.filter(a => (a[0] === 'place' || a[0] === 'dig' || a[0] === 'till' || a[0] === 'water'))
  .map(a => a[0] === 'water' ? [a[1], a[2], a[3]] : [a[2], a[3], a[4]])
  .filter(([x, y, z]) => !(x >= zone.x1 && x <= zone.x2 && z >= zone.z1 && z <= zone.z2 && y >= zone.y && y <= zone.y + 1))

module.exports = { ZONE, rig, attach, extendFood, chamber, carrotsAt, grow, groundItems, chestCarrots, outsideZone, fakeCtx, wait, waitFor, baseConfig }
