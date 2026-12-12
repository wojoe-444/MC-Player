// Learning from real journeys (issue #449): the recorder samples the bot's own position while a go-to runs, keeps only the trips that arrived cleanly, tells stairs and boats
// from walking, and checks a camp on arrival. A fake bot walks a scripted path; no server, no map, no scan.
const test = require('node:test')
const assert = require('node:assert/strict')
const EventEmitter = require('events')
const { Vec3 } = require('vec3')
const H = require('./travel.helpers')
const { createRecorder } = require('../brain/nav/travel/record')
const Camp = require('../brain/nav/travel/camp')
const Desire = require('../brain/nav/travel/desire')

const SPEED = 0.215          // blocks per tick on foot

function fakeBot(opts = {}) {
  const bot = new EventEmitter()
  bot.entity = { position: new Vec3(0.5, 64, 0.5), vehicle: null }
  bot.game = { dimension: 'minecraft:overworld' }
  bot.food = 20
  bot.time = { timeOfDay: 1000 }
  bot.entities = {}
  bot.vehicle = null
  bot.blocks = new Map()
  bot.blockAt = (p) => { const f = new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)); const name = bot.blocks.get(`${f.x},${f.y},${f.z}`) || 'air'; return { name, position: f, boundingBox: name === 'air' ? 'empty' : 'block' } }
  bot.findBlocks = () => { throw new Error('the recorder must not scan the world') }
  bot.world = { raycast: () => { throw new Error('the recorder must not ray cast') } }
  bot.inventory = { items: () => (opts.items || []) }
  return bot
}
// walk from the bot's position to (x, z) at foot speed; `each(tick)` runs before every tick
async function walkTo(bot, x, z, each = () => {}) {
  const p = bot.entity.position.clone()
  const total = Math.hypot(x - p.x, z - p.z), n = Math.ceil(total / SPEED), dx = (x - p.x) / n, dz = (z - p.z) / n
  for (let i = 0; i < n; i++) { bot.entity.position = new Vec3(p.x + dx * (i + 1), p.y, p.z + dz * (i + 1)); each(i); bot.emit('physicsTick') }
}
function rig(o = {}) {
  const dir = o.dir || null
  const t = H.open({ dir })
  const bot = fakeBot(o)
  let on = true
  const rec = createRecorder({ bot, net: t.net, now: () => { t.c.t += 50; return t.c.t }, enabled: () => on, camp: o.camp })
  rec.attach()
  return { ...t, bot, rec, off: () => { on = false } }
}

test('a go-to that arrives is recorded: time in ticks, the line, the food it cost', async () => {
  const r = rig()
  const h = r.rec.begin({}, { label: 'the mine' })
  await walkTo(r.bot, 130.5, 0.5, (i) => { if (i === 300) r.bot.food = 19 })
  assert.equal(h.end({ ok: true }).ok, true)
  const [s] = r.net.segments()
  assert.ok(s && s.mode === 'walk')
  assert.ok(s.ticks > 580 && s.ticks < 640, 'ticks ' + s.ticks)
  assert.equal(r.net.node(s.b).name, 'the mine')
  assert.equal(s.supplies.food, 1)
  assert.equal(r.rec.status().kept, 1)
})

test('what the recorder reads is the bot itself: never a block scan, never a ray', async () => {
  const r = rig()                                  // findBlocks and world.raycast throw
  const h = r.rec.begin({}, {})
  await walkTo(r.bot, 60.5, 0.5)
  assert.doesNotThrow(() => h.end({ ok: true }))
})

test('stairs and a boat are told apart from the ground the bot stands on and the thing it sits in', async () => {
  const r = rig()
  for (let x = 40; x < 48; x++) r.bot.blocks.set(`${x},${64 + Math.floor((x - 40) * 0.75)},0`, 'oak_stairs')
  const h = r.rec.begin({}, { label: 'the tower' })
  await walkTo(r.bot, 40.5, 0.5)
  for (let x = 41; x <= 48; x++) { r.bot.entity.position = new Vec3(x + 0.5, 64 + (x - 40) * 0.75, 0.5); for (let k = 0; k < 10; k++) r.bot.emit('physicsTick') }
  await walkTo(r.bot, 80.5, 0.5)
  r.bot.vehicle = { name: 'oak_boat' }
  await walkTo(r.bot, 140.5, 0.5)
  r.bot.vehicle = null
  await walkTo(r.bot, 150.5, 0.5)
  assert.equal(h.end({ ok: true }).ok, true)
  const modes = r.net.segments().map(s => s.mode)
  assert.ok(modes.includes('stairs'), modes.join())
  assert.ok(modes.includes('boat'), modes.join())
  const boat = r.net.segments().find(s => s.mode === 'boat')
  assert.deepEqual(boat.supplies.items, { boat: 1 })
})

