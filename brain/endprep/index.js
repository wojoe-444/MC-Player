// brain/endprep: prepare a human End expedition (issue #742, CIV-32). Opt-in: nothing runs until Walter names the pickup chest and the portal
// and asks. The bot locates the stronghold with eyes of ender from its bag, verifies the walk from the pickup chest to the End portal and back
// (plain walking, no digging), and stages the agreed End kit in the pickup chest from the shared warehouse. The human fights the dragon: the
// bot never enters the portal, never fills a frame and has no dragon combat.
//   chat: "end chest X Y Z" (the pickup chest, also the route's start) | "end portal X Y Z" (a block of the portal room)
//         "end kit" | "end kit preset" | "end kit add ITEM N" | "end kit drop ITEM" | "end spare eyes N"
//         "end locate" | "end route" | "end stage" | "end prepare" (route, then the kit) | "end retry" | "end status" | "end stop"
//   state: brain/state/endprep.json   book: the warehouse book (bot-shared/warehouse-book.json), reservations named end:ITEM
'use strict'
const fs = require('fs')
const { Vec3 } = require('vec3')
const { makeIo } = require('../charcoal')
const { openBook } = require('../warehouse/book')
const WAREHOUSE = require('../warehouse')
const { openRequest, unblock, category, IRREPLACEABLE, ownsHoldWith } = require('../kits/kit')
const { runLocate } = require('./locate')
const { runRoute, stageKit, readiness, endLoadout, normalizeEnd, END_PRESET, HOLD_PREFIX } = require('./prepare')
const { assessPortal } = require('./portal')

const LONG_WALK = 96
const SCAN = { across: 6, up: 3 }
const MAX_VIEW_STANCES = 4
const mmss = (ms) => { const seconds = Math.max(0, Math.round(ms / 1000)); return `${Math.floor(seconds / 60)}m ${seconds % 60}s` }
const blockPos = (pos) => [Math.floor(pos.x), Math.floor(pos.y), Math.floor(pos.z)]
const exactPos = (pos) => [pos.x, pos.y, pos.z]
const pause = (ms) => new Promise(resolve => setTimeout(resolve, ms))

