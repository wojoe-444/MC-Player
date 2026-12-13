# Offline test bed

The bots can only be tested live in Walter's LAN world, and his game is closed most of the day. The offline bed lets the loop keep testing anyway: the bots' **real code**
(`join.js` + `brain/`, unmodified) plays short scenarios on a private **localhost-only** vanilla 1.21.6 server, and each candidate commit gets a scored verdict against the
commit before it. The fixer checks its pull requests against it, and the deployer uses its verdict when the live bots were offline for the judging window.

```
node tools/offline/bed.js setup          # once: finds Java 21, downloads the Mojang 1.21.6 server jar (sha1-checked against Mojang's manifest)
node tools/offline/bed.js status         # usable now? (Java, jar, Walter's world, memory, disk, ports), the last run, the last verdicts
node tools/offline/bed.js list           # the scenarios
node tools/offline/bed.js run --commit origin/main [--scenarios pit-escape,night-zombies] [--repeat 3]
node tools/offline/bed.js compare --candidate <ref> [--baseline origin/main] [--json out.json]      # exit 1 when the candidate is worse
node tools/offline/bed.js compare --candidate-dir <checkout> --for-order flag-stuck              # what the fixer runs on its working copy
node tools/offline/bed.js scheduled      # what the scheduled task runs
node tools/offline/bed.js install-task [--minutes 120]   # Task Scheduler entry "MC-Player Offline Tests"; uninstall-task, task-status
```

