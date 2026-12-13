'use strict'

const { isDeepStrictEqual: same } = require('util')
const { DEV } = require('../worlds')

function flags(arm) {
  if (!['on', 'off'].includes(arm)) throw Error('expected wood probe on or off')
  return { OFFLINE_WOOD_PROBE: '1', AUTOPILOT_WOOD_CHOICE: arm, BOT_WORLDMEM: '1' }
}

function validate(o) {
  const { campaign: c, woodProbe: p, manifest: m } = o
  const dev = DEV.some(({ set, ...world }) => same(world, o.world))
  if (!dev || !c || c.fresh || !Number.isSafeInteger(p.seq) || p.seq < 1 || c.from?.seq !== p.seq ||
      c.config.bot !== 'ozo' || c.config.bots || c.config.board || o.bot !== 'ozo' || o.bots ||
      !same(c.config.world, o.world) || o.sc.settlement || o.sc.projectTrial || o.field ||
      o.ignoreWorld || o.worldUp || o.guardEveryMs || o.ports || !o.commit || m.code.dirty || m.code.commit !== o.commit ||
      m.campaign?.id !== c.id || m.campaign?.epoch !== c.epoch || m.timeLimitSec !== 360 ||
      o.botRandom !== 741 || m.botRandom !== o.botRandom || m.campaign?.from !== p.seq ||
      Object.entries(flags(p.arm)).some(([k, v]) => m.profile.flags[k] !== v)) throw Error('invalid development wood replay')
}

function collect(rows, arm) {
  const steps = rows.filter(r => r.event === 'end')
  const started = rows.filter(r => r.event === 'start').length
  const attempts = steps.flatMap(s => s.attempts)
  const changed = attempts.filter(a => a.chosenSeconds && !same(a.nearest, a.chosen)).length
  const complete = rows[0]?.event === 'ready' && rows[0].arm === arm && rows.length === 1 + 2 * started &&
    started === steps.length && steps.every((s, i) => s.loaded === 'ok' && !s.incomplete && rows[2*i+1].event === 'start' &&
      rows[2*i+1].start === s.start && rows[2*i+1].step === s.step)
  return { arm, started, steps, attempts: attempts.length, changed, status: !complete ? 'incomplete' :
    changed ? 'changed choice' : arm === 'off' && attempts.length ? 'control' : 'no opportunity' }
}

const point = p => Array.isArray(p) && p.length === 3 && p.every(Number.isFinite)
function validStart(s) {
  return point(s?.pos) && [s.hp, s.food, s.day, s.deaths].every(Number.isFinite) &&
    s.inv && typeof s.inv === 'object' && !Array.isArray(s.inv)
}

function compare(off, on) {
  const controls = r => {
    const { profile, code, dependencies, conditionKey, botRandom, bedVersion } = r.manifest
    const { AUTOPILOT_WOOD_CHOICE, ...flags } = profile.flags
    return { profile: { ...profile, flags }, code, dependencies, conditionKey, botRandom, bedVersion, start: r.woodStart }
  }
  for (const [r, arm] of [[off, 'off'], [on, 'on']]) {
    if (r.error || r.aborted || !r.campaign?.resume?.ok || r.campaign.saved || r.campaign.stop !== 'time' || r.restarts ||
        !validStart(r.woodStart) || r.woodProbe?.arm !== arm || r.woodProbe.status === 'incomplete' ||
        r.manifest?.profile?.flags?.AUTOPILOT_WOOD_CHOICE !== arm) return 'incomplete'
  }
  if (!same(controls(off), controls(on))) return 'unmatched start'
  if (!on.woodProbe.changed) return 'no opportunity'
  const a = off.woodProbe.steps[0], b = on.woodProbe.steps[0]
  for (const step of [a, b]) {
    const attempt = step?.attempts?.[0]
    if (attempt && (!point(attempt.from) || !point(attempt.chosen) || !point(attempt.target) ||
        !attempt.visible?.length || !attempt.visible.every(point))) return 'incomplete'
  }
  const first = s => s && [s.step, s.origin, s.before, s.inventory, s.quota, s.attempts[0]?.from, s.attempts[0]?.visible]
  if (off.woodProbe.changed || !a?.attempts.length || !b?.attempts[0]?.chosenSeconds || !same(first(a), first(b)) ||
      same(a.attempts[0].target, b.attempts[0].target) || same(a.attempts[0].chosen, b.attempts[0].chosen)) return 'unmatched choice'
  return 'changed first choice'
}

module.exports = { flags, validate, collect, compare }
if (require.main === module) {
  const files = process.argv.slice(2)
  if (files.length !== 2) throw Error('expected off and on result files')
  const pair = files.map(f => JSON.parse(require('fs').readFileSync(f, 'utf8')))
  console.log(JSON.stringify({ comparison: compare(...pair), arms: pair.map(r => r.woodProbe) }, null, 2))
}
