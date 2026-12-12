// The worlds a trial can be run in, in three sets that never mix:
//
//   legacy      the one original world (flat, ore seed 7). What the fixer, the deployer and the scheduled job have always used; it stays the default so nothing
//               that already works changes.
//   dev         ten seeded worlds to develop against. Free to use, change and tune on.
//   acceptance  twenty worlds, FROZEN (worlds/acceptance-v1.json, pinned by ACCEPTANCE_V1_SHA below and by a test): the held-out set a release claim is judged on.
//               Nobody tunes on it. To keep that honest, running it needs --allow-acceptance, and every use is appended to <bed>/acceptance-use.jsonl
//               (when, which commit, which command), so peeking is visible afterwards. Changing a frozen world means a new file (v2), never an edit.
//
// A world is { id, seed, terrain, ores?: { iron, ironY }, set }. The seed and terrain decide the ore blobs, the grove and the hills (lib/fixture.js).
'use strict'
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { mulberry } = require('./scenarios')

const LEGACY_WORLD = { id: 'legacy', seed: 7, terrain: 'flat', set: 'legacy' }
const ACCEPTANCE_FILE = path.join(__dirname, 'worlds', 'acceptance-v1.json')
// sha1 of the canonical list of the 20 worlds. If this and the file disagree the set was edited: the loader refuses it.
const ACCEPTANCE_V1_SHA = 'd960105c33f3afd834e68a6439d982ca62a3f7d5'

const canon = (worlds) => JSON.stringify(worlds.map(w => ({ id: w.id, seed: w.seed, terrain: w.terrain, ores: w.ores || null })))
const sha = (worlds) => crypto.createHash('sha1').update(canon(worlds)).digest('hex')
const TERRAIN_CYCLE = ['flat', 'meadow', 'hills']

// n worlds from a master seed: seeds drawn from [lo, hi), terrains in rotation, iron density and depth varied inside the range the bot's own iron trip can work in
function generate(master, n, { lo, hi, prefix }) {
  const rnd = mulberry(master), int = (a, b) => a + Math.floor(rnd() * (b - a + 1)), seeds = new Set(), out = []
  while (out.length < n) {
    const seed = int(lo, hi - 1); if (seeds.has(seed)) continue
    seeds.add(seed)
    const k = out.length, ironLo = int(24, 30), ironHi = int(50, 54)
    out.push({ id: `${prefix}-${String(k + 1).padStart(2, '0')}`, seed, terrain: TERRAIN_CYCLE[k % TERRAIN_CYCLE.length], ores: { iron: int(120, 200), ironY: [ironLo, ironHi] } })
  }
  return out
}

const DEV = generate(0x440d, 10, { lo: 1000, hi: 2000, prefix: 'dev' }).map(w => ({ ...w, set: 'dev' }))

function loadAcceptance({ file = ACCEPTANCE_FILE, pin = ACCEPTANCE_V1_SHA } = {}) {
  const j = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (!Array.isArray(j.worlds) || j.worlds.length !== 20) throw new Error('the acceptance set must hold exactly 20 worlds')
  if (sha(j.worlds) !== pin) throw new Error('the frozen acceptance set was edited (sha1 does not match the pin in tools/offline/worlds.js); add a v2 file instead of changing v1')
  return j.worlds.map(w => ({ ...w, set: 'acceptance' }))
}

// -> the worlds to run: { set, ids?, limit? }. The acceptance set only with allowAcceptance.
function select({ set = 'legacy', ids = [], limit = 0, allowAcceptance = false } = {}) {
  let list
  if (set === 'legacy') list = [LEGACY_WORLD]
  else if (set === 'dev') list = DEV
  else if (set === 'acceptance') {
    if (!allowAcceptance) throw new Error('the acceptance set is held out: pass --allow-acceptance (every use is logged to acceptance-use.jsonl)')
    list = loadAcceptance()
  } else throw new Error(`unknown world set "${set}" (legacy, dev, acceptance)`)
  if (ids.length) { const miss = ids.filter(i => !list.some(w => w.id === i)); if (miss.length) throw new Error(`no world ${miss.join(', ')} in the ${set} set`); list = list.filter(w => ids.includes(w.id)) }
  if (limit > 0) list = list.slice(0, limit)
  return list
}

module.exports = { LEGACY_WORLD, DEV, ACCEPTANCE_FILE, ACCEPTANCE_V1_SHA, generate, loadAcceptance, select, sha, canon }

if (require.main === module) {
  // node tools/offline/worlds.js --generate-acceptance   prints the v1 file's JSON and its sha1 (the file is committed once and never regenerated)
  if (process.argv.includes('--generate-acceptance')) {
    const worlds = generate(0xacc5, 20, { lo: 5000, hi: 10000, prefix: 'acc' })
    console.log(JSON.stringify({ _note: 'FROZEN held-out acceptance worlds, v1 (issue #440). Never edit: add acceptance-v2.json.', sha1: sha(worlds), worlds }, null, 1))
  } else for (const w of [LEGACY_WORLD, ...DEV]) console.log(`${w.set.padEnd(7)} ${w.id.padEnd(7)} seed ${String(w.seed).padEnd(5)} ${w.terrain.padEnd(7)} ${w.ores ? `iron ${w.ores.iron} y ${w.ores.ironY.join('-')}` : ''}`)
}
