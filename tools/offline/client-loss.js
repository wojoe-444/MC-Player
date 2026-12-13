#!/usr/bin/env node
'use strict'
// Why did a saved two-player run lose its clients? Reads one run folder the bed kept (read-only) and prints, per server-side disconnect, the client,
// server and host evidence side by side, with base rates. Prints derived numbers only, never raw log lines. See tools/offline/lib/client-loss.js.
// Usage: node tools/offline/client-loss.js <run folder> [--json]
const fs = require('fs')
const path = require('path')
const L = require('./lib/client-loss')

function readHost(file) {
  try {
    const st = fs.lstatSync(file)
    if (!st.isFile() || st.size > 8 * 1024 * 1024) return null
    const lines = fs.readFileSync(file, 'utf8').split('\n')
    lines.pop() // tolerate an interrupted final write
    if (!lines.length || lines.length > 86400) return null
    const rows = lines.map(line => JSON.parse(line))
    return rows.every(({ atMs, gapMs, freeMiB }, i) =>
      Number.isSafeInteger(atMs) && (freeMiB === null || (Number.isSafeInteger(freeMiB) && freeMiB >= 0)) &&
      (i === 0 ? gapMs === null : gapMs > 0 && gapMs === atMs - rows[i-1].atMs)) ? rows : null
  } catch { return null }
}

function load(runDir) {
  const read = (...p) => fs.readFileSync(path.join(runDir, ...p), 'utf8')
  const result = JSON.parse(read('result.json'))
  const life = (result.campaign && result.campaign.lifecycle) || result.lifecycle || []
  const agents = result.agents || []
  const ids = Object.keys(result.players || {})
  if (!ids.length) ids.push(...(agents.length ? agents.map(a => a.id) : fs.readdirSync(path.join(runDir, 'players'))))
  const optional = (...p) => { try { return read(...p) } catch { return '' } }
  const players = ids.map(id => ({ id, lag: result.clientLag?.[id],
    username: result.players?.[id]?.username || agents.find(a => a.id === id)?.username || id,
    lives: L.parseJoinTail(optional('players', id, 'join-tail.log')) }))
  const anchor = life.find(e => Number.isFinite(e.at) && Number.isFinite(e.t))
  const clock = anchor ? anchor.at - anchor.t * 1000 : null
  const evidence = require('./lib/server-lifecycle').load(runDir, players.map(p => p.username), clock, result.id)
  return { ...evidence, host: readHost(path.join(runDir, 'host-canary.jsonl')), seconds: result.seconds,
    players, samples: L.parseSamples(optional('players', ids[0], 'samples.jsonl')) }
}

if (require.main === module) {
  const dir = process.argv[2]
  if (!dir) { console.error('usage: node tools/offline/client-loss.js <run folder> [--json]'); process.exit(2) }
  const { rows, summary } = L.analyze(load(dir))
  if (process.argv.includes('--json')) { console.log(JSON.stringify({ rows, summary }, null, 1)); process.exit(0) }
  const hhmmss = (ms) => Number.isFinite(ms) ? new Date(ms).toISOString().slice(11, 19) : '       -'
  console.log('player  kind        UTC       life_s  noticed_s  late6s  next_startup_s  overload_after  pre:max_loop_s tick_loss bed_proxy_s host_gap_ms')
  for (const r of rows) console.log([r.id.padEnd(7), r.kind.padEnd(10), hhmmss(r.at), String(r.lifeS ?? '-').padStart(7), String(r.noticedS ?? '-').padStart(9), (r.lateTimer ? 'yes' : '-').padStart(6),
    String(r.nextStartupS ?? '-').padStart(15), (r.overloadAfter ? `+${r.overloadAfter.afterS}s ${r.overloadAfter.lagMs}ms` : '-').padStart(15), String(r.pre.maxLoopS ?? '-').padStart(14), String(r.pre.tickLoss ?? '-').padStart(9), String(r.pre.canaryS ?? '-').padStart(11), String(r.host?.maxGapMs ?? '-').padStart(11)].join(' '))
  console.log(JSON.stringify(summary, null, 1))
}

module.exports = { load, readHost }
