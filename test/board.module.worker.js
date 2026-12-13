// A bot process for the board module tests (issue #462): a FAKE bot (a clock and nothing else it could be asked for) loads the real brain/board module with the environment it was spawned
// with (the one tools/offline/lib/runner.js builds), waits for a start file, runs calls through bot._board and prints the answers. Not a test itself.
//   node test/board.module.worker.js '<json>'   { age, go?, calls: [{ verb, args }], reusePid?, registers? }
'use strict'
const fs = require('fs')
const spec = JSON.parse(process.argv[2])
// spec.reusePid: a controlled interleaving of pid reuse. This process reports that pid, as if the OS had handed a restarted bot the pid of the process before it (test only).
if (Number.isSafeInteger(spec.reusePid)) Object.defineProperty(process, 'pid', { value: spec.reusePid, enumerable: true, configurable: true })
const touched = new Set()
const bot = new Proxy({ username: 'FakeBot', time: { age: spec.age }, on() {}, once() {}, removeListener() {},
  inventory: { items: () => [{ name: 'diamond', count: 64 }] }, entity: { position: { x: 1, y: 2, z: 3 } }, blockAt: () => null }, { get: (t, k) => { touched.add(String(k)); return t[k] } })
// what the module logs (its hello's outcome among it) goes back to the test, so a failure shows why; spec.registers > 1 registers again in this process, as a reconnect does
const logs = []
let handle; for (let i = 0; i < (spec.registers || 1); i++) {
  if (i && spec.reload) delete require.cache[require.resolve('../brain/board')]
  handle = require('../brain/board')({ bot, log: (tag, m) => logs.push(`${tag}: ${m}`) })
}
if (spec.go) { const t0 = Date.now(); while (!fs.existsSync(spec.go) && Date.now() - t0 < 20000) { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1) } catch { /* spin */ } } }
const out = []
if (bot._board) for (const c of spec.calls || []) { bot.time.age = c.age != null ? c.age : spec.age; out.push({ verb: c.verb, ...bot._board[c.verb](c.args || {}) }) }
console.log(JSON.stringify({ loaded: !!handle, hasDoor: !!bot._board, writer: bot._board && bot._board.writer, pid: process.pid, touched: [...touched].sort(), results: out, error: bot._boardError || null, logs }))
