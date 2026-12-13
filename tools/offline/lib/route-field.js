'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { join } = require('node:path')
const { randomBytes } = require('node:crypto')
const K = require('./experience-fork')
const F = require('./campaign-fs')
const D = require('./detour')
const { original } = require('./detour-courses')
const { measure } = require('./detour-comparison')
const { A, B } = require('./experience-walker')
const { near } = require('./experience-route')
const { parseNums, parseInventory } = require('../../bench/lib/score')
const { playerOf, SINGLE_NAME, offlineUuid } = require('./agents')
const I = require('./campaign-identity')
const S = require('../../../brain/nav/travel/store')
const { fingerprints, baselineOf } = require('../../../brain/nav/travel/evidence')
const RE = require('./route-evidence')

const arms = ['contrast-retained', 'contrast-reset', 'placebo-a', 'placebo-b']
const digest = obj => K.sha(K.canonical(obj))
const inventory = { bread: 8 }
const uuid = offlineUuid(SINGLE_NAME)
const position = 'data get entity ' + SINGLE_NAME + ' Pos'
const checks = course => course.walls.flatMap(([x, z, xx, zz]) =>
  [[x, z], [xx, zz], [(x + xx) / 2, (z + zz) / 2]].map(([i, j]) => 'execute if block ' + i + ' 64 ' + j + ' minecraft:stone'))
const bagCommand = 'data get entity ' + SINGLE_NAME + ' Inventory'
const setupFor = course => ['tick freeze', ...checks(course), position, bagCommand, 'tick unfreeze', 'probe']
const setup = setupFor(original)
const jsonl = rows => rows.map(r => JSON.stringify(r) + '\n').join('')

function tree(dir) {
  assert.ok(fs.lstatSync(dir).isDirectory())
  const result = K.treeHash(dir)
  for (const file of Object.keys(result.files)) assert.equal(fs.lstatSync(join(dir, file)).nlink, 1)
  return result
}

function network(state, { worldId, player }, keep) {
  const files = tree(state).files
  const channel = F.posix(S.fileFor('memory/travel', worldId, player))
  assert.equal(playerOf(state), player)
  assert.ok(files['zone.json'] && files['goals.json'] && files['strategy.md'])
  assert.deepEqual(Object.keys(files).filter(f => /^memory\/travel\/|(^|\/)travel-network\.json/i.test(f)), keep ? [channel] : [])
  if (!keep) return { channel, data: null }
  const data = F.readJson(join(state, channel))
  assert.equal(data.kind, S.KIND)
  assert.equal(data.v, S.VERSION)
  assert.equal(data.world.id, worldId)
  assert.equal(data.player, player)
  return { channel, data }
}

function checkpoint(dir, ctx, course = original) {
  const worldDir = join(dir, 'server/world'), stateDir = join(dir, 'bot/brain/state')
  const world = tree(worldDir), state = tree(stateDir)
  assert.deepEqual(Object.keys(world.files).filter(f => /^playerdata\/.*\.dat$/i.test(f)), ['playerdata/' + uuid + '.dat'])
  const { identity } = I.readLevelDat(worldDir)
  assert.equal(identity.seed, String(course.seed))
  assert.equal(identity.levelName, 'world')
  assert.equal(identity.gameVersion, '1.21.6')
  const saved = I.readPlayerData(worldDir, uuid)
  assert.ok(saved.ok && near(saved.pos, A))
  assert.deepEqual(saved.inventory, inventory)
  const { channel, data } = network(stateDir, ctx, true)
  assert.deepEqual(D.snapshot({ net: { data } }), { routes: ctx.trained.routes, obstacles: ctx.trained.obstacles })
  const reset = K.treeHash(stateDir, { exclude: [{ test: rel => rel === channel }] })
  return { worldDir, stateDir, identity, saved, uuid, channel, worldKey: 'world:' + world.hash,
    state: state.hash, reset: reset.hash, network: state.files[channel],
    stamp: digest([K.fingerprint(worldDir), K.fingerprint(stateDir)]) }
}

function resetCopy(cp, dir) {
  const omit = join(cp.stateDir, cp.channel)
  fs.mkdirSync(dir)
  fs.cpSync(cp.stateDir, dir, { recursive: true, filter: file => file !== omit })
  assert.equal(tree(dir).hash, cp.reset)
  return dir
}

