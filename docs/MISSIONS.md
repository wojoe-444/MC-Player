# Persistent missions: intent above the step picker (issue #444, roadmap #439 R1)

The step picker (`brain/autopilot/goals.js`, `G.pick`) chooses again after every step, from the top of one list. That made the bot good at upkeep and bad at
finishing an iron trip: storage and lighting stand before `iron` in the list and ask to run whenever there is anything to store or any dark ground, and the
only defence was `commit.js` noticing A,B,A,B after four swaps. Missions give a long task a home: **what it is for, when it is done, where it is, what it
needs first, how much it may cost, and where to pick it up.**

Everything here is **opt-in, bounded and reversible**. With missions off, `G.pick` returns exactly what the plain picker returns (tested, including that no file is
written). Survival steps and the bot's free time are never held back, bent or scheduled over (CLAUDE.md: "do not remove or schedule over that slot").

## Files

| File | What it is |
| --- | --- |
| `brain/autopilot/mission.js` | Pure core: the mission record, predicates, nested prerequisites (`resolve`), revalidation of stored checkpoints, the atomic store, the templates. No bot, no clock, no module state. |
| `brain/autopilot/missions.js` | The runtime: the opt-in flag, loading and revalidating the checkpoint, `steer()` (the picker hook), step-end accounting, bounded exits, trace episodes. |
| `brain/autopilot/commit.js` | The A,B,A,B commitment as before, now with `snapshot`/`restore`, plus `createLedger`, the displacement budget. |
| `brain/autopilot/goals.js` | The picker is split into `pickCtx` (what is eligible now) and `plainPick` (unchanged logic); `G.pick` calls the mission layer only when it is on. `G.pickPlain` is the plain picker, always available. |
| `brain/state/autopilot-missions.json` | The checkpoint, one file per bot (the state folder is per bot) and tagged with the world. Not committed. |
| `test/autopilot.mission.test.js`, `test/autopilot.mission.picker.test.js`, `test/autopilot.commit.ledger.test.js` | The evidence (below). |

Not touched, on purpose: `skills.js`, `brain/memory`, `brain/contracts` (the schema). The trace uses only record kinds that already exist (`episode`, `decision`, `goal`,
`candidate`, `exclusion`, `selection`, `interruption`, `outcome`).

## Switching it on and off

* On: `AUTOPILOT_MISSIONS=1` in the environment, or an empty file `brain/state/missions-on` (`G.mission.optIn(true)` writes it).
* Off, and off always wins: `AUTOPILOT_MISSIONS=0`, or a file `brain/state/missions-off`. Takes effect within two seconds, no restart.
* By hand, from the eval channel (`brain/state/ap-cmd.js`): `G.mission.status()`, `G.mission.begin('iron-expedition', { target: 16 })`, `G.mission.abort('why')`.
  `abort` ends the mission at once, **without** the 30-minute rest the automatic exits have, and the plain picker plays on.
* Fail open: any error inside the mission layer returns the plain pick for that call; three in a row switch the layer off for the session
  (`G.mission.tripped`) and leave the checkpoint exactly as it was.
* Auto-start: with the flag on and no mission active, the plain picker choosing `iron` starts one `iron-expedition` (unless that kind is resting, or one finished in the
  last 10 minutes). No other kind starts by itself.

## The record

One mission = one JSON object (`mission.js` `normalize` is the schema; unknown fields are dropped, strings are cut, numbers clamped):

| Field | Meaning |
| --- | --- |
| `id`, `kind`, `title`, `motivation` | identity and the reason ("iron for the next tools and armor (16 units), then back home") |
| `bot`, `world`, `home` | whose and where. `world` comes from the world memory identity (including BOT_WORLD_ID and campaign epoch) or the hashed seed in the login packet; without one, the bed position must match |
| `done` | completion predicate, as data (below) |
| `workDone`, `latched` | the work-only predicate; once it has held, the mission is in its `return` phase for good (the bag may change later) |
| `phase` | `prepare` (a prerequisite is unmet) / `work` / `return` / `done`, derived from live facts, not trusted from the file |
| `steps`, `allies` | the routine step ids that serve it, and the ones that support it (smelting, the kit, torch crafting) and may always run |
| `reserve` | items the bag keeps while the mission works (`{ torch: 12 }`): an incidental step that would spend them is held |
| `budget`, `spent`, `deadline` | the bounds and what is used (below) |
| `parent` | the prerequisite tree: children are prerequisites of their parent |
| `resume` | `{ step, phase, pos, dim, at }`, written at every pause and step end. Advisory: the steps walk back themselves (the iron step knows its shaft); the point is checked, not obeyed |
| `ep` | the trace episode id |
| `status`, `pausedBy`, `why` | `active`/`paused`/`done`/`failed`/`abandoned`, and why |

