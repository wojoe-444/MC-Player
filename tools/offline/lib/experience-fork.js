// Frozen builds, read-only source campaigns and paired checkpoint forks for the matched experience experiment (issue #453). No server, no Minecraft.
//
//   buildDigest(codeDir)                          -> { digest, files, bytes }   what the bot would be given of this code (same filter as the bed's copyCode); two arms with one digest ran one build
//   treeHash(dir, { exclude })                    -> { hash, files: { rel: sha256 }, bytes }   a folder as content; refuses links, secrets and special files
//   fingerprint(dir) / sameFingerprint(a, b)      a folder as { rel: [size, mtimeMs] } and whether it changed (how "the source campaign was not modified" is checked)
//   readSource(storeRoot, name, seq?)             -> { ok, ... } opens ONE checkpoint of a campaign for reading only (no lock, no write, no repair, no quarantine)
//   freshState({ codeDir, bot, dir, ... })        the state folder a bot gets on its FIRST start from this build (profile, zone, seed files): what "reset" means
//   forkPair({ ... })                             two (or, for a placebo, two reset) arm folders from one checkpoint: same world bytes, same bag, memory kept in one and first-life in the other
//   auditFork(forkDir)                            re-checks a fork from the disk: no learned state in the reset arm, no equipment or terrain difference between arms
//
// Rules this module keeps: the source is only ever opened for reading, every write is inside the experiment folder (refused anywhere else), nothing is followed through a link, and a
// checkpoint is copied only if every byte hashes to what its manifest says (a damaged checkpoint is refused, never repaired: repairing would modify the source).
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const F = require('./campaign-fs')
const L = require('./campaign-lock')
const I = require('./campaign-identity')
const C = require('./code')

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex')
function canonical(v) { return Array.isArray(v) ? '[' + v.map(canonical).join(',') + ']' : v && typeof v === 'object' ? '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}' : JSON.stringify(v === undefined ? null : v) }
const KEEP = /^(profile|zone)\.json$/                         // the bot folder's own configuration (lib/campaign-run.js KEEP_FILES): the code and the arena, never memory
const fail = (code, reason, extra) => ({ ok: false, code, reason, ...extra })

// ---- content hashes
function treeHash(dir, { exclude = [] } = {}) {
  const w = F.walk(dir, { exclude })
  if (w.problems.length) throw new Error(`${dir}: ${w.problems.slice(0, 4).map(p => `${p.rel} (${p.code})`).join(', ')}`)
  const files = {}
  let bytes = 0
  for (const f of w.files) { files[f.rel] = F.hashFile(path.join(dir, ...f.rel.split('/'))); bytes += f.size }
  const lines = Object.keys(files).sort().map(r => `${r}\0${files[r]}`)
  return { hash: sha(lines.join('\n') + '\n' + w.dirs.slice().sort().join('\n')), files, bytes }
}

// the bot's code as the bed hands it over (lib/code.js copyCode filter): the digest covers what runs, not docs, the app or node_modules
function buildDigest(codeDir) {
  const t = treeHash(codeDir, { exclude: [{ test: (rel) => C.skipRel(rel) || /(^|\/)\.git(\/|$)/.test(rel) }] })
  if (!t.files['join.js']) throw new Error(`${codeDir} has no join.js: not a bot's code folder`)
  return { digest: t.hash, files: Object.keys(t.files).length, bytes: t.bytes }
}

function fingerprint(dir) {
  const w = F.walk(dir)
  const out = {}
  for (const f of w.files) out[f.rel] = [f.size, f.mtimeMs]
  for (const p of w.problems) out[p.rel] = [p.code]
  return out
}
function diffFingerprint(a, b) {
  const out = []
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (!a[k]) out.push({ path: k, change: 'added' })
    else if (!b[k]) out.push({ path: k, change: 'removed' })
    else if (JSON.stringify(a[k]) !== JSON.stringify(b[k])) out.push({ path: k, change: 'modified' })
  }
  return out
}
const fingerprintDigest = (fp) => sha(canonical(fp))

// ---- a source campaign checkpoint, read only
const checkpointDigest = (m) => sha(canonical({ files: m.files, dirs: m.dirs, clock: m.clock, campaign: m.campaign, epoch: m.epoch, seq: m.seq, world: m.world, agents: m.agents }))
const pad6 = (n) => String(n).padStart(6, '0')

