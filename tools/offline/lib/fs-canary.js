'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { Worker, isMainThread, workerData, parentPort } = require('node:worker_threads')
const { performance } = require('node:perf_hooks')

const phases = ['create', 'write', 'close', 'rename', 'stat', 'unlink']
const maxRows = 86400
const period = 1000

// Each tick owns a fresh namespace. Never recursively remove unexpected content.
function probe(dir, io = fs) {
  const src = path.join(dir, 'a'), dst = path.join(dir, 'b')
  let fd, owned
  const times = {}
  function measure(name, call) {
    const before = performance.now()
    call()
    times[name] = performance.now() - before
  }
  try {
    measure('create', () => { fd = io.openSync(src, 'wx', 0o600) })
    owned = src
    measure('write', () => io.writeFileSync(fd, 'probe\n'))
    measure('close', () => io.closeSync(fd))
    fd = undefined
    measure('rename', () => io.renameSync(src, dst))
    owned = dst
    measure('stat', () => io.statSync(dst))
    measure('unlink', () => io.unlinkSync(dst))
    owned = undefined
    return times
  } finally {
    if (fd !== undefined) try { io.closeSync(fd) } catch {}
    if (owned) try { io.unlinkSync(owned) } catch {}
  }
}

function record(root) {
  const log = fs.openSync(path.join(root, 'fs-canary.jsonl'), 'wx', 0o600)
  const emit = row => fs.writeFileSync(log, JSON.stringify(row) + '\n')
  let seq = 0, previous = null, scheduled, timer
  function finish(ok) {
    clearTimeout(timer)
    parentPort.close()
    try { if (ok) emit({ complete: seq }) } finally { fs.closeSync(log) }
  }
  function tick() {
    try {
      const now = performance.now(), atMs = Date.now()
      const waitMs = previous === null ? null : now - scheduled
      const gapMs = previous === null ? null : atMs - previous
      const dir = fs.mkdtempSync(path.join(root, '.fs-probe-'))
      try {
        const startMs = Date.now()
        const times = probe(dir)
        emit({ seq: ++seq, atMs, gapMs, waitMs, startMs, endMs: Date.now(), times })
      } finally { fs.rmdirSync(dir) }
      previous = atMs
      if (seq < maxRows) {
        scheduled = performance.now()
        timer = setTimeout(tick, period)
        return
      }
    } catch { return finish(false) }
    finish(true)
  }
  parentPort.once('message', () => finish(true))
  tick()
}

if (!isMainThread && require.main === module) record(workerData)

function start(o, runDir) {
  if (o.campaign ? o.baselineCanaries : !require('./baseline-canaries').eligible(o)) return null
  if (o.fsCanary !== true || o.hostCanary !== true || o.ignoreWorld !== false ||
      o.field || o.woodProbe || o.sc?.projectTrial || o.worldUp || o.guardEveryMs != null) return null
  try {
    const worker = new Worker(__filename, { workerData: runDir, env: {}, execArgv: [], trackUnmanagedFds: true })
    worker.on('error', () => {}) // No paths or OS errors in results.
    const exited = new Promise(resolve => worker.once('exit', resolve))
    worker.unref()
    return async () => {
      worker.postMessage('stop')
      // Bound teardown even if a synchronous call is stuck. Let it clean up on return.
      let timeout
      await Promise.race([exited, new Promise(resolve => { timeout = setTimeout(resolve, 1000) })])
      clearTimeout(timeout)
    }
  } catch { return null }
}

module.exports = { start, probe, phases, maxRows, period }
