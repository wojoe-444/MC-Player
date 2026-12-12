// Synthetic fixtures for the Missions page (issue #459): two invented agents in a temp folder, no server, no Minecraft, no network, no live data.
//   ozo   a live agent in the middle of an iron expedition, with a map, routes, beliefs, promises, a held step, a failed chain and a restart
//   smeo  an agent that went quiet three days ago: an old checkpoint, a corrupt world map, no trace and no experience memory (everything it shows must say "last known" or "unknown")
// Nothing here is read from a real bot folder. The strings that must NEVER reach the page (chat, a token, a private promise, a told fact) are exported as LEAKS so tests can search for them.
'use strict'
const fs = require('fs')
const path = require('path')

const MIN = 60e3, HOUR = 3600e3, DAY = 24 * HOUR
const LEAKS = ['PRIVATE-PROMISE-TEXT', 'PRIVATE-TOLD-FACT', 'sk-test-0123456789abcdef0123', 'whisper-from-walter-secret', 'C:\\Users\\walte\\secret', 'agent.private@example.com', 'MODEL-REASONING-TEXT']

const J = (f, o) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, typeof o === 'string' ? o : JSON.stringify(o)) }
const iso = (t) => new Date(t).toISOString()

function mission(now, id, kind, parent, done, extra = {}) {
  return Object.assign({
    v: 1, id, kind, title: extra.title || kind, motivation: '', bot: null, world: 'w-fixture', home: [100, 64, 100], parent, status: 'active', phase: 'work', done, workDone: null, latched: false,
    steps: [], allies: [], reserve: {}, budget: {}, spent: {}, deadline: null, created: now - 50 * MIN, updated: now - 20e3, progress: null, resume: null, ep: null, why: '', pausedBy: null,
  }, extra)
}

