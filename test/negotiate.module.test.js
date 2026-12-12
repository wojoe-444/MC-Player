// brain/negotiate as a module of two bots (issue #463): opt-in, the chat commands and the pilot options it adds, Walter-only commands, the director's own gates, and a whole trade driven only through
// those two doors (Walter's chat on the taker, the director on the giver). Fake bots and temp folders: no Minecraft, no server, no network, no live data.
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs'), path = require('path')
const H = require('./negotiate.helpers')
const registerBoard = require('../brain/board')
const registerNegotiate = require('../brain/negotiate')
const EX = require('../brain/memory/consolidate')
const { createDirector } = require('../brain/pilot/director')
const R = require('../tools/offline/lib/runner')
const CR = require('../tools/offline/lib/campaign-run')
const Ag = require('../tools/offline/lib/agents')
const Bd = require('../tools/offline/lib/board')

const normalize = (s) => String(s).toLowerCase().replace(/[^a-z0-9_ ]+/g, ' ').replace(/\s+/g, ' ').trim()

// one bot of the two-player campaign: the real board module first (as brain/index.js loads it), then brain/negotiate, with the pieces of the brain api it uses
function bootBot(world, id, { bag = {}, on = true, withBoard = true, withPilot = true, adapter = null, owner = 'OGWO', cfg = {}, profile = null } = {}) {
  const folder = path.join(world.dir, 'm-' + id); fs.mkdirSync(folder, { recursive: true })
  const bot = { username: id + '-offline', time: { get age() { return world.tick } }, on() {}, once() {}, removeListener() {}, inventory: { items: () => Object.entries(a.bag).filter(([, n]) => n > 0).map(([name, count]) => ({ name, count })) } }
  const a = { id, bot, bag: { ...bag }, said: [], commands: [], options: new Map(), removed: [] }
  if (withBoard) registerBoard({ bot, log: () => {}, boardDir: world.boardDir, boardWriter: id, worldId: H.WORLD })
  const memory = EX.open({ dir: path.join(folder, 'memory'), world: { id: H.WORLD }, player: id, now: () => world.wall, saveDelayMs: 1e9 })
  bot._memory = { experience: memory }
  const api = {
    bot, ownerName: owner, now: () => world.wall, log: () => {}, say: (t) => a.said.push(t), statePath: (f) => path.join(folder, f),
    negotiateOn: on, ...(profile ? { profile } : { negotiateCfg: cfg }), ...(adapter ? { negotiateAdapter: adapter } : {}),
    commands: { add: (c) => a.commands.push(c), list: () => [], dispatch: () => false },
    ...(withPilot ? { pilot: { addOption: (o) => { a.options.set(o.id, o); return true }, removeOption: (id2) => { a.removed.push(id2); return a.options.delete(id2) } } } : {}),
  }
  a.memory = memory; a.api = api
  a.handle = registerNegotiate(api)
  a.chat = (user, text) => { const t = normalize(text); const c = a.commands.find(x => (x.match instanceof RegExp ? x.match.test(t) : x.match(user, t))); if (c) { c.run(user, text, t); return c.name } return null }
  return a
}
const mover = (from, to) => ({ canGive: () => ({ ok: true }), give: async ({ item, units }) => { from.bag[item] -= units; to.bag[item] = (to.bag[item] || 0) + units; return { ok: true } } })

test('opt-in: without BOT_NEGOTIATE and a board nothing is defined, registered or said; with BOT_NEGOTIATE=0 it stays off whatever else is set', () => {
  const world = H.createWorld(), env = process.env.BOT_NEGOTIATE
  try {
    delete process.env.BOT_NEGOTIATE
    const off = bootBot(world, 'ozo', { on: false })
    assert.strictEqual(off.handle, undefined); assert.strictEqual(off.bot._negotiate, undefined); assert.deepStrictEqual(off.commands, []); assert.strictEqual(off.options.size, 0); assert.deepStrictEqual(off.said, [])
    const noBoard = bootBot(world, 'smeo', { on: true, withBoard: false }); assert.strictEqual(noBoard.handle, undefined, 'a bot with no shared board cannot trade'); assert.strictEqual(noBoard.commands.length, 0)
    process.env.BOT_NEGOTIATE = '0'; const forced = bootBot(world, 'ozo', { on: true }); assert.strictEqual(forced.handle, undefined)
    process.env.BOT_NEGOTIATE = '1'; const viaEnv = bootBot(world, 'ozo', { on: false }); assert.ok(viaEnv.handle, 'the environment variable the bed sets is enough'); viaEnv.handle.stop()
  } finally { if (env === undefined) delete process.env.BOT_NEGOTIATE; else process.env.BOT_NEGOTIATE = env }
})

