'use strict'

// Read only the two retained dev-01 hours. No bot, world or network required.
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')
const D = require('../../brain/telemetry/detectors')
const time = t => new Date(t).toISOString().slice(11, 23)

for (const id of ['142840', '170017']) {
  const root = path.join(require('node:os').homedir(), '.mc-player-offline', 'runs', 'iron-shaft-round-trip-20261212-' + id)
  const read = file => fs.readFileSync(path.join(root, file), 'utf8')
  const rows = file => read(file).trim().split(/\r?\n/).map(JSON.parse)
  const state = 'bot/brain/state/'
  const journal = rows(state + 'journal/2026-12-12.jsonl')
  const ledger = rows('bot-shared/ledger/a7a4/OzoOffline.jsonl')
  const dir = state + 'telemetry/windows/'
  const windows = fs.readdirSync(path.join(root, dir)).filter(f => f.endsWith('.json')).sort().map(f => JSON.parse(read(dir + f)))
  // Keep one copy of each overlap interval, preserving same-ms multiplicity.
  let end = -Infinity
  const timeouts = []
  for (const w of windows) {
    for (const e of w.events) {
      if (e.t <= end || e.k !== 'fail' || e.what !== 'timeout') continue
      const s = w.samples.findLast(s => s.t <= e.t)
      console.log(id, time(e.t), e.note, s && [s.x, s.y, s.z])
      timeouts.push(e)
    }
    end = w.t1
  }
  let replayed = 0
  for (const f of rows('flags.jsonl')) {
    const at = Date.parse(f.at)
    if (f.kind === 'pillar_failing') {
      const moves = f.excerpt.filter(([sec]) => sec >= 0).map(([sec, x, y, z, g, h]) => ({ t: at - 20000 + sec * 1000, x, y, z, g, h, pit: 0 }))
      const actions = ledger.filter(([t]) => t >= at - 20000 && t <= at)
      console.log(id, 'shaft', actions, 'extent', D.hExtent(moves))
      assert.deepEqual(actions.map(a => a[1] + a[5]), ['pladder', 'pcrafting_table', 'rcrafting_table'])
      // Counterexample only. Rounded movement, neutral pitch and invented jump times.
      const events = actions.filter(a => a[1] === 'p').map(([t, , x, y, z, block]) => ({ k: 'place', t, x, y, z, block }))
      for (const offset of [19000, 15000, 11000]) events.push({ k: 'jump', t: at - offset })
      const pillar = ss => D.analyze(ss, events, at).find(x => x.kind === f.kind)
      assert.deepEqual(pillar(moves)?.data, f.data)
      assert.equal(pillar([...moves.slice(0, -1), { ...moves.at(-1), h: 'cobblestone' }]), undefined)
    }
    if (f.kind !== 'repeated_failure' || f.data.what !== 'timeout') continue
    const start = at - 300000
    let cursor = start
    for (const w of windows) if (w.t0 <= cursor) cursor = Math.max(cursor, w.t1)
    const events = timeouts.filter(e => start <= e.t && e.t <= at)
    console.log(id, time(at), f.msg, cursor >= at ? 'complete' : 'partial or missing', events.map(e => e.note))
    if (cursor >= at) {
      const replay = D.analyze([], events, at).find(x => x.kind === f.kind)
      assert.equal(replay?.msg, f.msg)
      assert.equal(replay.sev, f.sev)
      replayed++
    }
    if (f.sev !== 'high') continue
    const failed = journal.filter(e => e.ev === 'outcome' && e.action === 'goto' && e.verified === 'checked' &&
      e.status === 'failure' && Date.parse(e.at) >= start && Date.parse(e.at) <= at)
    for (const e of failed) {
      const trace = ev => journal.find(r => r.cid === e.cid && r.ev === ev)
      const target = trace('skill').expect.arrive
      const [x, y, z] = target
      const above = ledger.findLast(a => a[0] <= Date.parse(e.at) && a[2] === x && a[3] === y + 1 && a[4] === z)
      const from = trace('observation').facts.pos
      if (y < from[1]) assert.deepEqual([above[1], above[5]], ['p', 'cobblestone'])
      console.log(e.cid, time(Date.parse(e.at) - e.ms), time(e.at), from, target, e.evidence.inv, above?.slice(0, 6))
    }
    assert.equal(failed.length, 6)
  }
  assert.equal(replayed, 1)
}
