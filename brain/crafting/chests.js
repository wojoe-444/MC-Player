// Chest knowledge for crafting and find: reads chest-index.json (written by the legacy "index chests"; this module never writes it),
// keeps its own overlay of what it saw when it last opened a chest (brain/state/crafting-chests.json), and decides which chests
// to visit so that only the needed items are taken.
const fs = require('fs')
const path = require('path')
const { Vec3 } = require('vec3')

const CHEST_NAMES = new Set(['chest', 'trapped_chest', 'barrel'])
const readJson = (file, fallback) => { try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, '')) } catch { return fallback } }
const parseKey = (k) => { const m = /^(-?\d+),(-?\d+),(-?\d+)$/.exec(k); return m ? new Vec3(+m[1], +m[2], +m[3]) : null }
const sameItems = (a, b, kaLen, kbLen) => {
  if (kaLen !== kbLen) return false
  for (const k in a) if (Object.prototype.hasOwnProperty.call(a, k) && a[k] !== b[k]) return false
  return true
}

function create({ dir, overlayFile, indexFile = 'chest-index.json', furnaceConfig = {}, rules = {}, now = Date.now, log = () => {} }) {
  const never = new Set(rules.neverTakeItems || ['lava_bucket'])
  const roleRules = rules.furnaceChestRules || {}
  const roleBlockSets = {}
  for (const [role, r] of Object.entries(roleRules)) {
    if (Array.isArray(r)) roleBlockSets[role] = new Set(r)
  }

  // key -> role of the furnace-station chests (fuel / input / output). A double chest has two halves, so a chest next to a
  // configured one on the same level counts as the same chest.
  const stationRoles = new Map()
  const addRole = (x, y, z, role) => { const k = `${x},${y},${z}`; if (!stationRoles.has(k)) stationRoles.set(k, role) }
  for (const st of furnaceConfig.stations || []) {
    for (const u of st.units || []) {
      for (const role of ['fuel', 'input', 'output']) {
        const p = u[role]
        if (!p) continue
        const x = p[0], y = p[1], z = p[2]
        addRole(x, y, z, role)
        addRole(x + 1, y, z, role)
        addRole(x - 1, y, z, role)
        addRole(x, y, z + 1, role)
        addRole(x, y, z - 1, role)
      }
    }
  }
  function roleOf(pos) {
    return stationRoles.get(`${pos.x},${pos.y},${pos.z}`) || null
  }
  const getReserved = () => { try { return rules.reserved ? rules.reserved() : null } catch { return null } }
  // chests that belong to nobody's recipe: the storage room's reset-gear chest and junk chest (brain/storage-model.js). `rules.reserved()` gives a Set of "x,y,z".
  const isReserved = (pos) => { const s = getReserved(); return !!s && s.has(`${pos.x},${pos.y},${pos.z}`) }
  // may `item` be taken out of the chest at pos?
  function allowedForRole(role, item) {
    if (never.has(item)) return false
    if (!role) return true
    if (roleRules[role] === 'all') return false
    const set = roleBlockSets[role]
    return !(set && set.has(item))
  }
  function allowed(pos, item) {
    if (never.has(item) || isReserved(pos)) return false
    return allowedForRole(roleOf(pos), item)
  }

  let overlay = overlayFile ? readJson(overlayFile, {}) : {}
  const saveOverlay = () => { if (!overlayFile) return; try { const tmp = overlayFile + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(overlay)); fs.renameSync(tmp, overlayFile) } catch (e) { log('overlay save failed: ' + e.message) } }

  // [{ key, pos, items:{name:n}, at }], overlay entries win when they are newer than the index entry; double-chest halves with
  // identical contents are counted once.
  function entries() {
    const idx = readJson(path.join(dir, indexFile), {})
    const out = new Map()
    for (const key in idx) {
      if (!Object.prototype.hasOwnProperty.call(idx, key)) continue
      const v = idx[key]
      const pos = parseKey(key)
      if (!pos || !v || v.error || !v.items) continue
      out.set(key, { key, pos, items: { ...v.items }, at: v.at || 0 })
    }
    for (const key in overlay) {
      if (!Object.prototype.hasOwnProperty.call(overlay, key)) continue
      const v = overlay[key]
      const pos = parseKey(key)
      if (!pos) continue
      const cur = out.get(key)
      if (v.gone) { out.delete(key); continue }
      if (!cur || (v.at || 0) >= cur.at) out.set(key, { key, pos, items: { ...v.items }, at: v.at || 0 })
    }
    const keep = []
    const byCoord = new Map()
    for (const e of out.values()) {
      const len = Object.keys(e.items).length
      const { x, y, z } = e.pos
      let twin = false
      if (len > 0) {
        const n1 = byCoord.get(`${x + 1},${y},${z}`)
        const n2 = n1 && sameItems(n1.items, e.items, n1.len, len) ? true : (() => { const a = byCoord.get(`${x - 1},${y},${z}`); return !!a && sameItems(a.items, e.items, a.len, len) })()
        const n3 = n2 || (() => { const a = byCoord.get(`${x},${y},${z + 1}`); return !!a && sameItems(a.items, e.items, a.len, len) })()
        twin = n3 || (() => { const a = byCoord.get(`${x},${y},${z - 1}`); return !!a && sameItems(a.items, e.items, a.len, len) })()
      }
      if (!twin) {
        keep.push(e)
        byCoord.set(`${x},${y},${z}`, { items: e.items, len })
      }
    }
    return keep
  }

  // what the bot saw when it opened the chest just now
  function observe(key, items) { overlay[key] = { items, at: now() }; saveOverlay() }
  function gone(key) { overlay[key] = { gone: true, at: now() }; saveOverlay() }

  // item id -> count that may be taken, over all chests (minus `skip` keys)
  function totals(list, registry, skip = new Set()) {
    const m = new Map()
    const reserved = getReserved()
    const byName = registry.itemsByName
    for (let i = 0; i < list.length; i++) {
      const e = list[i]
      if (skip.has(e.key)) continue
      const coordKey = `${e.pos.x},${e.pos.y},${e.pos.z}`
      if (reserved && reserved.has(coordKey)) continue
      const role = stationRoles.get(coordKey) || null
      if (role && roleRules[role] === 'all') continue
      const blocked = role ? roleBlockSets[role] : null
      const items = e.items
      for (const name in items) {
        if (!Object.prototype.hasOwnProperty.call(items, name)) continue
        const it = byName[name]
        if (!it || never.has(name) || (blocked && blocked.has(name))) continue
        m.set(it.id, (m.get(it.id) || 0) + items[name])
      }
    }
    return m
  }

  // Which chests to open for `take` (Map itemId -> n)? Greedy: the chest that covers most of what is still needed, nearest first
  // on ties; then ordered as a walk from `from`. Returns [{ key, pos, take: Map(name -> n) }].
  function assign(list, registry, take, from, skip = new Set()) {
    const left = new Map()
    let leftPos = 0
    for (const [id, n] of take) {
      if (n > 0) { left.set(registry.items[id].name, n); leftPos++ }
    }
    if (!leftPos) return []
    const reserved = getReserved()
    const pool = []
    for (let i = 0; i < list.length; i++) {
      const e = list[i]
      if (skip.has(e.key)) continue
      const coordKey = `${e.pos.x},${e.pos.y},${e.pos.z}`
      if (reserved && reserved.has(coordKey)) continue
      const role = stationRoles.get(coordKey) || null
      if (role && roleRules[role] === 'all') continue
      const blocked = role ? roleBlockSets[role] : null
      const items = new Map()
      const raw = e.items
      for (const name in raw) {
        if (!Object.prototype.hasOwnProperty.call(raw, name)) continue
        if (!never.has(name) && !(blocked && blocked.has(name))) items.set(name, raw[name])
      }
      pool.push({ e, items, d: from.distanceTo(e.pos), used: false })
    }
    const picked = []
    while (leftPos > 0) {
      let best = null, bestCover = 0
      for (let i = 0; i < pool.length; i++) {
        const c = pool[i]
        if (c.used) continue
        let cover = 0
        for (const [n, want] of left) {
          if (want <= 0) continue
          const have = c.items.get(n) || 0
          if (have > 0) cover += want < have ? want : have
        }
        if (!cover) continue
        if (!best || cover > bestCover || (cover === bestCover && c.d < best.d)) { best = c; bestCover = cover }
      }
      if (!best) break
      best.used = true
      const t = new Map()
      for (const [n, want] of left) {
        if (want <= 0) continue
        const have = best.items.get(n) || 0
        if (have > 0) {
          const got = want < have ? want : have
          t.set(n, got)
          const rem = want - got
          left.set(n, rem)
          if (rem === 0) leftPos--
        }
      }
      picked.push({ e: best.e, take: t })
    }
    // walk order: nearest next
    const route = []
    let at = from
    const rest = picked.slice()
    while (rest.length) {
      let bestIdx = 0, bestD = at.distanceTo(rest[0].e.pos)
      for (let i = 1; i < rest.length; i++) {
        const d = at.distanceTo(rest[i].e.pos)
        if (d < bestD) { bestD = d; bestIdx = i }
      }
      const n = rest.splice(bestIdx, 1)[0]
      route.push({ key: n.e.key, pos: n.e.pos, take: n.take })
      at = n.e.pos
    }
    return route
  }

  return { entries, observe, gone, totals, assign, allowed, roleOf, CHEST_NAMES }
}

module.exports = { create, CHEST_NAMES, parseKey }
