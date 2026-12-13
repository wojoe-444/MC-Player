// brain/memory/world: the per-world, per-player map of observed places and resources (issue #448). Model, store, policy and legacy import.
// Pure fixtures: temp folders, a fake clock, no server and no live data. The observer (rays, windows, events) is in worldmem.observer.test.js.
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs'), path = require('path')
const W = require('../brain/memory/world')
const { importLegacy } = require('../brain/memory/world/legacy')
const { tmp, clock } = require('./worldmem.helpers')

const EYE = { x: 0.5, y: 65.6, z: 0.5 }
const HOUR = 3600000, DAY = 24 * HOUR
function mk(o = {}) {
  const c = o.clock || clock(), dir = o.dir || tmp()
  const mem = W.open({ dir, world: { id: o.world || 'level:1001:alpha', source: 'explicit' }, player: o.player || 'ozogo444', now: c.now, saveDelayMs: 5, ...o.open })
  return { mem, c, dir }
}
const sight = (mem, x, y, z, name, extra = {}) => mem.observeBlock({ pos: { x, y, z }, name, via: 'sight', eye: EYE, ...extra })
const ironVein = (mem) => { for (const [x, y, z] of [[3, 65, 0], [3, 65, 1], [3, 66, 0]]) sight(mem, x, y, z, 'iron_ore'); sight(mem, 3, 66, 1, 'deepslate_iron_ore') }
const here = { x: 0, y: 64, z: 0 }

test('recall: observed quantity, nearest site, family names, and "unseen" says nothing about the world', () => {
  const { mem } = mk(); ironVein(mem); sight(mem, -3, 64, 0, 'coal_ore')
  const r = mem.recall({ resource: 'iron', from: here })
  assert.strictEqual(r.verdict, 'available'); assert.strictEqual(r.sites.length, 1, 'one vein, four blocks')
  const s = r.sites[0]
  assert.strictEqual(s.status, 'available'); assert.strictEqual(s.cells, 4); assert.deepStrictEqual(s.blocks, { iron_ore: 3, deepslate_iron_ore: 1 })
  assert.strictEqual(s.quantity.observed, 4); assert.strictEqual(s.quantity.atLeast, true); assert.strictEqual(r.quantity.available, 4)
  assert.strictEqual(s.src, 'sight'); assert.strictEqual(s.dist, 3); assert.strictEqual(s.travel.known, false); assert.strictEqual(s.travel.basis, 'straight-line-estimate')
  assert.deepStrictEqual(mem.recall({ resource: 'raw_iron', from: here }).sites[0].pos, s.pos, 'raw_iron, iron_ore and iron are one family')
  assert.strictEqual(mem.recall({ resource: 'coal_ore' }).sites.length, 1)
  const none = mem.recall({ resource: 'diamond' })
  assert.strictEqual(none.verdict, 'unseen'); assert.deepStrictEqual(none.sites, []); assert.match(none.note, /never observed.*says nothing/)
})

test('two veins are two sites, the nearer first', () => {
  const { mem } = mk(); ironVein(mem)
  for (const [x, y, z] of [[-30, 20, 40], [-30, 21, 40]]) sight(mem, x, y, z, 'iron_ore', { eye: { x: -30, y: 21.6, z: 38 } })
  const r = mem.recall({ resource: 'iron', from: here })
  assert.strictEqual(r.total, 2); assert.ok(r.sites[0].dist < r.sites[1].dist); assert.strictEqual(r.sites[1].cells, 2)
})

test('unloaded is told apart from unseen, stale and depleted: a known site in a chunk that is not loaded cannot be confirmed from here', () => {
  let loadedNow = true
  const { mem } = mk({ open: { loaded: () => loadedNow } }); ironVein(mem)
  assert.strictEqual(mem.recall({ resource: 'iron' }).verdict, 'available')
  loadedNow = false
  const r = mem.recall({ resource: 'iron' })
  assert.strictEqual(r.verdict, 'unloaded'); assert.strictEqual(r.sites[0].status, 'unloaded'); assert.strictEqual(r.quantity.unloaded, 4); assert.match(r.note, /cannot be confirmed/)
  assert.strictEqual(mem.recall({ resource: 'diamond' }).verdict, 'unseen')
})

