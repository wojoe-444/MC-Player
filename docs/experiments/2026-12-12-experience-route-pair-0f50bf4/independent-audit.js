// Independent read-only audit of one route-dev workspace. Usage: node audit-route.js <workspace> <repo>
'use strict'
const fs = require('fs'), path = require('path'), crypto = require('crypto')
const ws = path.resolve(process.argv[2]), repo = path.resolve(process.argv[3])
const J = f => JSON.parse(fs.readFileSync(f, 'utf8'))
const L = f => fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : []
const walk = (d, out = []) => { if (!fs.existsSync(d)) return out; for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); e.isDirectory() ? walk(p, out) : out.push(p) } return out }
const A = { x: -28, y: 64, z: 0 }, B = { x: 28, y: 64, z: 0 }
const near = (pos, p) => pos && Math.hypot(pos[0] - p.x - 0.5, pos[2] - p.z - 0.5) <= 2 && Math.abs(pos[1] - p.y) < 0.25
const checks = []
const ok = (id, pass, detail) => { checks.push({ id, pass: !!pass, detail }); console.log((pass ? 'PASS ' : 'FAIL ') + id + (detail !== undefined ? ' :: ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : '')) }
const { waypointsOf } = require(path.join(repo, 'brain/nav/travel/follow.js'))
const nets = dir => walk(dir).filter(f => path.basename(f) === 'travel-network.json').map(f => ({ f, data: J(f) }))
const segsOf = dir => { const out = {}; for (const n of nets(dir)) Object.assign(out, (n.data.segments || (n.data.data && n.data.data.segments) || {})); return out }

// ---- training
const tr = path.join(ws, 'training'), tres = J(path.join(tr, 'result.json')), ttrace = L(path.join(tr, 'trace.jsonl'))
const keys = tres.verified
ok('training.verified-keys', keys && keys.length, keys)
ok('training.commit', tres.build.commit, tres.build.commit)
ok('training.digest-stable', tres.build.digest === tres.build.digestAfter)
const tdone = ttrace.filter(e => e.kind === 'done'), tsamp = ttrace.filter(e => e.kind === 'sample')
ok('training.train-done-ok', tdone.find(d => d.action === 'train')?.ok)
ok('training.return-done-ok', tdone.find(d => d.action === 'return')?.ok)
ok('training.server-at-B-after-train', near(tsamp.find(s => s.action === 'train')?.pos, B), tsamp.find(s => s.action === 'train')?.pos)
ok('training.server-at-A-after-return', near(tsamp.find(s => s.action === 'return')?.pos, A), tsamp.find(s => s.action === 'return')?.pos)
ok('training.no-death-or-edit', !ttrace.some(e => ['died', 'rule-breach'].includes(e.kind)))
const tsegs = segsOf(path.join(tr, 'bot/brain/state'))
const trainedSegs = keys.map(k => tsegs[k])
ok('training.segments-on-disk', trainedSegs.every(Boolean), Object.keys(tsegs))
for (const k of keys) { const s = tsegs[k]; if (!s) continue; const pts = s.points.map(p => Array.isArray(p) ? p : [p.x, p.y, p.z]); let hits = 0; for (let i = 1; i < pts.length; i++) for (let f = 0; f <= 1; f += 0.01) { const x = pts[i-1][0] + (pts[i][0]-pts[i-1][0])*f, z = pts[i-1][2] + (pts[i][2]-pts[i-1][2])*f; if (Math.floor(x) === 0 && Math.floor(z) >= -6 && Math.floor(z) <= 6) hits++ } const crossesX0 = pts[0][0] < 0 && pts[pts.length-1][0] > 0; ok('training.segment-goes-round-wall ' + k, crossesX0 && hits === 0, { points: pts.length, wallCellHits: hits, cornerNearX0: pts.filter(p => Math.abs(p[0]) < 2), from: pts[0], to: pts[pts.length - 1] }) }

// ---- experiment
const exp = path.join(ws, 'experiment'), plan = J(path.join(exp, 'experiment.json')), rep = J(path.join(exp, 'report.json'))
const pair = plan.pairs[0], fdir = path.join(exp, 'forks', pair.pairId), audit = J(path.join(fdir, 'audit.json'))
ok('fork.audit-ok', audit.ok, audit.checks.filter(c => !c.ok).map(c => c.id))
ok('plan.single-pair-order', plan.pairs.length === 1, { order: pair.order, pairId: pair.pairId })
const res = {}, trace = {}
for (const arm of ['retained', 'reset']) { res[arm] = J(path.join(exp, 'results', pair.pairId, arm + '.json')); trace[arm] = L(path.join(fdir, arm, 'scratch', 'trace.jsonl')) }
for (const arm of ['retained', 'reset']) {
  const r = res[arm], t = trace[arm]
  ok(arm + '.completed', r.status === 'completed', r.status + (r.reason ? ' ' + r.reason : ''))
  ok(arm + '.frozen-build', r.build.commit === plan.build.commit && r.build.digest === plan.build.digest && r.build.digestAfter === plan.build.digest && r.harness.buildDigestAfterRun === plan.build.digest, r.build.commit)
  ok(arm + '.state-hash-launch', r.harness.stateTreeHashBeforeRun === r.start.stateTreeHash, r.start.stateTreeHash)
  ok(arm + '.inventory-rcon', JSON.stringify(r.start.inventory) === JSON.stringify({ bread: 8 }), r.start.inventory)
  ok(arm + '.start-at-A-rcon', near(r.start.pos, A), r.start.pos)
  const sample = t.find(e => e.kind === 'sample' && e.action === 'probe'), goal = r.events.find(e => e.kind === 'goal')
  ok(arm + '.server-observed-arrival', near(sample?.pos, B) && goal && goal.source === 'RCON Pos', { pos: sample?.pos, t: sample?.t, goalT: goal?.t })
  ok(arm + '.no-death-or-edit', !t.some(e => ['died', 'rule-breach'].includes(e.kind)))
}
ok('pair.same-world-key', res.retained.start.worldKey === res.reset.start.worldKey, res.retained.start.worldKey)
ok('pair.same-inventory', JSON.stringify(res.retained.start.inventory) === JSON.stringify(res.reset.start.inventory))
ok('pair.same-limit', res.retained.limitSeconds === res.reset.limitSeconds, res.retained.limitSeconds)

// ---- actual waypoint use (retained)
const rt = trace.retained, ready = rt.find(e => e.kind === 'ready'), dec = rt.find(e => e.kind === 'decision')
ok('retained.reloaded-trained-keys', keys.every(k => ready.segments.includes(k)), ready.segments)
ok('retained.decision-planned-trained-keys', dec && dec.keys.length && dec.keys.every(k => keys.includes(k)), dec)
const used = rt.filter(e => e.kind === 'memory-used'), trav = rt.filter(e => e.kind === 'traverse')
ok('retained.memory-used-for-each-planned-key', dec && dec.keys.every(k => used.some(u => u.key === k)), used)
const rsegs = segsOf(path.join(fdir, 'retained', 'state'))
for (const u of used) {
  const s = rsegs[u.key]; if (!s) { ok('retained.waypoint-from-stored-line ' + u.key, false, 'segment missing in retained state'); continue }
  const wps = waypointsOf(s).map(p => Array.isArray(p) ? p : [p.x, p.y, p.z]).map(p => p.map(Math.floor))
  ok('retained.waypoint-from-stored-line ' + u.key, wps.some(w => w[0] === u.waypoint[0] && w[1] === u.waypoint[1] && w[2] === u.waypoint[2]), { dispatched: u.waypoint, firstStored: wps[0], n: wps.length })
}
ok('retained.traversed-planned-keys', dec && dec.keys.every(k => trav.some(x => x.edge === k)), trav)
const after = segsOf(path.join(fdir, 'retained', 'scratch', 'bot', 'brain', 'state'))
for (const k of keys) ok('retained.walk-recorded-after ' + k, after[k] && rsegs[k] && (after[k].ok || 0) > (rsegs[k].ok || 0), { before: rsegs[k] && rsegs[k].ok, after: after[k] && after[k].ok })

// ---- reset isolation
const st = trace.reset, rready = st.find(e => e.kind === 'ready'), rdec = st.find(e => e.kind === 'decision')
ok('reset.no-segments-at-ready', rready && rready.segments.length === 0, rready && rready.segments)
ok('reset.decision-empty', rdec && rdec.keys.length === 0, rdec)
ok('reset.no-memory-used', !st.some(e => e.kind === 'memory-used'))
const resetFiles = walk(path.join(fdir, 'reset', 'state'))
ok('reset.no-travel-network-file', !resetFiles.some(f => /travel-network\.json$/.test(f)), resetFiles.map(f => path.relative(path.join(fdir, 'reset', 'state'), f)))
const hay = resetFiles.map(f => fs.readFileSync(f, 'latin1')).join('\n')
ok('reset.no-trained-key-strings', keys.every(k => !hay.includes(k)))
const retFiles = walk(path.join(fdir, 'retained', 'state')).filter(f => /travel-network\.json$/.test(f))
const retHashes = new Set(retFiles.map(f => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex')))
ok('reset.no-copy-of-retained-network', !resetFiles.some(f => retHashes.has(crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex'))))
ok('report.complete', rep.probes[0].complete === 1, { complete: rep.probes[0].complete, primary: rep.probes[0].measures.find(m => m.role === 'primary') })

const summary = { workspace: ws, commit: plan.build.commit, digest: plan.build.digest, pairId: pair.pairId, order: pair.order, keys,
  seconds: { retained: res.retained.seconds, reset: res.reset.seconds }, passed: checks.filter(c => c.pass).length, failed: checks.filter(c => !c.pass).map(c => c.id), checks }
fs.writeFileSync(process.argv[4] || path.join(ws, 'independent-audit.json'), JSON.stringify(summary, null, 1))
console.log(`\n${summary.passed}/${checks.length} checks passed; seconds retained ${res.retained.seconds} reset ${res.reset.seconds}`)
process.exit(summary.failed.length ? 1 : 0)
