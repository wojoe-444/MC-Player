'use strict'
// Only installed by the two-client offline fixture. Keep the normal skills,
// safety scheduler, promise ledger and whimsy menu. Do not run the unbounded
// fresh-world progression loop over the reviewed farm.
const fs = require('fs')
const { PRIORITY } = require('../scheduler')

function install(api, engine) {
  const { bot, scheduler, statePath } = api
  const board = bot._board, ap = bot._ap
  if (!ap || !board.world.startsWith('campaign:') || board.unit !== 'tick' ||
      process.env.BENCH_NAME !== bot.username || !process.env.BENCH_PORT ||
      process.env.BOT_SETTLEMENT !== board.world) return
  // Fail closed if a required skill or the private approval is missing.
  ap.settlement = true
  const cfg = JSON.parse(fs.readFileSync(statePath('joint-bakery.json')))
  if (cfg.world !== board.world || !cfg.approved || !cfg.farm) throw Error('unapproved settlement')
  const ready = () => fs.existsSync(statePath('../settlement-ready')) && ap.active()
  const log = (event, data = {}) => fs.appendFileSync(statePath('settlement.jsonl'),
    JSON.stringify({ event, age: bot.time.age, tod: bot.time.timeOfDay, day: bot.time.day, ...data }) + '\n')
  const workTime = () => {
    const t = bot.time.timeOfDay
    return Number.isFinite(t) && (t < 1900 || (t > 9000 && t < 11400))
  }
  const free = ap.G.steps.find(s => s?.id === 'whimsy')
  const eat = ap.G.steps.find(s => s?.id === 'eat')
  if (!free || !eat) throw Error('missing settlement skills')
  function register(name, priority, due, run) {
    scheduler.routine({ name, priority, intervalMs: 2000, defaultEnabled: true,
      idleOnly: priority < PRIORITY.EAT, due: () => ready() && due(),
      make: () => ({ outdoor: priority < PRIORITY.EAT, async run(ctx) {
        if (!ready() || !due()) return
        ctx.checkpoint()
        await ap.S.withCtx(ctx, () => run(ctx))
      } }) })
  }
  register('settlement.eat', PRIORITY.EAT, eat.need, eat.run)
  register('settlement.whimsy', PRIORITY.AUTOPILOT, free.need, async () => {
    const moves = bot.pathfinder.movements
    log('leisure-start')
    try {
      await free.run()
      log('leisure-end', { pick: free.interests()?.digest().lastPick })
    } finally {
      ap.S.stopMoving()
      bot.pathfinder.setMovements(moves)
    }
  })

  // Two real requests, answered by the other player's normal negotiation tick.
  // One player's private hoe is also essential to the shared field.
  const item = board.writer === 'smeo' ? 'stone_hoe' : 'iron_ingot'
  const asked = () => board.view({ topic: 'trade', owner: board.writer, item, includeDead: true }).records?.some(r => r.kind === 'request')
  register('settlement.ask', PRIORITY.UPKEEP, () => workTime() && !asked(), () => {
    if (!engine.state.wants[item]) engine.want(item, 1, { why: item === 'stone_hoe' ? 'my own garden' : 'a shield' })
    const result = engine.ask({ item })
    if (result.ok) log('asked', { item, request: result.request })
  })

  // A personal two-step pocket craft, independent of the bakery. Never spend
  // another player's resources. A low affinity or no interest store can abstain.
  const count = k => bot.inventory.items().filter(i => i.name === k).reduce((n, i) => n + i.count, 0)
  const choice = () => {
    const axes = free.interests()?.taste().axes
    if (!axes || Math.max(axes.roam, axes.tidy) < .5) return null
    return axes.roam > axes.tidy ? 'stick' : 'oak_pressure_plate'
  }
  const personal = () => {
    if (!workTime() || bot.currentWindow || bot.food <= 14 || bot.health < 18 || bot.isSleeping || bot._combat?.engaged?.()) return
    const product = choice()
    if (!product || count(product)) return
    if (engine.spare('oak_log') >= 1) return 'oak_planks'
    if (engine.spare('oak_planks') >= 2) return product
  }
  register('settlement.personal', PRIORITY.UPKEEP, personal, async ctx => {
    const output = personal()
    const recipe = bot.recipesFor(bot.registry.itemsByName[output].id, null, 1, null)
      .find(r => !r.requiresTable && r.delta.length === 2 && r.delta.some(d =>
        d.count === (output === 'oak_planks' ? -1 : -2) && bot.registry.items[d.id].name === (output === 'oak_planks' ? 'oak_log' : 'oak_planks')))
    if (!recipe) return
    ctx.checkpoint()
    log('project', { output, choice: choice() })
    await bot.craft(recipe, 1)
    log('crafted', { output, count: count(output) })
  })
  return { ready, workTime, log }
}
module.exports = { install }