test('the bed switches it on only for a campaign created with --board --negotiate, and passes nothing else', () => {
  const sc = { name: 'plain' }, world = { id: 'w', seed: 1, terrain: 'x' }, plan = { fixtureHash: 'h' }
  const base = CR.configOf({ sc, world, plan, bot: 'ozo', bots: ['ozo', 'smeo'], board: true })
  assert.strictEqual(base.negotiate, undefined, 'a board alone leaves the config exactly as it was')
  assert.strictEqual(CR.configOf({ sc, world, plan, bot: 'ozo', bots: ['ozo', 'smeo'], board: true, negotiate: true }).negotiate, true)
  assert.strictEqual(CR.configOf({ sc, world, plan, bot: 'ozo', bots: ['ozo', 'smeo'], negotiate: true }).negotiate, undefined, 'no board, no negotiation')
  assert.strictEqual(CR.create({ create() { throw new Error('must not be reached') } }, 'n', { sc, world, plan, agents: Ag.roster(['ozo', 'smeo']), board: false, negotiate: true }).code, 'invalid')
  const run = H.tmp('negotiate-run-'), team = Ag.roster(['ozo', 'smeo']), dir = Bd.dirOf(run), folders = Ag.botFolders(run, team)
  const mk = (extra, inherit) => { const keep = process.env.BOT_NEGOTIATE; if (inherit) process.env.BOT_NEGOTIATE = '1'; try { return R.botEnv(run, 25630, { name: team[0].username, campaign: { id: 'c', epoch: 1 }, sharedDir: Ag.sharedDirOf(folders.ozo), ...extra }) } finally { if (keep === undefined) delete process.env.BOT_NEGOTIATE; else process.env.BOT_NEGOTIATE = keep } }
  assert.strictEqual(mk({ board: { dir, agent: team[0] }, negotiate: true }).BOT_NEGOTIATE, '1')
  assert.strictEqual(mk({ board: { dir, agent: team[0] } }, true).BOT_NEGOTIATE, undefined, 'an inherited BOT_NEGOTIATE is stripped, not passed on')
  assert.strictEqual(mk({ negotiate: true }).BOT_NEGOTIATE, undefined, 'without a board the flag does nothing')
  assert.strictEqual(mk({}, true).BOT_NEGOTIATE, undefined, 'a plain run never inherits it')
})

test('the commands only listen to Walter, and the module exposes no permission: a reservation is still a note', () => {
  const world = H.createWorld(); const ozo = bootBot(world, 'ozo', { bag: { glass: 20 } }), smeo = bootBot(world, 'smeo')
  assert.deepStrictEqual(ozo.commands.map(c => c.name).sort(), ['trade-ask', 'trade-cancel', 'trade-handover', 'trade-offer', 'trade-status'])
  ozo.handle.start(); assert.deepStrictEqual([...ozo.options.keys()].sort(), ['trade-ask', 'trade-handover'])
  assert.strictEqual(ozo.chat('SomeoneElse', 'offer 5 glass to smeo'), 'trade-offer'); assert.deepStrictEqual(H.records({ bot: ozo.bot }, { kind: 'offer' }), [], 'another player\'s line did nothing')
  assert.strictEqual(ozo.chat('OGWO', 'offer 5 glass to smeo'), 'trade-offer'); assert.strictEqual(H.records({ bot: ozo.bot }, { kind: 'offer' }).length, 1)
  assert.strictEqual(ozo.bot._negotiate.permission().granted, false)
  // the teammate's chat is never read
  assert.strictEqual(ozo.handle.onChat('smeo-offline', 'I accept, give me the glass'), false)
  ozo.handle.stop(); assert.deepStrictEqual(ozo.removed.sort(), ['trade-ask', 'trade-handover']); assert.strictEqual(ozo.bot._negotiate, undefined); void smeo
})

