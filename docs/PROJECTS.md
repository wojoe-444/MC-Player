# Long-term ambitions as a graph of verified dependencies (issue #456, roadmap #439 R3)

The step picker chooses a step; a mission (#444) carries one task through a few interruptions; `pursue.js` turns a goal item into raw materials; `brain/roadmap` says which roadmap items the bot's own
records prove; `brain/outcome` says whether a finished farm works. Nothing joined them: "I would like an observatory" had no place to live, nothing knew that the observatory and a mining base both need
planks, and a farm that was built and made nothing was only noticed by hand. The project graph is that place. It is **opt-in, bounded and reversible**. With it off, `pursue.js` runs exactly what it ran
before (the existing pursue, forward-model, mission, retry and roadmap tests pass unchanged; nothing is read, written or held).

Worked examples (as templates, `brain/autopilot/projecttemplates.js`): an **observatory** that needs **glass** (sand and coal, smelted), and a **mining base** that needs **storage** (a storage room, which is a
build of its own). A third, the **mob farm**, is the structurally complete but unproductive farm of 2026-11-10, judged by `brain/outcome` itself.

## Files

| File | What it is |
| --- | --- |
| `brain/autopilot/project.js` | Pure core: nodes and projects, normalisation, cycle detection, `addProject`, incremental `replan`, `allocate` (reservations), `evaluate` (live state of every node), `next` (the next leaf), lifecycle (`finish`, `decline`, `grant`, `revoke`). No bot, clock or files. |
| `brain/autopilot/projectverify.js` | Pure: does a finished facility do its job over its **eligible time**? `verdict` (building / blocked / broken / warming / producing / unmeasured) and `accrue`. Registered kinds are judged by `brain/outcome/expect.js` itself. |
| `brain/autopilot/projecttemplates.js` | The projects it knows how to start (data). |
| `brain/autopilot/projectjoint.js` | The stable interface for joint projects (#464): claims, handoffs, inspection, a read model. Pure. |
| `brain/autopilot/projects.js` | The runtime: the switch, the checkpoint, the probes onto roadmap / outcome / the bag, planning facts, eligible-time accounting, `pursueGoal()`, hand control, `status()`. |
| `brain/autopilot/pursue.js` | One lookup in `current()` (`PJ.pursueGoal()`), `canSource()` (what the step can get at all), the graph attached as `G.projects`; a project goal is never written to `goalsDone`. |
| `brain/autopilot/plan.js` | Clears the five new modules from `require.cache` on hot reload. |
| `brain/state/autopilot-projects.json` | The checkpoint, tagged with world and player. Not committed. |
| `brain/state/project-approvals.json` | Approvals a **human** writes. Never written by this code. |
| `test/project.*.test.js`, `test/project.helpers.js`, `test/project.fixtures.js` | The evidence (below). |

Not touched: whimsy (`brain/autopilot/whimsy.js` and the free-time slot), the dashboard, `tools/offline`, the missions layer, `goals.js`, `skills.js`, `brain/roadmap`, `brain/outcome`, `brain/schematic`, chat.
`brain/roadmap` and `brain/outcome` are only **read** (their files and their `evaluate`).

## Switching it on and off

* `AUTOPILOT_PROJECTS=on|shadow|off` (or `1`), or empty files `brain/state/projects-on` / `projects-shadow`. Default `off`.
* `off` always wins: `AUTOPILOT_PROJECTS=0|off` or the file `brain/state/projects-off`. Takes effect within two seconds, no restart.
* `shadow`: plans, evaluates, keeps its checkpoint and records what it **would** hand pursue (`G.projects.status().last`); pursue is not steered. The way to collect evidence before turning it on.
* By hand (the eval channel, a test): `G.projects.begin('observatory', { site: [x,y,z], approved: ['build-observatory'], approvedBy: 'walter' })`, `status()`, `grant`, `revoke`, `decline`, `pause`, `resume`,
  `cancel`, `complete`, `reserved()`, `joint.*`. Every one of them answers `projects are off` when the layer is off.
* Fail open: an exception returns null and pursue runs its own path; three in a row switch the layer off for the session and leave the checkpoint as it was.
* **Nothing starts a project by itself.** (#457, curiosity and taste, is where projects would come from.)

## The model

A **node** is one thing that has to be true: `{ id, kind: stock | work | build | facility, needs: [ids], done: predicate, consumes: {item: n}, via, approval, facility, site }`.
A **project** is a root node plus who wanted it (`origin`: `walter`, `self`, `joint`), a priority and a status (`active`, `paused`, `done`, `cancelled`, `declined`). All projects live in **one graph**; a node that
two projects reach exists once.

Predicates are data, evaluated **live** against a probe (never stored as done, so a prerequisite that lapses becomes the goal again): `stock` (bag plus the bot's own storage), `roadmap` (an item
`brain/roadmap` says is done; **unmeasured is never done**), `structure` (a build's blocks match its design), `facility` (it is **producing** over its eligible time), `all`, `any`.

### Shared prerequisites, and summed demand

`planks`, `cobble` and `fuel` are single nodes with a stock target of `auto`: the **sum** of what the live, unfinished dependents consume (a half-built dependent counts only what it has not placed;
a finished one counts nothing). The observatory alone asks for 8 planks, 40 cobblestone and 2 coal; with the mining base added, 24, 60 and 4. A second project may describe an existing node only the same
way (same predicate, via, consumes and needs), otherwise it is refused: two projects must not silently disagree about one prerequisite.

### Reserved materials

Reservations are **derived** from the live projects every time, never stored, so they cannot go stale or leak: cancelling or finishing a project releases its holds and claims by itself.
Projects take their turn by priority (higher first, then older); each unfinished node holds up to what it consumes from what the bag has beyond what was held before it; **one hold per node, never per project**.
A part-built build holds only the remainder. The shortage is reported by item. See Table 4.

### Cycles

A project that would create a cycle (including a node that needs itself, a missing prerequisite, a node deeper than 8 or more than 48 nodes) is refused by name (`cycle: a > b > c > a`) and the graph is left
**exactly** as it was. A stored graph with a cycle loses only the projects that reach it, with the path as the reason; the others stay.

### Replanning only what was invalidated

Each node carries a plan (`via`: `pursue`, `step`, `smelt`, `build`, `manual`, or `none` = no known way) and the facts it was planned against (`assumes`, such as `src:sand = none`, `site:observatory = 10,64,20`).
`replan` calls the planner only for nodes with no plan, nodes whose assumed fact changed, and the nodes that **depend** on those. Every other node keeps its plan and its `planVersion`; with nothing changed the very
same graph object comes back and the planner is not called (tests count the calls). A node with no known way is `blocked` **alone**; the other branches go on, and a new fact (a sand source seen) re-opens exactly
that branch. See Table 1.

### Approval and autonomy

* **Approvals are read, never made.** A node that digs or places carries `approval: { key }`. Approval comes from the human's request when the project is created (`approved: [...]`), from
  `brain/state/project-approvals.json` (a human writes it; `denied` or `{ status: "granted", scope }` using the exact scope shown in status), or from `grant()` on a human's word. A model, a score, a garbled file or "pending" is **not** an approval.
* **A project awaiting approval is paused as a whole, from its first leaf.** It offers nothing, not even gathering, because gathering for something nobody agreed to is the same presumption as building it
  (`awaiting-approval`, listed with key and scope in `status()` so the driver or the dashboard can ask Walter; the layer itself never speaks, chats or asks).
* **An approval is for one plan.** A file denial overrides a stored grant. It carries a scope (a hash of the node, its site and how it is done). A replan that moves the build elsewhere makes the old approval lapse and the project asks again.
* **A denial blocks** the project and names who can change it (`who: human`).
* **The bot may say no.** `decline(project, reason)` needs a reason and is final for that project (CLAUDE.md: collaboration, not command); `pause` and `resume` are free. A declined project holds nothing.
* **Survival, sleep and free time are not in the graph's hands.** The graph only answers when pursue's step has already been picked; `P.next(..., { quiet: false })` offers nothing. The whimsy slot is not touched.

### Verifying that it works, over eligible time

A facility node carries a spec (`label`, `unit`, `graceH`, `perHour`, optional `gates`, `checks`, or an `outcomeKind` to delegate to `brain/outcome`). Verdicts:

| State | Meaning |
| --- | --- |
| `building` | The structure is not complete. Not judged on output; the eligible clock does not run. `interrupted` says it stopped (a restart, or ten minutes with no progress). |
| `blocked` | A precondition no code can change (Peaceful, a gate the spec names). `who` says who can. |
| `broken` | Complete but cannot do its job: a function check fails (no sky above the glass), an inspection fails, or it made nothing / under a quarter of the bar over its eligible time. `kind`: `function` or `output`. |
| `warming` | Complete and sound, inside its grace of eligible hours. Too early to say. |
| `producing` | Output at a believable rate over the eligible time. **Only this finishes a project.** |
| `unmeasured` | Complete, past its grace, and nothing counts its output (or reports a fact a check needs). Neither working nor broken. |

**Eligible time** (`accrue`) counts a step only while the structure is complete, the gates are open, the bot is in range and the bot was watching at both ends of the step; one step is at most ten minutes,
the first sight earns nothing, and a restart does not credit the time the bot was not running. A mob farm, tree farm or pens are judged by `brain/outcome/expect.js` with its own hours and output, so the two modules
cannot disagree (a test compares them case by case). See Table 2.

### The interrupted build

A build whose structure is part way is `building`: it holds only the remainder of its materials, it is not judged, and standing beside it earns no time. After a restart (or ten minutes with no progress) it
is `interrupted`, and it is **resumed** (offered again as the same node) from what the world shows. The graph never counts cells; the builder compares the world with the design (docs/SCHEMATICS.md), which is
what keeps a cell from being placed twice. Completion starts the clock. See Table 3.

## The interface for joint projects (#464)

`brain/autopilot/projectjoint.js` and `G.projects.joint`. `VERSION = 1`; it changes only when a field changes meaning.

| Operation | Does |
| --- | --- |
| `view(agent)` | A read model that never changes shape: `{ version, projects: [{ id, title, origin, status, state, priority, why, owner, agents, awaiting, attestations, handoffs, nodes: [{ id, title, kind, state, why, needs, consumes, holds, claimedBy, mine, scope, inspected }] }], reservations (by agent), short, free }`. Plain data. |
| `claim(project, node, agent)` | Exclusive: a node has one worker. A second claimant is refused with `by`. A node outside the project is refused. A claimed node is not offered by `next(agent)` to anyone else (**no duplicate placement**). |
| `release(node, agent)`, `releaseAgent(agent)` | The recovery when an agent leaves: its claims are freed for the other agent, nothing already built is undone, and the world's own state decides what is left. |
| `handoff(project, { node, from, to, items })` | Records that materials changed hands. The graph moves nothing; the next evaluation reads the bags. |
| `attest(project, node, by, ok, note)`, `inspected(project, node)` | An inspection. `inspected` is true only when somebody **other than the claimant** attested ok for the node's **current scope**. |
| `next(agent)` | The next leaf for that agent (`{ project, node, kind, via, step, item, qty, title }`), or null with the reasons. |
| `reserved()` | Items held, by item. Cancelling or finishing releases them. |

What #464 still has to do: agree on scope and roles (brain/negotiate, brain/board decide who is willing; this only stores and refuses collisions), keep **one shared store** (this checkpoint is per bot),
require `inspected` before completing (today a project finishes when its facility is verified producing, whoever inspected), and run the offline two-agent trial.

## How it sits above roadmap, pursue and outcome

```
a project (templates / hand) ──► graph: nodes, shared prerequisites, reservations, plans (replan on a changed fact)
      reads: brain/roadmap (facts via evaluate), brain/outcome (outcome.json: eligible hours and output), the bag, a human's approvals
      says:  next() ──► pursueGoal() ──► pursue.js current():  [item, qty]  (only a ready stock leaf pursue can source; the rest of the step is unchanged)
             status() / joint.view() ──► driver, dashboard (#459), a second agent (#464)
```

Only pursue consumes a leaf today. Wood trips, smelting and builds are **reported** (`status()`, `joint.next()`), they do not steer the picker.

## Evidence (all synthetic; `node test/project.fixtures.js` prints these tables, `test/project.fixtures.test.js` pins them)

Table 1, what a new fact re-plans (9 nodes, two projects):

| fact | re-planned |
| --- | --- |
| a new graph (nothing planned yet) | all 9 |
| nothing changed | none (the same graph object comes back) |
| a sand source is seen | glass, observatory, sand |
| no way to get coal any more | fuel, glass, mining-base, observatory, torches |
| planks must come from another source (a **shared** node) | mining-base, observatory, planks, storage-room |
| the observatory site moves | observatory (and its approval lapses) |

Table 2, the verdict of a facility:

| situation | state |
| --- | --- |
| observatory: 40% built, interrupted, 30 h beside it | building |
| observatory: complete, 10 eligible h (grace 24) | warming |
| observatory: complete, roof not open to the sky, 0 h | broken (function), at once |
| observatory: complete, 30 eligible h, 0 sightings | broken (output) |
| observatory: complete, 30 eligible h, nothing counts them | unmeasured |
| observatory: complete, 100 eligible h, 6 sightings | producing |
| mob farm: complete, world on Peaceful | blocked, who: human |
| mob farm: complete, 2 h of 3 h grace | warming |
| mob farm: complete, 5 h, 0 kills | broken (output): the structurally complete, unproductive farm |
| mob farm: complete, 5 h, 9 kills | producing |

Table 3, an interrupted observatory build (what the project holds is only what is still to place):

| moment | state | held |
| --- | --- | --- |
| approved, nothing placed | ready | 12 glass, 8 planks, 40 cobblestone |
| 25% placed | building | 9 glass, 6 planks, 30 cobblestone |
| 40% placed | building | 8 glass, 5 planks, 24 cobblestone |
| process restarted 3 h later | building, **interrupted**, resumes from its checkpoint | the same |
| 5 h standing beside it, nothing placed | building, interrupted | the same, and no eligible time |
| resumes, 70% | building | 4 glass, 3 planks, 12 cobblestone |
| complete, 3 eligible h | warming | nothing |

Table 4, shared prerequisites and what is held (mining base priority 6, observatory 3):

| bag | targets | held | short |
| --- | --- | --- | --- |
| empty | planks 24, cobblestone 60, coal 4 | nothing | planks 24, coal 4, cobblestone 60, sand 12, glass 12 |
| 10 planks, 100 cobblestone, 12 glass, 4 coal | planks 24, cobblestone 60, **coal 2** (the glass is made: its coal and sand are released) | planks 10, coal 2, cobblestone 60, glass 12 | planks 14 |
| everything it needs | planks 24, cobblestone 60, coal 2 | planks 24, coal 2, cobblestone 60, glass 12 | nothing |

## Tests

`node --test test/project.*.test.js` (41 tests, no server, no network, no model, no live state, fake clock, temp folders). `node scripts/run-tests.js project` runs the same.

| Acceptance criterion (#456) | Tests |
| --- | --- |
| Share prerequisites | `the two worked examples are DAGs...`, `a finished dependent stops asking...` (core); `the mining base needs storage...` (runtime) |
| Reserve materials | `reserved materials: priority order, one hold per shared node...`, `a build that is part way holds only...` |
| Avoid cycles | `cycles are refused when a project is added...`, `a stored graph with a cycle loses only the projects that reach it...`, `the checkpoint is revalidated on load` |
| Replan only invalidated branches | `only the invalidated branch is replanned...`, `a branch with no known way...`, `the observatory, end to end` (plan versions), fixtures Table 1 |
| Pause projects awaiting approval; respect autonomy | `digging and placing wait for the approval of a human...`, `an approval is for one plan...`, `the bot may decline a project...`, `survival, sleep and free time hold the pick...`, `approvals are read from a file a human writes...`, `autonomy: ...` |
| Verify function and output over eligible time | `warming, producing, broken...`, `a structure that matches its design but cannot do its job...`, `eligible time: ...`, `on the graph: blocked, warming and broken...` |
| Distinguish blocked, warming, broken | `blocked is a precondition no code can change...`, `a structurally complete farm that produces nothing is broken...`, Table 2 |
| An interrupted build | `an interrupted build resumes after a restart...`, `building is not judged on output...`, Table 3 |
| A structurally complete but unproductive farm | `the structurally complete but unproductive farm: brain/outcome is the judge...`, `a structurally complete farm that produces nothing is broken...` (runtime), `the observatory, end to end` (broken after 26 more eligible hours, then producing finishes it) |
| Stable interface for #464 | `the joint interface: ...` (exclusive claims, recovery, handoff, inspection by someone else, a fixed read model) |
| Off by default, real `pursue.js` | `off (the default): ...` (runtime and pursue), `on: a project leaf that pursue can source comes first...`, `a leaf pursue cannot source is not forced on it...`, `a project goal that is met is never recorded in goalsDone` |

## Solo construction trial (#456, solo v1)

The regular templates still use the original fixture criteria. The opt-in physical templates have distinct site labels and approval scopes. The observatory is an open-entry shelter for daytime sky observations. The mining base has a covered storage bay. Neither claims night observations, sustained ore throughput, or weatherproofing. A ten-second trial measures one successful use. Keep the long-horizon templates for their original experiments.

The picker in `plan.js` registers `project-solo` before pursue, after the survival steps. An open whimsy slot, night, dawn, hostiles, low health, low food, a selected lava bucket or too little inventory space stops it. The graph must be on, `AUTOPILOT_PROJECT_EXECUTE=on` must be set and the project must be active, unclaimed and solo. Each action checks the human permit, graph grants, identity, Overworld, template and site again. Remove the permit to stop new actions. An in-flight Mineflayer call may finish. Switch projects off to stop the entire layer.

The permit authorizes exact surface blocks, stations and storage. A survey point tells the bot where to look. Only visible, reachable, exposed blocks at or above foot level qualify. Walks disable digging and escalation. Mining, crafting, furnace transfers and placement check inventory changes. The executor spends its node's allocation and unreserved items. Other autonomous chores can still consume project stock. The bot only uses the designated dedicated furnace, including any leftover sand, coal and glass. Other contents stop the job.

A fresh cell comparison supplies per-material counts. Occupied cells stop work. Unloaded cells give no credit. After construction the bot enters the shelter. The view test checks pitch, a ray to the glass overhead and clear loaded air to the world ceiling. Storage requires one free raw iron and checks the bag decrement and chest increment on reopen. Only samples from an active inspection accrue time. A restart or a gap over two seconds breaks the interval. Inspect `bot._ap.G.projects.status().receipt` for the latest use, position, evidence and eligible milliseconds. A saved deposit is checked again on resume. A crash between a server transfer and its first checkpoint can still require reconciliation.

### Isolated bed reproduction, pending

Use the [guarded offline bed](../tools/offline/README.md) when free. This is a manual development scenario recipe. No scenario is registered with the evaluator.

1. Use a disposable localhost-only 1.21.6 flat development world, legacy seed 7, fresh isolated state, profile `solo` with hillclimber role and explicit world ID `trial456`. Set both `AUTOPILOT_PROJECTS=on` and `AUTOPILOT_PROJECT_EXECUTE=on` for that child only. Keep the ordinary survival and sleep rules. Supply a separate established home, bed, survival kit, food and usable pickaxes. Start in daylight. Keep the approved plots outside protected home areas.
2. In the bed setup prepare level solid ground at y=63, clear space above it, and an unobstructed approach from negative z. Use site [0,64,0]. The observatory occupies 5 by 6 blocks toward positive x and z, three high. Provide an adjacent solid face at [2,66,6] for the first canopy placement. Put an empty dedicated furnace at [-2,64,1]. Prepare exposed surface materials on the same flat ground, with no unsupported sand. The following setup code generates the exact permit and patch coordinates. Place the listed blocks during fixture setup and write the JSON to the isolated player state as `project-solo.json`. Reserve the patch centres as walkable survey points.

```js
const permit = { status: 'granted', project: 'observatory', world: 'trial456', player: 'solo',
  dimension: 'overworld', site: [0,64,0], furnace: [-2,64,1], sources: {}, survey: {} }
for (const [name, n, x] of [['sand',12,10], ['oak_log',4,16], ['stone',40,23], ['coal_ore',2,32]]) {
  const list = permit.sources[name] = []
  permit.survey[name] = [x,64,0]
  for (let dx = -3; dx <= 3; dx++) for (let dz = -3; dz <= 3; dz++) {
    if ((dx || dz) && dx*dx + dz*dz <= 13 && list.length < n) list.push([x+dx,64,dz])
  }
}
```

3. In the isolated bot's eval channel use `const X = bot._ap.G.projects`, then `X.begin('observatory', { physical: true, site: [0,64,0] })`. Confirm the step waits until `X.grant('observatory','build-observatory','fixture')`. Let the picker work. Restart the isolated child with the same state and world after furnace loading and again mid-roof. Check 40 cobblestone, 8 oak planks and 12 glass placed once each. An opaque block at [2,90,2] should produce a broken verdict. Remove it through the fixture and expect a clear view and at least 10000 eligible ms. Record the actual commit, seed, profile, step logs, receipt, setbacks and elapsed time.
4. For a second fresh run use project `mining-base`, a 4 by 4 plot, backing at [2,66,4], `permit.table = [-2,64,2]` with a crafting table there and `permit.storage = [1,64,2]` authorizing only that new chest. Supply one raw iron. Begin with the same physical option and grant both `build-mining-base` and `build-storage-room`. Expect 20 cobblestone, 8 installed planks, one chest crafted from another 8 planks and an ore increase of one.

### Evidence and lessons

On base 056aacf, Node 22 on Windows, the deterministic solo v1 tests use no seed, network, model calls or server. Run `node --test test/project.solo.test.js` with the checkout dependencies available. The six tests use the real picker, plan registration, graph, recipes and Prismarine raycaster. Movement, block updates, inventory, furnace timing and container transactions are simulated. Other chores are marked satisfied except when testing preemption. The focused project, forward, memory, scheduler and whimsy suites passed 143 tests with zero skipped. No bed or held-out runs were attempted. Real navigation, drops, packet timing, contention with other chores and sustained operation remain unverified.

* Before a storage transfer, checkpoint both counts. After a disconnect, retry only when neither count changed. Confirm the transfer only when both deltas match. An ambiguous transfer pauses the project.
* Count missing materials separately. A partly installed roof can use most of the glass before the first wall exists.
* Exercise real visibility geometry in a deterministic test. Adjacent walls hid corner supports in the first layout. Building the corners first fixed both designs.
* Verify the intended use after placement. A correct roof can still look straight at an obstruction.

## Original graph-only limitations (without the solo trial)

* **Never run on the isolated offline bed, a trial server or a live world.** Every number (12 glass, 24 h of grace, 0.1 sightings an hour, 8 ore items an hour) is invented for the fixtures. They show the mechanism reacts to what it
  is told and explains itself, not that it improves play. The next step is shadow mode on an isolated bed (rollout order: fixtures (done) -> shadow on a bed (not done) -> paired on/off trials (not done) -> on).
* **Only pursue consumes the graph.** It hands pursue a ready stock leaf that pursue can source (`coal`, `raw_iron`, ...). A wood trip, the smelt, the build itself and the roadmap-proven storage room are reported but do not
  steer the picker, and no code starts or executes a build, so the two worked examples cannot be finished live by this change alone. In particular **pursue has no source for sand or logs**: with no source fact the sand branch is
  `blocked` ("no known way to get sand yet"), which is the honest answer today. The planner's source facts (`STEP_FOR`, `deps.sources`) are a small table, not the world memory.
* **Reservations are bookkeeping that only the graph and pursue read.** No other step (storage, discard, stash, crafting, the mission layer's `CONSUMES`) consults `G.projects.reserved()`, so the bot can still spend
  material a project holds. Wiring that is a change to default behaviour and was left out.
* **There are no live feeds for the facility checks.** The default structure feed reads `bot._schematic.job()` when its `room` or `id` equals the node id (no observatory or mining-base design exists in `brain/schematic`).
  `deps.output` (a counter of sightings, ore stored) and `deps.facts` (glass cells, sky open, chests) have no live implementation, so a live observatory or mining base would read **unmeasured**, never producing and never broken.
  Only the mob farm, tree farm and pens (via `brain/outcome`) have real output counters.
* **Eligible time is driven by pursue's `need()`** (each pick that consults the step), capped at ten minutes a call. That undercounts when the picker does not reach pursue, never overcounts. Asleep hours count if the bot is
  online and in range (the same definition `brain/outcome` uses). Range is horizontal distance to the node's site; no dimension check.
* **Approval is a file or a call, not a conversation.** `status()` lists what awaits approval; nothing asks Walter, and there is no dashboard card (#459 owns that). The scope check is a hash of node, site and via.
* **Interruption is inferred** (a restart with a part-built structure, or ten minutes without progress). That the resumed build never places a cell twice is the builder's property (docs/SCHEMATICS.md, its own tests), not
  re-proved here.
* **One bot, one checkpoint.** `G.projects.joint` binds to this bot's file; two agents need one shared store (#464). Auto-completion does not wait for an inspection by the other player.
* **Bounds:** 48 nodes, 8 live projects, depth 8, 6 prerequisites a node, 20 history rows. No journal or trace event is written; `G.note` lines and a 40-entry `status().events` ring are the record.
* `smelt` availability is assumed (`deps.canSmelt` is undefined); no furnace is checked. The assistant role (`Smeo444`) was not considered.
* Windows only was exercised (the development machine).

## What transfers, and what does not

Transfers (also in `docs/guides/hands-off-loop-guide.md`): derive what is held from live facts instead of storing it; plan with the facts a plan rests on and re-plan only what they touch; a missing measurement is a
third state, never a pass or a fail; "built" is not "done"; permission is something a human states for one plan and it lapses when the plan moves; shared prerequisites need summed demand; a deliverable must hand a second
worker a read model that cannot change shape under it.

Minecraft-only: the items, the step ids, the sky and glass checks, Peaceful, the templates.
