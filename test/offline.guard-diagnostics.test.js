'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const vm = require('node:vm')
const src = fs.readFileSync(require.resolve('../tools/offline/lib/guard'), 'utf8')

function check(result, platform = 'win32') {
  const mod = { exports: {} }
  const spawnSync = (exe, args, opts) => {
    assert.equal(opts.timeout, platform === 'win32' ? 60000 : 20000)
    return result
  }
  vm.runInNewContext(src, { module: mod, process: { env: {}, platform, hrtime: process.hrtime },
    require: name => name === 'child_process' ? { spawnSync } : require(name) })
  return mod.exports.worldUp({})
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
