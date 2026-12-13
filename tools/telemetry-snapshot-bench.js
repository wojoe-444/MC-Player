'use strict'
// Serial, synthetic only. Include synchronous file work in the analysis timings.
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { performance } = require('node:perf_hooks')
const { shaft } = require('../test/snapshot-shaft.helpers')
const { encodeWorld } = require('../brain/snapshot')
const register = require('../brain/telemetry')
const bot = shaft()
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'telemetry-bench-'))
const now = 1700000000000

function pass(high) {
  const tick = register({ bot, dir, statePath: f => path.join(dir, f), now: () => now, log: console.error })._tick
  for (let i = 3599; i >= 0; i--) {
    const t = now - i * 250
    tick.samples().push({ t, x: -0.5, y: 57, z: 0.5, g: 1, act: 1, h: 'stone_pickaxe', tk: 'mine', hp: 20 })
    if (!(i % 8)) bot._telemetryEvent({ k: 'dig', t, block: 'stone', ok: true })
  }
  if (high) for (let i = 0; i < 12; i++) bot._telemetryEvent({ k: 'fail', what: 'noPath', t: now - i * 5000 })
  return tick.analyze
}

function measure(label, setup) {
  const times = []
  for (let i = -5; i < 31; i++) {
    const run = setup()
    const start = performance.now()
    run()
    if (i >= 0) times.push(performance.now() - start)
  }
  times.sort((a, b) => a - b)
  console.log(label, 'median / p90 ms', times[15].toFixed(3), times[27].toFixed(3))
}

try {
  const routine = pass(false)
  routine()
  measure('routine', () => routine)
  for (const reference of [true, false]) {
    bot._disableFastScan = reference
    const label = reference ? 'stock' : 'candidate'
    measure(label + ' cube', () => () => encodeWorld(bot, [-1, 57, 0]))
    measure(label + ' high + window', () => pass(true))
  }
} finally { fs.rmSync(dir, { recursive: true, force: true }) }
