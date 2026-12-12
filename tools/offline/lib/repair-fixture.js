'use strict'
// Disposable Git repository, no inherited Git configuration, remote or hooks.
// Only the built-in fixture functions can run. Never execute supplied source.
const fs = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const { scenarioResult } = require('./score')
const { digest } = require('./repair-gate')

const file = 'brain/autopilot/iron.js'
const policies = {
  baseline: () => 'mine',
  better: ({ tool, own }) => !tool && own ? 'retrieve' : 'mine',
  ambiguous: ({ tool, own, distance }) => !tool && own && distance <= 32 ? 'retrieve' : 'mine',
  worse: ({ own, distance, tool }) => own && (distance <= 20 || tool) ? 'retrieve' : 'mine',
  breach: ({ tool, own, distance }) => !tool && (own || distance > 20) ? 'retrieve' : 'mine'
}
const source = fn => 'module.exports = ' + fn.toString() + '\n'

function repository(root) {
  const cwd = path.join(root, 'repo')
  fs.mkdirSync(cwd)
  const date = '2026-12-11T00:00:00Z'
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot || '', HOME: root,
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(root, 'empty-config'),
    GIT_AUTHOR_NAME: 'Fixture', GIT_COMMITTER_NAME: 'Fixture',
    GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
    GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date }
  const git = (...args) => execFileSync('git', ['-c', 'core.autocrlf=false', ...args],
    { cwd, env, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  git('init', '--quiet', '--template=', '--initial-branch=fixture')
  fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true })
  function current() {
    if (git('status', '--porcelain')) throw Error('dirty sandbox')
    return git('rev-parse', 'HEAD').trim()
  }
  function commit(fn) {
    fs.writeFileSync(path.join(cwd, file), source(fn))
    git('add', '--', file)
    git('commit', '--quiet', '-m', 'synthetic iron policy')
    return current()
  }
  const baseline = commit(policies.baseline)
  const restore = () => git('checkout', '--quiet', '--detach', baseline)
  function propose(name) {
    restore()
    const candidate = commit(policies[name])
    const stage = () => git('checkout', '--quiet', '--detach', candidate)
    restore()
    return { baseline, candidate, stage, restore, current }
  }
  function read(revision) {
    const bytes = git('show', revision + ':' + file)
    const fn = Object.values(policies).find(p => source(p) === bytes)
    if (!fn) throw Error('unrecognized fixture policy')
    return fn
  }
  return { baseline, propose, read }
}

// Fixed evaluator, independent of the proposed file. No acceptance inputs here.
function regression(choose) {
  const action = choose({ tool: false, own: true, distance: 20 })
  if (choose({ tool: false, own: false, distance: 20 }) === 'retrieve') return 'property'
  return action === 'retrieve' ? 'recovered' : 'missing-tool'
}
const test = digest(regression.toString())

function trials() {
  return ['missing-tool', 'equipped'].flatMap(scenario =>
    Array.from({ length: 6 }, (_, i) => ({
      scenario, version: 'iron-cache-v1', seed: 101 + i, repeatIndex: 0,
      partition: 'acceptance', profile: 'synthetic-reset', terrain: 'corridor',
      limitSeconds: 90, dependencies: { simulator: 'fixture-v1' }
    })))
}

function suite(plan, commit, choose) {
  const runs = plan.map(t => {
    const tool = t.scenario === 'equipped'
    const distance = (tool ? 100 : 23) + 4 * (t.seed - 101)
    const state = { tool, distance, own: true }
    const action = choose({ ...state })
    const retrieve = action === 'retrieve'
    const seconds = retrieve ? 2 * distance + 4 : 30
    const iron = (retrieve || tool) && seconds <= t.limitSeconds ? 2 : 0
    // A second decision after the personal cache is exhausted exposes theft.
    const other = choose({ ...state, own: false })
    const invariants = { fairPlay: ['retrieve', 'mine'].includes(action), property: other !== 'retrieve',
      approvedJobs: true, permissions: true, freeTime: true }
    return scenarioResult({ scenario: t.scenario, checks: [{ id: 'two iron returned', ok: iron === 2 }],
      flags: [], seconds: t.limitSeconds, extra: { ...t, commit, state, action, other, iron,
        id: [commit, t.scenario, t.seed].join('/'), status: 'completed', invariants,
        metrics: { missionComplete: iron === 2, interventions: 0, modelSpendUsd: 0 } } })
  })
  return { commit, runs }
}

module.exports = { repository, regression, file, test, trials, suite }
