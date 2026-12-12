'use strict'
// Synthetic personal sources supplement #466's two documented failure models.
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { makeSources } = require('./lib/replay-demo')
const { buildCapture } = require('./lib/replay-capture')
const { compare } = require('./lib/counterfactual')

function fixture(kind, { revision, ironTarget } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'counterfactual-'))
  try {
    const { opts } = makeSources(dir, { kind, seed: 7 })
    if (revision) opts.commit = opts.sources.snapshot.commit = revision
    if (ironTarget) opts.sources.stepList.find(s => s.id === 'iron').due.find(d => d.bagLt).bagLt[1] = ironTarget
    const physics = opts.evaluator.physics
    physics.retrieve = { cost: 42000, effect: { bagAdd: { raw_iron: 2 } } }
    physics.revisit = { cost: 90000, fail: { unlessBag: { stone_pickaxe: 1 }, code: 'missing-tool' }, effect: { bagAdd: { raw_iron: 2 } } }
    const capture = buildCapture(opts)
    if (!capture.ok) throw new Error(capture.reason)
    const source = { status: 'available', access: { mode: 'own' }, conf: 0.95, travel: { known: true, secs: 15, samples: 4 } }
    const observations = {
      stock: { ...source, key: 'cache', count: 2, pos: { x: 32, y: 64, z: -8 } },
      mine: { ...source, key: 'vein', observed: 2, pos: { x: 26, y: 54, z: -8 } }
    }
    return { capture, observations }
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
}

async function main() {
  const evidence = []
  for (const kind of ['repeat-failure', 'cycle']) {
    const { capture, observations } = fixture(kind)
    const failure = await compare(capture, observations)
    evidence.push(failure)
    if (failure.counterfactual.rejected) process.exitCode = 1
  }
  console.log(JSON.stringify(evidence, null, 2))
}
if (require.main === module) main().catch(e => { console.error(e); process.exitCode = 1 })
module.exports = { fixture }
