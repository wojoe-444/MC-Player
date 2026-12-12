# brain/ module interface (v1)

The integrator (scheduler + furnace thread) owns `brain/index.js`, `brain/scheduler.js`, `brain/safehand.js`, `brain/util.js`,
`brain/furnace.js` and the edits to `join.js`. Everything else plugs in as a **module folder** with an `index.js`:

| folder | owner | what it provides |
|---|---|---|
| `brain/safety/`    | mob-safety thread | hostile detection, warn/retreat/fight, low-health hold |
| `brain/chat/`      | chat thread       | fuzzy command matching, per-user topic memory |
| `brain/dashboard/` | dashboard thread  | local status page + `status.json` |

`brain/index.js` loads each folder inside its own try/catch, so a broken module is logged (`BRAIN_MODULE_ERROR <name>`) and
skipped; it can never stop the bot from joining. Do **not** edit `join.js`, `run.js`, `excavate.js`, `farm.js` or restart the
bot. Hand your folder over, and the integrator wires it in at the next batched restart.

## 0. Vocabulary

Words in this repo mean one thing each. The same list, as data, is in `brain/taxonomy.json`; every module declares its kind in its `meta.json`
(`brain/meta.js` reads and checks them, `test/taxonomy.test.js` keeps them honest, the dashboard shows them).

**Module kinds** (every folder in `MODULES` is exactly one):

| kind | what it is | examples |
|---|---|---|
| `reflex` | automatic protection that acts within a tick or a few seconds, whatever else is running; takes leases from `brain/reflexes.js` | `combat`, `breath`, `safety` |
| `observer` | watches and records; never moves the bot or touches the world | `lag`, `hurt`, `survival`, `senses`, `dashboard` |
| `interface` | turns Walter's words into commands (exact commands, fuzzy match, decision router) | `chat`, `router` |
| `planner` | chooses what to do next | `autopilot` (think-first), `pilot` (fast-tier director, manual driver) |
| `job` | a bounded piece of work with a start and an end, run as a scheduler task or routine | `mining`, `excavation`, `build`, `treefarm`, `routines`, `lighting`, `villagers`, `husbandry`, `clearbox` |
| `service` | a capability other modules call through `api.<name>` | `nav`, `crafting`, `plugins` |
| `policy` | decides what is allowed or on | `mode` (the stance switch) |

So **combat is a reflex**, not a mode and not a task: it hooks `physicsTick` and runs under both stances.

