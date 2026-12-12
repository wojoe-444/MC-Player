'use strict'
const assert = require('node:assert/strict')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const { courses, sealExit } = require('./lib/detour-courses')
const { smoke, stage } = require('./lib/experience-route')
const { resolveCommit } = require('./lib/code')

async function dryRun(course) {
  const commands = []
  const cmd = async line => {
    commands.push(line)
    return line.endsWith('replace minecraft:air') ? 'Successfully filled 236 block(s)' : 'Test passed'
  }
  await stage(cmd, true, true, course)
  const training = commands.splice(0)
  for (const arm of ['retained', 'reset']) {
    await stage(cmd, false, true, course)
    if (course.seal) await sealExit(cmd, course)
  }
  const retained = commands.splice(0, commands.length / 2)
  assert.deepEqual(retained, commands)
  return { course, training: training.filter(s => s.startsWith('fill ')), bothForks: commands }
}

async function main(args) {
  const execute = args.length === 1 && args[0] === '--run-development'
  if (!execute && !(args.length === 1 && args[0] === '--dry-run')) throw Error('use --dry-run or --run-development')
  const seconds = 2400
  const deadline = performance.now() + seconds * 1000
  const repo = path.resolve(__dirname, '../..')
  const ref = resolveCommit(repo, 'HEAD')
  if (execute) assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: repo, encoding: 'utf8' }).trim(), '', 'run committed code in a clean checkout')
  console.log(JSON.stringify({ mode: args[0], ref, seconds, guidance: 'training survey only', plans: await Promise.all(courses.map(dryRun)) }, null, 2))
  if (!execute) return
  const results = {}
  try {
    for (const course of courses) {
      assert.ok(performance.now() < deadline, 'development budget exhausted')
      results[course.id] = await smoke({ detour: true, ref, deadline, course, modules: process.env.NODE_PATH })
    }
  } finally {
    for (const c of courses) results[c.id] ||= { skipped: 'interrupted or not run' }
    const [north, south, sealed] = courses.map(c => results[c.id].comparison?.finding)
    const bothRevisits = north === 'verified-arrival' && south === 'verified-arrival'
    console.log(JSON.stringify({ results, bothRevisits, staleCost: sealed === 'stale-travel-cost' }, null, 2))
  }
}

if (require.main === module) main(process.argv.slice(2)).catch(e => { console.error(e); process.exitCode = 1 })
module.exports = { dryRun }