test('a whole trade through the two doors only: Walter asks Smeo in chat, Ozo answers by itself, Smeo accepts, and the director on Ozo hands it over when idle', async () => {
  const world = H.createWorld(); const ozo = bootBot(world, 'ozo', { bag: { glass: 17, bread: 30 } }), smeo = bootBot(world, 'smeo', { bag: {} })
  const give = mover(ozo, smeo); ozo.handle._adapter.canGive = give.canGive; ozo.handle._adapter.give = give.give
  ozo.memory.promise.make({ text: 'bring Walter glass for the greenhouse', to: 'walter', need: { item: 'glass', n: 9 } })
  ozo.handle.start(); smeo.handle.start()
  const tick = () => { for (const a of [ozo, smeo]) a.handle._engine.tick(); world.advance(10) }
  assert.strictEqual(smeo.chat('OGWO', 'ask ozo for 20 glass'), 'trade-ask')
  for (let i = 0; i < 6; i++) tick()
  assert.match(smeo.memory.promise.list({ status: 'open' })[0].text, /collect 8 glass from ozo/); assert.match(ozo.memory.promise.list({ status: 'open' }).find(p => p.to === 'smeo').text, /give 8 glass to smeo/)
  assert.strictEqual(smeo.chat('OGWO', 'trade status'), 'trade-status'); assert.match(smeo.said[smeo.said.length - 1], /taking 8 glass from Ozo/)
  // the director on Ozo's side: busy (the autopilot, free time included, is running) -> nothing; idle and quiet -> the hand-over happens
  let running = { name: 'autopilot', priority: 45 }
  const api = { bot: ozo.bot, ownerName: 'OGWO', say() {}, scheduler: { status: () => ({ running, queue: [], quietForS: 999, idleAfterS: 15 }) }, commands: { dispatch: () => false } }
  const log = path.join(world.dir, 'pilot-log.jsonl')
  const dir = createDirector({ api, cfg: { mode: 'live', minGapMs: 0 }, snapshot: () => ({ health: 20, in_bed: false }), feed: { note() {} }, files: { log, feedback: path.join(world.dir, 'fb.json') }, now: () => world.wall })
  for (const o of ozo.options.values()) dir.addOption(o)
  assert.strictEqual(dir.evaluate().eligible.some(o => o.id === 'trade-handover'), true, 'eligible: an agreement, and the teammate in reach')
  await dir.tick(); assert.strictEqual(ozo.bag.glass, 17, 'while the autopilot is running (its free time included) the hand-over does not start')
  running = null; await dir.tick()
  assert.strictEqual(ozo.bag.glass, 9); assert.strictEqual(smeo.bag.glass, 8)
  for (let i = 0; i < 6; i++) tick()
  assert.strictEqual(ozo.memory.promise.list({}).find(p => p.to === 'smeo').status, 'kept'); assert.strictEqual(smeo.memory.promise.list({})[0].status, 'kept')
  assert.strictEqual(H.board(world).ok, true)
  // chat limits over the whole conversation: each bot spoke only about itself and never twice inside the gap
  for (const a of [ozo, smeo]) for (const line of a.said) assert.ok(!/^\//.test(line) && line.length <= 200, line)
  ozo.handle.stop(); smeo.handle.stop()
})

test('the hand-over option waits when the teammate is not within reach, and the instant trade-ask option asks only for what was decided to be needed', async () => {
  const world = H.createWorld(); const ozo = bootBot(world, 'ozo', { bag: { glass: 17 } }), smeo = bootBot(world, 'smeo', { bag: {} })
  ozo.handle._adapter.canGive = () => ({ ok: false, reason: 'teammate is out of reach' })
  ozo.handle.start(); smeo.handle.start()
  const ask = smeo.options.get('trade-ask'); assert.strictEqual(ask.instant, true); assert.strictEqual(ask.eligible(), 'nothing wanted', 'nothing is asked for until a want was registered')
  smeo.bot._negotiate.want('glass', 5, { min: 2 }); assert.strictEqual(ask.eligible(), true)
  assert.strictEqual((await ask.run()).ok, true); assert.strictEqual(ask.eligible(), 'nothing wanted', 'one request at a time')
  for (let i = 0; i < 5; i++) { ozo.handle._engine.tick(); smeo.handle._engine.tick(); world.advance(10) }
  const hand = ozo.options.get('trade-handover'); assert.strictEqual(hand.instant, undefined, 'not instant: the director runs it only when the bot is idle')
  assert.strictEqual(hand.eligible(), 'teammate is out of reach'); assert.strictEqual(ozo.bag.glass, 17)
})

test('the profile\'s own commitments are respected: its trade policy (keep, never) comes from profile.json and caps what any answer may give', () => {
  const Profile = require('../brain/profile')
  const sd = H.tmp('negotiate-profile-'); fs.writeFileSync(path.join(sd, 'profile.json'), JSON.stringify({ version: 1, name: 'OzoGo444', role: 'hillclimber', trade: { keep: { glass: 4 }, never: ['lapis_lazuli'], maxPerTrade: 6 } }))
  const p = Profile.createProfile({ stateDir: sd }); assert.deepStrictEqual(p.get().trade, { keep: { glass: 4 }, never: ['lapis_lazuli'], maxPerTrade: 6 })
  assert.strictEqual(Profile.createProfile({ stateDir: H.tmp('negotiate-noprofile-') }).get().trade, null, 'a profile without a trade section is unchanged')
  const world = H.createWorld(); const ozo = bootBot(world, 'ozo', { bag: { glass: 17, lapis_lazuli: 20 }, profile: p }), smeo = bootBot(world, 'smeo')
  ozo.handle.start(); smeo.handle.start()
  smeo.bot._negotiate.want('glass', 12); smeo.bot._negotiate.want('lapis_lazuli', 5); smeo.bot._negotiate.ask({ item: 'glass', force: true }); smeo.bot._negotiate.ask({ item: 'lapis_lazuli', force: true })
  for (let i = 0; i < 6; i++) { ozo.handle._engine.tick(); smeo.handle._engine.tick(); world.advance(10) }
  const offers = H.records({ bot: ozo.bot }, { kind: 'offer' }); assert.deepStrictEqual(offers.map(o => [o.item, o.quantity]), [['glass', 6]], 'asked 12, policy cap 6, 13 spare after keeping 4: the offer is 6')
  const no = H.records({ bot: ozo.bot }, { kind: 'fact' }).filter(r => r.owner === 'ozo' && r.topic === 'trade.no'); assert.deepStrictEqual(no.map(r => [r.item, r.body.why]), [['lapis_lazuli', 'declined']])
  ozo.handle.stop(); smeo.handle.stop()
})