Predicates (`validPred`): `count` (items summed, `gte`), `tier` (tool kind, `gte`), `food`, `slots`, `home` (`within`), `all`, `any`. An unknown predicate makes the whole
record untrusted. Predicates are **evaluated live**; a prerequisite is never stored as "done", so one that lapses (the torches were used) becomes the current goal again.

### The iron expedition in the gameplay plan (#446)

With `AUTOPILOT_MISSIONS=1`, the full plan registers an iron route. New missions use a `delivered` predicate and a shipment checkpoint on the root. Existing checkpoints retain their original goal. The default target remains 16, accumulated across trips. Set `AUTOPILOT_MISSIONS=0` for plain play. The retry policy has its own switch. Route failures set `G.stepWhy` and the picker still checks eligibility, cooldown and retry holds.

Each transition writes a GOAL line with mission ID, time, elapsed milliseconds, reason and position. Inspect `G.mission.status().active.trip` for the current stage and counts.

* **Prepare.** Check the normal kit, food, room and torch requirements. Without a known mine, walk home on existing ground before selecting a site. Count crafted ladders before opening a shaft.
* **Descend.** Reuse the shared shaft, including when starting below ground. Check position at the foot instead of riding back to the top after a fresh dig. During digging the automatic floor light leaves the active column free. Each observed ladder updates the registry. Only its owner resumes an interrupted dig. A visible iron vein can end the descent early.
* **Extract.** Prefer visible iron, skip the ladder support column and look for a raw iron increase over the departure inventory. An ore break alone earns nothing. Finish the immediate vein and return with a positive pickup. A partial shipment can fund the next piece of equipment.
* **Return.** The iron step can finish the climb with depleted supplies. Recheck cargo and require grounded feet off the ladder within eight blocks of the bed in 3D and at least bed height minus one. Death clears unbanked cargo. Survival, sleep and free time retain precedence.
* **Deliver.** Use the smelt skill in batches of up to six. Credit the smallest of cargo offered, reported production, raw iron consumed and ingots gained, with the home check before and after. Storage alone earns no credit. A crash between furnace consumption and observation can undercount. Inventory deltas cannot distinguish identical items picked up together.

#### Causal evidence and next experiment

These are historical development observations from `~/.mc-player-offline/runs/iron-shaft-round-trip-*`. The two December 12 manifests name **8846944**, profile `b7b67a868b2a`, 900 seconds. The implementation base is **f98788f**. These observations cannot establish paired improvement.

| Run suffix | Observed evidence | Hypothesis and test |
| --- | --- | --- |
| 20261212-011715, dev-01, seed 1082 | After repeated stone and shelter steps, iron began at Y56. The minimum sample was Y54. No shared shaft record. | The old Y>56 gate skipped both route setup paths. Check for a walk back to home level and a registered first rung. |
| 20261212-013324, dev-03, seed 1522 | The ledger shows stone dug at (8,49,3) at 1797039626357 and a torch placed there 441 ms later. The registry ends at Y50 with a failed hang at Y49. The bag still had 37 ladders. No raw iron. | Automatic lighting is a plausible competing writer. The ledger identifies the bot but cannot prove the call site. Check for torch/rung collisions and uninterrupted descent independently of ore yield. |
| 20261202-122736, -182716, -222719 | All three passes show that same torch conflict at Y49 or Y48. Later all mined four ore blocks in a side vein. In -182716 raw iron appeared at 551.9 s and was still carried at Y64 at 592.2 s. Older manifests unavailable. | A shallow branch sometimes rescued a failed descent. A deeper route may miss that vein. Compare time to first pickup, ascent and verified smelt separately. |

