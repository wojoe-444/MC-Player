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

const RACY_MS = 50, RACY_COARSE_MS = 2500
const sameStat = (a, b) => a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs && a.size === b.size && a.ino === b.ino && a.dev === b.dev
// Timestamp granularity to wait out: NTFS stamps with the system clock tick (<= 15.6 ms), ext4 with the kernel's coarse clock (one
// jiffy, <= 10 ms), exFAT in 10 ms steps, APFS in ns; 50 ms is three ticks of the worst of them. A file whose stamps are whole
// seconds may sit on FAT (2 s) or HFS+ (1 s), so it gets 2.5 s.
function settled(st, readAt) {
  const touched = st.mtimeNs > st.ctimeNs ? st.mtimeNs : st.ctimeNs
  const coarse = st.mtimeNs % 1000000000n === 0n && st.ctimeNs % 1000000000n === 0n
  return readAt - Number(touched / 1000000n) > (coarse ? RACY_COARSE_MS : RACY_MS)
}

function create({ dir, overlayFile, indexFile = 'chest-index.json', furnaceConfig = {}, rules = {}, now = Date.now, log = () => {} }) {
  const never = new Set(rules.neverTakeItems || ['lava_bucket'])
  const roleRules = rules.furnaceChestRules || {}
  const blockedItems = role => Array.isArray(roleRules[role]) ? roleRules[role] : null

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
    const blocked = blockedItems(role)
    return !(blocked && blocked.includes(item))
  }
  function allowed(pos, item) {
    if (never.has(item) || isReserved(pos)) return false
    return allowedForRole(roleOf(pos), item)
  }

  let overlay = overlayFile ? readJson(overlayFile, {}) : {}
  const saveOverlay = () => { if (!overlayFile) return; try { const tmp = overlayFile + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(overlay)); fs.renameSync(tmp, overlayFile) } catch (e) { log('overlay save failed: ' + e.message) } }

  // chest-index.json, parsed once per version of the file. The parsed rows stay private (every entries() call builds new objects),
  // and they are reused only while a stat of the file gives the very same mtime, ctime, size, inode and device (nanosecond
  // bigint stat). A rewrite inside one timestamp tick could keep all of those, so a read is trusted later only when the file had
  // been untouched for longer than the timestamp granularity at the moment it was read (git's "racily clean" rule): any later write
  // then gets a newer mtime. Reading right after a write, or a file that is missing, simply reads the file again on the next call.
  const indexPath = path.join(dir, indexFile)
  let indexCache = null   // { st, rows }
  function indexRows() {
    let st = null
    try { st = fs.statSync(indexPath, { bigint: true }) } catch { st = null }
    if (st && indexCache && sameStat(st, indexCache.st)) return indexCache.rows
    const readAt = Date.now()
    const idx = readJson(indexPath, {})
    const rows = []
    let flat = true
    for (const key in idx) {
      if (!Object.prototype.hasOwnProperty.call(idx, key)) continue
      const v = idx[key]
      const pos = parseKey(key)
      if (!pos || !v || v.error || !v.items) continue
      const r = makeRow(key, pos.x, pos.y, pos.z, { ...v.items }, v.at || 0)
      if (flat) for (const k in r.items) { const n = r.items[k]; if (n !== null && typeof n === 'object') { flat = false; break } }
      rows.push(r)
    }
    // nested item values would be shared between calls (a shallow copy keeps them), so such a file is never kept
    indexCache = flat && st && st.isFile() && settled(st, readAt) ? { st, rows } : null
    return rows
  }

  // A chest as private data: `items` is the shallow copy entries() would make (never handed out: callers get a copy of it),
  // with its key count and the coordinate strings of the chest and of its four same-level neighbours (double-chest halves).
  function makeRow(key, x, y, z, items, at) {
    return {
      key, x, y, z, items, at, len: Object.keys(items).length,
      ck: `${x},${y},${z}`,
      n0: `${x + 1},${y},${z}`, n1: `${x - 1},${y},${z}`, n2: `${x},${y},${z + 1}`, n3: `${x},${y},${z - 1}`
    }
  }

  // [{ key, pos, items:{name:n}, at }], overlay entries win when they are newer than the index entry; double-chest halves with
  // identical contents are counted once. The merge and the twin test run on the private rows; only the kept chests become objects.
  function entries() {
    const rows = indexRows()
    const out = new Map()
    for (let i = 0; i < rows.length; i++) out.set(rows[i].key, rows[i])
    for (const key in overlay) {
      if (!Object.prototype.hasOwnProperty.call(overlay, key)) continue
      const v = overlay[key]
      const pos = parseKey(key)
      if (!pos) continue
      const cur = out.get(key)
      if (v.gone) { out.delete(key); continue }
      if (!cur || (v.at || 0) >= cur.at) out.set(key, makeRow(key, pos.x, pos.y, pos.z, { ...v.items }, v.at || 0))
    }
    const keep = []
    const byCoord = new Map()
    const matches = (k, r) => {
      const neighbor = byCoord.get(k)
      return neighbor && sameItems(neighbor.items, r.items, neighbor.len, r.len)
    }
    for (const r of out.values()) {
      const twin = r.len && (matches(r.n0, r) || matches(r.n1, r) || matches(r.n2, r) || matches(r.n3, r))
      if (!twin) {
        keep.push({ key: r.key, pos: new Vec3(r.x, r.y, r.z), items: { ...r.items }, at: r.at })
        byCoord.set(r.ck, r)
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
      const blocked = role ? blockedItems(role) : null
      const items = e.items
      for (const name in items) {
        if (!Object.prototype.hasOwnProperty.call(items, name)) continue
        const it = byName[name]
        if (!it || never.has(name) || (blocked && blocked.includes(name))) continue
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
    // Only the wanted names matter to a chest's cover and take, and a chest without any wanted item (count > 0) can never be
    // picked, so the pool keeps just those: same picks, same order, same ties.
    const wanted = [...left.keys()]
    const pool = []
    for (let i = 0; i < list.length; i++) {
      const e = list[i]
      if (skip.has(e.key)) continue
      const coordKey = `${e.pos.x},${e.pos.y},${e.pos.z}`
      if (reserved && reserved.has(coordKey)) continue
      const role = stationRoles.get(coordKey) || null
      if (role && roleRules[role] === 'all') continue
      const blocked = role ? blockedItems(role) : null
      let items = null
      const raw = e.items
      if (raw == null) continue
      for (let w = 0; w < wanted.length; w++) {
        const name = wanted[w]
        // own enumerable, exactly what the for-in + hasOwnProperty walk saw
        if (!Object.prototype.propertyIsEnumerable.call(raw, name) || !(raw[name] > 0)) continue
        if (!never.has(name) && !(blocked && blocked.includes(name))) (items || (items = new Map())).set(name, raw[name])
      }
      if (items) pool.push({ e, items, d: from.distanceTo(e.pos), used: false })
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
      // Stable sort preserves the previous hop's distance order on ties.
      rest.sort((a, b) => at.distanceTo(a.e.pos) - at.distanceTo(b.e.pos))
      const n = rest.shift()
      route.push({ key: n.e.key, pos: n.e.pos, take: n.take })
      at = n.e.pos
    }
    return route
  }

  return { entries, observe, gone, totals, assign, allowed, roleOf, CHEST_NAMES }
}

module.exports = { create, CHEST_NAMES, parseKey }
