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
  // Record the actual decision inputs, independent of the sample clock.
  // Fixed phase names keep even a stalled correction bounded.
  function snapshot () {
    const { position: p, velocity: u, onGround } = bot.entity
    return { x: p.x - stance.x - 0.5, y: p.y - stance.y, z: p.z - stance.z - 0.5,
      onGround, vx: u?.x, vz: u?.z }
  }
  const still = s => Math.hypot(s.vx ?? 0, s.vz ?? 0) < 0.01
  function safe () {
    S.check()
    if (!Number.isFinite(S.stepDeadline) || S.stepDeadline - Date.now() < 165000 || stop?.()) return 'reserve'
    if (S.freeSlots() <= 4 || bot.food <= 8 || bot.health < 14 || S.hostilesNear(8).length) return 'unsafe'
    if (Math.abs(dx) + Math.abs(dz) !== 1 || q.y !== stance.y - 1) return 'geometry'
    if (S.zoneRefuses(q) || S.inZone?.(q) === false || S.inZone?.(stance) === false ||
        S.noDigAt(q, ore.name) || S.isEstablished(ore) || S.inProjectField?.() ||
        LD.rooms().some(({ box: b }) => !b || (q.x >= b.x0 && q.x <= b.x1 && q.y >= b.y0 && q.y <= b.y1 && q.z >= b.z0 && q.z <= b.z1))) return 'protected'
    return route()
  }
  function guard (adjust = false) {
    const s = snapshot()
    if (!s.onGround) return 'airborne'
    if (!(Math.abs(s.y) < 0.01)) return 'height'
    if (!(Math.hypot(s.x, s.z) < 0.45)) return 'outside-arrival'
    if (!adjust && !still(s)) return 'moving'
    const reason = safe()
    if (reason) return reason
    if (!/^(deepslate_)?iron_ore$/.test(ore.name) || S.block(q)?.name !== ore.name ||
        !S.inReach(ore) || !S.canSee(ore) || !S.firstHit(q)?.position.equals(q)) return 'sight'
    if (!S.canHarvest(ore)) return 'tool'
    if (!adjust && !at(stance)) return 'offset'
  }

  S.stopMoving()
  await S.wait(250)
  event.arrival = snapshot()
  event.reason = guard()
  event.arrival.reason = event.reason || 'ready'
  if (event.reason === 'offset') {
    // One short sneaking approach, aimed only at this cell's center.
    event.centerTicks = 0
    try {
      await bot.lookAt(stance.offset(0.5, 1.6, 0.5), true)
      for (; event.centerTicks < 8; event.centerTicks++) {
        event.reason = guard(true)
        if (event.reason) { event.invalidated = snapshot(); break }
        const s = snapshot()
        if (s.x * event.arrival.x + s.z * event.arrival.z <= 0 || (!event.centerTicks && !still(s))) {
          event.reason = 'displaced'
          event.invalidated = s
          break
        }
        if (Math.hypot(s.x, s.z) < 0.15) break
        bot.setControlState('sneak', true)
        bot.setControlState('forward', true)
        await S.wait(50)
      }
    } finally { S.stopMoving() }
    await S.wait(350)
    event.centered = snapshot()
    event.reason ||= guard()
  }
  if (event.reason) return
  const raw = S.count('raw_iron')
  event.attempted = true
  const dug = await S.digBlock(ore, { beforeDig: () => {
    event.beforeDig = snapshot()
    event.reason = guard() || (!ore.harvestTools?.[bot.heldItem?.type] ? 'held-tool' : undefined)
    return !event.reason
  } })
  await S.wait(650)
  const empty = () => /^(air|cave_air)$/.test(S.block(q)?.name)
  if (!dug || !empty()) { event.reason ||= 'dig-failed'; return }
  event.cut = true

  // The general planner can refuse a jump with only two blocks above
  // the landing. Walk into the enclosed step and jump directly back.
  function path () {
    const s = snapshot(), along = s.x * dx + s.z * dz
    if (!(along >= -0.45 && along <= 1.25 && Math.abs(s.x * dz - s.z * dx) < 0.25 &&
        s.y >= -1.01 && s.y <= 0.21)) return 'off-step'
    return safe() || (!empty() ? 'step-blocked' : undefined)
  }
  async function cross (back) {
    try {
      await bot.lookAt((back ? stance : q).offset(0.5, 1.6, 0.5), true)
      if (!still(snapshot()) || (back
        ? !bot.entity.onGround || !S.flo(bot.entity.position).equals(q) || Math.abs(snapshot().y + 1) >= 0.01
        : !at(stance))) return 'displaced'
      for (let i = 0; i < 24; i++) {
        const failure = path()
        if (failure) { event.invalidated = snapshot(); return failure }
        const s = snapshot(), along = s.x * dx + s.z * dz
        if (back ? along < 0.38 : along > 0.9) break
        // At the far wall a box flush with the rock can clip the low
        // ceiling during the jump. Walk to the lip first, then jump once.
        const jump = back && !event.jump && along <= 0.85 && s.onGround && Math.abs(s.y + 1) < 0.01
        if (jump) event.jump = s
        bot.setControlState('jump', jump)
        bot.setControlState('forward', true)
        await S.wait(50)
      }
    } finally { S.stopMoving() }
    await S.wait(500)
    return path()
  }
  if (S.count('raw_iron') === raw && at(stance) && still(snapshot())) {
    event.reason = await cross(false)
    event.step = snapshot()
    if (!event.reason && bot.entity.onGround && Math.abs(event.step.y + 1) < 0.01 &&
        S.flo(bot.entity.position).equals(q)) event.reason = await cross(true)
  }
  event.raw = S.count('raw_iron') - raw
  event.returned = snapshot()
  event.back = at(stance) && still(event.returned) && !path()
  event.reason ||= !event.back ? 'return-unverified' : event.raw > 0 ? 'recovered' : 'no-pickup'
}
