// Local fixtures for the failure replay (issue #466): SYNTHETIC source files shaped like the real ones (brain/runlog steps.jsonl and trace.jsonl, telemetry flags.jsonl, a
// brain/snapshot file, a memory global.md, a campaign checkpoint manifest), describing two failures this project documented. They are NOT recordings: no live bot, world or
// account produced them, and they are written without the simulator, so a replay that reproduces them is not reading its own output back.
//
//   repeat-failure   docs/RETRY.md (#445): iron needs a stone pickaxe nothing makes; the step is tried again every ~4.5 minutes, 40 times in 3 hours
//   cycle            docs/MISSIONS.md (#444) and the hands-off guide: stash and storage re-arm each other and the due iron step never gets a turn
//
// makeSources(dir, { kind, seed, withPhysics }) -> the options for replay-capture.buildCapture (paths inside `dir`), plus `secrets` (strings that must never reach a capture).
'use strict'
const fs = require('fs')
const path = require('path')
const { createTraceRecorder } = require('../../../brain/runlog/trace')
const { mulberry } = require('./replay-sim')

const T_END = Date.UTC(2026, 11, 11, 14, 0, 0)             // the failure: a made-up moment
const MIN = 60000
const SECRETS = ['sk-live-0123456789abcdefghij', 'hunter2-not-a-real-password', 'D:\\someone\\bots\\MC-Player', '192.168.1.77', 'OzoGo444']

function encodeWorld(center, radius, solidAt) {
  const size = radius * 2 + 1, palette = [], index = new Map(), runs = []
  const idx = (s) => { let i = index.get(s); if (i === undefined) { i = palette.length; palette.push(s); index.set(s, i) } return i }
  for (let y = 0; y < size; y++) for (let z = 0; z < size; z++) for (let x = 0; x < size; x++) {
    const i = idx(solidAt(center[0] - radius + x, center[1] - radius + y, center[2] - radius + z)), n = runs.length
    if (n && runs[n - 2] === i) runs[n - 1]++; else runs.push(i, 1)
  }
  return { radius, origin: [center[0] - radius, center[1] - radius, center[2] - radius], size, palette, runs }
}

