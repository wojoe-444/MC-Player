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

## Differences from the live world (what an offline pass does not prove)

Vanilla server, no Fabric mods (Walter's world runs Fabric with mods the bed does not have), a flat world with placed trees and ores instead of real terrain, one bot alone,
no Walter, a fresh start every run, a few minutes rather than days. A pass says the code did not break a basic behaviour on a real server; it does not say the bot is better
at playing in Walter's world. Thresholds (which scenarios, how many minutes, what passes) are first guesses and need calibrating against runs.
