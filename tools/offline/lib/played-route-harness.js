'use strict'
// Synthetic only. No launch, study discovery, inheritance from process.env or player-side reader.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { join } = require('node:path')
const { randomBytes, createHash } = require('node:crypto')
const { isDeepStrictEqual } = require('node:util')
const { canonical, sha, fingerprint } = require('./experience-fork')
const { fixture, learn, world, player, probe } = require('./synthetic-route-checkpoint')
const pair = require('./played-route-pair')
const RE = require('./route-evidence')
const { openStore } = require('../../../brain/nav/travel/store')
const { createNetwork } = require('../../../brain/nav/travel/model')
const { createUse } = require('../../../brain/nav/travel/use')
const { createEvidence } = require('../../../brain/nav/travel/evidence')

const digest = value => sha(canonical(value))
function freeze(value) {
  if (value && typeof value === 'object') {
    for (const item of Object.values(value)) freeze(item)
    Object.freeze(value)
  }
  return value
}

// A receipt belongs to the evaluator. A valid prefix, even one containing an arrival, is insufficient.
function evaluate(bytes, start, receipt) {
  if (!bytes?.length) return { status: 'unavailable' }
  const incomplete = why => ({ status: 'incomplete', why })
  if (!receipt || receipt.startHash !== digest(start)) return incomplete('unbound start')
  const text = bytes.toString('utf8')
  const parsed = RE.parse(text)
  if (parsed.malformed || parsed.truncated || !text.endsWith('\n')) return incomplete('malformed trace')
  if (parsed.headers.length !== receipt.sessions.length || !parsed.headers.length) return incomplete('missing session')
  const first = parsed.headers[0]
  if (first.loaded !== start.loaded || !isDeepStrictEqual(first.segments, new Set(start.baseline.segmentFps)) ||
      !isDeepStrictEqual(first.obstacles, new Set(start.baseline.obstacleFps))) return incomplete('starting baseline mismatch')
  if (sha(bytes) !== receipt.traceHash) return incomplete('trace changed')
  let offset = 0
  for (const [i, session] of receipt.sessions.entries()) {
    const header = parsed.headers[i]
    if (!isDeepStrictEqual(header.segments, new Set(session.sessionStart.segmentFps)) ||
        !isDeepStrictEqual(header.obstacles, new Set(session.sessionStart.obstacleFps))) return incomplete('session baseline mismatch')
    const { on, episodes, errors, dropped } = session.writer
    if (!on || errors || dropped || episodes !== session.calls.length ||
        header.session !== session.id) return incomplete('writer loss')
    for (const [j, call] of session.calls.entries()) {
      const e = parsed.episodes[offset++]
      if (!e || e.session !== session.id || e.seq !== j + 1 || e.mode !== 'on' ||
          e.read !== true || e.wouldAlter !== false || e.altered !== call.chosen ||
          e.routeFound !== call.chosen || e.considered !== call.considered ||
          e.dispatches !== call.moves || (e.outcome === 'arrived') !== call.arrived ||
          !Array.isArray(e.legs) || !!e.legs.length !== call.chosen ||
          e.legs.some(l => typeof l?.fp !== 'string') || RE.invalid(e)) return incomplete('decision mismatch')
    }
  }
  if (offset !== parsed.episodes.length) return incomplete('unexpected episodes')
  const result = RE.assess(text, { baseline: start.baseline })
  if (result.sessions !== receipt.sessions.length || Object.keys(result.invalid).length) return incomplete('invalid session')
  return { status: 'complete', traceHash: receipt.traceHash, result }
}

class GoalNear {
  constructor(x, y, z) { Object.assign(this, { x, y, z }) }
}

async function simulate(state, env, start, scenario, fd) {
  const now = () => probe.at
  const disk = openStore({ dir: join(state, 'memory/travel'), world, player, now })
  assert.equal(disk.status.loaded, start.loaded)
  const hash = createHash('sha256')
  const sessions = []
  // Hash the emitted bytes independently of the file we will collect.
  const write = line => {
    const bytes = line + '\n'
    hash.update(bytes)
    fs.writeFileSync(fd, bytes)
  }
  let data = disk.data
  for (let index = 0; index < (scenario === 'restart' ? 2 : 1); index++) {
    const store = openStore({ world, player, now })
    store.data = structuredClone(data)
    store.status.loaded = index ? 'ok' : start.loaded
    const net = createNetwork({ store, now })
    const sessionStart = RE.baselineOf(store.data, env.BOT_ROUTE_EVIDENCE_SALT)
    const evidence = createEvidence({ env, net, statePath: name => join(state, name), now, write })
    const bot = { entity: { position: { ...probe.from } } }
    let moves = 0
    const nav = { async gotoOnce(goal) {
      moves++
      if (scenario === 'stuck') return { ok: false, err: 'stuck' }
      bot.entity.position = { x: goal.x, y: goal.y, z: goal.z }
      return { ok: true }
    } }
    const use = createUse({ net, bot, nav, evidence, goals: { GoalNear }, now,
      mode: () => env.BOT_ROUTES, bag: () => probe.bag, tod: () => probe.daytime })
    const calls = []
    if (scenario === 'restart' && !index) {
      // An empty reset learns the very same geometry and ids before the second process starts.
      if (start.loaded === 'new') learn(net)
    } else {
      for (let i = 0; i < 2; i++) {
        const before = moves, tried = use.stats.tried
        const answer = await use.prefer({ goal: probe.to, target: probe.to, plain: { err: 'no path' },
          isAborted: () => scenario === 'abort' })
        calls.push({ moves: moves - before, chosen: use.stats.tried > tried, considered: i === 1,
          arrived: answer?.via === 'verified-route' })
      }
    }
    sessions.push({ id: evidence.session, sessionStart, writer: evidence.status(), calls })
    data = store.data
  }
  return freeze({ sessions, traceHash: hash.digest('hex'), startHash: digest(start) })
}

