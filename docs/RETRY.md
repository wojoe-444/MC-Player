# Stop repeating failed actions until something relevant changes (issue #445, roadmap #439 R1)

The step picker (`brain/autopilot/goals.js`) chooses again after every step from the top of one list, and the only memory of a failure was a per-step cooldown that grows
(`G.fails`/`G.cool`) plus two blunt detectors: four identical picks with the bag unchanged (`G.step`, 15 min park) and A,B,A,B (`commit.js`). Nothing knew **why** a step failed, whether
the cause had changed, or that three different steps could be re-arming each other (A,B,C,A,B,C). A step the world had already said "no" to was tried again every few minutes, and a
mission whose step was refused spent its budget idling.

The retry policy gives a failure a **reason and a fingerprint**, holds the step while neither has changed, and reopens it the moment something it depends on does. It is
**opt-in, bounded and reversible**; with it off, `G.pick` and `G.step` are exactly what they were (tested, including that no file is written). Survival steps and the bot's free time are
never held, bent or scheduled over (CLAUDE.md: "do not remove or schedule over that slot").

## Files

| File | What it is |
| --- | --- |
| `brain/autopilot/retry.js` | Pure core: `classify` (what an attempt was), `changed` (has anything it depends on changed), the hold, the cycle detector, the checkpoint (`snapshot`/`restore`). No bot, no clock of its own, no files. |
| `brain/autopilot/retries.js` | The runtime: the mode switch, reading the world (bag, tools, position, dimension, a terrain sample), collecting the skill contract's results for a step, the picker hooks, the checkpoint file, the trace. |
| `brain/autopilot/goals.js` | `eligible()` asks `G.retry.blocks(id)`; `plainPick` offers the two distinct approaches (`retryAdjust`); `G.step` calls `begin`/`stepEnded`. |
| `brain/autopilot/missions.js` | A mission whose current step(s) are all held ends after 10 minutes naming the step and the reason (`stalled`); `retry-explore` for a mission's own step is the mission's work, not an incidental turn. |
| `brain/state/autopilot-retry.json` | The checkpoint, per bot, tagged with the bot and the world identity (the same one missions use). Not committed. |
| `test/autopilot.retry.test.js`, `test/autopilot.retry.picker.test.js`, `test/autopilot.retry.helpers.js` | The evidence (below). |