Reproduce the deterministic checks with `node --test test/fix-flag-custom-shaft-round-trip.test.js test/safety.survival.test.js test/autopilot.mission*.test.js test/autopilot.retry*.test.js`. The tests simulate inventory, terrain and interruptions. They cannot measure server physics, placement races or ore yield. Next pair dev-01 and dev-03 with identical profiles and limits against f98788f, missions enabled on the candidate and retry in shadow on both. Include a mid-dig interruption and insufficient wood. The held-out target and four other scenario regressions remain separate acceptance work.

#### Follow-through on #446 against main 6438e0f

I compared completed December 12 development runs using the manifest, result, steps, samples, placement ledger, registry and saved mission and retry state. All used Ozo profile `b7b67a868b2a`, missions on, retry in shadow, native randomness and a 900-second scenario. The dev-01 pair shared seed 1082 and condition key `4a639f1ea4907015`.

| Run | What happened |
| --- | --- |
| 034857, dev-01, f98788f | Passed. A torch occupied the next rung cell at Y47 about 0.49 s after the break. The first branch went south. After storage-room, a second iron step mined four ore blocks west of the shaft. First raw iron at 461 s, surface at 545 s, iron-smelt step at about 588 s. This predates the shipment receipts. The scenario pass proves return only. |
| 040408, dev-03, seed 1522, f98788f | Failed. The same collision at Y48, no pickup, then schematic-build from about 569 s. A competing torch alone does not explain the difference in yield. |
| 041920, dev-01, 8e23f29 | Failed. The retry record says `shaft stopped: could not dig y63`. Mission history ends after three consecutive failures around step-clock second 334. Only later did plain play break grass at (8,63,3), then place a torch at Y49 about 0.44 s after digging. No pickup. |
| 043434, dev-03, seed 1522, 8e23f29 | Failed. Same Y63 refusal, mission failed around step-clock second 272, later torch at Y47. First raw iron at 872 s. The samples show one raw iron at Y46, four at 890 s and six at Y45 by 900 s. No return. Same condition key as 040408. |

**Why the order matters.** The first candidate five blocks east of the bed at (3,64,3) is inside the protected home box. Production `isEstablished` rejects that floor. The older plain shaft used a forced dig. The records do not identify the cause of each individual refusal. The selector regression reproduces this conflict independently. The later torch cannot have caused the earlier mission abandonment. Check the active controller and the first failed prerequisite before attributing a failure to the last visible obstacle.

**Execution with missions enabled**

* Check the candidate floor against the same property and zone rules as the dig. A short craft records the actual ladder requirement. Compute missing logs from whole stick and ladder recipes. Yield to the existing wood job when needed, including when smelting lacks fuel. Keep normal eligibility, survival and free time.
* Reserve the column, settle after walking, and verify each rung on the registered wall. Reposition and recheck after a failed placement, up to three attempts. Resume a one-cell gap in place before digging deeper. A first-drop interruption records the entry as the starting height, never a fabricated rung. Preserve the intended depth of an interrupted extension.
* Sample a level after at most 16 blocks of initial descent, sooner for usable visible iron after ten blocks. Probe two 12-block headings when safe, rechecking the actual foot before changing direction. Two full dry branches allow the existing eight-block extension. Keep the landing and repairs on alternate faces intact. The distances are experimental tradeoffs between exposed rock and the cost of walking back.
* Stop starting new digs or branches with less than two minutes of the iron step left. This reserve is checked between actions. It cannot guarantee a wall-clock finish. A positive pickup ends the branch. Stop working the immediate vein at four observed new raw iron even if more is visible. Leave the floor under the route intact. Retry a stalled climb after a verified repair and limit each smelt to available fuel. Recheck home and inventory before crediting delivery.

**Counterfactual.** Run `node --test test/fix-flag-custom-shaft-round-trip.test.js` with the same test file in both trees. With the production modules from `6438e0f` loaded from Git, the original seven passed and all six additions failed. The candidate passed all 13. The combined case runs the production iron and smelt steps, mission state, shaft dig and tunnel loop with simulated blocks, registry storage, controls, navigation, climb and inventory. Other cases isolate site selection, the first drop, fuel loss, an interrupted climb with a foreign light and a false repair, and two dry branches followed by ore during extension. No new server trial or paid call was made for this change. The sample cannot establish repeatability, in-game timing, physical placement reliability, or the held-out acceptance target.

### Base template and earlier checkpoints

