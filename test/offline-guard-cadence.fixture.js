'use strict'
// Execute only the sampling and periodic-check fragments. No runner imports,
// sockets, real clocks, child processes or access to a run directory.
const fs = require('node:fs')
const vm = require('node:vm')
const source = fs.readFileSync(require.resolve('../tools/offline/lib/runner'), 'utf8')
function fragment(from, until) {
  const start = source.indexOf(from)
  const end = source.indexOf(until, start)
  if (start < 0 || end < 0) throw Error('runner fixture needs review: ' + from)
  return source.slice(start, end)
}
const sample = fragment('async function sampleOnce', 'async function waitLoaded')
const measure = fragment('function measuredWorldUp', 'async function runScenario')
// The runner's sample catch swallows every error but a closed socket. In the
// real runner every name the loop uses is bound; here an unbound one (a name
// the runner started using that the context below lacks) would be swallowed
// too, turning every sample into a silent null row and failing far away at a
// timing assertion. Rethrow ReferenceError so the fixture fails at the name.
const sampleCatch = 'catch (e) { if (/closed/.test(e.message)) throw e }'
const rawLoop = fragment('let seconds', 'const probes = {}')
if (!rawLoop.includes(sampleCatch)) throw Error('runner fixture needs review: sample error handler moved')
const loop = rawLoop.replace(sampleCatch, "catch (e) { if (e?.name === 'ReferenceError' || /closed/.test(e.message)) throw e }")

// Proposal for one outstanding sample. Keep the ordinary post-sample
// check. Both paths use the same last start and strict due predicate.
async function watchedSample(read, clock, last, check, period) {
  let timer, stopped = false
  const stop = new Promise((resolve, reject) => {
    function arm() {
      timer = clock.schedule(() => {
        const now = clock.now()
        if (now - last() > period) {
          try {
            if (check(now).up) { stopped = true; resolve(null); return }
          } catch (err) { stopped = true; reject(err); return }
        }
        arm()
      }, Math.max(0, last() + period + 1 - clock.now()))
    }
    arm()
  })
  try {
    return await Promise.race([read(() => stopped), stop])
  } finally { clock.cancel(timer) }
}

// Timers execute in deadline order after promise continuations drain.
// Jumping now directly models time in which no callback can run.
function virtualClock() {
  let now = 0
  const queue = new Set()
  return {
    now: () => now,
    block(ms) { now += ms },
    schedule(fn, ms) {
      const timer = { at: now + ms, fn }
      queue.add(timer)
      return timer
    },
    cancel(timer) { queue.delete(timer) },
    async drain() {
      for (let i = 0; i < 500; i++) {
        await new Promise(resolve => setImmediate(resolve))
        if (!queue.size) return
        const next = [...queue].sort((a, b) => a.at - b.at)[0]
        queue.delete(next)
        now = Math.max(now, next.at)
        next.fn()
      }
      throw Error('fixture did not settle')
    }
  }
}

async function replay({ delay = 0, block = false, watch = false, cost = 300, second = 'clear', diagnostic = true, tickCost = 0 } = {}) {
  const clock = virtualClock()
  const checks = [], commands = [], samples = []
  const sleep = ms => new Promise(resolve => clock.schedule(resolve, ms))
  let positions = 0
  const rc = {
    async cmd(command) {
      commands.push(command)
      // Twelfth sample, after eleven ordinary three-second iterations.
      if (command.endsWith(' Pos') && ++positions === 12) {
        if (block) clock.block(delay)
        else if (delay) await sleep(delay)
      }
      return command.endsWith(' Pos') ? '[1,2,3]' : '1'
    }
  }
  const G = {
    worldUp() {
      clock.block(cost)
      const result = checks.length === 1 ? second : 'clear'
      if (result === 'exception') throw Error('synthetic failure')
      return { up: result === 'up' }
    }
  }
  const base = diagnostic ? { guardChecks: checks } : {}
  const context = {
    recorder: diagnostic ? { start: period => require('../tools/offline/lib/play-timing').start(
      period, context.process.hrtime.bigint, clock.schedule, clock.cancel) } : null,
    Date: clock, process: { hrtime: { bigint: () => BigInt(clock.now()) * 1000000n } },
    G, base, worldUp: G.worldUp, guardMs: 30000, bedDir: null, o: {},
    BSc: { parseNums: JSON.parse, parseInventory: () => ({}) },
    // runScenario's scenario. Ordinary scenarios have no parseBag (C1 does), so sampleOnce keeps BSc.parseInventory.
    sc: { name: 'fixture' },
    t0: 0, end: 66000, field: null, trial: null, camp: null, after: [],
    A: [{ id: 'a', username: 'fixture' }], samplesBy: { a: samples },
    sup: { tick: () => { clock.block(tickCost); return [] }, allGone: () => false }, sleep, rc, watchedSample
  }
  // Only the candidate wraps the sample await. Keep exceptions outside
  // the runner's sample error handler so a failed guard cannot be swallowed.
  const candidate = `
    let row = await watchedSample(
      stopped => sampleOnce({ cmd: async command => {
        if (stopped()) throw Error('stopped')
        return rc.cmd(command)
      } }, a.username), Date, () => lastGuard,
      now => {
        lastGuard = now
        const w = measuredWorldUp(bedDir, base.guardChecks, now)
        if (w.up) aborted = 'live activity detected'
        return w
      }, guardMs)
    if (aborted) break play
  `
  const original = fragment('const sample = timing?.sample(rc)', 'samplesBy[a.id].push')
  if (!rawLoop.includes(original)) throw Error('sample moved outside play loop')
  // The candidate replaces the whole sample block, error handler included.
  const body = watch ? rawLoop.replace(original, candidate).replace('while (Date.now() < end)', 'play: while (Date.now() < end)') : loop
  const run = vm.runInNewContext(`(async () => {
    "use strict"
    ${sample}
    ${measure}
    let aborted = null
    ${body}
    return { aborted, finished: Date.now() }
  })`, context)
  const result = run().catch(error => ({ error: error.message, unbound: error?.name === 'ReferenceError', finished: clock.now() }))
  await clock.drain()
  const { unbound, ...outcome } = await result
  if (unbound) throw Error('runner fixture needs review: the replayed runner code uses a name the fixture context lacks: ' + outcome.error)
  return { ...outcome, checks, commands, samples, timing: base.playTiming }
}
module.exports = { replay }
