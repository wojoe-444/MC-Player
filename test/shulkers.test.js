// brain/shulkers (issue #743, CIV-33): recover shulker boxes after the human beat the dragon. Serial, offline, deterministic.
// Part 1 drives the trip loop (trip.js over plan.js) in a fixture End with a fake clock: the stronghold portal, the main island, a gateway pair,
// an outer island with an end city, the exit portal and the home chest. Part 2 drives the module by chat and the live io (io.js) over the real
// autopilot body skills in the mock bot's world, with a stand-in for nav that places the bot.
// Fixture assumptions (not evidence): a portal or gateway takes the bot where the fixture says; a pearl thrown at a gateway in sight goes in;
// a shulker in reach dies to the bot's swings and drops the shells the fixture gives it; crafting turns 2 shells and a chest into a box;
// walking either arrives or fails where a test says; a chest slot holds 64.
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { Vec3 } = require('vec3')
const { runTrip } = require('../brain/shulkers/trip')
const { retrievalPlan, explorePoints, normalizeConfig, configGap, confirmation } = require('../brain/shulkers/plan')

const keyOf = (dim, pos) => `${dim}|${pos.join(',')}`
const OWNER = 'Player'
const ROUTE = {
  chest: [10, 64, 10], portal: [800, 30, -1400], gateway: [96, 75, 0], stance: [92, 74, 0], exit: [0, 62, 0], boxes: 2
}
const ARRIVAL = [100, 49, 0]
const SPAWN = [0, 64, 0]
const OUTER = [1200, 70, 40]
const RETURN_GATEWAY = [1201, 72, 40]
const CITY = [1260, 80, 60]

