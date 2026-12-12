'use strict'
// Run the unchanged #469 check with each revision's simulator. The frozen files are
// verbatim from 5386a8e, so this also works in a shallow checkout. Keep separate
// module trees so goals.js hot reloads and calibration fingerprints see real files.
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')
const base = '5386a8e960c97699d1484f0df2d29b72c674a151'
const root = path.resolve(__dirname, '..')

function policy(dir) {
  const load = name => require(path.join(dir, 'tools/offline/lib', name))
  return { C: load('blindspot-challenge'), D: load('blindspot-demo'), Sim: load('replay-sim') }
}

async function historical(fn) {
  const dir = fs.mkdtempSync(path.join(__dirname, '.retry-control-'))
  try {
    const files = [
      ...policy(root).C.CODE_FILES, 'brain/los.js', 'brain/reflexes.js', 'brain/meta.js', 'brain/taxonomy.json',
      'brain/treefarm/trees.js', 'brain/memory/world/identity.js', 'brain/memory/world/ids.js',
      'tools/offline/worlds.js', 'tools/offline/scenarios.js', 'tools/offline/worlds/acceptance-v1.json',
      ...['blindspot-demo', 'blindspot-scan', 'campaign-fs', 'campaign-lock', 'replay-scenario'].map(n => 'tools/offline/lib/' + n + '.js'),
    ]
    for (const file of files) {
      if (file === 'brain/autopilot/timber.js') continue
      const dest = path.join(dir, file)
      const src = file === 'tools/offline/lib/replay-sim.js' || /^brain\/autopilot\/retr(y|ies)\.js$/.test(file)
        ? path.join(__dirname, 'fixtures/retry-5386a8e', path.basename(file)) : path.join(root, file)
      fs.mkdirSync(path.dirname(dest), { recursive: true })
      // Undo the matcher and wood observation edits only in the disposable control.
      if (file === 'brain/autopilot/skills.js') {
        fs.writeFileSync(dest, fs.readFileSync(src, 'utf8')
          .replace(/\r\n/g, '\n')
          .replace('  S.inReach = reachOk\n\n', '')
          .replace('    S.chopNatural = false\n', '')
          .replace('      S.chopNatural = !pol || !!pol.natural\n', '')
          .replace("const { LOG_RE } = require('./timber')", 'const LOG_RE = /_(log|stem|hyphae|wood)$/'))
      } else if (file === 'tools/offline/lib/blindspot-challenge.js') {
        fs.writeFileSync(dest, fs.readFileSync(src, 'utf8').replace(" 'brain/autopilot/timber.js',", ''))
      } else fs.copyFileSync(src, dest)
    }
    const control = policy(dir)
    assert.equal(control.C.codeFingerprint(), 'ec24d7190cabf99f', 'historical replay drifted from 5386a8e')
    return await fn(control)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
}

async function matrix({ C, D, Sim }, original) {
  const { seeds, campaignMs, restartEveryMs } = D.DEFAULTS
  const rows = []
  for (const interval of [0, restartEveryMs]) {
    for (const { id, seed } of C.resolveSeeds(seeds)) {
      const r = await Sim.play({ ...D.scenario(), horizonMs: campaignMs }, { seed, restartEveryMs: interval, maxSteps: 28800 })
      const end = r.notes.find(n => n.reachedHorizon)
      assert.ok(end)
      assert.equal(end.restarts || 0, interval ? 15 : 0)
      assert.deepEqual(r.boundary.leaks, [])
      const m = C.measureSettled(D.CHECK, r.ledger)
      const count = step => r.ledger.filter(x => x.step === step).length
      assert.equal(m.present, original, id)
      assert.ok(count('wood') > 4 && count('forage') >= 30 && count('snack') >= 30)
      for (let hour = 0; hour < 12; hour++) {
        assert.ok(r.ledger.some(x => x.step === 'storage' && Math.floor(x.t / 3600000) === hour))
      }
      rows.push({ id, seed, restarts: end.restarts || 0, maxRuns: m.observed.runs, onsetMs: m.onsetMs, wood: count('wood'), storage: count('storage'), forage: count('forage'), snack: count('snack') })
    }
  }
  return { code: C.codeFingerprint(), rows }
}

if (require.main === module) {
  ;(async () => {
    const original = await historical(p => matrix(p, true))
    const repaired = await matrix(policy(root), false)
    console.log(JSON.stringify({ base, original, repaired }, null, 2))
  })().catch(e => { console.error(e); process.exitCode = 1 })
}
module.exports = { historical, base }