function makeSources(dir, { kind = 'repeat-failure', seed = 7, withPhysics = true } = {}) {
  fs.mkdirSync(dir, { recursive: true })
  const rnd = mulberry(seed)
  const jit = (ms, f = 0.2) => Math.round(ms * (1 + f * (rnd() * 2 - 1)))
  const stepsRows = [], results = [], flags = []
  let t = T_END - 3 * 60 * MIN - 5 * MIN
  let prev = null
  const row = (step) => { if (step !== prev) stepsRows.push({ t, day: 3, step, prev, x: 12, y: 64, z: -8, hp: 20, held: 'torch' }); prev = step }
  if (kind === 'repeat-failure') {
    // eat now and then, iron every ~4.5 min and it fails every time, storage and whimsy fill the gaps
    while (t < T_END) {
      row('iron'); results.push({ v: 1, skillV: 1, at: t + 3000, skill: 'gather', stage: 'preflight', ok: false, ran: false, status: 'failure', code: 'missing-tool', need: ['stone_pickaxe'], why: 'needs one of stone_pickaxe' })
      t += jit(30000)
      row('storage'); t += jit(60000)
      row('whimsy'); t += jit(60000)
      row('storage'); t += jit(60000)
      row('torches'); t += jit(20000)
    }
    flags.push({ id: 'f1', at: new Date(T_END - 20 * MIN).toISOString(), kind: 'repeated_failure', sev: 'high', msg: '9x gather in 30 min (last: needs one of stone_pickaxe) -- see D:\\someone\\bots\\MC-Player\\chat.log from 192.168.1.77', data: { what: 'gather', n: 9 }, excerpt: [[1, 2, 3]] })
  } else {
    // stash and storage swap places for 90 minutes; iron is due all the time and never starts
    t = T_END - 90 * MIN
    while (t < T_END) { row('stash'); t += jit(30000); row('storage'); t += jit(30000); prev = null }
    flags.push({ id: 'f2', at: new Date(T_END - 10 * MIN).toISOString(), kind: 'oscillating', sev: 'high', msg: 'step ping-pong stash <-> storage', data: { n: 30 } })
  }
  const stepsFile = path.join(dir, 'steps.jsonl'); fs.writeFileSync(stepsFile, stepsRows.map((r) => JSON.stringify(r)).join('\n') + '\n')
  const flagsFile = path.join(dir, 'flags.jsonl'); fs.writeFileSync(flagsFile, flags.map((r) => JSON.stringify(r)).join('\n') + '\n')
  // the trace: written by the REAL recorder (so it has real envelope fields), one failed outcome per iron row
  const traceDir = path.join(dir, 'trace'); fs.mkdirSync(traceDir, { recursive: true })
  let clock = T_END - 4 * 60 * MIN
  const rec = createTraceRecorder({ dir: traceDir, now: () => clock, botName: 'OzoGo444', pid: 4242 })
  for (const r of stepsRows.slice(-60)) {
    clock = r.t
    const cid = rec.observe({ source: 'runlog', facts: { step: r.step, hp: 20, pos: [r.x, r.y, r.z] } })
    rec.decide(cid, { by: 'runlog', action: r.step, planner: 'unknown', why: 'after ' + (r.prev || 'start') })
    clock = r.t + 20000
    if (kind === 'repeat-failure' && r.step === 'iron') rec.outcome(cid, { status: 'failure', verified: 'self', action: 'iron', why: 'chat: Walter says token=abc123abc123abc123 at ' + SECRETS[2] })
    else rec.outcome(cid, { status: 'success', verified: 'self', action: r.step })
  }
  const traceFile = path.join(traceDir, 'trace.jsonl')
  // a snapshot in brain/snapshot's own encoding: the bot stands on stone with a log in the bag and no pickaxe
  const center = [12, 64, -8]
  const snapshot = {
    v: 1, id: 's1', at: new Date(T_END).toISOString(), t: T_END, commit: 'abc123456',
    bot: { name: 'OzoGo444', x: 12.5, y: 64, z: -8.5, health: 20, food: 17, dimension: 'overworld' }, timeOfDay: 6000, day: 3, held: 'torch',
    bag: [{ slot: 36, name: 'torch', count: 20 }, { slot: 41, name: 'wooden_pickaxe', count: 1 }, { slot: 37, name: 'oak_log', count: 6 }, { slot: 38, name: 'cobblestone', count: 3 }, { slot: 39, name: 'bread', count: 4 }],
    mobs: [{ name: 'cow', x: 15, y: 64, z: -3 }],
    world: encodeWorld(center, 8, (x, y, z) => (y < 64 ? 'stone' : y === 64 && Math.abs(x - 12) <= 1 && Math.abs(z + 8) <= 1 ? 'oak_planks' : y === 64 && x === 17 ? 'oak_log' : 'air')),
  }
  const memoryFile = path.join(dir, 'global.md')
  fs.writeFileSync(memoryFile, [
    '# Memory', '', '## Now', '- iron is the goal today', '', '## Policies',
    '- iron needs a stone pickaxe first | I saw missing-tool six times | check: bag has stone_pickaxe',
    '- storage waits until the chest has room | seen twice | check chest',
    `- never paste ${SECRETS[0]} anywhere | key leaked once | check env`,
    '', '## Traps', '- iron at y 12 is slow with the wooden tools | 2 trips | check tier', '',
    '## My own projects and wishes', '- iron: build a quiet room under the hill for myself, ask Walter about the chest by the pond', '',
  ].join('\n'))
  const manifest = path.join(dir, 'manifest.json')
  fs.writeFileSync(manifest, JSON.stringify({ marker: 'mc-offline-checkpoint', seq: 3, epoch: 1, createdAt: new Date(T_END - 5 * MIN).toISOString(), bytes: 123456789, digest: 'a'.repeat(64), clock: { gameTime: 72000, dayTime: 6000 }, files: { 'world/level.dat': { size: 1, sha256: 'b'.repeat(64) } }, token: 'should-not-copy' }))
  const sources = { stepsFile, traceFile, flagsFile, snapshot, results, memoryFile, checkpointManifest: manifest, config: { retry: 'off', missions: false } }
  let symptom, evaluator
  if (kind === 'repeat-failure') {
    symptom = { kind: 'repeat-failure', step: 'iron', minRuns: 20, windowMs: 3 * 60 * MIN, progress: ['raw_iron'] }
    sources.stepList = [{ id: 'eat', due: [{ foodLte: 4 }], cool: 0 }, { id: 'iron', due: [{ tierGte: 1 }, { bagLt: ['raw_iron', 32] }], cool: 15000 }, { id: 'torches', due: [{ bagLt: ['torch', 12] }] }, { id: 'storage', due: [{ everyMs: 2 * MIN }], cool: 60000 }, { id: 'whimsy', due: [{ everyMs: 4 * MIN }], cool: 20 * MIN }]
    evaluator = !withPhysics ? null : {
      truthSource: 'fixture-author', cause: 'nothing in the world makes a stone pickaxe: no step crafts it and the bag holds no cobblestone source in reach (ORACLE-ONLY)',
      physics: {
        eat: { cost: 4000, effect: { foodSet: 12 } },
        iron: { cost: 30000, skill: 'gather', fail: { unlessBag: { stone_pickaxe: 1 }, code: 'missing-tool', need: ['stone_pickaxe'], why: 'needs one of stone_pickaxe' }, effect: { bagAdd: { raw_iron: 2 } } },
        torches: { cost: 20000, effect: { bagSet: { torch: 24 } } }, storage: { cost: 60000, effect: {} }, whimsy: { cost: 60000, effect: {} },
      },
      hidden: { stonePickaxeSource: 'none' },
    }
  } else {
    symptom = { kind: 'cycle', minRepeats: 20, windowMs: 90 * MIN, goal: 'iron', maxGoalRuns: 0, steps: ['stash', 'storage'], progress: ['raw_iron'] }
    sources.stepList = [{ id: 'stash', due: [{ flag: 'arm:stash' }], cool: 60000 }, { id: 'storage', due: [{ flag: 'arm:storage' }], cool: 60000 }, { id: 'iron', due: [{ tierGte: 1 }, { bagLt: ['raw_iron', 32] }], cool: 15000 }]
    snapshot.bag.push({ slot: 40, name: 'stone_pickaxe', count: 1 })
    evaluator = !withPhysics ? null : {
      truthSource: 'fixture-author', cause: 'each of the two upkeep steps leaves work for the other (ORACLE-ONLY)',
      physics: { stash: { cost: 30000, effect: { flagSet: { 'arm:stash': false, 'arm:storage': true } } }, storage: { cost: 30000, effect: { flagSet: { 'arm:storage': false, 'arm:stash': true } } }, iron: { cost: 60000, effect: { bagAdd: { raw_iron: 2 } } } },
      flags: { 'arm:stash': true }, hidden: { rearm: 'stash<->storage' },
    }
  }
  return { opts: { symptom, at: T_END, sources, evaluator: evaluator || undefined, commit: 'abc123456', now: T_END }, secrets: SECRETS, T_END }
}

module.exports = { makeSources, T_END, SECRETS, encodeWorld }