function endWorld({
  bag = {}, health = 20, shulkers = [[1262, 81, 60], [1258, 82, 62], [1264, 83, 58], [1261, 80, 63], [1259, 84, 57], [1263, 80, 61]], drops = () => 1, reach = () => true, visible = () => true,
  walkable = () => true, dragon = false, gateway = true, returnGateway = true, exitLit = true, chestGains = true, craftWorks = true,
  hitCost = 0, levitate = [], abortWhen = null, city = CITY, gatewayDead = false
} = {}) {
  const sim = {
    dim: 'overworld', pos: [12, 64, 12], clock: 1e9, health, checks: 0, walks: [], throws: [], fights: [], crafts: 0, stored: [],
    bag: { bread: 16, ender_pearl: 6, iron_sword: 1, chest: 4, ...bag }, chest: {}, items: [], nextId: 1, levitate: [...levitate], dragon
  }
  const blocks = new Map([[keyOf('overworld', ROUTE.portal), 'end_portal'], [keyOf('the_end', ROUTE.exit), exitLit ? 'end_portal' : 'bedrock']])
  if (gateway) blocks.set(keyOf('the_end', ROUTE.gateway), 'end_gateway')
  if (returnGateway) blocks.set(keyOf('the_end', RETURN_GATEWAY), 'end_gateway')
  const purpur = city ? [city, [city[0] + 1, city[1], city[2]]] : []
  sim.shulkers = new Map(shulkers.map((pos, index) => [index + 100, { id: index + 100, pos, reach: reach(index), visible: visible(index), drops: drops(index) }]))
  const near = (pos, radius) => sim.dim === 'the_end' && Math.hypot(pos[0] - sim.pos[0], pos[2] - sim.pos[2]) <= radius
  const count = (name) => sim.bag[name] || 0
  const give = (name, amount) => { sim.bag[name] = count(name) + amount }
  sim.io = {
    now: () => sim.clock,
    checkpoint() {
      sim.checks++
      if (abortWhen && !sim.aborted && abortWhen(sim)) { sim.aborted = true; const error = new Error('paused'); error.name = 'AbortError'; throw error }
    },
    count, health: () => sim.health, food: () => count('bread'), hasWeapon: () => count('iron_sword') > 0,
    dimension: () => sim.dim, position: () => [...sim.pos],
    blockName: (pos) => blocks.get(keyOf(sim.dim, pos)) || 'air',
    walkTo: async (pos, { label } = {}) => {
      sim.clock += 20000
      sim.walks.push({ dim: sim.dim, to: [...pos], label })
      if (!walkable(sim.dim, pos, sim.pos)) return { ok: false, err: 'no path' }
      sim.pos = [...pos]
      return { ok: true }
    },
    enterPortal: async (pos, want) => {
      if (blocks.get(keyOf(sim.dim, pos)) !== 'end_portal') return false
      if (sim.dim === 'overworld') { sim.dim = 'the_end'; sim.pos = [...ARRIVAL] } else { sim.dim = 'overworld'; sim.pos = [...SPAWN] }
      return sim.dim === want
    },
    throwPearl: async (pos) => {
      if (!count('ender_pearl') || blocks.get(keyOf(sim.dim, pos)) !== 'end_gateway') return { thrown: false }
      sim.bag.ender_pearl--
      sim.throws.push([...pos])
      if (gatewayDead && pos.join() === ROUTE.gateway.join()) return { thrown: true, teleported: false, at: [...sim.pos] }
      if (pos.join() === ROUTE.gateway.join()) sim.pos = [...OUTER]
      else if (pos.join() === RETURN_GATEWAY.join()) sim.pos = [ROUTE.gateway[0] + 2, ROUTE.gateway[1], 0]
      return { thrown: true, teleported: true, at: [...sim.pos] }
    },
    scan: (radius) => ({
      dragon: sim.dim === 'the_end' && sim.dragon,
      shulkers: [...sim.shulkers.values()].filter(entity => entity.visible && near(entity.pos, radius)).map(entity => ({ id: entity.id, pos: entity.pos })),
      shells: sim.items.filter(item => near(item.pos, radius)).map(item => ({ id: item.id, pos: item.pos })),
      purpur: purpur.filter(pos => near(pos, radius)),
      gateways: [...blocks].filter(([key, name]) => name === 'end_gateway' && key.startsWith(sim.dim + '|')).map(([key]) => key.split('|')[1].split(',').map(Number)).filter(pos => near(pos, radius))
    }),
    fight: async (id) => {
      sim.clock += 5000
      const entity = sim.shulkers.get(id)
      sim.fights.push(id)
      if (!entity) return { outcome: 'refused' }
      if (!entity.reach) return { outcome: 'unreachable' }
      sim.health -= hitCost
      sim.shulkers.delete(id)
      for (let drop = 0; drop < entity.drops; drop++) sim.items.push({ id: sim.nextId++, pos: entity.pos })
      return { outcome: 'gone' }
    },
    pickup: async (id) => { const index = sim.items.findIndex(item => item.id === id); if (index < 0) return false; sim.items.splice(index, 1); give('shulker_shell', 1); return true },
    levitating: () => sim.levitate.length > 0 && sim.levitate.shift(),
    settle: async () => { sim.clock += 1500 },
    craft: async (item, wanted) => {
      while (craftWorks && count('shulker_box') < wanted && count('shulker_shell') >= 2 && count('chest') >= 1) { sim.bag.shulker_shell -= 2; sim.bag.chest--; give('shulker_box', 1); sim.crafts++ }
      return count('shulker_box') >= wanted
    },
    goto: async () => sim.dim === 'overworld',
    readChest: async () => ({ stacks: Object.entries(sim.chest).filter(([, amount]) => amount > 0).map(([name, amount]) => ({ name, count: amount })), free: 20 }),
    store: async (pos, name, amount) => {
      const moved = Math.min(amount, count(name))
      sim.bag[name] = count(name) - moved
      if (chestGains) sim.chest[name] = (sim.chest[name] || 0) + moved
      sim.stored.push([name, moved])
      return moved
    }
  }
  return sim
}
const confirmed = (at = 1e9) => ({ confirmed: { by: OWNER, at } })
const go = (sim, st, config = ROUTE, mode = 'trip') => runTrip(sim.io, config, st, { owner: OWNER, mode })

