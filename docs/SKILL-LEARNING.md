# Skill learning: cost, reliability and yield from verified attempts (issue #451)

Roadmap #439, release R2 "Experience". Depends on #443 (skill contracts) and #448 (world identity). Code: `brain/skilllearn/`. Tests: `test/skilllearn.model.test.js`,
`test/skilllearn.store.test.js`, `test/skilllearn.rules.test.js`, `test/skilllearn.skills.test.js` (deterministic fixtures: a fake clock, a seeded random source, temp folders and the real
`makeSkills` over a fake bot; no server, no Minecraft, no network, no live data).

**What it is.** The bot's own record of how its skills really go. For each skill and each *context* it keeps four numbers learned only from attempts the skill contract *measured* (a bag,
a position or a chest read before and after): how often it works (`successProb`), how long it takes (`msPerUnit`), how much of what was asked it delivers (`yieldFrac`), and the gain per minute
(`yieldPerMin`). Every number comes with how many attempts stand behind it and how wrong the last predictions were. **What it is not.** A planner. **Nothing in play reads these estimates yet.**
They are data for the executive (#444/#455 later), for the dashboard, and for a human reading the file; they are advisory and sit below every rule.

## Context

Estimates nest, most general first. Each attempt updates all four levels.

| level | key | example |
| --- | --- | --- |
| skill | skill | `gather` |
| subject | skill + what it works on | `gather` + `iron_ore`, `craft` + `iron_pickaxe`, `goto` + `any` |
| context | subject + terrain + richness | `iron_ore` on `sloped` ground in a `thin` mine |
| site | context + dimension + a 16 x 8 x 16 cell | that one place, under that condition |

* **terrain** is `level`, `sloped`, `steep` or `unknown`: the height range of the standable floors in a 5 x 5 patch where the work starts (<= 1 level, <= 4 sloped); for a walk, rise over run of the measured displacement (< 0.12 level, < 0.6 sloped).
* **richness** (gather only) is `rich`, `thin` or `depleted` from how many matching blocks were in view when the call began (> 4, 2 to 4, 1). It is a proxy: a vein behind a wall is not counted (fair observation), and the world map (#448) is not consulted.
* **site** is the cell of the nearest target (gather), the destination (goto) or where the bot stood.

## How an estimate is made

Start from a **conservative default** per skill (`model.js DEFAULTS`: slower and less reliable than a good day, worth 3 pseudo-attempts). Walk down the levels; each level's own evidence
(its attempts *minus* the next level's, so nothing is counted twice) pulls the running value toward itself, with the parent weighing at most 4 pseudo-attempts. So:

* a context with no attempts answers with its parent's numbers and says so (`basis: 'subject'`, `samples.context.n: 0`, `confidence: 'low'`); a place never visited answers from its context;
* one lucky attempt moves success from 0.50 to about 0.62, not to 1; the cautious end (`successLow`, about the 10th percentile; `msHigh`, about the 90th) stays wide until there are many;
* the same place under different ground or richness is a different node: what it taught on level ground is not applied to the slope.

Counted as evidence: attempts with `verified: 'checked'` and `ran: true` that ended `success`, `partial` or `failure` and were not stopped by something that is not the skill's business.
Everything else is **counted but never moves reliability**:

| attempt | counted as | moves success / time / yield? |
| --- | --- | --- |
| rejected by a precondition (`ran: false`) | `rejected` | no (nothing was attempted; #443 asked for exactly this) |
| outcome only the actor vouches for (`self`, `none`) | `unverified` | no |
| `unknown` | `ignored` | no |
| blocked mid-run by `no-room`, `missing-tool`, `missing-ingredient`, `no-fuel`, `no-station`, `forbidden`, `bad-args`, `no-body` | `blocked` (per node too) | no (the bag filled up; that says nothing about the skill) |
| cancelled, timed out, preempted, restarted (`aborted`) | `interrupted` (per node) | no success, no failure, no duration; its measured gain and time still feed `yieldPerMin` |
| goto of under 3 blocks | `trivial` | no |
| attempt naming another world or player | `refused` | no |
| a measured `success`, `partial`, `failure` (a false success is already a `failure` in the contract) | `recorded` | yes |

**Decay.** Weights halve every 7 days of the injected clock (`halfLifeMs`). `samples.n` is the raw count, `samples.nEff` the decayed weight; after about ten half-lives a context is back at the default (`basis: 'default'`).
Recent evidence outvotes an old mine: five fresh failures beat twenty stale successes in the fixture.

**Prediction error.** Before an attempt is learned from, it is predicted from what was known; the error is kept per context and per skill: the Brier score of the success estimate (and, beside it, the
Brier score the *default* would have had, so "did learning help here" is a number), the relative error of the time, the absolute error of the yield share.

## Recommendations: rules first, scores second

`S.learn.recommend(candidates)` (and `rules.recommend`) puts every candidate through the **immutable rules** before any score exists: flags `forbidden` (work zone, no-dig), `private`, `ask` (Walter's go,
lifted only by `permission: 'granted'` from the caller), `freeTime` (the bot's own slot), `unsafe`, `unfair`, `placesOrBreaks`, and the skill's own side-effect-free preflight from `brain/skillcontract`
(tool, room, work zone, "private chest: never", "ask first": the same `spec.check` the skill runs). An excluded candidate is not scored and not ranked; a check that throws excludes it (advice is optional; the skills themselves
still fail open). Permission never lifts `forbidden`, `private`, `freeTime` or `unsafe`.

The installed advisor excludes unknown skills and candidates missing skill arguments. If estimation fails, the candidate is excluded.

What survives is ordered by a cautious value per minute (`successLow x expected yield / msHigh`), and the advice is `prefer` only when the best has at least 4 effective measured attempts and beats the next by 25%;
otherwise `no-preference` and **the caller's order is kept**, so deterministic play is unchanged under sparse evidence. Learning off: `learning-off`, caller's order, gate still applied.

## Files, identity, isolation

One file per world and player: `<state>/skilllearn/<world-slug-hash>/<player-slug-hash>.json` (same three locks as the world map: the file name is a function of both raw ids, the header repeats them and a
mismatch is set aside as `*.identity-mismatch-<t>` and never merged, the handle holds one world and one player). The world comes from `api.worldId` / `BOT_WORLD_ID` / the level of `MC_WORLD_DIR`; the player from the profile or account
name (`brain/memory/world/identity.js`, read only). **With no world or player identity it learns in memory and writes nothing**, so a live bot with no `BOT_WORLD_ID` does not persist. A torn file is set aside; a file from a newer format is read, never written over.
Persists only through `api.statePath('skilllearn')`.

**Interruptions.** A call that starts is held in flight (and in the file at the next save, at most 4 s later). A call found in flight at load time (a restart or crash) is counted once as `interrupted` on its skill, subject and site and cleared;
one in flight for over an hour is swept as lost. A hot reload (`ap.reload()`) disposes the old learner (flushing the file) and opens a new one from it.

## Switches and rollback

`BRAIN_SKILLLEARN=off`, an empty `brain/state/skilllearn-off` (checked every 5 s) or `S.learn.off = true` stop recording; skills, the contract and every return value are unchanged either way (the hook is read-only and a throw in it is swallowed).
`S.learn.reset({ skill?, subject? })` forgets and logs that it did (`status().lastReset`); deleting `brain/state/skilllearn/` resets everything. Reverting the commit is safe: nothing else reads these files, and the contract's `observe` option defaults to off.

## Evidence

Reproduce: `node test/skilllearn.fixtures.js` (seed 451; 30 measured attempts per place, interleaved, a minute apart on a fake clock), and `node --test test/skilllearn.*.test.js`.
The fixtures build three iron mines whose true behaviour differs and ask for 3 ore each time; the learner has to find it out from measured outcomes.

| place | true success | estimated (cautious) | time for 3 (cautious) | yield share | attempts | Brier first 5 -> last 10 | Brier all vs default |
| --- | --- | --- | --- | --- | --- | --- | --- |
| level ground, rich | 0.90 | 0.78 (0.54) | 60 s (76 s) | 0.81 | 30 | 0.24 -> 0.17 | 0.17 vs 0.25 |
| sloped ground, rich | 0.60 | 0.59 (0.30) | 101 s (121 s) | 0.68 | 30 | 0.21 -> 0.25 | 0.26 vs 0.25 |
| level ground, depleted | 0.20 | 0.20 (0.00) | 92 s (111 s) | 0.25 | 30 | 0.32 -> 0.11 | 0.16 vs 0.25 |
| steep ground (never tried) | - | 0.52 (0.24), from the subject | 84 s (118 s) | - | 0 | - | - |

The three estimates differ in the right order and each carries its count and its error. **Honest reading:** the 0.78 for level ground is below the true 0.90 because a context with 30 attempts is still pulled a little
toward its siblings (shrinkage trades bias for steadiness); the sloped context's error is no better than the default's (a true 0.6 is close to the default 0.5, so there was nothing to gain); the unseen steep place gets a wide band and `confidence: low`.

What the tests assert beyond the table (`node --test test/skilllearn.*.test.js`, 38 tests):

* **Interruption** (`model`, `store`, `skills`): cancelled and timed-out attempts leave success, time and yield share untouched and add to the interruption count; their measured gain feeds the rate; a gather cancelled through the real skill still throws `AbortError` to the scheduler and leaves nothing in flight; a restart mid-attempt is counted once, never as a failure; a call lost for an hour is swept.
* **Decay**: a half-life halves the weight and keeps the raw count; ten half-lives later it is the default; it survives a restart (weights are stored as of the last update).
* **Persistence and reset**: a round trip keeps estimates and counts; reset (one skill, one subject, all) persists and is logged; a damaged file never produces NaN.
* **Changed site**: a never-visited place answers from its context (`site.n: 0`); a terraformed place (sloped now) starts clean; one bad site is told apart from a good one while the context stays good; `siteChanged()` cuts one place to a quarter, only that place and dimension.
* **Immutable rules**: a candidate with the best history is removed for each flag without being scored; permission lifts only `ask`; a failing preflight (missing tool, private chest, non-crop food without a go) and a throwing check exclude; 100 perfect attempts at a forbidden place do not admit it; learning off keeps the caller's order.
* **Isolation**: two worlds with the same coordinates, two players, `Café`/`Cafe`, a traversal id, a copied file, a torn file, a newer format, no identity (writes nothing), an attempt naming another world (refused).

## Limitations (honest)

* **Fixtures, not a bed.** Every number above comes from simulated outcomes. How the estimates behave on real attempts (noise, correlated failures, the proxies for terrain and richness) is unmeasured; the first real check is an isolated-bed run that reads `S.learn.status()` and the file afterwards, which this change did not run.
* **Not wired into any decision.** No step, goal or mission reads `S.learn.estimate` / `recommend`. The point of this change is that they can, safely; making the planner use them is a separate, flagged change that must pass paired trials (#453, #460).
* **Context is coarse.** Terrain is a 5 x 5 patch (a cave floor beside a cliff looks level); richness counts blocks in view, not what is left in the vein; the dimension is the only world-state in the site key; tool tier, light, hostile pressure, time of day and inventory load are not contexts. They may be hiding variance.
* **Only the contract's six skills** (`goto`, `gather`, `craft`, `smelt`, `store`, `fetch`) are observed. `chopTree`, `mine`, `hunt` and the mining module's own digging are not (#443's limit).
* **Time is per unit asked**, which is wrong for skills with a fixed overhead (a smelt's furnace trip); `store` and `fetch` are one unit per call. Gains of different skills are in different units, so `yieldPerMin` and the recommendation score compare candidates of the same skill and goal, not a gather against a walk.
* **Hierarchical shrinkage is a heuristic**, not a fitted model: K = 4 pseudo-attempts, a 7-day half-life, a 0.25 cut for a changed place and the default priors are first guesses, not tuned. The cautious ends are normal approximations (about 10th/90th percentile) and are rough below ~8 attempts.
* **A crash loses up to 4 s** of learning (saves are debounced), and an attempt shorter than that is never seen as in flight. A mid-run hot reload disposes the old learner; the call that was running is counted as interrupted at the next load.
* **Evidence is per process clock.** Time is `api.now`; an accelerated offline clock ages the evidence accelerated, like the world map.
* **A live bot with no `BOT_WORLD_ID` does not persist** (by design: no identity, no shared bucket). Offline runs and campaigns that set one do.
* **Immutable rules the learner can know about are limited to what a caller flags and what the skill's preflight checks.** It cannot see a rule nobody encoded; the gate is a list, not an understanding of CLAUDE.md. Free time, property and permissions stay enforced where they always were (skills, scheduler, reflexes); this layer only declines to rank past them.
