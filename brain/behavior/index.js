// brain/behavior: what the bot is doing, as a mineflayer-statemachine graph for the dashboard (Walter 2026-11-05: the behavior tree should be
// visible on the site). The autopilot scheduler stays in charge of priorities and safety; this machine follows it: a 'deciding' hub, one state
// per step this bot's role can run, and for site work its phases (G.sitePhase, set by site.js). Written to brain/state/behavior-tree.json.
// Startup cost: register() loads nothing. build() (3 s after start) loads ./statemachine (a Node-only port of the three classes we use)
// and ../behavior-view, never the mineflayer-statemachine package: its barrel pulled 367 modules synchronously at spawn and stalled the
// client into a LAN disconnect. test/behavior-startup-opt.test.js holds the module count and the behavior-tree.json parity.
const { EventEmitter } = require('events')

module.exports = function register(api) {
  const { bot } = api
  const log = (m) => api.log('behavior', m)
  let tick = null, view = null, builtFor = null, timer = null
  const ap = () => bot._ap
  const S = (name) => ({ stateName: name, active: false, onStateEntered () {}, onStateExited () {} })
  const PHASES = [['stock', 'stock up'], ['enter', 'in through the gate'], ['fell', 'fell trees'], ['replant', 'replant'], ['cleanup', 'clear leftovers'], ['leave', 'out through the gate'], ['store', 'store output']]

  function build() {
    const G = ap() && ap().G; if (!G) return
    const steps = G.steps.map(s => s.id).filter(id => !G.roleSteps || G.roleSteps.has(id))
    const key = (G.role || 'hillclimber') + ':' + steps.join(',')
    if (key === builtFor) return
    const SM = require('./statemachine'), { attachBehaviorView } = require('../behavior-view')
    stop(); builtFor = key
    const hub = S('deciding'), idle = S('idle at home')
    const transitions = [], states = []
    const stepOf = () => (ap() && ap().G && ap().G.lastStep) || null
    const add = (st, id) => {
      transitions.push(new SM.StateTransition({ parent: hub, child: st, name: 'picked', shouldTransition: () => stepOf() === id }))
      transitions.push(new SM.StateTransition({ parent: st, child: hub, name: 'done', shouldTransition: () => stepOf() !== id }))
    }
    for (const id of steps) {
      let st
      if (id === 'site-work') {
        const ph = PHASES.map(([k, l]) => Object.assign(S(l), { key: k }))
        const phase = () => ap() && ap().G && ap().G.sitePhase
        const inner = []
        for (const a of ph) for (const b of ph) if (a !== b) inner.push(new SM.StateTransition({ parent: a, child: b, shouldTransition: () => phase() === b.key }))
        st = new SM.NestedStateMachine(inner, ph[0]); st.stateName = 'site work'
      } else st = S(id)
      states.push(st); add(st, id)
    }
    transitions.push(new SM.StateTransition({ parent: hub, child: idle, name: 'nothing to do', shouldTransition: () => /^(home|explore)$/.test(stepOf() || '') }))
    transitions.push(new SM.StateTransition({ parent: idle, child: hub, name: 'work', shouldTransition: () => !/^(home|explore)$/.test(stepOf() || '') }))
    const root = new SM.NestedStateMachine(transitions, hub); root.stateName = bot.username
    tick = new EventEmitter()                      // our own clock, so the machine stops cleanly on reload
    const bsm = new SM.BotStateMachine(tick, root)
    view = attachBehaviorView(bsm, api.statePath('behavior-tree.json'), { machine: `${bot.username} (${G.role || 'hillclimber'})` })
    timer = setInterval(() => { try { tick.emit('physicTick') } catch {} }, 250)
    log(`machine built: ${states.length} steps (${G.role || 'hillclimber'})`)
  }
  function stop() { clearInterval(timer); timer = null; try { view && view.stop() } catch {} view = null; tick = null }
  let initial = null, rebuild = null
  return {
    name: 'behavior',
    start() { initial = setTimeout(() => { try { build() } catch (e) { log('not built: ' + e.message) } }, 3000); rebuild = setInterval(() => { try { build() } catch {} }, 30000) },
    stop() { clearTimeout(initial); clearInterval(rebuild); stop(); builtFor = null },
    status() { return { builtFor } }
  }
}
module.exports.meta = require('./meta.json')
