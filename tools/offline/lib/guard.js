// The offline bed's "stay out of the way" checks. Everything here only READS the machine: the process list, free memory, free disk, whether a port is taken.
// It never connects to Walter's game, never opens his LAN port, never reads his saves or the live bots' folders.
//
//   classify(processes, { bedDir })  pure: is Walter's game (a Minecraft client) or a live bot running?  -> { up, reasons }
//   worldUp({ bedDir })              the same on this machine's process list (PowerShell, read only)
//   preflight({ ... })               everything the bed needs before it starts a server -> { ok, reason }
'use strict'
const fs = require('fs')
const os = require('os')
const net = require('net')
const path = require('path')
const { spawnSync } = require('child_process')

// Fixed ports, far from anything else this project uses (bench 25620/21, trial skill 25599, scenario labs 25612). Walter's LAN port is random each session
// (currently 50759); a LAN world that happened to land on one of these would make portFree() say no, and the bed would not start.
const PORTS = { game: 25630, rcon: 25631 }
const MIN_FREE_MB = 3000            // RAM: the server takes up to 1 GB and the bot about 300 MB
const MIN_DISK_MB = Number(process.env.MC_OFFLINE_MIN_DISK_MB) || 5000            // disk: a run writes a world (tens of MB) and logs; on 2026-11-29 drive C: hit 0 bytes free while Walter played, and a full disk can break a world save

