'use strict'

// One short, voluntary coal survey per two-player board. Board facts are
// directions only. The only memory input below is a fresh local observation.
const fs = require('fs')
const { Vec3 } = require('vec3')
const { PRIORITY } = require('../scheduler')
const { eyeOf, blockVisibleFrom } = require('../los')
const { normDim, parseCell, isPos } = require('../memory/world/ids')
const { classify } = require('../memory/world/rules')

const lead = 'ozo/coal-sighting'
const reply = 'smeo/coal-check'
const topic = 'teaching.coal'
const dim = 'overworld'
const point = p => p && [p.x, p.y, p.z].every(Number.isSafeInteger) &&
  Math.abs(p.x) < 30000000 && Math.abs(p.z) < 30000000 && p.y >= -64 && p.y < 320
const vec = p => new Vec3(p.x, p.y, p.z)
const publicCell = r => !r || ((!r.o || r.o === 'world') && !r.a)
const read = file => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))

// Match the horizontal privacy buffer used for personal interests. Even
// unknown containers are excluded. A public survey area cannot override it.
function exclusions(api, mem) {
  const zones = [...(api.privateZones ? api.privateZones() : [])]
  for (const key of Object.keys(mem.data.containers)) zones.push(parseCell(key))
  for (const [name, p] of Object.entries(mem.data.places)) {
    if (!publicCell(p) || /private|room|vault|home|base/i.test(name + ' ' + p.kind)) zones.push(p)
  }
  return zones
}