test('a paused outbound trip cannot cross on a home request or after revocation', async () => {
  for (const mode of ['home', 'trip']) {
    const sim = endWorld({ abortWhen: () => true })
    const state = confirmed()
    sim.io.enterPortal = async () => assert.fail('unexpected portal entry')
    await assert.rejects(go(sim, state), { name: 'AbortError' })
    assert.strictEqual(state.trip.phase, 'out')
    if (mode === 'trip') state.confirmed.withdrawn = 'owner revoked'
    const result = await go(sim, state, ROUTE, mode)
    assert.strictEqual(result.status, mode === 'home' ? 'home' : 'unconfirmed')
  }
})

test('victory confirmation is checked again at the portal', async () => {
  const sim = endWorld()
  const state = confirmed()
  const walk = sim.io.walkTo
  sim.io.walkTo = async (...args) => { const result = await walk(...args); state.confirmed.withdrawn = 'owner revoked'; return result }
  sim.io.enterPortal = async () => assert.fail('unexpected portal entry')
  assert.strictEqual((await go(sim, state)).status, 'unconfirmed')
})

// ---- part 1: the trip loop ----

test('trip: with the owner\'s word it crosses both gateways, fights only shulkers in sight, crafts and verifies boxes in the chest, and saves a plan', async () => {
  const sim = endWorld({ bag: { shulker_shell: 1, shulker_box: 1 } })
  const st = confirmed()
  const result = await go(sim, st)
  assert.strictEqual(result.status, 'filled', result.why)
  const trip = result.record
  assert.strictEqual(trip.delivered, 2)
  assert.deepStrictEqual(sim.chest, { shulker_box: 2 }, 'the chest read back holds the two boxes')
  assert.strictEqual(sim.bag.shulker_shell, 1, 'the bot\'s own shell stays in its bag')
  assert.strictEqual(sim.bag.shulker_box, 1, 'the bot\'s own box stays in its bag')
  assert.strictEqual(sim.dim, 'overworld')
  assert.deepStrictEqual(trip.crossings.map(crossing => [crossing.through, crossing.verified]),
    [['stronghold portal', true], ['main gateway', true], ['return gateway', true], ['exit portal', true]])
  assert.deepStrictEqual(sim.throws, [ROUTE.gateway, RETURN_GATEWAY], 'one pearl out, one pearl back')
  assert.strictEqual(trip.pearlsUsed, 2)
  assert.ok(sim.fights.every(id => id >= 100), 'only shulkers are fought')
  assert.strictEqual(trip.fights.length, 4, 'one fight a shell, four shells for two boxes')
  assert.strictEqual(trip.earned, 4)
  assert.deepStrictEqual(sim.items, [], 'no shell left lying')
  assert.strictEqual(st.plan.city.shulkersLeft, 2)
  assert.deepStrictEqual(st.plan.outerArrival, OUTER)
  assert.deepStrictEqual(st.plan.returnGateway, RETURN_GATEWAY)
  assert.deepStrictEqual(st.plan.city.pos, CITY)
  const plan = retrievalPlan(normalizeConfig(ROUTE), st)
  assert.ok(plan.lines.some(line => line.includes('1260 80 60')), plan.lines.join(' | '))
  assert.strictEqual(st.trip, null, 'the trip is closed')

  // a second order: the next trip walks straight to the city it saw, and two verified trips make the route repeatable
  const again = await go(sim, st, { ...ROUTE, boxes: 3 })
  assert.strictEqual(again.status, 'filled', again.why)
  const secondTrip = sim.walks.slice(sim.walks.findLastIndex(walk => walk.label === 'the End portal'))
  const firstSearch = secondTrip.find(walk => walk.dim === 'the_end' && walk.label !== 'the gateway stance')
  assert.strictEqual(firstSearch.label, 'the city seen last trip')
  assert.deepStrictEqual(firstSearch.to, CITY)
  assert.ok(!secondTrip.some(walk => /^ring/.test(walk.label || '')), 'no search rings: the plan led straight to the city')
  assert.strictEqual(again.record.delivered, 1)
  assert.strictEqual(st.plan.city.shulkersLeft, 0, 'the plan does not promise the shulkers already fought')
  assert.strictEqual(retrievalPlan(normalizeConfig(ROUTE), st).ready, false)
  assert.strictEqual(st.repeatable, true)
  assert.strictEqual(sim.chest.shulker_box, 3)
})

