'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { join } = require('node:path')
const { EventEmitter } = require('node:events')
const { Vec3 } = require('vec3')
const { goals } = require('mineflayer-pathfinder')
const { Reach } = require('../brain/nav/reach')
const { createUse } = require('../brain/nav/travel/use')
const { createEvidence } = require('../brain/nav/travel/evidence')
const H = require('./travel.helpers')
const D = require('../tools/offline/lib/detour')
const K = require('../tools/offline/lib/experience-fork')
const R = require('../tools/offline/lib/route-field')
const { main, dryRun } = require('../tools/offline/route-field')

test('only explicit development flag can start, staging is training only', async () => {
  for (const args of [[], ['--run'], ['--run-development', '--ignore-world']]) await assert.rejects(main(args))
  const plan = await dryRun()
  assert.deepEqual(plan.probes.map(p => p.keepNetwork), [true, false, true, true])
  for (const p of plan.probes) assert.deepEqual([p.resumed, p.actions], [['tick freeze'], ['probe']])
})

test('only the network disappears, operational files and empty folders survive', t => {
  const { fixture, world, player } = require('../tools/offline/lib/synthetic-route-checkpoint')
  const { state, root } = fixture(t)
  fs.writeFileSync(join(state, 'strategy.md'), 'test')
  const ctx = { worldId: world.id, player }
  const { channel } = R.network(state, ctx, true)
  const reset = K.treeHash(state, { exclude: [{ test: rel => rel === channel }] }).hash
  const copy = R.resetCopy({ stateDir: state, channel, reset }, join(root, 'copy'))
  R.network(copy, ctx, false)
  assert.ok(fs.existsSync(join(copy, 'placed.json')))
  assert.ok(fs.existsSync(join(state, channel)))
  fs.writeFileSync(join(copy, 'memory/travel/extra'), 'leak')
  assert.throws(() => R.network(copy, ctx, false))
  assert.throws(() => R.network(state, { ...ctx, player: 'other' }, true))
})

// Real Reach, prefer, follower and writer. Only the movement and server samples are synthetic.
async function probe(keep, field, identity = { worldId: 'offline:test', player: 'test' }) {
  const { net, store } = H.open()
  const points = [[-28, 64, 0], [-186, 64, 0], [-186, 64, -39], [28, 64, 0]]
  const bot = new EventEmitter()
  bot.entity = { position: new Vec3(...points[0]) }
  if (keep) {
    net.recordJourney(H.journey(points))
    net.recordJourney(H.journey(points.slice().reverse()))
    net.noteObstacle({ from: bot.entity.position, to: { x: 28, y: 64, z: 0 } })
  }
  store.status.loaded = keep ? 'ok' : 'new'
  const lines = [], trace = []
  const env = { BOT_ROUTE_EVIDENCE: '1', BOT_ROUTE_EVIDENCE_FILE: join(__dirname, 'unused'),
    BOT_ROUTE_EVIDENCE_SALT: 'fixture', BOT_WORLD_ID: identity.worldId, BENCH_PORT: '1' }
  const evidence = createEvidence({ env: { ...env, ...field?.env }, net, statePath: n => join(__dirname, 'state', n),
    write: field ? undefined : line => lines.push(line) })
  const ready = D.snapshot({ net })
  const keys = keep ? [Object.values(ready.routes)[0].key] : []
  const start = { keep, pos: points[0], session: evidence.session, player: identity.player, worldId: env.BOT_WORLD_ID,
    ...R.baseline(keep ? net.data : null, 'fixture', keys) }
  const emit = m => trace.push(structuredClone({ ...m, t: trace.length / 1000 }))
  const sample = (pos, during) => emit({ kind: 'sample', action: 'probe', pos, during })
  emit({ kind: 'ready', world: start.worldId, player: start.player, segments: Object.keys(ready.routes), ...ready })
  field?.ready(trace[0], {})
  let first = true
  const nav = { bot, async gotoOnce(g) {
    if (first) { first = false; sample(points[0], true); return { ok: false, err: 'no path' } }
    bot.entity.position = new Vec3(g.x, g.y, g.z)
    sample([g.x, g.y, g.z], true)
    return { ok: true }
  } }
  const reach = new Reach({ nav, bot, goals })
  nav.goto = reach.goto.bind(reach)
  const use = createUse({ net, nav, bot, goals, evidence, mode: () => 'on', bag: () => ({}), tod: () => 1000 })
  nav.travel = { net, use, prefer: use.prefer, store, evidence, stop() {} }
  try { await D.walk('probe', nav, goals, emit) } finally { reach.detach() }
  field?.finish(trace.at(-1))
  sample(keep ? points.at(-1) : points[0])
  if (keep) emit({ kind: 'goal', pos: points.at(-1), source: 'RCON Pos' })
  const commands = [...R.setup, ...trace.filter(e => e.kind === 'sample').map(() => R.position)]
  return { start, trace, text: lines.join('\n') + '\n', commands }
}

