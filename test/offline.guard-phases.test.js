'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const vm = require('node:vm')
const { spawnSync } = require('node:child_process')
const source = name => fs.readFileSync(require.resolve('../tools/offline/lib/' + name), 'utf8')
const guard = source('guard'), runner = source('runner')
const bedDir = 'C:/Test Bed'

function fixture(spawn) {
  const mod = { exports: {} }
  const processStub = { platform: 'win32', hrtime: process.hrtime, env: {} }
  vm.runInNewContext(guard, { module: mod, process: processStub, require: name =>
    name === 'child_process' ? { spawnSync: (exe, args, options) => {
      assert.equal(options.timeout, 60000)
      assert.equal(options.maxBuffer, 16 * 1024 * 1024)
      return spawn(args.at(-1), options)
    } } : require(name) })
  const G = mod.exports
  const measured = vm.runInNewContext(runner + '\nmeasuredWorldUp', {
    module: {}, process: processStub, require: name => name === './guard' ? G : {}
  })
  return { G, measured }
}

test('one call per check, bounded result, numeric partial markers only, fail closed', () => {
  let result, calls = 0
  const { measured } = fixture(() => { calls++; if (!result) throw Error('PRIVATE'); return result })
  const checks = []
  const stdout = JSON.stringify({ ProcessId: 1371, Name: 'node.exe', CommandLine: 'PRIVATE' })
  for (const [extra, outcome] of [
    [{}, 'clear'], [{ status: 1 }, 'exit'], [{ error: { code: 'PRIVATE' } }, 'spawn-error'],
    [{ stdout: 'PRIVATE' }, 'invalid-output'], [{ stdout: '' }, 'empty-output'],
    [{ error: { code: 'ETIMEDOUT' }, status: null }, 'ETIMEDOUT']
  ]) {
    result = { status: 0, stdout, stderr: 'PRIVATE\nMCGuard0=0\r\nMCGuard1=27\nMCGuard2=99999\nMCGuard2=12\nMCGuard2=32', ...extra }
    const w = measured(bedDir, checks, 42)
    assert.equal(w.up, outcome !== 'clear')
    const row = checks.at(-1)
    assert.ok(Number.isSafeInteger(row.elapsedMs) && row.elapsedMs >= 0)
    assert.deepEqual({ ...row }, { atMs: 42, startMs: 0, processesMs: 27, connectionsMs: null, elapsedMs: row.elapsedMs, outcome })
    assert.equal(calls, checks.length)
  }
  result = { status: 0, stdout }
  for (let i = 0; i < 260; i++) measured(bedDir, checks, i)
  result = null
  assert.throws(() => measured(bedDir, checks, 261), /periodic world check failed/)
  assert.equal(checks.length, 256)
  assert.equal(checks.at(-1).outcome, 'exception')
  assert.equal(checks.at(-1).startMs, null)
  assert.doesNotMatch(JSON.stringify(checks), /PRIVATE|1371|node.exe/)
})

function windows(query, options, body, connection = '1', timeout = 10000) {
  const safe = query.replace('Get-CimInstance', 'Read-Fixture').replace('Get-NetTCPConnection', 'Read-Connection')
  assert.doesNotMatch(safe, /Get-CimInstance|Get-NetTCPConnection|INJECTED/i)
  const script = [
    'function Read-Fixture { [CmdletBinding()]param($Class,$Filter) ' + body + ' }',
    'function Read-Connection($OwningProcess,$State,$ErrorAction) { ' + connection + ' }',
    safe
  ].join('\n')
  return spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { ...options, timeout })
}

const own = "[pscustomobject]@{ProcessId=1;Name='node.exe';CommandLine='node C:/Test Bed/join.js';CreationDate=Get-Date}"
const other = own.replace('Test Bed/', 'Test Bed-copy/').replace('Id=1', 'Id=2')
test('fixture PowerShell preserves stdout, decisions, path boundary and partial failure status', { skip: process.platform !== 'win32' }, () => {
  for (const [body, dir, up, failure, connection] of [
    [own, bedDir, false], [own + ';' + other, bedDir, true],
    [own, "C:/bad'; throw 'INJECTED", true],
    [other, bedDir, false, null, "throw 'PRIVATE'"],
    [own + "; throw 'PRIVATE'", bedDir, true, 'exit'],
    [own + "; $PSCmdlet.WriteError([System.Management.Automation.ErrorRecord]::new([Exception]::new('PRIVATE'),'x','InvalidData',$null))", bedDir, true, 'exit'],
    ["throw 'PRIVATE'", bedDir, true, 'exit'], ['', bedDir, true, 'empty-output']
  ]) {
    const runs = [], checks = []
    const { G, measured } = fixture((query, options) => {
      const r = windows(query, options, body, connection || 'if ($OwningProcess -eq 1) { 1; 1 } else { 1 }')
      runs.push(r)
      return r
    })
    const old = G.worldUp({ bedDir: dir }), current = measured(dir, checks, 42)
    assert.equal(runs.length, 2)
    assert.equal(runs[0].status, runs[1].status)
    assert.equal(runs[0].stdout, runs[1].stdout)
    assert.equal(old.up, up)
    assert.equal(current.up, old.up)
    if (!failure) assert.deepEqual(current, old)
    if (body.includes('WriteError')) assert.match(runs[0].stdout, /ProcessId/)
    assert.equal(checks[0].outcome, failure || (up ? 'up' : 'clear'))
    assert.doesNotMatch(runs[0].stderr, /MCGuard/)
    assert.doesNotMatch(JSON.stringify(checks), /PRIVATE|join.js|Test Bed/)
    if (!failure) {
      const { startMs, processesMs, connectionsMs } = checks[0]
      assert.ok(Number.isInteger(startMs) && processesMs >= startMs && Number.isInteger(connectionsMs) && connectionsMs >= processesMs)
    }
  }
})

test('a late pipeline error with valid partial JSON still aborts', { skip: process.platform !== 'win32' }, () => {
  const checks = []
  const { G, measured } = fixture((query, options) => {
    const converter = `function ConvertTo-Json {
      [CmdletBinding()]param([switch]$Compress,[Parameter(ValueFromPipeline)]$Row)
      process { '{"ProcessId":1,"Name":"node.exe"}' }
      end { $PSCmdlet.WriteError([System.Management.Automation.ErrorRecord]::new([Exception]::new('PRIVATE'),'x','InvalidData',$null)) }
    }`
    const r = windows(converter + '\n' + query, options, own)
    assert.equal(r.status, 1)
    assert.equal(JSON.parse(r.stdout).ProcessId, 1)
    return r
  })
  assert.equal(G.worldUp({ bedDir }).up, true)
  assert.equal(measured(bedDir, checks, 42).up, true)
  assert.equal(checks[0].outcome, 'exit')
})

test('fixture timeout during lookup retains preceding markers', { skip: process.platform !== 'win32' }, () => {
  const { measured } = fixture((query, options) => windows(query, options, other, 'Start-Sleep -Seconds 12', 3000))
  const checks = []
  assert.equal(measured(bedDir, checks, 42).up, true)
  assert.equal(checks[0].outcome, 'ETIMEDOUT')
  assert.ok(Number.isInteger(checks[0].startMs) && Number.isInteger(checks[0].processesMs))
  assert.equal(checks[0].connectionsMs, null)
})
