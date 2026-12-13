'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { gzipSync } = require('node:zlib')
const { createHash } = require('node:crypto')
const { blank, fileFor } = require('../brain/memory/world/store')
const { ROOT_MARKER, fingerprint } = require('../tools/offline/lib/campaign')
const { DEV } = require('../tools/offline/worlds')
const { inspect } = require('../tools/offline/wood-preflight')

const uuid = 'd4f37012-407e-327e-93d2-d5379f8c5beb'
const sha = b => createHash('sha256').update(b).digest('hex')
function playerData() {
  const str = s => Buffer.concat([Buffer.from([0, s.length]), Buffer.from(s)])
  const pos = Buffer.alloc(24)
  ;[0.5, 64, 0.25].forEach((v, i) => pos.writeDoubleBE(v, i * 8))
  return gzipSync(Buffer.concat([Buffer.from([10, 0, 0, 9]), str('Inventory'), Buffer.from([10, 0, 0, 0, 0, 8]),
    str('Dimension'), str('minecraft:overworld'), Buffer.from([11]), str('UUID'), Buffer.from([0, 0, 0, 4]),
    Buffer.from(uuid.replaceAll('-', ''), 'hex'), Buffer.from([9]), str('Pos'), Buffer.from([6, 0, 0, 0, 3]), pos, Buffer.from([0])]))
}

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wood-preflight-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const dir = path.join(root, 'demo'), cp = path.join(dir, 'checkpoints', '000002')
  const write = (f, obj) => {
    fs.mkdirSync(path.dirname(f), { recursive: true })
    fs.writeFileSync(f, Buffer.isBuffer(obj) ? obj : JSON.stringify(obj))
  }
  write(path.join(root, ROOT_MARKER), { marker: 'mc-offline-campaigns', schema: 1 })
  const now = Date.now(), id = 'abc123456789abcd', worldId = 'campaign:' + id + ':1'
  const { set, ...world } = DEV[2]
  const config = { kind: 'offline-bed-campaign', scenario: 'grove-fresh-start', bot: 'ozo', world, fixture: 'synthetic' }
  const c = { schema: 1, marker: 'mc-offline-campaign', name: 'demo', id, epoch: 1, agentStateVersion: 1,
    agents: { ozo: { username: 'OzoOffline' } }, config, configFingerprint: fingerprint(config), nextSeq: 3,
    lastSavedAt: new Date(now).toISOString(), world: { seed: String(world.seed), terrain: world.terrain, gameVersion: '1.21.6', levelName: 'world' } }
  const map = blank({ id: worldId }, 'ozogo444', now)
  const leg = (x, secs) => ({ a: [0, 64, 0], b: [x, 64, 0], dim: 'overworld', n: 2, ok: 2,
    min: secs, max: secs, secs, t: now - 46 * 60000 })
  const rev = leg(16, 6)
  map.legs = [{ ...rev, a: rev.b, b: rev.a }, leg(16, 12), leg(-20, 7)]
  for (const x of [16, -20]) map.cells['overworld|' + x + '|64|0'] = { st: 'p', k: 'oak_log', r: 'wood' }
  const rel = fileFor('agents/ozo/memory', worldId, 'ozogo444').split(path.sep).join('/')
  function save(data = playerData()) {
    write(path.join(dir, 'campaign.json'), c)
    const files = {}
    for (const [key, buf] of [['world/playerdata/' + uuid + '.dat', data], [rel, Buffer.from(JSON.stringify(map))]]) {
      write(path.join(cp, key), buf)
      files[key] = { size: buf.length, sha256: sha(buf) }
    }
    const fields = { files, dirs: [], clock: {}, campaign: id, epoch: 1, seq: 2, world: c.world, agents: c.agents }
    write(path.join(cp, 'manifest.json'), { ...fields, schema: 1, marker: 'mc-offline-checkpoint', name: 'demo',
      agentStateVersion: 1, config, configFingerprint: c.configFingerprint, digest: fingerprint(fields), createdAt: c.lastSavedAt })
  }
  save()
  return { root, cp, dir, map, c, save, file: path.join(cp, rel), run: () => inspect(root, 'demo', now) }
}

