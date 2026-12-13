'use strict'
// Run serially in a dedicated process. Only instrument calls during analyze().
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const assert = require('node:assert/strict')
const { performance } = require('node:perf_hooks')
const { mockBot } = require('../test/mock-bot')
const register = require('../brain/telemetry')
require('../brain/snapshot')

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'telemetry-io-'))
const file = name => path.join(root, name)
const flags = file('telemetry/flags.jsonl')
function seed(count, size) {
  return Array.from({ length: count }, (_, i) => JSON.stringify({ i, msg: 'x'.repeat(size) }) + '\n').join('')
}
const methods = ['statSync', 'readFileSync', 'appendFileSync', 'writeFileSync', 'renameSync', 'mkdirSync', 'readdirSync', 'unlinkSync']
const originals = new Map(methods.map(k => [k, fs[k]]))
let row, busy = false, trimStart
function bucket(method, target) {
  if (target === flags) return method === 'appendFileSync' ? 'append' : 'trimIO'
  if (target.endsWith('manifest.json')) return 'manifest'
  if (target.endsWith('summary.json.tmp')) return method === 'renameSync' ? 'rename' : 'summary'
  if (target.endsWith('REVIEW-ALERTS.md')) return 'alerts'
  const area = target.includes('snapshots') ? 'snapshot' : 'window'
  return area + (method === 'writeFileSync' ? 'Write' : 'Retention')
}
function instrument() {
  for (const [method, fn] of originals) fs[method] = function (target, ...args) {
    if (!row || busy) return fn.call(fs, target, ...args)
    busy = true
    const key = bucket(method, target)
    const start = performance.now()
    try { return fn.call(fs, target, ...args) } finally {
      const end = performance.now()
      busy = false
      row[key] = (row[key] || 0) + end - start
      row.io += end - start
      if (key === 'trimIO' && method === 'statSync') trimStart = start
      if (key === 'trimIO') row.trimSpan = end - trimStart
    }
  }
}

let now = 1700000000000
function observer(high) {
  const bot = mockBot()
  const stone = { name: 'stone' }, air = { name: 'air' }
  bot.blockAt = p => p.y < 64 && (p.x || p.z) ? stone : air
  const tick = register({ bot, dir: root, statePath: file, now: () => now, log: console.error })._tick
  for (let i = 3599; i >= 0; i--) {
    const t = now - i * 250
    tick.samples().push({ t, x: 0, y: 64, z: 0, g: 1, act: 1, h: 'stone_pickaxe', tk: 'mine', hp: 20 })
    if (!(i % 8)) bot._telemetryEvent({ k: 'dig', t, block: 'stone', ok: true })
  }
  if (high) for (let i = 0; i < 12; i++) bot._telemetryEvent({ k: 'fail', what: 'noPath', t: now - i * 5000 })
  return tick.analyze
}

function measure(label, setup) {
  const rows = []
  for (let i = -8; i < 41; i++) {
    const run = setup()
    row = { io: 0 }
    const start = performance.now()
    run()
    row.total = performance.now() - start
    const result = row
    row = null
    assert.ok(result.rename && result.manifest)
    if (label.startsWith('high')) {
      assert.ok(result.append && result.windowWrite && result.snapshotWrite && result.alerts)
      assert.equal(fs.readFileSync(flags, 'utf8').trimEnd().split('\n').length, label === 'high' ? 1 : 150)
    }
    if (i >= 0) rows.push(result)
  }
  console.log(label, 'median/p90 ms')
  for (const key of Object.keys(rows[0])) {
    const v = rows.map(r => r[key]).sort((a, b) => a - b)
    console.log(key, v[20].toFixed(3), v[36].toFixed(3))
  }
}

try {
  instrument()
  const routine = observer(false)
  routine()
  measure('routine missing', () => routine)
  fs.mkdirSync(file('detectors'))
  fs.writeFileSync(file('detectors/manifest.json'), '{"detectors":[]}')
  measure('routine present', () => routine)
  for (let i = 0; i < 30; i++) {
    now += 15000
    observer(true)()
  }
  for (const [label, initial] of [['high', ''], ['high trim', seed(400, 2048)], ['high large rows', seed(150, 5500)]]) measure(label, () => {
    now += 15000
    fs.writeFileSync(flags, initial)
    return observer(true)
  })
} finally {
  for (const [method, fn] of originals) fs[method] = fn
  fs.rmSync(root, { recursive: true, force: true })
}
