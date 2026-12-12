// Reads a world's identity and clock from its level.dat (gzipped NBT), so a checkpoint is judged by what the SAVE says, not by what the caller claims.
// A small reader of its own: this folder runs without node_modules. Only what a campaign needs is returned.
//   readLevelDat(worldDir) -> { ok: true, identity: { levelName, seed, gameVersion, dataVersion }, clock: { gameTime, dayTime } } | { ok: false, reason }
'use strict'
const fs = require('fs')
const path = require('path')
const zlib = require('zlib')

function parseNbt(buf) {
  let o = 0
  const u8 = () => buf[o++], i16 = () => { const v = buf.readInt16BE(o); o += 2; return v }, i32 = () => { const v = buf.readInt32BE(o); o += 4; return v }
  const str = () => { const n = buf.readUInt16BE(o); o += 2; const s = buf.toString('utf8', o, o + n); o += n; return s }
  const payload = (t) => {
    switch (t) {
      case 1: return buf.readInt8(o++)
      case 2: return i16()
      case 3: return i32()
      case 4: { const v = buf.readBigInt64BE(o); o += 8; return v }
      case 5: { const v = buf.readFloatBE(o); o += 4; return v }
      case 6: { const v = buf.readDoubleBE(o); o += 8; return v }
      case 7: { const n = i32(); o += n; return null }
      case 8: return str()
      case 9: { const it = u8(), n = i32(), a = []; for (let k = 0; k < n; k++) a.push(payload(it)); return a }
      case 10: { const c = {}; for (let t2; (t2 = u8()) !== 0;) { const name = str(); c[name] = payload(t2) } return c }
      case 11: { const n = i32(); o += 4 * n; return null }
      case 12: { const n = i32(); o += 8 * n; return null }
      default: throw new Error('unknown NBT tag ' + t)
    }
  }
  const t = u8(); if (t !== 10) throw new Error('level.dat root is not a compound')
  str()
  return payload(10)
}

function readLevelDat(worldDir) {
  let raw; try { raw = fs.readFileSync(path.join(worldDir, 'level.dat')) } catch { return { ok: false, reason: 'no level.dat' } }
  let data
  try { data = parseNbt(zlib.gunzipSync(raw)).Data } catch (e) { return { ok: false, reason: 'level.dat unreadable: ' + e.message } }
  if (!data || typeof data !== 'object') return { ok: false, reason: 'level.dat has no Data' }
  const gen = data.WorldGenSettings || {}, ver = data.Version || {}
  const seed = gen.seed != null ? gen.seed : data.RandomSeed
  if (seed == null) return { ok: false, reason: 'level.dat has no seed' }
  const num = (v) => v == null ? null : Number(v)
  return { ok: true, identity: { levelName: data.LevelName != null ? String(data.LevelName) : null, seed: String(seed), gameVersion: ver.Name != null ? String(ver.Name) : null, dataVersion: num(data.DataVersion) },
    clock: { gameTime: num(data.Time), dayTime: num(data.DayTime) } }
}

// what a saved player carries and where it stands, from <world>/playerdata/<uuid>.dat (the file the server wrote), so a resumed run can be checked against the save and not against
// what the harness hopes: -> { ok: true, inventory: { name: count }, pos: [x, y, z] | null } | { ok: false, reason }
function readPlayerData(worldDir, uuid) {
  let raw; try { raw = fs.readFileSync(path.join(worldDir, 'playerdata', uuid + '.dat')) } catch { return { ok: false, reason: 'no playerdata for ' + uuid } }
  let d; try { d = parseNbt(zlib.gunzipSync(raw)) } catch (e) { return { ok: false, reason: 'playerdata unreadable: ' + e.message } }
  const inventory = {}
  for (const it of Array.isArray(d.Inventory) ? d.Inventory : []) { const n = String(it.id || '').replace(/^minecraft:/, ''); if (n) inventory[n] = (inventory[n] || 0) + Number(it.count != null ? it.count : it.Count != null ? it.Count : 1) }
  return { ok: true, inventory, pos: Array.isArray(d.Pos) && d.Pos.length === 3 ? d.Pos.map(Number) : null }
}

module.exports = { parseNbt, readLevelDat, readPlayerData }
