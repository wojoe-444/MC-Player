// brain/clearbox: clear every block in a box (Walter's task, 2026-11-01) and keep what comes out in chests on the jobsite.
// A scheduler task built on the autopilot's body skills (S.goto / S.digBlock / S.craft ...). Top layer first, serpentine rows, progress saved every few cells.
//   chat: "clear box" / "excavate the box" (start or resume), "clearbox status", "clearbox stop", "torch chest <x> <y> <z>"
//   state: brain/state/clearbox.json  (box, layer, index, chests, counters, the bot's own things at the start)
// Rules kept: reach + line of sight before every dig and every chest open, never digs next to lava, skips water-adjacent cells (a breach would
// flood the box), never breaks our own chests, nothing is thrown away (the bag is emptied into chests when it fills), the bot's own things
// (what was in its bag when the job began) stay in its bag.
// Every walk is PLAIN (escalate: false): the navigator's escalation digs, bridges and pillars through whatever is in the way, and the blocks
// round the box (a wall, a walled-in chest) are somebody's. Only blocks inside the box are dug. A box it cannot reach that way, or a full bag
// with no chest in reach, pauses the job with a message; it looks again after 10 minutes ("clear box" restarts it at once).
// Verified offline on real pathfinder + physics in test/clearbox.physics.test.js (CB1-CB4, Wave 10B); not yet on a live server.
const fs = require('fs')
const { Vec3 } = require('vec3')

const BOX = { x1: 148, x2: 169, y1: 70, y2: 90, z1: 444, z2: 519 }
const KEEP_TOOL = /_(pickaxe|axe|shovel|hoe|sword)$|^(shield|bow|arrow|torch|crafting_table|chest|stick|furnace|bucket|water_bucket)$|_(helmet|chestplate|leggings|boots)$/
const FOOD = /^(bread|cooked_[a-z_]+|apple|baked_potato|carrot|melon_slice|golden_carrot|sweet_berries|cookie|pumpkin_pie)$/
const OPEN_MS = 8000            // a chest that has not opened by then (its lid under a block, a window that never comes) is given up
const BLOCKED_MAX = 8           // this many cells in a row out of reach without digging round the box: pause and say so
const PAUSE_MS = 10 * 60000     // a paused job looks again after this

