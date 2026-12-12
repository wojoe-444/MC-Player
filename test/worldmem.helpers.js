// Fixtures for the world memory tests (issue #448): a deterministic in-memory voxel world with a real ray caster, and a bot that looks at it. No server, no network, no live data.
const fs = require('fs'), os = require('os'), path = require('path')
const EventEmitter = require('events')
const { Vec3 } = require('vec3')

const tmp = (p = 'worldmem-') => fs.mkdtempSync(path.join(os.tmpdir(), p))
const EMPTY = new Set(['air', 'water', 'lava'])
const clock = (t0 = 1_800_000_000_000) => { const c = { t: t0, now: () => c.t, adv: (ms) => { c.t += ms; return c.t } }; return c }

// blocks: "x,y,z" -> name (default air). unloaded: chunk keys "cx,cz" whose blocks are unknown (blockAt -> null, rays pass).
function fakeWorld() {
  const blocks = new Map(), unloaded = new Set(), calls = { findBlocks: 0 }
  const k = (x, y, z) => `${x},${y},${z}`
  const w = {
    blocks, unloaded, calls,
    set(x, y, z, name) { if (name === 'air') blocks.delete(k(x, y, z)); else blocks.set(k(x, y, z), name); return w },
    fill(x0, y0, z0, x1, y1, z1, name) { for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) for (let z = z0; z <= z1; z++) w.set(x, y, z, name); return w },
    nameAt: (x, y, z) => blocks.get(k(x, y, z)) || 'air',
    loaded: (x, z) => !unloaded.has(`${x >> 4},${z >> 4}`),
    blockAt(p) {
      const x = Math.floor(p.x), y = Math.floor(p.y), z = Math.floor(p.z)
      if (!w.loaded(x, z)) return null
      const name = w.nameAt(x, y, z)
      return { name, light: 12, skyLight: 0, position: new Vec3(x, y, z), boundingBox: EMPTY.has(name) ? 'empty' : 'block' }
    },
    // voxel traversal (Amanatides and Woo); returns the first block the matcher accepts within range, like prismarine-world
    raycast(from, dir, range, matcher) {
      let x = Math.floor(from.x), y = Math.floor(from.y), z = Math.floor(from.z)
      const dx = dir.x, dy = dir.y, dz = dir.z
      const sx = Math.sign(dx), sy = Math.sign(dy), sz = Math.sign(dz)
      const tD = (d, o, i) => d === 0 ? Infinity : Math.abs(1 / d)
      const next = (d, o, i) => d === 0 ? Infinity : ((d > 0 ? i + 1 - o : o - i) / Math.abs(d))
      let tx = next(dx, from.x, x), ty = next(dy, from.y, y), tz = next(dz, from.z, z)
      const ddx = tD(dx), ddy = tD(dy), ddz = tD(dz)
      let t = 0
      for (let guard = 0; guard < 400; guard++) {
        if (guard > 0) {
          const b = w.blockAt(new Vec3(x, y, z))
          if (b && (matcher ? matcher(b) : b.boundingBox !== 'empty')) return b
        }
        if (tx <= ty && tx <= tz) { t = tx; tx += ddx; x += sx } else if (ty <= tz) { t = ty; ty += ddy; y += sy } else { t = tz; tz += ddz; z += sz }
        if (t > range) return null
      }
      return null
    }
  }
  return w
}

function fakeBot(world, { pos = [0.5, 64, 0.5], username = 'OzoGo444', dim = 'overworld' } = {}) {
  const bot = new EventEmitter()
  bot.username = username; bot.version = '1.21.6'
  bot.entity = { position: new Vec3(...pos), height: 1.8 }
  bot.game = { dimension: dim }
  bot.spawnPoint = { x: 0, y: 64, z: 0 }
  bot.entities = {}
  bot.world = { raycast: (a, b, c, d) => world.raycast(a, b, c, d) }
  bot.blockAt = (p) => world.blockAt(p)
  bot.findBlocks = () => { world.calls.findBlocks++; throw new Error('findBlocks must never be used to learn anything (x-ray)') }
  return bot
}

// a closed stone room around the bot: interior x -2..2, y 64..67, z -2..2, solid shell one block thick, stone out to 12 blocks
function room() {
  const w = fakeWorld()
  w.fill(-12, 55, -12, 12, 75, 12, 'stone')
  w.fill(-2, 64, -2, 2, 67, 2, 'air')
  return w
}

module.exports = { tmp, clock, fakeWorld, fakeBot, room, Vec3 }
