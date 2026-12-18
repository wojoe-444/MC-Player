// brain/autopilot/ladder.js: the one laddered mineshaft per area (Walter 2026-11-10, Act 2 "taste"). A 1x1 shaft straight down with a
// ladder on one wall, recorded in a registry both bots share and reused by anyone within 250 blocks, instead of a new staircase per trip.
// Survival-legit: every block is dug by hand in view, every ladder is crafted from sticks and placed on a wall; no digging into liquid or
// open caves (the shaft stops above them and that depth is its bottom).
//
// Registry: Downloads/bot-shared/registry.json  { worlds: { "<world key>": { shafts: [...], rooms: [...] } } }
//   world key = the world's spawn point (stable for a world, unlike the LAN port)
//   shaft = { id, by, entry:[x,y,z] (the top cell, feet level), wall:[dx,dz] (the ladder hangs on this side), bottom:[x,y,z], at, levels:[] }
//   room  = { id, type:'storage'|'mining-storage'|'farm'|..., by, shaft, box:{x0,x1,y0,y1,z0,z1}, chests:[[x,y,z],...], at }
const fs = require('fs'), path = require('path')
const scope = require('../ledger/scope')
const FILE = process.env.BOT_REGISTRY || path.join(__dirname, '..', '..', '..', 'bot-shared', 'registry.json')