test('depleted: seen gone, mined out; kept for a week; seen again later and it is corrected back', () => {
  const { mem, c } = mk(); ironVein(mem)
  c.adv(1000)
  for (const [x, y, z] of [[3, 65, 0], [3, 65, 1], [3, 66, 0]]) mem.observeBlock({ pos: { x, y, z }, name: 'air', via: 'mined' })
  mem.observeBlock({ pos: { x: 3, y: 66, z: 1 }, name: 'air', via: 'sight', eye: EYE })      // looked at the empty spot
  const r = mem.recall({ resource: 'iron', from: here })
  assert.strictEqual(r.verdict, 'depleted'); assert.strictEqual(r.sites[0].status, 'depleted'); assert.strictEqual(r.quantity.depleted, 4); assert.strictEqual(r.quantity.available, 0)
  assert.strictEqual(mem.corrections().filter(x => x.kind === 'gone').length, 4)
  c.adv(8 * DAY); mem.sweep()
  assert.strictEqual(mem.recall({ resource: 'iron' }).verdict, 'unseen', 'a depletion is kept for a week, then forgotten')
  sight(mem, 3, 65, 0, 'iron_ore'); c.adv(1000); mem.observeBlock({ pos: { x: 3, y: 65, z: 0 }, name: 'air', via: 'mined' }); c.adv(1000)
  assert.strictEqual(sight(mem, 3, 65, 0, 'iron_ore').corrected, 'changed')
  assert.strictEqual(mem.recall({ resource: 'iron' }).verdict, 'available')
  assert.ok(mem.corrections().some(x => x.kind === 'returned'))
})

test('contradictions: the stronger or newer source wins, a weaker or older claim is refused and logged; an aged-out belief yields to any newer one', () => {
  const { mem, c } = mk()
  mem.observeBlock({ pos: { x: 9, y: 65, z: 9 }, name: 'iron_ore', via: 'told' })               // somebody said there is iron here
  c.adv(1000)
  assert.strictEqual(sight(mem, 9, 65, 9, 'air').corrected, 'gone', 'a clear view of nothing outranks hearsay')
  assert.strictEqual(mem.recall({ resource: 'iron' }).verdict, 'depleted')
  c.adv(1000)
  const weak = mem.observeBlock({ pos: { x: 9, y: 65, z: 9 }, name: 'iron_ore', via: 'legacy' })
  assert.strictEqual(weak.rejected, true); assert.strictEqual(mem.recall({ resource: 'iron' }).verdict, 'depleted', 'an old file does not resurrect it')
  const rej = mem.corrections().filter(x => x.rejected); assert.strictEqual(rej.length, 1); assert.strictEqual(rej[0].by, 'legacy')
  // a late report that is older than what is held is refused whatever its source
  const old = mem.observeBlock({ pos: { x: 9, y: 65, z: 9 }, name: 'iron_ore', via: 'sight', eye: EYE, t: c.t - 60000 })
  assert.strictEqual(old.rejected, true)
  // a fresh sighting of a log, then hearsay that it is gone: refused while the sighting is young, accepted once it has aged out
  sight(mem, 5, 65, 5, 'oak_log'); c.adv(HOUR)
  assert.strictEqual(mem.observeBlock({ pos: { x: 5, y: 65, z: 5 }, name: 'air', via: 'told' }).rejected, true)
  c.adv(6 * DAY)
  assert.strictEqual(mem.observeBlock({ pos: { x: 5, y: 65, z: 5 }, name: 'air', via: 'told' }).corrected, 'gone')
})