test('not kept: a failed go-to, one that dug or placed, a teleport, a death, a follow-me goal, another dimension, a trip along the network', async () => {
  const r = rig()
  let h = r.rec.begin({}, {}); await walkTo(r.bot, 60.5, 0.5); h.end({ ok: false, err: 'stuck' })
  h = r.rec.begin({}, {}); await walkTo(r.bot, 120.5, 0.5); r.bot.emit('diggingCompleted', {}); h.end({ ok: true })
  h = r.rec.begin({}, {}); await walkTo(r.bot, 180.5, 0.5); h.end({ ok: true, via: 'manual' })
  h = r.rec.begin({}, {}); await walkTo(r.bot, 200.5, 0.5); r.bot.entity.position = new Vec3(600, 64, 0); await walkTo(r.bot, 640.5, 0.5); h.end({ ok: true })
  assert.equal(r.rec.begin({}, { dynamic: true }), null, 'following a player is not a journey')
  h = r.rec.begin({}, {}); r.bot.game.dimension = 'minecraft:the_nether'; await walkTo(r.bot, 700.5, 0.5); h.end({ ok: true })
  r.bot.game.dimension = 'minecraft:overworld'
  h = r.rec.begin({}, {}); await walkTo(r.bot, 760.5, 0.5); r.bot.emit('death'); h.end({ ok: true })
  assert.equal(r.net.segments().length, 0)
  const why = r.rec.status().why
  for (const k of ['failed', 'edited', 'via manual', 'dimension', 'death']) assert.ok(why[k] >= 1, `${k}: ${JSON.stringify(why)}`)
  assert.ok(r.net.data.rejected.jump >= 1)
})

test('a death on a recorded line blocks the segments beside it', async () => {
  const r = rig()
  for (let k = 0; k < 2; k++) { r.bot.entity.position = new Vec3(0.5, 64, 0.5); const h = r.rec.begin({}, {}); await walkTo(r.bot, 100.5, 0.5); h.end({ ok: true }) }
  assert.equal(r.net.segments()[0].verified, true)
  r.bot.entity.position = new Vec3(0.5, 64, 0.5)
  const h = r.rec.begin({}, {}); await walkTo(r.bot, 50.5, 0.5); r.bot.emit('death'); h.end({ ok: true })
  assert.equal(r.net.status(r.net.segments()[0]), 'blocked')
  assert.equal(r.net.data.incidents.length, 1)
})

test('switched off: nothing is sampled and nothing is written', async () => {
  const dir = H.tmp('travel-')
  const r = rig({ dir })
  r.off()
  assert.equal(r.rec.begin({}, {}), null)
  await walkTo(r.bot, 100.5, 0.5)
  assert.equal(r.net.segments().length, 0)
  assert.equal(require('fs').existsSync(r.store.file), false)
  r.rec.detach()
  assert.equal(r.bot.listenerCount('physicsTick'), 0, 'every listener is removed again')
})

// ---------------------------------------------------------------- camps
function camp(bot, { door = true, bed = true, walls = true } = {}) {
  for (let x = -2; x <= 2; x++) for (let z = -2; z <= 2; z++) for (let y = 0; y <= 2; y++) {
    const edge = Math.abs(x) === 2 || Math.abs(z) === 2
    const k = `${200 + x},${64 + y},${10 + z}`
    if (y === 0) bot.blocks.set(k, 'stone')
    else if (edge && walls && !(x === 2 && z === 0 && y <= 1)) bot.blocks.set(k, 'oak_planks')
  }
  if (door) { bot.blocks.set('202,65,10', 'oak_door'); bot.blocks.set('202,66,10', 'oak_door') }
  if (bed) bot.blocks.set('199,65,9', 'red_bed')
}
const node = (net) => net.noteCamp({ name: 'camp1', pos: { x: 200, y: 64, z: 10 }, bed: true, door: true, sig: { solids: 50 } })

test('a camp that is as it was left is ok; hostiles are reported; a missing door or bed is mended or the camp is lost', () => {
  const w = H.open(), bot = fakeBot(); camp(bot); bot.entity.position = new Vec3(200.5, 65, 10.5)
  const n = node(w.net)
  const obs = Camp.observe(bot, n)
  assert.equal(obs.door, true); assert.equal(obs.bed, true); assert.ok(obs.solids >= 45, 'solids ' + obs.solids)
  assert.equal(Camp.verdict(n, obs).ok, true)
  bot.entities.z = { name: 'zombie', position: new Vec3(206, 65, 10) }
  const v = Camp.verdict(n, Camp.observe(bot, n))
  assert.deepEqual([v.ok, v.wait, v.lost], [false, true, false])
  delete bot.entities.z
  bot.blocks.delete('202,65,10'); bot.blocks.delete('202,66,10')
  const noDoor = Camp.verdict(n, Camp.observe(bot, n), { canRepair: true })
  assert.deepEqual([noDoor.ok, noDoor.lost, noDoor.repair], [false, false, ['door']])
  assert.equal(Camp.verdict(n, Camp.observe(bot, n), { canRepair: false }).lost, true, 'nothing to mend it with: not a shelter')
})

