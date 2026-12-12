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

The permit authorizes exact surface blocks, stations and storage. A survey point tells the bot where to look. Only visible, reachable, exposed blocks at or above foot level qualify. The executor checks the shortage again after equipping. Walks disable digging and escalation. Mining, crafting, furnace transfers and placement check inventory changes. The executor spends its node's allocation and unreserved items. The bot only uses the designated dedicated furnace, including any leftover sand, coal and glass. Other contents stop the job.

While this player's physical solo project is live with both switches on, a missed turn, revoked permit or cooldown leaves its supplies protected. The picker and registered steps defer general mining, workstation retrieval, chest searches and competing builders. Ordinary skills check recipe inputs, fuel, deposits and placements against the blocks still missing. The calculation includes unprocessed logs, sand and coal, credits a carried chest for eight planks and keeps one ore for the storage check. An unloaded site keeps the full estimate. Eating, sleeping, walk-only free time and independent jobs such as berry picking remain available. In an isolated project trial the restrictions last until shutdown, even if the checkpoint cannot load or the project finishes. Outside that trial, finishing or cancelling releases the restriction. This policy covers the routine scheduler and its skills. It does not govern independent reflexes or arbitrary Mineflayer calls.

For the [failed field trials](OFFLINE-PROJECT-456-FIELD-TRIALS.md), run `node --test test/project.solo.test.js test/offline.project-trial.test.js` to exercise simulated regressions and the unchanged judge controls. The restart test gives the replacement a falsely complete checkpoint, interrupts the build again with a blocked wall, then removes the simulated obstruction and verifies the chest and deposit. The observatory control permits a stick craft only after adding two spare planks. These simulations do not establish a passing server run.

A fresh cell comparison supplies per-material counts. Occupied cells stop work. Unloaded cells give no credit. After construction the bot enters the shelter. The view test checks pitch, a ray to the glass overhead and clear loaded air to the world ceiling. Storage requires one free raw iron and checks the bag decrement and chest increment on reopen. Only samples from an active inspection accrue time. A restart or a gap over two seconds breaks the interval. Inspect `bot._ap.G.projects.status().receipt` for the latest use, position, evidence and eligible milliseconds. A saved deposit is checked again on resume. A crash between a server transfer and its first checkpoint can still require reconciliation.

### Guarded development runs for #456 and #460

From a clean committed checkout with the [offline bed](../tools/offline/README.md) already set up, close the client and wait for the bed to be free. On a worktree without installed dependencies, point the bed at the borrowed modules. Each command runs **one** disposable trial.

```powershell
$env:MC_OFFLINE_MODULES = 'C:/Users/walte/Downloads/MC-Player/node_modules'
$env:MC_OFFLINE_VENDOR_MODULES = 'C:/Users/walte/Downloads/MC-Player/vendor/node_modules'
node tools/offline/bed.js project observatory stocked
node tools/offline/bed.js project mining-base restart
node tools/offline/bed.js project observatory shortage
node tools/offline/bed.js project mining-base detour
```

Either project accepts any one control. Omitting the control selects `stocked`. No project is in a default, scheduled, comparison, campaign or held-out suite. This command takes no flags. It uses the shared lock, preflight, loopback server, periodic live-game guard, pinned HEAD archive and fresh run folder. Exit 0 means pass, 1 means gameplay failure and 2 means unavailable, aborted or invalid. Reruns do not use the result cache.

* The 15-minute clock starts after staging. Legacy flat seed 7, bot random seed 7, clear fixed noon, no mob spawning. The normal survival, sleep, cooldown and free-time checks remain. The Ozo offline account uses an isolated hillclimber profile named `solo`. Model planning, model briefs and proposals are off. The declared spend ceiling is $0. The developer focus offers the approved step through the real picker's focus logic. This measures a chosen project, not spontaneous selection.
* An established lit shelter at the west end keeps the shelter job from consuming the exact kit. The observatory starts with 40 cobblestone, two logs, 12 sand and two coal for a dedicated furnace. Its 60 placements include 12 glass and eight planks. The mining base starts with 20 cobblestone, four logs and one raw iron. A dedicated table serves the chest recipe. Of 16 crafted planks, eight are installed and eight go into the one chest, for 29 placements total.
* `shortage` removes all logs from the kit and permits just the required exposed logs at the survey patch. `detour` blocks the straight route after movement begins, with space around both ends. The judge requires a subsequent crossing and the intact barrier. `restart` asks the supervisor to restart the child once after the first roof block is present and before a corner wall is built. The world, account and state survive. The judge requires new supervisor and brain PIDs, subsequent samples and completion. A missed intervention cannot pass.
* The runner creates the graph and scoped approvals through the normal template and graph library, tied to a fresh offline identity and exact plot. No eval command, answer key, future intervention or score goes to the bot. The kit, plot, backing, stations, home and patch are checked before play. The server save supplies the exact shell, required air cells, sky column or single stored ore. Server stats check crafting, placement quantities and mining. A step log and matching completion receipt with at least ten eligible seconds are required. Independent 750 ms samples must span at least eight seconds inside with the ore present or the player looking up through the glass. This allows for sampling at both ends. Gaps over two seconds break the observed interval. Changing the bot process resets the measured duration. Restart trials count only the replacement bot. Death, high-severity flags or unexpected mining fail the run. These checks do not detect every possible rule breach.