test('trip: no word, another player\'s word, a withdrawn or stale word, an undeclared route, few pearls or no weapon: nothing is walked', async () => {
  const cases = [
    [{}, /has not confirmed/],
    [{ confirmed: { by: 'Stranger', at: 1e9 } }, /only Player/],
    [{ confirmed: { by: OWNER, at: 1e9, withdrawn: 'withdrawn by Player' } }, /withdrawn/],
    [{ confirmed: { by: OWNER, at: 1e9 - 8 * 24 * 3600000 } }, /more than a week old/]
  ]
  for (const [st, why] of cases) {
    const sim = endWorld()
    const result = await go(sim, st)
    assert.strictEqual(result.status, 'unconfirmed')
    assert.match(result.why, why)
    assert.strictEqual(sim.walks.length, 0)
  }
  const undeclared = endWorld()
  assert.strictEqual((await go(undeclared, confirmed(), { ...ROUTE, gateway: null })).status, 'not-configured')
  assert.match(configGap(normalizeConfig({ ...ROUTE, stance: [60, 70, 0] })), /within 8 blocks/)
  const poor = endWorld({ bag: { ender_pearl: 3 } })
  assert.match((await go(poor, confirmed())).why, /3 ender pearls/)
  const unarmed = endWorld({ bag: { iron_sword: 0 } })
  assert.match((await go(unarmed, confirmed())).why, /no sword or axe/)
  const weak = endWorld({ health: 10 })
  assert.strictEqual((await go(weak, confirmed())).status, 'not-ready')
  assert.strictEqual(poor.walks.length + unarmed.walks.length + weak.walks.length, 0)
  assert.strictEqual(confirmation({}, { owner: OWNER, now: 0 }).ok, false)
})

test('trip: a dragon seen on arrival withdraws the word, stops where it stands, throws no pearl and blocks the next trip', async () => {
  const sim = endWorld({ dragon: true })
  const st = confirmed()
  const result = await go(sim, st)
  assert.strictEqual(result.status, 'dragon-seen')
  assert.match(st.confirmed.withdrawn, /a dragon was seen at 100 49 0/)
  assert.deepStrictEqual(sim.throws, [])
  assert.deepStrictEqual(sim.fights, [])
  assert.deepStrictEqual(sim.pos, ARRIVAL, 'no walk in the End once a dragon is seen')
  assert.match(st.blocked, /dragon-seen/)
  const next = await go(endWorld(), st)
  assert.strictEqual(next.status, 'blocked')
})

test('trip: no gateway in sight, no walkable way across the main island, or a dead gateway: home by the exit portal, nothing dug or bridged', async () => {
  const noGateway = endWorld({ gateway: false })
  const first = await go(noGateway, confirmed())
  assert.strictEqual(first.status, 'no-gateway')
  assert.strictEqual(noGateway.dim, 'overworld')
  assert.strictEqual(noGateway.bag.ender_pearl, 6, 'no pearl thrown at a missing gateway')

  const cut = endWorld({ walkable: (dim, pos) => !(dim === 'the_end' && pos.join() === ROUTE.stance.join()) })
  const second = await go(cut, confirmed())
  assert.strictEqual(second.status, 'no-access')
  assert.match(second.why, /stopped at 100 49 0 .*agreed bridge/)
  assert.strictEqual(cut.dim, 'overworld')
  assert.deepStrictEqual(second.record.crossings.map(crossing => crossing.through), ['stronghold portal', 'exit portal'])

  const dead = endWorld({ gatewayDead: true })
  const fourth = await go(dead, confirmed())
  assert.strictEqual(fourth.status, 'gateway-dead')
  assert.strictEqual(dead.throws.length, 2, 'two throws, then home')
  assert.strictEqual(dead.dim, 'overworld')
  assert.strictEqual(fourth.record.outerArrival, undefined)

  const unlit = endWorld({ gateway: false, exitLit: false })
  const third = await go(unlit, confirmed())
  assert.strictEqual(third.status, 'stranded')
  assert.match(third.why, /exit portal at 0 62 0 is not open/)
})

