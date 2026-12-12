'use strict'
// Independent picker-level test of the retry follow-up e67b08c (docs/experiments/retry-445-follow-up-validation.md). Standalone, a few minutes:
//   node test/retry-follow-up.run.js [--quick] > out.json
// The production picker played by the unmodified replay-sim.js (via test/retry-validation.lib.js). Base 5d62e64 runs from a temp copy with the base retry.js blob.
// Fresh worlds: uncuttable logs flicker into view 6 min in every 17, then real timber (visible, or a log of another species in the bag). Metrics from the ledger only.
const { execFileSync } = require('node:child_process')
const V = require('./retry-validation.lib')
const { MIN, HOUR, T0, SEEDS, MUTANTS, play, worstWindow, recovery, chore, cleanup, ROOT } = V

const BASE = '5d62e64'
MUTANTS.base_5d62e64 = { 'brain/autopilot/retry.js': () => execFileSync('git', ['show', `${BASE}:brain/autopilot/retry.js`], { cwd: ROOT, encoding: 'utf8' }).replace(/\r\n/g, '\n') }

// o.sight: 'flicker' (6 of 17 min) | 'constant' (from 1 h) | 'none';  o.returnAt: real timber from then on;  o.returnHow: 'visible' | 'bag' | 'invisible'
// o.falseAs: how a run with only uncuttable logs in view fails: 'no-target' (prespecified) | 'ran-nothing' (added: gather's preflight passes, nothing is gained)
// o.churn: true = an unrelated step gains a never-seen kind every 19 min
function world(o) {
  const now = () => Date.now() - T0
  const real = () => now() >= o.returnAt
  const falseInView = () => o.sight === 'constant' ? now() >= HOUR : o.sight === 'flicker' ? now() % (17 * MIN) < 6 * MIN : false
  const logsInView = () => falseInView() || (real() && o.returnHow === 'visible')
  const dryFail = { always: true, code: 'no-target', why: 'none of the matching blocks is in view' }
  const steps = [
    { id: 'eat', due: [{ foodLte: 4 }], cool: 0 },
    { id: 'wood', due: [{ bagLt: ['oak_log', 8] }], cool: 20000 },
    { id: 'use', due: [{ bagGte: ['oak_log', 8] }], cool: 60000 },
    { id: 'storage', due: [{ everyMs: 5 * MIN }], cool: 60000 },
    { id: 'farm', due: [{ everyMs: 10 * MIN }], cool: 60000 },
  ]
  const ranNothing = () => !real() && falseInView() && o.falseAs === 'ran-nothing'
  const physics = {
    eat: { cost: 4000, effect: { foodSet: 12 } },
    wood: { cost: 25000, skill: 'gather',
      get fail() { return real() || ranNothing() ? undefined : dryFail },
      get effect() { return real() ? { bagAdd: { oak_log: 4 } } : {} },
      get claim() { return ranNothing() ? false : undefined } },
    use: { cost: 5000, effect: { bagSub: { oak_log: 8 } } },
    storage: { cost: 40000, effect: {} },
    farm: { cost: 30000, effect: { bagAdd: { wheat: 1 } } },
  }
  if (o.churn) {
    const KINDS = ['bread', 'carrot', 'potato', 'beetroot', 'melon_slice', 'sweet_berries', 'cookie', 'feather', 'leather', 'egg', 'ink_sac', 'slime_ball', 'clay_ball', 'brick', 'paper',
      'book', 'sugar_cane', 'sugar', 'cocoa_beans', 'kelp', 'honeycomb', 'rabbit_hide', 'white_wool', 'red_dye', 'lily_pad', 'vine', 'cactus', 'bamboo', 'snowball', 'bowl']
    let k = 0
    steps.push({ id: 'forage', due: [{ everyMs: 19 * MIN }], cool: 60000 })
    physics.forage = { cost: 30000, get effect() { return { bagAdd: { [KINDS[k++ % KINDS.length]]: 1 } } } }
  }
  if (o.returnHow === 'bag') {
    let given = false
    steps.push({ id: 'gift', due: [{ everyMs: 15 * MIN }], cool: 60000 })
    physics.gift = { cost: 5000, get effect() { if (real() && !given) { given = true; return { bagAdd: { spruce_log: 2 } } } return {} } }
  }
  const cells = new Proxy({}, { get(_, key) {
    if (typeof key !== 'string' || !logsInView()) return undefined
    const c1 = key.indexOf(','), c2 = c1 >= 0 ? key.indexOf(',', c1 + 1) : -1
    if (c2 < 0 || +key.slice(c1 + 1, c2) !== 64) return undefined
    return +key.slice(0, c1) % 5 === 0 && +key.slice(c2 + 1) % 5 === 0 ? 'oak_log' : undefined
  } })
  return { scenario: { v: 1, world: { t0: T0, tier: 1, food: 20, slots: 30, night: false, tod: 6000, pos: [0, 64, 0], bag: { torch: 10 }, flags: {}, hidden: {}, nearby: { center: [0, 64, 0], radius: 100000 }, cells },
    steps, physics, jitter: 0.1, config: { retry: 'on', missions: false } } }
}

