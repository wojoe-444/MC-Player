'use strict'
// Independent validation of the #445/#469 retry repair (docs/experiments/retry-445-validation.md).
// The production picker (goals.js, commit.js, retries.js, retry.js) is played by the unmodified tools/offline/lib/replay-sim.js. Worlds that change over time are written
// here as evaluator-side getters (physics[step].fail / .effect, world.cells) read against the simulator's fake clock. Nothing here edits a production file:
// other policies (the parent, deliberate mutants) run from a disposable copy of the harness in the OS temp folder.
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const ROOT = path.resolve(__dirname, '..')
const MIN = 60000, HOUR = 60 * MIN
const T0 = Date.UTC(2026, 11, 1)
const SEEDS = require(path.join(ROOT, 'tools/offline/worlds')).DEV.slice(0, 6).map((w) => ({ id: w.id, seed: w.seed }))   // development worlds only; the acceptance file is never read

// ------------------------------------------------------------------ policies
const COPY = ['brain/autopilot/goals.js', 'brain/autopilot/retries.js', 'brain/autopilot/retry.js', 'brain/autopilot/commit.js', 'brain/autopilot/missions.js', 'brain/autopilot/mission.js',
  'brain/autopilot/skills.js', 'brain/autopilot/timber.js', 'brain/memory/brief.js', 'brain/los.js', 'brain/reflexes.js', 'brain/meta.js', 'brain/taxonomy.json', 'brain/treefarm/trees.js',
  'brain/memory/world/identity.js', 'brain/memory/world/ids.js', 'tools/offline/lib/replay-sim.js']
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8').replace(/\r\n/g, '\n')
const PARENT = { 'brain/autopilot/retry.js': () => read('test/fixtures/retry-5386a8e/retry.js'), 'brain/autopilot/retries.js': () => read('test/fixtures/retry-5386a8e/retries.js') }
// a source edit that must apply exactly once, or the mutant is not the mutant it claims to be
function sub(src, from, to) {
  const n = src.split(from).length - 1
  if (n !== 1) throw new Error(`mutant edit matched ${n} times: ${from.slice(0, 60)}`)
  return src.replace(from, to)
}
const MUTANTS = {
  // K1: the parent policy, verbatim (git blobs checked by the test)
  K1_parent: { ...PARENT },
  // K2: an escalated hold that only the clock reopens (no named gain, no sighting)
  K2_clock_only: { 'brain/autopilot/retry.js': () => sub(read('brain/autopilot/retry.js'), "    if (!cur) return null\n", "    if (!cur) return null\n    if (r.escalated) return null\n") },
  // K3: a hold that never reopens at all once escalated (neither evidence nor clock)
  K3_never: { 'brain/autopilot/retry.js': () => sub(sub(read('brain/autopilot/retry.js'), "    if (!cur) return null\n", "    if (!cur) return null\n    if (r.escalated) return null\n"),
    "    if (t >= r.until) { reopen(r, 'expired'); return null }", "    if (t >= r.until && !r.escalated) { reopen(r, 'expired'); return null }\n    if (r.escalated) r.until = t + 30 * MIN") },
  // K4: the repair applied to the step `wood` only
  K4_wood_only: { 'brain/autopilot/retry.js': () => sub(read('brain/autopilot/retry.js'), 'if (!r.escalated && !watch.length', "if (!(r.escalated && r.step === 'wood') && !watch.length") },
  // K5: the repaired policy with the checkpoint never restored after a restart
  K5_no_restore: { 'brain/autopilot/retries.js': () => sub(read('brain/autopilot/retries.js'), 'const n = policy.restore(l.policy)', 'const n = 0') },
  // K6: the parent policy plus an "apple is junk" blacklist instead of a fix
  K6_apple_junk: { 'brain/autopilot/retries.js': PARENT['brain/autopilot/retries.js'], 'brain/autopilot/retry.js': () => sub(PARENT['brain/autopilot/retry.js'](), 'rotten_flesh|bone|', 'rotten_flesh|apple|bone|') },
  // K7: the parent policy with a 24-hour episode window instead of a fix
  K7_window_24h: { 'brain/autopilot/retries.js': PARENT['brain/autopilot/retries.js'], 'brain/autopilot/retry.js': () => sub(PARENT['brain/autopilot/retry.js'](), 'episodeWindowMs: 2 * 3600000', 'episodeWindowMs: 24 * 3600000') },
  // Diagnostic counterfactuals (not proposed fixes): each removes ONE suspected mechanism from the repaired policy, to attribute a finding.
  // D1: an escalated hold that expired while the brain was down is restored (and reopened as "expired" at the first look) instead of dropped
  D1_keep_expired_escalated: { 'brain/autopilot/retry.js': () => sub(read('brain/autopilot/retry.js'), 'if (r.blocked && r.until <= t) continue', 'if (r.blocked && r.until <= t && !r.escalated) continue') },
  // D2: an escalated record never starts a fresh episode (whatever reopened it)
  D2_no_fresh_after_escalation: { 'brain/autopilot/retry.js': () => sub(read('brain/autopilot/retry.js'), 'const fresh = !prev || t - prev.since >= L.episodeWindowMs', 'const fresh = !prev || (t - prev.since >= L.episodeWindowMs && !prev.escalated)') },
}

