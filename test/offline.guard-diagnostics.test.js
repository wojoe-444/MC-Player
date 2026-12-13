'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const vm = require('node:vm')
const src = fs.readFileSync(require.resolve('../tools/offline/lib/guard'), 'utf8')

function guardFor(run, platform = 'win32') {
  const mod = { exports: {} }
  const spawnSync = (exe, args, opts) => {
    assert.equal(opts.timeout, platform === 'win32' ? 60000 : 20000)
    return run(args.at(-1))
  }
  vm.runInNewContext(src, { module: mod, process: { env: {}, platform, hrtime: process.hrtime },
    require: name => name === 'child_process' ? { spawnSync } : require(name) })
  return mod.exports
}

function check(result, platform) {
  return guardFor(() => result, platform).worldUp({ bedDir: 'C:/bed' })
}

test('failed process checks retain only bounded diagnostic fields and still stop play', () => {
  for (const platform of ['win32', 'linux']) {
    for (const [result, reason] of [
      [{ status: null, error: { code: 'ETIMEDOUT', message: 'PRIVATE' }, signal: 'SIGTERM' }, 'ETIMEDOUT'],
      [{ status: 1, stderr: 'PRIVATE' }, 'exit'],
      [{ status: null, error: { code: 'PRIVATE' } }, 'spawn-error']
    ]) {
      const r = check(result, platform)
      assert.equal(r.up, true)
      assert.match(r.reasons[0], /could not read the process list .*\d+ms status=(1|none) signal=(SIGTERM|none)\)/)
      assert.ok(r.reasons[0].includes(reason))
      assert.doesNotMatch(JSON.stringify(r), /PRIVATE/)
    }
  }
})

test('empty or malformed Windows output is inconclusive and blocks play', () => {
  for (const stdout of ['', 'PRIVATE', '[]', '{}', 'null']) {
    const r = check({ status: 0, stdout })
    assert.equal(r.up, true)
    assert.match(r.reasons[0], /empty-output|invalid-output/)
    assert.doesNotMatch(JSON.stringify(r), /PRIVATE/)
  }
})

test('ordinary Windows process lists still use the live activity check', () => {
  const read = cmd => check({ status: 0, stdout: JSON.stringify({ ProcessId: 1, Name: 'javaw.exe', CommandLine: cmd }) })
  assert.equal(read('net.minecraft.client.main.Main').up, true)
  assert.equal(read('unrelated').up, false)
})

test('only worldUp with a supported bed path specializes the Windows query', () => {
  const scripts = []
  const g = guardFor(ps => {
    scripts.push(ps)
    return { status: 0, stdout: JSON.stringify({ ProcessId: 1, Name: 'node.exe', CommandLine: 'node C:/bed/join.js', Conn: 1 }) }
  })
  assert.equal(g.listProcesses()[0].conn, 1)
  for (const bedDir of [undefined, '', 'relative', "C:/bed'; throw 'oops", 'C:/b\u00e9d', 'C:/bed[1]']) {
    assert.equal(g.worldUp({ bedDir }).up, true)
    assert.equal(scripts.at(-1), scripts[0])
  }
  assert.equal(g.worldUp({ bedDir: 'C:/bed' }).up, false)
  assert.notEqual(scripts.at(-1), scripts[0])
  assert.equal(g.listProcesses()[0].conn, 1)
  assert.equal(scripts.at(-1), scripts[0])
})

test('missing Windows connection data retains the age fallback', () => {
  for (const [Age, up] of [[undefined, true], [119, false], [120, true]]) {
    const row = { ProcessId: 2, Name: 'node.exe', CommandLine: 'node C:/live/join.js', Age, Conn: null }
    assert.equal(check({ status: 0, stdout: JSON.stringify(row) }).up, up)
  }
})

test('Windows bed filter agrees with full classification and keeps independent live queries', { skip: process.platform !== 'win32' }, () => {
  const rows = [
    ['node.exe', 'node "C:/Test Bed/runs/a/join.js"'],
    ['node.exe', 'node c:\\test bed\\runs\\b\\JOIN.JS'],
    ['node.exe', 'node C:/live/join.js'],
    ['node.exe', 'node C:/Test Bed-copy/join.js'],
    ['node.exe', 'node C:/Test Beds/join.js'],
    ['node.exe', 'node C:/Test_Bed/join.js'],
    ['node.exe', 'node C:/.bench/run/join.js'],
    ['node.exe', 'node C:/.BENCH/run/join.js'],
    ['javaw.exe', 'javaw KnotClient'],
    ['java.exe', 'java C:/Test Bed/server.jar --gameDir'],
    ['node.exe', null],
    ['node.exe', 'node C:/idle/join.js']
  ].map(([Name, CommandLine], i) => ({ Name, CommandLine, ProcessId: i + 1 }))
  const calls = []
  const g = guardFor(ps => {
    // Remove both real cmdlet names before running any PowerShell.
    const query = ps.replace('Get-CimInstance', 'Read-Fixture').replace('Get-NetTCPConnection', 'Read-Connection')
    assert.doesNotMatch(query, /Get-CimInstance|Get-NetTCPConnection/i)
    const script = `
      $script:queries = @()
      function Read-Fixture { ConvertFrom-Json '${JSON.stringify(rows)}' | ForEach-Object { $_ } | Select-Object *,@{n='CreationDate';e={Get-Date}} }
      function Read-Connection($OwningProcess, $State, $ErrorAction) {
        $script:queries += $OwningProcess
        if ($State -eq 'Established' -and $OwningProcess -ne 12) { 1 }
      }
      $result = ${query}
      @{ queries=$script:queries; result=$result } | ConvertTo-Json -Compress`
    const output = require('node:child_process').execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true })
    const { queries, result } = JSON.parse(output)
    calls.push(queries)
    return { status: 0, stdout: result }
  })
  const bedDir = 'C:/test bed'
  const full = g.classify(g.listProcesses(), { bedDir })
  assert.deepEqual(Array.from(full.reasons), [
    'live bot playing (join.js pid 3)', 'live bot playing (join.js pid 4)',
    'live bot playing (join.js pid 5)', 'live bot playing (join.js pid 6)',
    'live bot playing (join.js pid 8)', 'Minecraft client running (pid 9)'
  ])
  assert.deepEqual(g.worldUp({ bedDir }), full)
  // Prefix siblings are queried and classified as live.
  assert.deepEqual(calls, [[1, 2, 3, 4, 5, 6, 7, 8, 12], [3, 4, 5, 6, 7, 8, 12]])
})