const H9 = 9 * HOUR
const CASES = []
const add = (id, o, cadences, note) => { for (const rs of cadences) CASES.push({ id, o: { churn: true, falseAs: 'no-target', ...o }, restartMin: rs, note }) }
// prespecified
add('F1', { sight: 'flicker', returnAt: 4 * HOUR + 40 * MIN, returnHow: 'visible' }, [0, 23, 46, 61])
add('F1-nochurn', { sight: 'flicker', returnAt: 4 * HOUR + 40 * MIN, returnHow: 'visible', churn: false }, [0, 46], 'the plan table said no churn, its text said churn: both run')
add('F2', { sight: 'flicker', returnAt: 4 * HOUR + 40 * MIN, returnHow: 'bag' }, [0, 23, 46, 61])
add('F3', { sight: 'constant', returnAt: 6 * HOUR + 10 * MIN, returnHow: 'invisible' }, [0, 46])
add('F4', { sight: 'none', returnAt: 4 * HOUR + 40 * MIN, returnHow: 'visible' }, [0, 46], 'positive control')
// added after reading the fix
add('F5', { sight: 'flicker', returnAt: 4 * HOUR + 40 * MIN, returnHow: 'bag', falseAs: 'ran-nothing' }, [0, 23, 46], 'added: false sightings fail as ran-nothing (no-effect)')
add('F5-nochurn', { sight: 'flicker', returnAt: 4 * HOUR + 40 * MIN, returnHow: 'bag', falseAs: 'ran-nothing', churn: false }, [0, 46], 'added')

async function one(c, policy, s) {
  const r = await play(policy, world(c.o), { seed: s.seed, horizonMs: H9, restartEveryMs: c.restartMin * MIN })
  const L = r.ledger, ret = c.o.returnAt
  const failedBefore = L.filter((x) => x.step === 'wood' && x.t < ret && !(x.gained.oak_log > 0)).length
  const gift = L.find((x) => x.step === 'gift' && x.gained.spruce_log > 0)
  const lat = recovery(L, 'wood', 'oak_log', ret)
  return {
    seed: s.id, reached: r.reachedHorizon, leaks: r.leaks, restarts: r.restarts,
    M1: worstWindow(L, 'wood', 'oak_log', HOUR, ret),
    failedBefore, failedPerHour: Math.round(failedBefore / (ret / HOUR) * 100) / 100,
    latencyMin: lat == null ? null : Math.round(lat / MIN * 10) / 10,
    latencyFromGiftMin: gift ? (() => { const g = recovery(L, 'wood', 'oak_log', gift.t); return g == null ? null : Math.round(g / MIN * 10) / 10 })() : undefined,
    M1after: worstWindow(L, 'wood', 'oak_log', ret, H9),
    storage: chore(L, 'storage', HOUR, H9), farm: chore(L, 'farm', HOUR, H9),
  }
}

async function main() {
  const quick = process.argv.includes('--quick')
  const seeds = quick ? SEEDS.slice(0, 2) : SEEDS
  const out = { checkout: execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim(), base: BASE, seeds: seeds.map((s) => s.id), horizonH: 9, rows: [] }
  const t0 = process.hrtime.bigint()
  for (const c of CASES) for (const policy of ['repaired', 'base_5d62e64']) {
    const runs = []
    for (const s of seeds) runs.push(await one(c, policy, s))
    out.rows.push({ case: c.id, restartMin: c.restartMin, policy, note: c.note, runs })
    const col = (k) => runs.map((x) => x[k]).join(' ')
    process.stderr.write(`${c.id.padEnd(11)} rs ${String(c.restartMin).padStart(2)} ${policy.padEnd(13)} M1 ${col('M1')} | failed/h ${col('failedPerHour')} | lat ${col('latencyMin')} | after ${col('M1after')} | storage gap ${runs.map((x) => x.storage.maxGapMin).join(' ')} min/h ${runs.map((x) => x.storage.minPerHour).join(' ')}\n`)
  }
  out.seconds = Number(process.hrtime.bigint() - t0) / 1e9
  process.stdout.write(JSON.stringify(out, null, 1) + '\n')
  cleanup()
}
if (require.main === module) main().catch((e) => { cleanup(); console.error(e); process.exit(1) })
module.exports = { world, CASES, one }
