'use strict'
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { Worker, isMainThread, workerData } = require('node:worker_threads')

const periodMs = 1000
const maxRows = 86400

// Only the worker touches the file. No backlog of messages if the bed itself stalls.
function sample(now, previous, free = os.freemem) {
  let freeMiB = null
  try {
    const bytes = free()
    if (Number.isSafeInteger(bytes) && bytes >= 0) freeMiB = Math.floor(bytes / 1048576)
  } catch { /* unavailable */ }
  return { atMs: now, gapMs: previous == null ? null : now - previous, freeMiB }
}

function record(file) {
  const fd = fs.openSync(file, 'wx')
  let previous = null, rows = 0
  function tick() {
    const now = Date.now()
    fs.writeFileSync(fd, JSON.stringify(sample(now, previous)) + '\n')
    previous = now
    if (++rows < maxRows) setTimeout(tick, periodMs)
    else fs.closeSync(fd)
  }
  tick()
}

if (!isMainThread && require.main === module) record(workerData)

function start(o, runDir) {
  if (o.hostCanary !== true || o.ignoreWorld) return null
  if (!o.campaign && !require('./baseline-canaries').eligible(o)) return null
  if (o.campaign && o.baselineCanaries) return null
  try {
    // The runner has written only the manifest at this point. Avoid mixing old evidence.
    if (!o.campaign && fs.readdirSync(runDir).some(name => name !== 'manifest.json')) return null
    const worker = new Worker(__filename, {
      workerData: path.join(runDir, 'host-canary.jsonl'), env: {}, execArgv: [], trackUnmanagedFds: true
    })
    worker.on('error', () => {}) // Missing or partial evidence never fails a segment.
    worker.unref() // Cannot keep the bed alive or survive process exit.
    return () => worker.terminate()
  } catch { return null }
}

module.exports = { start, sample }