test('expiry: beliefs lose confidence by category, go stale, then expire; quantities have their own shorter clock', () => {
  const { mem, c } = mk(); ironVein(mem); sight(mem, 6, 65, 6, 'oak_log')
  c.adv(7 * HOUR)
  const wood = mem.recall({ resource: 'wood' })
  assert.strictEqual(wood.sites[0].status, 'available', 'location is still trusted')
  assert.strictEqual(wood.quantity.available, 0); assert.strictEqual(wood.quantity.olderThanTtl, 1, 'but the count is older than its 6 hours and is not totalled')
  c.adv(25 * DAY)
  assert.strictEqual(mem.recall({ resource: 'iron' }).verdict, 'stale'); assert.match(mem.recall({ resource: 'iron' }).note, /look again/)
  assert.strictEqual(mem.recall({ resource: 'wood' }).verdict, 'unseen', 'a tree seen 25 days ago has expired (3 day half-life)')
  c.adv(60 * DAY)
  assert.strictEqual(mem.recall({ resource: 'iron' }).verdict, 'unseen'); assert.ok(mem.recall({ resource: 'iron', includeExpired: true }).total > 0)
  const gone = mem.sweep(); assert.ok(gone.cells >= 4); assert.strictEqual(Object.keys(mem.data.cells).length, 0)
})

test('containers: contents are what was seen when it was opened; counts older than 20 minutes are stale and left out of totals; an emptied chest is depleted', () => {
  const { mem, c } = mk()
  mem.observeContainer({ pos: { x: 4, y: 64, z: 4 }, items: { iron_ingot: 5, bread: 7 }, via: 'opened', own: 'self' })
  let s = mem.stock({ item: 'iron_ingot', from: here })
  assert.strictEqual(s.verdict, 'available'); assert.strictEqual(s.totals.available, 5); assert.strictEqual(s.sites[0].count, 5); assert.strictEqual(s.sites[0].access.mode, 'free')
  c.adv(21 * 60000)
  s = mem.stock({ item: 'iron_ingot' }); assert.strictEqual(s.verdict, 'stale'); assert.strictEqual(s.totals.available, 0); assert.strictEqual(s.totals.stale, 5)
  c.adv(1000)
  const r = mem.observeContainer({ pos: { x: 4, y: 64, z: 4 }, items: { bread: 7 }, via: 'opened', own: 'self' })
  assert.deepStrictEqual(r.changed, { iron_ingot: [5, 0] })
  s = mem.stock({ item: 'iron_ingot' }); assert.strictEqual(s.verdict, 'depleted'); assert.ok(s.sites[0].emptiedAt)
  assert.ok(mem.corrections().some(x => x.kind === 'emptied' && /iron_ingot/.test(x.was)))
  assert.strictEqual(mem.stock({ item: 'diamond' }).verdict, 'unseen'); assert.strictEqual(mem.stock({ item: /^bread$/ }).verdict, 'available')
})

test("access rights follow Walter's rules: ask first for anything but shared crop food, never a reserved chest, never the property, and a told rule wins", () => {
  const { mem } = mk()
  mem.setPolicy({ noDig: (p) => p.x >= 100 && p.x <= 110, reserved: () => new Set(['40,64,40']) })
  mem.observeContainer({ pos: { x: 10, y: 64, z: 10 }, items: { iron_ingot: 3, bread: 9 }, via: 'opened' })                        // unknown owner
  mem.observeContainer({ pos: { x: 20, y: 64, z: 20 }, items: { iron_ingot: 3, bread: 9 }, via: 'opened', own: 'shared' })
  mem.observeContainer({ pos: { x: 30, y: 64, z: 30 }, items: { iron_ingot: 3 }, via: 'opened', own: 'self' })
  mem.observeContainer({ pos: { x: 40, y: 64, z: 40 }, items: { iron_ingot: 3 }, via: 'opened', own: 'self' })                    // the reset-gear chest
  const acc = (item, x) => mem.stock({ item }).sites.find(s => s.pos.x === x)
  assert.strictEqual(acc('iron_ingot', 10).status, 'forbidden'); assert.strictEqual(acc('iron_ingot', 10).askable, true); assert.strictEqual(acc('iron_ingot', 10).access.reason, 'ask-first')
  assert.strictEqual(acc('bread', 10).askable, true, 'a chest not marked shared is not free even for bread')
  assert.strictEqual(acc('bread', 20).status, 'available'); assert.strictEqual(acc('bread', 20).access.reason, 'shared-crop-food')
  assert.strictEqual(acc('iron_ingot', 20).status, 'forbidden', 'shared chests give crop food, not iron')
  assert.strictEqual(acc('iron_ingot', 30).status, 'available'); assert.strictEqual(acc('iron_ingot', 40).access.reason, 'reserved'); assert.strictEqual(acc('iron_ingot', 40).askable, false)
  mem.told({ kind: 'container', pos: { x: 30, y: 64, z: 30 }, access: 'forbidden', why: 'walter said keep out' })
  assert.strictEqual(acc('iron_ingot', 30).status, 'forbidden'); assert.strictEqual(acc('iron_ingot', 30).access.reason, 'walter said keep out')
  for (const x of [101, 102]) sight(mem, x, 12, 0, 'iron_ore', { eye: { x, y: 13.6, z: 0 } })
  const r = mem.recall({ resource: 'iron', action: 'dig' }); const prop = r.sites.find(s => s.pos.x === 101)
  assert.strictEqual(prop.status, 'forbidden'); assert.strictEqual(prop.reason, 'property'); assert.strictEqual(prop.askable, false)
  assert.strictEqual(mem.recall({ resource: 'iron', action: 'use' }).sites.find(s => s.pos.x === 101).status, 'available', 'the rule is about digging')
})

