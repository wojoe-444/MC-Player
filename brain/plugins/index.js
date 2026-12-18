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
        bot.autoEat.enableAuto()
        let paused = false
        guard = setInterval(() => {
          try {
            const close = threatClose()
            if (close && !paused) { paused = true; bot.autoEat.disableAuto(); if (bot.autoEat.isEating) { try { bot.deactivateItem() } catch {} } }
            else if (!close && paused) { paused = false; bot.autoEat.enableAuto() }
          } catch {}
        }, 250)
        bot._eatBlocked = () => threatClose()
        bot._eatBlocker = () => blocker()
        ok.eat = true
      } catch (e) { log('auto-eat not loaded: ' + e.message) }
      log(`loaded: auto-eat ${ok.eat}, armor-manager ${ok.armor}`)
    },
    stop() { clearInterval(timer); clearInterval(guard); try { bot.autoEat && bot.autoEat.disableAuto() } catch {} },
    status() { return ok }
  }
}
module.exports.meta = require('./meta.json')