const loaded = {}
// -> the simulator module of a policy ('repaired' = this checkout, or a MUTANTS key). Copies live until cleanup().
function sim(name) {
  if (name === 'repaired') return require(path.join(ROOT, 'tools/offline/lib/replay-sim'))
  if (loaded[name]) return loaded[name].Sim
  const edits = MUTANTS[name]
  if (!edits) throw new Error('unknown policy ' + name)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'retry-validation-'))
  for (const f of COPY) {
    const dest = path.join(dir, f)
    fs.mkdirSync(path.dirname(dest), { recursive: true })
    fs.writeFileSync(dest, edits[f] ? edits[f]() : read(f))
  }
  loaded[name] = { dir, Sim: require(path.join(dir, 'tools/offline/lib/replay-sim')) }
  return loaded[name].Sim
}
function cleanup() { for (const k of Object.keys(loaded)) { try { fs.rmSync(loaded[k].dir, { recursive: true, force: true }) } catch { /* temp */ } delete loaded[k] } }

// ------------------------------------------------------------------ worlds
// opts:
//   fail: 'wood-no-target' | 'coal-no-target' | 'iron-missing-tool' | 'iron-unreachable'
//   churn: 'apple' | 'new-kinds' | 'two-sources' | 'none'
//   returnAt: ms after which the failing step works again (null = never); returnHow: 'invisible' | 'visible' (logs in the sample) | 'bag' (a step hands over the named item)
//   goneAt: ms after which it fails again (a second dry spell)
//   house: true = logs are in view (but cannot be cut) 10 minutes out of every 30, like a log-built house the bot walks past
//   longChore: true = a 6-minute chore every 20 minutes (a slow smelt), which widens the gap between a hold's expiry and the next pick
//   retry: 'on' | 'off'
function world(opts = {}) {
  const o = { fail: 'wood-no-target', churn: 'apple', returnAt: null, returnHow: 'invisible', goneAt: null, house: false, longChore: false, retry: 'on', ...opts }
  const now = () => Date.now() - T0
  const present = () => o.returnAt != null && now() >= o.returnAt && (o.goneAt == null || now() < o.goneAt)
  const target = o.fail.split('-')[0]                      // the failing step
  const progress = target === 'wood' ? 'oak_log' : target === 'coal' ? 'coal' : 'raw_iron'
  const FAILS = {
    'wood-no-target': { always: true, code: 'no-target', why: 'no log in sight' },
    'coal-no-target': { always: true, code: 'no-target', why: 'no coal ore in sight' },
    'iron-missing-tool': { always: true, code: 'missing-tool', why: 'needs a stone pickaxe', need: ['stone_pickaxe'], recover: { kind: 'craft', item: 'stone_pickaxe' } },
    'iron-unreachable': { always: true, code: 'unreachable', why: 'the ore is behind lava' },
  }
  const steps = [
    { id: 'eat', due: [{ foodLte: 4 }], cool: 0 },
    { id: target, due: [{ bagLt: [progress, 8] }], cool: 20000 },
    { id: 'use', due: [{ bagGte: [progress, 8] }], cool: 60000 },          // consumes what the step gathered, so it is due again
    { id: 'storage', due: [{ everyMs: 5 * MIN }], cool: 60000 },
    { id: 'farm', due: [{ everyMs: 10 * MIN }], cool: 60000 },             // a chore with a real effect: throughput is measurable
  ]
  const physics = {
    eat: { cost: 4000, effect: { foodSet: 12 } },
    [target]: { cost: 25000, skill: 'gather', get fail() { return present() ? undefined : FAILS[o.fail] }, effect: { bagAdd: { [progress]: 4 } } },
    use: { cost: 5000, effect: { bagSub: { [progress]: 8 } } },
    storage: { cost: 40000, effect: {} },
    farm: { cost: 30000, effect: { bagAdd: { wheat: 1 } } },
  }
  if (o.churn === 'apple') {
    steps.push({ id: 'forage', due: [{ bagMissing: 'apple' }, { everyMs: 20 * MIN }], cool: 60000 }, { id: 'snack', due: [{ bagGte: ['apple', 1] }, { everyMs: 20 * MIN }], cool: 60000 })
    physics.forage = { cost: 30000, effect: { bagAdd: { apple: 1 } } }
    physics.snack = { cost: 5000, effect: { bagSub: { apple: 1 } } }
  } else if (o.churn === 'new-kinds') {
    // a kind never seen before every 20 minutes (the bag only grows); none of these is in the junk list
    const KINDS = ['apple', 'bread', 'carrot', 'potato', 'beetroot', 'melon_slice', 'sweet_berries', 'glow_berries', 'cookie', 'pumpkin_pie', 'feather', 'leather', 'egg', 'ink_sac',
      'slime_ball', 'clay_ball', 'brick', 'paper', 'book', 'sugar_cane', 'sugar', 'cocoa_beans', 'kelp', 'dried_kelp', 'honeycomb', 'rabbit_hide', 'white_wool', 'red_dye', 'yellow_dye',
      'lily_pad', 'vine', 'cactus', 'bamboo', 'snowball', 'glass_bottle', 'bowl', 'lead', 'name_tag', 'saddle', 'compass', 'clock', 'map', 'ender_pearl', 'blaze_rod', 'ghast_tear',
      'nether_wart', 'prismarine_shard', 'nautilus_shell', 'heart_of_the_sea', 'turtle_scute', 'phantom_membrane', 'rabbit_foot', 'emerald', 'amethyst_shard', 'copper_ingot', 'quartz']
    let k = 0
    steps.push({ id: 'forage', due: [{ everyMs: 20 * MIN }], cool: 60000 })
    physics.forage = { cost: 30000, get effect() { return { bagAdd: { [KINDS[k++ % KINDS.length]]: 1 } } } }
  } else if (o.churn === 'two-sources') {
    // counts and kinds change on co-prime cadences; a trade step spends some of them again
    const A = ['apple', 'carrot', 'bread'], B = ['feather', 'leather', 'egg', 'paper', 'sugar']
    let a = 0, b = 0, c = 0
    steps.push({ id: 'forage', due: [{ everyMs: 7 * MIN }], cool: 60000 }, { id: 'hunt', due: [{ everyMs: 13 * MIN }], cool: 60000 }, { id: 'trade', due: [{ bagGte: ['apple', 2] }], cool: 60000 })
    physics.forage = { cost: 20000, get effect() { return { bagAdd: { [A[a++ % A.length]]: 1 + (a % 3) } } } }
    physics.hunt = { cost: 35000, get effect() { return { bagAdd: { [B[b++ % B.length]]: 1 } } } }
    physics.trade = { cost: 10000, get effect() { c++; return { bagSub: { apple: 2, [B[c % B.length]]: 1 } } } }
  }
  if (o.longChore) { steps.push({ id: 'smelt', due: [{ everyMs: 20 * MIN }], cool: 60000 }); physics.smelt = { cost: 6 * MIN, effect: { bagAdd: { charcoal: 1 } } } }
  if (o.returnAt != null && o.returnHow === 'bag') {
    // someone hands over the named item once the resource is back (a chest, a trade): one gift per dry spell
    let given = false
    steps.push({ id: 'gift', due: [{ everyMs: 15 * MIN }], cool: 60000 })
    const item = target === 'iron' ? 'stone_pickaxe' : progress
    physics.gift = { cost: 5000, get effect() { if (present() && !given) { given = true; return { bagAdd: { [item]: 1 } } } return {} } }
  }
  // the terrain: air, with a log column every 5 blocks while logs are in view (wherever the bot stands, any 5x5 sample holds one)
  const logsInView = () => (o.returnHow === 'visible' && present()) || (o.house && now() % (30 * MIN) < 10 * MIN)
  const cells = new Proxy({}, { get(_, key) {
    if (typeof key !== 'string' || !logsInView()) return undefined
    const [x, y, z] = key.split(',').map(Number)
    return y === 64 && x % 5 === 0 && z % 5 === 0 ? 'oak_log' : undefined
  } })
  return {
    scenario: {
      v: 1,
      world: { t0: T0, tier: 1, food: 20, slots: 30, night: false, tod: 6000, pos: [0, 64, 0], bag: { torch: 10 }, flags: {}, hidden: {}, nearby: { center: [0, 64, 0], radius: 100000 }, cells },
      steps, physics, jitter: 0.1, config: { retry: o.retry, missions: false },
    },
    target, progress, opts: o,
  }
}

