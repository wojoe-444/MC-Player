// Test rig for brain/expansion: the excavation mock bot (dig, drops, pickup, line of sight, placing) in solid rock with the home chamber a human
// carved (C1-shaped: a 5x5 room, 3 tall, on a stone floor). The planned room sits east of it with a short corridor between.
const fs = require('fs')
const os = require('os')
const path = require('path')
const { Vec3 } = require('vec3')
const { mockBot } = require('./mock-bot')
const { extend, fakeCtx, waitFor, wait } = require('./excavation.helpers')
const safehand = require('../brain/safehand')
const stateStore = require('../brain/expansion/state')
const createEngine = require('../brain/expansion/engine')
const baseConfig = require('../brain/expansion/config.json')

const HOME = { x1: 0, y1: 60, z1: 0, x2: 4, y2: 62, z2: 4 }           // inside of the chamber; floor (feet) y60, stone floor y59
const ROOM = { x1: 8, y: 60, z1: 0, x2: 12, z2: 4, h: 3 }               // 5x5x3, corridor 5..7 at z2
const ROCK = { x0: -4, x1: 18, y0: 57, y1: 66, z0: -6, z1: 14 }

// solid rock round everything, the home chamber open; `shell` makes the chamber's walls, floor and ceiling out of that block (a built room)
function world(bot, { shell = null } = {}) {
  for (let x = ROCK.x0; x <= ROCK.x1; x++) for (let y = ROCK.y0; y <= ROCK.y1; y++) for (let z = ROCK.z0; z <= ROCK.z1; z++) {
    const inside = x >= 0 && x <= 4 && y >= 60 && y <= 62 && z >= 0 && z <= 4
    const wall = x >= -1 && x <= 5 && y >= 59 && y <= 63 && z >= -1 && z <= 5
    if (!inside) bot.setBlock(x, y, z, shell && wall ? shell : 'stone')
  }
}

function rig({ inv = { stone_pickaxe: 1, torch: 16 }, config = {}, rules = null, dir: keepDir = null, pos = [2, 60, 2], shell = null, build = true, now = Date.now } = {}) {
  const bot = extend(mockBot({ pos }))
  if (build) world(bot, { shell })
  for (const [n, c] of Object.entries(inv)) bot.give(n, c)
  return attach(bot, { config, rules, dir: keepDir, now })
}
// a (new) engine on an existing bot and state folder: a restart
function attach(bot, { config = {}, rules = null, dir = null, now = Date.now } = {}) {
  const d = dir || fs.mkdtempSync(path.join(os.tmpdir(), 'exp-'))
  const file = path.join(d, 'expansion-state.json')
  const state = stateStore.load(file)
  const save = () => stateStore.save(file, state)
  const cfg = { ...baseConfig, dropWaitMs: 0, continueAfterMs: 0, ...config }
  const said = []
  const nav = { stops: 0 }
  const engine = createEngine({ bot, say: (t) => said.push(t), goals: bot.goals, tryGoto: bot.tryGoto, safehand: safehand({ bot }), stopNav: () => { nav.stops++ }, config: cfg, state, save, rulesFn: () => rules, now })
  return { bot, engine, state, said, dir: d, file, cfg, nav }
}
function planned(r, room = ROOM, home = HOME) {
  const h = r.engine.setHome(home)
  if (!h.ok) throw new Error(h.why)
  return r.engine.define(room)
}
// run until done (a capped run asks for a retry: the scheduler would call again)
async function runAll(r, { max = 30, ctx = fakeCtx() } = {}) {
  let res
  for (let i = 0; i < max; i++) { res = await r.engine.run(ctx, { manual: true }); if (res.status !== 'retry') return res }
  return res
}

const name = (bot, x, y, z) => bot.blockAt(new Vec3(x, y, z)).name
const groundItems = (bot) => Object.values(bot.entities).filter(e => e.name === 'item')
const digs = (bot) => bot.actions.filter(a => a[0] === 'dig').map(a => `${a[2]},${a[3]},${a[4]}`)
const places = (bot) => bot.actions.filter(a => a[0] === 'place')

module.exports = { HOME, ROOM, ROCK, world, rig, attach, planned, runAll, name, groundItems, digs, places, fakeCtx, waitFor, wait, baseConfig }
