// brain/lightup/world.js: adapts a mineflayer bot to the `world` interface of plan.js (see there). Reads the block data the client already holds for the loaded
// chunks, plus block light from brain/autopilot/light.js (the server's own light data is scrambled on this build, so light is flooded from the visible sources).
'use strict'
const { DENY } = require('../lighting/torches')
const { NOFLOOR } = require('../autopilot/light')

const LIQUID = /^(water|lava|bubble_column)$/

// L: the object brain/autopilot/light.js makes ({ cost }); lv: the result of L.compute(...) ({ level })
function makeWorld(bot, Vec3, L, lv) {
  const reg = bot.registry
  const scratch = new Vec3(0, 0, 0)
  const localScratch = new Vec3(0, 0, 0)
  const cache = new Map()                                  // stateId -> { open, floor, torchFloor }
  const hasGetCol = !!(bot.world && typeof bot.world.getColumn === 'function')
  const zeroBlk = reg && reg.blocksByStateId && reg.blocksByStateId[0]
  const airZero = !!(zeroBlk && zeroBlk.boundingBox === 'empty' && !LIQUID.test(zeroBlk.name))

  const getCol = (x, z) => {
    // A scan yields between cells. Reacquire the column after unload or replacement.
    if (!hasGetCol) return true
    try { return bot.world.getColumn(x >> 4, z >> 4) || null } catch { return null }
  }
  const loaded = (x, z) => !!getCol(x, z)

  const sidAt = (x, y, z, col = getCol(x, z)) => {
    if (!col) return null
    if (col && col !== true && typeof col.getBlockStateId === 'function') {
      localScratch.x = x & 15; localScratch.y = y; localScratch.z = z & 15
      try { return col.getBlockStateId(localScratch) } catch { return null }
    }
    scratch.x = x; scratch.y = y; scratch.z = z
    try { return bot.world.getBlockStateId(scratch) } catch { return null }
  }

  const info = (s) => {
    let c = cache.get(s)
    if (c) return c
    const b = reg.blocksByStateId[s]
    if (!b) c = { open: false, pass: false, floor: false, torchFloor: false }
    else {
      const liquid = LIQUID.test(b.name) || (b.name === 'water')
      c = { open: b.boundingBox === 'empty' && !liquid, pass: (b.boundingBox === 'empty' && b.name !== 'lava') || /^(ladder|scaffolding|.*_door|.*_trapdoor|.*_fence_gate)$/.test(b.name), floor: b.boundingBox === 'block' && !liquid && !NOFLOOR.test(b.name), torchFloor: b.boundingBox === 'block' && !liquid && !DENY.test(b.name) }
    }
    cache.set(s, c); return c
  }
  const stat = (x, y, z) => { const s = sidAt(x, y, z); return s == null ? null : info(s) }
  const top = (bot.game && bot.game.height ? bot.game.height + (bot.game.minY || 0) : 320)
  return {
    loaded,
    open: (x, y, z) => { const c = stat(x, y, z); return !!c && c.open },
    pass: (x, y, z) => { const c = stat(x, y, z); return !!c && c.pass },
    floor: (x, y, z) => { const c = stat(x, y, z); return !!c && c.floor },
    torchFloor: (x, y, z) => { const c = stat(x, y, z); return !!c && c.torchFloor },
    level: (x, y, z) => lv.level({ x, y, z }),
    cost: (x, y, z) => (loaded(x, z) ? L.cost(x, y, z) : 99),
    // open sky: nothing solid or liquid above, to the build limit
    sky: (x, y, z) => {
      const col = getCol(x, z)
      if (!col) return false
      const fastSecs = airZero && col && col !== true && Array.isArray(col.sections) && typeof col.minY === 'number'
      for (let yy = y + 2; yy < top; yy++) {
        if (fastSecs) {
          const secIdx = (yy - col.minY) >> 4
          const sec = col.sections[secIdx]
          if (!sec || (sec.palette === undefined && sec.data && sec.data.value === 0 && !sec.data.data)) {
            yy = ((secIdx + 1) << 4) + col.minY - 1
            continue
          }
        }
        const s = sidAt(x, yy, z, col); if (s == null) return false
        const b = reg.blocksByStateId[s]
        if (b && (b.boundingBox === 'block' || LIQUID.test(b.name))) return false
      }
      return true
    },
  }
}
module.exports = makeWorld
