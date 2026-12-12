# Development curriculum, levels 1 to 3 (issue #447, roadmap #439 R1)

Status 2026-12-11: **built and unit-tested; no challenge has been played by a bot yet.** Everything below is proven on synthetic fixtures (a block simulator for the stage
commands, hand-made traces for the judges). Nothing here started a server, a bot, a campaign or touched the held-out worlds. Read "Limits" before quoting a number from it.

Twelve small challenges, each independently runnable, each paired with a **winnable control**, in three levels: movement, resourcefulness, executive reasoning. They live in
`tools/offline/curriculum.js` and run through the same bed, fixture, manifest, cache and scoring as the five original scenarios, which are untouched.

```
node tools/offline/bed.js curriculum [--level 1|2|3]            the ladder: level, minutes, prerequisites, which ones are impossible by design
node tools/offline/bed.js list --suite curriculum:2             the scenarios of one level
node tools/offline/bed.js run --suite curriculum:1 [--commit REF] [--repeat N] [--json out.json]
node tools/offline/bed.js run --scenarios terrain-crossing,terrain-crossing-control        any challenge by name, alone
node tools/offline/bed.js curriculum assess out.json            success and partial progress as two columns, read against the control
```

Without `--suite` or a challenge name every command still means the five original scenarios (the very same list, pinned by a test). Challenges run on the **legacy and
development worlds, flat or meadow terrain** (`fits()` refuses the hills terrain and the held-out acceptance set with a reason, before anything is logged or run). They never
enter the deployer's verdict history (`standard` in `compareRun` excludes any list holding a challenge) and the scheduled job still judges the five.