// Construct the expected header and per-leg identities from installed bytes before Java starts.
function baseline(data, salt, keys) {
  const fps = baselineOf(data, salt)
  const segments = Object.values(data?.segments || {})
  const route = keys.map(key => {
    const matches = segments.filter(s => D.content(s).key === key)
    assert.equal(matches.length, 1)
    const [s] = matches
    assert.ok(s.verified === true && s.verifiedBy === 'round-trip')
    return { id: s.id, key, fp: fingerprints(data, salt).seg(s), mode: s.mode, vertices: D.content(s).vertices }
  })
  assert.equal(new Set(fps.segmentFps).size, segments.length)
  assert.equal(fps.obstacleFps.length, data ? 1 : 0)
  return { route, header: { ...fps, segments: segments.length, verified: segments.filter(s => s.verified).length, obstacles: fps.obstacleFps.length } }
}

function evaluate(start, trace, text, commands) {
  const { keep, route, header, session } = start
  assert.match(session, /^[a-f0-9]{12}$/)
  assert.ok(D.clean(trace) && !trace.some(e => e.kind === 'survey'))
  const only = kind => {
    const rows = trace.filter(e => e.kind === kind)
    assert.equal(rows.length, 1, 'expected one ' + kind)
    return rows[0]
  }
  const ready = only('ready'), d = only('decision'), done = only('done')
  assert.equal(ready.world, start.worldId)
  assert.equal(ready.player, start.player)
  assert.deepEqual(ready.segments, Object.keys(ready.routes))
  assert.equal(done.action, 'probe')
  assert.deepEqual(done.receipt, { session, writer: { on: true, why: null, episodes: 1, dropped: 0, errors: 0 }, saveErrors: 0 })
  const parsed = RE.parse(text)
  assert.equal(parsed.headers.length, 1)
  assert.equal(parsed.episodes.length, 1, 'missing or extra opportunity')
  const lines = text.split('\n')
  assert.equal(lines.length, 3)
  assert.equal(lines[2], '')
  const [h] = lines
  assert.deepEqual(JSON.parse(h), { v: 1, kind: 'route-evidence-header', session, loaded: keep ? 'ok' : 'new', baseline: header })
  const [e] = parsed.episodes
  assert.ok(Number.isFinite(e.at) && e.at >= 0 && Number.isFinite(e.ms) && e.ms >= 0)
  assert.equal(RE.invalid(e), null)
  assert.ok(e.v === 1 && e.session === session && e.seq === 1 && e.mode === 'on' && e.read === true &&
    e.considered === keep && e.altered === keep && e.routeFound === keep && e.wouldAlter === false && e.replans === 0)
  assert.ok(d.plain && d.prior === Number(keep) && d.hits === d.prior + 1 && e.hits === d.hits)
  assert.match(e.obstacle.fp, /^[a-f0-9]{16}$/)
  assert.equal(e.obstacle.atBaseline, keep)
  assert.equal(header.obstacleFps.includes(e.obstacle.fp), keep)
  assert.equal(e.outcome, keep ? 'arrived' : 'not-recurring')
  const moves = trace.filter(r => r.kind === 'dispatch')
  const vertices = route.flatMap(l => l.vertices.map((waypoint, i) => ({
    stage: 'vertex', waypoint, key: l.key, id: l.id, index: i + 1, total: l.vertices.length
  })))
  const target = [B.x, B.y, B.z]
  const expected = [{ stage: 'plain', waypoint: target }, ...vertices]
  if (keep) expected.push({ stage: 'final', waypoint: target })
  assert.deepEqual(moves.map(({ t, kind, ...m }) => m), expected.map((m, i) => ({ ...m, n: i + 1 })))
  const settlements = trace.filter(r => r.kind === 'settled')
  assert.deepEqual(settlements.map(r => [r.n, r.ok]), moves.map(r => [r.n, r.n !== 1]))
  assert.equal(settlements[0].err, d.plain)
  assert.deepEqual(trace.filter(r => r.kind === 'memory-used').map(r => [r.n, r.key, r.waypoint]),
    vertices.map((r, i) => [i + 2, r.key, r.waypoint]))
  assert.equal(e.dispatches, moves.length - 1)
  assert.deepEqual(e.legs, route.map(l => ({ fp: l.fp, mode: l.mode, dispatches: l.vertices.length,
    atBaseline: true, verifiedAtBaseline: true, idAtBaseline: true })))
  const samples = trace.filter(r => r.kind === 'sample')
  assert.ok(trace.indexOf(samples.at(-1)) > trace.indexOf(done))
  assert.deepEqual(commands, [...setup, ...samples.map(() => position)])
  assert.ok(near(start.pos, A))
  assert.deepEqual(trace.filter(r => !['sample', 'memory-used', 'traverse', 'obstacle', 'goal'].includes(r.kind)).map(r => r.kind),
    ['ready', ...moves.flatMap(() => ['dispatch', 'settled']), 'decision', 'done'])
  assert.deepEqual(trace.filter(r => r.kind === 'traverse').map(r => r.edge), route.map(l => l.key))
  const observation = measure({ trace, start })
  assert.ok(observation.seconds <= 480 && observation.reached === keep && done.ok === keep)
  if (keep) {
    assert.ok(route.length && route.every(l => l.vertices.length) && D.audit(trace, route.map(l => l.key), original))
    const goal = only('goal')
    assert.equal(goal.source, 'RCON Pos')
    assert.deepEqual(goal.pos, observation.end)
  } else assert.ok(D.qualifies(trace) && done.err === 'aborted')
  return { observation, session, outcome: e.outcome, dispatches: e.dispatches }
}

