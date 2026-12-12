// The branch ends one cell beyond the walk home. Even if interrupted just
// after the cut, there is a solid tread one block down and room to jump back.
const rock = /^(stone|deepslate|tuff|granite|andesite|diorite|dirt|cobblestone|cobbled_deepslate|(deepslate_)?(iron|coal|copper|redstone|diamond|gold|emerald|lapis)_ore)$/
const clear = /^(air|cave_air|torch|wall_torch)$/

module.exports = async function floorIron (S, LD, shaft, stance, ore, stop, event) {
  const { bot } = S, q = ore.position
  const dx = q.x - stance.x, dz = q.z - stance.z
  const at = p => bot.entity.onGround && Math.abs(bot.entity.position.y - p.y) < 0.01 &&
    Math.abs(bot.entity.position.x - p.x - 0.5) < 0.19 && Math.abs(bot.entity.position.z - p.z - 0.5) < 0.19
  const stable = b => S.solid(b) && rock.test(b.name)
  const dry = p => {
    for (let x = -1; x <= 1; x++) for (let z = -1; z <= 1; z++) {
      for (let y = -1; y <= 1; y++) if (!S.block(p.offset(x, y, z))) return false
    }
    const h = S.hazardNear(p, 1)
    return !h.water && !h.lava && !h.sculk
  }
  function route () {
    const shafts = LD.shafts(), sh = shafts.find(s => s.id === shaft.id)
    if (!sh?.bottom || sh.digging || !sh.wall || !sh.entry || !shaft.expedition ||
        sh.bottom[0] !== sh.entry[0] || sh.bottom[2] !== sh.entry[2] ||
        (dx === sh.wall[0] && dz === sh.wall[1]) ||
        !S.v(...sh.bottom).equals(S.v(...shaft.bottom)) || sh.bottom[1] !== stance.y ||
        shafts.some(s => Math.abs(q.x - s.entry[0]) + Math.abs(q.z - s.entry[2]) <= 1)) return 'shaft'
    const foot = S.v(...sh.bottom)
    const n = Math.abs(foot.x - stance.x) + Math.abs(foot.z - stance.z)
    if (!n || n > 12 || !stance.offset(-n * dx, 0, -n * dz).equals(foot)) return 'off-route'
    for (let i = 0; i <= n; i++) {
      const p = stance.offset(-i * dx, 0, -i * dz)
      const open = b => i === n ? b?.name === 'ladder' : clear.test(b?.name)
      if (!open(S.block(p)) || !open(S.block(p.offset(0, 1, 0))) ||
          !stable(S.block(p.offset(0, -1, 0))) || !dry(p)) return 'return-path'
    }
    // Only safety checks on the enclosing shell. No ore search behind faces.
    for (let x = -1; x <= 1; x++) for (let z = -1; z <= 1; z++) {
      for (let y = -1; y <= 1; y++) {
        const b = S.block(q.offset(x, y, z))
        if (!b || (y <= 0 && (x || z || y) && !stable(b))) return 'unknown-or-unstable'
      }
    }
    if (!dry(q) || !dry(q.offset(0, 1, 0)) || !dry(q.offset(0, 2, 0))) return 'hazard'
    for (const y of [1, 2]) {
      if (!/^(air|cave_air)$/.test(S.block(q.offset(0, y, 0))?.name)) return 'headroom'
      for (const [x, z] of [[dx, dz], [dz, dx], [-dz, -dx]]) {
        if (!stable(S.block(q.offset(x, y, z)))) return 'open-side'
      }
    }
    if (!stable(S.block(q.offset(0, 3, 0)))) return 'roof'
  }
  function readiness () {
    S.check()
    if (!Number.isFinite(S.stepDeadline) || S.stepDeadline - Date.now() < 165000 || stop?.()) return 'reserve'
    if (S.freeSlots() <= 4 || bot.food <= 8 || bot.health < 14 || S.hostilesNear(8).length) return 'unsafe'
    if (!at(stance) || Math.abs(dx) + Math.abs(dz) !== 1 || q.y !== stance.y - 1) return 'stance'
    return route()
  }
  function guard () {
    const reason = readiness()
    if (reason) return reason
    if (!/^(deepslate_)?iron_ore$/.test(ore.name) || S.block(q)?.name !== ore.name ||
        !S.inReach(ore) || !S.canSee(ore) || !S.firstHit(q)?.position.equals(q)) return 'sight'
    if (S.zoneRefuses(q) || S.noDigAt(q, ore.name) || S.isEstablished(ore) || S.inProjectField?.() ||
        LD.rooms().some(({ box: b }) => !b || (q.x >= b.x0 && q.x <= b.x1 && q.y >= b.y0 && q.y <= b.y1 && q.z >= b.z0 && q.z <= b.z1)) ||
        !S.canHarvest(ore)) return 'protected-or-tool'
  }

  S.stopMoving()
  await S.wait(250)
  event.reason = guard()
  if (event.reason) return
  const raw = S.count('raw_iron')
  event.attempted = true
  const dug = await S.digBlock(ore, { beforeDig: () => {
    event.reason = guard()
    return !event.reason && !!ore.harvestTools?.[bot.heldItem?.type]
  } })
  await S.wait(650)
  const empty = () => /^(air|cave_air)$/.test(S.block(q)?.name)
  if (!dug || !empty()) { event.reason ||= 'dig-failed'; return }
  event.cut = true
  const walk = async p => {
    await S.goto(new S.goals.GoalBlock(p.x, p.y, p.z), { dig: false, escalate: false, ms: 5000, maxMs: 5000 })
    S.stopMoving()
    await S.wait(350)
  }
  if (S.count('raw_iron') === raw) {
    event.reason = readiness()
    if (event.reason) return
    await walk(q)
    if (!at(stance) && !route() && empty() && S.flo(bot.entity.position).equals(q)) await walk(stance)
  }
  event.raw = S.count('raw_iron') - raw
  event.back = at(stance) && !route()
  event.reason = !event.back ? 'return-unverified' : event.raw > 0 ? 'recovered' : 'no-pickup'
}