function ozoState(dir, now) {
  const st = path.join(dir, 'brain', 'state')
  J(path.join(st, 'views', 'latest.json'), { at: iso(now - 20e3), bot: 'OzoGo444', step: 'iron', hp: 18, food: 17, time: 6000, sleeping: false, me: [182.4, 38, 91.6] })
  // ---- the mission: iron expedition with prerequisites; a shipment on the root (the way #446 stores it)
  const root = mission(now, 'm-iron-1', 'iron-expedition', null, { k: 'delivered', gte: 16 }, {
    title: 'Iron expedition', motivation: 'Iron for the next tools and armor (16 units), then back home.', ep: 'ep-iron-1', steps: ['iron'], allies: ['smelt', 'torches'], reserve: { torch: 12 },
    budget: { ms: 3 * HOUR, runs: 60, interrupts: 12, fails: 3, noProgress: 6, wallMs: 6 * HOUR }, spent: { ms: 41 * MIN, runs: 9, interrupts: 3, deaths: 0, displaced: 1, fails: 1 },
    deadline: now + 5 * HOUR + 10 * MIN, phase: 'return', trip: { stage: 'return', baseline: 2, cargo: 3, delivered: 5, at: now - 4 * MIN }, resume: { step: 'iron', phase: 'return', pos: [182, 38, 91], dim: 'overworld', at: now - 30e3 },
  })
  const kids = [
    mission(now, 'm-tools', 'tools', 'm-iron-1', { k: 'tier', tool: 'pickaxe', gte: 2 }, { title: 'A stone pickaxe', status: 'done', phase: 'done', steps: ['stone-tools'] }),
    mission(now, 'm-torch', 'torch-stock', 'm-iron-1', { k: 'count', items: ['torch'], gte: 12 }, { title: '12 torches', steps: ['torches'], phase: 'prepare', why: 'torches were used in the shaft' }),
    mission(now, 'm-food', 'food-stock', 'm-iron-1', { k: 'food', gte: 6 }, { title: 'Food in the bag', steps: ['food'], status: 'done', phase: 'done' }),
  ]
  J(path.join(st, 'autopilot-missions.json'), { v: 1, bot: 'OzoGo444', world: 'w-fixture', home: [100, 64, 100], pid: 4242, savedAt: now - 25e3, missions: [root, ...kids],
    history: [{ id: 'm-iron-0', kind: 'iron-expedition', status: 'abandoned', why: 'ran out of time budget (active 3 h)', at: now - 9 * HOUR }, { id: 'm-wood-0', kind: 'wood', status: 'done', why: 'verified', at: now - 11 * HOUR }], backoff: { 'iron-expedition': now - HOUR } })
  // ---- retry: one live hold, one that already expired (must not be shown)
  J(path.join(st, 'autopilot-retry.json'), { v: 1, keys: [
    { step: 'storage', cls: 'unavailable', code: 'no-room', why: 'chest is full', watch: ['free slots', 'new chest'], deps: ['inv'], fp: 'x', fails: 2, episodes: 1, reopens: 0, since: now - 40 * MIN, at: now - 12 * MIN, blocked: true, until: now + 3 * MIN, reason: 'storage failed twice at the same state: chest is full' },
    { step: 'fish', cls: 'soft', code: 'timeout', why: 'time box', watch: [], deps: ['route'], fp: 'y', fails: 1, episodes: 1, reopens: 0, since: now - 2 * HOUR, at: now - 2 * HOUR, blocked: true, until: now - HOUR, reason: 'time box' },
  ], explores: [], streaks: {} })
  // ---- trace: five chains of one expedition, in the contract's record format
  const L = []
  const rec = (ev, cid, dt, f) => L.push({ v: 1, ev, cid, at: iso(now - dt), ep: cid.startsWith('ep-') ? undefined : 'ep-iron-1', bot: 'OzoGo444', ...f })
  L.push({ v: 1, ev: 'episode', cid: 'ep-iron-1', at: iso(now - 50 * MIN), phase: 'start', name: 'iron-expedition', goal: 'iron-tools', bot: 'OzoGo444' })
  // 1: failed descent; three candidates, one excluded, a forecast, a verified failure
  rec('observation', 'c-a1-1', 46 * MIN, { source: 'senses', facts: { pos: [102, 64, 98], hp: 20, held: 'stone_pickaxe', chat: 'whisper-from-walter-secret', token: 'sk-test-0123456789abcdef0123' } })
  rec('goal', 'c-a1-1', 46 * MIN, { goal: 'iron-tools', kind: 'mission' })
  rec('candidate', 'c-a1-1', 46 * MIN, { cand: 'k1', action: 'iron' }); rec('candidate', 'c-a1-1', 46 * MIN, { cand: 'k2', action: 'torches' }); rec('candidate', 'c-a1-1', 46 * MIN, { cand: 'k3', action: 'storage' })
  rec('exclusion', 'c-a1-1', 46 * MIN, { cand: 'k3', rule: 'mission-reserve', why: 'storage would spend the torch reserve' })
  rec('forecast', 'c-a1-1', 46 * MIN, { cand: 'k1', p: 0.7, basis: 'static', cost: { ms: 90000 }, gain: { raw_iron: 3 } }); rec('forecast', 'c-a1-1', 46 * MIN, { cand: 'k2', p: 0.9, basis: 'static', cost: { ms: 20000 } })
  rec('selection', 'c-a1-1', 46 * MIN, { chosen: 'k1', of: 3, basis: 'mission-step', margin: 0.2 })
  rec('decision', 'c-a1-1', 46 * MIN, { by: 'autopilot', action: 'iron', goal: 'iron-tools', planner: 'deterministic', why: 'the mission needs iron', thinking: 'MODEL-REASONING-TEXT' })
  rec('skill', 'c-a1-1', 46 * MIN, { skill: 'mine-iron', skillV: 2, expect: { gain: { raw_iron: 3 } } })
  rec('outcome', 'c-a1-1', 41 * MIN, { status: 'failure', verified: 'checked', ms: 300000, why: 'ladder collided with a torch at y49', evidence: { gain: { raw_iron: 0 }, y: 49 }, action: 'iron' })
  // 2: torches (success)
  rec('observation', 'c-a2-2', 40 * MIN, { source: 'senses', facts: { pos: [102, 64, 98], torches: 2 } })
  rec('decision', 'c-a2-2', 40 * MIN, { by: 'autopilot', action: 'torches', goal: 'iron-tools', planner: 'deterministic', why: 'torch reserve is short; see C:\\Users\\walte\\secret\\notes or agent.private@example.com' })
  rec('outcome', 'c-a2-2', 36 * MIN, { status: 'success', verified: 'checked', ms: 240000, evidence: { torches: 14 }, action: 'torches' })
  // 3: iron again, found ore (success, verified)
  rec('observation', 'c-a3-3', 34 * MIN, { source: 'senses', facts: { pos: [150, 60, 90], hp: 20, light: 9 } })
  rec('decision', 'c-a3-3', 34 * MIN, { by: 'autopilot', action: 'iron', goal: 'iron-tools', planner: 'deterministic', why: 'retry after the torch fix' })
  rec('skill', 'c-a3-3', 34 * MIN, { skill: 'mine-iron', skillV: 2, expect: { gain: { raw_iron: 3 } } })
  rec('outcome', 'c-a3-3', 22 * MIN, { status: 'success', verified: 'checked', ms: 720000, evidence: { gain: { raw_iron: 3 } }, action: 'iron' })
  // 4: interrupted by a restart, 5 resumes it and has not finished
  rec('observation', 'c-a4-4', 14 * MIN, { source: 'senses', facts: { pos: [182, 38, 91], hp: 19 } })
  rec('decision', 'c-a4-4', 14 * MIN, { by: 'autopilot', action: 'iron', goal: 'iron-tools', planner: 'deterministic', why: 'second shipment' })
  rec('interruption', 'c-a4-4', 9 * MIN, { reason: 'restart', by: 'runlog', resumable: true, why: 'process restarted', action: 'iron' })
  rec('observation', 'c-a5-5', 8 * MIN, { source: 'senses', facts: { pos: [182, 38, 91], hp: 19 } })
  rec('decision', 'c-a5-5', 8 * MIN, { by: 'autopilot', action: 'iron', goal: 'iron-tools', planner: 'deterministic', why: 'resume the shipment', resumes: 'c-a4-4' })
  J(path.join(st, 'runlog', 'trace.jsonl'), L.map(r => JSON.stringify(r)).join('\n') + '\n{"torn')
  // ---- the world map (#448): places, walked legs, a hazard, resource cells
  const t = (m) => now - m * MIN
  const cells = {}
  for (const [i, [x, y, z]] of [[180, 38, 90], [181, 38, 90], [181, 39, 92], [183, 37, 91], [60, 70, 20]].entries()) cells[`overworld|${x}|${y}|${z}`] = { k: i < 4 ? 'iron_ore' : 'coal_ore', r: i < 4 ? 'iron' : 'coal', c: 'ore', s: 'sight', t0: t(300), t: t(i < 4 ? 30 : 5000), cf: 0.9, st: 'p', n: 2 }
  J(path.join(st, 'memory', 'world', 'w-fixture-aaaaaaaaaa', 'ozogo444-bbbbbbbbbb.json'), { v: 1, kind: 'world-memory', world: { id: 'w-fixture' }, player: 'OzoGo444', created: t(9000), updated: t(2),
    places: { home: { x: 100, y: 64, z: 100, dim: 'overworld', kind: 'home', s: 'told', t: t(9000), cf: 0.6 }, 'iron-east': { x: 182, y: 38, z: 91, dim: 'overworld', kind: 'site', s: 'sight', t: t(30), cf: 0.9 }, 'coal-hill': { x: 60, y: 70, z: 20, dim: 'overworld', kind: 'site', s: 'sight', t: t(5000), cf: 0.9 } },
    legs: [{ dim: 'overworld', a: [100, 64, 100], b: [182, 38, 91], n: 6, ok: 6, secs: 330, min: 50, max: 60, dist: 96, t: t(15) }, { dim: 'overworld', a: [100, 64, 100], b: [60, 70, 20], n: 2, ok: 1, secs: 140, min: 60, max: 80, dist: 90, t: t(43200) }],
    hazards: { 'overworld|lava|1': { h: 'lava', dim: 'overworld', x: 178, y: 36, z: 94, t0: t(100), t: t(40), s: 'sight', cf: 0.9, n: 2 }, 'overworld|mob:creeper|2': { h: 'mob:creeper', dim: 'overworld', x: 120, y: 64, z: 100, t0: t(2), t: t(2), s: 'sight', cf: 0.9, n: 1, ttl: 180000 } },
    cells, containers: {}, trail: {}, corrections: [{ key: 'overworld|181|38|90', was: 'iron_ore', now: 'air', by: 'mined', t: t(25), kind: 'gone', beforeBy: 'sight' }, { key: 'overworld|9|9|9', was: 'x', now: 'y', by: 'told', t: t(3), rejected: true, why: 'weaker' }], rejected: { unfair: 0, invalid: 0, last: null } })
  // ---- the travel network (#449): a verified route and a blocked one
  J(path.join(st, 'memory', 'travel', 'w-fixture-aaaaaaaaaa', 'ozogo444-bbbbbbbbbb', 'travel-network.json'), { v: 1, kind: 'travel-network', world: { id: 'w-fixture' }, player: 'OzoGo444', created: t(9000), updated: t(15), seq: 4,
    nodes: { n1: { id: 'n1', kind: 'place', name: 'home', dim: 'overworld', x: 100, y: 64, z: 100, t: t(9000) }, n2: { id: 'n2', kind: 'camp', name: 'iron-east', dim: 'overworld', x: 182, y: 38, z: 91, t: t(15) }, n3: { id: 'n3', kind: 'junction', name: null, dim: 'overworld', x: 140, y: 60, z: 40, t: t(20) } },
    segments: { s1: { id: 's1', a: 'n1', b: 'n2', mode: 'walk', length: 96, ok: 6, fail: 0, secs: 330, verified: true, blocked: null, dead: false, last: t(15) }, s2: { id: 's2', a: 'n1', b: 'n3', mode: 'walk', length: 70, ok: 1, fail: 2, secs: 90, verified: false, blocked: { why: 'water' }, dead: false, last: t(20) } },
    obstacles: {}, plans: {}, incidents: [], rejected: {} })
  // ---- experience (#450): episode, lesson, facts (one private), a belief change, promises (one private)
  const ev = (k, text, at) => ({ id: 'e-' + k, at, src: 'journal', k, text })
  J(path.join(st, 'memory', 'consolidate', 'w-fixture-aaaaaaaaaa', 'ozogo444-bbbbbbbbbb.json'), { v: 1, kind: 'experience-memory', world: { id: 'w-fixture' }, player: 'OzoGo444', created: t(9000), updated: t(2),
    episodes: { ep1: { id: 'ep1', kind: 'result', subject: 'step:iron', near: 'site:iron-east', outcome: 'fail', reason: 'ladder collided with torch', why: 'ladder collided with a torch', n: 3, t0: t(900), t: t(40), ev: [ev('result', 'iron failed: ladder collided with a torch', t(40))], vis: 'public' } },
    procedures: { pr1: { id: 'pr1', kind: 'avoid', subject: 'step:iron', near: 'site:iron-east', reason: 'ladder collided with torch', why: 'ladder collided with a torch', advice: 'do not dig the ladder column and place torches in the same spot', n: 3, t0: t(900), t: t(40), cf: 0.8, status: 'active', ev: [ev('result', 'third identical failure', t(40))], hist: [], vis: 'public' } },
    facts: { f1: { id: 'f1', key: 'site:iron-east#status', subject: 'site:iron-east', attr: 'status', value: 'active', why: 'visited again and mined', src: 'observed', rank: 3, t0: t(900), t: t(30), cf: 0.97, n: 2, ev: [ev('visit', 'back at iron-east', t(30))], hist: [{ value: 'abandoned', why: 'ladder trouble', src: 'observed', at: t(900) }], vis: 'public', disputed: null },
      f2: { id: 'f2', key: 'place:old-farm#access', subject: 'place:old-farm', attr: 'access', value: 'PRIVATE-TOLD-FACT', why: 'told', src: 'told', rank: 2, t0: t(30000), t: t(30000), cf: 0.6, n: 1, ev: [ev('fact', 'PRIVATE-TOLD-FACT', t(30000))], hist: [], vis: 'private', disputed: null },
      f3: { id: 'f3', key: 'resource:iron#where', subject: 'resource:iron', attr: 'where', value: 'north of home', why: 'seen long ago', src: 'observed', rank: 3, t0: t(90000), t: t(90000), cf: 0.9, n: 1, ev: [ev('fact', 'seen', t(90000))], hist: [], vis: 'public', disputed: null } },
    contradictions: [{ t: t(30), key: 'site:iron-east#status', was: 'abandoned', now: 'active', by: 'observed', rule: 'newer-first-hand', ev: 'e-visit' }, { t: t(30000), key: 'place:old-farm#access', was: 'x', now: 'PRIVATE-TOLD-FACT', by: 'told', rule: 'stronger-source', ev: 'e-fact' }],
    promises: { p1: { id: 'p1', text: 'Leave 2 iron ingots in the shared chest', to: 'Walter', made: t(600), due: now + 2 * HOUR, status: 'open', closed: null, why: null, src: 'direct', vis: 'shared', n: 1, ev: [ev('promise', 'Leave 2 iron ingots', t(600))], hist: [] },
      p2: { id: 'p2', text: 'Check the furnace', to: 'Smeo444', made: t(3000), due: now - 30 * MIN, status: 'open', closed: null, why: null, src: 'direct', vis: 'shared', n: 1, ev: [ev('promise', 'Check the furnace', t(3000))], hist: [] },
      p3: { id: 'p3', text: 'PRIVATE-PROMISE-TEXT', to: 'Walter', made: t(600), due: null, status: 'open', closed: null, why: null, src: 'direct', vis: 'private', n: 1, ev: [], hist: [] },
      p4: { id: 'p4', text: 'Replant the wheat', to: 'Walter', made: t(9000), due: null, status: 'kept', closed: t(500), why: 'planted', src: 'direct', vis: 'shared', n: 1, ev: [ev('promise-kept', 'planted', t(500))], hist: [] } },
    okStats: {}, seen: [], reports: [], rejected: {}, cursor: {} })
}