test('trip: no return gateway beside the outer arrival is stranded at once, before any search', async () => {
  const sim = endWorld({ returnGateway: false })
  const st = confirmed()
  const result = await go(sim, st)
  assert.strictEqual(result.status, 'stranded')
  assert.deepStrictEqual(sim.pos, OUTER)
  assert.strictEqual(sim.walks.filter(walk => walk.dim === 'the_end').length, 1, 'only the walk to the throwing stance')
  assert.match(st.blocked, /stranded/)
})

test('trip: the search is bounded by radius, time and walk failures, and an empty search still comes home', async () => {
  const empty = endWorld({ city: null, shulkers: [] })
  const result = await go(empty, confirmed())
  assert.strictEqual(result.status, 'no-city', result.why)
  const points = explorePoints(normalizeConfig(ROUTE), OUTER)
  const searchWalks = empty.walks.filter(walk => walk.dim === 'the_end' && /^ring/.test(walk.label))
  assert.ok(searchWalks.length <= points.length && searchWalks.length > 0)
  assert.ok(searchWalks.every(walk => Math.hypot(walk.to[0] - OUTER[0], walk.to[2] - OUTER[2]) <= normalizeConfig(ROUTE).exploreRadius + 1))
  assert.strictEqual(empty.dim, 'overworld')

  const islands = endWorld({ city: null, shulkers: [], walkable: (dim, pos) => !(dim === 'the_end' && pos[0] > 500 && Math.hypot(pos[0] - OUTER[0], pos[2] - OUTER[2]) > 8) })
  const cut = await go(islands, confirmed())
  assert.strictEqual(cut.status, 'no-city')
  assert.match(cut.why, /4 search points in a row had no walkable way/)
  assert.strictEqual(islands.walks.filter(walk => /^ring/.test(walk.label || '')).length, 4)

  const slow = endWorld({ city: null, shulkers: [] })
  const timed = await go(slow, confirmed(), { ...ROUTE, exploreMs: 60000 })
  assert.match(timed.why, /1 minute search ended/)
  assert.ok(slow.walks.filter(walk => /^ring/.test(walk.label || '')).length <= 4)
})

test('trip: fights are bounded by reach, health, levitation and a fight cap; spare shells are stored, never left in the bag', async () => {
  const far = endWorld({ reach: () => false })
  const out = await go(far, confirmed())
  assert.match(out.why, /out of reach/)
  assert.strictEqual(far.fights.length, 3)
  assert.strictEqual(far.dim, 'overworld')

  const hurt = endWorld({ hitCost: 9 })
  const weak = await go(hurt, confirmed())
  assert.strictEqual(hurt.fights.length, 1, 'health below 12 after the first fight ends the collection')
  assert.strictEqual(weak.status, 'short')
  assert.deepStrictEqual(hurt.chest, { shulker_shell: 1 }, 'one shell is not a box; it is stored and checked')

  // the bot's own shells are never crafted: two shells earned make one box, its own three stay in the bag
  const owned = endWorld({ bag: { shulker_shell: 3 }, shulkers: [[1262, 81, 60], [1258, 82, 62]] })
  const one = await go(owned, confirmed())
  assert.strictEqual(one.record.delivered, 1)
  assert.strictEqual(owned.bag.shulker_shell, 3)

  const floating = endWorld({ levitate: [true, true] })
  const settled = await go(floating, confirmed())
  assert.strictEqual(settled.status, 'filled')

  const stingy = endWorld({ drops: () => 0, shulkers: Array.from({ length: 12 }, (unused, index) => [1250 + index, 80, 60]) })
  const capped = await go(stingy, confirmed())
  assert.strictEqual(stingy.fights.length, 8)
  assert.match(capped.why, /8 fights/)
})

