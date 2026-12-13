'use strict'
// Read-only timing report for one or more detour arm directories (route-field-*/<arm>, route-dev-*/<arm>).
//
//   node tools/offline/route-field-timing.js <arm-dir>... [--min-gap-ms 1000]
//
// For every interval between server position samples at least --min-gap-ms long, it lines up:
//   - the runner's own split of that interval (timing.jsonl: timer lateness, event-loop delay, RCON round trip),
//     when the run recorded one;
//   - the walker's movement across and after the gap (a client held and then replayed moves too little, then too fast);
//   - timestamped walker loop-stall lines (walker.log) and the server's "Can't keep up" warnings (server/server.log).
// It prints distances and times only, never positions or identities. It writes nothing.
// Missing measurements are reported as missing, never as zero. It does not judge or alter any probe.
const fs = require('node:fs')
const path = require('node:path')

const readLines = file => { try { return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean) } catch { return null } }
const readJsonl = file => readLines(file)?.map(l => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean) ?? null
const median = xs => { const s = xs.filter(Number.isFinite).sort((a, b) => a - b); return s.length ? s[s.length >> 1] : null }
const overlaps = (a0, a1, b0, b1) => a0 <= b1 && b0 <= a1

// "[22:43:03] [Server thread/WARN]: Can't keep up! ... Running 14841ms or 296 ticks behind" -> local time near anchorMs
function serverWarnings(lines, anchorMs) {
  const out = []
  for (const line of lines || []) {
    const m = /^\[(\d\d):(\d\d):(\d\d)\] \[Server thread\/WARN\]: Can't keep up!.*Running (\d+)ms or (\d+) ticks behind/.exec(line)
    if (!m) continue
    const d = new Date(anchorMs)
    d.setHours(+m[1], +m[2], +m[3], 0)
    let at = d.getTime()
    if (at - anchorMs > 12 * 3600e3) at -= 24 * 3600e3
    else if (anchorMs - at > 12 * 3600e3) at += 24 * 3600e3
    const lagMs = +m[4]
    // The log has one-second resolution and the warning prints when the server thread resumes.
    out.push({ at, lagMs, ticks: +m[5], from: at - lagMs, to: at + 1000, clock: m[1] + ':' + m[2] + ':' + m[3] })
  }
  return out
}

// "[loop-stall] 2026-12-12T03:42:30.712Z late=3.812s cpu=0.020s share=0.01"
function walkerStalls(lines) {
  const out = []
  let watched = false
  for (const line of lines || []) {
    if (/^\[loop-stall\] \S+ watching every/.test(line)) watched = true
    const m = /^\[loop-stall\] (\S+) late=([\d.]+)s cpu=([\d.]+)s share=(\S+)/.exec(line)
    if (!m || !Number.isFinite(Date.parse(m[1]))) continue
    const at = Date.parse(m[1]), late = +m[2] * 1000
    out.push({ at, lateMs: late, cpuMs: +m[3] * 1000, share: m[4], from: at - late - 250, to: at })
  }
  return { watched, stalls: out }
}

function attribute(g, typicalMs) {
  const excess = Math.max(g.intervalMs - typicalMs, 1)
  const r = g.timing
  let runner
  if (!r) runner = 'runner split not recorded'
  else if (r.loopMaxMs != null && r.loopMaxMs >= excess / 2) {
    const busy = r.cpuMs != null && r.loopMaxMs > 0 ? r.cpuMs / Math.max(r.loopMaxMs, 1) : null
    runner = 'runner event loop held ' + Math.round(r.loopMaxMs) + ' ms (' +
      (busy == null ? 'CPU not recorded' : busy >= 0.5 ? 'busy: synchronous work' : 'little CPU: waiting or descheduled') + ')'
  } else if (r.rttMs != null && r.rttMs >= excess / 2) {
    runner = 'RCON answer late (' + Math.round(r.rttMs) + ' ms) while the runner loop stayed free; ' +
      (g.server.length ? 'server lag logged' : 'no server warning, so the server thread was held under about 2 s, or the delay was in the RCON listener or socket')
  } else if (r.timerLateMs != null && r.timerLateMs >= excess / 2) runner = 'runner sleep timer fired ' + Math.round(r.timerLateMs) + ' ms late without a long loop delay'
  else runner = 'spread across parts'
  let walker
  if (g.walker.length) walker = 'walker loop-stall logged (' + g.walker.map(s => Math.round(s.lateMs) + ' ms, share ' + s.share).join('; ') + ')'
  else if (g.expected > 1 && g.moved < g.expected / 2 && g.replay >= (g.expected - g.moved) / 2) walker = 'walker held, then replayed (moved ' + g.moved.toFixed(1) + ' of about ' + g.expected.toFixed(1) + ' blocks, then ran ' + g.replay.toFixed(1) + ' blocks ahead)'
  else if (g.expected > 1 && g.moved >= g.expected / 2) walker = 'walker kept moving'
  else walker = 'walker movement inconclusive'
  const server = g.server.length ? g.server.map(w => 'server ' + w.lagMs + ' ms behind (logged ' + w.clock + ')').join('; ') : 'no server lag warning'
  return { runner, walker, server }
}

