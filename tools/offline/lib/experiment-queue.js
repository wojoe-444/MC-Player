'use strict'
const fs = require('fs')
const path = require('path')
const os = require('os')
const { randomUUID } = require('crypto')
const { acquire } = require('./campaign-lock')
const G = require('./guard')
const St = require('./store')
const { scenarios } = require('../scenarios')
const { DEV } = require('../worlds')

function select({ commit, scenario, world }) {
  const sc = scenarios.find(s => s.name === scenario)
  const w = DEV.find(w => w.id === world)
  if (typeof commit !== 'string' || !/^[0-9a-f]{40}$/.test(commit) || !sc || !w) throw Error('expected full commit SHA, standard scenario and dev world')
  return { sc, world: w, commit }
}

function capacity(dir, width, { memory = os.freemem, disk = G.freeDiskMb, cpu = os.availableParallelism } = {}) {
  const mb = memory() / 1048576, free = disk(dir), cores = cpu()
  if (!Number.isFinite(cores) || cores < 2 * width + 1) return 'insufficient CPU capacity'
  if (!Number.isFinite(mb) || mb < width * G.MIN_FREE_MB) return 'insufficient free RAM'
  if (!Number.isFinite(free) || free < width * Math.max(5000, G.MIN_DISK_MB)) return 'insufficient free disk'
}

// The production adapter has width one. Two lanes are for synthetic qualification only.
function queue(root) {
  const dir = path.join(root, 'experiments')
  const file = path.join(dir, 'queue.json')
  const paused = path.join(dir, 'paused')
  function read() {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')) }
    catch (e) { if (e.code === 'ENOENT') return []; throw e }
  }
  function change(fn) {
    const lock = acquire(path.join(dir, 'state.lock'), { waitMs: 2000 })
    if (!lock.ok) throw Error('queue state busy')
    try {
      const jobs = read()
      const result = fn(jobs)
      const tmp = file + '.' + randomUUID()
      fs.writeFileSync(tmp, JSON.stringify(jobs, null, 2), { flag: 'wx', flush: true })
      fs.renameSync(tmp, file)
      return result
    } finally { lock.release() }
  }
  function add(commit, scenario, world) {
    select({ commit, scenario, world })
    return change(jobs => {
      if (jobs.filter(j => j.state === 'pending').length >= 64) throw Error('queue full')
      const job = { id: randomUUID(), commit, scenario, world, queued: Date.now(), state: 'pending' }
      jobs.push(job)
      return job
    })
  }
  function acknowledge(id) {
    return change(jobs => {
      const job = jobs.find(j => j.id === id && j.state === 'interrupted')
      if (!job) throw Error('expected interrupted job ID')
      job.state = 'abandoned'
      return job
    })
  }
  function pause() { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(paused, 'paused') }
  function resume() { fs.rmSync(paused, { force: true }) }

  async function drain(adapter, limit = 1, signal) {
    const { width = 1, run, probes = {} } = adapter
    if (![1, 2].includes(width) || !Number.isInteger(limit) || limit < 1 || limit > 8) throw Error('invalid queue bounds')
    const owner = acquire(path.join(dir, 'drain.lock'))
    if (!owner.ok) return { blocked: 'another drain active' }
    let count = 0
    try {
      // No live drain can own a running record now. Never replay uncertain work.
      if (read().some(j => j.state === 'running')) change(jobs => {
        for (const j of jobs) if (j.state === 'running') Object.assign(j, { state: 'interrupted', ended: Date.now() })
      })
      if (read().some(j => j.state === 'interrupted')) return { blocked: 'inspect interrupted jobs before acknowledgement' }
      const approved = read().filter(j => j.state === 'pending').slice(0, limit)
      while (count < approved.length) {
        const batch = approved.slice(count, count + width)
        const release = St.lock(root)
        if (!release) return { count, blocked: 'bed busy' }
        const lanes = []
        try {
          for (const [i, job] of batch.entries()) {
            select(job)
            const ports = i ? { game: 25632, rcon: 25633 } : { ...G.PORTS }
            const base = path.join(dir, 'lane-' + i)
            const unlock = St.lock(base)
            if (!unlock) return { count, blocked: 'lane busy' }
            lanes.push({ job, ports, base, unlock })
          }
          let reason
          function stop() {
            if (!reason) {
              if (signal?.aborted || fs.existsSync(paused) || !owner.held()) reason = 'drain stopped'
              else reason = capacity(dir, lanes.length, probes)
            }
            return reason
          }
          function guard() {
            if (!stop()) {
              const list = (probes.list || G.listProcesses)()
              const norm = s => String(s).replace(/\\/g, '/').toLowerCase()
              // Exempt only current workers. A previous crash may have left a
              // bot or JVM behind even when neither port is listening yet.
              const others = list?.filter(p => !lanes.some(l => l.bedDir && norm(p.cmd).includes(norm(l.bedDir + path.sep))))
              if (!others) reason = 'process list unavailable'
              else if (others.some(p => norm(p.cmd).includes(norm(dir + path.sep)))) reason = 'previous experiment process present'
              else {
                const w = G.classify(others)
                if (w.up) reason = w.reasons.join(', ')
              }
            }
            return reason ? { up: true, reasons: [reason] } : { up: false, reasons: [] }
          }
          if (stop()) return { count, blocked: reason }
          for (const lane of lanes) for (const port of Object.values(lane.ports)) {
            if (!await (probes.free || G.portFree)(port)) return { count, blocked: 'port busy ' + port }
          }
          if (guard().up) return { count, blocked: reason }
          for (const lane of lanes) lane.bedDir = fs.mkdtempSync(path.join(lane.base, 'run-'))
          change(jobs => {
            for (const { job, bedDir, ports } of lanes) Object.assign(jobs.find(j => j.id === job.id),
              { state: 'running', started: Date.now(), bedDir, ports, pid: process.pid })
          })
          // Even a failed state write must not release the bed under a sibling.
          const results = await Promise.allSettled(lanes.map(async lane => {
            let result
            try {
              result = await run({ ...select(lane.job), bedDir: lane.bedDir, ports: lane.ports, guard, stop })
            } catch (e) { result = { error: e.message || String(e) } }
            const state = result.aborted ? 'aborted' : result.error ? 'failed' : 'finished'
            if (state !== 'finished') reason ||= result.aborted || result.error
            change(jobs => Object.assign(jobs.find(j => j.id === lane.job.id), {
              state, ended: Date.now(), runId: result.id, outcome: result.outcome, reason: result.aborted || result.error
            }))
          }))
          const failure = results.find(r => r.status === 'rejected')
          if (failure) throw failure.reason
          count += lanes.length
          if (stop()) return { count, blocked: reason }
        } finally {
          for (const lane of lanes) lane.unlock()
          release()
        }
      }
      return { count }
    } finally { owner.release() }
  }
  return { add, read, pause, resume, acknowledge, drain }
}

module.exports = { queue, select, capacity }