// -> { ok, name, dir, campaign, seq, cpDir, manifest, valid: [seq...] } | { ok: false, code, reason }
// A campaign that a segment is running, or whose lock holder cannot be proven dead, is refused: a world being written cannot be copied.
function readSource(storeRoot, name, want = null, { alive = L.defaultAlive } = {}) {
  const root = path.resolve(storeRoot)
  if (F.isLivePath(root)) return fail('live-path', `${root} is inside a live game folder`)
  if (!fs.existsSync(path.join(root, '.mc-offline-campaigns.json'))) return fail('not-a-store', `${root} is not a campaign store (no .mc-offline-campaigns.json)`)
  if (!/^[a-z0-9][a-z0-9_-]{0,47}$/.test(String(name))) return fail('invalid-name', `bad campaign name ${name}`)
  const dir = path.join(root, name), camp = F.readJson(path.join(dir, 'campaign.json'))
  if (!camp || camp.marker !== 'mc-offline-campaign' || camp.name !== name) return fail('no-campaign', `no readable campaign ${name} in ${root}`)
  for (const lock of ['campaign.lock', 'segment.lock']) {
    const h = F.readJson(path.join(dir, lock))
    if (h && (h.host !== os.hostname() || alive(h.pid))) return fail('in-use', `campaign ${name} is in use (${lock}: pid ${h.pid}, ${h.purpose || 'unknown purpose'}); a running world cannot be copied`)
  }
  const cps = path.join(dir, 'checkpoints'), valid = []
  let names = []; try { names = fs.readdirSync(cps) } catch { /* none */ }
  for (const n of names.filter(x => /^\d{6}$/.test(x)).sort()) {
    const m = F.readJson(path.join(cps, n, 'manifest.json'))
    if (!m || m.marker !== 'mc-offline-checkpoint' || m.seq !== +n || m.campaign !== camp.id || m.epoch !== camp.epoch) continue
    let ok = true
    for (const [rel, f] of Object.entries(m.files || {})) { let st; try { st = fs.lstatSync(path.join(cps, n, ...rel.split('/'))) } catch { ok = false; break } if (!st.isFile() || st.size !== f.size) { ok = false; break } }
    if (ok) valid.push(+n)
  }
  if (!valid.length) return fail('no-checkpoint', `campaign ${name} has no readable checkpoint of its current epoch`)
  const seq = want == null ? Math.max(...valid) : Number(want)
  if (!valid.includes(seq)) return fail('no-such-checkpoint', `campaign ${name} has no readable checkpoint ${want} (has ${valid.join(', ')})`)
  const cpDir = path.join(cps, pad6(seq)), manifest = F.readJson(path.join(cpDir, 'manifest.json'))
  if (manifest.digest !== checkpointDigest(manifest)) return fail('digest-mismatch', `checkpoint ${seq} of ${name}: the manifest does not match its own digest`)
  return { ok: true, name, dir, campaign: camp, seq, cpDir, manifest, valid }
}

// the files of one subfolder of a checkpoint ('world', 'agents/ozo') as they stand on disk, and what the manifest says they are
function manifestSlice(m, sub) {
  const out = {}, pre = sub + '/'
  for (const [rel, f] of Object.entries(m.files)) if (rel.startsWith(pre)) out[rel.slice(pre.length)] = f.sha256
  return out
}

// copies one subfolder of a checkpoint to dst and proves the copy equals what the manifest says. Throws on any difference. -> { hash, files, bytes }
function copySlice(src, dst, manifest, sub, guardInside) {
  guardInside(dst)
  const srcDir = path.join(src, ...sub.split('/')), w = F.walk(srcDir)
  if (w.problems.length) throw new Error(`${sub}: ${w.problems.slice(0, 3).map(p => `${p.rel} (${p.code})`).join(', ')}`)
  const want = manifestSlice(manifest, sub), have = new Set(w.files.map(f => f.rel))
  for (const rel of Object.keys(want)) if (!have.has(rel)) throw new Error(`${sub}/${rel} is in the manifest but not on disk`)
  for (const rel of have) if (!want[rel]) throw new Error(`${sub}/${rel} is on disk but not in the manifest`)
  const table = F.copyFiles(srcDir, dst, w)
  for (const [rel, v] of Object.entries(table)) if (v.sha256 !== want[rel]) throw new Error(`${sub}/${rel}: the copy does not match the manifest's hash`)
  return treeHash(dst)
}