// the body of the expedition: the kit io of brain/charcoal plus long plain walks, portal frames seen in line of sight, and eye throws
function makeEndIo({ api, bot, S: skills, ctx, log }) {
  const kitIo = makeIo({ bot, S: skills, ctx })
  const isAborted = () => !!(ctx && ctx.aborted)
  const navOf = () => (api.nav && api.nav.goto ? api.nav : null)
  const goal = (pos, near) => new api.goals.GoalNear(pos[0], pos[1], pos[2], near)
  const safeHands = async () => { try { await api.safehand.ensureSafeForMove() } catch {} }
  async function walkTo(pos, { label = 'there', near = 3 } = {}) {
    const nav = navOf()
    if (!nav) return { ok: false, err: 'navigation is not loaded' }
    await safeHands()
    const me = bot.entity.position
    if (Math.hypot(pos[0] + 0.5 - me.x, pos[2] + 0.5 - me.z) > LONG_WALK && nav.nav) {
      const route = require('../nav/route')
      const legs = await route.travel({ nav: nav.nav, bot, goals: api.goals, map: null, log, isAborted }, { x: pos[0] + 0.5, y: pos[1], z: pos[2] + 0.5 }, {})
      ctx.checkpoint()
      if (!legs.ok) log(`long walk to ${label} ended (${legs.err}); trying the last stretch`)
    }
    const arrived = await nav.goto(goal(pos, near), { label, ms: 60000, isAborted, escalate: false })
    ctx.checkpoint()
    return { ok: !!arrived.ok, err: arrived.err }
  }
  // only what a player standing here could see: a frame behind a wall is never read
  function scanFrames(around) {
    const frames = []
    let portalSeen = false
    for (let dx = -SCAN.across; dx <= SCAN.across; dx++) for (let dy = -SCAN.up; dy <= SCAN.up; dy++) for (let dz = -SCAN.across; dz <= SCAN.across; dz++) {
      const block = skills.block(new Vec3(around[0] + dx, around[1] + dy, around[2] + dz))
      if (!block || (block.name !== 'end_portal_frame' && block.name !== 'end_portal')) continue
      if (!skills.canSee(block)) continue
      if (block.name === 'end_portal') { portalSeen = true; continue }
      const props = (block.getProperties && block.getProperties()) || {}
      frames.push({ pos: blockPos(block.position), eye: props.eye === true || props.eye === 'true' })
    }
    return { frames, portalSeen }
  }
  async function viewFrames(around) {
    const seen = scanFrames(around)
    let frames = seen.frames, portalSeen = seen.portalSeen
    const nav = navOf()
    for (let stance = 0; stance < MAX_VIEW_STANCES && nav && nav.gotoNear; stance++) {
      const portal = assessPortal(frames, { portalSeen })
      if (!portal.center || portal.complete || !portal.unseen.length) break
      const next = portal.unseen[Math.floor(portal.unseen.length / 2)]
      await safeHands()
      const reached = await nav.gotoNear({ pos: new Vec3(...next), ctx, label: 'a portal frame', ms: 30000, escalate: false })
      ctx.checkpoint()
      if (!reached) break
      const more = scanFrames(portal.center)
      frames = frames.concat(more.frames); portalSeen = portalSeen || more.portalSeen
    }
    return { frames, portalSeen }
  }
  // throw one eye of ender, follow its flight, and pick it up again where it drops (no item left on the ground when it can be reached)
  async function throwEye() {
    const item = bot.inventory.items().find(stack => stack.name === 'ender_eye')
    if (!item) return { error: 'no ender eye in my bag' }
    const before = skills.count('ender_eye')
    await bot.equip(item, 'hand')
    const start = bot.entity.position.clone()
    const samples = []
    let eye = null
    await new Promise(resolve => {
      let timer = null
      const onSpawn = (entity) => { if (!eye && entity.name === 'eye_of_ender' && entity.position.distanceTo(start) < 4) { eye = entity; samples.push(exactPos(entity.position)) } }
      const onMove = (entity) => { if (eye && entity.id === eye.id) samples.push(exactPos(entity.position)) }
      const onGone = (entity) => { if (eye && entity.id === eye.id) done() }
      function done() {
        clearTimeout(timer)
        bot.removeListener('entitySpawn', onSpawn); bot.removeListener('entityMoved', onMove); bot.removeListener('entityGone', onGone)
        resolve()
      }
      bot.on('entitySpawn', onSpawn); bot.on('entityMoved', onMove); bot.on('entityGone', onGone)
      timer = setTimeout(done, 6000)
      try { bot.activateItem() } catch (error) { log('throw failed: ' + error.message); done() }
    })
    ctx.checkpoint()
    if (!eye) return { error: skills.count('ender_eye') < before ? 'the eye left my hand but I did not see it fly' : 'the eye did not leave my hand' }
    await pause(600)
    const last = samples[samples.length - 1]
    const dropName = (entity) => { try { const dropped = entity.getDroppedItem && entity.getDroppedItem(); return dropped && dropped.name } catch { return null } }
    const drop = Object.values(bot.entities || {}).find(entity => entity.name === 'item' && dropName(entity) === 'ender_eye' &&
      Math.hypot(entity.position.x - last[0], entity.position.z - last[2]) < 3)
    if (!drop) return { samples, outcome: skills.count('ender_eye') >= before ? 'picked' : 'shattered' }
    const nav = navOf()
    if (nav) {
      await safeHands()
      await nav.goto(goal(blockPos(drop.position), 0), { label: 'my thrown eye', ms: 20000, isAborted, escalate: false })
      ctx.checkpoint()
      await pause(800)
    }
    return { samples, outcome: skills.count('ender_eye') >= before ? 'picked' : 'left' }
  }
  const foodCount = () => bot.inventory.items().filter(stack => category(stack.name) === 'food').reduce((sum, stack) => sum + stack.count, 0)
  return { ...kitIo, here: () => blockPos(bot.entity.position), health: () => bot.health, food: foodCount, walkTo, viewFrames, throwEye }
}