test('isolation: two worlds with identical coordinates, two players in one world, and two dimensions never see each other', () => {
  const dir = tmp(), c = clock()
  const a = W.open({ dir, world: { id: 'level:1:alpha' }, player: 'ozogo444', now: c.now }), b = W.open({ dir, world: { id: 'level:2:beta' }, player: 'ozogo444', now: c.now })
  const a2 = W.open({ dir, world: { id: 'level:1:alpha' }, player: 'smeo444', now: c.now })
  sight(a, 3, 65, 0, 'iron_ore'); sight(b, 3, 65, 0, 'coal_ore')
  assert.strictEqual(a.recall({ resource: 'iron' }).verdict, 'available'); assert.strictEqual(b.recall({ resource: 'iron' }).verdict, 'unseen')
  assert.strictEqual(b.recall({ resource: 'coal' }).verdict, 'available'); assert.strictEqual(a.recall({ resource: 'coal' }).verdict, 'unseen')
  assert.strictEqual(a2.recall({ resource: 'iron' }).verdict, 'unseen', 'another player in the same world keeps their own memory')
  assert.strictEqual(a.recall({ resource: 'iron', dim: 'the_nether' }).verdict, 'unseen'); assert.strictEqual(a.recall({ resource: 'iron', dim: 'minecraft:overworld' }).verdict, 'available')
  assert.notStrictEqual(a.store.file, b.store.file); assert.notStrictEqual(a.store.file, a2.store.file)
  assert.strictEqual(a.observeBlock({ pos: { x: 1, y: 65, z: 1 }, name: 'iron_ore', via: 'sight', eye: EYE, world: 'level:2:beta' }).code, 'wrong-world')
  assert.strictEqual(a.observeBlock({ pos: { x: 1, y: 65, z: 1 }, name: 'iron_ore', via: 'sight', eye: EYE, player: 'smeo444' }).code, 'wrong-player')
  assert.strictEqual(a.recall({ resource: 'iron' }).total, 1)
  for (const m of [a, b, a2]) m.save()
  // a folder copied over another's: the header does not match, so the file is set aside and never read
  fs.copyFileSync(a.store.file, b.store.file)
  const b2 = W.open({ dir, world: { id: 'level:2:beta' }, player: 'ozogo444', now: c.now })
  assert.strictEqual(b2.store.status.quarantined.why, 'identity-mismatch'); assert.strictEqual(b2.recall({ resource: 'iron' }).verdict, 'unseen')
  assert.ok(fs.readdirSync(path.dirname(b.store.file)).some(f => /identity-mismatch/.test(f)))
  const a3 = W.open({ dir, world: { id: 'level:1:alpha' }, player: 'ozogo444', now: c.now })
  assert.strictEqual(a3.recall({ resource: 'iron' }).verdict, 'available', 'the real owner is untouched')
})