test('private reset receipt binds installed state, session, commands and both traces', async t => {
  const { fixture, world, player } = require('../tools/offline/lib/synthetic-route-checkpoint')
  const { root, state } = fixture(t)
  fs.writeFileSync(join(state, 'strategy.md'), 'test')
  const ctx = { worldId: world.id, player, build: { commit: 'fixture' } }
  const { channel } = R.network(state, ctx, true)
  const reset = K.treeHash(state, { exclude: [{ test: rel => rel === channel }] }).hash
  const cp = { stateDir: state, channel, reset, worldKey: 'world:fixture', saved: { pos: [-28, 64, 0] } }
  const copy = R.resetCopy(cp, join(root, 'reset'))
  const field = R.recorder(root, 'contrast-reset', cp, ctx)
  assert.throws(() => field.expect('tp'))
  const writer = require('../tools/offline/lib/detour-trace').createDetourTrace(join(root, 'trace.jsonl'), assert.fail)
  const log = join(root, 'commands.jsonl')
  field.installed({ state: copy, saved: cp.saved, start: { worldKey: cp.worldKey, stateTreeHash: reset } }, entry => writer.append(entry, log))
  const { trace, commands } = await probe(false, field, ctx)
  for (const c of commands) {
    if (c === 'probe') field.send(c)
    else field.command(c, c === R.position ? '[-28d, 64d, 0d]' : '[{id: "minecraft:bread", count: 8}]')
  }
  const result = { trace, start: cp.saved }
  for (const event of trace) writer.append(event)
  assert.equal(fs.existsSync(log), false, 'command capture never writes synchronously')
  assert.throws(() => field.collect(result))
  await writer.close()
  assert.equal(field.collect(result).outcome, 'not-recurring')
  for (const file of ['commands.jsonl', 'trace.jsonl', 'route.jsonl']) {
    const p = join(root, file), bytes = fs.readFileSync(p)
    fs.truncateSync(p, bytes.length - 1)
    assert.throws(() => field.collect(result))
    fs.writeFileSync(p, bytes)
  }
})

for (const keep of [true, false]) test('complete production decision and fail-closed controls, keep=' + keep, async () => {
  const fixture = await probe(keep)
  const audit = f => R.evaluate(f.start, f.trace, f.text, f.commands)
  assert.equal(audit(fixture).observation.reached, keep)
  for (const mutate of [
    f => { f.text = '' },
    f => { f.text = f.text.split('\n')[0] + '\n' },
    f => { f.text += f.text },
    f => { f.text = f.text.slice(0, -1) },
    f => { f.start.header.verified++ },
    f => { f.trace.find(e => e.kind === 'done').receipt.writer.dropped++ },
    f => { f.commands.pop() },
    f => { f.commands.push('tp') },
    f => { f.trace = f.trace.filter(e => e.kind !== 'decision') },
    f => { f.trace.find(e => e.kind === 'dispatch').waypoint[0]++ },
    f => { f.trace.filter(e => e.kind === 'sample').at(-1).pos = [keep ? -28 : 28, 64, 0] },
    f => { f.trace.push({ kind: 'died' }) }
  ]) {
    const f = structuredClone(fixture)
    mutate(f)
    assert.throws(() => audit(f))
  }
})