module.exports = function register(api) {
  const { bot, scheduler, PRIORITY } = api
  const file = api.statePath('endprep.json')
  const log = (message) => api.log('endprep', message)
  const say = (text) => { try { api.say(String(text).slice(0, 230)) } catch {} }
  const now = () => (api.now ? api.now() : Date.now())
  const by = () => (bot && bot.username) || 'bot'
  const book = openBook(api.warehouseBook || WAREHOUSE.BOOK, { now })
  const ownsEndHold = ownsHoldWith(HOLD_PREFIX)
  let st = { active: false, task: null, config: { pickup: null, portal: null, loadout: END_PRESET.map(line => ({ ...line })), spareEyes: 2, locate: {} }, locate: {}, run: {} }
  try { const saved = JSON.parse(fs.readFileSync(file, 'utf8')); st = { ...st, ...saved, config: { ...st.config, ...(saved.config || {}) } } } catch {}
  const save = () => { try { const tmp = file + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(st, null, 1)); fs.renameSync(tmp, file) } catch (error) { log('save failed: ' + error.message) } }
  const source = () => { try { return (bot.warehouseConfig && bot.warehouseConfig()) || {} } catch { return {} } }
  const releaseHeld = (why) => { try { return book.release(by(), why, ownsEndHold).length } catch (error) { log('release failed: ' + error.message); return 0 } }
  const kitState = () => (st.run.kit = st.run.kit || {})

  function sayRoute(result) {
    if (result.status === 'verified') return say(`End route verified: ${result.why}.`)
    return say(`End route ${result.status}: ${result.why}.`)
  }
  function sayKit(result) {
    const rec = result.record
    if (result.status === 'ready') return say(`End kit staged in ${mmss(rec.readinessMs)}, checked in the chest: ${rec.lines.map(line => `${line.after} ${line.item}`).join(', ')}.`)
    if (result.status === 'blocked') return say(`End kit blocked: ${result.why}. Say "end retry" once the warehouse has it.`)
    return say(`End kit ${result.status}: ${result.why}`)
  }
  function sayReady() {
    const verdict = readiness(st.config, st.run, now)
    if (verdict.ready) return say(`Ready for pickup at ${st.config.pickup.join(' ')}: route to the portal walked, kit checked in the chest. The dragon is yours.`)
    return say(`Not ready yet: ${verdict.reasons.join('; ')}.`)
  }

  async function run(ctx) {
    const skills = bot._ap && bot._ap.S
    if (!skills) { st.active = false; save(); say('End prep: my body skills are not loaded.'); return { status: 'done' } }
    const task = st.task
    try {
      await skills.withCtx(ctx, async () => {
        const io = makeEndIo({ api, bot, S: skills, ctx, log })
        if (task === 'locate') {
          const found = await runLocate(io, st.config.locate, st.locate, { save, log })
          const guess = found.estimate
          say(`Stronghold ${found.status}: ${found.why}${guess ? `; best guess ${guess.x} ${guess.z} within ${guess.uncertainty} blocks` : ''}. Eyes: ${found.eyes.thrown} thrown, ${found.eyes.picked} picked up, ${found.eyes.shattered} broke${found.eyes.left ? `, ${found.eyes.left} out of reach` : ''}.`)
          return
        }
        if (task === 'route' || task === 'prepare') {
          const walked = await runRoute(io, st.config, st.run, { now, save, log })
          sayRoute(walked)
          if (task === 'route' || walked.status !== 'verified') return
          openRequest(kitState(), 'start', now)
        }
        if (task === 'stage' || task === 'prepare') {
          const staged = await stageKit(io, st.config, st.run, { book, by: by(), source: source(), now, save, log })
          sayKit(staged)
          if (staged.status === 'ready') sayReady()
        }
      })
    } catch (error) {
      save()
      // paused or stopped: the state is kept, carried kit items go on at the next start
      if (error && error.name === 'AbortError') throw error
      st.active = false; releaseHeld('error'); save(); log('error ' + (error && error.stack || error)); say(`End prep stopped: ${error.message}`); return { status: 'done' }
    } finally { try { skills.closeWindows(); skills.stopMoving() } catch {} }
    st.active = false; st.task = null; save()
    return { status: 'done' }
  }
  function submit() {
    scheduler.submit({ name: 'endprep', key: 'endprep', priority: PRIORITY.FURNACE, onUserStop: 'park', run, abort: () => { try { bot._ap.S.stopMoving() } catch {} } })
    try { scheduler.resumeParked && scheduler.resumeParked('endprep') } catch {}
  }
  function start(task) {
    const cfg = normalizeEnd(st.config)
    if (st.active) return say(`End prep is already busy (${st.task}). Say "end stop" first.`)
    if (task === 'locate') {
      if (!bot.inventory.items().some(stack => stack.name === 'ender_eye')) return say('I need ender eyes in my bag to find the stronghold.')
      st.locate = {}
    } else {
      if (!cfg.pickup) return say('Name the pickup chest first: "end chest X Y Z".')
      if (task !== 'stage' && !cfg.portal) return say('Name a block of the portal room first: "end portal X Y Z".')
      if (task !== 'route' && st.run.kit && st.run.kit.blocked) return say(`End kit blocked: ${st.run.kit.blocked}. Say "end retry" once the warehouse has it.`)
      if (task === 'stage') openRequest(kitState(), 'start', now)
    }
    st.active = true; st.task = task; save(); submit()
    const what = { locate: 'Throwing eyes to find the stronghold.', route: `Walking the route to the portal at ${(cfg.portal || []).join(' ')} and back.`,
      stage: 'Packing the End kit into the pickup chest.', prepare: 'Walking the route to the portal, then packing the End kit.' }
    return say(what[task])
  }

  const POS = '(-?\\d+)[ ,]+(-?\\d+)[ ,]+(-?\\d+)'
  const CHESTRE = new RegExp(`^\\W*end\\s+(?:chest|pickup)\\s+(?:chest\\s+)?(?:at\\s+)?${POS}`, 'i')
  const PORTALRE = new RegExp(`^\\W*end\\s+portal\\s+(?:at\\s+)?${POS}`, 'i')
  const KITSHOWRE = /^\W*end\s+kit\s*$/i
  const PRESETRE = /^\W*end\s+kit\s+preset\b/i
  const ADDRE = /^\W*end\s+kit\s+add\s+([a-z0-9_]+)\s+(\d+)/i
  const DROPRE = /^\W*end\s+kit\s+(?:drop|remove)\s+([a-z0-9_]+)/i
  const SPARERE = /^\W*end\s+spare\s+eyes\s+(\d+)/i
  const TASKRE = /^\W*end\s+(locate|find|route|stage|pack|prepare)\b/i
  const RETRYRE = /^\W*end\s+retry\b/i
  const STOPRE = /^\W*end\s+(?:stop|cancel|pause)\b/i
  const STATUSRE = /^\W*end\s+status\b/i
  const DRAGONRE = /^\W*(?:please\s+)?(?:fight|kill|attack|slay|beat)\s+(?:the\s+)?(?:ender\s+)?dragon\b/i
  const TASKS = { locate: 'locate', find: 'locate', route: 'route', stage: 'stage', pack: 'stage', prepare: 'prepare' }
  function status() {
    const cfg = normalizeEnd(st.config), verdict = readiness(st.config, st.run, now), route = st.run.route, guess = st.locate.estimate
    return `End prep ${st.active ? `busy (${st.task})` : 'idle'}: pickup ${cfg.pickup ? cfg.pickup.join(' ') : 'none'}, portal ${cfg.portal ? cfg.portal.join(' ') : 'none'}` +
      `${guess ? `, stronghold guess ${guess.x} ${guess.z} (+-${guess.uncertainty})` : ''}${route ? `; route ${route.status}${route.portal ? `, ${route.portal.missing} eyes needed` : ''}` : ''}` +
      `; ${verdict.ready ? 'ready for pickup' : `not ready: ${verdict.reasons.join('; ')}`}.`
  }
  const kitLine = () => endLoadout(st.config, st.run.route && st.run.route.status === 'verified' ? st.run.route : null).loadout.map(line => `${line.count} ${line.item}`).join(', ')
  try {
    api.commands.add({ name: 'endprep', help: 'end chest X Y Z | end portal X Y Z | end kit [preset | add ITEM N | drop ITEM] | end spare eyes N | end retry | end status | end stop', risk: 'low',
      match: (user, text) => [CHESTRE, PORTALRE, KITSHOWRE, PRESETRE, ADDRE, DROPRE, SPARERE, RETRYRE, STOPRE, STATUSRE, DRAGONRE].some(re => re.test(text)),
      run(user, raw, norm) {
        const text = norm || String(raw || '').toLowerCase()
        if (api.ownerName && user !== api.ownerName && ![STATUSRE, STOPRE, KITSHOWRE, DRAGONRE].some(pattern => pattern.test(text))) return say(`Only ${api.ownerName} can change End preparation.`)
        let match
        if (DRAGONRE.test(text)) return say('The dragon is yours to fight. I find the way, stage the kit and stay out of the End.')
        if ((match = CHESTRE.exec(text))) { st.config.pickup = [Number(match[1]), Number(match[2]), Number(match[3])]; unblock(kitState()); save(); return say(`End pickup chest set to ${st.config.pickup.join(' ')}. The route starts there and I only ever add to it.`) }
        if ((match = PORTALRE.exec(text))) { st.config.portal = [Number(match[1]), Number(match[2]), Number(match[3])]; st.run.route = null; save(); return say(`End portal set to ${st.config.portal.join(' ')}. Say "end route" or "end prepare" to walk it.`) }
        if (KITSHOWRE.test(text)) return say(`End kit: ${kitLine()}.`)
        if (PRESETRE.test(text)) { st.config.loadout = END_PRESET.map(line => ({ ...line })); unblock(kitState()); save(); return say(`End kit: ${kitLine()}.`) }
        if ((match = ADDRE.exec(text))) {
          const item = match[1].toLowerCase(), count = Number(match[2])
          if (IRREPLACEABLE.test(item)) return say(`No ${item} in the End kit: it cannot be replaced if the kit is lost.`)
          if (!(count > 0)) return say('A kit line needs a count above 0.')
          st.config.loadout = (st.config.loadout || []).filter(line => line.item !== item).concat([{ item, count }]); unblock(kitState()); save()
          return say(`End kit: ${kitLine()}.`)
        }
        if ((match = DROPRE.exec(text))) { const item = match[1].toLowerCase(); st.config.loadout = (st.config.loadout || []).filter(line => line.item !== item); unblock(kitState()); save(); return say(`End kit: ${kitLine()}.`) }
        if ((match = SPARERE.exec(text))) { st.config.spareEyes = Number(match[1]); save(); return say(`End kit: ${kitLine()}.`) }
        if (STATUSRE.test(text)) return say(status())
        if (STOPRE.test(text)) {
          st.active = false; st.task = null; if (st.run.kit) st.run.kit.prov = null; save()
          try { scheduler.cancel('endprep', 'cancelled') } catch {}
          const released = releaseHeld('cancelled')
          // a stop in the middle of packing leaves warehouse cargo in the bag (its holds stay "carried"): say so, it is not the bot's own
          // (on real physics the stop said only "End prep stopped" while the bag held a bow, a bucket, a pickaxe and 8 pearls)
          const carried = {}
          let open = []
          try { open = book.active(by()).filter(hold => hold.state === 'carried' && ownsEndHold(hold)) } catch {}
          for (const hold of open) {
            const left = (hold.taken || 0) - (hold.delivered || 0) - (hold.returned || 0) - (hold.lost || 0)
            if (left > 0) carried[hold.item] = (carried[hold.item] || 0) + left
          }
          const cargo = Object.entries(carried).map(([item, count]) => `${count} ${item}`).join(', ')
          return say(`End prep stopped${released ? `, ${released} reservations released` : ''}.${cargo ? ` I carry ${cargo} from the warehouse: it goes into the kit or back at the next "end stage".` : ''}`)
        }
        if (RETRYRE.test(text)) { unblock(kitState()); save(); return say('End kit unblocked. Say "end stage" to pack it again.') }
      } })
    api.commands.add({ name: 'endprep-trip', help: 'end locate | end route | end stage | end prepare', risk: 'high',
      match: (user, text) => TASKRE.test(text),
      run(user, raw, norm) {
        const match = TASKRE.exec(norm || String(raw || '').toLowerCase())
        if (api.ownerName && user !== api.ownerName) return say(`Only ${api.ownerName} can start End preparation.`)
        return start(TASKS[match[1].toLowerCase()])
      } })
  } catch (error) { log('command not added: ' + error.message) }

  return {
    name: 'endprep',
    start() { if (st.active) submit() },
    status: () => ({ active: st.active, task: st.task, config: st.config, route: st.run.route || null, locate: st.locate, readiness: readiness(st.config, st.run, now) }),
    state: () => st,
    book
  }
}
module.exports.meta = require('./meta.json')
module.exports.makeEndIo = makeEndIo