test('CLI reads only the latest synthetic save and leaves it unchanged', t => {
  const f = fixture(t)
  const snapshot = () => fs.readdirSync(f.root, { recursive: true }).map(p => {
    const file = path.join(f.root, p)
    return [p, fs.statSync(file).mtimeMs, fs.statSync(file).isFile() && sha(fs.readFileSync(file))]
  })
  const before = snapshot()
  const proc = spawnSync(process.execPath, [require.resolve('../tools/offline/wood-preflight'), '--root', f.root, '--campaign', 'demo'], { encoding: 'utf8' })
  assert.equal(proc.status, 0, proc.stdout + proc.stderr)
  const r = JSON.parse(proc.stdout)
  assert.deepEqual(snapshot(), before)
  assert.deepEqual(r.from, { x: 0.5, y: 64, z: 0.25 })
  assert.equal(r.seq, 2)
  assert.equal(r.now.verdict, 'possible')
  assert.equal(r.now.pair.marginSeconds, 5)
  assert.equal(r.now.matches[0].maskedByReverse, true)
  assert.equal(r.plus15.walks[0].ageMs - r.now.walks[0].ageMs, 900000)
  assert.equal(r.plus15.verdict, 'insufficient record')
  if (process.env.WOOD_SYNTH_DEMO === '1') console.log(proc.stdout)
})

test('inclusive age and range, sample, failure, direction, distance and margin gates', t => {
  const f = fixture(t), l = f.map.legs[1]
  for (const row of f.map.legs) row.t += 60000
  l.max = 18
  f.save()
  assert.equal(f.run().plus15.verdict, 'possible')
  const original = { ...l }
  for (const change of [{ max: 19 }, { min: 11, max: 12 }, { n: 3 }, { ok: 1, n: 1 },
    { n: 501, ok: 500 }, { a: [-8, 64, 0] }, { dim: 'the_end' }, { t: l.t + 3600000 }]) {
    Object.assign(l, original, change)
    f.save()
    assert.equal(f.run().now.verdict, 'insufficient record')
  }
})

test('reject a five-second saving when the alternative exceeds 12 seconds', t => {
  const f = fixture(t)
  const [, base, alt] = f.map.legs
  Object.assign(base, { min: 18, max: 18, secs: 18 })
  Object.assign(alt, { min: 13, max: 13, secs: 13 })
  f.save()
  assert.equal(f.run().now.verdict, 'insufficient record')
  Object.assign(alt, { min: 12, max: 12, secs: 12 })
  f.save()
  assert.equal(f.run().now.verdict, 'possible')
})

test('walks alone, duplicate columns, depletion and incorrect order cannot establish a pair', t => {
  const f = fixture(t)
  f.map.cells['overworld|-20|64|0'].st = 'd'
  f.map.cells['overworld|16|65|0'] = { k: 'oak_log', st: 'p' }
  f.save()
  assert.equal(f.run().now.supportedColumns, 1)
  assert.equal(f.run().now.verdict, 'unknown')
  f.map.cells = { 'overworld|-15|64|0': { st: 'p', k: 'oak_log' }, 'overworld|16|64|0': { st: 'p', k: 'oak_log' } }
  f.save()
  assert.equal(f.run().now.verdict, 'unknown')
  f.map.cells = {}
  f.save()
  assert.equal(f.run().now.verdict, 'unknown')
})

test('reject mismatches, malformed NBT, expansion, oversized maps and other worlds', t => {
  const f = fixture(t)
  for (const data of [gzipSync(Buffer.from([10, 0, 0, 9, 0, 0, 1, 127, 255, 255, 255])), gzipSync(Buffer.alloc(3 << 20))]) {
    f.save(data)
    assert.throws(f.run)
  }
  f.map.world.id = 'other'
  f.save()
  assert.throws(f.run, /identity/)
  f.map.world.id = 'campaign:' + f.c.id + ':1'
  f.map.legs = Array(401).fill(f.map.legs[1])
  f.save()
  assert.throws(f.run, /collections/)
  f.c.config.world.seed++
  f.c.configFingerprint = fingerprint(f.c.config)
  f.save()
  assert.throws(f.run, /development/)
})

test('no fallback, repair or link traversal', t => {
  const f = fixture(t)
  assert.throws(() => inspect(f.root, '../demo'), /invalid/)
  assert.throws(() => inspect(path.join(f.root, '.minecraft'), 'demo'), /live/)
  const lock = path.join(f.dir, 'segment.lock')
  fs.writeFileSync(lock, 'stale')
  assert.throws(f.run, /busy/)
  assert.equal(fs.readFileSync(lock, 'utf8'), 'stale')
  fs.unlinkSync(lock)
  fs.linkSync(f.file, path.join(f.root, 'alias'))
  assert.throws(f.run, /unsafe/)
  fs.unlinkSync(path.join(f.root, 'alias'))
  fs.appendFileSync(f.file, ' ')
  assert.throws(f.run)
  const next = path.join(f.dir, 'checkpoints', '000003')
  fs.symlinkSync(f.cp, next, 'junction')
  assert.throws(f.run, /ambiguous/)
  assert.throws(() => inspect(next, 'demo'), /linked/)
})
