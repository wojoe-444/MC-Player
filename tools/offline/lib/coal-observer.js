'use strict'

// Preloaded only in the field clients. No fixture, target, arm or judge.
// Each wrapper calls through once. Observer errors can only spoil the evidence.
const path = require('path')
const fs = require('fs')
const xyz = p => p && [p.x, p.y, p.z]

// Origin diagnostics (2026-12-13 changed arm: two window_click packets with no
// recorded owner). Code sites only: repo-relative file:line and the function
// name. Frames outside the code root are dropped, so no absolute path, argument,
// item data or chat text is kept. Recording never changes or drops a packet.
const MAX_FRAMES = 8
const RING = 8
const RING_US = 3e6
function originOf(root) {
  const limit = Error.stackTraceLimit
  let stack = ''
  try { Error.stackTraceLimit = 32; stack = String(new Error().stack || '') } catch { return [] } finally { Error.stackTraceLimit = limit }
  const base = path.resolve(root).toLowerCase() + path.sep
  const sites = []
  for (const line of stack.split('\n').slice(1)) {
    const m = /^\s*at (async )?(?:(.*?) \()?(.+?):(\d+):\d+\)?$/.exec(line)
    if (!m || path.resolve(m[3]) === __filename) continue
    const file = path.resolve(m[3])
    if (!path.isAbsolute(m[3]) || !file.toLowerCase().startsWith(base)) continue
    const fn = String(m[2] || '').replace(/[^\w.$<> ]/g, '').slice(0, 48)
    sites.push(`${m[1] ? 'async ' : ''}${fn ? fn + '@' : ''}${file.slice(base.length).split(path.sep).join('/')}:${m[4]}`)
    if (sites.length === MAX_FRAMES) break
  }
  return sites
}
const num = v => Number.isSafeInteger(v) ? v : null
// Only the slot coordinates of a click; never the item stacks it carries.
const clickOf = d => ({ windowId: num(d?.windowId), slot: num(d?.slot), mode: num(d?.mode), button: num(d?.mouseButton),
  changed: Array.isArray(d?.changedSlots) ? d.changedSlots.length : null })