function analyze(dir, { minGapMs = 1000 } = {}) {
  const tracePath = path.join(dir, 'trace.jsonl')
  const trace = readJsonl(tracePath)
  if (!trace) return { dir, error: 'no trace.jsonl' }
  const samples = trace.filter(e => e.kind === 'sample' && Array.isArray(e.pos) && Number.isFinite(e.t))
  if (samples.length < 2) return { dir, error: 'fewer than two samples' }
  const timingRows = readJsonl(path.join(dir, 'timing.jsonl'))
  const rows = timingRows?.filter(r => Number.isInteger(r.n)) ?? null
  const end = timingRows?.find(r => r.kind === 'end') ?? null
  // Wall clock: the runner's own stamps when recorded; otherwise the trace file's last write, which follows the last stamp.
  let wallOf, clock
  if (rows?.length === samples.length) {
    wallOf = i => rows[i].atMs
    clock = 'runner wall stamps (timing.jsonl)'
  } else {
    const zero = fs.statSync(tracePath).mtimeMs - samples.at(-1).t * 1000
    wallOf = i => zero + samples[i].t * 1000
    clock = 'approximate: trace.jsonl last write minus the last sample time'
  }
  const intervals = samples.slice(1).map((s, j) => {
    const p = samples[j]
    return { ms: (s.t - p.t) * 1000, blocks: Math.hypot(s.pos[0] - p.pos[0], s.pos[2] - p.pos[2]) }
  })
  const typicalMs = median(intervals.map(v => v.ms))
  const speed = median(intervals.filter(v => v.ms < 1000 && v.blocks > 0.05).map(v => v.blocks / v.ms))
  const server = serverWarnings(readLines(path.join(dir, 'server/server.log')), wallOf(0))
  const { watched, stalls } = walkerStalls(readLines(path.join(dir, 'walker.log')))
  const gaps = []
  intervals.forEach((v, j) => {
    if (v.ms < minGapMs) return
    const from = wallOf(j), to = wallOf(j + 1)
    const expected = speed ? speed * v.ms : 0
    const replay = speed ? intervals.slice(j + 1, j + 6).reduce((a, w) => a + w.blocks - speed * w.ms, 0) : 0
    const g = { from: j + 1, to: j + 2, t: samples[j].t, wallFrom: from, wallTo: to, intervalMs: v.ms, moved: v.blocks, expected, replay,
      timing: rows?.[j + 1] ?? null,
      walker: stalls.filter(s => overlaps(s.from, s.to, from - 1000, to + 1000)),
      server: server.filter(w => overlaps(w.from, w.to, from - 1000, to + 1000)) }
    gaps.push({ ...g, ...attribute(g, typicalMs) })
  })
  const first = wallOf(0), last = wallOf(samples.length - 1)
  const outside = server.filter(w => !gaps.some(g => g.server.includes(w)))
    .map(w => ({ ...w, when: w.to < first ? 'before sampling'
      : w.from >= last - 1000 ? 'starting at or after the last sample (the log has 1 s resolution)'
        : w.to <= first + 1000 ? 'ending at the first sample (the log has 1 s resolution)' : 'overlapping sampling' }))
  return { dir, samples: samples.length, typicalMs, speed, largestMs: Math.max(...intervals.map(v => v.ms)), clock, timing: !!rows, end,
    walkerWatch: watched, gaps, outside, first, last }
}

const hms = ms => { const d = new Date(ms); return d.toTimeString().slice(0, 8) + '.' + String(d.getMilliseconds()).padStart(3, '0') }
const ms = v => v == null ? 'n/a' : Math.round(v)

function render(r) {
  if (r.error) return '## ' + r.dir + '\n\n' + r.error + '\n'
  const out = ['## ' + path.basename(r.dir), '',
    `- ${r.samples} samples from ${hms(r.first)} to ${hms(r.last)} local; clock: ${r.clock}`,
    `- typical interval ${ms(r.typicalMs)} ms, largest ${ms(r.largestMs)} ms; median walking speed ${r.speed ? (r.speed * 1000).toFixed(2) + ' blocks/s' : 'n/a'}`,
    `- runner split: ${r.timing ? 'recorded' + (r.end?.dropped ? ` (${r.end.dropped} rows dropped at the cap)` : '') : 'not recorded'}; walker stall watch: ${r.walkerWatch ? 'on' : 'absent'}`, '']
  if (!r.gaps.length) out.push('No interval reached the threshold.', '')
  for (const g of r.gaps) {
    out.push(`### Samples ${g.from} to ${g.to}: ${ms(g.intervalMs)} ms from ${hms(g.wallFrom)}`, '')
    if (g.timing) {
      const x = g.timing
      out.push(`| after | sleep (late) | pre | RCON round trip | post | loop max | CPU |`, `| ---: | ---: | ---: | ---: | ---: | ---: | ---: |`,
        `| ${ms(x.afterMs)} | ${ms(x.sleepMs)} (${ms(x.timerLateMs)}) | ${ms(x.preMs)} | ${ms(x.rttMs)} | ${ms(x.postMs)} | ${ms(x.loopMaxMs)} | ${ms(x.cpuMs)} |`, '')
    }
    out.push(`- Runner: ${g.runner}`, `- Walker: ${g.walker}`, `- Server: ${g.server}`, '')
  }
  for (const w of r.outside) out.push(`- Server ${w.lagMs} ms behind, logged ${w.clock}: implied hold ${hms(w.from)} to about ${hms(w.to)}, ${w.when}`)
  if (r.outside.length) out.push('')
  return out.join('\n')
}

function main(argv) {
  const dirs = [], opts = {}
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--min-gap-ms') opts.minGapMs = Number(argv[++i])
    else if (argv[i].startsWith('--')) throw new Error('unknown option ' + argv[i])
    else dirs.push(argv[i])
  }
  if (!dirs.length || (opts.minGapMs != null && !(opts.minGapMs > 0))) throw new Error('usage: route-field-timing.js <arm-dir>... [--min-gap-ms N]')
  return dirs.map(d => render(analyze(path.resolve(d), opts))).join('\n')
}

if (require.main === module) {
  try { process.stdout.write(main(process.argv.slice(2))) } catch (e) { console.error(e.message); process.exitCode = 2 }
}

module.exports = { analyze, render, attribute, serverWarnings, walkerStalls, main }