test('trip: delivery is judged by the chest read back: a failed craft, a chest that does not gain and shells lost on the way', async () => {
  const other = endWorld()
  other.io.store = async (pos, item, amount) => { other.chest[item] = (other.chest[item] || 0) + amount; return 0 }
  const unrelated = await go(other, confirmed())
  assert.strictEqual(unrelated.record.delivered, 0)
  assert.strictEqual(unrelated.status, 'store-failed')

  const noCraft = endWorld({ craftWorks: false })
  const failed = await go(noCraft, confirmed())
  assert.strictEqual(failed.status, 'craft-failed')
  assert.strictEqual(noCraft.chest.shulker_shell, 4, 'the shells go into the chest, not the bag')

  const sink = endWorld({ chestGains: false })
  const lost = await go(sink, confirmed())
  assert.strictEqual(lost.status, 'store-failed')
  assert.strictEqual(lost.record.delivered, 0)

  // two shells fall out of the bag between the fights and home: one box, the loss booked
  const leaky = endWorld()
  const exitPortal = leaky.io.enterPortal
  leaky.io.enterPortal = async (pos, want) => { if (want === 'overworld') leaky.bag.shulker_shell -= 2; return exitPortal(pos, want) }
  const partial = await go(leaky, confirmed())
  assert.strictEqual(partial.status, 'delivered')
  assert.strictEqual(partial.record.lost, 2)
  assert.strictEqual(partial.record.delivered, 1)
})

test('trip: a stop in the middle keeps the trip open; "home" brings the cargo back and delivers it', async () => {
  const sim = endWorld({ abortWhen: (world) => (world.bag.shulker_shell || 0) >= 2 })
  const st = confirmed()
  await assert.rejects(go(sim, st), /paused/)
  assert.ok(st.trip, 'the trip stays open')
  assert.strictEqual(st.trip.phase, 'collect')
  assert.strictEqual(sim.dim, 'the_end')
  const fightsBefore = sim.fights.length
  assert.strictEqual(sim.items.length, 1, 'the stop came with the third shell still on the ground')
  const home = await go(sim, st, ROUTE, 'home')
  assert.strictEqual(home.status, 'delivered', home.why)
  assert.strictEqual(sim.dim, 'overworld')
  assert.strictEqual(st.trip, null)
  assert.deepStrictEqual(sim.items, [], 'the drop was picked up before leaving')
  assert.deepStrictEqual(sim.chest, { shulker_box: 1, shulker_shell: 1 })
  assert.strictEqual(sim.fights.length, fightsBefore, 'coming home fights nothing more')
  assert.strictEqual((await go(endWorld(), {}, ROUTE, 'home')).status, 'idle')
})

// ---- part 2: the module by chat, and the live io over the real body skills ----
const { rig, fakeCtx } = require('./treefarm.helpers')
const makeSkills = require('../brain/autopilot/skills')
const { goals } = require('mineflayer-pathfinder')

function bodySkills(bot, dir) {
  bot.clickWindow = async () => {}
  bot.closeWindow = () => {}
  const skills = makeSkills({ bot, api: { statePath: (name) => path.join(dir, name), log() {}, say() {}, safehand: { ensureSafeForMove: async () => {} } }, log() {} })
  clearInterval(bot._resyncTimer); clearInterval(bot._hotbarTimer)
  skills.wait = async () => {}
  return skills
}
// a stand-in for nav that refuses any walk with digging escalation and puts the bot two blocks short of the goal
function plainNav(bot) {
  const nav = {
    walks: [],
    goto: async (goal, opts = {}) => {
      assert.strictEqual(opts.escalate, false, 'every walk of the shulker trip is plain: no digging escalation')
      nav.walks.push(opts.label)
      bot.entity.position = new Vec3(Math.floor(goal.x) - 1.5, 64, Math.floor(goal.z) + 0.5)
      return { ok: true }
    }
  }
  return nav
}
function moduleHost(bot, dir) {
  const said = [], submitted = [], cmds = []
  const api = {
    bot, ownerName: OWNER, PRIORITY: { FURNACE: 30 }, goals, nav: plainNav(bot), safehand: { ensureSafeForMove: async () => {} },
    scheduler: { submit: (task) => { submitted.push(task); return task }, cancel: () => {} },
    say: (text) => said.push(text), log: () => {}, statePath: (name) => path.join(dir, name), now: () => 1e9,
    commands: { add: (command) => cmds.push(command) }
  }
  const chat = (text, user = OWNER) => {
    const command = cmds.find(entry => entry.match(user, text))
    assert.ok(command, `no module answers "${text}"`)
    command.run(user, text, text)
    return said.at(-1)
  }
  return { api, said, chat, submitted, cmds }
}