function observe(api, emit, los, { root = path.dirname(process.argv[1] || '.') } = {}) {
  const { bot, scheduler: s, nav } = api
  const board = bot._board
  const survey = 'board.teaching'
  let walking = false
  const record = (type, more = {}) => {
    try {
      const items = bot.inventory.items()
      emit({ type, us: Number(process.hrtime.bigint() / 1000n), tick: bot.time.age, day: bot.time.timeOfDay,
        task: s.running?.name || null, pos: xyz(bot.entity?.position),
        fuel: items.reduce((n, i) => n + (/^(coal|charcoal)$/.test(i.name) ? i.count : 0), 0),
        pick: items.some(i => i.name.endsWith('_pickaxe')), ...more })
    } catch { emit({ type: 'error' }) }
  }
  function snapshot(type, more) {
    try {
      const mem = bot._memory.world
      const b = board.summary()
      record(type, { health: bot.health, food: bot.food, seq: b.seq, granted: board.permission().granted, active: !!bot._ap.active(), observer: !!bot._memory.status().world.observer?.running,
        world: mem.world.id, player: mem.player, nav: !!nav?.goto,
        known: mem.recall({ resource: 'coal', dim: 'overworld' }).sites.some(x => x.status === 'available'),
        ...more })
    } catch { record('error') }
  }
  // Observe the actual daytime fallback read, even when the hook is absent.
  const offer = api.offerTeaching
  Object.defineProperty(api, 'offerTeaching', { configurable: true, get() {
    if (s.running?.name === 'autopilot' && s.tasks.length === 1 && !s.focuses.length &&
        s.now() - Math.max(s.lastTalkAt, s.lastChatAt) >= s.idleAfterMs) snapshot('gap', { installed: !!offer })
    return offer
  } })
  s.on('start', t => {
    if (t.name === survey) snapshot('dispatch', { priority: t.priority, idle: t.idleOnly, outdoor: t.def.outdoor })
    else record('start', { name: t.name })
  })
  for (const event of ['ended', 'done']) s.on(event, t => { if (t.name === survey) record(event) })
  const fact = board.fact
  board.fact = function (o) {
    record('submit', { lid: o.lid, seq: board.summary().seq })
    const r = fact.apply(this, arguments)
    if (r.ok) record('published', { seq: r.seq, lid: o.lid, granted: board.permission().granted })
    return r
  }
  const go = nav.goto
  nav.goto = function (goal, opts) {
    if (s.running?.name !== survey && opts?.label !== 'check coal sighting') return go.apply(this, arguments)
    walking = true
    let prior
    try { prior = !!bot._memory.world.cellsNear('overworld', goal, 0, 1).length } catch { record('error') }
    snapshot('goal', { prior, goal: xyz(goal), rangeSq: goal.rangeSq, ms: opts.ms, escalate: opts.escalate, noLadders: opts.noLadders })
    const result = go.apply(this, arguments)
    Promise.resolve(result).then(r => { record('arrival', { ok: !!r?.ok }); walking = false },
      () => { record('arrival', { ok: false }); walking = false })
    return result
  }
  let lastMove = 0
  bot.on('move', () => {
    if (walking && Date.now() - lastMove >= 100) { record('move'); lastMove = Date.now() }
  })
  const write = bot._client.write
  // Recent window clicks outside the survey window, so a burst that straddles
  // dispatch can be read whole. Bounded by count and age; never emitted alone.
  const recent = []
  bot._client.write = function (name, data) {
    try {
      const inWindow = walking || s.running?.name === survey
      if (inWindow && /^(block_dig|block_place|use_item|use_entity|window_click|creative_inventory_action|trade_select|select_trade)$/.test(name)) {
        const now = Number(process.hrtime.bigint() / 1000n)
        const extra = { origin: originOf(root), hotbar: num(bot.quickBarSlot) }
        if (name === 'window_click') {
          Object.assign(extra, clickOf(data))
          const before = recent.filter(r => now - r.us <= RING_US)
          if (before.length) extra.before = before
          recent.length = 0
        }
        record('interaction', { name, location: xyz(data?.location), ...extra })
      } else if (name === 'window_click') {
        recent.push({ us: Number(process.hrtime.bigint() / 1000n), task: s.running?.name || null, hotbar: num(bot.quickBarSlot), ...clickOf(data), origin: originOf(root) })
        if (recent.length > RING) recent.shift()
      }
    } catch { record('error') }
    return write.apply(this, arguments)
  }
  return mem => {
    try {
      record('initial', { world: mem.world.id, player: mem.player, seq: board.summary().seq,
        known: mem.recall({ resource: 'coal', dim: 'overworld' }).sites.some(x => x.status === 'available') })
    } catch { record('error') }
    const original = mem.observeBlock
    mem.observeBlock = function (o) {
      const r = original.apply(this, arguments)
      if (o.via === 'sight' && /^(coal_ore|copper_ore)$/.test(o.name) && r.ok && !r.rejected) {
        try {
          const eye = los.eyeOf(bot)
          const rec = mem.cellsNear('overworld', o.pos, 0, 1)[0]?.rec
          record('sight', { cell: xyz(o.pos), block: o.name, dim: o.dim, eye: xyz(eye),
            ray: los.blockVisibleFrom(bot, eye, o.pos), loaded: bot.blockAt(eye.clone().set(...xyz(o.pos)))?.name,
            memory: rec?.s === 'sight' && rec.k === o.name && rec.st === 'p', private: !!(rec?.a || (rec?.o && rec.o !== 'world')) })
        } catch { record('error') }
      }
      return r
    }
  }
}
function preload() {
  const local = require('module').createRequire(process.argv[1])
  const file = local.resolve('./brain/board')
  const register = local(file), wm = local('./brain/memory/world'), attach = wm.attach
  let bind, count = 0
  const log = path.join(process.cwd(), 'coal-events.jsonl')
  function emit(row) {
    if (++count > 4096) return
    try { fs.appendFileSync(log, JSON.stringify(count === 4096 ? { type: 'overflow' } : row) + '\n') } catch {}
  }
  wm.attach = function () {
    const r = attach.apply(this, arguments)
    if (r.mem && bind) bind(r.mem)
    return r
  }
  require.cache[file].exports = Object.assign(function (api) {
    const handle = register(api)
    try {
      bind = observe(api, emit, local('./brain/los'), { root: path.resolve(path.dirname(file), '..', '..') })
      if (api.bot._memory.world) bind(api.bot._memory.world)
    } catch { emit({ type: 'error' }) }
    return handle
  }, register)
}
if (path.basename(process.argv[1] || '') === 'join.js' && process.env.BENCH_PORT) preload()
module.exports = { observe }
