// Pickaxe handling: which tool may break which block, equipping it, and what to ask the crafting module for when the tools run low.
const { pickTier, craftFor, TIER_NAME, cfg } = require('./ores')

// (snow: the thin layer on the ground drops a snowball only to a shovel, like the block)
const SHOVEL = /^(dirt|grass_block|coarse_dirt|podzol|rooted_dirt|mud|clay|gravel|sand|red_sand|snow_block|snow)$/
const EMPTY_ARR = Object.freeze([])
const EMPTY_OBJ = Object.freeze({})

module.exports = function makeTools({ bot, limits, log = () => {} }) {
  const reg = bot.registry
  const durLeft = (it) => { const max = reg.items[it.type] && reg.items[it.type].maxDurability; return max ? max - (it.durabilityUsed || 0) : 999 }
  const pickaxes = () => {
    const items = bot.inventory.items(), out = []
    for (let i = 0; i < items.length; i++) {
      const it = items[i]
      if (!it.name.endsWith('_pickaxe')) continue
      const left = durLeft(it)
      if (left >= 3) out.push({ it, tier: pickTier(it.name), left })
    }
    return out
  }
  const shovels = () => {
    const items = bot.inventory.items(), out = []
    for (let i = 0; i < items.length; i++) {
      const it = items[i]
      if (it.name.endsWith('_shovel') && durLeft(it) >= 3) out.push(it)
    }
    return out
  }
  const totalUses = () => {
    const items = bot.inventory.items()
    let sum = 0
    for (let i = 0; i < items.length; i++) {
      const it = items[i]
      if (!it.name.endsWith('_pickaxe')) continue
      const left = durLeft(it)
      if (left >= 3) sum += left
    }
    return sum
  }

  // minimum pickaxe tier for a block (ores in config; everything else any pickaxe)
  function needTier(b) {
    for (const key in cfg.ores) {
      if (!Object.hasOwn(cfg.ores, key)) continue
      const ore = cfg.ores[key]
      if (ore.blocks.includes(b.name)) return ore.tier
    }
    return 0
  }
  const canHarvest = (b) => {
    const req = needTier(b)
    const items = bot.inventory.items()
    for (let i = 0; i < items.length; i++) {
      const it = items[i]
      if (!it.name.endsWith('_pickaxe')) continue
      if (durLeft(it) >= 3 && pickTier(it.name) >= req) return true
    }
    return false
  }
  const isOre = (b) => b.name.endsWith('_ore')
  // a block with a harvest list drops only for the tools on it (the registry's own list: obsidian needs diamond, snow a shovel)
  const drops = (it, b) => !b.harvestTools || !!b.harvestTools[it.type]

  // The tool to break `b` with. Ores: the fastest pickaxe that can harvest them. Filler: a shovel for dirt and sand, else the cheapest
  // pickaxe with durability left, so the good one lasts for the ore.
  function choose(b) {
    const items = bot.inventory.items()
    if (SHOVEL.test(b.name)) {
      for (let i = 0; i < items.length; i++) {
        const it = items[i]
        if (it.name.endsWith('_shovel') && durLeft(it) >= 3 && drops(it, b)) return it
      }
    }
    if (isOre(b)) {
      const req = needTier(b)
      let lowest = Infinity, best = null, bt = Infinity
      for (let i = 0; i < items.length; i++) {
        const it = items[i]
        if (!it.name.endsWith('_pickaxe')) continue
        if (durLeft(it) < 3 || !drops(it, b)) continue
        const tier = pickTier(it.name)
        if (tier < req || tier > lowest) continue
        let t = 0
        try { t = b.digTime(it.type, false, false, false, EMPTY_ARR, EMPTY_OBJ) } catch { t = 10 - tier }
        if (tier < lowest || t < bt) { lowest = tier; bt = t; best = it }
      }
      return best
    }
    const keep = limits.minOreUses || 25
    let bestKeep = null, bestKeepTier = Infinity, bestKeepLeft = -1
    let bestAny = null, bestAnyLeft = -1
    for (let i = 0; i < items.length; i++) {
      const it = items[i]
      if (!it.name.endsWith('_pickaxe')) continue
      const left = durLeft(it)
      if (left < 3 || !drops(it, b)) continue
      const tier = pickTier(it.name)
      if (left > keep && (tier < bestKeepTier || (tier === bestKeepTier && left > bestKeepLeft))) {
        bestKeep = it; bestKeepTier = tier; bestKeepLeft = left
      }
      if (left > bestAnyLeft) { bestAny = it; bestAnyLeft = left }
    }
    return bestKeep || bestAny
  }

  // The chosen tool in hand, checked: an equip that did not take (another routine put a torch or a ladder in hand while it was in
  // flight) left stone, sandstone and coal ore dug with that item for no drop (cannot_harvest with a pickaxe in the bag). One more try,
  // then false (the engine's 'no-tool': the block is left, not dug for nothing). No pickaxe at all is false too (choose finds none).
  const holding = (it) => !!bot.heldItem && bot.heldItem.type === it.type && bot.heldItem.name === it.name
  async function equipFor(b) {
    const it = choose(b)
    if (!it) return false
    for (let i = 0; i < 2 && !holding(it); i++) {
      try { await bot.equip(it, 'hand') } catch (e) { if (i) throw e }
    }
    return holding(it)
  }

  // What is missing for mining `ore`? null = fine, else { item, why }.
  function shortage(oreDef) {
    const items = bot.inventory.items()
    const minOre = limits.minOreUses || 25
    let capable = false, haveTier = -1, total = 0
    for (let i = 0; i < items.length; i++) {
      const it = items[i]
      if (!it.name.endsWith('_pickaxe')) continue
      const left = durLeft(it)
      if (left < 3) continue
      total += left
      const tier = pickTier(it.name)
      if (tier >= oreDef.tier) {
        if (haveTier < 0) haveTier = tier
        if (left >= minOre) capable = true
      }
    }
    if (!capable) {
      const item = craftFor(oreDef.tier)
      return { item, why: haveTier >= 0 ? `my ${TIER_NAME[haveTier]} pickaxe is nearly worn out` : `I need a ${TIER_NAME[Math.min(oreDef.tier, 3)]} pickaxe or better` }
    }
    if (total < (limits.minPickUses || 120)) return { item: 'stone_pickaxe', why: 'my pickaxes are nearly worn out' }
    return null
  }

  return { pickaxes, shovels, totalUses, needTier, canHarvest, choose, equipFor, shortage, durLeft }
}
