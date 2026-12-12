// A writer process for the shared board tests (issue #462): opens the board as one writer, waits for a start file so several of these begin together, then runs a list of calls and prints
// every answer as one JSON line. Not a test itself. node test/board.worker.js '<json>'   { dir, writer, now, go?, calls: [{ verb, args }], lockWaitMs?, exitAfter? }
'use strict'
const fs = require('fs')
const Store = require('../brain/board/store')
const spec = JSON.parse(process.argv[2])
const opened = Store.open({ dir: spec.dir, writer: spec.writer, world: spec.world || null, now: () => spec.now, lockWaitMs: spec.lockWaitMs || 15000 })
if (!opened.ok) { console.log(JSON.stringify({ writer: spec.writer, open: opened })); process.exit(0) }
const b = opened.board
if (spec.go) { const t0 = Date.now(); while (!fs.existsSync(spec.go) && Date.now() - t0 < 20000) { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1) } catch { /* spin */ } } }
const out = []
for (const c of spec.calls) { const t = c.now != null ? c.now : spec.now; b.nowFn = () => t; out.push({ verb: c.verb, ...b[c.verb](c.args || {}) }) }
console.log(JSON.stringify({ writer: spec.writer, pid: process.pid, results: out }))