const norm = (p) => String(p || '').replace(/\//g, '\\').toLowerCase()

// processes: [{ pid, name, cmd, ageSec? }]. Walter's world is up when
//   - a Minecraft CLIENT runs: a java process whose command line names the client (vanilla, Fabric's Knot, the launcher's game dir). His LAN world lives in his
//     client, so this is the world itself; or
//   - a live bot is PLAYING: a join.js (outside the bed's and the bench's folders) that holds an established TCP connection. With the world closed the bots'
//     supervisors (start-bot.js, run.js) keep running and restart join.js; neither an idle supervisor nor a join.js with no connection counts, or the bed would
//     never run (2026-11-29: the client closed, four supervisors stayed up for hours, and one join.js sat for over five minutes with no connection at all).
//     When connections cannot be read, a join.js older than JOIN_LIVE_SEC counts (when in doubt, up).
const JOIN_LIVE_SEC = 120
function classify(processes, { bedDir = '' } = {}) {
  // Require a path separator so a sibling like bed-live cannot be ignored.
  const mine = bedDir ? norm(bedDir).replace(/\\$/, '') + '\\' : '', reasons = []
  for (const p of processes || []) {
    const name = String(p.name || '').toLowerCase(), cmd = String(p.cmd || ''), lc = norm(cmd)
    if (/^javaw?(\.exe)?$/.test(name)) {
      if (mine && lc.includes(mine)) continue                                        // our own test server
      if (/net\.minecraft\.client|knotclient|fabric-loader.*client|--gamedir|--assetsdir|mojangtricksinteldriversforperformance|\\\.minecraft\\/i.test(cmd)) reasons.push(`Minecraft client running (pid ${p.pid})`)
    } else if (/^node(\.exe)?$/.test(name)) {
      if (mine && lc.includes(mine)) continue
      if (/[\\/]\.bench[\\/]/.test(cmd)) continue
      const playing = typeof p.conn === 'number' ? p.conn > 0 : !(typeof p.ageSec === 'number' && p.ageSec < JOIN_LIVE_SEC)
      if (/[\\/]join\.js\b/i.test(cmd) && playing) reasons.push(`live bot playing (join.js pid ${p.pid})`)
    }
  }
  return { up: reasons.length > 0, reasons }
}

// -> [{ pid, name, cmd }], or null when the list could not be read (treated as "up": when in doubt, stay out of the way)
function listProcesses(onFailure) {
  return readProcesses(onFailure)
}

// Read only complete, fixed-format lines, even if PowerShell was killed mid-query.
// Offsets are relative to PowerShell's stopwatch, excluding process startup.
function readPhases(stderr, sample) {
  if (typeof stderr !== 'string') return
  const keys = ['startMs', 'processesMs', 'connectionsMs']
  let previous = -1
  for (const match of stderr.matchAll(/^MCGuard([012])=(\d{1,5})\r?\n/gm)) {
    const key = keys[match[1]], ms = Number(match[2])
    if (sample[key] === null && ms >= previous && ms <= 60000) {
      sample[key] = ms
      previous = ms
    }
  }
}

function readProcesses(onFailure, bedDir, sample) {
  const started = process.hrtime.bigint()
  function failed(r, kind = 'exit') {
    // The runner persists the reason. Never include command lines, stderr or exception text.
    const elapsed = Number((process.hrtime.bigint() - started) / 1000000n)
    const code = r.error?.code
    if (code) kind = ['ETIMEDOUT', 'ENOBUFS', 'ENOENT', 'EACCES'].includes(code) ? code : 'spawn-error'
    if (sample) sample.outcome = kind
    const status = Number.isInteger(r.status) ? r.status : 'none'
    const signal = /^SIG[A-Z0-9]{1,10}$/.test(r.signal) ? r.signal : 'none'
    if (typeof onFailure === 'function') onFailure([kind, elapsed + 'ms', 'status=' + status, 'signal=' + signal].join(' '))
    return null
  }
  if (process.platform !== 'win32') {
    const r = spawnSync('ps', ['-eo', 'pid=,comm=,args='], { encoding: 'utf8', timeout: 20000 })
    if (r.error || r.status !== 0) return failed(r)
    return r.stdout.split('\n').filter(Boolean).map(l => { const m = /^\s*(\d+)\s+(\S+)\s+(.*)$/.exec(l); return m ? { pid: +m[1], name: path.basename(m[2]), cmd: m[3] } : null }).filter(Boolean)
  }
  // Only worldUp knows which rows classify will ignore. Match the same
  // directory boundary. Restrict folding to ASCII so that
  // PowerShell and JS agree, and never interpolate arbitrary paths as code.
  const mine = typeof bedDir === 'string' ? bedDir.replace(/\//g, '\\') : ''
  const outside = /^[A-Za-z]:\\[A-Za-z0-9_. \\-]+$/.test(mine)
    ? ` -and ($_.CommandLine -cmatch '[^ -~]' -or -not $_.CommandLine.Replace('/', '\\').ToLowerInvariant().Contains('${norm(mine).replace(/\\$/, '')}\\'))`
    : ''
  const query = `Get-CimInstance Win32_Process -Filter "Name='javaw.exe' or Name='java.exe' or Name='node.exe'"`
  const select = `Select-Object ProcessId,Name,CommandLine,@{n='Age';e={[int]((Get-Date)-$_.CreationDate).TotalSeconds}},@{n='Conn';e={ if ($_.CommandLine -match 'join\\.js'${outside}) { @(Get-NetTCPConnection -OwningProcess $_.ProcessId -State Established -ErrorAction SilentlyContinue).Count } else { 0 } }} | ConvertTo-Json -Compress`
  // Save $? immediately after BOTH pipelines. A successful marker or valid
  // partial JSON must never turn a failed enumeration into a clear guard.
  const mark = i => `try { [Console]::Error.WriteLine('MCGuard${i}=' + $clock.ElapsedMilliseconds) } catch {}`
  const ps = sample ? `try { $clock = [Diagnostics.Stopwatch]::StartNew() } catch {}
${mark(0)}
$rows = ${query}
$queryOK = $?
${mark(1)}
$rows | ${select}
$selectOK = $?
${mark(2)}
if (-not $queryOK -or -not $selectOK) { exit 1 }` : `${query} | ${select}`
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8', timeout: 60000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 })
  if (sample) readPhases(r.stderr, sample)
  if (r.error || r.status !== 0) return failed(r)
  const txt = String(r.stdout || '').trim()
  // This Node process itself must appear in the Windows query.
  if (!txt) return failed(r, 'empty-output')
  try {
    const j = JSON.parse(txt)
    const rows = Array.isArray(j) ? j : [j]
    if (!rows.length || rows.some(x => !Number.isInteger(x?.ProcessId) || typeof x.Name !== 'string' || !x.Name)) return failed(r, 'invalid-output')
    return rows.map(x => ({ pid: x.ProcessId, name: x.Name, cmd: x.CommandLine || '', ageSec: typeof x.Age === 'number' ? x.Age : undefined, conn: typeof x.Conn === 'number' ? x.Conn : undefined }))
  } catch { return failed(r, 'invalid-output') }
}

function worldUp({ bedDir, list = listProcesses, sample } = {}) {
  let detail = ''
  const procs = list === listProcesses ? readProcesses(info => { detail = ' (' + info + ')' }, bedDir, sample) : list()
  if (!procs) return { up: true, reasons: ['could not read the process list' + detail] }
  return classify(procs, { bedDir })
}

// true when nothing listens on the port, on localhost or on all interfaces
function portFree(port) {
  const tryHost = (host) => new Promise((resolve) => {
    const s = net.createServer()
    s.once('error', () => resolve(false))
    s.once('listening', () => s.close(() => resolve(true)))
    s.listen({ port, host, exclusive: true })
  })
  return tryHost('127.0.0.1').then(a => a ? tryHost('0.0.0.0') : false)
}

function freeDiskMb(dir) {
  try { const s = fs.statfsSync(dir); return Math.floor(s.bavail * s.bsize / 1048576) } catch { return null }
}

// -> { ok, reason }. ignoreWorld is for a person running the bed by hand who knows the machine has room; the scheduled job never sets it.
async function preflight({ bedDir, ports = PORTS, ignoreWorld = false, minFreeMb = MIN_FREE_MB, minDiskMb = MIN_DISK_MB, list = listProcesses, freemem = os.freemem, disk = freeDiskMb, free = portFree } = {}) {
  if (!ignoreWorld) { const w = worldUp({ bedDir, list }); if (w.up) return { ok: false, reason: `Walter's world is up: ${w.reasons.join('; ')}`, worldUp: true } }
  const mem = Math.floor(freemem() / 1048576)
  if (mem < minFreeMb) return { ok: false, reason: `only ${mem} MB of memory free (needs ${minFreeMb})` }
  const d = disk(bedDir || os.homedir())
  if (d != null && d < minDiskMb) return { ok: false, reason: `only ${d} MB of disk free (needs ${minDiskMb})` }
  for (const [k, p] of Object.entries(ports)) if (!(await free(p))) return { ok: false, reason: `port ${p} (${k}) is in use` }
  return { ok: true }
}

module.exports = { JOIN_LIVE_SEC, PORTS, MIN_FREE_MB, MIN_DISK_MB, classify, listProcesses, worldUp, portFree, freeDiskMb, preflight }