async function prepare(t, { salt = randomBytes(16).toString('hex'), scenario = 'walk' } = {}) {
  assert.match(salt, /^[a-zA-Z0-9_-]{1,128}$/)
  assert.ok(['walk', 'abort', 'stuck', 'restart'].includes(scenario))
  const { root, row } = fixture(t)
  const before = fingerprint(join(root, row.dir))
  const pairs = {}, arms = Object.create(null)
  const output = join(root, 'evidence')
  fs.mkdirSync(output)
  for (const group of ['contrast', 'placebo']) {
    const p = pairs[group] = await pair.fork(root, row, probe, group === 'placebo')
    for (const side of ['retained', 'reset']) {
      const key = group + '-' + side
      const state = join(root, group, side, 'state')
      const file = join(output, key + '.jsonl')
      fs.writeFileSync(file, '', { flag: 'wx', mode: 0o600 })
      const network = join(state, p.channel)
      const bytes = fs.existsSync(network) ? fs.readFileSync(network) : null
      const start = freeze({ ...p[side].start, loaded: bytes ? 'ok' : 'new', network: bytes && sha(bytes),
        baseline: RE.baselineOf(bytes && JSON.parse(bytes), salt) })
      arms[key] = { state, file, start, identity: fs.lstatSync(file, { bigint: true }).ino }
    }
  }
  const manifest = freeze({ v: 1, synthetic: true, scenario, routes: 'on', saltHash: sha(salt),
    source: pairs.contrast.source, channel: pairs.contrast.channel, probeHash: digest(probe),
    starts: Object.fromEntries(Object.entries(arms).map(([key, a]) => [key, a.start])) })
  const manifestHash = digest(manifest)
  async function verify() {
    for (const group of Object.keys(pairs)) {
      assert.deepEqual(await pair.audit(root, row, probe, group === 'placebo'), pairs[group])
    }
    assert.deepEqual(fingerprint(join(root, row.dir)), before)
  }
  function check(key, missingOK = false) {
    assert.ok(typeof key === 'string' && Object.hasOwn(arms, key), 'unknown arm')
    const arm = arms[key]
    assert.ok(fs.lstatSync(root).isDirectory() && fs.lstatSync(output).isDirectory(), 'unsafe output directory')
    const stat = fs.lstatSync(arm.file, { bigint: true, throwIfNoEntry: false })
    if (!stat && missingOK) return false
    assert.ok(stat?.isFile() && stat.nlink === 1n && stat.ino === arm.identity, 'unsafe output file')
    return true
  }
  function environment(key) {
    check(key)
    return Object.freeze({ BOT_ROUTES: 'on', BOT_ROUTE_EVIDENCE: '1',
      BOT_ROUTE_EVIDENCE_FILE: arms[key].file, BOT_ROUTE_EVIDENCE_SALT: salt })
  }
  async function collect() {
    await verify()
    const reports = {}
    for (const [key, arm] of Object.entries(arms)) {
      const bytes = check(key, true) ? fs.readFileSync(arm.file) : null
      reports[key] = evaluate(bytes, arm.start, arm.receipt)
    }
    return { manifestHash, reports }
  }
  let started = false
  async function run() {
    assert.ok(!started, 'single use')
    started = true
    await verify()
    for (const [key, arm] of Object.entries(arms)) {
      const env = { ...environment(key), BENCH_PORT: '25599', BOT_WORLD_ID: world.id }
      const fd = fs.openSync(arm.file, 'r+')
      try {
        const stat = fs.fstatSync(fd, { bigint: true })
        assert.ok(stat.ino === arm.identity && stat.nlink === 1n, 'unsafe output file')
        assert.equal(stat.size, 0n, 'contaminated output')
        arm.receipt = await simulate(arm.state, env, arm.start, scenario, fd)
      } finally {
        fs.closeSync(fd)
      }
    }
    return collect()
  }
  return { root, manifest, manifestHash, environment, run, collect }
}

module.exports = { prepare }