test('ids: names that slug alike never collide, nothing escapes the folder, and "unknown" is never a world or a player', () => {
  const dir = tmp(), c = clock()
  const x = W.open({ dir, world: { id: 'Café/World' }, player: 'ozo', now: c.now }), y = W.open({ dir, world: { id: 'Cafe-World' }, player: 'ozo', now: c.now })
  assert.notStrictEqual(x.store.file, y.store.file)
  const evil = W.open({ dir, world: { id: '../../etc/passwd' }, player: '..\\..\\x', now: c.now })
  assert.ok(path.resolve(evil.store.file).startsWith(path.resolve(dir, 'world') + path.sep))
  for (const bad of ['unknown', '', 'undefined', null, 'x'.repeat(200)]) assert.throws(() => W.open({ dir, world: { id: bad }, player: 'ozo' }), /world id/)
  assert.throws(() => W.open({ dir, world: { id: 'level:9:z' }, player: 'unknown' }), /player id/)
  assert.strictEqual(W.identity.resolveWorld({ env: {}, bot: {} }), null, 'no identity, no memory: never a shared bucket')
  assert.strictEqual(W.identity.resolveWorld({ env: { BOT_WORLD_ID: 'level:5:q' } }).source, 'explicit')
  assert.strictEqual(W.identity.resolveWorld({ env: {}, bot: { spawnPoint: { x: 10.7, z: -3.5 }, version: '1.21.6' } }), null, 'shared spawn is not an identity')
  assert.strictEqual(W.identity.resolvePlayer({ bot: { username: 'OzoGo444' } }), 'ozogo444')
})

test('fair observation at the door: x-ray, scans and unseen sight are refused with a code and counted; nothing is stored', () => {
  let see = true
  const { mem } = mk({ open: { verifySight: () => see } })
  for (const via of ['xray', 'scan', 'findBlocks', 'chunk', 'server', 'debug']) assert.strictEqual(mem.observeBlock({ pos: { x: 3, y: 65, z: 0 }, name: 'diamond_ore', via, eye: EYE }).code, 'unfair', via)
  assert.strictEqual(mem.observeBlock({ pos: { x: 3, y: 65, z: 0 }, name: 'diamond_ore', via: 'sight' }).code, 'unfair', 'sight needs an eye')
  assert.strictEqual(mem.observeBlock({ pos: { x: 90, y: 65, z: 0 }, name: 'diamond_ore', via: 'sight', eye: EYE }).code, 'unfair', 'beyond sight range')
  see = false
  assert.strictEqual(mem.observeBlock({ pos: { x: 3, y: 65, z: 0 }, name: 'diamond_ore', via: 'sight', eye: EYE }).why, 'no clear line of sight')
  assert.strictEqual(mem.observeContainer({ pos: { x: 3, y: 65, z: 0 }, items: { diamond: 64 }, via: 'opened', eye: { x: 80, y: 65, z: 0 } }).code, 'unfair', 'a chest opened from 80 blocks away')
  see = true
  assert.strictEqual(mem.observeBlock({ pos: { x: 3, y: 65, z: 0 }, name: 'diamond_ore', via: 'magic', eye: EYE }).code, 'invalid')
  assert.strictEqual(mem.observeBlock({ pos: { x: 3, y: 65, z: 0 }, name: 'diamond_ore', via: 'walked' }).code, 'invalid', 'a block is not learned by walking')
  assert.strictEqual(mem.observeBlock({ pos: null, name: 'diamond_ore', via: 'sight', eye: EYE }).code, 'invalid')
  assert.strictEqual(mem.observeBlock({ pos: { x: 3, y: 65, z: 0 }, name: 'diamond_ore', via: 'sight', eye: EYE, t: mem.data.created + 10 * DAY }).code, 'invalid', 'news from the future')
  assert.strictEqual(Object.keys(mem.data.cells).length, 0); assert.strictEqual(mem.digest().rejected.unfair, 10); assert.strictEqual(mem.recall({ resource: 'diamond' }).verdict, 'unseen')
})

