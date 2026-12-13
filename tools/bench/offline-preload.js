// Preload for running join.js against the bench's offline server (NODE_OPTIONS=--require this file, so run.js's child gets it too).
// Forces host, port, name and offline auth on mineflayer.createBot and disables the viewer for archived bots.
// Env: BENCH_PORT, BENCH_NAME
'use strict'
const Module = require('module')
const origLoad = Module._load
const PORT = Number(process.env.BENCH_PORT) || 25599
const NAME = process.env.BENCH_NAME || 'BenchBot'
// Only this localhost preload supplies the observer. Buffer phase boundaries
// until attach returns or throws so there is no disk I/O between phases.
let phase, since
const timings = []
process._offlineBrainStartup = next => {
  try {
    const now = process.hrtime.bigint()
    if (phase) {
      const ms = Math.round(Number(now - since) / 1e6)
      timings.push(`${new Date().toISOString()} lag startup ${process.pid} ${phase} ${ms} ms ${next === 'failed' ? 'failed' : 'ok'}\n`)
    }
    if (next === 'done' || next === 'failed') {
      phase = null
      require('node:fs').appendFileSync('idle.log', timings.splice(0).join(''))
    } else {
      phase = next
      since = now
    }
  } catch {} // A missing measurement must never change startup or its error.
}
Module._load = function (request) {
  // Archived join.js versions treat port zero as the default public listener.
  if (request === 'prismarine-viewer' && process.env.VIEWER_PORT === '0') return {}
  const m = origLoad.apply(this, arguments)
  if (request !== 'mineflayer' || m.__bench) return m
  const create = m.createBot
  m.createBot = function (opts) { return create.call(this, { ...opts, host: '127.0.0.1', port: PORT, username: NAME, auth: 'offline', checkTimeoutInterval: 120000 }) }
  m.__bench = true
  return m
}