// ------------------------------------------------------------------ metrics (from the evaluator's ledger only)
const productive = (row, item) => !row.failed && (row.gained[item] || 0) > 0
// M1: worst number of unproductive runs of `step` in any 60-minute window that lies inside [from, to)
function worstWindow(ledger, step, item, from, to) {
  const rows = ledger.filter((r) => r.step === step && r.t >= from && r.t < to && !productive(r, item))
  let best = 0
  for (let a = 0; a < rows.length; a++) {
    if (rows[a].t + HOUR > to) break                      // only full windows
    let n = 0
    for (let b = a; b < rows.length && rows[b].t - rows[a].t < HOUR; b++) n++
    best = Math.max(best, n)
  }
  return best
}
// M2: from `from` to the first productive run of the step (null = never)
function recovery(ledger, step, item, from) {
  const r = ledger.find((x) => x.step === step && x.t >= from && productive(x, item))
  return r ? r.t - from : null
}
// M3: runs of a chore, the longest gap between them, and the emptiest full hour, all inside [from, to)
function chore(ledger, step, from, to) {
  const ts = ledger.filter((r) => r.step === step && r.t >= from && r.t < to).map((r) => r.t)
  let gap = 0, prev = from
  for (const t of ts) { gap = Math.max(gap, t - prev); prev = t }
  gap = Math.max(gap, to - prev)
  let minPerHour = Infinity
  for (let h = from; h + HOUR <= to; h += HOUR) minPerHour = Math.min(minPerHour, ts.filter((t) => t >= h && t < h + HOUR).length)
  return { runs: ts.length, maxGapMin: Math.round(gap / MIN * 10) / 10, minPerHour: minPerHour === Infinity ? null : minPerHour }
}

// plays one world on one seed -> { ledger, reachedHorizon, restarts, leaks }
async function play(policy, w, { seed, horizonMs, restartEveryMs = 0 }) {
  const Sim = sim(policy)
  const r = await Sim.play({ ...w.scenario, horizonMs }, { seed, restartEveryMs, maxSteps: Math.ceil(horizonMs / MIN) * 40 })
  const note = r.notes.find((x) => x && 'reachedHorizon' in x) || {}
  return { ledger: r.ledger, reachedHorizon: !!note.reachedHorizon, restarts: note.restarts || 0, leaks: r.boundary.leaks.length }
}

module.exports = { ROOT, MIN, HOUR, T0, SEEDS, MUTANTS, sim, cleanup, world, play, worstWindow, recovery, chore, productive }