function install(api) {
  const { bot, scheduler, statePath } = api
  const board = bot._board
  if (board.unit !== 'tick' || !scheduler || !statePath ||
      Object.keys(board.summary().writers || {}).sort().join(',') !== 'ozo,smeo') return
  const teacher = board.writer === 'ozo'
  const policy = statePath('teaching.json')
  const receipt = statePath('coal-check.json')
  const memory = () => bot._memory?.world
  const cell = p => memory().cellsNear(dim, p, 0, 1)[0]?.rec

  // Read consent again on dispatch, during navigation and before disclosure.
  function willing() {
    const ap = bot._ap, mem = memory(), t = bot.time?.timeOfDay
    if (!ap?.active() || ap.keepTaskOff || ap.dangerUntil > Date.now() ||
        !(t >= 0 && (t < 1800 || (t > 9000 && t < 11000))) ||
        !(bot.health >= 18 && bot.food > 14) || bot.isSleeping || bot.currentWindow ||
        bot._combat?.engaged?.() || !bot.entity || !bot.game?.dimension ||
        normDim(bot.game.dimension) !== dim || !Number.isSafeInteger(bot.time.age) ||
        mem?.world.id !== board.world || mem.store.status.readOnly ||
        mem.player !== (api.profile?.get()?.name || bot.username).toLowerCase() ||
        bot._memory.brief?.()?.holds?.some(h => h.step === 'coal')) return
    let c
    try { c = read(policy) } catch { return }
    if (c.world !== board.world || c.writer !== board.writer ||
        c.choice !== (teacher ? 'share' : 'follow') || !point(c.publicCentre) ||
        !Number.isInteger(c.radius) || c.radius < 1 || c.radius > 32) return
    const zones = exclusions(api, mem)
    const inside = p => vec(c.publicCentre).distanceTo(p) <= c.radius &&
      ap.S.inZone(p) && !ap.S.noDigAt(p) && !ap.T?.mem?.noDig(p) &&
      !zones.some(z => !isPos(z) || Math.hypot(p.x - z.x, p.z - z.z) <= (z.r ?? 16))
    if (!inside(bot.entity.position)) return
    return p => point(p) && inside(p) && publicCell(cell(p)) && !mem.hazardsNear(p, 5).length
  }

  function fuel() {
    return bot.inventory.items().reduce((n, i) => n + (/^(coal|charcoal)$/.test(i.name) ? i.count : 0), 0)
  }
  const needsFuel = () => fuel() === 0 && !bot._ap.S.skipCoal &&
    bot.inventory.items().some(i => i.name.endsWith('_pickaxe'))

  function facts() {
    const v = board.view({ kind: 'fact', topic, includeDead: true })
    if (!v.ok || v.broken || v.clock > bot.time.age + 20) return
    return v.records
  }
  function current(records) {
    const active = records.filter(r => r.status === 'open' && r.owner === 'ozo')
    const r = active[0], b = r?.body
    if (active.length !== 1 || r.id !== lead || r.expiresAt - r.createdAt !== 6000 ||
        b?.dim !== dim || b.block !== 'coal_ore' || !point(b) ||
        Object.keys(b).sort().join(',') !== 'block,dim,x,y,z') return
    return vec(b)
  }
  function plan() {
    const allowed = willing()
    if (!allowed) return
    const records = facts()
    if (!records || records.some(r => r.id === reply)) return
    if (teacher) {
      if (records.some(r => r.owner === 'ozo') || fuel() < 6) return
      const seen = memory().cellsNear(dim, bot.entity.position, 6, 64,
        r => r.k === 'coal_ore' && r.st === 'p' && r.s === 'sight')
      const candidate = seen.find(s => allowed(s.pos))
      if (candidate) return { action: 'share', p: vec(candidate.pos) }
      return
    }
    const p = current(records)
    if (!p || !allowed(p)) return
    if (fs.existsSync(receipt)) {
      const saved = read(receipt)
      if (saved.world === board.world && saved.player === memory().player &&
          saved.created === records.find(r => r.id === lead).createdAt && point(saved.p) && p.equals(saved.p)) {
        if (['confirmed', 'corrected'].includes(saved.result)) return { action: 'report', result: saved.result }
        return
      }
    }
    // A peer never overrides my own evidence, including a depletion.
    if (cell(p) || !needsFuel() || !api.nav?.goto || api.nav.nav?.current || bot.entity.position.distanceTo(p) > 32 ||
        memory().recall({ resource: 'coal', dim }).sites.some(s => s.status === 'available')) return
    return { action: 'follow', p, created: records.find(r => r.id === lead).createdAt }
  }

  function observe(p) {
    const eye = eyeOf(bot)
    if (eye.distanceTo(p) > 6 || !blockVisibleFrom(bot, eye, p)) return
    const name = bot.blockAt(p)?.name
    if (!name || (teacher && name !== 'coal_ore') ||
        ['container', 'station', 'bed'].includes(classify(name)?.cat)) return
    // World memory independently checks the ray, dimension, range and light.
    const m = memory()
    const r = m.observeBlock({ via: 'sight', eye, pos: p, dim, name })
    if (r.ok && !r.rejected && m.save()) return name
  }
  function report(result) {
    return board.fact({ lid: 'coal-check', topic, op: 'coal-check', body: { lead, result } })
  }
  async function run(ctx) {
    ctx.checkpoint()
    const job = plan()
    if (!job) return
    if (job.action === 'report') return report(job.result)
    const { p } = job
    if (job.action === 'share') {
      if (observe(p)) return board.fact({ lid: 'coal-sighting', topic, ttl: 6000, op: 'coal-sighting',
        body: { dim, block: 'coal_ore', x: p.x, y: p.y, z: p.z } })
      return
    }
    const valid = () => {
      try {
        const records = facts()
        return !ctx.aborted && willing()?.(p) && needsFuel() && records &&
          !records.some(r => r.id === reply) && current(records)?.equals(p)
      } catch { return false }
    }
    const walk = await api.nav.goto(new api.goals.GoalNear(p.x, p.y, p.z, 2), {
      label: 'check coal sighting', ms: 15000, escalate: false, noLadders: true, isAborted: () => !valid()
    })
    ctx.checkpoint()
    if (!valid()) return
    const name = walk?.ok && observe(p)
    const result = !name ? 'unverified' : name === 'coal_ore' ? 'confirmed' : 'corrected'
    // A failed trip is private and terminal. A verified reply survives a busy
    // board or restart without claiming another look or repeating the walk.
    fs.writeFileSync(receipt + '.tmp', JSON.stringify({ world: board.world, player: memory().player, p, created: job.created, result }))
    fs.renameSync(receipt + '.tmp', receipt)
    if (name) return report(result)
  }

  scheduler.routine({ name: 'board.teaching', priority: PRIORITY.IDLE, idleOnly: true,
    intervalMs: 3000, defaultEnabled: true, due: () => scheduler.idle() && !!plan(),
    make: () => ({ outdoor: true, run }) })
}
module.exports = { install }