**Capability ladder** (what the autopilot composes, bottom to top): `primitive` (one bot action) < `skill` (named sequence of primitives; the
planner's menu in `autopilot/skills.js`) < `job` (a scheduler task that can pause and resume) < `goal` (a standing aim with a success test, `autopilot/goals.js`)
< `planner` (the chooser: the think-first model, with the routine step list as fallback).

**Who decides what runs next** has a fixed order of authority: reflexes (leases) > the scheduler (priority bands, below) > the planner's choice inside its one
`autopilot` task. Nothing else arbitrates.

**Profile, stance, role** replace the word "mode" for the bot's identity (`brain/profile.js`, `bots/<bot>/profile.json` seeded into `brain/state/profile.json`):

| word | values | meaning | used to live in |
|---|---|---|---|
| role | `hillclimber`, `assistant` | what the bot is for; picks the allowed routine steps and the planner's self description | `role.json` |
| stance | `task`, `autonomous` | `task`: chat tasks and routines, the autopilot is gated off. `autonomous`: the autopilot plays its own goals and the free-time slot is the bot's | `mode.json` (+ a `defineProperty` pin on `ap.enabled`) |
| planner | on / off | whether the model planner layer runs at all | `think-off` file |
| disabledModules | list | modules not loaded | `disabled-modules.json` |
| router.mode, director.mode | `off`, `shadow`, `live` | defaults for the chat decision router and the pilot director (their saved chat switches still win) | `router-mode.json`, `pilot-mode.json` |

Each field falls back to the old file when `profile.json` is missing, so a bot folder that still has the old files behaves as before. Still separate
on purpose: the safety **fight/warn** switch (`safety-state.json`, set from chat) and the lease on `melee` in section 13.

**Priority bands** (`PRIORITY` and `BANDS` in `scheduler.js`; names only, the numbers did not change):

| band | priorities | names |
|---|---|---|
| reflex | 90 and up | `SAFETY` 100, `RETREAT` 90 |
| needs | 60 to 89 | `SLEEP` 80, `EAT` 70, `SHELTER` 70, `NIGHT` 60 (= default `FOCUS`) |
| request | 46 to 59 | `CHAT` 50, `MANUAL` 49, `MANUAL_FOCUS` 48 |
| play | 41 to 45 | `AUTOPILOT` 45, `OUTING` 45 |
| routine | 11 to 40 | `FARM` 40, `UPKEEP` 35, `FURNACE` 30, `BAGROOM` 12, `MINING_ORDER` 11 |
| background | 0 to 10 | `EXCAVATE` 10, `FURNACE_IDLE` 9, `IDLE` 1 |

Use the name, never a bare number, when you submit a task. `module.exports.meta` of every module is its `meta.json`:
`{ name, version, kind, summary, requires: [modules it calls], provides: [capabilities], claims: [resources it takes outside the scheduler] }`.

## 1. The entry point

```js
// brain/<area>/index.js
module.exports = function register(api) {
  // set up listeners, scheduler routines, commands here; do NOT start timers that cannot be stopped
  return {
    name: 'safety',                       // unique, lowercase
    start() {},                           // optional; called once after the bot has spawned and all modules registered
    stop() {},                            // optional; clear timers/listeners
    status() { return { /* JSON-serialisable */ } },   // optional; shown by the dashboard under status.modules[name]
    onChat(user, text) { return false },  // optional; see 3
    fallback(user, text) { return false } // optional; see 3
  }
}
module.exports.meta = { name: 'safety', version: 1 }
```

`register` is called once, synchronously, after `bot` has spawned. It must return quickly and must not throw for missing optional
data (state files may not exist).

## 2. What `api` contains

```js
api = {
  bot,                         // the mineflayer bot (already spawned)
  PRIORITY,                    // named priorities, see section 0 (SAFETY:100, SLEEP:80, EAT:70, CHAT:50, FARM:40, FURNACE:30, EXCAVATE:10, IDLE:1, ...)
  scheduler,                   // see 4
  say(text),                   // THE way to talk: rate-limited chat queue, duplicates dropped, <= ~230 chars. never bot.chat
  goals, tryGoto,              // pathfinder goals; tryGoto(goal,label,ms) -> Promise<{ok,secs,err}>; quiet (no "Here.")
  stopNav(),                   // stop the current pathfinder goal / control states
  safehand,                    // { ensureSafeForMove(), stow(), lavaMoment(fn), holdingLava(), safeItem() }  see 5
  gotoNear({ pos, radius, label, ctx, ms }),   // abortable walk next to a block (brain/util.js), true when within reach
  ownerName,                   // 'OGWO'
  dir,                         // absolute path of the Minecraft-Agent folder
  statePath(file),             // -> absolute path under brain/state/ for your persistent files (create nothing elsewhere)
  log(tag, msg),               // appends to brain/brain.log and keeps a ring buffer the dashboard can read
  now(),                       // Date.now() (tests may fake it)
  commands: {                  // see 3
    add({ name, match, run, help, risk }),
    list(),                    // [{ name, help, risk, canonical:[...] }]
    dispatch(user, text),      // run text as if Walter typed it (brain commands first, then legacy handleCommand). returns true if handled
  },
  status: { all() },           // { scheduler, furnace, modules:{name:status()}, chatTail:[...], logTail:[...], bot:{...} }  (for dashboard)
  events,                      // EventEmitter: 'chat' ({user,text}), 'task' ({event:'start'|'done'|'paused'|..., task})
}
```

## 3. Chat flow and commands

Every chat line from Walter goes through, in order:

1. `scheduler.noteChat()` (idle tasks yield for 3 minutes).
2. each module's `onChat(user, text)`; first one returning `true` wins and the line stops here.
3. brain commands registered with `commands.add` (exact, regex based, fast).
4. the legacy `handleCommand` in join.js.
5. each module's `fallback(user, text)` (the chat module goes here: fuzzy match, then `commands.dispatch(canonical)`).
6. if still unhandled: the integrator appends the line to `unhandled.log` and says the usual short ack.

Register commands like this (match is a RegExp tested against the lowercased, filler-stripped text, or `(user,t)=>bool`):

```js
api.commands.add({
  name: 'fight-mode', help: 'you can fight | do not fight', risk: 'high',   // 'high' = chat module must confirm fuzzy matches
  match: /\b(you can fight|fight back|defend (yourself|me))\b/,
  run(user, text) { setMode('fight'); api.say('OK, I will fight back with my sword.') }
})
```

`risk: 'high'` is for anything that digs, takes items, fights or starts a long job. The chat module asks "Did you mean ...? (yes)"
before dispatching a fuzzy match of a high-risk command. Canonical strings you want the chat module to be able to produce must be
listed in `help` (first alternative before `|` is the canonical form).

The chat module should write nothing itself to `unhandled.log` and must never reply to a line it did not understand: Claude (the
driver) reads `chat.log` and answers open-ended chat.

## 4. Scheduler (brain/scheduler.js)

One task runs at a time; higher priority preempts (the running task is told to stop, goes to `paused`, and is resumed later by calling
`run` again with `ctx.resumed === true` and the same `ctx.state`).

```js
const task = scheduler.submit({
  name: 'safety', priority: PRIORITY.SAFETY,
  preemptible: false,          // default true
  idleOnly: false,             // true = only runs after 3 min without chat from Walter, yields the moment he types
  onUserStop: 'cancel',        // 'cancel' (default) | 'park' (stays parked until "resume"); priority >= SAFETY ignores "stop"
  key: 'safety',               // singleton key (default = name); resubmitting while it exists returns the existing task
  state: {},                   // survives pause/resume
  abort(reason) {},            // optional hook for code that cannot look at ctx (legacy flags)
  async run(ctx) {
    // ctx.aborted, ctx.reason, ctx.resumed, ctx.state
    ctx.checkpoint()           // throws AbortError if told to stop; call between atomic steps
    await ctx.sleep(250)       // abortable sleep
    ctx.onAbort(cb)            // cb(AbortError) when aborted; returns a disposer
    ctx.progress('3/10 chests')// shown on the dashboard
    return { status: 'done' }  // or { status:'park', reason } (needs Walter's go) or { status:'retry', afterMs }
  }
})
scheduler.routine({ name, priority, idleOnly, intervalMs, defaultEnabled:false, due(){...}, make(){ return { run } } })
scheduler.setEnabled('name', true)      // Walter's go; persisted
scheduler.status()                      // { running, queue, parked, routines, quietForS, history }
```

Rules for `run`: finish the current atomic step, then stand down fast (a few hundred ms). Never leave a pathfinder goal set when you
return; if you set one, clear it in `finally`. A task that ignores abort for 15 s gets detached.

## 5. Rules every module must keep (Walter's)

1. **Never move with a lava bucket selected.** Call `await safehand.ensureSafeForMove()` before any `tryGoto`/`setGoal`. Hold lava only in `safehand.lavaMoment`.
2. No breaking/placing blocks unless Walter asked (excavation and replanting are the explicit exceptions, and those live elsewhere).
3. No item piles on the ground; stop and tell Walter instead.
4. Chat is short and rare: use `say` only when something changes; no polling chatter. Never send anything starting with `/`.
5. Never start the furnace routine or resume the excavation: those need Walter's go (`scheduler.setEnabled`).
6. Do not add process-level handlers (`uncaughtException`, `process.exit`), `setInterval`s that cannot be stopped, or ports other than
   the dashboard's (127.0.0.1 only, read-only).
7. Persist only through `api.statePath(file)`.

## 6. Testing without the live bot

`test/mock-bot.js` gives an in-memory bot with the real 1.21.6 registry (inventory, chests, blocks, `tryGoto`, `goals`, `say`).
`node --test "test/*.test.js"` runs everything (Node 24 does not take a bare directory). Look at `test/furnace.test.js` and `test/mobs.test.js` for the pattern. The mock exports
`mockBot({ pos, health, food })`; extend it in your own `test/<area>.helpers.js` rather than editing it.

## 7. Existing drafts you can start from

- `brain/mobs.js` + `test/mobs.test.js` (safety thread): a pure `assess()` decision function plus a runtime that submits the `safety` task.
  Move it to `brain/safety/` and adapt to this interface. Default mode is **warn** (retreat + tell Walter); fighting needs Walter's OK.
- `brain/nlu.js` (chat thread): fuzzy phrase matcher producing canonical command strings. Untested draft; port/replace freely.
- Nothing exists yet for the dashboard. The data you need is in `api.status.all()`.

## 8. Hand-over checklist

- `node --test "test/*.test.js"` passes, including your own tests.
- `brain/<area>/README.md` with commands, files written, and anything the integrator must change in `join.js`.
- A short list of the chat phrases you tested.

## 9. Optional capabilities (excavation, nav)

Folders `brain/excavation/` and `brain/nav/` are loaded like the others. A handle may declare what it replaces:

- `provides: ['excavation']`: the built-in excavation adapter commands (`excavate-start`, `excavate-resume`; they wrap the legacy excavate.js) are removed
  when the module registers, so register your own `excavate...` commands. Your task must be `scheduler.submit({ name:'excavation', priority: PRIORITY.EXCAVATE, onUserStop:'park', ... })`
  and must only ever start from Walter's command ("excavate" / "resume excavation"), never from a routine without his go.
- `provides: ['nav'], navigate(goal, label, dynamic)`: replaces the built-in scheduled navigation (what `join.js` `navigate()` calls). It must return a scheduler
  task at PRIORITY.CHAT with key 'nav', replace an earlier nav task, stop pathfinding when aborted, and resume the same goal when resumed.
- Walking limits that hold for every module: pathfinder never digs or places, max drop 3 blocks (`infiniteLiquidDropdownDistance` stays off), doors are tended by join.js.

## 10. Line of sight (Walter's survival-legit rule)

Before every attack, shot, container open, block interaction, break or placement there must be a clear ray from the bot's eye to the target, as if a
crosshair could point at it (a mob behind a 1-block wall must not be hit; a chest behind a hopper cannot be opened). Shared helpers (brain/los.js):

- `api.canSee(target)`: sync, true/false. `target` is an entity (position + height; tests feet, middle and head), a block (from `bot.blockAt`) or a Vec3 block position
  (tests the centre and a point just inside each face; a ray that reaches the target block first counts).
- `await api.ensureLineOfSight({ ctx, target, label })`: for blocks it walks to a standable spot within arm's reach with a clear view if the current spot has none
  (never digs or places) and returns true/false; for entities it only reports (reposition yourself, or give up on that target).
- Furnace upkeep applies it to every chest open and every cauldron click and records "no clear line of sight to the chest" instead of opening it.
- `join.js` additionally guards `bot.attack` (skips and logs to los.log). In tests the mock bot has `bot.world.raycast` (first non-air block).

## 11. Smeltables into the auto-furnaces (shared helper)

`await api.depositSmeltables({ ctx, force, quiet })` (brain/furnace.js, rules in brain/smeltables.js). Call it instead of keeping your own list.
- Trigger: does nothing (`{ skipped:true }`) while more than 6 inventory slots are free; `force:true` deposits regardless (the furnace pass does).
- Deposits: raw_iron/gold/copper, ancient_debris, any *_ore, sand/red_sand, clay(_ball), cobbled_deepslate, netherrack, kelp, cactus, wet_sponge, stone,
  cobblestone above 48, raw food above the 64-food stack (cooked food counts first; potatoes keep 16 as seed), logs above 32. Keeps coal/charcoal, tools, buckets.
- Walks to the nearest reachable input chest (clear line of sight, never digs), repeats with the next if full, never throws anything away.
- Returns `{ moved:{name:count}, left:[{name,count}], full, cantReach, skipped }`. When `full` is true every input chest is full or out of reach: **pause your job and wait for Walter**
  (the helper already told him, at most every 10 minutes). `api.smeltablesPlan()` lists what would be deposited right now.
- It uses the 3 input chests in furnace-config.json that the pathfinder can reach (S1's input chest at -1043,132,2273 is retried every 30 minutes).

## 12. Focus: steering priorities from natural language (scheduler.focus)

`api.scheduler.focus({ task, priority = 60, until = 'done', note, suppress = [], resumePrevious = true, maxMs })` returns an id.
- `task`: name or key of the task to favour; it may not exist yet (the focus applies as soon as it is submitted). While the focus lasts the task's *effective* priority is `priority`
  (capped below SAFETY; sleep 80 and eat 70 still win above 70). A focus on a parked task unparks it, and a focused idle-only task ignores the quiet window.
- `until`: `'done'` (until that task finishes, capped by `maxMs`, default 30 min), a duration in ms, or an epoch ms (> 1e12). It ends by itself and everything goes back to the normal queue and routines.
- `suppress`: names of tasks held back while the focus lasts (a running one is paused). `resumePrevious:false` cancels the task that was running instead of pausing it.
- `note`: Walter's own wording, shown by `focus status` and in `scheduler.status().focuses`.
- `scheduler.focusList()`, `scheduler.clearFocus(idOrTask?)` (no argument clears all). Events: 'focus', 'focus-end'. Chat: "focus status", "clear focus".
- Safety, and the linger/queue rules, are unchanged. Walks (name 'nav') queue behind each other; a follow is replaced by the next order.

## 13. Reflexes and leases (brain/reflexes.js)

Reflexes do not queue in the scheduler; they hold short leases on shared resources. `api.reflexes` (and `bot._reflexes` for code that only has the bot):

```js
const r = api.reflexes.register({ name: 'breath', priority: 90, claims: ['body'], desc: '...' })   // claims: body | melee | hands | danger
r.claim('body', 3000, 'why')   // true when granted or renewed; Infinity = until released. A strictly higher priority takes a held lease, equal/lower is refused.
r.release('body')
api.reflexes.holder('body')                 // 'breath' | null (expired leases drop out)
api.reflexes.heldByOther('melee', 'combat') // the holder's name when it is not you
```

Who holds what today: `breath` (p90) `body` while it swims out, digs a buried head free or gets ashore; `safehand` (p95) `hands` while it stows lava or runs a lava moment;
`combat` (p70) `melee` for good, so `safety` (p60, claims `melee` only when it swings) stands aside without a fake "do not fight" command and without touching the saved
fight/warn mode; `danger-reflex` (the planner's seal-in, p60) and `cave` (watchdog, p50) share `danger`, the planner winning; `night-guard` (p40) `body` during the shelter walk,
which tells the watchdog not to start a second one. Code that has no registry (arena harness, old tests) keeps the old flags (`bot._ashoreUntil`, `ap.dangerHandled`), which
are still written. Jobs that place blocks call `markPlacing(bot, ms)` (brain/reflexes.js): it takes `hands` as the low-priority `placer`, so combat will not swap to a sword or axe mid-placement (`bot._placingUntil` is still written for code without a registry). Status: `status.all().reflexes` and `brain/state/reflexes.json`.

## 14. Ladder and behavior graphs

`brain/ladder.js` `catalog()` lists the rungs from the code (primitives = `S.*` in `skills.js`, skills = the planner's `def('...')` menu in `think.js`, jobs = modules of kind `job`,
goals = step ids in `goals.js`/`plan.js`). A new planner action or goal step shows up there on its own; `test/graph.test.js` checks that each action is documented.

`brain/graph.js` `createGraph({ name, nodes, edges, file })` writes down what ONE job does as a state graph, exports it in the Behavior tab's contract (`brain/state/behavior-tree.json`)
and runs inside that job's scheduler task (`g.run(ctx)`: `ctx.checkpoint()` between states, a resumed task continues in its node). It never submits tasks and has no priority: a graph is
not another arbiter. mineflayer-statemachine graphs (plugin-eval) export through the same contract.

## 15. Contracts: observation, decision, skill, outcome (v1; issue #441, roadmap #439)

`brain/contracts/` is a **library** (no bot, no clock, no files; like `los.js`, not a module folder) that defines one record format and who owns which part of it.
`bot._runInfo.trace` (brain/runlog) is the one writer; `brain/journal` is the reader that files them by day. Nothing here changes how the bot plays: the recorder observes.

```
observation  ->  decision  ->  (skill)  ->  outcome          every record of one chain shares a cid, e.g. c-mxjpm1za-3
```

One record is one JSON line `{ v, ev, cid, at, ...fields }` (`v` = contract version, `ev` = kind, `cid` = correlation id, `at` = ISO UTC; the recorder adds `n`, `ep`, `bot`). The kinds and their fields are JSDoc in `brain/contracts/schema.js`:

| `ev` | who writes it | fields (required first) | meaning |
|---|---|---|---|
| `observation` | perception | `source`; `facts` (small flat object: `pos`, `hp`, `held`, ...) | what was seen |
| `decision` | executive | `by`, `action`; `goal`, `args`, `why`, `planner`, `resumes` | what was chosen. `why` is one short sentence from code or a model's *answer* |
| `skill` | body | `skill`; `skillV`, `args`, `expect` | a skill started; `expect` is the prediction an outcome is judged against |
| `outcome` | body, then learning | `status` (`success` `failure` `partial` `aborted` `unknown`); `verified` (`none` `self` `checked`), `ms`, `evidence`, `why`, `action` | how it ended. `self` = the code that acted said so; `checked` = a post-condition was read from the world afterwards. Only `checked` counts as proof |

Added by #458 (same `v: 1`, additive): what was weighed before the choice and what stopped a chain.

| `ev` | fields | meaning |
|---|---|---|
| `goal` | `goal`; `kind`, `priority`, `budget`, `by` | the aim the chain served |
| `candidate` | `cand` (id within the chain), `action`; `args`, `src` | an option that was on the table (at most 8 recorded per decision) |
| `exclusion` | `cand`, `rule` (short code); `why` | why an option was removed |
| `forecast` | `cand`; `p` (0 to 1), `cost`, `gain`, `basis` (`static` `learned` `model`) | what was expected of it before choosing |
| `selection` | `chosen`; `of`, `basis`, `margin` | which candidate won and by what rule |
| `interruption` | `reason` (`preempt` `restart` `abort` `death` `timeout` `user` `error` `unknown`); `by`, `action`, `resumable`, `why` | a chain stopped before its outcome |
| `episode` | `phase` (`start` `end`); `name`, `goal`, `status`, `why` | an expedition. Its cid is the episode id, which every record written meanwhile carries as `ep` |

`SkillSpec` (a skill's static description: `id`, `version`, `requires`, `predicts`, `verifies`) is a JSDoc type in `schema.js`; it is not a record. Section 16 fills it in for the core skills (#443).

### Who owns what

| layer | modules today | writes | reads |
|---|---|---|---|
| perception | `senses`, `telemetry`, `difficulty`, `los.js`, `runlog` (adapter) | `observation` | the world |
| memory | `journal`, `memory`, `bases`, `ledger` | nothing into a chain (it files and summarises) | all records; `journal` day files and rollup (`trace` section) |
| executive | `autopilot`, `pilot`, `router`, `roadmap`, the scheduler | `decision` (and, from #458, goals, candidates, selection) | observations, memory |
| body | `nav`, `mining`, `crafting`, `build`, `routines`, the skills in `autopilot/skills.js` | `skill`, `outcome` | decisions |
| social | `chat`, `router`, `villagers` | an `observation` that a person asked for something, **never the text** | - |
| safety | `safety`, `combat`, `breath`, reflexes | interruptions (#458); they never wait for the trace and are never gated by it | - |
| learning | `reviewer`, the dream, `outcome` | an `outcome` with `verified: 'checked'` | everything, offline |

Reflexes still beat the scheduler beats the planner (section 0). A contract record can neither give nor take a lease, a priority or a task.

### Writing a record (the recorder: `bot._runInfo.trace`)

```js
const tr = bot._runInfo && bot._runInfo.trace            // absent when runlog is not loaded: guard it; with the recorder off every call is a no-op that returns null
const cid = tr && tr.observe({ source: 'senses', facts: { pos: [x, y, z], hp: bot.health } })
tr && tr.decide(cid, { by: 'autopilot', action: 'iron', goal: 'iron-tools', planner: 'deterministic', why: 'no pickaxe yet' })
tr && tr.start(cid, { skill: 'mine-iron', skillV: 1, expect: { gain: { raw_iron: 3 } } })
tr && tr.outcome(cid, { status: 'success', verified: 'checked', evidence: { raw_iron: 3 }, ms: 90000 })
```

```js
tr.episode({ name: 'iron trip 3', goal: 'iron' })                       // -> ep; records carry it until endEpisode, across restarts
tr.alternatives(cid, { goal, candidates: [{ id, action }], exclusions: [{ cand, rule, why }], forecasts: [{ cand, p, cost, basis }], selection: { chosen, basis } })
tr.interrupt(cid, { reason: 'preempt', resumable: true })               // the next decision for the same action then carries resumes: <this cid>
tr.endEpisode({ status: 'failure', why: 'died to lava' })
```

`tr.findOpen({ action, by })` returns the cid of the open chain for an action (how `brain/journal` closes the chain `brain/runlog` opened). Every call returns null instead of throwing.
A record goes through `contracts.scrub` first: only the declared fields survive; keys that name a credential, a message, chat, a prompt or reasoning are dropped; strings are pattern-redacted and cut;
a record over 2 KB loses its free-form fields; 120 records a minute and 40 per chain at most. Writers are strict, readers are tolerant: `contracts.read(line)` returns `{ rec, status }` with status
`ok`, `upgraded`, `malformed`, `invalid`, `unknown-version` or `unknown-ev` and never throws; unreadable records are skipped and counted, not guessed at.

### The one example that runs today (the step chain)

`brain/runlog` turns each autopilot step change into `observation` + `decision` (`by: 'runlog'`, `action` = the step id, the recorder's `findOpen` keeps the chain open).
`brain/journal`'s `G.onStepEnd` hook closes it through `contracts.adapters.fromStepEnd`: `ok` becomes `success` / `self`, `explore` `partial`, `fail` `error` `timeout` `failure`, `aborted` `parked` `aborted` / `none`.
A step that never reports an end is closed as `unknown` / `none` ("superseded by <next step>"). So the autopilot gets traces with no change to `autopilot/`. `brain/journal` files each record as `k: 'trace'` and the day rollup has a `trace` section.
Proof: `test/contracts.test.js`. What it does **not** prove: nothing here checks the world, so every step outcome is `self`; the skills of section 16 are the ones that read the world afterwards (`checked`).

### Versioning, migration, rollback

- **Additive changes keep `v: 1`** (a new optional field, a new kind). Old readers skip a kind they do not know (`unknown-ev`) and ignore extra fields. **Anything that renames, removes or changes the meaning of a field** bumps `VERSION` in `schema.js`
  and adds `MIGRATIONS[oldVersion]` (record -> record of the next version); readers upgrade on read (`contracts.upgrade`). Code that reads a newer `v` than it knows skips the record and counts it.
- **Incremental adoption**: (1) the library and the step chain (this change); (2) one module at a time starts calling `tr.observe/decide/start/outcome` and drops its private log only when its readers moved;
  (3) a skill gains `verifies` and its outcome becomes `checked` (#443); (4) required fields are tightened only with a version bump. No module is forced to emit; a module that does not emit is simply absent from the trace.
- **Hot reload**: a reload of `runlog` or `journal` re-creates the recorder from `runlog/trace-state.json` and keeps open chains (a re-read of the current step does not open a second chain). `brain/contracts/` itself is not a module folder, so a reload does **not** clear it from `require.cache`:
  a changed contract goes live at the next restart. That is safe because records carry their version.
- **Rollback**: switch the recorder off without a restart with any one of `BRAIN_TRACE=off`, an empty file `brain/state/trace-off`, or `"trace": { "enabled": false }` in `profile.json` (checked every 5 s; `profile.js` ignores the key, so profiles are unchanged).
  Reverting the commit is also safe: old code never reads `trace.jsonl`, ignores `k: 'trace'` journal events (the rollup's default branch) and the unknown `trace` key in `journal/state.json`. Delete `brain/state/runlog/trace*` to reclaim the space.
- **Restarts**: `runlog/trace-state.json` holds the open chains, the resumable ones and the current episode. Same pid on load = hot reload (nothing is interrupted). Another pid = a restart: every chain that was open is written as `interruption` (`restart`, `resumable`), and the next `decide` for the same action within 6 hours (same episode) gets `resumes: <old cid>`. `kill -9` can lose up to the last state write, never a record already appended.
- **Replay**: `contracts.reconstruct(records, { ep })` (or `{ cid }`, which follows `resumes` back) returns the chains in order with alternatives, failures, interruptions, restarts and resumes; every hole is named in `gaps` (`no-observation`, `no-outcome`, `forecast-without-p`, `selection-not-a-candidate`, `outcome-not-checked`, `no-episode-end`, ...) and the status of an episode with no end record is derived and marked so. `node tools/journal.js --state <bot> trace <ep|cid>` prints it from the journal day files.
- **Never recorded**: credentials, chat or private messages, raw model reasoning. Enforced three ways in `contracts/sanitize.js`: only declared fields survive; keys naming a secret, chat, message, prompt, reasoning or thinking are dropped from every free-form object; strings are pattern-redacted (keys, tokens, bearer headers, `name=secret`, e-mail addresses, `<Player> text`, whispers) and cut. A caller that puts private text in a *declared* string field under an innocent key (`why`) is only caught by the patterns: keep `why` to a code-written sentence or a model's answer.
- **Limits** (`runlog/trace.js` `DEFAULTS`, overridable by `api.traceLimits`): `trace.jsonl` rotates at 2 MB and keeps 3 older files (at most 8 MB), rotated files older than 14 days are deleted at start and on rotation, 120 records a minute, 60 per chain (outcomes and interruptions always pass), 2 KB a record, 32 open chains, 8 candidates / exclusions / forecasts per decision. A journal day file past 16 MB takes salient events only; the journal keeps 30 days.

## 16. Skill contracts: prerequisites, predictions, verified outcomes (v1; issue #443, roadmap #439)

`brain/skillcontract/` is a **library** like `brain/contracts/` (no bot, no files, no clock of its own, not a module folder). `autopilot/skills.js` builds its readers from the bot and installs it, so the
six skills an iron trip leans on keep their names, signatures and return values and gain a contract:

```
check (preconditions, read from the world, cheap)  ->  predict  ->  snapshot  ->  EXECUTE the existing skill  ->  snapshot  ->  verify  ->  diagnose  ->  recover option
        | fails: the skill is NOT run; structured reason + legacy "no" (0 / false / { ok: false })                      | measured: bag, position, chest
```

| skill (`S.`) | preconditions that reject early (`code`) | prediction | verified from (channel) | legacy "no" |
|---|---|---|---|---|
| `goto(goal, o)` | `bad-args` (no coordinates), `unreachable` (cell outside the world), `forbidden` (work zone), `no-body` | stands within the goal | position before / after, `goal.isEnd` (look-at goals: within 4.6 of the block) | `{ ok: false, err: 'precondition', why: <code> }` |
| `gather(what, n, o)` | `missing-tool` (no tool in the bag drops any matching block; `recover.item` = lowest tier that works), `no-room` (<= 1 free slot), `no-target` (nothing matching in view; the same `S.seen` rule the loop uses) | the drops of the matching blocks, up to `n` | bag gain of those drops | `0` |
| `craft(name, n, o)` | `missing-ingredient` (an exhaustive search over the same recipes `S.craft` uses, planks variants and the table included; `missing` lists raw shortfalls), `bad-args` (no recipe) | `n` in the bag | bag gain of the item | `false` |
| `smelt(input, n, o)` | `missing-ingredient` (input), `no-fuel`, `no-station` (no furnace known or in the bag, and none can be crafted), `bad-args` (does not smelt) | one output per input | bag gain of the output | `0` |
| `store(where, items)` (new) | `unreachable` (not in reach / no clear view / not loaded), `bad-args` (not a container), `missing-ingredient` (nothing to put in) | the chest gains, the bag loses | the **chest's own contents** before / after, else the bag | `0` |
| `fetch(where, items, { allowed })` (new) | `forbidden` (private chest: never; anything but common crop food unless `allowed: true`: Walter's "ask first"), `unreachable`, `no-room` | the bag gains, the chest loses | chest contents before / after, else the bag | `0` |

`S.craft` calls for an ingredient of an outer craft (`o.depth > 0`) pass straight through: the outer call planned them.

**The result** (`S.contract.last('craft')`, `S.contract.history()`, and as `.contract` on object return values like goto's `{ ok }`), one per call that was not trivial (a craft whose count is already in the bag is not a run):
`{ v: 1, skill, skillV, stage: 'preflight'|'done'|'error', ran, ok, status, verified, code?, cause?, why?, need?, have?, missing?, recover?, expect, evidence, falseSuccess?, claim?, ms, caller }`.
`status` is `success|failure|partial|aborted`; `verified` is `checked` only when the channel was read both before and after, `self` when it could not be (the actor's word), `none` for a rejection that never ran.
`code` (why it was refused): `missing-tool missing-ingredient no-station no-fuel no-target unreachable no-room forbidden bad-args no-body`. `cause` (why a run fell short): the same codes when the precondition no longer holds afterwards
(the bag filled mid-gather says `no-room`, not "failed"), else `false-success`, `partial`, `no-effect`, `timeout`, `cancelled`, `error`.
`recover` is the one option to try next: `{ kind: craft|gather|acquire|make-room|approach|explore|ask|wait|retry|abandon, item?, count?, note, then?, cooldownMs? }`. The contract **never executes a recovery**: the executive picks it up (it is data).
The single automatic step is a bag re-sync (`S.resyncInventory`) before a claimed success is doubted, so a lagging bag view is not reported as a false success.

**False success, partial, cancellation** (all exercised in `test/skillcontract*.test.js`): the verdict compares the *measured* fraction of the prediction with what the code that acted *claimed*. A claim above the measurement is `falseSuccess`
(smelt: the furnace window said 3, the bag shows 1; gather: blocks dug, drops never picked up; store: the loop counted 20, the chest kept 10). `smelt` returns the measured amount in that case (a count the bag does not hold helps nobody);
the other skills return their legacy value unchanged and the verdict sits beside it. An abort or step timeout is written as `aborted` with the measured part, then **rethrown** (the scheduler's abort path is untouched); an abort that arrives after the goal was met is a `success`.

### What the trace gets (only through `bot._runInfo.trace`, never a file)

One chain per top-level call, `by: 'skills'` (it never touches the `runlog` step chain; the decision's `args.step` names the open step chain): `observation` (`source: 'skills'`), `decision` (`planner: 'deterministic'`), `skill` (`skillV`, `expect` = the prediction),
`outcome`. `verified: 'checked'` is written only for an outcome whose channel was measured (above); an unmeasurable one says `self`; a rejection says `status: 'failure'`, `verified: 'none'`, `evidence: { stage: 'preflight', ran: false, code, need, have }`.
**A learner (#451) must not count `ran: false` rejections against the skill's reliability**: nothing was attempted. `goto` is traced after the fact and only when it mattered (a failure, a rejection, 16+ blocks, 8+ s), because it is called hundreds of times a night
and the recorder's 120 records a minute is shared; at most 12 skill chains a minute are written (`maxTracedPerMin`, counted in `S.contract.status().traceSkipped`). Skills called inside a skill are verified and remembered but not traced a second time.

### Coordination for the other R1 work (documented, not wired)

- **Executive / missions (#444, `goals.js`, `commit.js`)**: read `S.contract.last(id)` right after a skill call. `ran === false` means refused: act on `recover` (`kind: 'craft', item: 'stone_pickaxe'` is a subgoal), not on the legacy `0`.
  `status === 'partial'` with `cause: 'no-room'` is "make room, then continue". Nothing in `skills.js` calls back into the planner.
- **Failure memory (#445)**: `recover.cooldownMs` is the suggested pause before the same call is repeated unchanged (`no-effect` 60 s, `partial` 15 s); the key to remember is `skill` + `code|cause` + the args in the result's `need`/`expect`.
- **Learning (#451)**: filter `outcome` records on `verified: 'checked'` and `evidence.ran !== false`; `skillV` is bumped whenever a spec's behaviour changes.
- **The planner's menu**: `S.contract.describe()` returns each spec as the contract's `SkillSpec` (`{ v, id, version, requires, predicts: { text }, verifies, owner }`). The shared schema (`contracts/schema.js`) is **not** changed by this work; `predicts` is free text there,
  the machine-readable prediction travels in each run's `expect`.
- **Permissions** are preconditions here, not scores: the work zone (`forbidden`), "ask first" for a shared chest (`fetch` requires `shared: true` for common crop food or explicit permission via `allowed: true`), and never a private chest
  (optional `brain/state/private-chests.json`, `[[x, y, z], ...]`; absent = none known). Both new storage operations refuse to run when contracts are off or their checks throw. Profiles are not read or changed.

### Rollback, reload, limits

- **Off with no restart**: `BRAIN_SKILLCONTRACT=off`, or an empty `brain/state/skillcontract-off` (checked every 5 s), or `S.contract.off = true` in the eval channel: every wrapper then calls the original and records nothing.
  Reverting the commit is also safe: the wrappers are the only change to existing behaviour; `store` and `fetch` had no callers. Nothing is persisted by the contract itself.
- **Fails open**: a spec or reader that throws means the skill runs as before (`S.contract.status().failOpen` counts it). The craft plan answers "unknown" (not "impossible") past 4000 search nodes.
- **Hot reload**: `skills.js` drops `brain/skillcontract/` from `require.cache` at every build, so `ap.reload()` picks up edits to the library too.
- **Not proven yet**: everything above is exercised on deterministic fixtures over the real recipes and the real `makeSkills`, not on a live or isolated Minecraft world, so how often a rejection fires in real play, whether any is wrong there
  (a tool the registry says cannot harvest, a block the bot sees differently), and the cost of the `S.seen` look in `gather`'s check are unmeasured. `chopTree`, `mine`, `hunt` and the mining module's own digging are not wrapped.
  `goto` is verified from the position, but the existing wrappers around it (`plan.js` shelter and shaft legs) call it several times per walk; each leg is its own run. Tool durability, and the true-but-unreachable target (seen, but walled in), are not preconditions.

## 17. Retry policy: stop repeating failed actions until something relevant changes (v1; issue #445, roadmap #439)

`brain/autopilot/retry.js` (pure: classify an attempt, hold the step, reopen on a relevant change, find cycles, checkpoint) and `retries.js` (runtime) sit between the step picker (`goals.js`) and the skill contracts of section 16.
After a step the runtime reads `S.contract.history()` for the results stamped during the step, plus a fingerprint of the bag, tool tiers, position, dimension and a terrain sample before and after; a failed step is `unavailable`
(the contract said "no" before any work), `no-effect`, `soft` (time box, error), or part of a `cycle`; an abort is `transient` and never counts. A held step is passed over by `eligible()` until what the failure depended on changes
(an item it named, a route of 16+ blocks, the terrain at the same place) or its time limit passes (5 to 60 minutes, escalating once). Survival steps, free time and synthetic steps are never held.
Opt-in and reversible: `AUTOPILOT_RETRY=on|shadow|off` or `brain/state/retry-on|retry-shadow|retry-off` (off wins; default off = nothing read, held or written); `G.retry.status()` / `setMode` / `release` from the eval channel.
Checkpoint `brain/state/autopilot-retry.json`. Not changed: `skillcontract/`, `skills.js`, `brain/memory`, the step bodies. See `docs/RETRY.md` for the rules, bounds, evidence and what is not proven.

## 18. Skill learning: cost, reliability and yield from verified attempts (v1; issue #451, roadmap #439)

`brain/skilllearn/` is a **library** like `brain/skillcontract/` (no scheduler task, no `meta.json`). It watches the contract of section 16 through one read-only hook and keeps, per skill and context, what the bot's own measured attempts say about
success, time and yield. Full description, evidence and limits: **docs/SKILL-LEARNING.md**.

```
skill contract run()  --observe.start / observe.end-->  learner  -->  model (skill > subject > context > site)  -->  S.learn.estimate / S.learn.recommend   (advisory data; nothing in play reads it)
```

| piece | what |
|---|---|
| `createContract({ observe })` (skillcontract/run.js) | optional `{ start(info) -> token, end(token, info) }`; `end` also runs for a rejection (token null) and for a cancelled run (before the rethrow). Never awaited; a throw is swallowed; absent = no change |
| `gather`'s check context (specs.js) | adds `seen` (matching blocks in view) and `anchor` (the nearest, floored) so the learner knows how rich the site is and where it is |
| `S.learn` (autopilot/skills.js) | `estimate(q)`, `recommend(candidates)`, `status()`, `reset({ skill?, subject? })`, `siteChanged(id)`, `off`, `handle` |
| files | `api.statePath('skilllearn')/<world>/<player>.json`, only with a real world and player id (api.worldId / BOT_WORLD_ID / level.dat; profile or account name); otherwise memory only, nothing written |

**What may teach it:** `verified: 'checked'`, `ran: true`, status `success` / `partial` / `failure`, not blocked by a precondition that stopped holding (`no-room`, `missing-tool`, ...). Rejections, `self` outcomes, `unknown`, blocked calls and trivial walks are counted, not learned from.
Interrupted attempts (`aborted`, restarts, lost calls) are never a success or a failure; their measured gain feeds `yieldPerMin`. This is the "learner must not count `ran: false`" rule of section 16.

**What it must never do:** decide, rank past a rule, or touch permissions. `recommend` removes every candidate that fails the immutable rules (flags `forbidden`, `private`, `ask` unless `permission: 'granted'`, `freeTime`, `unsafe`, `unfair`, `placesOrBreaks`) or the skill's own
side-effect-free preflight BEFORE it scores anything; with sparse evidence or a close call the advice is `no-preference` and the caller's order stands.

**Rollback (no restart):** `BRAIN_SKILLLEARN=off`, an empty `brain/state/skilllearn-off`, or `S.learn.off = true`. **Hot reload:** `skills.js` drops `brain/skilllearn/` from `require.cache` at every build and disposes the previous learner (which flushes its file).
**Not proven:** fixtures only (no isolated-bed run yet); the estimates are not used by any step, goal or mission.

## 19. The shared board (v1; issue #462, roadmap #439 R4)

`brain/board` is a **service** that two or more bots of one world share through one folder: facts, offers, requests and time-limited holds (reservations of units, claims on requests), each owned by the writer that published it.
Off unless the process has `BOT_BOARD_DIR` and `BOT_BOARD_WRITER` (the offline bed sets them in a campaign created with `--board`) and a world id (`BOT_WORLD_ID`); then `bot._board` is the only door, otherwise nothing is defined
and a single-player bot is exactly what it was (`BOT_BOARD=0` forces off). It adds no scheduler task, no chat, no decision; `brain/negotiate` (section 20, opt-in) is its first consumer. It reads the bot's clock (`bot.time.age`) and nothing else of the bot.
Calls return `{ ok, ... }` or `{ ok: false, code, reason }`; every changing call takes `op`, a retry key (same op, same answer, nothing written twice). A hold is a note of intent and **never permission**: its answer says `permission: false`
and `permission()` is always no; the rules in CLAUDE.md (ask first, no raiding, line of sight) are unchanged. Rules, wiring, evidence and gaps: `docs/SHARED-BOARD.md`.

## 20. Negotiation: teammates trading through the board (v1; issue #463, roadmap #439 R4)

`brain/negotiate` is the first **consumer** of the shared board (section 19). Opt-in twice: `BOT_NEGOTIATE=1` (the bed sets it for a campaign created with `--board --negotiate`) and `bot._board`; otherwise it defines nothing, registers no command and no pilot option.
It answers the board on a 2 s tick that moves nothing and submits no scheduler task: a teammate's request gets a full offer, a **partial counteroffer** of what is really spare (bag minus the player's own promises, keep list and open offers), or a refusal; an offer addressed to it is accepted (a hold) when it covers its minimum, otherwise turned down.
Each side writes one promise into its own memory (`bot._memory.experience.promise.make({ ..., need: { item, n } })`) and closes it kept, broken or released with a reason; no ledger, no agreement. The hand-over is counted by both bags (`trade.gave`, `trade.got`, then `fulfil`), a disagreement is a `trade.dispute` record.
Doors: `bot._negotiate = { want, ask, offerTo, cancel, handover, status, tick, nextHandover, permission }`; chat commands (owner only) `trade status`, `ask <mate> for <n> <item>`, `offer <n> <item> to <mate>`, `cancel trade`, `trade handover`; pilot options `trade-ask` (instant) and `trade-handover` (idle only, through the director's gates).
Speech is templates about the bot's own acts under a budget (one line per 8 s, 12 an hour, no repeats) on top of `api.say`. Rules, evidence and limits: `docs/NEGOTIATE.md`.

## 21. Forward model: compare feasible ways to get an item before starting one (v1; issue #455, roadmap #439 R3)

`brain/autopilot/forward.js` (pure: screen by rules, price survivors with `S.learn`, `nav.travel` and world memory, fit the deadline and reserves, rank by cautious units per minute), `forwardledger.js` (forecast against outcome, bias, cooling) and `forwards.js` (runtime) are called from one place in `pursue.js`'s ore branch: `FW.consider({goal,item,need,src})` returns a handle `{mode, decision, act, settle(o), abandon(why), cool(...)}`. Advice is `default`, `change`, `default-unfit`, `no-preference`, `defer` or `no-facts`; the bot only leaves the default (a branch) when the winner rests on measured evidence and beats it by 1.25x.
Opt-in and reversible: `AUTOPILOT_FORWARD=on|shadow|off` or `brain/state/forward-on|forward-shadow|forward-off` (off wins, default off; shadow records and traces but changes nothing). Fail-open; three faults trip it off. Checkpoint `brain/state/autopilot-forward.json` (world and player tagged).
It grants no permission: retrieval only from containers world memory marks `free`, private chests are forbidden, `ask` is eliminated before any scoring. Evidence, bounds and gaps (fixtures only, no bed run): **docs/FORWARD-MODEL.md**.
