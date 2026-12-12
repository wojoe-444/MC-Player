// Issue #456: pins the rows of the evidence tables in docs/PROJECTS.md (`node test/project.fixtures.js` prints them), so the document cannot drift from the code.
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const F = require('./project.fixtures')

test('table 1: a new fact re-plans the branch it touches and what rests on it, and nothing else', () => {
  const t = Object.fromEntries(F.replanTable().map(r => [r.fact, r.replanned.join(',')]))
  assert.equal(t['nothing changed'], '')
  assert.equal(t['a sand source is seen'], 'glass,observatory,sand')
  assert.equal(t['no way to get coal any more'], 'fuel,glass,mining-base,observatory,torches')
  assert.equal(t['planks must come from another source'], 'mining-base,observatory,planks,storage-room')
  assert.equal(t['the observatory site moves'], 'observatory')
  assert.equal(F.replanTable()[0].replanned.length, 9)
})

test('table 2: blocked, warming, broken and producing are different verdicts for the same facility', () => {
  const t = Object.fromEntries(F.verdictTable().map(r => [r.situation, r]))
  assert.equal(t['observatory: complete, 10 eligible h'].state, 'warming')
  assert.equal(t['observatory: complete, roof not open to the sky, 0 h'].state, 'broken (function)')
  assert.equal(t['observatory: complete, 30 eligible h, 0 sightings'].state, 'broken (output)')
  assert.equal(t['observatory: complete, 30 eligible h, nothing counts them'].state, 'unmeasured')
  assert.equal(t['observatory: complete, 100 eligible h, 6 sightings'].state, 'producing')
  assert.equal(t['mob farm: complete, world on Peaceful, 5 h'].state, 'blocked'); assert.equal(t['mob farm: complete, world on Peaceful, 5 h'].who, 'human')
  assert.equal(t['mob farm: complete, 5 h, 0 kills'].state, 'broken (output)')
  assert.equal(t['observatory: 40% built, interrupted, 30 h beside it'].state, 'building')
})

test('table 3: an interrupted build resumes from what is left, holds only that, and is judged only once complete', () => {
  const rows = F.interruptedTable(), by = (m) => rows.find(r => r.moment === m)
  assert.equal(by('25% placed').held, '9 glass, 6 oak_planks, 30 cobblestone')
  assert.equal(by('process restarted 3 h later').state, 'building'); assert.match(by('process restarted 3 h later').why, /interrupted, resumes from its checkpoint/)
  assert.equal(by('process restarted 3 h later').held, by('40% placed').held, 'a restart did not change what is held')
  assert.match(by('5 h standing beside it, nothing placed').why, /interrupted/)
  assert.doesNotMatch(by('building resumes, 70%').why, /interrupted/); assert.equal(by('building resumes, 70%').held, '4 glass, 3 oak_planks, 12 cobblestone')
  assert.equal(by('complete, 3 eligible h').state, 'warming'); assert.equal(by('complete, 3 eligible h').held, 'nothing')
})

test('table 4: shared demand adds up, finished glass releases its sand and coal, shortages are named', () => {
  const t = F.reserveTable()
  assert.equal(t[0].targets, 'planks 24, cobblestone 60, coal 4'); assert.equal(t[0].held, '{}')
  assert.equal(t[1].targets, 'planks 24, cobblestone 60, coal 2'); assert.equal(t[1].short, '{oak_planks:14}')
  assert.equal(t[2].short, '{}')
})
