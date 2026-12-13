// What a run is, written down: the manifest. It goes into the run's artifacts (runs/<id>/manifest.json and result.json) and its keys are the cache keys.
//
//   conditionKey  the INITIAL CONDITIONS: scenario, world seed and terrain, the exact stage (hash of every command, the bag, the clock), the time limit.
//                 Independent of the code under test, so a baseline run and a candidate run of the same world carry the same one: that is what pairs them.
//   runKey        everything that can change the result: conditionKey + the code (commit) + the bot profile + dependency versions (node, Java, server jar, the packages
//                 the bot loads) + the repeat index + how the bot's random numbers were seeded + the bed's own version. A cached result is reused only for the same runKey.
//
// The bot's own decisions are not replayed (a real bot against a real server is not deterministic, whatever the seed); what is replayed is where it starts.
'use strict'
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { spawnSync } = require('child_process')

const SCHEMA = 1
const sha = (s, n = 40) => crypto.createHash('sha1').update(s).digest('hex').slice(0, n)
function canonical(v) {
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']'
  if (v && typeof v === 'object') return '{' + Object.keys(v).sort().filter(k => v[k] !== undefined).map(k => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}'
  return JSON.stringify(v === undefined ? null : v)
}
const hash = (v, n = 16) => sha(canonical(v), n)
const fileSha = (f) => { try { return sha(fs.readFileSync(f), 12) } catch { return null } }

// the initial conditions of one (scenario, world) at one time limit
// campaign (a campaign segment only): { id, epoch, from } = the campaign, its timeline and the checkpoint the segment resumes from (null: it starts the world). It is part of the initial
// conditions, so a resumed run never shares a key with a fresh run of the same seed; without a campaign the keys are exactly what they always were.
function conditions({ sc, world, plan, timeLimitSec, campaign }) {
  return { scenario: sc.name, world: { seed: world.seed, terrain: world.terrain, ores: world.ores && sc.ores ? world.ores : null }, fixture: plan.fixtureHash, timeLimitSec: Math.round(timeLimitSec), ...(campaign ? { campaign } : {}) }
}

// the bot profile the run plays with: which bot, and the hashes of its profile.json and seed files (a candidate that changes the profile is an intervention, and shows)
// Runtime experiment switches affect play even when the commit and profile file match.
function experimentFlags(env = process.env) {
  const flags = {}
  for (const key of ['AUTOPILOT_RETRY', 'AUTOPILOT_MISSIONS', 'AUTOPILOT_IRON_SEARCH', 'AUTOPILOT_IRON_REVISIT', 'BRAIN_SKILLCONTRACT', 'BOT_WORLDMEM', 'OFFLINE_WALK_TIMING', 'BOT_EXPERIENCE', 'BRAIN_TRACE', 'BOT_ROUTES', 'BOT_TRAVELNET', 'BRAIN_SKILLLEARN', 'AUTOPILOT_FORWARD', 'AUTOPILOT_WOOD_CHOICE', 'AUTOPILOT_PROPOSALS', 'AUTOPILOT_INTERESTS', 'AUTOPILOT_PROJECTS', 'AUTOPILOT_PROJECT_EXECUTE']) {
    if (env[key] != null) flags[key] = /^(1|0|true|false|on|off|shadow)$/i.test(env[key]) ? env[key] : 'other'
  }
  return flags
}
function profileInfo(codeDir, bot = 'ozo') {
  const cfg = path.join(codeDir, 'bots', bot), files = []
  const walk = (d, rel) => { try { for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) { const r = rel + '/' + e.name; if (e.isDirectory()) walk(path.join(d, e.name), r); else if (!/\.(key|local\.env)$/.test(e.name)) files.push([r, fileSha(path.join(d, e.name))]) } } catch { /* none */ } }
  walk(path.join(cfg, 'seed'), 'seed')
  return { bot, flags: experimentFlags(), profile: fileSha(path.join(cfg, 'profile.json')), seedFiles: files.length, seed: files.length ? hash(files, 12) : null }
}

let memoJar = null, memoJava = new Map()
function jarSha(jar) {
  try { const st = fs.statSync(jar); if (memoJar && memoJar.k === jar + st.size + st.mtimeMs) return memoJar.v; const v = crypto.createHash('sha1').update(fs.readFileSync(jar)).digest('hex'); memoJar = { k: jar + st.size + st.mtimeMs, v }; return v } catch { return null }
}
function javaVersion(java) {
  if (!java) return null
  if (memoJava.has(java)) return memoJava.get(java)
  const exe = process.platform === 'win32' ? java.replace(/javaw(\.exe)?$/i, 'java.exe') : java
  const r = spawnSync(exe, ['-version'], { encoding: 'utf8', timeout: 15000, windowsHide: true })
  const v = (String(r.stderr || r.stdout || '').split(/\r?\n/).map(s => s.trim()).find(Boolean) || null)
  memoJava.set(java, v); return v
}
// the packages the bot is declared to load and the versions actually installed in the borrowed node_modules (the run plays on those, whatever commit's code it is)
function depsInfo({ codeDir, modules, jar, java }) {
  let declared = {}; try { declared = JSON.parse(fs.readFileSync(path.join(codeDir, 'package.json'), 'utf8')).dependencies || {} } catch { /* none */ }
  const names = [...new Set([...Object.keys(declared), 'minecraft-protocol', 'minecraft-data', 'prismarine-chunk'])].sort()
  const resolved = {}
  for (const n of names) { try { resolved[n] = JSON.parse(fs.readFileSync(path.join(modules, n, 'package.json'), 'utf8')).version } catch { resolved[n] = null } }
  return { node: process.version, java: javaVersion(java), serverJarSha1: jarSha(jar), minecraft: '1.21.6', declaredHash: hash(declared, 12), lockHash: fileSha(path.join(codeDir, 'package-lock.json')), resolved }
}

// -> the manifest of one run. code: { commit, label, dirty }; botRandom: null (native Math.random) or the seed it is replaced with
function runManifest({ cond, code, profile, deps, repeatIndex = 0, botRandom = null, bedVersion, world, set = null, fresh = false }) {
  const conditionKey = hash(cond)
  const runKey = hash({ conditionKey, commit: code.commit, dirty: !!code.dirty, profile, deps, repeatIndex, botRandom, bedVersion, schema: SCHEMA })
  return { schema: SCHEMA, conditionKey, runKey, world: { id: world.id, set: world.set || set, seed: world.seed, terrain: world.terrain }, conditions: cond, code: { commit: code.commit, label: code.label, dirty: !!code.dirty }, profile, dependencies: deps,
    timeLimitSec: cond.timeLimitSec, repeatIndex, botRandom, bedVersion, fresh: !!fresh, ...(cond.campaign ? { campaign: cond.campaign } : {}) }
}

module.exports = { experimentFlags, SCHEMA, canonical, hash, conditions, profileInfo, depsInfo, runManifest, fileSha, jarSha, javaVersion }