test('hazards: lava blocks, deaths and mobs are recalled by distance; a mob sighting lapses in minutes, a death does not', () => {
  const { mem, c } = mk()
  sight(mem, 1, 63, 1, 'lava'); sight(mem, 2, 63, 1, 'magma_block')
  mem.observeHazard({ h: 'death', pos: { x: 20, y: 40, z: 20 }, via: 'self', note: 'fell' }); mem.observeHazard({ h: 'mob:creeper', pos: { x: 4, y: 64, z: 4 }, via: 'sight', eye: EYE })
  let hz = mem.hazardsNear(here, 50)
  assert.deepStrictEqual(hz.map(h => h.kind), ['lava', 'magma_block', 'mob:creeper', 'death']); assert.ok(hz[0].dist <= hz[3].dist)
  assert.strictEqual(mem.hazardsNear(here, 3).length, 2); assert.strictEqual(mem.hazardsNear(here, 50, { dim: 'the_nether' }).length, 0)
  c.adv(4 * 60000); hz = mem.hazardsNear(here, 50)
  assert.ok(!hz.some(h => h.kind === 'mob:creeper')); assert.ok(hz.some(h => h.kind === 'death'))
  assert.strictEqual(mem.recall({ resource: 'lava' }).verdict, 'available', 'lava is also a place you can ask about')
  assert.strictEqual(mem.observeHazard({ h: 'bad name!', pos: here, via: 'self' }).code, 'invalid')
})

test('travel cost: the mean of real walks (either way), a success rate, and a labelled guess from distance alone where nothing was walked', () => {
  const { mem, c } = mk(), A = { x: 0, y: 64, z: 0 }, B = { x: 40, y: 64, z: 0 }
  mem.observeTravel({ from: A, to: B, ms: 10000, via: 'walked' }); mem.observeTravel({ from: { x: 2, y: 64, z: 1 }, to: { x: 41, y: 64, z: 0 }, ms: 14000, via: 'walked' })
  mem.observeTravel({ from: A, to: B, ms: 60000, ok: false, via: 'walked' })
  let t = mem.travelCost(A, B)
  assert.strictEqual(t.known, true); assert.strictEqual(t.secs, 12); assert.strictEqual(t.samples, 2); assert.strictEqual(t.successRate, 0.67); assert.deepStrictEqual(t.range, [10, 14]); assert.strictEqual(t.basis, 'walked')
  assert.strictEqual(mem.travelCost(B, A).basis, 'walked-reverse')
  assert.strictEqual(mem.travelCost(B, A, { forwardOnly: true }).known, false)
  mem.observeTravel({ from: B, to: A, ms: 7000, via: 'walked' })
  assert.strictEqual(mem.travelCost(B, A).basis, 'walked-reverse')
  assert.strictEqual(mem.travelCost(B, A, { forwardOnly: true }).secs, 7)
  const guess = mem.travelCost(A, { x: 0, y: 64, z: 100 }); assert.strictEqual(guess.known, false); assert.strictEqual(guess.basis, 'straight-line-estimate'); assert.ok(guess.conf <= 0.2)
  assert.strictEqual(mem.travelCost(A, B, { dim: 'the_nether' }).known, false, 'a walk in the overworld says nothing about the nether')
  c.adv(60 * DAY); t = mem.travelCost(A, B); assert.strictEqual(t.stale, true)
  assert.strictEqual(mem.observeTravel({ from: A, to: B, ms: 1000, via: 'sight', eye: { x: 40, y: 65.6, z: 0 } }).code, 'invalid', 'a leg is learned by walking it')
})

test('persistence: a handle writes atomically, reopens with the same beliefs, and a newer format is opened read-only and never written over', async () => {
  const { mem, dir, c } = mk(); ironVein(mem); mem.observeContainer({ pos: { x: 4, y: 64, z: 4 }, items: { bread: 3 }, via: 'opened', own: 'self' })
  await new Promise(r => setTimeout(r, 40))                          // the debounced save
  assert.ok(fs.existsSync(mem.store.file)); assert.ok(!fs.existsSync(mem.store.file + '.tmp'))
  const again = W.open({ dir, world: { id: 'level:1001:alpha' }, player: 'ozogo444', now: c.now })
  assert.strictEqual(again.store.status.loaded, 'ok'); assert.strictEqual(again.recall({ resource: 'iron' }).sites[0].cells, 4); assert.strictEqual(again.stock({ item: 'bread' }).totals.available, 3)
  const j = JSON.parse(fs.readFileSync(mem.store.file, 'utf8')); j.v = 99; j.marker = 'future'; fs.writeFileSync(mem.store.file, JSON.stringify(j))
  const ro = W.open({ dir, world: { id: 'level:1001:alpha' }, player: 'ozogo444', now: c.now })
  assert.strictEqual(ro.store.status.readOnly, true); assert.strictEqual(ro.observeBlock({ pos: { x: 1, y: 65, z: 1 }, name: 'iron_ore', via: 'sight', eye: EYE }).ok, false)
  ro.dispose(); assert.strictEqual(JSON.parse(fs.readFileSync(mem.store.file, 'utf8')).marker, 'future')
  fs.writeFileSync(mem.store.file, '{ torn'); const torn = W.open({ dir, world: { id: 'level:1001:alpha' }, player: 'ozogo444', now: c.now })
  assert.strictEqual(torn.store.status.quarantined.why, 'unreadable'); assert.strictEqual(torn.recall({ resource: 'iron' }).verdict, 'unseen')
})

