// brain/memory/world/legacy: the older record files, read into the per-world memory as WEAK beliefs (source 'legacy', confidence 0.5, rank lowest) (issue #448).
//   base-memory.json     chests (items + time opened), places, deaths, trail       (brain/autopilot/memory.js)
//   chest-index.json, brain/state/crafting-chests.json, stations.json               (furnace, crafting and mining chest scans)
//   waypoints.json                                                                  (the waypoint book: told)
//   site.json                                                                       (a routine work site: its chests and gate)
// None of these files names a world or a dimension. So they can not be told apart by world, and the import is guarded instead:
//   * the FIRST world to import claims them (world/legacy-claim.json: world id + player); another world or player never imports them, so one bot folder reused for
//     two worlds with the same coordinates cannot leak the first world's chests into the second
//   * everything lands in the overworld; observed times are kept (a chest opened an hour ago is an hour old), and a real observation always outranks a legacy one
// A file is read again only when its content changed. A legacy record never creates proof: a chest listed without items is not "empty", a place is not "seen".
'use strict'
const fs = require('fs')
const path = require('path')
const I = require('./ids')

const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8').replace(/^﻿/, '')) } catch { return null } }
const digestOf = (f) => { try { return require('crypto').createHash('sha1').update(fs.readFileSync(f)).digest('hex') } catch { return null } }   // content, not mtime: two writes in one tick must both count
const parseKey = (k) => { const a = String(k).split(',').map(Number); return a.length === 3 && a.every(Number.isFinite) ? { x: a[0], y: a[1], z: a[2] } : null }

function claim({ memDir, world, player }) {
  const f = path.join(memDir, 'world', 'legacy-claim.json')
  const cur = readJson(f)
  if (cur && (cur.world !== world.id || cur.player !== player)) return { ok: false, by: { world: cur.world, player: cur.player } }
  if (!cur) { try { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify({ world: world.id, player, at: Date.now() }), { flag: 'wx' }) } catch { return { ok: false, by: null, error: true } } }
  return { ok: true }
}

// mem: a world memory handle; dirs: { state: brain/state of this bot, root: the agent folder (waypoints.json, chest-index.json, stations.json), mem: the memory folder }
function importLegacy({ mem, dirs, now = Date.now }) {
  const out = { claimed: false, skipped: null, containers: 0, places: 0, deaths: 0, trail: 0, files: [] }
  const c = claim({ memDir: dirs.mem, world: mem.world, player: mem.player })
  if (!c.ok) { out.skipped = c.by ? 'claimed-by-another-world' : 'claim-failed'; return out }
  out.claimed = true
  const meta = mem.data.legacy || (mem.data.legacy = { files: {} })
  const files = {
    base: path.join(dirs.state, 'base-memory.json'), index: path.join(dirs.root, 'chest-index.json'), crafting: path.join(dirs.state, 'crafting-chests.json'),
    stations: path.join(dirs.root, 'stations.json'), waypoints: path.join(dirs.root, 'waypoints.json'), site: path.join(dirs.state, 'site.json')
  }
  const fresh = (k) => { const h = digestOf(files[k]); if (!h || meta.files[k] === h) return null; meta.files[k] = h; out.files.push(k); return readJson(files[k]) }
  const nowMs = now()
  const chest = (key, c) => {
    const pos = parseKey(key); if (!pos || !c || typeof c !== 'object' || !c.items || c.error) return
    const t = Math.min(nowMs, Number.isFinite(c.at) && c.at > 0 ? c.at : nowMs - 6 * 3600000)
    const r = mem.observeContainer({ pos, dim: 'overworld', items: c.items, slots: c.slots, via: 'legacy', t })
    if (r.ok && !r.rejected) out.containers++
  }
  const base = fresh('base')
  if (base) {
    for (const [k, c] of Object.entries(base.chests || {})) chest(k, c)
    for (const [name, p] of Object.entries(base.places || {})) {
      if (!p || !I.isPos(p)) continue
      const r = mem.setPlace(name, p, { dim: 'overworld', via: 'legacy', kind: p.kind, t: Math.min(nowMs, p.t || nowMs) }); if (r.ok && !r.rejected) out.places++
    }
    for (const d of base.deaths || []) { if (!I.isPos(d)) continue; const r = mem.observeHazard({ h: 'death', pos: d, dim: 'overworld', via: 'legacy', t: Math.min(nowMs, d.t || nowMs), note: d.cause || undefined }); if (r.ok) out.deaths++ }
    for (const [k, t] of Object.entries(base.trail || {})) { const a = k.split('|').map(Number); if (a.length === 3 && a.every(Number.isFinite)) { mem.breadcrumb('overworld', { x: a[0] * 8, y: a[1] * 8, z: a[2] * 8 }, Math.min(nowMs, (t && t.t) || nowMs)); out.trail++ } }
  }
  const idx = fresh('index'); if (idx) for (const [k, c] of Object.entries(idx)) chest(k, c)
  const cc = fresh('crafting'); if (cc) for (const [k, c] of Object.entries(cc)) chest(k, c)
  const st = fresh('stations'); if (Array.isArray(st)) for (const s of st) for (const c of s.chests || []) if (c && c.at && c.items && !c.error) chest(c.at, { items: c.items, slots: c.slots, at: 0 })
  const wp = fresh('waypoints')
  if (wp && typeof wp === 'object') for (const [name, w] of Object.entries(wp)) { if (!w || !I.isPos({ x: w.x, y: Number.isFinite(w.y) ? w.y : 64, z: w.z })) continue; const r = mem.setPlace(name, { x: w.x, y: Number.isFinite(w.y) ? w.y : 64, z: w.z }, { dim: 'overworld', via: 'told', kind: 'waypoint' }); if (r.ok && !r.rejected) out.places++ }
  const site = fresh('site')
  if (site && site.box) {
    const name = 'site:' + String(site.name || 'work-site').toLowerCase()
    const b = site.box
    if ([b.x0, b.x1, b.y0, b.z0, b.z1].every(Number.isFinite)) mem.setPlace(name, { x: (b.x0 + b.x1) / 2, y: b.y0, z: (b.z0 + b.z1) / 2 }, { dim: 'overworld', via: 'legacy', kind: 'site', own: 'self' })
    for (const ch of site.chests || []) if (Array.isArray(ch) && ch.length === 3) { const r = mem.observeBlock({ pos: { x: ch[0], y: ch[1], z: ch[2] }, dim: 'overworld', name: 'chest', via: 'legacy', own: 'self' }); if (r.ok) out.containers++ }
  }
  mem.store.touch()
  return out
}

module.exports = { importLegacy, claim }