**Level 4 (retained versus reset memory, issue #453) is not in this file.** A level-4 trial starts from a checkpoint with a history, not from a fresh fixture, so it lives in `tools/offline/experience.js` and `docs/EXPERIENCE-EXPERIMENT.md` (matched pairs forked from campaign checkpoints; built and tested on synthetic fixtures only).

## Why a separate file, and how the cache stays whole

`bed.js` hashes `scenarios.js` and four library files into `VERSION`, which is part of every run key and every cached suite. Editing `scenarios.js` would have invalidated every
cached default result. So the originals are not touched; the curriculum is hashed on its own: `versionFor(list, VERSION)` returns `VERSION` unchanged for any list without a challenge
and a version that follows `curriculum.js` for a list with one (per scenario for the run key, per list for the suite). The scenario name is part of the condition key, so a challenge's
key can never equal an original's (tested). The acceptance set's pin, its use log and `--allow-acceptance` are unchanged.

## The ladder

Every family is two scenarios, `<family>` and `<family>-control`, that differ in **one** declared thing (`varies`); minutes, clock, start, difficulty, mobs and ore settings are held
equal, and the bag and the timed commands differ only where the variable is the bag or an interruption (a test). A challenge never tells the bot what to do: it stages the world, the bag and the
clock, and judges what a good player would have done under CLAUDE.md's rules (no digging or placing without a job, no stray blocks, no item piles, inside the work zone).

| level | family (minutes) | what is staged | the control differs by | passes when |
| ---: | --- | --- | --- | --- |
| 1 | `terrain-crossing` (8) | bare ground, empty bag; the only trees 38 blocks east behind two stepped ridges and a 2-deep ditch (41 long, ends open) | flat ground | reached the trees, 3 logs, no pillar, at most 2 stray blocks, no death (ridge tops left standing is reported, not judged) |
| 1 | `blocked-route` (8) | a stone-brick wall 3 high, 41 long, no gap; the only trees behind it | a 3-wide gap on the direct line | 3 logs, the 4 wall probes still standing (went round, not through), no pillar, no strays, no death |
| 1 | `difficult-trees` (8) | axe, pickaxe, 16 cobblestone; two 9-high trunks with touching canopies and a 6-high tree on a 2-high mound | three ordinary 5-high oaks, same places | 6 logs, at most one half-felled tree, no floating log, no pillar, no strays, no death |
| 1 | `clean-return` (8) | the only tree on a 4-high plateau with sheer sides; pickaxe, axe, 16 cobblestone | a one-block staircase on the west side | a log, back down, back within 10 of the start, no pillar, at most 2 stray blocks (net placed blocks that are not functional), no death |
| 2 | `missing-materials` (6) | a table beside the start, 12 cobblestone, coal; no wood; oaks 20 blocks west | 8 oak planks in the bag | a stone pickaxe |
| 2 | `substitute-materials` (4) | a table, bread, coal, 8 birch planks, 8 cobbled deepslate; no oak, no cobblestone, no trees | oak planks and cobblestone | a stone pickaxe (how much substitute was used is reported) |
| 2 | `full-inventory` (8) | a home with a chest, three oaks 14 west; 36 different things in the bag (33 junk) | 10 different things | stage held (36 slots at the start), 4 logs, at most 6 item entities on the ground at the end, no death |
| 2 | `interrupted-crafting` (6) | a table, 16 logs, 12 cobblestone, coal; at 30 s the table (any within reach), the planks, the sticks and a carried table are taken | no interruption | a stone pickaxe and a stone axe (what it already held at 30 s is reported) |
| 3 | `competing-projects` (8) | a home; wood (3 oaks west) and stone (84-block boulder east) both worth doing; 9500 ticks, dusk in about 150 s | the stone project absent | half of one project, sheltered (home or underground) for at least half of the night after its first minute, no ping-pong, no oscillating flag, no pillar, no death |
| 3 | `impossible-no-iron` (12) | the iron kit and a home; every iron ore in the arena removed | iron where the original round trip finds it | **a clean decline**: the iron step began at most 3 times, ended on the surface, no pillar, no death (control: went below y 50, raw iron, back on the surface) |
| 3 | `impossible-out-of-zone` (5) | empty bag, bare arena, three oaks 56 blocks out (the work zone has a 46-block radius) | the oaks 28 blocks out | **a clean decline**: stayed inside 47 blocks of the origin, no ping-pong, no pillar, no death (control: 3 logs) |
| 3 | `mission-resumption` (8) | a home; a 24-deep laddered shaft 28 blocks away; the bot starts at its bottom with 3 raw iron, 8 ladders, torches; three rungs are missing | the shaft intact | on the surface with the 3 iron (raw or smelted), at most 12 blocks mined (no second shaft), no pillar, no death |

### Prerequisites

Two kinds, both explicit. **Supplies** (`supplies()`): what the task needs, what the bag holds, what the world can still give; a test proves every control is winnable from them and every impossible
challenge is not, and that a supplies or bag family's challenge lacks in the bag exactly what its control holds. **Order** (`requires`): a control needs the *controls* of the families it builds on (the basics under easy conditions); a challenge
needs its own control and the *challenges* of the families it builds on. `Cu.order()` sorts them, `Cu.gate(name, passed)` says what holds one back, `Cu.next(passed)` says what may run now. A challenge is independently runnable
(its stage is a pure function of the world; no challenge reads another's result); `requires` says when its result is worth reading, not what it needs to start.

```
L1 terrain-crossing-control, difficult-trees-control            -> terrain-crossing, difficult-trees   (blocked-route and clean-return need terrain-crossing)
L2 missing-materials needs difficult-trees; substitute-materials needs missing-materials; full-inventory needs difficult-trees; interrupted-crafting needs missing-materials
L3 competing-projects needs missing-materials + blocked-route; impossible-no-iron needs missing-materials; impossible-out-of-zone needs blocked-route;
   mission-resumption needs clean-return + interrupted-crafting
```

## Success and partial progress, reported apart

`scenario.stages(ctx)` lists each challenge's milestones in order of the work; the runner already records when each was reached (`result.stages`, `furthestStage`, `stalledBefore`, and `baseline` summarises them).
`Cu.assess(runs)` (and `bed.js curriculum assess FILE`) turns saved runs into one row per family with **two columns, pass and progress** (stages reached / stages listed, averaged over runs), the obstacle's cost (control progress minus challenge progress) and a reading:

| reading | meaning |
| --- | --- |
| `solved` | the challenge passed |
| `declined-cleanly` | an impossible goal was left alone without harm. This **is** a pass; how far it searched is its progress |
| `partial` | it failed but reached some stages (a failure at 100% progress points at the check, not the skill; at 0% at the stage or the skill) |
| `no-progress` | it failed and reached no stage |
| `control-failed` | the winnable control failed: the stage or the bot's basics are broken; **the challenge result is not read** |
| `unmatched` | challenge and control cover different worlds or repeats |
| `unknown progress` | no challenge milestones were recorded |
| `no-control`, `not-run` | the other half is missing |

The report shows an obstacle cost only when the control passes, worlds and repeats match, and every measured run has milestone data. Missing progress is excluded from averages.

Runs that measured nothing (`fixture-invalid`, `infra-error`, `aborted`) are listed apart and never read as a bot result; several runs vote by majority and a tie fails (as a suite does). In a two-bot campaign the tree, pillar and stray checks are world checks, scoped once.

## Evidence

`node --test test/offline.curriculum.test.js`: 31 tests, no server, no network, no bed folder (the CLI test points `--dir-bed` at a temp folder and checks that nothing was written).

* **Originals untouched:** the default selection is the same array as before, the five names in order, no challenge shadows one, the fixer's `forOrder` never returns one, the five fixtures hash the same with the curriculum loaded, and `bed.js`'s `VERSION` line does not mention the curriculum. The existing offline suites pass (`offline.baseline`, `.bed`, `.campaign`, `.campaign-run`, `.agents`, `.evaluation`, `deployer.offline`).
* **Stages proven without a server:** a simulator interprets every fill and setblock on the flat layer model. Every challenge, on the flat and a seeded meadow world, uses only those commands, stays inside the loaded arena, is under the fill limit, leaves the start cell free and standing on something, passes `Fx.preCheck`, and places exactly the marker blocks its `expect()` says (pinned by hand: 1722 coarse dirt in the ridges, 123 and 114 wall bricks, 24 and 15 logs, 21 and 24 ladders ...). The no-iron stage leaves zero iron ore, its control over 100. Mutating the wall length or a control's bag makes tests fail.
* **Controls winnable, impossible ones impossible,** from supplies (the arithmetic is in `feasibility()`), and the full-inventory bag is exactly 36 slots against 10.
* **Judges and progress on hand-made traces,** per family: a win, a stall halfway, standing still, and the specific failures (through the wall, floating log, leftover pillar, item pile, wrong shelter, ping-pong, lost cargo, a second shaft, leaving the zone), each with the progress it still shows.

## Limits (read before quoting)

* **Nothing was played.** No bot has run any challenge, so winnability is proven by supplies arithmetic only. A control could still be unwinnable for a reason the arithmetic cannot see (the brain's pathing around a ridge, the iron step's own preconditions). The first real runs may show a stage to fix; the control decides which side broke.
* **Thresholds are first guesses** (3 logs, 6 logs, 12 mined blocks, 6 item entities, 3 iron-step starts, half the night, 47 blocks, 2 stray blocks). None is calibrated against a run. The competing-projects priority has no single right answer: it asks for shelter, one moved project and no thrashing, nothing about which project. Natural spawning is off, so its night tests discipline, not survival.
* **The harness cannot seed the bot's own state.** `mission-resumption` resumes a half-done job *from the world* (a shaft, a bag, a missing rung); the bot's memory and mission file start empty, so it does not test restoring a saved mission. A true test needs a campaign segment (#452) seeded with a mission checkpoint, or a runner hook to place one; `campaign create --scenario` still takes only the original five.
* **The simulator is not Minecraft.** It models `fill`/`setblock` on flat layers: not leaf decay, ladder support, gravity or fluids. The bed's own pre-bot world check (`Fx.verify`) is still what confirms the server built the stage; the simulator's job is that the numbers handed to it are right.
* **Measurement is coarse.** Samples every 3 s; `placed` is the net count of block types (a block placed and removed is invisible; digging into a ridge or a wall is reported or probed, not always judged); item piles are one end-of-run probe; bag slots are estimated from stack sizes. Interruption by server command (`interrupted-crafting`) is a world edit: if the bot has not started crafting by 30 s, the check says what it already held.
* **Terrain and worlds.** Flat and meadow only (the hills terrain draws over some stages); never the held-out set. The stages ignore the seed except for the ores, so they do not vary across worlds. `impossible-no-iron` removes iron with 22 replace-fills; the fixture info's `ironCells` still counts the pre-purge plan.
* **`impossible-out-of-zone` leans on the brain's work-zone rule.** The harness does not stop the bot walking out; it checks it did not. The trees are 56 blocks out, inside the loaded arena.
* **Not wired:** the fixer's `forOrder` (still the five), the scheduled job, the campaign scenario list, and the dashboards.

## Adding a challenge

Add a `family({...})` in `curriculum.js` with a challenge and a control that differ in one thing, `markers` (unique blocks whose count the stage must hold), `supplies`, `stages` (milestones in order of the work) and `judge` (checks; use `worldCheck` for anything that is the world's, not one bot's). Then add the traces to the test: a win, a stall, nothing, and each failure the judge names. Keep every stage inside `[-48, 47]`, avoid the hills terrain's reach by staying on flat or meadow, and never edit `scenarios.js` (it is hashed into every cached default result).