function recorder(dir, key, cp, ctx, protocol) {
  assert.ok((protocol?.arms || arms).includes(key))
  const expected = protocol ? setupFor(ctx.course) : setup
  const keep = key !== 'contrast-reset'
  const salt = randomBytes(16).toString('hex')
  const file = join(dir, 'route.jsonl')
  const commands = []
  let start, ino, hash, recordCommand
  function read() {
    const stat = fs.lstatSync(file, { bigint: true })
    assert.ok(stat.isFile() && stat.nlink === 1n && stat.ino === ino)
    return fs.readFileSync(file, 'utf8')
  }
  return {
    env: { ...protocol?.env(key), BOT_ROUTE_EVIDENCE: '1', BOT_ROUTE_EVIDENCE_FILE: file, BOT_ROUTE_EVIDENCE_SALT: salt },
    installed({ state, saved, start: installed }, append) {
      assert.equal(typeof append, 'function')
      recordCommand = append
      assert.deepEqual(saved, cp.saved)
      assert.equal(installed.worldKey, cp.worldKey)
      assert.equal(installed.stateTreeHash, keep ? cp.state : cp.reset)
      const { data } = network(state, ctx, keep)
      start = { key, keep, ...installed, worldId: ctx.worldId, player: ctx.player, salt,
        network: keep ? cp.network : null, saved, uuid, commit: ctx.build.commit,
        ...baseline(data, salt, keep ? ctx.keys : []) }
      F.atomicWriteJson(join(dir, 'baseline.json'), start)
      fs.writeFileSync(file, '', { flag: 'wx' })
      ino = fs.lstatSync(file, { bigint: true }).ino
    },
    ready(ready, installed) {
      if (keep) D.checkLaunch(ready, installed.files, ctx.trained)
      else assert.deepEqual([ready.segments, ready.routes, ready.obstacles], [[], {}, {}])
      const header = JSON.parse(read())
      start.session = header.session
      assert.match(start.session, /^[a-f0-9]{12}$/)
      assert.equal(header.loaded, keep ? 'ok' : 'new')
      assert.deepEqual(header.baseline, start.header)
      protocol?.checkHeader(start, header, ready)
    },
    expect(c) {
      assert.equal(c, expected[commands.length] || position, 'unexpected probe command')
    },
    command(c, raw) {
      assert.ok(raw != null)
      this.expect(c)
      recordCommand({ c, raw })
      commands.push({ c, raw })
    },
    send(action) {
      assert.equal(action, 'probe')
      this.command(action, 'IPC')
    },
    finish(done) {
      assert.equal(hash, undefined)
      assert.equal(done.receipt.session, start.session)
      hash = K.sha(read())
    },
    collect(result) {
      const text = read()
      assert.equal(hash, K.sha(text))
      assert.equal(fs.readFileSync(join(dir, 'trace.jsonl'), 'utf8'), jsonl(result.trace))
      const log = fs.readFileSync(join(dir, 'commands.jsonl'), 'utf8')
      assert.equal(log, jsonl(commands))
      start.pos = result.start.pos
      const positions = commands.filter(r => r.c === position).map(({ raw }) => parseNums(raw.slice(raw.indexOf('['))))
      assert.deepEqual(positions, [start.pos, ...result.trace.filter(r => r.kind === 'sample').map(r => r.pos)])
      assert.deepEqual(parseInventory(commands.find(r => r.c === bagCommand).raw), inventory)
      const audit = protocol?.evaluate || evaluate
      const report = audit(start, result.trace, text, commands.map(r => r.c), dir)
      return { ...report, start, startHash: digest(start), traceHash: K.sha(jsonl(result.trace)), evidenceHash: hash, commandsHash: K.sha(log) }
    }
  }
}

module.exports = { arms, checkpoint, resetCopy, recorder, evaluate, baseline, network, setup, setupFor, position }