test('module: only the owner declares the route, confirms the victory and starts a trip; a withdrawn word keeps the bot out of the End', () => {
  const { bot } = rig({ pos: [0.5, 64, 0.5], inv: { bread: 12 }, storage: false, depositStub: false })
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shulkers-mod-'))
  const host = moduleHost(bot, dir)
  require('../brain/shulkers')(host.api)
  assert.match(host.chat('shulker start'), /name it first: "shulker chest X Y Z"/)
  assert.match(host.chat('shulker chest 10 64 10', 'Stranger'), /Only Player/)
  for (const [key, pos] of [['chest', ROUTE.chest], ['portal', ROUTE.portal], ['gateway', ROUTE.gateway], ['throw', ROUTE.stance]]) host.chat(`shulker ${key} ${pos.join(' ')}`)
  assert.match(host.chat('shulker exit 0 62 0'), /The route is declared/)
  assert.match(host.chat('shulker want 3'), /3 boxes in all, 0 delivered/)
  assert.match(host.chat('shulker start'), /has not confirmed the dragon is dead/)
  assert.match(host.chat('shulker victory', 'Stranger'), /Only Player/)
  assert.match(host.chat('shulker start', 'Stranger'), /Only Player can send me/)
  assert.strictEqual(host.submitted.length, 0)
  assert.match(host.chat('shulker status', 'Stranger'), /victory not confirmed/)
  assert.match(host.chat('shulker victory'), /you beat the dragon/)
  assert.match(host.chat('shulker status'), /victory confirmed/)
  assert.match(host.chat('shulker plan', 'Stranger'), /No retrieval plan: no trip has reached the outer islands yet/)
  assert.match(host.chat('shulker revoke'), /withdrawn/)
  assert.match(host.chat('shulker start'), /Not going to the End: the confirmation was withdrawn/)
  assert.strictEqual(host.submitted.length, 0)
  host.chat('shulker victory')
  assert.match(host.chat('shulker start'), /Going for 3 shulker boxes: portal 800 30 -1400, gateway 96 75 0/)
  assert.strictEqual(host.submitted.length, 1)
  assert.match(host.chat('shulker start'), /already running/)
  assert.ok(!host.cmds.some(command => command.match(OWNER, 'kill the ender dragon')), 'this job answers no dragon request')
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'shulkers.json'), 'utf8'))
  assert.strictEqual(saved.run.confirmed.by, OWNER)
})

test('io: sees only shulkers in line of sight, refuses to fight anything but a shulker, swings only with sight, and throws a pearl only at a gateway in view', async () => {
  const { bot } = rig({ pos: [0.5, 64, 0.5], inv: { iron_sword: 1, ender_pearl: 3, bread: 12 }, storage: false, depositStub: false })
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shulkers-io-'))
  const skills = bodySkills(bot, dir)
  const host = moduleHost(bot, dir)
  const { makeShulkerIo } = require('../brain/shulkers/io')
  const io = makeShulkerIo({ api: host.api, bot, S: skills, ctx: fakeCtx() })
  bot.attack = (entity) => { bot.actions.push(['attack', entity.name, entity.id]); entity.hits = (entity.hits || 0) + 1; if (entity.hits >= 2) delete bot.entities[entity.id] }
  // a stone wall at x = 3 hides what stands behind it
  for (let wallY = 64; wallY <= 67; wallY++) for (let wallZ = -6; wallZ <= 6; wallZ++) bot.setBlock(3, wallY, wallZ, 'stone')
  bot.entities[1] = { id: 1, name: 'shulker', position: new Vec3(-1.5, 64, 0.5), height: 1 }
  bot.entities[2] = { id: 2, name: 'shulker', position: new Vec3(4.5, 64, 0.5), height: 1 }
  bot.entities[3] = { id: 3, name: 'ender_dragon', position: new Vec3(-2.5, 70, 0.5), height: 8 }
  const view = io.scan(24)
  assert.deepStrictEqual(view.shulkers.map(shulker => shulker.id), [1], 'the shulker behind the wall is not seen')
  assert.strictEqual(view.dragon, true)

  assert.deepStrictEqual(await io.fight(3), { outcome: 'refused' })
  assert.deepStrictEqual(await io.fight(2), { outcome: 'no-sight' })
  assert.deepStrictEqual(await io.fight(1), { outcome: 'gone' })
  assert.deepStrictEqual(bot.actions.filter(action => action[0] === 'attack'), [['attack', 'shulker', 1], ['attack', 'shulker', 1]], 'only the shulker in sight was hit')

  bot.setBlock(6, 65, 0, 'end_gateway')
  bot.setBlock(-4, 65, 0, 'end_gateway')
  let thrown = 0
  bot.activateItem = () => { thrown++; bot.take('ender_pearl', 1); bot.entity.position = new Vec3(1200.5, 70, 40.5) }
  assert.deepStrictEqual(await io.throwPearl([6, 65, 0]), { thrown: false }, 'the gateway behind the wall is not thrown at')
  assert.strictEqual(thrown, 0)
  const crossed = await io.throwPearl([-4, 65, 0])
  assert.deepStrictEqual(crossed, { thrown: true, teleported: true, at: [1200, 70, 40] })
  assert.strictEqual(bot.count('ender_pearl'), 2)
  assert.ok(!bot.actions.some(action => /dig|place/.test(action[0])))
})

