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
let phase, since, started, incomplete
const timings = []
const details = []
process._offlineBrainStartup = next => {
  try {
    const now = process.hrtime.bigint()
    if (next === 'require') {
      started = undefined
      incomplete = false
      timings.length = details.length = 0
    }
    if (phase) {
      const ms = Math.round(Number(now - since) / 1e6)
      timings.push(`${new Date().toISOString()} lag startup ${process.pid} ${phase} ${ms} ms ${next === 'failed' ? 'failed' : 'ok'}\n`)
    }
    if (next === 'done' || next === 'failed') {
      phase = null
      started = next === 'done' ? now : undefined
      if (incomplete) details.push(`${new Date().toISOString()} lag module ${process.pid} incomplete\n`)
      require('node:fs').appendFileSync('idle.log', timings.splice(0).concat(details.splice(0)).join(''))
      if (next === 'done' && progress) progress(0, 'ready')
    } else {
      phase = next
      since = now
    }
  } catch {} // A missing measurement must never change startup or its error.
}
// Nested samples belong to register. Never write between module calls or
// substitute a timing failure for the module's return value or exception.
process._offlineBrainStartup.measure = (name, stage, fn) => {
  let before, status = 'failed'
  try { before = process.hrtime.bigint() } catch {}
  try {
    const value = fn()
    status = 'ok'
    return value
  } finally {
    try {
      const ms = Math.round(Number(process.hrtime.bigint() - before) / 1e6)
      if (details.length < 128 && /^[a-z][a-z0-9-]{0,31}$/.test(name)) {
        details.push(`${new Date().toISOString()} lag module ${process.pid} ${name} ${stage} ${ms} ms ${status}\n`)
      } else incomplete = true
    } catch { incomplete = true }
  }
}
// A lag handle installed later by hot reload cannot observe startup.
process._offlineBrainStartup.firstCallback = () => phase === 'start' ? recordFirstCallback : undefined
function recordFirstCallback() {
  if (started === undefined) return
  const baseline = started
  started = undefined
  try {
    const ms = Math.round(Number(process.hrtime.bigint() - baseline) / 1e6)
    require('node:fs').appendFileSync('idle.log', `${new Date().toISOString()} lag startup ${process.pid} first-callback ${ms} ms ok\n`)
  } catch {}
}
// Keep save detail outside idle.log and its aggregate lag budget. Write time
// includes waiting for the promise continuation, not just filesystem service.
let slowSaves = 0
// The supervisor also loads this file. Only attached clients report readiness.
// Independent appends may arrive out of order or disappear on forced exit.
let attempts = 0
const progress = process.env.OFFLINE_LIGHTING_PROGRESS === '1' && ((id, event) => {
  try {
    if (id > 512 && !(id === 513 && event === 'begin')) return
    require('node:fs').appendFile('offline-lighting.log', `save ${process.pid} ${id} ${event}\n`, () => {})
  } catch {}
})
process._offlineLightingSave = () => {
  try {
    if (slowSaves > 128) return
    const id = progress && ++attempts
    if (progress) progress(id, 'begin')
    let since = process.hrtime.bigint(), phase = 'snapshot'
    const ms = { snapshot: 0, write: 0, rename: 0 }
    return next => {
      try {
        const now = process.hrtime.bigint()
        ms[phase] = Math.floor(Number(now - since) / 1e6)
        since = now
        if (next === 'write' || next === 'rename') { phase = next; return }
        const slow = Math.max(ms.snapshot, ms.write, ms.rename) >= 1000
        if (progress) progress(id, slow ? 'slow' : 'below')
        if (!slow || slowSaves > 128) return
        const row = ++slowSaves > 128 ? 'incomplete'
          : `${new Date().toISOString()} ${process.pid} ${ms.snapshot} ${ms.write} ${ms.rename} ${phase} ${next}`
        require('node:fs').appendFile('offline-lighting.log', row + '\n', () => {})
      } catch {}
    }
  } catch {}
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