module.exports = function register(api) {
  const { bot, scheduler, PRIORITY } = api
  const file = api.statePath('clearbox.json')
  const log = (m) => api.log('clearbox', m)
  const say = (t) => { try { api.say(t) } catch {} }
  const sleep = (ms) => new Promise(r => setTimeout(r, ms))
  const fresh = () => ({ active: false, box: { ...BOX }, layer: BOX.y2, idx: 0, chests: [], dug: 0, skipped: {}, unloads: 0, treeSpot: null, startedAt: null, done: false, own: null, pauseUntil: 0, later: [], layerDug: 0, layerOut: 0 })
  let st = fresh()
  try { st = { ...st, ...JSON.parse(fs.readFileSync(file, 'utf8')) } } catch {}
  // a crash mid-write leaves the last state, never half a file (half a file read back as a fresh job on the production box)
  const save = () => { try { fs.writeFileSync(file + '.tmp', JSON.stringify(st)); fs.renameSync(file + '.tmp', file) } catch {} }
  const ap = () => bot._ap
  const key = (p) => `${p.x},${p.y},${p.z}`
  const chestSet = () => new Set(st.chests.map(c => c.join(',')))
  const bagCounts = () => { const out = {}; for (const it of bot.inventory.items()) out[it.name] = (out[it.name] || 0) + it.count; return out }

  const W = () => st.box.x2 - st.box.x1 + 1, D = () => st.box.z2 - st.box.z1 + 1
  function cellAt(layer, idx) {
    const w = W(), row = Math.floor(idx / w), col = idx % w
    return new Vec3(row % 2 === 0 ? st.box.x1 + col : st.box.x2 - col, layer, st.box.z1 + row)
  }
  const layerSize = () => W() * D()

  let running = false, stopFlag = false, lastIdx = -1, lastMove = Date.now(), working = null


  // S.craft sometimes ends in 'missing ingredient' (mixed plank/log types, no table yet). Fallback: place a table, make planks/sticks from what is in the bag, craft with whatever recipe the bag can satisfy.
  async function craftAny(S, name, n = 1) {
    if (S.count(name) >= n) return true
    try { if (await S.craft(name, n)) return true } catch (e) { if (S.isAbort(e)) throw e }
    const mcData = require('minecraft-data')(bot.version)
    let tbl = S.tableNear(4.5)
    const mk = async (nm, k, table) => { const it = mcData.itemsByName[nm]; if (!it) return false; const rs = bot.recipesFor(it.id, null, k, table || null); if (!rs.length) return false; try { await bot.craft(rs[0], k, table || undefined); return true } catch { return false } }
    const logItem = () => bot.inventory.items().find(i => /_log$/.test(i.name))
    const planksOf = () => S.planks()
    if (!tbl) {
      if (!S.has('crafting_table')) { if (planksOf() < 4 && logItem()) await mk(logItem().name.replace('_log', '_planks'), 1); const pl = bot.inventory.items().find(i => /_planks$/.test(i.name)); if (pl) await mk('crafting_table', 1) }
      if (S.has('crafting_table')) { const placed = await S.placeNear('crafting_table'); if (placed) tbl = placed }
    }
    const needPlanks = ({ wooden_pickaxe: 3, wooden_axe: 3, wooden_sword: 2, chest: 8 })[name] || 1
    if (planksOf() < needPlanks && logItem()) await mk(logItem().name.replace('_log', '_planks'), Math.ceil((needPlanks - planksOf()) / 4) + 1, tbl)
    if (/_(pickaxe|axe|sword)$/.test(name) && S.count('stick') < 2 && planksOf() >= 2) await mk('stick', 1, tbl)
    return await mk(name, n, tbl)
  }

  // ---------------- supplies ----------------
  const count = (S, re) => S.count(re)
  async function toTreeSpot(S, goals) {
    const t = st.treeSpot; if (!t) return false
    const r = await S.goto(new goals.GoalNear(t[0], t[1], t[2], 3), { dig: false, escalate: false, ms: 120000 })
    return !!r.ok
  }
  async function getWood(S, goals, want) {
    // logs for tools and chests: chop what is in view, else walk back to where trees stood
    let got = await S.chopTree(want, { ms: 90000 })
    if (!got && await toTreeSpot(S, goals)) got = await S.chopTree(want, { ms: 120000 })
    if (!got) {
      // look for trees from the surface around the box
      for (const [dx, dz] of [[-30, 0], [30, 0], [0, -40], [0, 40], [-60, -30], [60, 30]]) {
        const r = await S.goto(new goals.GoalNear(st.box.x1 + 10 + dx, 100, st.box.z1 + 30 + dz, 4), { dig: false, escalate: false, ms: 90000 })
        if (!r.ok) continue
        got = await S.chopTree(want, { ms: 120000 })
        if (got) break
      }
    }
    if (got) { const p = bot.entity.position; st.treeSpot = [Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)]; save() }
    return got
  }
  async function ensureTools(S, goals) {
    // pickaxe: wooden first (logs), stone as soon as there is cobble; keep a spare
    const wood = () => S.logs() * 4 + S.planks()
    if (S.toolTier('pickaxe') < 1) {
      if (wood() < 12) await getWood(S, goals, 6)
      await craftAny(S, 'wooden_pickaxe', 1)
    }
    const cobble = count(S, /^(cobblestone|cobbled_deepslate)$/)
    if (S.toolTier('pickaxe') < 2 && cobble >= 3) {
      if (wood() < 4) await getWood(S, goals, 4)
      await craftAny(S, 'stone_pickaxe', 1)
    }
    if (cobble >= 12 && S.count(/^stone_pickaxe$/) < 2 && wood() >= 4) await craftAny(S, 'stone_pickaxe', 2)
    if (S.count(/_sword$/) < 1 && (cobble >= 2 || wood() >= 4)) await craftAny(S, cobble >= 2 ? 'stone_sword' : 'wooden_sword', 1)
    return S.toolTier('pickaxe') >= 1
  }
  async function ensureFood(S, goals) {
    if (bot.food >= 14) return
    for (let i = 0; i < 3 && bot.food < 19 && S.foodPoints() > 0; i++) { if (!(await S.eat())) break; await S.wait(250) }
    if (bot.food > 8 || S.foodPoints() > 0) return
    // out of food: surface, hunt, eat what comes (cook when a furnace is at hand)
    st.status = 'hunting for food'; save()
    const p = bot.entity.position
    if (p.y < 90) await S.goto(new (require('mineflayer-pathfinder').goals.GoalNear)(st.box.x1 + 10, 100, st.box.z1 - 4, 6), { dig: false, escalate: false, ms: 90000 })
    for (let i = 0; i < 4; i++) {
      const a = S.animals(undefined, 48); if (!a.length) break
      await S.kill(a[0])
      await S.pickup(10, 4000)
      if (S.rawFood() >= 4) break
    }
    try { if (S.rawFood() >= 2 && S.count(/^(coal|charcoal)$/) + S.logs() >= 2 && (S.has('furnace') || S.count(/cobblestone/) >= 8)) { await craftAny(S, 'furnace', 1); for (const n of ['beef', 'porkchop', 'mutton', 'chicken', 'rabbit']) { const c = S.count(n); if (c) await S.smelt(n, c) } } } catch {}
    for (let i = 0; i < 4 && bot.food < 19; i++) { if (!(await S.eat())) break; await S.wait(250) }
  }

  // ---------------- chests: open only in reach and in view, and never wait for ever ----------------
  // An open through a wall is a rule breach (Walter's rule 1), and an open the server never answers (a chest lid under a block, an
  // out-of-reach click) used to hang the job for good: there is no timeout in bot.openContainer.
  async function openChest(S, b) {
    const eye = S.eye(), c = b.position.offset(0.5, 0.5, 0.5)
    if (eye.distanceTo(c) > 4.5 || !S.canSee(b)) { log(`chest at ${key(b.position)} is not in reach and view`); return null }
    let timer = null, late = false
    const opening = Promise.resolve().then(() => bot.openContainer(b))
    const ch = await Promise.race([opening.catch(() => null), new Promise(r => { timer = setTimeout(() => { late = true; r(null) }, OPEN_MS) })])
    clearTimeout(timer)
    if (late) log(`chest at ${key(b.position)} did not open`)
    return ch || null
  }

  // ---------------- torches (Walter keeps some in a chest; M.torch lights dark spots as we go) ----------------
  async function fetchTorches(S, goals) {
    const c = st.torchChest; if (!c) return false
    const pos = new Vec3(c[0], c[1], c[2])
    const r = await S.goto(new goals.GoalLookAtBlock(pos, bot.world, { reach: 3.5 }), { dig: false, escalate: false, ms: 90000 })
    const b = bot.blockAt(pos)
    if (!r.ok || !b || !/chest|barrel/.test(b.name)) { log('torch chest not reachable or gone'); return false }
    const ch = await openChest(S, b); if (!ch) return false
    let got = 0
    try { for (const it of ch.containerItems()) { if (it.name !== 'torch' || got >= 64) continue; const n = Math.min(it.count, 64 - got); try { await ch.withdraw(it.type, null, n); got += n } catch {} } } finally { try { ch.close() } catch {} }
    log('took ' + got + ' torches from the chest')
    return got > 0
  }

  // ---------------- chests ----------------
  // What goes into the jobsite chests: what the job brought into the bag. The bot's own things (its bag when the job began: st.own) stay,
  // and so do tools and food, 24 cobblestone (pillars, stone tools) and wood up to 40 planks' worth. Counted per item, over all its stacks.
  function spare(S) {
    const own = st.own || {}, total = {}, type = {}, out = []
    for (const it of bot.inventory.items()) { total[it.name] = (total[it.name] || 0) + it.count; type[it.name] = it.type }
    const wood = S.logs() * 4 + S.planks()
    for (const [name, n] of Object.entries(total)) {
      if (KEEP_TOOL.test(name) || FOOD.test(name)) continue
      if (/_(log|planks)$/.test(name) && wood <= 40) continue
      const keep = Math.max(own[name] || 0, name === 'cobblestone' ? 24 : 0)
      if (n > keep) out.push({ name, type: type[name], n: n - keep })
    }
    return out
  }
  async function depositInto(S, block) {
    const ch = await openChest(S, block)
    if (!ch) return 0
    let moved = 0
    try {
      for (const it of spare(S)) {
        try { await ch.deposit(it.type, null, it.n); moved += it.n } catch { break }
      }
    } finally { try { ch.close() } catch {} }
    return moved
  }
  async function unload(S, goals) {
    st.status = 'unloading'; save()
    const near = st.chests.map(c => new Vec3(c[0], c[1], c[2])).filter(c => bot.entity.position.distanceTo(c) < 40).sort((a, b) => bot.entity.position.distanceTo(a) - bot.entity.position.distanceTo(b))
    for (const c of near.slice(0, 3)) {
      const b = bot.blockAt(c); if (!b || b.name !== 'chest') continue
      const r = await S.goto(new goals.GoalLookAtBlock(c, bot.world, { reach: 3.5 }), { dig: false, escalate: false, ms: 30000 })
      if (!r.ok) continue
      await depositInto(S, b)
      if (!spare(S).length) { st.unloads++; save(); return true }
    }
    // a new chest next to where we are
    for (let tries = 0; tries < 3 && spare(S).length; tries++) {
      if (!S.has('chest')) {
        if (S.logs() * 4 + S.planks() < 12) await getWood(S, goals, 6)
        await craftAny(S, 'chest', 1)
      }
      if (!S.has('chest')) { log('no chest to place (no wood)'); break }
      const placed = await S.placeNear('chest')
      if (!placed) { log('could not place a chest here'); break }
      const p = placed.position || placed
      st.chests.push([p.x, p.y, p.z]); save()
      log(`chest #${st.chests.length} at ${p.x},${p.y},${p.z}`)
      const b = bot.blockAt(new Vec3(p.x, p.y, p.z))
      if (b) await depositInto(S, b)
    }
    st.unloads++; save()
    return !spare(S).length || S.freeSlots() > 4
  }

  // ---------------- the dig ----------------
  const SKIP = /^(bedrock|barrier|chest|trapped_chest|barrel|furnace|crafting_table|spawner|end_portal_frame|reinforced_deepslate|command_block)$/
  // A cell is dug from where a plain walk puts the bot in reach (4.5) and in view. Nothing is dug on the way: S.mine's approach breaks the
  // stone, dirt or cobblestone the crosshair hits first (a player's wall included) and its walk escalates; here a cell out of reach is left.
  async function reachCell(S, b) {
    for (let i = 0; i < 3; i++) {
      if (S.inReach(b) && S.canSee(b)) return true
      const r = await S.goto(S.lookAtGoal(b.position, 4.2), { dig: false, escalate: false, ms: 20000 })
      if (!r.ok && !S.inReach(b)) return false
    }
    return S.inReach(b) && S.canSee(b)
  }
  function pause(text, status) {
    st.status = status; st.pauseUntil = Date.now() + PAUSE_MS; save()
    say(`${text}; I will look again in 10 minutes, or say "clear box".`)
    return { status: 'done' }
  }
  // One cell: 'dug', 'fail' (reached, not dug), 'pass' (nothing to dig, protected, liquid next to it, no tool, the watchdog's cell),
  // 'out' (no plain walk puts it in reach and view) or 'unloaded'. On a cancel a dig that went through is marked on the error (e.gone).
  async function doCell(S, M, c) {
    const k = key(c)
    if (st.stallCell === k) { st.stallCell = null; return 'pass' }     // the stall watchdog gave up on this cell
    if (chestSet().has(k)) return 'pass'
    const b = bot.blockAt(c)
    if (!b) return 'unloaded'
    if (b.boundingBox === 'empty' && b.name !== 'water' && b.name !== 'lava') return 'pass'
    if (SKIP.test(b.name)) { st.skipped[b.name] = (st.skipped[b.name] || 0) + 1; return 'pass' }
    const h = S.hazardNear(c, 1)
    if (h.lava || b.name === 'lava' || b.name === 'water' || h.water) { st.skipped.liquid = (st.skipped.liquid || 0) + 1; return 'pass' }
    if (b.harvestTools && !S.toolFor(b).best) { st.skipped.fail = (st.skipped.fail || 0) + 1; return 'pass' }   // no tool drops it: no walk either
    st.status = `y${c.y} ${st.idx + 1}/${layerSize()}`
    let ok = false, reached = false; const tm = Date.now()
    working = k
    try {
      reached = await reachCell(S, b)
      if (reached) ok = await S.digBlock(b)
    } catch (e) {
      if (S.isAbort(e)) {
        // cancelled: a dig that went through is counted; anything else is done again on resume (never skipped)
        const now = bot.blockAt(c)
        if (now && (S.isAir(now) || now.type !== b.type)) { st.dug++; e.gone = true }
        throw e
      }
      log('mine error ' + e.message)
    } finally { working = null }
    st.mineMs = (st.mineMs || 0) + (Date.now() - tm); st.mineN = (st.mineN || 0) + 1
    if (!reached) return 'out'
    if (ok) { st.dug++; if (st.dug % 8 === 0) await S.pickup(8, 2500); if (st.dug % 6 === 0 && S.has('torch')) { try { await M.torch() } catch {} } return 'dug' }
    st.skipped.fail = (st.skipped.fail || 0) + 1
    return 'fail'
  }
  async function run(ctx) {
    const a = ap(); if (!a || !a.S) { log('autopilot skills not loaded'); return { status: 'done' } }
    const S = a.S, M = a.M; S.ctx = ctx
    const { goals } = S
    running = true; stopFlag = false
    lastMove = Date.now(); lastIdx = st.idx       // the stall watchdog counts from now: a job resumed after a long pause or preemption is not stalled
    st.active = true; st.startedAt = st.startedAt || Date.now(); st.pauseUntil = 0
    // the bot's own things: its bag as the job begins. A job begun before this was kept (blocks dug, no record) cannot tell them from the
    // box's blocks: it keeps the old rule (only tools, food and 24 cobblestone stay) rather than keep the box's blocks for good
    if (!st.own) st.own = st.dug ? {} : bagCounts()
    if (!Array.isArray(st.later)) st.later = []
    save()
    try {
      let lastReport = Date.now(), n = 0, blocked = 0, blockedFrom = 0
      const next = () => { st.idx++; if (st.idx % 6 === 0) save() }
      // A cell out of reach is passed and tried once more at the end of its layer. BLOCKED_MAX in a row before anything of the layer was dug:
      // the box is out of reach (walled off): the job goes back to the first of them and pauses.
      const outOfReach = () => {
        if (!blocked) blockedFrom = st.idx
        blocked++; st.later.push(st.idx); next()
        if (blocked < BLOCKED_MAX || st.layerDug) return null
        st.idx = blockedFrom; st.later = st.later.filter(i => i < blockedFrom); blocked = 0
        return pause(`I can't reach the box at y${st.layer} without digging through what is around it`, 'blocked: the box is out of reach without digging')
      }
      while (!stopFlag && st.layer >= st.box.y1) {
        ctx.checkpoint(); S.ctx = ctx
        const ending = st.idx >= layerSize()
        if (ending && !st.later.length) {
          // nothing of this layer could be reached (a small box walled off): pause here rather than go on below it
          if (!st.layerDug && st.layerOut) { st.skipped.unreachable -= st.layerOut; st.layerOut = 0; st.idx = 0; blocked = 0; return pause(`I can't reach the box at y${st.layer} without digging through what is around it`, 'blocked: the box is out of reach without digging') }
          st.layer--; st.idx = 0; st.layerDug = 0; st.layerOut = 0; blocked = 0; save(); say(`Box: layer y${st.layer + 1} done, ${st.dug} blocks cleared so far.`); continue
        }
        if (n++ % 12 === 0 || bot.food <= 6) {
          if (!(await ensureTools(S, goals))) { st.status = 'no pickaxe'; save(); await S.wait(5000); continue }
          await ensureFood(S, goals)
          if (S.count('torch') < 8 && st.torchChest && Date.now() - (st.torchAt || 0) > 300000) { st.torchAt = Date.now(); await fetchTorches(S, goals) }
          // a full bag that cannot be emptied: no more digging (the drops would be left lying: Walter's rule 4)
          if (S.freeSlots() <= 4 && spare(S).length) { const ok = await unload(S, goals); if (!ok) return pause('My bag is full and I cannot reach a chest for what comes out of the box', 'bag full and no chest') }
        }
        const hs = S.hostilesNear(8)
        if (hs.length && (bot.health < 12 || hs.length > 2)) { try { await M.defend(hs) } catch {} continue }
        if (ending) {
          // the layer's cells that were out of reach, once more: digging their neighbours often opens a way or a view
          const c = cellAt(st.layer, st.later[0])
          let r
          try { r = await doCell(S, M, c) } catch (e) { if (e && e.gone) st.later.shift(); throw e }
          st.later.shift()
          if (r === 'out' || r === 'unloaded') { st.skipped.unreachable = (st.skipped.unreachable || 0) + 1; st.layerOut = (st.layerOut || 0) + 1 }
          if (r === 'dug') st.layerDug = (st.layerDug || 0) + 1
          save()
          continue
        }
        const c = cellAt(st.layer, st.idx)
        let r
        try { r = await doCell(S, M, c) } catch (e) { if (e && e.gone) next(); throw e }
        if (r === 'unloaded') {
          // not loaded: walk next to it so the chunk streams in, then look again
          await S.goto(new goals.GoalNear(c.x, c.y + 1, c.z, 6), { dig: false, escalate: false, ms: 60000 })
          if (bot.blockAt(c)) continue
          const p = outOfReach(); if (p) return p
          continue
        }
        if (r === 'out') { const p = outOfReach(); if (p) return p; continue }
        if (r === 'dug') { st.layerDug = (st.layerDug || 0) + 1; blocked = 0 }
        next()
        if (Date.now() - lastReport > 20 * 60000) { lastReport = Date.now(); say(`Box clearing: ${st.dug} blocks, layer y${st.layer}, ${st.chests.length} chests.`) }
      }
      if (!stopFlag && st.layer < st.box.y1) {
        st.done = true; st.active = false; save()
        await S.pickup(8, 8000)                       // the last drops too: no item piles left on the jobsite (rule 4)
        if (S.freeSlots() < 30) await unload(S, goals)
        st.status = 'done'; save()
        const left = Object.entries(st.skipped).filter(([, v]) => v > 0)
        say(`Box cleared: ${st.dug} blocks dug, ${st.chests.length} chests on the jobsite.` + (left.length ? ` Left standing or passed: ${left.map(([k, v]) => `${v} ${k}`).join(', ')}.` : ''))
      }
    } finally { running = false; save() }
    return { status: 'done' }
  }

  function start(box) {
    if (box) { st = { ...fresh(), box: { ...box } } }
    if (st.done) st = { ...fresh(), box: st.box }
    st.active = true; st.pauseUntil = 0; save(); ensureTask()
  }
  function ensureTask() {
    if (!st.active || running || (st.pauseUntil && Date.now() < st.pauseUntil)) return
    try {
      const s = scheduler.status()
      if ((s.running && s.running.name === 'clearbox') || (s.queue || []).some(t => t.name === 'clearbox') || (s.parked || []).some(t => t.name === 'clearbox')) return
      scheduler.submit({ name: 'clearbox', key: 'clearbox', priority: PRIORITY.EXCAVATE, onUserStop: 'park', run, abort: () => { try { ap().S.stopMoving() } catch {} } })
    } catch (e) { log('submit failed ' + e.message) }
  }
  const timer = setInterval(() => {
    try {
      if (st.idx !== lastIdx || st.layer !== st._lastLayer) { lastIdx = st.idx; st._lastLayer = st.layer; lastMove = Date.now() }
      // stall watchdog: a cell that eats 3+ minutes (pillar loops, unreachable spots) is abandoned: the resumed job passes over it
      if (running && Date.now() - lastMove > 180000) { st.skipped.stall = (st.skipped.stall || 0) + 1; if (working) st.stallCell = working; lastMove = Date.now(); save(); log('stall: abandoning the current cell'); try { scheduler.cancel('clearbox', 'stall') } catch {} }
      if (st.active && bot.entity && bot.health > 0) ensureTask()
    } catch {}
  }, 15000)
  if (timer.unref) timer.unref()

  const STARTRE = /\b(?:clear|excavate|empty|dig\s*out)\b.*\b(?:box|area|site|zone)\b|^\W*clear\s*box\b|^\W*clearbox\s*(?:start|resume)?\W*$/i
  const STATUSRE = /^\W*clearbox\s+status\W*$|\bbox\s+status\b/i
  // "torch chest -120 64 33": the lazy gap keeps a minus sign with its number
  const TORCHRE = /torch\w*\D{0,24}?(-?\d+)[ ,]+(-?\d+)[ ,]+(-?\d+)/i
  const STOPRE = /^\W*clearbox\s+(?:stop|pause)\W*$|\b(?:stop|pause)\b.*\b(?:clearing|box|excavat)/i
  try {
    api.commands.add({ name: 'clearbox', help: 'clear box | clearbox status | clearbox stop | torch chest x y z', risk: 'low',
      match: (u, t) => STARTRE.test(t) || STATUSRE.test(t) || STOPRE.test(t) || TORCHRE.test(t),
      run(user, text) {
        const tm = TORCHRE.exec(text); if (tm && !STOPRE.test(text) && !STATUSRE.test(text)) { st.torchChest = [Number(tm[1]), Number(tm[2]), Number(tm[3])]; st.torchAt = 0; save(); return say('Torch chest noted at ' + st.torchChest.join(' ') + '. I will fetch torches from it.') }
        if (STATUSRE.test(text)) return say(`Box: ${st.dug} dug, layer y${st.layer} ${st.idx}/${layerSize()}, ${st.chests.length} chests, ${st.active ? 'active' : st.done ? 'done' : 'stopped'}${st.status ? ' (' + st.status + ')' : ''}.`)
        if (STOPRE.test(text)) { stopFlag = true; st.active = false; save(); try { scheduler.cancel('clearbox', 'chat stop') } catch {} return say('Stopped clearing the box. Say "clear box" to resume.') }
        start(); say('Clearing the box now.')
      } })
  } catch (e) { log('command not added: ' + e.message) }

  const handle = {
    name: 'clearbox',
    start() { if (st.active) ensureTask() },
    stop() { clearInterval(timer); stopFlag = true },
    status: () => ({ active: st.active, done: st.done, dug: st.dug, layer: st.layer, idx: st.idx, chests: st.chests.length, status: st.status, skipped: st.skipped, pauseUntil: st.pauseUntil || 0 }),
    startJob: start, state: () => st
  }
  bot._clearbox = handle
  return handle
}
module.exports.meta = require('./meta.json')
