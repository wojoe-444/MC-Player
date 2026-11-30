// Where the offline bed keeps its state: one folder on this machine, outside every checkout (so the fixer's working copy, this repo and the scheduled job share it),
// by default ~/.mc-player-offline (MC_OFFLINE_DIR to move it). Nothing here is ever committed.
//   server.jar, bundler/          the Mojang server and its unpacked libraries
//   code/<sha>/                    a commit's bot code, from `git archive` (cached)
//   runs/<id>/                     one scenario run: result.json, the bot's flags and step log, the server log; the world is deleted after scoring
//   results.jsonl                  one suite per line (one code, a set of scenarios)
//   verdicts.jsonl                 one comparison per line: { candidate, baseline, verdict, why, ... }  <- the deployer reads this
//   requests.jsonl                 the deployer's asks: "judge <to> against <from>, the live bots were offline"
//   status.json                    the last scheduled run, and the current streak of skips with its reason (one counting row, not one row per skip)
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')

const defaultDir = (env = process.env) => env.MC_OFFLINE_DIR ? path.resolve(env.MC_OFFLINE_DIR) : path.join(os.homedir(), '.mc-player-offline')

function readJsonl(f) { try { return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map(l => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean) } catch { return [] } }
function append(f, rec) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.appendFileSync(f, JSON.stringify(rec) + '\n') }
function readJson(f, d) { try { return JSON.parse(fs.readFileSync(f, 'utf8')) } catch { return d } }
function writeJson(f, o) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f + '.tmp', JSON.stringify(o, null, 1)); fs.renameSync(f + '.tmp', f) }

const same = (a, b) => !!a && !!b && (a.startsWith(b) || b.startsWith(a)) && Math.min(a.length, b.length) >= 7

// a cached suite for this commit and exactly these scenarios at this scenario-file version
function cachedSuite(dir, { commit, scenarios, version }) {
  const want = [...scenarios].sort().join(',')
  return readJsonl(path.join(dir, 'results.jsonl')).reverse().find(s => s.commit && same(s.commit, commit) && s.version === version && s.complete && s.scenarios.map(x => x.scenario).sort().join(',') === want) || null
}
const saveSuite = (dir, s) => append(path.join(dir, 'results.jsonl'), s)
const saveVerdict = (dir, v) => append(path.join(dir, 'verdicts.jsonl'), v)

// for the deployer: the latest verdict about `candidate`, preferring one judged against `baseline`. -> { verdict, why, at, baseline } or null
function verdictFor(dir, candidate, baseline = null) {
  const all = readJsonl(path.join(dir, 'verdicts.jsonl')).filter(v => same(v.candidate, candidate) && v.verdict !== 'incomplete')
  if (!all.length) return null
  return [...all].reverse().find(v => baseline && same(v.baseline, baseline)) || all[all.length - 1]
}
function request(dir, rec) { const f = path.join(dir, 'requests.jsonl'); if (readJsonl(f).some(r => same(r.to, rec.to) && same(r.from, rec.from))) return false; append(f, { at: new Date().toISOString(), ...rec }); return true }
const requests = (dir) => readJsonl(path.join(dir, 'requests.jsonl'))

// a skipped scheduled run: the streak grows on the same reason, a new reason starts a new streak
function noteSkip(dir, reason, now = Date.now()) {
  const f = path.join(dir, 'status.json'), s = readJson(f, {})
  const streak = s.skip && s.skip.reason === reason ? { ...s.skip, count: s.skip.count + 1, last: new Date(now).toISOString() } : { reason, count: 1, first: new Date(now).toISOString(), last: new Date(now).toISOString() }
  writeJson(f, { ...s, skip: streak, lastCheck: new Date(now).toISOString() })
  return streak
}
function noteRun(dir, summary, now = Date.now()) { const f = path.join(dir, 'status.json'), s = readJson(f, {}); writeJson(f, { ...s, skip: null, lastCheck: new Date(now).toISOString(), lastRun: { at: new Date(now).toISOString(), ...summary } }) }

// a lock held by a dead process is stale at once (the deployer learned this the hard way: docs/guides/hands-off-loop-guide.md, "a stale lock")
function lock(dir, maxMs = 4 * 3600000) {
  const f = path.join(dir, 'bed.lock')
  try { const j = JSON.parse(fs.readFileSync(f, 'utf8')); let alive = true; try { process.kill(j.pid, 0) } catch (e) { alive = !!(e && e.code === 'EPERM') } if (alive && Date.now() - j.at < maxMs) return null } catch { /* none */ }
  fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(f, JSON.stringify({ pid: process.pid, at: Date.now() }))
  return () => { try { const j = JSON.parse(fs.readFileSync(f, 'utf8')); if (j.pid === process.pid) fs.unlinkSync(f) } catch { /* gone */ } }
}

module.exports = { defaultDir, readJsonl, readJson, writeJson, append, same, cachedSuite, saveSuite, saveVerdict, verdictFor, request, requests, noteSkip, noteRun, lock }
