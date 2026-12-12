// Fixtures for the project graph (issue #456): a made-up world the graph's probe reads, a fake clock, and a runtime built with every dependency injected. Nothing here touches a bot, a server,
// a network, a model or live state; every file goes to a temp folder. All numbers are invented.
'use strict'
const fs = require('fs'), os = require('os'), path = require('path')
const P = require('../brain/autopilot/project')
const T = require('../brain/autopilot/projecttemplates')
const makeProjects = require('../brain/autopilot/projects')

const HOUR = 3600000, MIN = 60000
const tmp = (p = 'project-') => fs.mkdtempSync(path.join(os.tmpdir(), p))
const clock = (t0 = Date.UTC(2026, 11, 12, 8, 0, 0)) => { const c = { t: t0, now: () => c.t, adv: (ms) => { c.t += ms; return c.t } }; return c }

// a world the probe reads: what the bag holds, which structures stand (and how far), what has been produced, approvals a human wrote, roadmap items the records prove
function world(o = {}) {
  return {
    bag: { ...(o.bag || {}) }, structures: {}, outputs: {}, facts: {}, approvals: {}, roadmap: {}, outcome: { builds: {} }, difficulty: o.difficulty || 'normal',
    pursue: new Set(o.pursue || ['coal', 'raw_iron']), pos: o.pos || { x: 0, y: 64, z: 0 }, src: {},
  }
}
// the pure probe over a world (project.evaluate)
const probeOf = (w) => ({
  count: (i) => w.bag[i] || 0, roadmap: (id) => w.roadmap[id] || 'unmeasured', structure: (id) => w.structures[id] || null,
  facility: (id) => ({ structure: w.structures[id] || null, liveMs: (w.live || {})[id] || 0, got: w.outputs[id] === undefined ? null : w.outputs[id], facts: w.facts[id] || {} }),
  approval: (key) => w.approvals[key] || 'unknown',
})
// a graph with the given templates added
function graphOf(names, opt = {}) {
  let g = P.blankGraph()
  for (const n of names) { const r = P.addProject(g, T.make(n, opt[n] || opt), 1000); if (!r.ok) throw new Error(n + ': ' + r.why); g = r.graph }
  return g
}
// plan a graph with the planner of the runtime's shape: pursue-able items come from pursue, wood and stone from their steps, smelt where the node says so, everything else nowhere
function plannerOf(sources) {
  const calls = []
  const fn = (n, facts) => {
    calls.push(n.id)
    if (n.kind === 'build' || n.kind === 'facility') return { via: 'build', site: n.site, assumes: { ['site:' + n.id]: facts['site:' + n.id] } }
    const key = 'src:' + n.done.item, v = facts[key]
    return { via: v === 'pursue' ? 'pursue' : v === 'smelt' ? 'smelt' : String(v).startsWith('step:') ? 'step' : 'none', step: String(v).startsWith('step:') ? v.slice(5) : null, assumes: { [key]: v } }
  }
  fn.calls = calls
  return fn
}
const factsOf = (g, src) => { const f = {}; for (const n of Object.values(g.nodes)) { if (n.done.k === 'stock') f['src:' + n.done.item] = src(n.done.item, n); if (n.site || n.kind === 'build' || n.kind === 'facility') f['site:' + n.id] = n.site ? n.site.pos.join(',') : null } return f }
const defaultSrc = (item, n) => (n.via === 'smelt' ? 'smelt' : ['coal', 'raw_iron'].includes(item) ? 'pursue' : item === 'sand' ? 'step:gather-sand' : item === 'oak_planks' ? 'step:wood' : item === 'cobblestone' ? 'step:stone' : item === 'torch' ? 'step:torches' : 'none')

// a runtime with every dependency injected; `restart()` builds a new one over the same folder, as a process restart would
function rig(o = {}) {
  const dir = o.dir || tmp(), c = o.clock || clock(), w = o.world || world(o)
  const notes = []
  const G = { note: (m) => notes.push(m) }
  const bot = { entity: { position: { ...w.pos } } }
  const S = { bot, count: (i) => w.bag[i] || 0 }
  const api = { statePath: (f) => path.join(dir, f), now: c.now }
  const r = { dir, c, w, notes, bot, S, G, api, mode: o.mode || 'on', deps: null, X: null, reads: { roadmap: 0, structure: 0 } }
  r.deps = {
    now: c.now, mode: () => r.mode, identity: () => ({ world: 'proj-world', player: 'ozogo444' }),
    structure: (id) => { r.reads.structure++; if (w.throwStructure) throw new Error('boom'); return w.structures[id] || null },
    output: (id) => w.outputs[id] || 0, facts: (id) => w.facts[id] || {}, approvals: () => w.approvals,
    roadmap: () => { r.reads.roadmap++; return w.roadmap }, env: () => ({ difficulty: w.difficulty }), outcome: () => w.outcome,
    supports: (i) => w.pursue.has(i), sources: (item, n) => (w.src[item] !== undefined ? w.src[item] : defaultSrc(item, n)), ...(o.deps || {}),
  }
  r.make = () => makeProjects(G, S, {}, api, () => {}, r.deps)
  r.X = r.make()
  r.restart = () => { r.X = r.make(); return r.X }
  // the bot lives `ms` of fake time, calling the runtime once a second (the picker's rhythm), `n` times at most
  r.live = (ms, stepMs = 5000) => { for (let t = 0; t < ms; t += stepMs) { c.adv(stepMs); r.X.tick() } return r.X.status() }
  r.file = () => path.join(dir, 'autopilot-projects.json')
  r.saved = () => JSON.parse(fs.readFileSync(r.file(), 'utf8'))
  return r
}
const states = (st) => Object.fromEntries(Object.entries(st.nodes).map(([k, v]) => [k, v.state]))
module.exports = { HOUR, MIN, tmp, clock, world, probeOf, graphOf, plannerOf, factsOf, defaultSrc, rig, states, P, T }