test('legacy files: read as weak beliefs once, only by the world that claimed them, never ahead of a real observation', () => {
  const root = tmp('wm-root-'), state = path.join(root, 'brain', 'state'), memDir = path.join(state, 'memory'); fs.mkdirSync(memDir, { recursive: true })
  const c = clock(), at = c.t - 3 * HOUR
  fs.writeFileSync(path.join(state, 'base-memory.json'), JSON.stringify({ chests: { '10,64,10': { items: { iron_ingot: 4 }, slots: 27, at } }, places: { home: { x: 5, y: 64, z: 5, kind: 'base' } }, deaths: [{ x: 50, y: 12, z: 50, t: at, cause: 'lava' }], trail: { '0|8|0': { n: 3, t: at } } }))
  fs.writeFileSync(path.join(root, 'chest-index.json'), JSON.stringify({ '20,64,20': { items: { bread: 12 }, at: c.t - 1000 }, '21,64,20': { error: 'no chest' } }))
  fs.writeFileSync(path.join(root, 'waypoints.json'), JSON.stringify({ Chicago: { x: 100, y: 70, z: 100 } }))
  fs.writeFileSync(path.join(state, 'site.json'), JSON.stringify({ name: 'Birch Farm', box: { x0: 140, x1: 150, y0: 69, y1: 75, z0: 410, z1: 420 }, chests: [[142, 69, 421]] }))
  const A = W.open({ dir: memDir, world: { id: 'level:1:alpha' }, player: 'smeo444', now: c.now }), dirs = { mem: memDir, state, root }
  const r = importLegacy({ mem: A, dirs, now: c.now })
  assert.strictEqual(r.claimed, true); assert.ok(r.containers >= 3); assert.strictEqual(r.deaths, 1)
  const s = A.stock({ item: 'iron_ingot' }); assert.strictEqual(s.sites[0].src, 'legacy'); assert.strictEqual(s.sites[0].ageMs, 3 * HOUR, 'the time it was really opened is kept'); assert.strictEqual(s.sites[0].status, 'forbidden', 'unknown owner: ask first')
  assert.strictEqual(A.stock({ item: 'bread' }).sites.length, 1); assert.strictEqual(A.place('chicago').x, 100); assert.strictEqual(A.place('site:birch farm').kind, 'site')
  assert.strictEqual(A.hazardsNear({ x: 50, y: 12, z: 50 }, 5)[0].kind, 'death')
  assert.deepStrictEqual(importLegacy({ mem: A, dirs, now: c.now }).files, [], 'a file that did not change is not read again')
  // a real opening is never overridden by an older file, but a NEWER legacy record (another module opened it) is accepted
  A.observeContainer({ pos: { x: 10, y: 64, z: 10 }, items: { iron_ingot: 9 }, via: 'opened', t: c.t })
  fs.writeFileSync(path.join(state, 'base-memory.json'), JSON.stringify({ chests: { '10,64,10': { items: { iron_ingot: 1 }, at } } }))
  importLegacy({ mem: A, dirs, now: c.now }); assert.strictEqual(A.stock({ item: 'iron_ingot' }).sites[0].count, 9)
  fs.writeFileSync(path.join(state, 'base-memory.json'), JSON.stringify({ chests: { '10,64,10': { items: { iron_ingot: 2 }, at: c.t + 1000 } } })); c.adv(2000)
  importLegacy({ mem: A, dirs, now: c.now }); assert.strictEqual(A.stock({ item: 'iron_ingot' }).sites[0].count, 2)
  // the second world in the same bot folder does not get the first world's chests
  const B = W.open({ dir: memDir, world: { id: 'level:2:beta' }, player: 'smeo444', now: c.now })
  const rb = importLegacy({ mem: B, dirs, now: c.now }); assert.strictEqual(rb.skipped, 'claimed-by-another-world'); assert.strictEqual(B.stock({ item: 'iron_ingot' }).verdict, 'unseen'); assert.strictEqual(B.digest().containers, 0)
})