State lives outside every checkout, in `~/.mc-player-offline` (`MC_OFFLINE_DIR` or `--dir-bed` to move it): the jar, cached commit code, one folder of small records per run
(`result.json`, the bot's `flags.jsonl` and `steps.jsonl`, samples, the server log), `results.jsonl`, `verdicts.jsonl`, `requests.jsonl` and `status.json`.
Worlds and bot folders are deleted after scoring (`--keep` keeps them).

## Staying out of the way

Before a scheduled run starts, and every 30 seconds while one runs (`lib/guard.js`), the bed checks the process list. It does not run if:

* **a Minecraft client is running** (Walter's game: a `java`/`javaw` whose command line names the client, Fabric's Knot, the game dir) or **a live bot is playing**
  (a `join.js` from anywhere but the bed's own folder that holds an established TCP connection). Idle supervisors (`start-bot.js`, `run.js`) and a `join.js` with no connection
  do not count: with the world closed they stay up for hours. If the game or a playing bot appears mid-run, the run stops at once and counts as aborted, not as a result.
* free memory is under 3 GB, free disk under 5 GB (a full disk can break a world save; drive C: hit 0 bytes free on 2026-11-29 while Walter played), or port
  25630 or 25631 is taken.

It never connects to Walter's game, never opens his LAN port (random each session), never reads his saves, `MC-Player-live` or the bots' runtime folders. The server
binds to 127.0.0.1 on port 25630 (RCON 25631), in offline mode; the bot joins as `OzoOffline` with offline auth, never a Microsoft account. The server runs at below-normal
priority on 2 cores with 1 GB, and only one trial server of any kind runs at a time (the registry shared with the bench and the trial-server skill).
A skipped scheduled run is recorded in `status.json` with its reason, as one counting streak.

## Scenarios (`scenarios.js`)

Flat world with the surface at y 63 (so the brain's height rules mean what they mean live), stone and deepslate below, coal and iron scattered the same way every run,
a 96x96 arena around 0,0. The harness builds the stage with server commands over RCON; the bot itself is not op and gets no commands, teleports or cheats. A scenario sets
up the world and the bag so that the bot's own priorities lead into the situation; it never tells the bot what to do.

| scenario | minutes | stage | passes when |
| --- | ---: | --- | --- |
| grove-fresh-start | 8 | empty bag, 8 oaks, a stone boulder, morning | log, table, wooden and stone pickaxe; at most one tree half felled, no floating logs, no pillar left standing, no death |
| iron-shaft-round-trip | 15 | home (bed, table, furnace, chest), stone tools, 32 torches, food, 32 logs, a grove, denser iron at y 26-52, a fixed morning | went below y 50, raw iron, back on the surface after it, no pillar left, no death |
| pit-escape | 5 | bottom of a 3x3 pit 5 deep, no tools, no blocks, trees on the rim | out of the pit within 3 minutes, then a log, no death |
| night-zombies | 4 | fixed night, stone sword and shield, 4 zombies from 10 blocks | no death (kills and lowest health are recorded) |
| settled-base | 8 | finished home, full iron kit | no A,B,A,B step ping-pong, no oscillating flag, standing still under 50% outside its free time, no pillar left, no death |

The bot's **free time is never counted against it**: standing still while its step is `whimsy` is reported apart and not judged.

Every run also records the bot's own telemetry flags (`brain/state/telemetry/flags.jsonl`), weighted like the deployer weighs them (high 3, med 1).

## Verdicts (`lib/score.js`)

A suite is one code through the scenarios. `compare` runs the baseline and the candidate (a commit's suite is cached by sha and scenario-file version, so the baseline is
usually free) and calls the candidate **worse** when either:

* the deployer's own rule holds on the weighted flags, per hour: at least 1.5x and 6 more than the baseline, or
* at least two more scenarios went from pass to fail than the other way.

One scenario flipping alone is **not** worse: one run of a real bot is one noisy sample. `--repeat N` runs each scenario N times and takes the majority.

## How the loop uses it

* **Fixer** (`reviewer/lib/fixer.js`, `offlineCheck`): after its code checks pass, it runs `compare --candidate-dir <working copy> --for-order <key>` (the scenarios whose
  `covers` match the order; the two quickest when none does). "Worse" holds the pull request for a person; the result, or why it could not run, goes into the PR body.
* **Deployer** (`tools/deployer.js judge --offline-dir`, passed by `reviewer/lib/deploy.js` when `~/.mc-player-offline` exists): when **no** bot played for most of the
  judging window (from each bot's `runlog/steps.jsonl`), the live numbers say nothing (zero flags from an offline bot used to read as "ok"). The judge then asks the bed
  (`requests.jsonl`), waits up to 6 hours for its verdict, and uses it: "worse" reverts exactly as a live "worse" does. A live verdict always wins when any bot played.
* **Scheduled** (`bed.js scheduled`): takes the lock, checks the guard, fetches `origin/main`, then judges the deployer's oldest open request, else `origin/main` against the
  last commit it judged (or its parent). Without the bed folder, Java or the jar, every part of the loop works exactly as before.

## Reproducible baselines, world sets and the cache (issue #440)

A verdict is only worth something if both sides played the same start, and a claim about "better" only if it was not tuned on the worlds it is judged on.

```
node tools/offline/bed.js worlds [--set legacy|dev|acceptance]       the world sets
node tools/offline/bed.js baseline --commit <ref> [--scenarios iron-shaft-round-trip] [--set dev] [--world dev-01,dev-03 | --limit N] [--repeat N] [--fresh] [--json out.json]
node tools/offline/bed.js run|compare ... [--set dev] [--world ids] [--limit N] [--repeat N] [--fresh] [--bot-random-seed N] [--bot ozo]
```

* **A world** is `{ id, seed, terrain, ores? }` (`worlds.js`, `lib/fixture.js`). The seed drives the ore blobs (and the grove and hills of the seeded terrains); terrains: `flat` (the original), `meadow`
  (seeded grove), `hills` (seeded grove and four hills). The stage (every command, the bag, the clock) is a **pure function of (scenario, world)**: a baseline run and a candidate run of the
  same world start from byte-identical worlds. The default world set is `legacy` (flat, seed 7): what the fixer, deployer and scheduled job always used, pinned by a test, so nothing that already
  worked changes.
* **Sets.** `dev` (10 seeded worlds) is for developing against. `acceptance` is **20 frozen held-out worlds** (`worlds/acceptance-v1.json`, pinned by a sha1 in `worlds.js` and by a digest of what
  the fixture code builds from them): nobody tunes on it. It needs `--allow-acceptance`, and every use is appended to `acceptance-use.jsonl` in the bed folder. A changed world means a new `-v2` file.
* **Manifest** (`lib/manifest.js`) in every run's artifacts (`runs/<id>/manifest.json`, inside `result.json`): seed, terrain, world id and set, scenario, the fixture hash, time limit, repeat index, commit,
  bot profile (hashes of `profile.json` and the seed files), dependencies (node, Java, server jar sha1, installed versions of mineflayer and the other packages, lock hash), the bot's random
  seeding, the bed version. Two keys: `conditionKey` (the initial conditions only, so a baseline run and a candidate run of one world share it) and `runKey` (everything: also the commit, profile,
  dependencies, repeat index, bed version). The bot's decisions are not deterministic whatever the seed; `--bot-random-seed` only narrows the noise (it seeds the bot's `Math.random`).
* **Cache.** A finished run (pass or bot failure) is stored in `run-cache.jsonl` by `runKey` and reused for the same key only. `--fresh` ignores the cache, runs everything anew and replaces the
  entries. A folder (`--dir`, the fixer's working copy) is never cached. Runs that say nothing about the bot (errors, aborted, invalid fixtures) are never cached.
* **Outcomes.** Every run ends as `pass`, `bot-failure`, `fixture-invalid` (the stage could not measure the bot: iron outside the work zone, or blocks the server did not place; checked from the plan
  before the server starts and from the saved world before the bot starts, and the bot is never started), `infra-error` or `aborted`. Only the first two say anything about the bot.
* **Pairs.** `compare` reports which runs have a twin on the other side (same scenario, world, repeat index and condition key) and lists every incomplete pair with its reason
  (`missing-candidate`, `baseline-fixture-invalid`, `conditions-differ`, ...) in the record's `pairing`. `lib/pairing.js` is a pure function other scoring can use.
* **Baseline** pins one commit (resolved to its sha; never a folder; the guard stays on and `--ignore-world` is refused, because it is a client-closed measurement), and writes
  `<bed>/baselines/<sha>-...json` and `.md`: outcome counts, the success rate with a Wilson interval, per-stage timings (min / median / max and how many runs reached each), where the failed runs
  stalled, where the brain's steps spent the time, and every non-bot run listed with its reason. The iron stages are: left home area, into the ground (y<=60), below y50, below y40, first raw iron,
  back on the surface after iron, back at home after iron (3 s sample resolution).
* A checkout without `node_modules` (a worktree) borrows another's: `--modules PATH` / `--vendor-modules PATH` or `MC_OFFLINE_MODULES` / `MC_OFFLINE_VENDOR_MODULES`.

## Development curriculum: levels 1 to 3 (issue #447, opt-in)

Twelve small challenges, each with a winnable control, for movement, resourcefulness and executive reasoning (`curriculum.js`; full table, prerequisites, judging and limits in `docs/CURRICULUM.md`).
They are **not** part of the default suites: without `--suite` or a challenge name every command means the five scenarios above, and `scenarios.js` (hashed into every cache key) is untouched.

```
node tools/offline/bed.js curriculum [--level N]                       the ladder with prerequisites
node tools/offline/bed.js run --suite curriculum[:1|:2|:3] [--json out.json] | --scenarios terrain-crossing,terrain-crossing-control
node tools/offline/bed.js curriculum assess out.json                   pass and partial progress as two columns, read against the control
```

Challenges run on the legacy and development worlds (flat or meadow terrain), never on the held-out acceptance set, and never enter the deployer's verdict history. A control that fails means the stage or the bot's
basics are broken: the challenge result is then not read. Nothing in the curriculum has been played by a bot yet (see its Limits).

## Stocked C1 chamber (issue #729, opt-in by name)

`lib/c1-chamber.js` is a reusable, scenario-shaped fixture. It builds an underground room at y 41 with two beds, a laddered shaft to the surface, a table, a furnace, three stocked chests
and an empty delivery chest at the shaft top. The starting bag and the chest stock are separate ledgers. The judge credits retrieval only when an end probe shows a
chest lost the item and the bag held more of it than at the start. Transport additionally needs the item on the surface or in the delivery chest. A missing probe
counts as unobserved, not as zero. Every build starts with a reset, so building it again restores the stage. Only `--scenarios c1-chamber` selects it, and lists that
include it carry the file in their version. It has only been planned and simulated, never built on a server or played. The doctrine is in `docs/civ/DOCTRINE.md`, and the
capability registry is checked by `node tools/civ/registry.js`.

It also probes, at the end, every block it built (ladders, beds, table, furnace, chests, torches), and the "stock observed" check keeps the parsed end probes and the server's
crafted, mined and used counters as `detail.c1` in `result.json`. `node tools/civ/shadow-offline.js run <runDir>` reads them (read-only) for the shadow reward of issue #730; no check,
pass, outcome or verdict depends on them.

The start is observed as well (issue #730 follow-up). A scenario with `observeStart` (only C1) has the runner read every end probe before any bot process starts, and bag,
probes, bag again after the kit is given, with the world still frozen. The raw answers are kept as `startObservation` in `result.json`. The shadow reward takes its starts only
from there: a missed read is unobserved, a read that moved refuses the whole start, and the declared stock and kit stay assumptions. The hook changed `lib/runner.js`, so the
bed's VERSION and every cached run key changed once; no other scenario reads or writes anything new.

## Matched experience experiment: retained versus reset memory (issue #453, opt-in, standalone)

`experience.js` is its own command (`bed.js` does not know it): it plans, forks, runs and reads **paired arms from one checkpoint of a campaign**, the same frozen build and the same world and bag in both, the bot's memory kept in one (retained) and first-life in the other (reset).
It reads source campaigns **read only**, writes only inside its own experiment folder, proves from the disk that the reset arm holds nothing learned, and reports paired differences with uncertainty, every null and negative reading, and every missing pair. Design, validity rules, the executor contract, reproduction and gaps: `docs/EXPERIENCE-EXPERIMENT.md`.

```
node tools/offline/experience.js design | demo [--effect positive|null|negative]       the probes; the whole pipeline on SYNTHETIC temp fixtures only
node tools/offline/experience.js plan --out DIR --source a,b,c --build-dir CODE --commit SHA40 [--probes ..] [--repeats 3] [--placebo 1]   then: fork | audit | run | report
```

**Nothing has played a real arm** (no executor starts the bed yet); the tooling is tested on synthetic fixtures (`test/offline.experience.test.js`) and no result says anything about the bot.

## Failure replay: a documented failure, captured and replayed offline (issue #466, opt-in, standalone)

`replay.js` is its own command (`bed.js` does not know it): it keeps a **bounded, redacted capture** of a failure (what the bot could observe, apart from the evaluator's ground truth) and **replays it repeatedly on the bot's real step picker** with a fake clock, no server and no live data. It verifies the symptom in the source logs first, **rejects a replay that cannot reproduce it**, reports state differences, runs negative controls, and can shrink the scenario. Design, bounds, boundary, evidence and gaps: `docs/FAILURE-REPLAY.md`.

```
node tools/offline/replay.js demo [--kind repeat-failure|cycle] [--no-physics] [--repeats 5] [--minimize]       the pipeline on SYNTHETIC local fixtures
node tools/offline/replay.js capture ... | run ID | list | show ID | verify ID | remove ID | cleanup [--dry-run] | purge --confirm purge-all
```

**No real failure has been captured**; the two documented stalls it reproduces (#445 retries, #444 diversion) are local fixtures (`test/offline.replay.test.js`).

## Counterfactual decisions (#467)

Run `node tools/offline/counterfactual.js` for two synthetic failure records with paired control runs, ranked interventions and skips on stdout. The command uses isolated workers and no server. See [the evidence and limits](../../docs/COUNTERFACTUAL.md) for the exact milestone and why it can succeed while the failure returns.

## Blind spots: what the short tests passed and a longer run failed (issue #469, opt-in, standalone)

`blindspots.js` is its own command: it compares short-test records with longer campaign records **of the same commit**, names every failure the short tests covered and passed, and turns each into a **versioned, quarantined regression challenge** for the real step picker on the replay simulator. Calibration runs positive controls (must fail) and negative controls (must pass) on development seeds, and ablates each candidate reason (horizon, restarts). An independent review is required after that, and a reviewed challenge still changes no verdict: scoring is untouched. Acceptance worlds are refused. Design, the failure it found in the retry policy, evidence and gaps: `docs/BLINDSPOTS.md`.

```
node tools/offline/blindspots.js demo [--root DIR] [--json FILE]          the retry policy's escalation lapsing after two hours: short passes, 12 h campaign fails
node tools/offline/blindspots.js scan --short FILE --campaign FILE | generate --spec FILE | calibrate ID | review ID --reviewer NAME --verdict accept|reject | list | show ID
```

`lib/replay-sim.js` gained `restartEveryMs`: a horizon played as campaign segments (the brain rebuilt from its own state folder, the world and clock carrying on).

## Differences from the live world (what an offline pass does not prove)

Vanilla server, no Fabric mods (Walter's world runs Fabric with mods the bed does not have), a flat world with placed trees and ores instead of real terrain, one bot alone,
no Walter, a fresh start every run, a few minutes rather than days. A pass says the code did not break a basic behaviour on a real server; it does not say the bot is better
at playing in Walter's world. Thresholds (which scenarios, how many minutes, what passes) are first guesses and need calibrating against runs.

Manual runs share the exclusive bed lock with baseline, compare and scheduled trials. Only complete, standard legacy comparisons with the usual guard, Ozo profile, full duration and native bot randomness can enter the automatic deployer verdict history. Save experimental comparisons separately with --json.

## Campaigns: a world that can be stopped and resumed (issue #452, opt-in)

Everything above is disposable: a fresh world every run. A **campaign** is the optional exception, a named world that keeps its terrain, the bot's bag and memory, and the clock between runs.
Without the word `campaign` on the command line nothing changes (`--campaign` on `run`, `compare`, `baseline` or `scheduled` is refused, not ignored). Full rules and gaps: `docs/OFFLINE-CAMPAIGN.md`.

```
node tools/offline/bed.js campaign create NAME --scenario grove-fresh-start [--set legacy|dev --world ID] [--bot ozo]   records seed, game version, bot account, the scenario's exact stage
node tools/offline/bed.js campaign run NAME [--commit REF | --dir PATH] [--minutes N | --scale X] [--allow-config-change]   one SEGMENT: resume the last checkpoint (the first one builds the stage), play, stop the server, checkpoint
node tools/offline/bed.js campaign create NAME --scenario S --bot ozo,smeo   two offline players (OzoOffline, SmeoOffline) in one world: separate profile, state, logs, bag, memory and process each (issue #461)
node tools/offline/bed.js campaign create NAME --scenario S --bot ozo,smeo --board   the same two players with ONE shared board folder (facts, offers, requests, expiring reservations), checkpointed with the world and both bots (issue #462, docs/SHARED-BOARD.md)
node tools/offline/bed.js campaign restart NAME --agent smeo   restart ONE bot of the running segment; the other keeps playing untouched
node tools/offline/bed.js campaign stop NAME           ask the running segment to stop in an orderly way (it checkpoints first); Ctrl+C does the same
node tools/offline/bed.js campaign status [NAME] | verify NAME | cleanup NAME | reset NAME --confirm NAME | destroy NAME --confirm NAME
```

Add `--host-canary` to `campaign run NAME` for optional scheduling evidence in the run folder's `host-canary.jsonl`. Off by default. An idle Node worker starts before server startup and stops when the segment returns, aborts or fails, or the bed exits. It writes at most 86,400 rows, about one per second. Each row contains only Unix wall time `atMs`, elapsed wall time since the previous observation `gapMs` (first is null), and whole free MiB `freeMiB` (null if unavailable).

Compare timestamps with client and server logs. A 6,000 ms gap includes the normal 1,000 ms wait. Clock changes, file I/O and worker scheduling can all affect gaps. They do not establish why a client disconnected. Missing files, incomplete lines and time outside recorded intervals are unknown. This file has no effect on scoring or checkpoint decisions.

A segment takes the same bed lock as every other run, the preflight and the 30 s guard (it never runs, and is aborted, while Walter's game or a live bot is up; `--ignore-world` is refused) and one segment lock per campaign.
It never reads or writes the run cache, `results.jsonl` or `verdicts.jsonl`: a resumed run is not a fresh-seed run, and its manifest carries `campaign { id, epoch, from }` in the conditions so the keys can never match one.
A resumed segment does not rebuild the stage: no stage commands, no mob kill, no `clear`/`give`/`tp`/`time set`; the bot's saved memory replaces the seed files. The scenario's pass/fail checks are about its own start, so only the
first segment is judged by them; later segments report `outcome: campaign-segment`. At the first moment of a resume (bot joined, world frozen) the run compares the bag, the clock and the terrain with the checkpoint and records the result
in `result.json` under `campaign.resume` (exit code 1 when they differ). A segment whose checkpoint could not be saved keeps its world (`runs/<id>/unsaved-world`) and bot folder.

### Decision evidence after cleanup

Scored runs keep `decisions.json` beside each player?s samples. It lists episode boundaries, interruptions and retry selections since bot launch, with elapsed milliseconds. Check the manifest flags to distinguish shadow observations from active retry decisions. Selection records show policy intent. They cannot prove that a hold changed the final pick or that it reopened. Missing or rate-limited traces leave gaps. The collector scans the current trace and three rotations, skips files over 3 MiB and stops at 2,000 events. Check `files`, `skipped`, `malformed` and `truncated` before interpreting an empty list. It omits free-text reasons and raw state.

## Sandbox repair gate (#468)

Run `node tools/offline/repair.js` for synthetic reviewer orders, independent regression checks, paired verdicts and verified Git rollback. See [evidence, limits and reproduction](../../docs/REPAIR-GATE.md). No live workflow reads these results.