```
iron-expedition  done: 16 iron units in the bag AND within 24 blocks of the bed     steps: iron     reserve: 12 torches
 |- tools        a stone pickaxe            steps: stone-tools
 |   `- cobble       3 cobblestone          steps: stone
 |       `- wood-pick    a wooden pickaxe   steps: wooden-tools, wood
 |- torch-stock  12 torches                 steps: torches
 |- food-stock   food in the bag            steps: food, hunt-memory, fish
 `- bag-room     7 free slots               steps: storage, stash, discard
```

These are the iron step's own conditions in `plan.js`, so "the step refuses to run" becomes a goal with steps of its own instead of an unexplained idle. Current goal =
the deepest unmet prerequisite, depth first, in order; the root itself once every prerequisite holds.

## How the picker uses it (`missions.js steer`)

`G.pick` first computes the plain pick. Then, only with missions on and one active:

1. **Survival steps** (`eat`, `take-cover`, `recover`, `night-home`, `rebed`, `shelter`, `wear`, `shield`, plus the brief's survival set, `move-home`) run as picked.
   The mission pauses (`pausedBy: survival`), writes a resumable `interruption` and counts it (at most one per minute; over the budget the mission ends and survival
   still ran every time).
2. **Free time** (`whimsy`, or any step the dawn brief brought forward) runs as picked. Not counted against the mission, no interruption count.
3. **Night and dawn** (the agreed sleep): if none of the mission's own steps may run, the mission pauses (`pausedBy: sleep`), nothing is held, the plain pick runs, and the
   hours asleep are not charged to the budget.
4. **The mission's own work or its allies** run as picked.
5. **An incidental step has won the pick** (anything else: storage, lighting, tidying, the mob farm build ...):
   * it spends the **reserve** (`mission.js CONSUMES`): refused, even on its first turn;
   * otherwise `createLedger.consider`: **one turn per step per 20 minutes and four turns an hour in all**. A turn is granted, counted (`spent.displaced`), the mission
     pauses (`pausedBy: displaced`) and resumes at the next pick;
   * a refused step is replaced by the mission's own step, or, while that step is cooling down for under 45 s, by a short synthetic `mission-hold` (the bot waits at the
     mine instead of walking to the lights), or, on the way home, by a synthetic `mission-home` (up the shaft, then to the bed), or the rest of the list without the
     refused steps.
6. **Return phase**: once the iron is in the bag, the `iron` step is excluded from every pick, so the bot comes home (allies such as smelting still run). The mission
   ends when the whole predicate holds, with `verified: checked` read from the bag and the bed.

Nothing in `skills.js` or the steps' own `need()` is changed; the mission only chooses among what the picker already considers eligible (plus the two synthetic steps).

## Bounds and exits (nothing runs forever)

| Bound | Default (root) | What happens |
| --- | --- | --- |
| Active time | 3 h (paused time is not counted) | `abandoned`, rests 30 min |
| Runs of serving steps | 60 | same |
| Wall-clock deadline | 6 h from the start | same |
| Interruptions (survival, restarts) | 12 | same |
| Failures in a row, per leaf | 3 | `failed` "impossible for now" (a prerequisite: the whole expedition is `abandoned`, naming it) |
| Runs without progress, per leaf | 6 (the first empty run counts) | same |
| Deaths on the mission | 2 | `abandoned` |
| Incidental turns | 1 per step per 20 min, 4 per hour | refused steps wait; nothing is starved for ever because the budget above ends the mission |

An exit moves the tree to `history` (20 kept), closes the trace episode, writes `backoff[kind]` (30 minutes; none after a hand `abort`) and gives the picker back, unchanged.
After an exit the plain picker may send the bot to the mine again (the iron step still wants to run); only a new *mission* is held back.

## Persistence and revalidation

The checkpoint is written (atomic temp-file rename, throttled to 30 s except at phase changes, pauses, failed steps, charged shipment steps, interruptions and exits) with the missions, the
history, the backoff table, the displacement ledger (so a restart does not hand every incidental step a fresh turn) and the A,B,A,B commitment.

On the first pick after a start or reload, `revalidate` checks every stored mission against the live bot. Each rule is tested:

| Finding | Result |
| --- | --- |
| unknown predicate, bad id, bad status, wrong types | that record is dropped (`invalid record`), the others stay |
| another bot, another world (or, with no world id, the bed moved), past the deadline, stale (12 h), budget spent, 2 deaths | discarded, with the reason, into `history` |
| child without a parent, cycles, depth > 4, two roots | discarded (the newest root wins) |
| resume point for a step that no longer exists, a death since the checkpoint, another dimension, > 400 blocks away | the resume point is dropped; the mission stays |
| reserve short (torches gone) | reported (`rewound`); the prerequisites re-open because they are read from the bag |
| the completion predicate already holds | completed, not resumed |
| corrupt file | renamed to `.corrupt` (one file, replaced each time), start clean |
| file written by newer code (`v` larger) | read-only: no mission starts, the file is never overwritten |
| a failing disk | `save()` returns false, play goes on; a crash between the temp write and the rename leaves the last good file |

A restart counts as one interruption of the mission. The mission resumes when the picker next serves it; the trace (below) links the new leg to the lost one.

## The trace (#441, #458)

* one **episode** per mission (`episode` start/end, name `iron-expedition`; it survives a restart with the trace's own state);
* a **chain per leg** (`observation` source `mission`, `decision` by `mission`, action `mission:iron-expedition`): closed by `interruption` (`preempt` for survival and
  free time, `death`, ...) with `resumable: true`, so the trace recorder's own restart detection and "this decision resumes that chain" logic work unchanged;
* **alternatives** whenever a pick was refused: `candidate` c1 (what the picker wanted) and c2 (what the mission chose), an `exclusion` with the rule (`step-window`,
  `hourly-cap`, `reserve`) and a `selection` with basis `mission-<rule>` (at most one per step and rule per 30 s). No `forecast` is written: there is no honest probability to put there;
* the mission's end is an `outcome` `success`/`verified: checked` (evidence read from the world) or `failure`.

`tools/journal.js trace <ep>` rebuilds an expedition from these. A recorder that is missing or throws changes nothing (tested).

## Evidence

Run: `node scripts/run-tests.js autopilot.mission autopilot.commit` (about 3 seconds). Deterministic: a fake clock, a plain-object world, the real `goals.js`/`commit.js`/
`missions.js` and a stand-in step list with the real ids and the real order problem. No server, no bot, no live state, no network.

| Acceptance criterion (#444) | Tests |
| --- | --- |
| Resume after restart, agreed sleep or survival interruption; revalidate stale checkpoints, discard invalid ones safely | `a restart resumes the mission ...` (trace links the legs), `revalidation on restart ...` (death, reserve), `stale, foreign and corrupt checkpoints ...`, `the agreed sleep ...`, `dawn counts as the agreed sleep too`, `survival is never held back ...`, `a predicate that already holds ...`; core: `revalidate ...` x4, `store ...` x5 |
| Incidental storage and lighting cannot repeatedly displace an expedition; urgent preemption and free time preserved | `incidental storage and lighting cannot repeatedly displace an expedition` (plain picker: iron 0 runs, stash 10+; with the mission: iron 5+, each incidental at most 2 in 40 minutes), `a step that would spend the reserved torches ...`, `the iron step cooling ... holds the bot`, `the displacement turns survive in the checkpoint`, `too many survival interruptions ...`, `free time is protected ...`; ledger: `autopilot.commit.ledger.test.js` |
| Nested prerequisites and a bounded exit for impossible goals; revert to the current picker | `nested prerequisites run in order, the expedition completes with the iron home`, `an impossible goal ends the mission after three failures ...`, `runs that find nothing ...`, `a prerequisite that cannot be met ...`, `time, run and wall-clock budgets ...`, `reverting to the current picker ...`, `without the opt-in nothing changes`, `the way home from the mine goes up the shaft first ...`; trace: `the trace tells the story ...`, `with no trace recorder loaded ...` |

## What is not proven (read before closing #444)

* **Never run against a live bot or a trial server.** Every test uses a fake world; the opt-in flag is off by default and nothing here was switched on anywhere. The next step is
  an isolated offline-bed trial (#440) with the flag on, comparing iron round trips with and without it on paired seeds (#442's verdicts).
* The stand-in step list reproduces the live ordering problem (stash and discard before iron, storage after), not the live `need()` conditions in full. Real runs may find a
  precondition of the iron step that is not in the prerequisite tree (the step's `spareTools`, `farMine` and daylight conditions are not modelled; a step that stays unmet for such a
  reason falls through to the re-pick path and, if it never runs, ends the mission by the no-progress bound after six empty runs).
* `goals.js` sets a step's cooldown to **1 second** after a success, so the "step cooling" hold is usually ~1 s; the longer holds happen after failures (15 s and up). This was
  found while testing and is left as it is.
* The iron step can still send the bot out again right after the mission ends well (the plain picker's iron need holds until 32 units); only a new *mission* waits 10 minutes.
* The idle fallback in `G.step` (light the home ground, walk home) is the plain code: it runs when the picker returns nothing. In the return phase the mission offers
  `mission-home` first, so the fallback no longer lights ground mid-return; in other phases a `null` pick still reaches it.
* Without an explicit or level identity, the fallback is the hashed seed from the login packet when the server sends one, otherwise the bed position. If neither differs between two worlds, a checkpoint could be
  resumed in the wrong one; revalidation's predicate and reserve checks still re-open anything the bag cannot support.
* Only the `iron-expedition` template exists. Other kinds need a template, its prerequisite tree and a CONSUMES entry for the steps that spend its reserve.
* The `resume` point is advisory. It is validated and recorded, and drives a dropped-resume report, but the walk back is done by the steps, not by the mission.
* The assistant role (`Smeo444`) has no `iron` step, so auto-start never fires there; nothing in this change was run for that role.

## Integration notes for the next issues

* **#445 (stop repeating failed actions)**: done in `docs/RETRY.md` (`brain/autopilot/retry.js`, `retries.js`, opt-in `AUTOPILOT_RETRY`). `spent.fails`/`failsTotal` and `backoff` are still per mission; the step-level `G.fails`/`G.cool` are untouched and still decide a step's own retry timing.
  Two small changes here: `steer` ends a mission whose current step(s) the retry policy has held for 10 minutes (`stalled`, naming the step and the reason), and a `retry-explore` for the mission's own held step counts as the mission's work.
* **#446 (the iron expedition from preparation through verified return)**: the template, the phases and `mission-home` are the skeleton; the verified return is the `home` predicate
  plus the `checked` outcome. Add the smelt/kit steps as phases there rather than as allies if they must be part of "done".
* **#443 (skills with prerequisites and predictions)**: `mission.js` predicates are the same idea one level up. When skills carry `requires`/`verifies`, the templates can read them
  instead of the hard-coded `steps` lists. `skills.js` is not modified here.
* **#456 / #460 (long-term ambitions as project dependencies)**: done for #456 in `docs/PROJECTS.md` (`brain/autopilot/project.js`, opt-in `AUTOPILOT_PROJECTS`). The graph is its own layer above `pursue.js`, `brain/roadmap` and `brain/outcome`; it does not use the mission tree or `TEMPLATES`, and the two layers are independent. #460 (benchmarking) is still open.
* **Dashboard / status (#459)**: `bot._ap.G.mission.status()` returns the active mission (phase, pause reason, spent and budget, prerequisites), the last five history rows, the backoff table, the ledger counts and the last revalidation report. `brain/autopilot/index.js` `status()` is not changed here.
* **Hot reload**: `ap.reload()` re-reads `goals.js`, which re-reads `mission.js` and `missions.js` itself (`index.js`'s `FILES` list is not touched). A reload keeps the same pid, so it is
  not counted as a restart; the in-memory ledger and leg are rebuilt from the checkpoint.

## What transfers to other projects, and what does not

Transfers (also in `docs/guides/hands-off-loop-guide.md`, rows added under "What went wrong" and rule 17):
* give a long task a stored purpose, a done-test as data, a phase, a budget, a deadline and a resume point, so the arbiter can ask "does this serve it?";
* interrupters get a **turn budget**, not a veto (per item per window plus a global cap), and urgent work and the actor's own time bypass the arbiter entirely;
* a checkpoint is a hypothesis: revalidate against live facts, discard with a reason, quarantine corruption, never overwrite newer-schema data, derive "what is left" from live predicates;
* every bound has an exit that returns to the old behaviour, plus a rest period so the same failed goal is not restarted at once; fail open on errors;
* a progress bound must measure what the current phase increases (the work predicate, not the whole one), or healthy work looks like regress.

Minecraft-only: the step ids, the iron-step conditions, `CONSUMES`, torches as the reserve, the 20-minute window sized to a mining trip, the night/dawn rule.