test('source: the shulker job has no dig, place or block-use call, and its one attack is behind the shulker check', () => {
  const dirName = path.join(__dirname, '..', 'brain', 'shulkers')
  const source = fs.readdirSync(dirName).filter(name => name.endsWith('.js')).map(name => fs.readFileSync(path.join(dirName, name), 'utf8')).join('\n')
  assert.ok(!/\.dig\(|placeBlock|placeAgainst|placeWork|activateBlock|escalate: true/.test(source))
  assert.strictEqual(source.match(/bot\.attack\(/g).length, 1)
  assert.match(source, /first\.name !== 'shulker'\) return \{ outcome: 'refused' \}/)
})

test('through brain/index.js: the module loads beside the End prep, answers "shulker" phrases, adds no routine and starts nothing by itself', async () => {
  const attachBrain = require('../brain')
  const testRig = rig({ storage: false, depositStub: false })
  const said = []
  const brain = attachBrain({
    bot: testRig.bot, say: (text) => said.push(text), goals: testRig.bot.goals, tryGoto: testRig.bot.tryGoto, stopNav() {}, navigateRaw() {}, navActive: () => false, handleCommand: () => false,
    farm: { isBusy: () => false, stop() {}, async harvest() {}, async storeCrops() {} }, excavation: { isRunning: () => false, stop() {} }, routines: { farm: false, lastFarmRun: 0 }, saveRoutines() {},
    jobs: { async bedRoutine() {} }, dir: testRig.dir, stateDir: path.join(testRig.dir, 'state'), idleAfterMs: 30,
    moduleEntries: ['charcoal', 'warehouse', 'kits', 'endprep', 'shulkers'].map(name => ({ name, path: path.join(__dirname, '..', 'brain', name, 'index.js') }))
  })
  try {
    assert.ok(!brain.status().logTail.some(line => /BRAIN_MODULE_ERROR/.test(line)), brain.status().logTail.join(' / '))
    assert.ok(!brain.scheduler.status().routines.some(routine => /shulker/.test(routine.name)), 'no routine: a trip runs only on request')
    const route = (text) => brain.route('OGWO', text, { handleCommand: () => false })
    route('shulker chest 1 64 1'); route('shulker status')
    assert.match(said.at(-1), /^Shulker trip idle: 0\/2 boxes delivered; victory not confirmed; name it first: "shulker portal X Y Z"\.$/, said.join(' | '))
    route('kill the ender dragon')
    assert.match(said.at(-1), /The dragon is yours/, 'the End prep still answers the dragon request; this job adds no dragon command')
    route('shulker start')
    assert.ok(brain.scheduler.idle(), 'nothing queued')
  } finally { brain.stop(); testRig.stop(); try { testRig.bot.emit('end') } catch {} }
})