test('brain/autopilot/memory.js hands what it learns to the world map and takes its policy from it; with no map running it behaves as before', () => {
  const { createMemory } = require('../brain/autopilot/memory')
  const dir = tmp('wm-ap-'), stateDir = path.join(dir, 'state'), file = path.join(stateDir, 'base-memory.json')
  const plain = createMemory({ file, dir, reserved: () => new Set() }); plain.setChest({ x: 1, y: 64, z: 1 }, { bread: 2 }, 27); assert.strictEqual(plain.world(), null); assert.strictEqual(plain.chestList().length, 1); plain.dispose()
  const c = clock(), wm = W.open({ dir: path.join(stateDir, 'memory'), world: { id: 'level:1:alpha' }, player: 'ozogo444', now: c.now })
  W.register(path.join(stateDir, 'memory'), wm)
  const mem = createMemory({ file: path.join(tmp('wm-other-'), 'other.json'), dir, reserved: () => new Set(['7,64,7']) })
  assert.strictEqual(mem.world(), null, 'looked up by folder: this memory file is not in the registered bot folder')
  mem.dispose()
  const live = createMemory({ file, dir, reserved: () => new Set(['7,64,7']) })
  assert.strictEqual(live.world(), wm)
  live.setChest({ x: 7, y: 64, z: 7 }, { iron_ingot: 4 }, 27); live.setChest({ x: 8, y: 64, z: 8 }, { iron_ingot: 2 }, 27)
  live.addDeath({ x: 30, y: 30, z: 30 }, 'zombie'); live.addPlace('Vantage', { x: 60, y: 90, z: 60 }, 'vantage')
  const s = wm.stock({ item: 'iron_ingot' })
  assert.strictEqual(s.sites.find(x => x.pos.x === 7).access.reason, 'reserved'); assert.strictEqual(s.sites.find(x => x.pos.x === 8).askable, true)
  assert.strictEqual(wm.hazardsNear({ x: 30, y: 30, z: 30 }, 3)[0].note, 'zombie'); assert.strictEqual(wm.place('vantage').kind, 'vantage')
  live.M.boxes = [{ min: [100, 0, 100], max: [120, 100, 120] }]
  sight(wm, 105, 12, 105, 'iron_ore', { eye: { x: 105, y: 13.6, z: 103 } })
  assert.strictEqual(wm.recall({ resource: 'iron' }).sites.find(x => x.pos.x === 105).reason, 'property', "the map answers with the autopilot's own no-dig zone")
  live.forgetChest({ x: 8, y: 64, z: 8 }); assert.strictEqual(wm.stock({ item: 'iron_ingot' }).sites.find(x => x.pos.x === 8).status, 'depleted')
  live.dispose(); W.unregister(path.join(stateDir, 'memory'), wm)
})

test('forBrief: what the dawn brief sees is a few lines of verdicts, with "unseen" for what was never observed', () => {
  const { mem } = mk(); ironVein(mem)
  const b = mem.forBrief(here)
  assert.strictEqual(b.resources.iron.verdict, 'available'); assert.strictEqual(b.resources.iron.dist, 3); assert.deepStrictEqual(b.resources.diamond, { verdict: 'unseen' })
  assert.ok(JSON.stringify(b).length < 700)
})

test('hard restrictions override a remembered grant', () => {
  const grant = { a: { mode: 'free' }, key: '1,2,3', pos: { x: 1, y: 2, z: 3 } }
  assert.strictEqual(W.rules.containerAccess(grant, 'bread', { reserved: new Set([grant.key]) }).mode, 'forbidden')
  assert.strictEqual(W.rules.cellAccess(grant, null, 'dig', { noDig: () => true }).mode, 'forbidden')
})