The command prints the result path. Keep the manifest, result (including setup, intervention, lifecycle, use times and checks), samples, steps, decisions, flags and logs together. Commit, fixture hash, version, effective profile, seeds, dependencies and budget identify the run. The result also carries `project.field`, a bounded, redacted explanation collected before cleanup. It covers the block actually in each wrong cell, protected locations, item deficits, the step running during unapproved mining, lifecycle and use evidence. Each answer names its basis, and the summary never affects scoring ([field diagnostics](OFFLINE-PROJECT-456-FIELD-DIAGNOSTICS.md)). Development controls are not a matched strategy comparison. No server, held-out, confidence, cost-per-success or model improvement result is established here.

### Evidence and lessons

Guarded trial development on 6438e0f with Node 22.23.5 on Windows adds two full picker simulations with the staged profile, kit, timber shortage, competing jobs and reload. The runner integration tests substitute RCON, process handles and saves. They exercise setup, intervention, cleanup and negative scoring controls. Run `node --test test/project.solo.test.js test/offline.project-trial.test.js`. No server was started for these tests. Real movement, packet timing, saved statistics and guard behavior during a Minecraft run still need a free bed.

On base 056aacf, Node 22 on Windows, the deterministic solo v1 tests use no seed, network, model calls or server. Run `node --test test/project.solo.test.js` with the checkout dependencies available. The six tests use the real picker, plan registration, graph, recipes and Prismarine raycaster. Movement, block updates, inventory, furnace timing and container transactions are simulated. Other chores are marked satisfied except when testing preemption. The focused project, forward, memory, scheduler and whimsy suites passed 143 tests with zero skipped. No bed or held-out runs were attempted. Real navigation, drops, packet timing, contention with other chores and sustained operation remain unverified.

* Before a storage transfer, checkpoint both counts. After a disconnect, retry only when neither count changed. Confirm the transfer only when both deltas match. An ambiguous transfer pauses the project.
* Count missing materials separately. A partly installed roof can use most of the glass before the first wall exists.
* Exercise real visibility geometry in a deterministic test. Adjacent walls hid corner supports in the first layout. Building the corners first fixed both designs.
* Verify the intended use after placement. A correct roof can still look straight at an obstruction.

## Comparing solo decisions (#460, development only)

After authorization and with the bed free, run `node tools/offline/bed.js project-compare` from a clean committed checkout with the same module paths as the solo command. Allow up to 18 times 15 minutes plus setup. There are no arguments, paid calls, acceptance worlds or scheduled runs. The command holds the ordinary lock, repeats preflight before each fresh disposable run and stops on infrastructure failure, a guard stop or excess spend. Normal play and the single-project command leave the comparison disabled.

The printed directory contains `plan.json` before play and `report.json` after each run. Keep both and the referenced run directories. The design rotates arm order over both solo v1 projects and shortage, detour and restart. Each triple shares HEAD, dependency and fixture fingerprints, seed 7 for the legacy flat world and bot, effective profile, scoped permit, time limit, observation stops and scoring. Only `OFFLINE_PROJECT_ARM` varies. The judge stays outside the staged bot and still uses server evidence from #504. The extra trace cannot award a pass.

* Deterministic takes the first eligible alternative. Prediction minimizes estimated walking time via each alternative to the target, using the forward model's straight-line fallback. This is a two-leg estimate without learned route evidence. The experiment does not enable ore planning.
* The model arm starts from that prediction. An isolated instance of the production event proposal service asks for one named destination among at most four, then yields to the scheduler. The fake selects the last option. On the next decision, stale, late, invalid, duplicate and unavailable answers fall back to prediction. No answer can introduce coordinates or authorize work. Normal visibility, placement, permission, survival and free-time checks still apply.
* Choices affect visible approved logs, supported canopy cells and lateral waypoints at a visible obstruction on the eastbound approach. The navigator handles the remaining crossing. The shared observation stops change the experimental baseline relative to the older solo command. Real pathfinding and the timing of encountering the barrier remain unverified.
* Real spend ceiling is USD 0. Each model run reserves 10,000 simulated microdollars before each of up to 12 requests with a 1,500 ms timeout. The append-only decision log survives restarts. Declines, failures and timeouts retain their reservations. The six model runs together reserve at most 720,000 simulated microdollars. Dispatch counts and reservations are separate.

The report lists checks that failed, observed rule failures, flags, elapsed seconds, decisions, prediction overrides, fallback fractions, median and p95 local decision, scheduler wait and provider times, completion and cost per success. No successes means undefined cost per success. Missing cost evidence also yields null. A missing decision after restart, a missed choice or a mismatched manifest prevents a complete report. Scored failures stay in the assigned group. Only triples with three independently scored outcomes enter the paired differences. Bounds use Hoeffding on differences in [-1,1] with a Bonferroni adjustment for two comparisons against deterministic play at 95% family coverage under independent sampling. The six fixed controls are correlated development examples. Their bounds are descriptive and cannot establish generalization.

On base 3164c8d with Node 22.23.5 on Windows, the project, offline project, forward and pilot proposal suites passed 151 tests with no skips. For focused reproduction run `node --test test/project.solo.test.js test/offline.project-trial.test.js test/offline.project-comparison.test.js`. Eighteen picker simulations checked actual dig, movement or post-reload placement targets and completed both builds. Movement, process reload and world updates were simulated. Synthetic results exercised the report. No Minecraft server, credentials, held-out data or paid inference were used.

**No default change.** The development reporter always refuses promotion. Before an acceptance run, separately authorize and implement a sealed, independently sampled set of unseen projects, freeze the sample size, contrasts, model version, prices and hard provider-side and suite spending caps, and adapt the guarded runner to that set. Require independently reconciled billing including failed requests, complete matched evidence, verified intervention exposure and no rule violations. Publish all planned slots and confidence limits including failures and omissions. Require a positive lower bound for completion gain within budget before considering a default change. The development command cannot perform that acceptance run.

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