// ---- the first-life state ("reset"): what the build gives a bot that has never played
// freshStateDir: a folder that already is that state (plain files only). Otherwise the bed's own prepareBot makes a bot folder from the frozen code and its brain/state is taken.
function freshState({ codeDir, bot = 'ozo', dir, freshStateDir = null, workDir, now = Date.now }) {
  fs.mkdirSync(path.dirname(dir), { recursive: true })
  if (fs.existsSync(dir)) throw new Error(`${dir} already exists`)
  let src, cleanup = () => {}
  if (freshStateDir) src = path.resolve(freshStateDir)
  else {
    const botDir = path.join(workDir, 'fresh-bot-' + now().toString(36)), modules = path.join(workDir, 'no-modules')
    fs.mkdirSync(modules, { recursive: true })
    C.prepareBot(botDir, { codeDir, bot, modules })
    src = path.join(botDir, 'brain', 'state')
    cleanup = () => { C.removeTree(botDir); F.removeInside(workDir, modules) }
  }
  try {
    const w = F.walk(src)
    if (w.problems.length) throw new Error(`fresh state ${src}: ${w.problems.slice(0, 3).map(p => `${p.rel} (${p.code})`).join(', ')}`)
    F.copyFiles(src, dir, w)
    return { ...treeHash(dir), dir }
  } finally { cleanup() }
}