Not touched, on purpose: `brain/skillcontract/`, `skills.js`, `brain/memory`, `brain/contracts`, the offline runner, the routine steps themselves. The runtime only **reads**
`S.contract.history()` (the results #443 already keeps) and writes only trace record kinds that already exist.

## Switching it on and off

* `AUTOPILOT_RETRY=on` (or `1`), or an empty file `brain/state/retry-on`: holds steps. `AUTOPILOT_RETRY=shadow` or `retry-shadow`: **records and traces what it would hold, changes nothing**
  (the way to collect evidence on the offline bed before turning it on). Default: `off`, which reads nothing, writes nothing and holds nothing.
* Off always wins: `AUTOPILOT_RETRY=0|off`, or a file `brain/state/retry-off`. Takes effect within two seconds, no restart.
* By hand (eval channel): `G.retry.status()` (what is held, why, until when, reopen counts, counters), `G.retry.setMode('on'|'shadow'|'off')`, `G.retry.release('iron')` (drop one hold) or `G.retry.release()` (all).
* Fail open: an error inside the policy returns the plain answer for that call; three in a row switch it off for the session (`G.retry.tripped`).

## What an attempt is (`classify`)

The runtime reads the state before a step (`begin`) and after it (`stepEnded`), plus every skill contract result stamped during the step. The contract's own words are the first source;
the step's `G.stepWhy` text is the fallback for steps with no contract reading (`no log in sight` = no target).

| Class | What it was | Free retries at an unchanged state | Hold lasts |
| --- | --- | --- | --- |
| `unavailable` | The contract refused before any work, or the precondition no longer held afterwards: `missing-tool`, `missing-ingredient`, `no-station`, `no-fuel`, `no-target`, `unreachable`, `no-room`, `forbidden`, `bad-args`. Reading the world again gives the same answer. | 0 | 15 min (a rule, `forbidden`: 60 min) |
| `no-effect` | It ran and the world shows nothing (`cause: no-effect`), or it reported success the world does not show (`false-success`, or an `ok` the contract contradicts and no gain in the bag). | 1 | 10 min |
| `soft` | A time box or an error. Bad luck or a bug, not the world. | 2 | 5 min |
| `cycle` | Several steps keep re-arming each other with nothing gained (below). | 0 | 15 min |
| `partial` / `ok` | Something came into the bag, a tool tier rose, or room opened up (or the step succeeded): the hold and the history of that step are dropped. After six partial runs in a row without finishing, the next one counts as `no-effect` ("slow"). | - | - |
| `transient` | An abort (a survival step, the scheduler, the watchdog, a restart) or a cancelled skill. **Never counted, never starts a hold, never clears one.** | - | - |

"An unchanged retry" is a failure of the same class and code, **started from the state the last failure ended in** (position, bag, tools, terrain within 3 blocks). A retry that
starts somewhere else, or after the relevant bag changed, is a new episode and gets its fresh free retries.

## What reopens a hold (`changed`)

A hold lists what it depends on, from the failure's code. The first matching change reopens it at once; so does the clock.

| Depends on | Reopens when | Used by |
| --- | --- | --- |
| `inv` | an item the failure **named** is gained (`need`, `missing`, `recover.item`, matched by family: any pickaxe for a tool, any planks, any log), a tool tier rose, `no-room` and 2+ slots opened, or (before escalation, for failures that named nothing) a **new kind** of item entered the bag. Junk (cobblestone, dirt, gravel ...) and spent torches do not count. | missing-tool, -ingredient, no-fuel, no-room, bad-args, no-station |
| `route` | the bot is 16+ blocks away horizontally, or 8+ vertically, from where the failure ended | no-target, unreachable, no-station, no-effect, soft |
| `terrain` | a sample of visible blocks in the 5x5x3 area around the bot differs from the one taken at the failure, when the bot is back within 3 blocks of it | no-target, unreachable, no-effect, soft |
| dimension | always, except for a rule | all |
| time | the hold's limit passes (one retry at the unchanged state) | all, including a rule |

A `cycle` hold depends on `inv` only: the cycle includes the walking.

## Bounded retries (nothing starves, nothing runs for ever)

* **Per step, not global.** A hold is on one step id. Everything else is picked exactly as before; the tests count unrelated steps with and without the policy.
* **Time limits grow once and stop**: 1x, 2x, 3x the class limit (reopens 0, 1, 2+), never past 60 minutes.
* **Escalation**: after 4 reopens, or 6 failing episodes (the step failed in six different places), the hold is escalated: 45 minutes. A dimension change (except for a rule), a named gain, a tier upgrade, or two free slots for a room shortage can still reopen it. A new item of unspecified use cannot. Neither walking nor an incidental change to the terrain hash buys another attempt.
* The shared [timber matcher](../brain/autopilot/timber.js) covers 1.21.6 logs and wood, crimson and warped stems and hyphae, and their stripped forms. Crop, mushroom and big dripleaf stems supply no timber signal. Only mushroom stem also exists as an item among these exclusions. New wood species need a matcher update. These are offline registry and fake-world checks. Visibility alone does not establish reachability or suitability as fuel.
* On `wood` and `wood-stock`, timber or plank gains and crossing from at most one free slot to two reopen a hold on the next observation, except for a prohibition. The picker still applies cooldowns and eligibility. After escalation, changing failure labels preserves the history. Checkpoints retain the last two failed probe times and up to 24 visible trunk columns per step. A different eligible column can prompt an early attempt if fewer than two escalated probes failed in the past hour. Two close failures can extend the 45-minute clock to 60 minutes. At 24 columns the policy waits for stronger evidence or the clock. A sighting without coordinates retains the one-shot fallback.
* The existing 5 ? 3 ? 5 sample supplies visible logs. Reach, harvestability, free slots, bans, work zone, no-dig and known builds filter candidates. The last chop supplies farm permission, so observations never search for beds or inspect the farm. The actual step checks permissions again. A failed view can include multiple columns, including a tree the action never reached. See [observed recovery times and limitations](experiments/retry-445-wood.md).
* The [paired experiment](experiments/retry-445.md) measured the repair at #511. Its results predate this matcher. The current challenge fingerprint includes the matcher. The comparison harness restores the original skills file and fingerprint file list in its temporary control and verifies the recorded 5386a8e fingerprint before replay.
* Expiry allows a probe. If the same failure persists, irrelevant inventory changes leave it in the same episode even beyond two hours. A sighting alone cannot reset escalation. Outside the two wood steps a different failure can start a fresh episode after that window. Stronger evidence such as a real timber gain can also start one. Success clears the hold.
* **Cycles** (`A>B>C>A>B>C`, up to 6 steps): the same step sequence twice within an hour, the bag identical at each corresponding point, and a failure in each pass. The failing members are held with the
  sequence in the reason. A cycle of steps that all report `ok` is **not** declared (the plain loop detector and the mission budgets still apply; see limits).
* **Distinct approaches** (`retryAdjust` in `goals.js`), once per hold, before it just waits, and never over a survival step or free time:
  1. *Prerequisite promotion*: the failure's recovery option names what is missing (`recover: { kind: 'craft', item: 'stone_pickaxe' }`); the steps that supply it (`wooden-tools`/`wood`, `stone-tools`/`stone`, `storage`/`discard`/`stash` for room, `coal`, `furnace`, `torches`, `tool-kit`)
     are picked ahead of incidental work **if their own `need()` holds**. A prerequisite that is itself failing is held by the same rules.
  2. *Explore*: for failures that depend on place, one synthetic step `retry-explore` walks somewhere new (`G.explore(32)`, which already surfaces first, stays inside the leash and refuses at night); at most 3 an hour in all.
* **If every step is held** the picker returns nothing and the plain idle path runs (home, lights). Holds are not a reason to stand still, and they expire.
* **A committed step that is held** releases the step `commit.js` was holding back for it. The "wait at the mine for iron" idle rule does not apply to a held `iron`.

## Missions

`G.pick` still computes the plain pick first (now with holds applied inside `eligible`). The mission layer gains two rules:

* **`stalled`**: when every step of the mission's current goal is held (and none is eligible), the mission keeps its place for 10 minutes, then ends `failed` ("impossible for now: its step iron is held: <reason>") or, for a prerequisite,
  `abandoned` naming it, with the usual 30-minute rest. Before this, a step that was refused for good produced no runs, so the run/failure/no-progress budgets never fired and the mission idled to its 3-hour budget.
* **`retry-explore` for a mission's own held step** passes as the mission's work (not an incidental turn against the ledger). For any other held step it is incidental like any other pick.

Survival and free time are decided before either rule, exactly as in #444.

## Persistence

`brain/state/autopilot-retry.json` (atomic temp-file rename, throttled to 20 s except when a hold starts or a cycle is found, and on dispose). Loaded once, lazily, on the first use with the mode on. A checkpoint is a hypothesis:

| Finding | Result |
| --- | --- |
| another bot, another world, another version | discarded, reported in `status().lastLoad` |
| a record with a bad id, class, numbers, or a hold over an hour out | that record is dropped, the rest stay |
| a hold that expired while the bot was away | eligible immediately. Keep non-stale escalated history for the probe and discard ordinary expired records |
| malformed JSON | attempt to rename to `.corrupt`, start clean |
| missing file | start clean after a second read |
| other read error | report `lastLoad.readError`, run in memory and leave the unread checkpoint untouched for the session |
| write or rename error | report the failure and keep the state dirty for the next save |
| a restart | holds persist; they reopen on any relevant change (a death resets the bag, and whatever it gains afterwards that a hold named, or a new kind before escalation, reopens it) |

The runtime retries a checkpoint operation once immediately on EBUSY, EACCES, EPERM, EINTR or ENOENT. A persistent failure can still lose the restart bound. [Fault injection and replay limits](experiments/retry-445-replay.md) explain which errors invalidate a simulated campaign.

## The trace

A hold writes one short chain through `bot._runInfo.trace` (only existing record kinds): `observation` (source `retry`), `decision` (by `retry`, action `retry:<step>`), the goal "do not repeat <step> unchanged", candidates c1 (the step the picker wanted)
and c2 (`wait-for-change`), an `exclusion` of c1 with the rule (`unavailable`, `unchanged-retry`, `cycle`, `shadow`) and the reason, a `selection` with basis `retry-<rule>`, and an `outcome` (`failure`, `verified: self`: the world was read, but the act is the policy's own).
At most 4 chains a minute and one per step per minute. A missing recorder changes nothing (tested).

## Evidence

Run: `node scripts/run-tests.js autopilot.retry` (about 3 seconds). Deterministic: a fake clock, a plain-object world, the real `goals.js`, `commit.js`, `missions.js`, `retries.js`, and a stand-in step list with the real ids. No server, no bot, no live state, no network.
(In a worktree without `node_modules`, set `NODE_PATH` to a checkout that has it: `goals.js` loads `skills.js`, which needs `vec3`.)

| Acceptance criterion (#445) | Tests |
| --- | --- |
| Detect unchanged retries; try a distinct approach or suspend with a reason | core: `a rejection that never ran ...`, `"no effect" gets one free retry ...`, `time-boxes and errors ...`, `"ok" that the contract contradicts ...`, `without a contract reading ...`; picker: `a step whose contract says "missing tool" is held ...` (plain 20+ tries in 3 h, held <= 8, unrelated steps and free time the same), `a distinct approach first ...`, `a place-dependent failure tries one walk ...` (bounded explores) |
| Detect longer cycles across steps | core: `a longer cycle across steps is found ...`, `a cycle is not declared while the bag changes ...`; picker: `a cycle across three steps ...` (plain 40+ runs, with the policy at most half) |
| Reconsider after a route, inventory or terrain change | core: `it reopens when what the failure named arrives ...`, `items the failure did not name ...`, `a place-dependent failure ... route change`, `a terrain change at the same place ...`, `a rule (forbidden) ...`; picker: `the tool arriving reopens ...`, `a retry after a route change ...`, `a terrain change at the same place and a new kind of item ...` |
| Bounded retries; no starvation of unrelated work or survival | core: `bounded retries: a hold lasts at most its time ...`, `wandering does not retry for ever ...`, `failing in six different places ...`, `one hold never touches another step`, `survival steps, free time and synthetic steps are never held`; picker: `survival and free time are never held ...`, `a held step does not make the picker wait ...`, missions: `... ends, naming the step and the reason ...`, `... ends after ten minutes ...` |
| Interruptions | core: `an interruption proves nothing ...`; picker: `interruptions are not failures ...`, `the checkpoint: a restart does not hand the held step a fresh try ...` |
| Deterministic fallback and rollback | `without the opt-in nothing changes ...`, `shadow mode ... changes nothing`, `"off" wins over "on" ...` (file, environment, three errors), `the trace tells why ...` (also with no recorder) |

## What is not proven (read before closing #445)

* **Never run against a live bot or an isolated Minecraft server.** Every test uses a fake world and a stand-in contract; the mode is off by default and nothing here was switched on anywhere. The next step is the offline bed (#440) with
  `AUTOPILOT_RETRY=shadow` first (how often would it hold, and was each hold right?), then `on` against the plain picker on paired seeds (#442's verdicts).
* **The classification of real steps is unmeasured.** Only `goto`, `gather`, `craft`, `smelt`, `store` and `fetch` have a contract (#443); `chopTree`, `mine`, `hunt`, the mining module and most step bodies do not. For those the policy has only the step's outcome, `G.stepWhy` text
  and the before/after fingerprints. A step that fails with an unhelpful reason is `no-effect`: one free retry, then held until the state changes. The `stepWhy` regexes are a guess at the live wording.
* **The fingerprint is coarse.** Position, a 5x5x3 terrain sample, bag counts and tool tiers. It cannot see a mob that left, daylight, a chunk that loaded further away, a chest someone filled, or a block outside the sample. The clock is the backstop (5 to 60 minutes).
  The terrain sample costs up to 75 block queries and visibility checks per observation (cached 1.5 s); its cost on the live bot is not measured. A sample that is mostly unloaded is not used.
* **"Progress" is any item gained** (or a tool tier, or room), including junk the step happened to pick up. A step that fails but keeps collecting junk is `partial` for six runs, then `no-effect`. The per-item relevance of a gain is not modelled.
* **A cycle of steps that all report success** is not detected (their bag is unchanged but each says `ok`); `G.step`'s four-in-a-row park and the mission budgets are the remaining guards. Cycle detection also needs the bag identical at the corresponding points,
  so eating or any gain in between hides it.
* **The #469 relapse and recovery tests** are in [the paired experiment](experiments/retry-445.md). The [restart and sighting follow-up](experiments/retry-445-follow-up.md) covers repeated false sightings. The sample records presence only. After a failed view, a real tree may wait for the next clock probe. Unnamed resources for other escalated steps may have to wait for the next clock probe.
* **Holds live in the step id, not its target.** `wood` held because *this* forest has no logs holds `wood` everywhere until the route/terrain/inventory/clock condition says otherwise; a step that works on several targets is held as a whole.
* **`retry-explore` walks `G.explore(32)`**, which goes along a rotating heading inside the leash; it is not a search for the specific missing thing. Prerequisite promotion needs the failure to carry `recover.item` (the contract does; a `stepWhy` fallback does not).
* The assistant role (`Smeo444`) shares the code; only the shared picker was exercised, and only with the stand-in step list.
* Holds are not shared between the two bots, and the checkpoint is per bot.

## What transfers to other projects, and what does not

Transfers (also for `docs/guides/hands-off-loop-guide.md`, which this change does not edit):
* **Give a failure a reason and a fingerprint, not just a cooldown.** A growing cooldown answers "how long since it failed"; the useful question is "has anything changed that could change the answer?" Record what the failure said (a structured code) and what the world looked like, and reopen on a *relevant* change.
* **Say what each kind of failure depends on.** A missing item depends on the bag, a missing target on place and terrain, a rule on nothing but time. One generic "state changed" test either reopens everything constantly or nothing.
* **An interruption is not a failure.** Do not count it, do not let it start or clear a hold; otherwise the arbiter that preempts an actor teaches the actor that the preempted work is hopeless.
* **Every hold expires and escalates once, then stops growing.** Reopen by the clock, count reopens, and narrow what may reopen an escalated hold (evidence relevant to the failed step), so "relevant change" cannot become its own loop.
* **Look for cycles by outcome, not by name**: the same sequence twice with nothing gained and a failure in each pass; a pairwise detector (A,B,A,B) misses A,B,C.
* **Hold the step, not the world.** The unit of suspension is one step, the fallback is the plain idle path, and the actor's survival and free time are exempt, so no hold can starve unrelated work.
* **Ship it in shadow first.** A mode that records what it *would* have held lets the evidence arrive before the behaviour changes.
* A long-running goal needs a bound for "my only step is held", or its run/failure budgets never fire because nothing runs.

Minecraft-only: the step ids, the code-to-prerequisite table, the 16-block route test, the terrain sample, the junk item list, the explore heading.
