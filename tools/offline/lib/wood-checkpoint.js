'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { isDeepStrictEqual: same } = require('node:util')
const { isLivePath } = require('./campaign-fs')
const { ROOT_MARKER, validName, fingerprint } = require('./campaign')
const { DEV } = require('../worlds')
const { scenarios } = require('../scenarios')
const { savedPosition } = require('./wood-player')
const { fileFor, VERSION, KIND } = require('../../../brain/memory/world/store')

// OfflinePlayer:OzoOffline and the lower-cased Ozo profile name respectively.
const uuid = 'd4f37012-407e-327e-93d2-d5379f8c5beb'
const player = 'ozogo444'
const check = (ok, reason) => { if (!ok) throw Error(reason) }
const positive = n => Number.isSafeInteger(n) && n > 0
const sha = bytes => createHash('sha256').update(bytes).digest('hex')

function directory(dir) {
  const root = path.parse(dir).root
  let here = root
  for (const part of dir.slice(root.length).split(path.sep)) {
    here = path.join(here, part)
    check(fs.lstatSync(here).isDirectory(), 'linked or invalid directory')
  }
  check(!isLivePath(fs.realpathSync.native(dir)), 'live directory')
  return dir
}

function read(file, limit) {
  directory(path.dirname(file))
  const st = fs.lstatSync(file)
  check(st.isFile() && st.nlink === 1 && st.size > 0 && st.size <= limit, 'unsafe file or size')
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0))
  try {
    const cur = fs.fstatSync(fd)
    check(cur.dev === st.dev && cur.ino === st.ino && cur.size === st.size && cur.nlink === 1, 'file changed')
    const buf = Buffer.alloc(st.size)
    check(fs.readSync(fd, buf) === st.size && fs.fstatSync(fd).size === st.size, 'short or changed file')
    return buf
  } finally { fs.closeSync(fd) }
}

function json(buf) {
  const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buf))
  function bound(v, depth) {
    check(depth <= 48, 'JSON too deep')
    if (v && typeof v === 'object') for (const key of Object.keys(v)) bound(v[key], depth + 1)
  }
  bound(value, 0)
  return value
}

function checkpoint(root, name) {
  check(typeof root === 'string' && root.length <= 512 && path.isAbsolute(root) &&
    !/^[\\/]{2}|[~\x00-\x1f]|[. ]([\\/]|$)/.test(root) &&
    !root.replace(/^[a-z]:[\\/]/i, '').includes(':') && validName(name), 'invalid campaigns root or name')
  const dir = path.resolve(root, name)
  check(!isLivePath(dir), 'live directory')
  const marker = json(read(path.join(root, ROOT_MARKER), 4096))
  check(marker.marker === 'mc-offline-campaigns' && marker.schema === 1, 'invalid store')
  function idle() {
    directory(dir)
    for (const f of ['segment.lock', 'campaign.lock', 'segment.lock.recovery', 'campaign.lock.recovery',
      'segment-open.json', 'restore-intent.json']) {
      check(!fs.lstatSync(path.join(dir, f), { throwIfNoEntry: false }), 'busy or interrupted campaign')
    }
  }
  idle()
  const metadata = () => read(path.join(dir, 'campaign.json'), 512 << 10)
  const before = metadata(), c = json(before), cfg = c.config
  const solo = agents => agents && Object.keys(agents).length === 1 && agents.ozo?.username === 'OzoOffline'
  check(c.marker === 'mc-offline-campaign' && c.schema === 1 && c.name === name &&
    typeof c.id === 'string' && /^[0-9a-f]{16}$/.test(c.id) && positive(c.epoch) &&
    c.agentStateVersion === 1 && solo(c.agents) && cfg.kind === 'offline-bed-campaign' &&
    cfg.bot === 'ozo' && !('bots' in cfg || 'board' in cfg || 'negotiate' in cfg) &&
    scenarios.some(s => s.name === cfg.scenario && !s.settlement && !s.projectTrial) &&
    DEV.some(({ set, ...w }) => same(w, cfg.world)) && c.world.seed === String(cfg.world.seed) &&
    c.world.terrain === cfg.world.terrain && c.world.levelName === 'world' && c.world.gameVersion === '1.21.6' &&
    c.configFingerprint === fingerprint(cfg), 'expected solo Ozo development campaign')

  const seq = c.nextSeq - 1
  check(positive(c.nextSeq) && positive(seq) && seq <= 999999, 'no committed checkpoint')
  const cps = directory(path.join(dir, 'checkpoints'))
  const handle = fs.opendirSync(cps)
  try {
    let count = 0
    for (let e; (e = handle.readSync());) {
      check(++count <= 1024 && e.isDirectory() && /^\d{6}$/.test(e.name) && Number(e.name) <= seq,
        'ambiguous checkpoint directory')
    }
  } finally { handle.closeSync() }
  const cp = path.join(cps, String(seq).padStart(6, '0'))
  const m = json(read(path.join(cp, 'manifest.json'), 4 << 20))
  const digestFields = ['files', 'dirs', 'clock', 'campaign', 'epoch', 'seq', 'world', 'agents']
  check(m.marker === 'mc-offline-checkpoint' && m.schema === 1 && m.name === name && m.campaign === c.id &&
    m.epoch === c.epoch && m.seq === seq && m.createdAt === c.lastSavedAt && Number.isFinite(Date.parse(m.createdAt)) &&
    m.agentStateVersion === 1 && solo(m.agents) && !m.shared && same(m.config, cfg) &&
    m.configFingerprint === c.configFingerprint && m.world.seed === c.world.seed && !m.world.trust &&
    m.world.gameVersion === c.world.gameVersion && m.world.levelName === c.world.levelName &&
    digestFields.every(k => Object.hasOwn(m, k)) &&
    m.digest === fingerprint(Object.fromEntries(digestFields.map(k => [k, m[k]]))), 'invalid latest manifest')
  function member(rel, limit) {
    const entry = m.files[rel]
    check(entry && positive(entry.size) && entry.size <= limit, 'missing or oversized checkpoint member')
    const bytes = read(path.join(cp, rel), entry.size)
    check(bytes.length === entry.size && sha(bytes) === entry.sha256, 'checkpoint member mismatch')
    return bytes
  }
  const from = savedPosition(member('world/playerdata/' + uuid + '.dat', 512 << 10), uuid)
  const id = 'campaign:' + c.id + ':' + c.epoch
  const map = json(member(fileFor('agents/ozo/memory', id, player).split(path.sep).join('/'), 12 << 20))
  check(map.v === VERSION && map.kind === KIND && map.world?.id === id && map.player === player, 'map identity mismatch')
  idle()
  check(before.equals(metadata()), 'campaign changed')
  return { name, seq, savedAt: m.createdAt, world: cfg.world.id, id, player, from, map }
}

module.exports = { checkpoint }