function smeoState(dir, now) {
  const st = path.join(dir, 'brain', 'state')
  J(path.join(st, 'views', 'latest.json'), { at: iso(now - 3 * DAY), bot: 'Smeo444', step: 'stone', hp: 20, food: 12, time: 18000, sleeping: true, me: [10.2, 64, 12.8] })
  const root = mission(now, 'm-iron-9', 'iron-expedition', null, { k: 'delivered', gte: 16 }, { title: 'Iron expedition', motivation: 'Iron for armor.', phase: 'prepare', trip: { stage: 'prepare', baseline: 0, cargo: 0, delivered: 0, at: now - 3 * DAY }, created: now - 3 * DAY - HOUR, updated: now - 3 * DAY, budget: { ms: 3 * HOUR, runs: 60, interrupts: 12 }, spent: { ms: 12 * MIN, runs: 2, interrupts: 0 }, deadline: now - 2 * DAY })
  J(path.join(st, 'autopilot-missions.json'), { v: 1, bot: 'Smeo444', world: 'w-fixture', home: [10, 64, 10], pid: 77, savedAt: now - 3 * DAY, missions: [root], history: [], backoff: {} })
  J(path.join(st, 'memory', 'world', 'w-fixture-aaaaaaaaaa', 'smeo444-cccccccccc.json'), '{"v":1,"kind":"world-memory","world":{"id":"w-f')       // torn: cut off mid-write
  J(path.join(st, 'autopilot-retry.json'), { v: 1, keys: [{ step: 'wood', cls: 'unavailable', code: 'no-target', why: 'no log in sight', watch: [], deps: ['route'], fails: 2, episodes: 1, reopens: 0, since: now - 3 * DAY, at: now - 3 * DAY, blocked: true, until: now - 3 * DAY + 15 * MIN, reason: 'no log in sight' }], explores: [], streaks: {} })
}

function setMtimes(dir, t) { for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const f = path.join(dir, e.name); if (e.isDirectory()) setMtimes(f, t); else fs.utimesSync(f, new Date(t), new Date(t)) } }

// -> { root, ozo, smeo, bots }   (bots = what dashboard/missioncast.js takes)
function writeFixtures(root, now = Date.now()) {
  const ozo = path.join(root, 'ozo'), smeo = path.join(root, 'smeo')
  ozoState(ozo, now); smeoState(smeo, now)
  setMtimes(smeo, now - 3 * DAY)                                  // a quiet agent's files are as old as its records, not as new as this test
  return { root, ozo, smeo, bots: [{ id: 'ozo', name: 'OzoGo444', dir: ozo }, { id: 'smeo', name: 'Smeo444', dir: smeo }] }
}

module.exports = { writeFixtures, LEAKS, MIN, HOUR, DAY }
