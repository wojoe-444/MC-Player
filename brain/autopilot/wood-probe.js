'use strict'

// A disposable campaign replay owns this file. No input to the picker.
const fs = require('fs')
const xyz = p => [p.x, p.y, p.z]

module.exports = function probe(S, api) {
  const { bot } = S
  const file = api.statePath('wood-probe.jsonl')
  const write = row => fs.appendFileSync(file, JSON.stringify(row) + '\n')
  write({ event: 'ready', arm: process.env.AUTOPILOT_WOOD_CHOICE })
  return step => {
    const start = Date.now()
    const bag = () => ({ logs: S.logs(), saplings: S.count(/_sapling$|^mangrove_propagule$/) })
    const before = bag()
    const quota = step === 'wood' ? Math.ceil((24 - before.logs * 4 - S.planks()) / 4) + 1 : 12
    const world = bot._memory?.world
    const inventory = S.items().map(i => [i.name, i.count]).sort()
    const row = { step, before, inventory, loaded: world?.digest?.().loaded, legs: world?.data?.legs?.length, quota, day: bot.time?.timeOfDay, origin: xyz(bot.entity.position),
      ticks: 0, distance: 0, firstPickup: null, quotaAt: null, deaths: 0, attempts: [] }
    write({ event: 'start', step, start })
    let last = row.origin
    const move = () => {
      if (!bot.entity?.position) return
      const p = xyz(bot.entity.position)
      row.distance += Math.hypot(...p.map((x, i) => x - last[i]))
      last = p
    }
    const sample = () => {
      try {
        const gain = S.logs() - before.logs
        const at = () => ({ ms: Date.now() - start, ticks: row.ticks, distance: row.distance })
        if (gain > 0 && !row.firstPickup) row.firstPickup = at()
        if (gain >= quota && !row.quotaAt) row.quotaAt = at()
      } catch { row.incomplete = true }
    }
    const tick = () => { row.ticks++; sample() }
    const death = () => { row.deaths++ }
    bot.on('move', move)
    bot.on('physicsTick', tick)
    bot.on('death', death)
    bot.inventory.on?.('updateSlot', sample)
    return {
      selection(logs, chosen, decision) {
        try {
          const from = bot.entity.position
          const visible = logs.slice(0, 24).map(b => xyz(b.position))
          const legs = []
          for (const { position: p } of logs.slice(0, 24)) {
            if (legs.length === 4) break
            if (legs.some(l => l.to[0] === p.x && l.to[2] === p.z)) continue
            legs.push({ to: xyz(p), cost: world?.travelCost(from, p, { forwardOnly: true }) })
          }
          const selection = { from: xyz(from), day: bot.time?.timeOfDay, visible, legs,
            nearest: visible[0], chosen: xyz(chosen.position),
            ...(decision ? { nearestSeconds: [decision.base.low, decision.base.high],
              chosenSeconds: [decision.best.low, decision.best.high] } : {}) }
          return target => row.attempts.push({ ...selection, target: xyz(target.position) })
        } catch { row.incomplete = true }
      },
      finish(outcome) {
        bot.removeListener('move', move)
        bot.removeListener('physicsTick', tick)
        bot.removeListener('death', death)
        bot.inventory.removeListener?.('updateSlot', sample)
        move()
        sample()
        const after = bag()
        write({ event: 'end', start, ...row, outcome, ms: Date.now() - start, after,
          logs: after.logs - before.logs, saplings: after.saplings - before.saplings })
      }
    }
  }
}
