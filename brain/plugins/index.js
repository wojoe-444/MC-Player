// brain/plugins: community mineflayer plugins (Walter 2026-11-05: borrow open-source pieces where they beat ours).
//   mineflayer-auto-eat (ESM): eating when hungry, picking the best food. The safety module's eating hands over to it (one eater only).
//   mineflayer-armor-manager: puts on armor as soon as it is picked up, and the best pieces on a timer.
// Installed in vendor/ (not the shared node_modules of the Minecraft-Agent folder).
const path = require('path')
const VENDOR = path.join(__dirname, '..', '..', 'vendor', 'node_modules')
const { entityVisible } = require('../safety/reach')

module.exports = function register(api) {
  const { bot } = api
  const log = (m) => api.log('plugins', m)
  const now = () => Date.now()
  let timer = null, guard = null, ok = { eat: false, armor: false }
  // no eating with a mob in reach: auto-eat kept a zombie's victim holding bread for six hits in a row (OzoGo444 died, 05:54); the sword comes first
  // Only a mob that can reach us counts: one in clear line of sight, or one within 2.2 blocks (threat.js: a melee mob that close reaches round a
  // corner). A skeleton and a creeper 3.5 blocks off behind cobblestone held the food back for 5 minutes at hp 5 (live LAN 62616, 2026-12-17).
  const blocker = () => {
    try {
      const S = bot._ap && bot._ap.S
      if (!(S && S.hostilesNear)) return null
      const me = bot.entity.position
      return S.hostilesNear(5).find(e => { try { return e.position.distanceTo(me) <= 2.2 || entityVisible(bot, e) } catch { return true } }) || null
    } catch { return null }
  }
  const threatClose = () => !!blocker()

  // ---- one eater, holding the hands while it eats ----
  // Live LAN 62616 (Wave 13D, 9dfa227): three deaths in 50 minutes, all "shot by Skeleton", all with food in the bag. Each time the combat reflex
  // switched the held slot to the bow or the sword mid-bite against a skeleton 10+ blocks off; a slot switch stops the bite, no "finished eating"
  // status came, auto-eat timed out after 3 s ("Eating timed out"), and the next eat() calls threw "Already eating!" until the bot died at hp 8.
  // Now every eat (safety's direct bot.autoEat.eat() and auto-eat's own loop, which calls this.eat()) holds the `hands` lease as 'eat': combat
  // reads it and leaves the hand alone unless a melee mob is in reach (brain/combat/reflex.js). The lease is dropped when the eat ends, however.
  const lease = (() => { try { return api.reflexes ? api.reflexes.register({ name: 'eat', priority: 60, claims: ['hands'], desc: 'eating: the food stays in the hand for the whole bite (combat swaps only for a melee mob in reach)' }) : null } catch { return null } })()
  let cur = null                     // the eat in progress through this wrapper: { opts, at, closeAtStart, reject }
  let staleSince = 0
  const eatLimit = () => { const t = bot.autoEat && bot.autoEat.opts && bot.autoEat.opts.eatingTimeout; return (typeof t === 'number' && t > 0 ? t : 3000) + 500 }
  const holdHands = () => { try { if (lease) lease.claim('hands', eatLimit() + 1000, 'eating') } catch { /* registry gone */ } }
  const releaseHands = () => { try { if (lease) lease.release('hands') } catch { /* registry gone */ } }
  // mineflayer-auto-eat 5.0.3 leaves its `_eating` flag set for good when the food cannot be equipped (it throws "Failed to equip" before its
  // try/finally), and keeps it set for as long as an equip hangs: every later eat() is then "Already eating!". Clear it by hand.
  function forceIdle(reason) {
    const ae = bot.autoEat
    if (!ae) return
    try { delete ae._rejectionBinding } catch { /* not ours to delete */ }
    try {
      if ('_eating' in ae) ae._eating = false
      else { const d = Object.getOwnPropertyDescriptor(ae, 'isEating'); if (d && d.writable) ae.isEating = false }
    } catch { /* a stub without the flag */ }
    try { bot.deactivateItem() } catch { /* not connected */ }
    log(`auto-eat reset (${reason})`)
  }
  // Stop the eat in progress now and give the hand back. keepOld false: auto-eat does not re-equip what was in hand before (combat has the sword out).
  function abort(reason, { keepOld = true } = {}) {
    const c = cur
    if (!c) return false
    cur = null
    if (!keepOld && c.opts && typeof c.opts === 'object') c.opts.equipOldItem = false
    releaseHands()
    const ae = bot.autoEat
    if (ae && ae._rejectionBinding && typeof ae.cancelEat === 'function') { try { ae.cancelEat() } catch { forceIdle(reason) } }   // mid-bite: auto-eat's own cancel (its finally clears the flag)
    else forceIdle(reason)                                                                                                       // still equipping (or the equip hangs)
    c.reject(new Error('eating aborted: ' + reason))
    log(`eating aborted: ${reason}; health ${Math.round(bot.health)}, food ${bot.food}`)
    return true
  }
  function wrapEat(ae) {
    if (!ae || typeof ae.eat !== 'function' || ae.eat._leased) return
    const origEat = ae.eat.bind(ae)
    const eat = function eatLeased(opts = {}) {
      if (cur) {
        if (now() - cur.at <= eatLimit()) return Promise.reject(new Error('Already eating!'))
        abort(`no bite finished in ${now() - cur.at} ms`)
      }
      if (ae.isEating) forceIdle('isEating was left set with no eat running')
      let reject
      const aborted = new Promise((_, rej) => { reject = rej }); aborted.catch(() => {})
      const c = { opts, at: now(), closeAtStart: threatClose(), reject }
      cur = c
      holdHands()
      let p; try { p = origEat(opts) } catch (e) { p = Promise.reject(e) }
      const done = () => {
        if (cur !== c) return               // aborted: already reset and released
        cur = null
        releaseHands()
        if (ae.isEating) forceIdle('auto-eat ended with isEating still set')
      }
      return Promise.race([p, aborted]).finally(done)
    }
    eat._leased = true
    ae.eat = eat
    // a stale eat that finally got its food equipped after it was aborted starts a bite nobody waits for: cancel it
    // (a microtask: auto-eat sets its cancel hook right after emitting eatStart, in the same synchronous run, so the bite never sees a physics tick)
    try { ae.on && ae.on('eatStart', (o) => { if (!cur || cur.opts !== o) queueMicrotask(() => { if (!cur) try { ae.cancelEat && ae.cancelEat() } catch { /* nothing to cancel */ } }) }) } catch { /* a stub */ }
    // auto-eat's own loop: never start a bite with a mob in reach (the guard below only switches the loop off every 250 ms)
    if (typeof ae.statusCheck === 'function' && !ae.statusCheck._leased) {
      const origCheck = ae.statusCheck
      const check = async () => {
        const o = ae.opts || {}
        if (cur || ae.isEating || !(bot.food < o.minHunger || bot.health < o.minHealth)) return
        if (threatClose()) return
        return origCheck()
      }
      check._leased = true
      const wasOn = ae.enabled === true
      if (wasOn) ae.disableAuto()
      ae.statusCheck = check
      if (wasOn) ae.enableAuto()
    }
  }
  // every 250 ms: switch the auto loop off while a mob is in reach, stop a bite that a mob walked up to, and unwedge a stuck eat
  function guardTick() {
    const ae = bot.autoEat
    if (!ae) return
    const close = threatClose()
    if (close && !paused) { paused = true; ae.disableAuto() }
    else if (!close && paused) { paused = false; ae.enableAuto() }
    // a bite started with the mob already there was asked for on purpose (safety eats walled in: its walls keep the mob out)
    if (close && cur && !cur.closeAtStart) abort('a mob in reach: fight first', { keepOld: false })
    if (cur && now() - cur.at > eatLimit()) abort(`no bite finished in ${now() - cur.at} ms`)
    if (!cur && ae.isEating) { if (!staleSince) staleSince = now(); else if (now() - staleSince > eatLimit()) { staleSince = 0; forceIdle('isEating stuck with no eat running') } }
    else staleSince = 0
  }
  let paused = false
  return {
    name: 'plugins',
    async start() {
      try {
        // Walter 2026-11-10: no armor (free mob-farm drops only, handled by the autopilot). The armor manager put on any armor picked up.
        if (process.env.ARMOR_MANAGER === '1') {
          if (!bot.armorManager) require(path.join(VENDOR, 'mineflayer-armor-manager'))(bot)
          ok.armor = true
          timer = setInterval(() => { try { if (bot.entity && !bot.currentWindow) bot.armorManager.equipAll().catch(() => {}) } catch {} }, 60000)
        }
      } catch (e) { log('armor-manager not loaded: ' + e.message) }
      try {
        if (!bot.autoEat) {
          const m = await import('file:///' + path.join(VENDOR, 'mineflayer-auto-eat', 'dist', 'index.js').replace(/\\/g, '/'))
          bot.loadPlugin(m.loader)
        }
        bot.autoEat.setOpts({ minHunger: 15, minHealth: 14, bannedFood: ['rotten_flesh', 'spider_eye', 'poisonous_potato', 'pufferfish', 'chorus_fruit', 'suspicious_stew', 'golden_apple', 'enchanted_golden_apple'] })
        wrapEat(bot.autoEat)
        bot.autoEat.enableAuto()
        paused = false
        guard = setInterval(() => { try { guardTick() } catch {} }, 250)
        bot._eatBlocked = () => threatClose()
        bot._eatBlocker = () => blocker()
        // combat (brain/combat/reflex.js) calls this when a melee mob is in reach mid-bite: the sword comes out now, not after a 3 s timeout
        bot._eatCancel = (reason = 'combat needs the hand') => abort(reason, { keepOld: false })
        ok.eat = true
      } catch (e) { log('auto-eat not loaded: ' + e.message) }
      log(`loaded: auto-eat ${ok.eat}, armor-manager ${ok.armor}`)
    },
    stop() { clearInterval(timer); clearInterval(guard); try { abort('plugins stopped') } catch {} try { bot.autoEat && bot.autoEat.disableAuto() } catch {} },
    status() { return { ...ok, eating: cur ? { ms: now() - cur.at } : null } },
    guardTick
  }
}
module.exports.meta = require('./meta.json')
