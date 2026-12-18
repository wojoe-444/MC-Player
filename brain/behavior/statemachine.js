// brain/behavior/statemachine.js: the three classes brain/behavior uses from mineflayer-statemachine 1.7.0 (MIT, TheDudeFromCI), ported
// line for line from vendor/node_modules/mineflayer-statemachine/lib/statemachine.js. Why a copy: that file does require('.') for
// globalSettings, and the package barrel then loads every built-in behavior and their dependencies (367 modules, 1.2 s warm and 6 to 90 s
// on a busy machine) synchronously at spawn, which stalled the client long enough for LAN servers to drop the bot (write ECONNRESET).
// Only change: no globalSettings.debugMode console logging (it defaults to false and nothing here sets it). Node built-ins only.
// test/behavior-startup-opt.test.js runs this against the stock library and asserts identical behavior-tree.json and module count.
const { EventEmitter } = require('events')

class StateTransition {
  constructor({ parent, child, name, shouldTransition = () => false, onTransition = () => {} }) {
    this.triggerState = false
    this.parentState = parent
    this.childState = child
    this.shouldTransition = shouldTransition
    this.onTransition = onTransition
    this.name = name
  }
  trigger() { if (!this.parentState.active) return; this.triggerState = true }
  isTriggered() { return this.triggerState }
  resetTrigger() { this.triggerState = false }
}

class BotStateMachine extends EventEmitter {
  constructor(bot, rootStateMachine) {
    super()
    this.bot = bot
    this.rootStateMachine = rootStateMachine
    this.states = []
    this.transitions = []
    this.nestedStateMachines = []
    this.findStatesRecursive(this.rootStateMachine)
    this.findTransitionsRecursive(this.rootStateMachine)
    this.findNestedStateMachines(this.rootStateMachine)
    this.bot.on('physicTick', () => this.update())
    this.rootStateMachine.active = true
    this.rootStateMachine.onStateEntered()
  }
  findNestedStateMachines(nested, depth = 0) {
    this.nestedStateMachines.push(nested)
    nested.depth = depth
    nested.on('stateChanged', () => this.emit('stateChanged'))
    for (const state of nested.states) if (state instanceof NestedStateMachine) this.findNestedStateMachines(state, depth + 1)
  }
  findStatesRecursive(nested) {
    for (const state of nested.states) {
      this.states.push(state)
      if (state instanceof NestedStateMachine) this.findStatesRecursive(state)
    }
  }
  findTransitionsRecursive(nested) {
    for (const trans of nested.transitions) this.transitions.push(trans)
    for (const state of nested.states) if (state instanceof NestedStateMachine) this.findTransitionsRecursive(state)
  }
  update() { this.rootStateMachine.update() }
}

class NestedStateMachine extends EventEmitter {
  constructor(transitions, enter, exit) {
    super()
    this.stateName = 'nestedStateMachine'
    this.active = false
    this.depth = 0
    this.transitions = transitions
    this.enter = enter
    this.exit = exit
    this.states = this.findStates()
  }
  findStates() {
    const states = [this.enter]
    if (this.exit != null && !states.includes(this.exit)) states.push(this.exit)
    for (const trans of this.transitions) {
      if (!states.includes(trans.parentState)) states.push(trans.parentState)
      if (!states.includes(trans.childState)) states.push(trans.childState)
    }
    return states
  }
  onStateEntered() {
    this.activeState = this.enter
    this.activeState.active = true
    this.activeState.onStateEntered?.()
    this.emit('stateChanged')
  }
  update() {
    this.activeState?.update?.()
    for (const transition of this.transitions) {
      if (transition.parentState !== this.activeState) continue
      if (transition.isTriggered() || transition.shouldTransition()) {
        transition.resetTrigger()
        this.activeState.active = false
        this.activeState.onStateExited?.()
        transition.onTransition()
        this.activeState = transition.childState
        this.activeState.active = true
        this.emit('stateChanged')
        this.activeState.onStateEntered?.()
        return
      }
    }
  }
  onStateExited() {
    if (this.activeState == null) return
    this.activeState.active = false
    this.activeState.onStateExited?.()
    this.activeState = undefined
  }
  isFinished() {
    if (this.active == null) return true
    if (this.exit == null) return false
    return this.activeState === this.exit
  }
}

module.exports = { StateTransition, BotStateMachine, NestedStateMachine }