// ---- what the retained arm holds that a first life does not
function learned(retained, fresh) {
  const files = Object.keys(retained.files).filter(r => !KEEP.test(r) && fresh.files[r] !== retained.files[r]).sort()
  return { files, shas: files.map(r => retained.files[r]), count: files.length }
}
const TOKEN = /[A-Za-z0-9_][A-Za-z0-9_:>.#@/-]{5,}/g
function readText(file) { try { const b = fs.readFileSync(file); return b.length <= 2 * 1024 * 1024 && !b.includes(0) ? b.toString('utf8') : null } catch { return null } }
function tokensOf(dir, rels) { const out = new Set(); for (const r of rels) { const t = readText(path.join(dir, ...r.split('/'))); if (t) for (const m of t.match(TOKEN) || []) out.add(m) } return out }
// strings that only the learned files carry (not the first-life state): what must not be found in a reset arm
function learnedTokens(retainedDir, learnedRels, freshDir, freshRels) {
  const own = tokensOf(retainedDir, learnedRels), common = tokensOf(freshDir, freshRels)
  return [...own].filter(t => !common.has(t)).sort().slice(0, 8000)
}
// do the declared exposure keys appear in the retained arm's learned files? -> { status: 'verified'|'missing'|'unverified', keys: [{ key, found }] }
function exposureOf(keys, retainedDir, learnedRels) {
  if (!keys || !keys.length) return { status: 'unverified', keys: [] }
  const text = learnedRels.map(r => readText(path.join(retainedDir, ...r.split('/'))) || '').join('\n')
  const found = keys.map(k => ({ key: k, found: text.includes(k) }))
  return { status: found.every(k => k.found) ? 'verified' : 'missing', keys: found }
}

// ---- the fork
const inside = (expDir) => (target) => { if (!F.isInside(expDir, target)) throw new Error(`refusing to write ${target}: not inside the experiment folder ${expDir}`) }

// pair: { pairId, kind: 'pair' | 'placebo', probe: { id, stage, limitSeconds }, source: readSource result, agent: id, exposureKeys, transfer?: { world, bag } }
// -> { ok, forkDir, fork } | { ok: false, code, reason }.  Disk limits are checked first (bytes of the copies against maxBytes and the free space).
function forkPair({ expDir, pair, source, fresh, agent = 'ozo', maxBytes = 2 * 1024 ** 3, minFreeBytes = 5000 * 1048576, freeBytes = (d) => { try { const s = fs.statfsSync(d); return s.bavail * s.bsize } catch { return null } }, now = Date.now }) {
  const guard = inside(path.resolve(expDir)), forkDir = path.join(expDir, 'forks', pair.pairId)
  guard(forkDir)
  if (F.isLivePath(forkDir)) return fail('live-path', 'the experiment folder is inside a live game folder')
  if (fs.existsSync(forkDir)) return fail('exists', `${forkDir} already exists`)
  const m = source.manifest, agentSub = `agents/${agent}`
  if (!m.agents || !m.agents[agent]) return fail('agent-missing', `checkpoint ${source.seq} of ${source.name} holds no state for agent ${agent}`)
  const withWorld = pair.probe.stage.world === 'fork'
  const arms = pair.kind === 'placebo' ? ['reset', 'reset-b'] : ['reset', 'retained']
  const worldBytes = withWorld ? Object.entries(m.files).filter(([r]) => r.startsWith('world/')).reduce((s, [, f]) => s + f.size, 0) : 0
  const stateBytes = Object.entries(m.files).filter(([r]) => r.startsWith(agentSub + '/')).reduce((s, [, f]) => s + f.size, 0) + fresh.bytes
  const need = (worldBytes + stateBytes) * arms.length
  if (need > maxBytes) return fail('too-large', `a pair needs ${need} bytes, over the ${maxBytes} byte limit`)
  const free = freeBytes(expDir)
  if (free == null) return fail('disk-unknown', 'could not read the free disk space; refusing to write')
  if (free - need < minFreeBytes) return fail('disk-low', `${Math.floor(free / 1048576)} MB free; a ${Math.ceil(need / 1048576)} MB fork must leave ${Math.floor(minFreeBytes / 1048576)} MB`)
  try {
    const out = { schema: 1, pairId: pair.pairId, kind: pair.kind, probe: pair.probe.id, createdAt: new Date(now()).toISOString(),
      source: { name: source.name, seq: source.seq, manifestDigest: m.digest, clock: m.clock, world: m.world, provenance: m.provenance && { code: m.provenance.code || null, scenario: m.provenance.scenario || null, segment: m.provenance.segment || null } },
      freshTreeHash: fresh.hash, arms: {} }
    // the state of each arm
    let retained = null
    if (arms.includes('retained')) {
      const dst = path.join(forkDir, 'retained', 'state')
      const t = copySlice(source.cpDir, dst, m, agentSub, guard)
      for (const rel of Object.keys(fresh.files)) if (KEEP.test(rel)) { guard(path.join(dst, rel)); fs.copyFileSync(path.join(fresh.dir, ...rel.split('/')), path.join(dst, ...rel.split('/'))) }   // profile and zone: the code's and the arena's, as in a resume
      retained = treeHash(dst)
      const l = learned(retained, fresh)
      out.learned = { count: l.count, files: l.files, shas: l.shas }
      out.exposure = exposureOf(pair.exposureKeys, dst, l.files)
      out.tokens = learnedTokens(dst, l.files, fresh.dir, Object.keys(fresh.files)).length
      out.arms.retained = { stateTreeHash: retained.hash, stateFiles: Object.keys(retained.files).length, stateBytes: retained.bytes }
    }
    for (const a of arms.filter(x => x !== 'retained')) {
      const dst = path.join(forkDir, a, 'state')
      guard(dst); fs.mkdirSync(dst, { recursive: true })
      const w = F.walk(fresh.dir); F.copyFiles(fresh.dir, dst, w)
      const t = treeHash(dst)
      out.arms[a] = { stateTreeHash: t.hash, stateFiles: Object.keys(t.files).length, stateBytes: t.bytes }
    }
    // the world of each arm: one checkpoint, byte for byte (a fork probe) or one declared new world (a transfer probe)
    let expectedInventory = null, inventorySource = null, worldKey
    if (withWorld) {
      for (const a of arms) {
        const t = copySlice(source.cpDir, path.join(forkDir, a, 'world'), m, 'world', guard)
        out.arms[a].worldTreeHash = t.hash; out.arms[a].worldBytes = t.bytes
      }
      const hashes = new Set(arms.map(a => out.arms[a].worldTreeHash))
      if (hashes.size !== 1) throw new Error('the arms\' world copies differ')
      worldKey = 'world:' + [...hashes][0]
      const uname = m.agents[agent].username
      if (uname) {
        const pd = I.readPlayerData(path.join(forkDir, arms[0], 'world'), require('./agents').offlineUuid(uname))
        if (pd.ok) { expectedInventory = pd.inventory; inventorySource = 'playerdata' }
      }
      if (!expectedInventory && m.provenance && m.provenance.stop && m.provenance.stop.inventory) { expectedInventory = m.provenance.stop.inventory; inventorySource = 'checkpoint provenance' }
    } else {
      const t = pair.transfer || {}
      const spec = { world: t.world || null, bag: t.bag || {} }
      worldKey = 'new:' + sha(canonical(spec)).slice(0, 32)
      expectedInventory = spec.bag; inventorySource = 'declared bag of the new world'
      out.newWorld = spec
    }
    out.expected = { inventory: expectedInventory, inventorySource, worldKey, limitSeconds: pair.probe.limitSeconds, blocks: m.provenance && m.provenance.stop && m.provenance.stop.blocks || null }
    F.atomicWriteJson(path.join(forkDir, 'fork.json'), out)
    return { ok: true, forkDir, fork: out }
  } catch (e) {
    try { F.removeInside(path.resolve(expDir), forkDir) } catch { /* the next run reports the leftover */ }
    return fail('fork-failed', e && e.message || String(e))
  }
}

// ---- the audit: from the disk, not from what the fork said about itself
// arms: audit only these arms (a resumed pair: the arms that have already played have changed folders, by playing); default every arm of the fork
function auditFork(forkDir, { fresh, arms: only = null }) {
  const fork = F.readJson(path.join(forkDir, 'fork.json')), checks = [], add = (id, ok, detail) => checks.push({ id, ok: !!ok, ...detail })
  if (!fork) return { ok: false, checks: [{ id: 'fork.json readable', ok: false }] }
  const arms = Object.keys(fork.arms).filter(a => !only || only.includes(a))
  const state = {}
  for (const a of arms) { try { state[a] = treeHash(path.join(forkDir, a, 'state')) } catch (e) { add(`${a} state folder is plain files`, false, { reason: e.message }) } }
  if (state.reset) add('reset arm holds exactly the first-life state', state.reset.hash === fork.freshTreeHash && state.reset.hash === fork.arms.reset.stateTreeHash, { now: state.reset.hash.slice(0, 12), fresh: fork.freshTreeHash.slice(0, 12) })
  if (state['reset-b']) add('placebo arm holds exactly the first-life state', state['reset-b'].hash === fork.freshTreeHash, {})
  if (state.retained) add('retained arm holds exactly the checkpoint\'s state', state.retained.hash === fork.arms.retained.stateTreeHash, {})
  // no learned file, by content, anywhere in a reset-side arm (it may legitimately hold a file with the same name only when the first-life state has the same bytes)
  if (fork.learned) {
    const shas = new Set(fork.learned.shas)
    for (const a of arms.filter(x => x !== 'retained')) {
      if (!state[a]) continue
      const hit = Object.entries(state[a].files).filter(([rel, h]) => shas.has(h) && fresh.files[rel] !== h).map(([r]) => r)
      add(`no learned file (by content) in the ${a} arm`, !hit.length, hit.length ? { files: hit.slice(0, 5) } : {})
    }
    if (state.retained) {
      const toks = learnedTokens(path.join(forkDir, 'retained', 'state'), fork.learned.files, fresh.dir, Object.keys(fresh.files))
      for (const a of arms.filter(x => x !== 'retained')) {
        if (!state[a]) continue
        const text = Object.keys(state[a].files).map(r => readText(path.join(forkDir, a, 'state', ...r.split('/'))) || '').join('\n')
        const hit = toks.filter(t => text.includes(t))
        add(`no learned string in the ${a} arm (${toks.length} strings only the learned files carry)`, !hit.length, hit.length ? { strings: hit.slice(0, 5) } : {})
      }
    }
  }
  // same terrain
  const worlds = arms.map(a => fork.arms[a].worldTreeHash).filter(Boolean)
  if (!arms.length) add('there is an arm left to audit', true, {})
  else if (worlds.length) {
    let ok = worlds.length === arms.length
    const now = {}
    for (const a of arms) { try { now[a] = treeHash(path.join(forkDir, a, 'world')).hash } catch { ok = false } }
    ok = ok && new Set(Object.values(now)).size === 1 && 'world:' + Object.values(now)[0] === fork.expected.worldKey
    add('the arms\' worlds are byte-identical and are the recorded checkpoint world', ok, {})
  } else add('both arms start in the same declared new world', !!fork.newWorld && fork.expected.worldKey.startsWith('new:'), {})
  // separate, plain, and not inside the source
  const real = arms.map(a => path.resolve(forkDir, a))
  add('arm folders are separate', real.every((p, i) => real.every((q, j) => i === j || (!p.startsWith(q + path.sep) && !q.startsWith(p + path.sep)))), {})
  add('nothing in the fork is a link or a secret', (() => { try { for (const a of arms) F.walk(path.join(forkDir, a)).problems.forEach(p => { throw new Error(p.rel) }); return true } catch { return false } })(), {})
  return { ok: checks.every(c => c.ok), checks, learnedCount: fork.learned ? fork.learned.count : null, exposure: fork.exposure || null }
}

module.exports = { KEEP, sha, canonical, treeHash, buildDigest, fingerprint, diffFingerprint, fingerprintDigest, checkpointDigest, readSource, copySlice, freshState, learned, learnedTokens, exposureOf, forkPair, auditFork, inside }