module.exports = function ladder(bot, S, goals, v, log) {
  const L = {}
  L.file = FILE
  L.worldKey = () => { const sp = bot.spawnPoint; return sp ? `spawn ${Math.floor(sp.x)},${Math.floor(sp.z)}` : 'unknown' }
  L.load = () => { try { return JSON.parse(fs.readFileSync(FILE, 'utf8')) } catch { return { worlds: {} } } }
  const safeRename = (tmp, dst) => { try { fs.renameSync(tmp, dst) } catch (e) { if (!/EPERM|EBUSY|EACCES/.test(String(e.code || e.message))) throw e; try { fs.writeFileSync(dst, fs.readFileSync(tmp)); fs.unlinkSync(tmp) } catch (e2) { throw e2 } } }
  L.save = (reg) => { try { fs.mkdirSync(path.dirname(FILE), { recursive: true }); const tmp = FILE + '.' + (bot.username || 'bot') + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(reg, null, 1)); safeRename(tmp, FILE) } catch (e) { log('LADDER', 'registry write failed: ' + e.message) } }
  L.world = (reg) => { const k = L.worldKey(); reg.worlds[k] = reg.worlds[k] || { shafts: [], rooms: [] }; return reg.worlds[k] }
  L.shafts = () => L.world(L.load()).shafts
  L.rooms = () => L.world(L.load()).rooms
  L.nearestShaft = (p, r = 250) => L.shafts().filter(s => s.bottom && Math.hypot(s.entry[0] - p.x, s.entry[2] - p.z) <= r).sort((a, b) => Math.hypot(a.entry[0] - p.x, a.entry[2] - p.z) - Math.hypot(b.entry[0] - p.x, b.entry[2] - p.z))[0] || null
  L.putShaft = (sh) => { const reg = L.load(), w = L.world(reg), i = w.shafts.findIndex(s => s.id === sh.id); if (i >= 0) w.shafts[i] = sh; else w.shafts.push(sh); L.save(reg) }
  L.putRoom = (rm) => { const reg = L.load(), w = L.world(reg), i = w.rooms.findIndex(s => s.id === rm.id); if (i >= 0) w.rooms[i] = rm; else w.rooms.push(rm); L.save(reg) }

  const sleep = (ms) => new Promise(r => setTimeout(r, ms))
  // a full block a ladder can hang on (not leaves, glass or anything see-through)
  const solid = (p) => { const b = S.block(p); return !!b && b.boundingBox === 'block' && !S.isLiquid(b) && !/leaves|glass|ice|slab|stairs|fence|wall$|_log$|_wood$/.test(b.name) }
  const liquidNear = (p) => { for (const [dx, dy, dz] of [[0, 0, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, -1, 0], [0, 1, 0]]) { const b = S.block(p.offset(dx, dy, dz)); if (b && (S.isLiquid(b) || S.isWaterish(b) || /lava/.test(b.name))) return true } return false }
  const ladders = () => S.count('ladder')
  // fill the missing wall cell `wb` from a solid neighbour: the cell below it (placing on its top face), then the one above, then the sides. An
  // older version took whichever block object existed (an air block is an object too) and always used the top face (docs/BUG-HUNT-2026-11-10.md,
  // finding 16). Only a face the eye can reach and see is clicked (Walter's rule 1): a gap sealed in the rock beside the next shaft cell has no such face
  // until that cell is dug, and the old click on the top face of the block below it went through the rock (physics lab 2026-12-18, LD1).
  const FILL_SIDES = [[0, -1, 0], [0, 1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]]
  const fillRefs = (wb) => FILL_SIDES.map(([dx, dy, dz]) => ({ b: S.block(wb.offset(dx, dy, dz)), face: v(-dx, -dy, -dz) })).filter(r => r.b && r.b.boundingBox === 'block' && !S.isLiquid(r.b))
  const clickable = (ref) => !S.canClickFace || S.canClickFace(ref.b, ref.face)
  const wallFill = async (wb, name, onError = () => false) => {
    const below = S.block(wb.offset(0, -1, 0)), above = S.block(wb.offset(0, 1, 0))
    const first = below && below.boundingBox === 'block' ? { b: below, face: v(0, 1, 0) } : above && above.boundingBox === 'block' ? { b: above, face: v(0, -1, 0) } : null
    for (const ref of [first, ...fillRefs(wb).filter(r => !first || !r.b.position.equals(first.b.position))]) {
      if (!ref || S.isLiquid(ref.b) || !clickable(ref)) continue
      if (await S.placeAgainst(ref.b, ref.face, name).catch(onError)) return true
    }
    return false
  }
  const passable = (c) => { const b = S.block(c); return !!b && b.boundingBox === 'empty' && !S.isLiquid(b) }
  // 7 sticks -> 3 ladders; sticks from planks from logs (S.craft fills in the intermediates)
  L.ensureLadders = async (n, { expedition = false, guard } = {}) => {
    for (let k = 0; k < 8 && ladders() < n; k++) {
      const before = ladders()
      // One recursive stick craft uses one plank variant. With fragmented
      // timber, ask for a batch a single stack can actually supply.
      let batch = 9
      if (expedition) S.check()
      if (expedition && n - before > 3 && S.consts?.LOG_RE) {
        let best = 0
        for (const it of S.items()) {
          if (S.consts.LOG_RE.test(it.name)) best = Math.max(best, it.count * 8)
          if (/_planks$/.test(it.name)) best = Math.max(best, Math.floor(it.count / 2) * 4)
        }
        const recipes = Math.floor((best + S.count('stick')) / 7)
        if (recipes > 0) batch = Math.min(9, recipes * 3)
      }
      try { await S.craft('ladder', Math.min(before + batch, n), guard && { tableWalk: guard.tableWalk }) }
      catch (e) { rethrowCancellation(e) }
      guard?.checkpoint()
      if (ladders() <= before) break
    }
    return ladders()
  }
  // place a ladder in cell c, hung on the wall at c+wall (that wall block must be solid)
  // The ladder's plate sits against the wall; the server refuses it while the player's box overlaps the plate, i.e. while the bot stands in
  // that column pressed toward the wall (04:36: 'refused to place ladder at (-6018, 50, -2355)', the bot in that very cell, off centre). So a bot
  // in the column first steps to the side away from the wall, and if the wall it has is open, any other solid side of the cell will do.
  async function awayFromWall(c, wall, guard) {
    const e = bot.entity.position
    if (Math.floor(e.x) !== c.x || Math.floor(e.z) !== c.z || e.y > c.y + 1 || e.y + 1.8 < c.y) return
    const tgt = v(c.x + 0.5 - wall[0] * 0.28, e.y, c.z + 0.5 - wall[1] * 0.28)
    try {
      for (let i = 0; i < 12 && Math.hypot(tgt.x - bot.entity.position.x, tgt.z - bot.entity.position.z) > 0.06; i++) {
        await bot.lookAt(tgt.offset(0, 1.6, 0), true)
        guard?.checkpoint()
        bot.setControlState('sneak', true); bot.setControlState('forward', true); await sleep(50)
        guard?.checkpoint()
      }
    } catch (e) {
      if (guard) rethrowCancellation(e)
    } finally {
      if (!guard?.displaced()) { bot.setControlState('forward', false); bot.setControlState('sneak', false) }
    }
  }
  async function hang(c, wall, expedition = false, guard) {
    const cur = S.block(c); if (cur && cur.name === 'ladder') return true
    const sides = [wall, ...[[1, 0], [0, 1], [-1, 0], [0, -1]].filter(([x, z]) => x !== wall[0] || z !== wall[1])]
    for (const w0 of sides) {
      const w = S.block(c.offset(w0[0], 0, w0[1])); if (!w || w.boundingBox !== 'block' || !solid(w.position)) continue
      if (expedition && !S.canSee(w)) continue
      guard?.checkpoint()
      await awayFromWall(c, w0, guard)
      guard?.checkpoint()
      // at home too, only a face in reach and view (rule 1; a trip checks the block's sight above): from a branch beside the column, or from
      // the rung above (its plate hides the wall below it), the old click went through the rock (physics lab 2026-12-18, LD6)
      if (!expedition && !clickable({ b: w, face: v(-w0[0], 0, -w0[1]) })) continue
      if (await S.placeAgainst(w, v(-w0[0], 0, -w0[1]), 'ladder').catch(rethrowCancellation)) return true
    }
    return false
  }

  // A placement acknowledgement can race a block update. Keep the same
  // backing throughout the expedition so the tunnel knows which side to spare.
  async function secureRung(sh, c) {
    const wall = sh.wall
    for (let i = 0; i < 3; i++) {
      S.check()
      if (!L.inColumn(sh) || Math.floor(bot.entity.position.y) !== c.y) return false
      const cur = S.block(c)
      if (cur?.name === 'ladder') return true
      if (!cur || !ladders() || liquidNear(c)) return false
      if (cur.name === 'torch') {
        // Only a loose floor light in our own newly opened rung cell.
        if (S.placedLog?.at(c, cur.name)?.by !== bot.username || !S.canSee(cur) || !await S.digBlock(cur, { force: true })) return false
        await S.wait(150)
      }
      const w = S.block(c.offset(wall[0], 0, wall[1]))
      if (!w || !solid(w.position)) return false
      if (i) await L.centre(sh)
      await awayFromWall(c, wall)
      if (!L.inColumn(sh) || Math.floor(bot.entity.position.y) !== c.y) return false
      await S.placeAgainst(w, v(-wall[0], 0, -wall[1]), 'ladder')
      await S.wait(150)
      if (S.block(c)?.name === 'ladder') return true
    }
    return false
  }

  // the shaft column (entry down to the bottom): no torches or other blocks go in it
  L.isShaftCell = (p) => L.shafts().some(sh => sh.bottom && p.x === sh.entry[0] && p.z === sh.entry[2] && p.y < sh.entry[1] && p.y >= sh.bottom[1])
  // Repair the ladder within reach: every shaft cell from the bottom up to the feet + 3 gets its ladder back. A torch (or anything see-through)
  // in the cell goes first, a missing wall block is filled with the bot's own stone. OzoGo444's shaft had no ladder at y50-51 (a torch in the
  // bottom cell, 'ladder would not hang at y50'), so neither bot could climb out from the bottom (04:29, 04:34) and one dug up into lava.
  L.repair = async (sh, guard) => {
    if (!sh || !sh.bottom) return 0
    const wall = sh.wall || [1, 0], me = bot.entity.position, top = Math.min(sh.entry[1] - 1, Math.floor(me.y) + 3)
    let n = 0
    for (let y = sh.bottom[1]; y <= top; y++) {
      guard?.checkpoint()
      const c = v(sh.entry[0], y, sh.entry[2]), cur = S.block(c)
      if (!cur || cur.name === 'ladder' || cur.boundingBox === 'block') continue
      if (S.dist(c.offset(0.5, 0.5, 0.5)) > 4.5) continue
      if (sh.expedition) {
        if (liquidNear(c)) continue
        if (!S.isAir(cur)) {
          if (cur.name !== 'torch' || S.placedLog?.at(c, cur.name)?.by !== bot.username || !S.canSee(cur)) continue
          if (!await S.digBlock(cur, { force: true })) continue
        }
      } else if (cur.boundingBox === 'empty' && !/^(air|cave_air)$/.test(cur.name) && !S.isLiquid(cur)) { try { await bot.dig(cur, true) } catch {} await sleep(250) }
      const wb = c.offset(wall[0], 0, wall[1])
      if (!solid(wb)) {
        // each block type the bag holds, not only the first one found: a fill that does not take must not stop the repair at that type (the ladder at 8,53,3 stayed
        // missing for 270 s while the bag held both dirt and cobblestone; run iron-shaft-round-trip-20261212-032913, the cause of the failed fill is not in its artifacts)
        // from a face in reach and view only (rule 1): from below the gap the top face under it is turned away, and from higher up the rung
        // above it hides it (physics lab 2026-12-18, LD2, LD6). Nothing in view: the rung hangs on another solid side (hang; mining guards a
        // rung's backing on any side) and the wall waits for a later repair
        if (fillRefs(wb).some(clickable)) for (const f of S.items().filter((i, k, a) => /^(cobblestone|cobbled_deepslate|dirt|stone)$/.test(i.name) && a.findIndex(j => j.name === i.name) === k)) {
          guard?.checkpoint()
          await wallFill(wb, f.name, rethrowCancellation)
          guard?.checkpoint()
          if (solid(wb)) break
          log('LADDER', 'repair: wall cell ' + wb + ' still open after ' + f.name)
        }
      }
      if (ladders() < 1) {
        guard?.checkpoint()
        await L.ensureLadders(4, { guard })
        // Crafting may have taken us to a table away from this rung.
        if (ladders() < 1 || (guard && !L.inColumn(sh))) break
        if (S.dist(c.offset(0.5, 0.5, 0.5)) > 4.5) continue
      }
      if (await hang(c, wall, sh.expedition, guard) && (!sh.expedition || S.block(c)?.name === 'ladder')) n++
    }
    if (n) log('LADDER', 'repaired ' + n + ' ladder(s) in ' + sh.id)
    return n
  }

  // Ride the ladder by hand to level y, the bot already in the shaft column: up = face the wall and hold jump+forward; down = let go and slide
  // (about 3 blocks a second), sneaking the moment the feet reach y so it holds there. The pathfinder has no ladder moves, so a go-to from
  // inside the shaft to a level in it failed both ways (storage room: Smeo444 04:29 from below, OzoGo444 04:43 from above).
  // in the column = in the shaft's own block cell and close to its middle. The old 0.9 radius counted the cell beside it: OzoGo444 stood at
  // (-6019.x, 21, -2355) next to the column (feet in air, pressed against the rock), rideTo held jump and forward for 90 s and never climbed
  // ('climb not rising ... feet air, collidedH true, ground true', 09:49-09:50)
  L.inColumn = (sh) => { const e = bot.entity.position; return Math.floor(e.x) === sh.entry[0] && Math.floor(e.z) === sh.entry[2] && Math.hypot(e.x - sh.entry[0] - 0.5, e.z - sh.entry[2] - 0.5) < 0.6 }
  // Into the shaft column at the bot's own level. The pathfinder treats a cell holding a ladder as solid, so a go-to aimed at the shaft cell
  // never finds a path (OzoGo444 04:58, looping 'not out at the top' every 3 s two blocks from the shaft). Instead: walk to a side cell of the
  // column (digging it open if it is rock, with the usual liquid checks), then step in with the movement keys.
  L.enterColumn = async (sh) => {
    if (L.inColumn(sh)) return true
    const y = Math.floor(bot.entity.position.y), col = v(sh.entry[0], y, sh.entry[2]), w = sh.wall || [1, 0]
    if (y >= sh.entry[1] || y < sh.bottom[1]) return false
    const { onGoal, displaced, checkpoint } = movementGuard()
    checkpoint()
    const me = bot.entity.position
    const sides = [[1, 0], [-1, 0], [0, 1], [0, -1]].filter(([dx, dz]) => dx !== w[0] || dz !== w[1]).map(([dx, dz]) => col.offset(dx, 0, dz))
      .sort((a, b) => a.distanceTo(me) - b.distanceTo(me))
    const open = (c) => passable(c) && passable(c.offset(0, 1, 0)) && solid(c.offset(0, -1, 0))
    // too far from the shaft to work a side cell: tunnel across at this level to within reach of it first (a level walk is the safe way to
    // the ladder; Smeo444 05:15 was 8 blocks off at y59 and the climb was skipped)
    if (sides.every(c => S.dist(c.offset(0.5, 0.5, 0.5)) > 4.5) && S.dist(col.offset(0.5, 0.5, 0.5)) < 24) {
      await S.goto(new goals.GoalNear(col.x, col.y, col.z, 2), { dig: true, ms: 45000, escalate: false }).catch(rethrowCancellation)
      checkpoint()
      if (Math.abs(bot.entity.position.y - y) > 1.5) return false
    }
    // Partition once in distance order. Only the first open side can be
    // used before any await. Recheck every fallback after a failed approach.
    const ready = [], blocked = []
    for (const c of sides) {
      if (open(c)) ready.push(c)
      else blocked.push(c)
    }
    for (const n of [...ready, ...blocked]) {
      if (n !== ready[0] && !open(n)) {
        if (S.dist(n.offset(0.5, 0.5, 0.5)) > 4.5 || !solid(n.offset(0, -1, 0))) continue
        const feet = await S.clearCell(n)
        checkpoint()
        if (feet !== 'ok') continue
        const head = await S.clearCell(n.offset(0, 1, 0))
        checkpoint()
        if (head !== 'ok') continue
      }
      const fl = bot.entity.position.floored()
      if (!(fl.x === n.x && fl.z === n.z)) {
        await S.goto(new goals.GoalBlock(n.x, n.y, n.z), { dig: false, ms: 20000, escalate: false }).catch(rethrowCancellation)
        checkpoint()
      }
      const f2 = bot.entity.position.floored(); if (!(f2.x === n.x && f2.z === n.z) && S.dist(n.offset(0.5, 0, 0.5)) > 1.2) continue
      const t0 = Date.now()
      let pressed = false
      // A short-lived safety goal can finish before lookAt resumes.
      bot.on?.('goal_updated', onGoal)
      try {
        while (Date.now() - t0 < 2500 && !L.inColumn(sh)) {
          try { await bot.lookAt(col.offset(0.5, 1.6, 0.5), true) } catch (e) {
            rethrowCancellation(e)
            checkpoint()
            break
          }
          checkpoint()
          bot.setControlState('forward', true)
          pressed = true
          await sleep(50)
          checkpoint()
        }
      } finally {
        bot.off?.('goal_updated', onGoal)
        if (pressed && !displaced()) bot.setControlState('forward', false)
      }
      if (L.inColumn(sh)) return true
    }
    return L.inColumn(sh)
  }
  const movementContext = () => 'ctx' in S ? S.ctx : null
  const isCancellation = e => e?.name === 'AbortError' || e?.name === 'StepTimeout' || e?.name === 'Interrupt' || S.isAbort?.(e)
  const rethrowCancellation = e => { if (isCancellation(e)) throw e }
  function movementGuard() {
    const ctx = movementContext()
    let replaced = false, expectedGoal = null, interrupted = null
    const onGoal = goal => { if (goal && goal !== expectedGoal) replaced = true }
    const displaced = () => replaced || bot._reflexes?.holder?.('body') || movementContext() !== ctx || bot.pathfinder?.goal || bot._ap?.api?.nav?.nav?.current
    const checkpoint = () => {
      // A successor may already own the keys. Don't run its deadline check or let
      // the caller mistake preemption for an ordinary failed side and retry.
      if (interrupted) throw interrupted
      if (displaced()) {
        replaced = true
        throw Object.assign(new Error('ladder movement interrupted'), { name: 'AbortError' })
      }
      S.check?.()
    }
    // Watch throughout repair. Only the specific table goal belongs to this
    // ride, even if another goal starts and finishes inside the same await.
    const tableWalk = async (goal, opts) => {
      try {
        checkpoint()
        expectedGoal = goal
        const result = await S.goto(goal, opts)
        checkpoint()
        return result
      } catch (e) {
        // Craft retries ordinary failures. Keep cancellation across its catch.
        if (isCancellation(e)) interrupted = e
        throw e
      } finally { expectedGoal = null }
    }
    return { onGoal, displaced, checkpoint, tableWalk }
  }
  function freeToMove(ctx) {
    S.check()
    const api = bot._ap?.api, nav = api?.nav?.nav, safety = api?.safety?.status?.()
    return movementContext() === ctx && !S.aborted?.() && !bot.pathfinder?.goal && !bot.pathfinder?.isMoving?.() &&
      !nav?.current && !nav?.digDepth && !bot._combat?.engaged?.() && !bot._reflexes?.holder('body') &&
      !(bot._breathBusyUntil > Date.now()) && !(bot._ap?.dangerUntil > Date.now()) &&
      !safety?.recovering && !safety?.entombed && !safety?.wantEntomb && (!safety?.action || safety.action === 'none') &&
      bot.heldItem?.name !== 'lava_bucket' && !(bot.health < 14 || bot.food <= 8) && !S.hostilesNear?.(8)?.length &&
      !['forward', 'back', 'left', 'right', 'jump', 'sprint', 'sneak'].some(k => bot.controlState?.[k])
  }

  // A 50 ms sleep can span several catch-up ticks. Release on the first
  // physics step, with a wall-clock fallback for pauses and cancellation.
  async function pulse(slow) {
    let active = true
    const release = () => {
      if (!active) return
      active = false
      bot.setControlState('forward', false)
      if (slow) bot.setControlState('sneak', false)
    }
    try {
      bot.prependOnceListener?.('physicsTick', release)
      if (slow) bot.setControlState('sneak', true)
      bot.setControlState('forward', true)
      await S.wait(50)
    } finally {
      bot.off?.('physicsTick', release)
      release()
    }
  }

  const entryHazard = b => !b || S.isLiquid(b) || S.isWaterish(b) ||
    /sculk|fire|magma|cactus|powder_snow|sweet_berry|wither_rose|dripstone/.test(b.name)
  async function surface(sh, end, approach, ctx) {
    const c = v(...sh.entry), [dx, dz] = sh.wall || [1, 0]
    const aim = c.offset(0.5 - dx * 0.1, 1.6, 0.5 - dz * 0.1)
    const safe = () => {
      const p = bot.entity.position
      if (Date.now() >= end || p.y < c.y || p.y >= c.y + 1 ||
          (!approach && !L.inColumn(sh)) || Math.hypot(p.x - c.x - 0.5, p.z - c.z - 0.5) > 1.6) return false
      const rung = c.offset(0, -1, 0)
      if (approach && !L.inColumn(sh) && !safeLanding(p.floored())) return false
      if (S.block(rung)?.name !== 'ladder' || !solid(rung.offset(dx, 0, dz)) || liquidNear(rung) ||
          !passable(c) || !passable(c.offset(0, 1, 0))) return false
      for (let x = -1; x <= 1; x++) for (let z = -1; z <= 1; z++) for (let y = -1; y <= 1; y++) {
        if (entryHazard(S.block(c.offset(x, y, z)))) return false
      }
      return true
    }
    let pulses = 0
    for (let i = 0; i < 50 && Date.now() < end; i++) {
      if (!freeToMove(ctx)) return false
      const p = bot.entity.position
      if (approach && L.inColumn(sh)) return true
      if (p.y < c.y) return L.inColumn(sh) && S.block(p.floored())?.name === 'ladder'
      if (!safe()) return false
      const d = Math.hypot(aim.x - p.x, aim.z - p.z)
      const u = bot.entity.velocity
      // Coast toward the opening, but counter outward momentum immediately.
      if (d < 0.04 || (u && (aim.x - p.x) * u.x + (aim.z - p.z) * u.z > d * 0.025)) {
        await S.wait(50)
        continue
      }
      const from = p.clone()
      await bot.lookAt(aim, true)
      if (!freeToMove(ctx) || !safe()) return false
      if (from.distanceTo(bot.entity.position) > 0.03) continue
      if (++pulses > 16) return false
      await pulse(d < 0.24)
    }
    S.check()
    return false
  }

  // Into the column from the surface: to a floored cell beside the shaft top, then step in (the entry cell has no floor of its own)
  L.enterTop = async (sh, { expedition = false } = {}) => {
    const ctx = movementContext()
    if (expedition && !freeToMove(ctx)) return false
    if (L.inColumn(sh)) return true
    const exits = L.exits(sh), ex = exits[0]
    if (expedition && ex && (ex.y !== sh.entry[1] || !safeLanding(ex) ||
        [-1, 0, 1].some(y => entryHazard(S.block(ex.offset(0, y, 0)))))) return false
    // From the opposite lip, walking to the backing first crosses the opening
    // only to turn around. Keep the normal guarded walk and surface checks.
    let landing = ex
    if (expedition && ex && bot.entity.onGround && !S.inShelter?.(bot.entity.position)) {
      const entry = v(...sh.entry), [dx, dz] = sh.wall || [1, 0]
      const opposite = entry.offset(-dx, 0, -dz)
      if (ex.equals(entry.offset(dx, 0, dz)) && bot.entity.position.floored().equals(opposite) &&
          exits.some(c => c.equals(opposite)) && safeLanding(opposite) &&
          !S.zoneRefuses?.(ex) && !S.zoneRefuses?.(entry) && !S.zoneRefuses?.(opposite)) landing = opposite
    }
    const goal = landing ? new goals.GoalBlock(landing.x, landing.y, landing.z) : new goals.GoalNear(...sh.entry, 1)
    const guard = !expedition && movementGuard()
    // a plain walk, also from afar: an escalated one dug through Walter's wall round the shaft top and clicked for a pillar to climb it
    // (physics lab 2026-12-18, LD4; rule 3). No path is an honest false.
    const walk = S.goto(goal, { dig: false, ms: 90000, escalate: false })
    if (expedition) {
      const r = await walk
      S.check()
      if (r?.ok === false) return false
      return surface(sh, Date.now() + 2500, true, ctx)
    }
    await walk.catch(rethrowCancellation)
    const c = v(...sh.entry), t0 = Date.now()
    bot.on?.('goal_updated', guard.onGoal)
    try {
      guard.checkpoint()
      while (Date.now() - t0 < 2500 && !L.inColumn(sh)) {
        await bot.lookAt(c.offset(0.5, 0.5, 0.5), true)
        guard.checkpoint()
        bot.setControlState('forward', true)
        await sleep(50)
        guard.checkpoint()
      }
    } catch (e) {
      rethrowCancellation(e)
      guard.checkpoint()
    } finally {
      bot.off?.('goal_updated', guard.onGoal)
      if (!guard.displaced()) bot.setControlState('forward', false)
    }
    return L.inColumn(sh)
  }
  // To the middle of the column cell (within 0.2): a bot pressed to the east edge of the shaft cell climbed nowhere ('climb not rising ... feet air,
  // collidedH true' at y39, 11:47-11:48, the mob farm's ride to y59 failed three times from the same spot)
  L.centre = async (sh, guard) => {
    const cx = sh.entry[0] + 0.5, cz = sh.entry[2] + 0.5, t0 = Date.now()
    try {
      while (Date.now() - t0 < 2500) {
        const e = bot.entity.position, d = Math.hypot(cx - e.x, cz - e.z)
        if (d < 0.2) break
        await bot.lookAt(v(cx, e.y + 1.6, cz), true)
        guard?.checkpoint()
        bot.setControlState('forward', d > 0.3); bot.setControlState('sprint', false); bot.setControlState('sneak', d <= 0.45)
        await sleep(50)
        guard?.checkpoint()
        if (d <= 0.45) {
          bot.setControlState('forward', true)
          await sleep(40)
          guard?.checkpoint()
          bot.setControlState('forward', false)
        }
      }
    } catch (e) {
      if (guard) rethrowCancellation(e)
    } finally {
      if (!guard?.displaced()) { bot.setControlState('forward', false); bot.setControlState('sneak', false) }
    }
    return L.inColumn(sh)
  }
  const safeLanding = c => {
    const floor = c.offset(0, -1, 0)
    return solid(floor) && S.block(floor)?.name !== 'magma_block' && !liquidNear(floor) && !liquidNear(c)
  }
  // A centre within 0.2 can still straddle a branch floor or stand on
  // the ladder plate. Aim halfway across the usable width (0.30..0.5125
  // for an east wall). Release between pulses so gravity can take over.
  async function slide(sh, target, ms, drop = false) {
    const [x, , z] = sh.entry, [dx, dz] = sh.wall || [1, 0]
    const end = Date.now() + ms, ctx = movementContext()
    if (!drop && bot.entity.position.y >= sh.entry[1] &&
        !await surface(sh, Math.min(end, Date.now() + 2500), false, ctx)) return
    let best = bot.entity.position.y, since = Date.now(), pulses = 0
    let lowest = best, correctionLow = best
    while (Date.now() < end && L.inColumn(sh)) {
      if (!freeToMove(ctx)) return
      const p = bot.entity.position
      if (drop ? Math.floor(p.y) <= target : p.y <= target + 0.1) break
      if (!drop) lowest = Math.min(lowest, p.y)
      if (best - p.y >= 0.2) { best = p.y; since = Date.now() }
      if (Date.now() - since >= 500) {
        const below = v(x, Math.floor(p.y) - 1, z)
        const clear = () => {
          const b = S.block(below)
          return b && (drop ? S.isAir(b) && safeLanding(below) : b.name === 'ladder' && !liquidNear(below))
        }
        if (!drop) {
          // Renew only for four new blocks since the last attempt. A bounce
          // can't raise the baseline, even if we correct at the top of it.
          if (correctionLow - lowest >= 4) pulses = 0
          correctionLow = lowest
        }
        if (++pulses > 3 || !clear()) break
        const aim = v(x + 0.5 - dx * 0.1, p.y + 1.6, z + 0.5 - dz * 0.1)
        if (Math.hypot(aim.x - p.x, aim.z - p.z) > 0.04) {
          await bot.lookAt(aim, true)
          if (!freeToMove(ctx) || Date.now() >= end || !L.inColumn(sh) || Math.floor(bot.entity.position.y) !== below.y + 1 || !clear()) break
          await pulse(false)
        }
        since = Date.now()
      }
      await S.wait(50)
    }
    S.check()
  }
  L.rideTo = async (sh, y, ms = 40000, { existingOnly = false } = {}) => {
    // A side trip can use only an intact column. No approach, repair or
    // re-entry by excavation if contact is lost. Propagate interruptions.
    if (existingOnly && !L.inColumn(sh)) return false
    // not in the column yet (or drifted out of it since the caller's check): step in first, a failed step ends the ride, logged
    if (!L.inColumn(sh) && !(await L.enterColumn(sh))) { log('LADDER', 'rideTo y' + y + ': could not get into the column from ' + bot.entity.position.floored()); return false }
    if (!L.inColumn(sh)) return false
    if (sh.expedition && bot.entity.position.y > y + 0.2) {
      await slide(sh, y, ms)
      return L.inColumn(sh) && Math.floor(bot.entity.position.y) === y
    }
    const guard = movementGuard()
    const { checkpoint, displaced, onGoal } = guard
    checkpoint()
    let riding = true
    bot.on?.('goal_updated', onGoal)
    const w = sh.wall || [1, 0], at = () => bot.entity.position.y
    try {
      await L.centre(sh, guard)
      checkpoint()
      const t0 = Date.now()
      if (at() < y - 0.2) {
        if (!existingOnly) {
          await L.repair(sh, guard).catch(rethrowCancellation)
          checkpoint()
          if (!L.inColumn(sh) || Date.now() - t0 >= ms) return false
        }
        await bot.lookAt(v(sh.entry[0] + 0.5 + w[0], at() + 1.6, sh.entry[2] + 0.5 + w[1]), true)
        checkpoint()
        if (Date.now() - t0 >= ms) return false
        bot.setControlState('jump', true); bot.setControlState('forward', true)
        let lastLog = Date.now(), y0 = at(), idle = 0
        while (Date.now() - t0 < ms && at() < y + 0.05) {
          await sleep(50)
          checkpoint()
          if (existingOnly) {
            if (!L.inColumn(sh) || S.block(S.flo(bot.entity.position))?.name !== 'ladder') return false
          }
          if (Date.now() - t0 >= ms || at() >= y + 0.05) break
          // the keys are held again every tick: another layer clears the controls mid-climb (logged 05:23-05:24: 'keys ' empty, collided with
          // the wall, feet in the ladder, not rising for 25 s at the shaft bottom)
          const cs = bot.controlState || {}
          if (!cs.jump || !cs.forward || cs.sneak) { try { bot.setControlState('sneak', false); bot.setControlState('jump', true); bot.setControlState('forward', true) } catch {} }
          // a climb that does not rise: say what the body sees (feet block, collision, keys) every 5 s, and press the keys again
          if (Date.now() - lastLog > 5000) {
            lastLog = Date.now()
            if (at() - y0 < 0.5) {
              // two checks in a row (10 s) with no height gained: the ride ends and the caller plans again. Holding jump with no rung to climb
              // hops the bot on the spot until the budget runs out (40-90 s of jumps per ride, nothing placed)
              if (++idle >= 2) { log('LADDER', 'climb stopped: no height gained in 10 s at y' + at().toFixed(2) + ' in ' + sh.id); break }
              const fb = S.block(bot.entity.position.floored()), cs = bot.controlState || {}
              log('LADDER', 'climb not rising at y' + at().toFixed(2) + ': feet ' + (fb && fb.name) + ', collidedH ' + !!bot.entity.isCollidedHorizontally + ', ground ' + bot.entity.onGround + ', keys ' + Object.keys(cs).filter(k => cs[k]).join('+') + ', yaw ' + bot.entity.yaw.toFixed(2))
              if (existingOnly) break
              try {
                if (!L.inColumn(sh) || Math.hypot(bot.entity.position.x - sh.entry[0] - 0.5, bot.entity.position.z - sh.entry[2] - 0.5) > 0.35) {
                  bot.clearControlStates()
                  // Entry owns its walks and cleanup. Its pathfinder goals
                  // are expected, so resume watching only on normal return.
                  riding = false
                  bot.off?.('goal_updated', onGoal)
                  const entered = await L.enterColumn(sh)
                  bot.on?.('goal_updated', onGoal)
                  riding = true
                  checkpoint()
                  if (!entered || Date.now() - t0 >= ms) break
                  await L.centre(sh, guard)
                  checkpoint()
                  if (Date.now() - t0 >= ms) break
                }
                // hopping under a missing rung that was out of reach when the ride began: hang it from here (the bag has ladders), instead
                // of hopping 5 s more and ending the ride (physics lab 2026-12-18, LD2: 'climb stopped' at y58 under a gap in the rungs)
                if (ladders() > 0) {
                  bot.clearControlStates()
                  await L.repair(sh, guard).catch(rethrowCancellation)
                  checkpoint()
                  if (!L.inColumn(sh) || Date.now() - t0 >= ms) break
                }
                await bot.lookAt(v(sh.entry[0] + 0.5 + w[0], at() + 1.6, sh.entry[2] + 0.5 + w[1]), true)
                checkpoint()
                if (Date.now() - t0 >= ms) break
                bot.setControlState('sneak', false); bot.setControlState('jump', true); bot.setControlState('forward', true)
              } catch (e) {
                rethrowCancellation(e)
                if (!riding) return false
                checkpoint()
              }
            } else idle = 0
            y0 = at()
          }
        }
      } else if (at() > y + 0.2) {
        bot.clearControlStates()
        let best = at(), since = Date.now()
        while (Date.now() - t0 < ms && at() > y + 0.1) {
          await sleep(50)
          checkpoint()
          if (best - at() >= 0.2) { best = at(); since = Date.now() }
          else if (Date.now() - since >= 500 && L.inColumn(sh)) {
            // not sliding: the box rests on the top rung's plate (a centre within 0.2 still reaches over it) or on a ledge. One step toward
            // the side away from the wall, as a trip's slide does (physics lab 2026-12-18, LD2: enterTop then rideTo down sat on the plate 40 s)
            await bot.lookAt(v(sh.entry[0] + 0.5 - w[0] * 0.1, at() + 1.6, sh.entry[2] + 0.5 - w[1] * 0.1), true)
            checkpoint()
            await pulse(false)
            checkpoint()
            since = Date.now()
          }
        }
      }
      bot.clearControlStates(); bot.setControlState('sneak', true); await sleep(300)
      checkpoint()
    } catch (e) {
      rethrowCancellation(e)
      if (existingOnly) throw e
      checkpoint()
    } finally {
      bot.off?.('goal_updated', onGoal)
      if (riding && !displaced()) bot.clearControlStates()
    }
    return Math.abs(at() - y) < 0.8
  }

  // Blocks that ended up IN the shaft column (a pillar or seal placed there: dirt at y40-41 of OzoGo444's shaft, 08:47) are dug out again from above,
  // topmost first, and the rungs hung back. Returns how many were removed.
  L.clearPlug = async (sh) => {
    if (!sh || !sh.bottom) return 0
    let n = 0
    for (let pass = 0; pass < 8; pass++) {
      let plug = null
      for (let y = sh.entry[1] - 1; y >= sh.bottom[1]; y--) { const b = S.block(v(sh.entry[0], y, sh.entry[2])); if (b && b.boundingBox === 'block' && b.name !== 'ladder' && !/chest|barrel|furnace|table|bed/.test(b.name)) { plug = y; break } }
      if (plug == null) return n
      if (!L.inColumn(sh)) { if (!(await L.enterTop(sh, sh)) && !(await L.enterColumn(sh))) return n }
      if (!(await L.rideTo(sh, plug + 1, 40000))) return n
      const b = S.block(v(sh.entry[0], plug, sh.entry[2]))
      if (b && b.boundingBox === 'block' && await S.digBlock(b, { force: !sh.expedition }).catch(() => false)) { n++; log('LADDER', 'cleared a ' + b.name + ' plug at y' + plug + ' in ' + sh.id) } else return n
      await L.repair(sh).catch(() => 0)
    }
    return n
  }

  // dig a new laddered shaft down from entry (the bot's feet cell at the top) to targetY. Returns the shaft record (also saved).
  // every block of the shaft is filed under its id in the provenance ledger (brain/ledger/scope.js)
  L.dig = (entry, targetY, o = {}) => scope.within({ id: (o.into && o.into.id) || `${o.by || bot.username}-${entry.x},${entry.z}`, kind: 'shaft', label: 'Shaft' }, () => L._dig(entry, targetY, o))
  // The safety light runs between digs. Reserve only the active ladder column,
  // even before the first rung exists in the shared registry.
  L._dig = async (entry, targetY, opts = {}) => {
    if (!opts.expedition) return digColumn(entry, targetY, opts)
    const column = { x: entry.x, z: entry.z, top: opts.into?.entry[1] ?? entry.y, bottom: targetY }
    bot._ladderWork = column
    let work
    try { return await digColumn(entry, targetY, { ...opts, started: sh => { work = sh } }) }
    catch (e) {
      // The first drop has no previous rung checkpoint. Save the surface
      // datum only if the player actually fell into this newly opened hole.
      if (work && !work.bottom && L.inColumn(work) && Math.floor(bot.entity.position.y) === entry.y - 1) {
        work.bottom = [...work.entry]
        work.end = 'first rung pending'
        L.putShaft(work)
      }
      throw e
    } finally { if (bot._ladderWork === column) delete bot._ladderWork }
  }
  async function digColumn(entry, targetY, { expedition, started, handoff, stop, wall = null, by = bot.username, into = null } = {}) {
    // the ladder wall: a solid side all the way is checked as we go; start with the first solid side of the entry's column
    const sides = [[1, 0], [0, 1], [-1, 0], [0, -1]]
    wall = wall || sides.find(([dx, dz]) => solid(entry.offset(dx, -1, dz))) || [1, 0]
    if (into) wall = into.wall || wall
    const sh = into || { id: `${by}-${entry.x},${entry.z}`, by, entry: [entry.x, entry.y, entry.z], wall, bottom: null, at: Date.now(), levels: [], digging: true }
    sh.digging = true
    if (expedition) { sh.targetY = handoff ? entry.y : targetY; started(sh) }
    if (!expedition) L.putShaft(sh)
    // Between the break and placement the player is one below the last
    // confirmed rung. Walking to that rung can't work until the gap is fixed.
    const inGap = () => expedition && into && L.inColumn(sh) && Math.floor(bot.entity.position.y) === entry.y - 1
    const atRung = expedition && into && L.inColumn(sh) && Math.floor(bot.entity.position.y) === entry.y
    if (!inGap() && !atRung) await S.goto(new goals.GoalBlock(entry.x, entry.y, entry.z), { dig: false, ms: 30000, escalate: false })
    if (expedition) {
      await S.wait(250)
      if (inGap()) {
        const gap = entry.offset(0, -1, 0)
        const cell = S.block(gap)
        if (!cell || !(S.isAir(cell) || ['torch', 'ladder'].includes(cell.name)) ||
            !safeLanding(gap) || !await secureRung(sh, gap)) return null
        entry = gap
        sh.bottom = [entry.x, entry.y, entry.z]
        sh.end = 'in progress'; sh.at = Date.now(); L.putShaft(sh)
      } else if (!L.inColumn(sh) && S.dist(entry) < 3 && Math.floor(bot.entity.position.y) === entry.y) {
        await S.goto(new goals.GoalBlock(entry.x, entry.y, entry.z), { dig: false, ms: 6000, escalate: false })
        await S.wait(250)
      }
    }
    if ((expedition && Math.floor(bot.entity.position.y) !== entry.y) || S.flo(bot.entity.position).x !== entry.x || S.flo(bot.entity.position).z !== entry.z) { log('LADDER', 'could not stand on the shaft entry ' + entry); return null }
    let y = entry.y, why = 'target', laddered = entry.y
    for (let steps = 0; y > targetY && steps < 160; steps++) {
      S.check()
      if (expedition && (!L.inColumn(sh) || Math.floor(bot.entity.position.y) !== y)) { why = 'left shaft'; break }
      // Finish a pending rung before stopping at the last secure checkpoint.
      if (stop?.()) { why = 'injured'; break }
      if (expedition && S.stepDeadline && S.stepDeadline - Date.now() < 120000) { why = 'return reserve'; break }
      if (expedition && !ladders()) { why = 'no ladders'; break }
      if (!expedition && ladders() < 2) { await L.ensureLadders(12); if (ladders() < 1) { why = 'no ladders'; break } }
      const c = v(entry.x, y, entry.z), below = c.offset(0, -1, 0), below2 = c.offset(0, -2, 0)
      if (liquidNear(below) || liquidNear(below2)) { why = 'liquid below'; break }
      // a cave right under the next step: the shaft ends here (falling into it is how bots died)
      const b2 = S.block(below2); if (!b2 || (b2.boundingBox === 'empty' && !solid(below2.offset(0, -1, 0)))) { why = 'open below'; break }
      if (expedition && (b2.boundingBox !== 'block' || b2.name === 'magma_block')) { why = 'unsafe landing'; break }
      // the ladder wall must be solid at the next level; if not, set a block there (its own cobblestone)
      const wb = below.offset(wall[0], 0, wall[1])
      let fillLater = null
      if (!solid(wb)) {
        const f = S.items().find(i => /^(cobblestone|cobbled_deepslate|dirt|stone)$/.test(i.name))
        if (!f) { why = 'no ladder wall'; break }
        // a gap sealed in the rock (nothing of it in view from up here): filled from inside the next cell once it is dug and the bot is in it
        if (!(await wallFill(wb, f.name))) fillLater = f.name
      }
      // dig the block under the feet, drop one block into it, then hang the ladder in that cell on the wall (the top cell is the
      // surface the bot stands on: no wall there, the ladders start one below)
      const bb = S.block(below)
      // Pursue can be displaced by iron even during the first break. Hand
      // over just this rung, never a different goal's entire depth target.
      if (handoff) {
        sh.targetY = below.y
        sh.end = 'rung pending'
        L.putShaft(sh)
      }
      if (bb && bb.boundingBox !== 'empty') {
        let dug = expedition ? await S.digBlock(bb) : await S.digBlock(bb, { force: true }).catch(() => false)
        if (expedition && !dug && L.inColumn(sh) && Math.floor(bot.entity.position.y) === y) {
          await L.centre(sh)
          await S.wait(250)
          const again = S.block(below)
          S.check()
          if (again?.name === bb.name && !liquidNear(below) && !liquidNear(below2)) dug = await S.digBlock(again)
          else if (again && S.isAir(again)) dug = true
        }
        if (!dug) { why = 'could not dig y' + (y - 1); break }
      }
      if (expedition) await slide(sh, y - 1, 3000, true)
      else {
        const t0 = Date.now()
        let nudged = false
        while (Date.now() - t0 < 3000 && Math.floor(bot.entity.position.y) > y - 1) {
          await sleep(100)
          // still up after 0.6 s: the box hangs over the floor of a side pocket (the step away from the wall for the last rung put it there),
          // so step toward the middle of the open cell as a trip does (physics lab 2026-12-18, LD1: 'did not drop' beside a cave pocket)
          if (!nudged && Date.now() - t0 >= 600 && Math.floor(bot.entity.position.y) > y - 1 && L.inColumn(sh)) { nudged = true; await slide(sh, y - 1, 2400, true) }
        }
      }
      if (Math.floor(bot.entity.position.y) > y - 1) { why = 'did not drop'; break }
      y -= 1
      if (fillLater && !solid(wb)) {
        // from inside the cell beside the gap, stepped away from the wall: the rung above no longer hides the face under the gap
        await awayFromWall(below, wall)
        if (!(await wallFill(wb, fillLater))) { why = 'no ladder wall at y' + y; break }
      }
      if (!(expedition ? await secureRung(sh, below) : await hang(below, wall))) { why = 'ladder would not hang at y' + y; break }
      if (expedition) {
        const rung = S.block(v(entry.x, y, entry.z))
        if (!rung || rung.name !== 'ladder') { why = 'unconfirmed rung at y' + y; break }
        // An interruption must leave a reusable route to the last observed rung.
        sh.bottom = [entry.x, y, entry.z]; sh.at = Date.now(); sh.end = 'in progress'
        L.putShaft(sh)
      }
      laddered = y
      // Stop at an exposed vein while it is still in reach. Never mine the
      // wall supporting the ladder. The normal gather skill checks sight again.
      if (expedition && sh.entry[1] - y >= 10 && S.seen(/^(deepslate_)?iron_ore$/, { radius: 3, needSight: true })
        .some(b => b.position.y >= y && (b.position.x !== entry.x + wall[0] || b.position.z !== entry.z + wall[1]))) { why = 'visible iron'; break }
      if (steps % 6 === 5) {
        if (expedition) await S.wait(200) // collect in place; never chase drops out of the column
        else await S.pickup(3, 1500).catch(() => {})
      }
    }
    // the bottom is the last cell that has a ladder: when the ladder would not hang at the next level, the bot dropped into an air cell there,
    // and a walk to that cell never ends (the iron step stalled on it at y-5, work order step-iron)
    const bottom = laddered
    sh.bottom = [entry.x, bottom, entry.z]
    sh.digging = !!expedition && /^(injured|return reserve|ladder would|unconfirmed|no ladders|left shaft|could not dig|did not drop)/.test(why)
    if (!sh.digging) delete sh.targetY
    sh.end = why; sh.at = Date.now()
    if (!expedition || bottom < sh.entry[1] || y < bottom) L.putShaft(sh)
    if (into) sh.levels = (sh.levels || []).concat([bottom])
    log('LADDER', `shaft ${sh.id}: from y${entry.y} down to y${bottom} (${why})`)
    return sh
  }

  // the cell a ride down walks to: the recorded bottom, or the ladder above it when the bottom is an air cell (a failed hang left it). Nothing
  // holds the bot in an air cell, so a walk to it never ends (work order step-iron: the iron goal waited on it at y-5 for 45 s)
  L.rideBottom = (sh) => { const b = v(...sh.bottom), c = S.block(b); return c && /^(air|cave_air)$/.test(c.name) ? b.offset(0, 1, 0) : b }
  // ride a shaft: down to its bottom or up to its entry (the pathfinder climbs ladders; a plain walk only, never escalation)
  L.down = async (sh) => {
    const e = v(...sh.entry), b = L.rideBottom(sh)
    await S.goto(new goals.GoalNear(e.x, e.y, e.z, 1), { dig: false, ms: 90000, escalate: false })
    const r = await S.goto(new goals.GoalBlock(b.x, b.y, b.z), { dig: false, ms: 90000, escalate: false })
    return r.ok || S.dist(b.offset(0.5, 0, 0.5)) < 2
  }
  // Up and out (bug hunt 2026-11-10 #6): the entry cell has no floor (the first ladder hangs one below it), so a go-to aimed at it counted as
  // reached on the top rung and the bot slid back down when the keys were let go: ladder bobbing. Now the bot climbs by hand past the top and
  // steps off onto a floored cell beside the entry; success only when it stands on ground at entry level or above.
  L.exits = (sh) => {
    const e = v(...sh.entry), w = sh.wall || [1, 0]
    // the wall side first: holding forward against the wall at the top walks the bot straight onto it
    // at the entry's level or up to two above it: the ground beside the shaft can be higher than the entry cell (OzoGo444's shaft top at y65 has grass
    // at y65 beside it, so the way out is the cell at y66, and "exits 0" looped the climb 3 times a second)
    const out = []
    for (let dy = 0; dy <= 2; dy++) for (const [dx, dz] of [w, [-w[1], w[0]], [w[1], -w[0]], [-w[0], -w[1]]]) { const c = e.offset(dx, dy, dz); if (passable(c) && passable(c.offset(0, 1, 0)) && solid(c.offset(0, -1, 0))) out.push(c) }
    return out
  }
  const outAt = (sh) => bot.entity.onGround && bot.entity.position.y >= sh.entry[1] - 0.01 && !L.inColumn(sh) && !/ladder/.test((S.block(bot.entity.position.floored()) || {}).name || '')
  L.up = async (sh) => {
    const e = v(...sh.entry), b = v(...sh.bottom)
    if (outAt(sh)) return true
    if (!L.inColumn(sh) && S.dist(b) > 3 && Math.abs(bot.entity.position.y - b.y) <= 3) {
      const ms = sh.expedition ? 20000 : 90000
      await S.goto(new goals.GoalNear(b.x, b.y, b.z, 1), { dig: false, ms, escalate: false, ...(sh.expedition ? { maxMs: ms } : {}) })
    }
    const guard = movementGuard()
    bot.on?.('goal_updated', guard.onGoal)
    try {
      guard.checkpoint()
      await L.repair(sh, guard).catch(rethrowCancellation)
      guard.checkpoint()
    } finally { bot.off?.('goal_updated', guard.onGoal) }
    if (!L.inColumn(sh)) await L.enterColumn(sh)
    const exits = L.exits(sh)
    if (L.inColumn(sh)) {
      const reached = await L.rideTo(sh, Math.max(e.y, exits.length ? exits[0].y : e.y) + 0.4, 45000)
      // Jumping toward surface exits under a solid ceiling can push us
      // back into the branch. Keep the normal no-dig walk below.
      const ceiling = bot.entity.position.floored().offset(0, 2, 0)
      const capped = sh.expedition && !reached && L.inColumn(sh) && ceiling.y < e.y &&
        S.block(ceiling)?.shapes?.some(([x, y, z, X, Y, Z]) => x === 0 && y === 0 && z === 0 && X === 1 && Y === 1 && Z === 1)
      if (capped && sh.id) { bot._shaftFail = bot._shaftFail || {}; bot._shaftFail[sh.id] = Date.now() }
      // step off: face an exit and walk onto it, jumping (the last rung tops out a little under the floor level)
      for (const x of exits) {
        if (capped || outAt(sh)) break
        const t0 = Date.now()
        bot.on?.('goal_updated', guard.onGoal)
        try {
          guard.checkpoint()
          while (Date.now() - t0 < 2500 && !(outAt(sh) && Math.floor(bot.entity.position.x) === x.x && Math.floor(bot.entity.position.z) === x.z)) {
            await bot.lookAt(x.offset(0.5, 1.6, 0.5), true)
            guard.checkpoint()
            bot.setControlState('forward', true); bot.setControlState('jump', true); await sleep(50)
            guard.checkpoint()
          }
        } catch (e) {
          rethrowCancellation(e)
          guard.checkpoint()
        } finally {
          bot.off?.('goal_updated', guard.onGoal)
          if (!guard.displaced()) bot.clearControlStates()
        }
      }
    }
    if (!outAt(sh) && exits.length) await S.goto(new goals.GoalBlock(exits[0].x, exits[0].y, exits[0].z), { dig: false, ms: 20000, escalate: false }).catch(rethrowCancellation)
    const ok = outAt(sh)
    if (!ok) log('LADDER', 'up ' + sh.id + ': not out at the top (at ' + bot.entity.position.floored() + ', exits ' + exits.length + ')')
    return ok
  }
  return L
}