test('a crater is a lost camp, and a lost camp is no longer a shelter in the network', () => {
  const w = H.open(), bot = fakeBot(); camp(bot, { walls: false }); bot.entity.position = new Vec3(200.5, 65, 10.5)
  const n = node(w.net)
  const v = Camp.verdict(n, Camp.observe(bot, n), { canRepair: true })
  assert.equal(v.lost, true); assert.match(v.problems.join(), /crater/)
  w.net.arriveCamp(n.id, v)
  assert.equal(w.net.node(n.id).lost, true); assert.equal(w.net.node(n.id).shelter, false)
  w.net.arriveCamp(n.id, { ok: true })
  assert.equal(w.net.node(n.id).shelter, true, 'a later good look puts it back')
})

test('arriving at a camp through a recorded go-to checks it', async () => {
  const bot0 = fakeBot(); camp(bot0)
  let verdicts = 0
  const t = H.open(); const n = node(t.net)
  const bot = bot0
  const rec = createRecorder({ bot, net: t.net, now: () => (t.c.t += 50), camp: (at) => { const nn = t.net.nearestNode(at, 8); if (nn && nn.kind === 'camp') { verdicts++; t.net.arriveCamp(nn.id, Camp.verdict(nn, Camp.observe(bot, nn), { canRepair: true })) } } })
  rec.attach()
  const h = rec.begin({}, { label: 'camp1' })
  await walkTo(bot, 200.5, 10.5)
  assert.equal(h.end({ ok: true }).ok, true)
  assert.equal(verdicts, 1); assert.equal(t.net.node(n.id).camp.last.ok, true)
})

test('Camp.observe reads only the footprint it stands in; far from it, it reads nothing', () => {
  const w = H.open(), bot = fakeBot(); camp(bot); bot.entity.position = new Vec3(0.5, 64, 0.5)
  assert.equal(Camp.observe(bot, node(w.net)).far, true)
})

// ---------------------------------------------------------------- optional paths stay behind the build permissions
test('optional improvements only exist for verified routes, and every one needs an agreed job', () => {
  const w = H.open()
  const dip = [[0, 64, 0], [30, 64, 0], [32, 63, 0], [34, 64, 0], [70, 64, 0], [72, 65, 0], [74, 64, 0], [110, 64, 0]]
  w.net.recordJourney(H.journey(dip, { step: 2 }))
  const seg = w.net.segments()[0]
  assert.deepEqual(Desire.proposals(seg), [], 'a scouted segment gets no proposals')
  w.net.recordJourney(H.journey(dip, { step: 2 })); w.net.recordJourney(H.journey(dip, { step: 2 }))
  const kinds = Desire.proposals(seg).map(p => p.kind)
  assert.ok(kinds.includes('fill-hole') && kinds.includes('cut-bump'), kinds.join())
  // no permission function: nothing is allowed (Walter's rule 3)
  const none = Desire.optionalPaths(seg, {})
  assert.equal(none.allowed.length, 0); assert.ok(none.refused.every(p => /agreed job/.test(p.why)))
  // a job that covers only the hole
  const hole = Desire.proposals(seg).find(p => p.kind === 'fill-hole')
  const some = Desire.optionalPaths(seg, { permits: (kind, pos) => kind === 'fill-hole' })
  assert.ok(some.allowed.length >= 1 && some.allowed.every(p => p.kind === 'fill-hole')); assert.ok(some.refused.some(p => p.kind === 'cut-bump'))
  // the property is never touched, whatever the job says
  const inProp = Desire.optionalPaths(seg, { permits: () => true, noDigAt: (p) => p.x < 50 })
  assert.ok(inProp.allowed.every(p => p.at.x >= 50)); assert.ok(inProp.refused.some(p => /no-dig zone/.test(p.why)))
  // something that must not be touched there
  assert.equal(Desire.authorize(hole, { permits: () => true, holds: () => true }).allowed, false)
  // a throwing permission function is a no
  assert.equal(Desire.authorize(hole, { permits: () => { throw new Error('x') } }).allowed, false)
})

test('dirt paths need four walks, a shovel and stay within a tenth of the leg time; a blocked segment gets nothing', () => {
  const w = H.open()
  for (let i = 0; i < 3; i++) w.net.recordJourney(H.journey([[0, 64, 0], [100, 64, 0]]))
  const seg = w.net.segments()[0]
  assert.equal(Desire.proposals(seg, { shovel: true }).filter(p => p.kind === 'dirt-path').length, 0)
  w.net.recordJourney(H.journey([[0, 64, 0], [100, 64, 0]]))
  const n = Desire.proposals(seg, { shovel: true }).filter(p => p.kind === 'dirt-path').length
  assert.ok(n > 0 && n <= Math.floor(seg.ticks * 0.1 / 20), 'dirt path blocks ' + n)
  assert.equal(Desire.proposals(seg, { shovel: false }).filter(p => p.kind === 'dirt-path').length, 0)
  w.net.noteWalk(seg.id, { ok: false, reason: 'x' })
  assert.deepEqual(Desire.proposals(seg, { shovel: true }), [])
})
