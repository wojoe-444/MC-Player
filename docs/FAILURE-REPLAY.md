# Reconstruct failures as bounded offline replay scenarios (issue #466, roadmap #439 R5)

Status 2026-12-11, built on `main` at b2d504a: **opt-in, standalone, offline.** `tools/offline/replay.js` keeps a bounded, redacted capture of a documented failure and replays it offline,
on the bot's real step picker, as often as asked. It rejects a replay that cannot reproduce the original symptom, shrinks one that can, and keeps evaluator ground truth in a file the player
side never reads. It starts no Minecraft, no server and no process, and opens no network connection; it reads no live data. The two documented failures it reproduces come from **local synthetic
fixtures**, not from recordings (see "What is not proven" first).

## What it does, in one picture

```
 source files (read only, bounded)                capture store (outside every checkout)                         replay (no server, fake clock)
 steps.jsonl  trace.jsonl  flags.jsonl            <root>/rc-<hash>/                                              rebuild scenario  ->  real step picker (goals.js ...)
 snapshot  results  memory  checkpoint manifest     player.json   what the bot could observe, redacted            N seeded runs     ->  evaluator's LEDGER of what happened
        |                                            oracle.json   evaluator ground truth + canary (never to bot)   oracle reads the LEDGER, never the bot's word
        v  buildCapture: verify the symptom IN the source first             capture.json  hashes, limits, cuts, gaps                      verdict: reproduced | rejected (+ reasons), state differences, controls, smallest scenario
```

## Files

| File | What it is |
| --- | --- |
| `tools/offline/replay.js` | The command line: `demo`, `capture`, `run`, `list`, `show`, `verify`, `remove`, `cleanup`, `purge`. Exit 0 reproduced/done, 1 rejected, 2 refused. |
| `tools/offline/lib/replay-oracle.js` | Pure. What a symptom is (`repeat-failure`, `cycle`), `measure(symptom, ledger)`, `stateDiff`, `judge`. |
| `tools/offline/lib/replay-sim.js` | The simulator: the real `brain/autopilot/goals.js` picker (with `retries.js`, `commit.js`, `missions.js`) on a plain-object world and a fake clock. The membrane between player and evaluator lives here. |
| `tools/offline/lib/replay-capture.js` | `buildCapture` (read, bound, redact, verify the symptom) and `openStore` (save, load, retention, lock, cleanup). |
| `tools/offline/lib/replay-scenario.js` | `rebuild` (capture -> scenario), `reproduce` (repeat, judge, controls, state differences), `minimize`. |
| `tools/offline/lib/replay-demo.js` | Local fixtures: synthetic source files for two documented failures, written without the simulator. |
| `test/offline.replay.test.js` | 30 tests (below). |

## Commands

```
node tools/offline/replay.js demo [--kind repeat-failure|cycle] [--no-physics] [--repeats 5] [--minimize] [--json FILE] [--keep DIR]
node tools/offline/replay.js capture --symptom JSON|@FILE --steps FILE --snapshot FILE [--trace FILE] [--flags FILE] [--results FILE.json] [--memory FILE]
                                     [--checkpoint-manifest FILE] [--state-dir DIR] [--step-list FILE.json] [--evaluator FILE.json] [--at EPOCH_MS] [--commit SHA] [--root DIR]
node tools/offline/replay.js run ID [--repeats 5] [--seed 1] [--needed 1] [--minimize] [--no-controls] [--json FILE]
node tools/offline/replay.js list | show ID | verify ID | remove ID | cleanup [--dry-run] | purge --confirm purge-all
```

The store root defaults to `<bed>/replays` (`~/.mc-player-offline/replays`, moved by `MC_OFFLINE_DIR` or `--dir-bed`; `--root` overrides). A checkout without `node_modules` borrows another one's through
`NODE_PATH`, as the other offline tools do. No lock on the bed is taken and no guard consulted, because nothing here starts a server or touches the game; the capture store has its own writer lock.

## The capture

**What is kept (player side, `player.json`).** The bag, position, food, tool tier and the nearby blocks the bot had loaded (cropped to 6 blocks around it, air omitted); the step history and
the bot's own attempts with the reasons it was told (`missing-tool`, what it needed); its telemetry flags; a contract summary of the trace; the policies and traps it had written down **that name a step in
the failure** (never its "own projects and wishes"); a reference to the campaign checkpoint (sequence, epoch, clock, digest and sizes; never a file or a token); the step list and the retry/mission
switches it ran with.

**What is kept apart (evaluator side, `oracle.json`).** The symptom definition, what the capture's own logs showed of it, and, when the capture comes from an offline bed, the ground truth: what each step
really does to the world, hidden state, the cause, and a random canary string. `capture.json` holds hashes, limits, every cut and every gap. `show` never prints the evaluator half.

**Bounds** (`LIMITS` in `replay-capture.js`; each cut is written into `truncated`, each hole into `gaps`):

| Limit | Value |
| --- | --- |
| One capture (three files) | 192 KiB; a bigger one is refused, never shrunk silently |
| The store | 12 captures and 4 MiB; the oldest go first, only **after** the new one is in place, and never when that would not make room (`store-budget`) |
| Free disk | a save is refused under 1 GiB free (`disk-low`), or when free space cannot be read (`disk-unknown`) |
| Reading a log | the last 512 KiB, at most 400 rows, 200 history rows, 200 attempts, 20 flags, 12 chains, 8 memories, 40 bag entries, 10 mobs |
| Writers | one at a time (the campaign store's exclusive lock; a dead owner on this machine is recovered) |

**Redaction**: the `brain/contracts` scrubber (secret-looking keys and values, chat-like text, emails, long tokens), plus Windows and Unix paths, IPv4 addresses and the live bot account names. Pattern redaction is a backstop and is not a
proof; the stronger rules are structural: only declared fields are copied, step and item names must match a strict pattern, memory comes only from Policies and Traps lines that name a step.

**Refused sources**: a link, a non-file, a credential-looking file (`.env`, `bot.local.env`, `auth-cache`, `*.key`...), anything inside `.minecraft`, `saves`, `MC-Player-live`. A store root inside those is refused, and a folder that is
not already a capture store and not empty is never adopted.

**Safe cleanup**: deletion happens only inside a store root that carries the marker, only for `rc-<12 hex>` folders and `.tmp-*` leftovers, a marked header is required, and unmarked folders, links and unexpected files are left for review. `purge` needs
`--confirm purge-all`. A save is written to a `.tmp-` folder and renamed into place; a kill leaves the earlier captures intact and a leftover that `cleanup` removes.

**The symptom is verified before the capture exists.** `buildCapture` measures the declared symptom on the attempts rebuilt from the source logs. If the logs do not show it, the capture is refused (`symptom-not-in-source`): there is nothing to reproduce.

## The replay

**Rebuild.** `rebuild` turns a capture into a scenario: a start state, the picker's step list (supplied, or inferred from the history), what each step does when run (the evaluator's physics when the capture carries them, otherwise inferred from the
attempts), the retry/mission switches, a horizon. **A rebuilt scenario is a hypothesis about the failure, not the failure.** The report says which parts were supplied and which inferred (`scenario.provenance`, `scenario.notes`).

**Simulator.** The real picker runs on a plain-object world with a fake clock. With `restartEveryMs` the simulator rebuilds the brain from its state folder between segments. The world, clock, ledger and random streams continue. Zero means a single segment.

Step costs keep the original Mulberry stream seeded with `seed`. Player choices such as leash targets use another stream seeded with `seed ^ 0x9e3779b9`. An extra walk can change the schedule without consuming duration draws. For sensitivity tests, `play` accepts a `playerRandom` function. Use fresh fixtures and run serially in each process. The simulator restores `Date.now`, `Math.random` and both environment variables even on exceptions and attempts to remove its temporary directory.

Replay rejects reported retry layer errors and missing or discarded checkpoints when an initialized retry layer reloads after restart. A valid checkpoint can restore zero holds. The evaluator still measures the symptom from the ledger. See the [E1 investigation](experiments/retry-445-replay.md).

**Symptoms** (`replay-oracle.js`), both documented failures of this project:

| Kind | Meaning | Source |
| --- | --- | --- |
| `repeat-failure` | A step is run again and again (at least `minRuns` unproductive runs in `windowMs`, no productive run of it in between). A run is unproductive when it failed, or claimed success and the evaluator saw no gain; an unmeasured gain is "unknown" and counts as neither. | `docs/RETRY.md` (#445): a step the world said no to was retried every few minutes |
| `cycle` | A pattern of two or three steps repeats at least `minRepeats` times with no progress, optionally while a `goal` step that was due ran at most `maxGoalRuns` times (a diversion). | `docs/MISSIONS.md` (#444) and the hands-off guide: the iron trip was left again and again |

**Verdict.** `judge` over N seeded runs (default 5, at least 3, at most 50): `reproduced` only when the symptom shows in every run (`--needed` sets another share, explicitly). Rejection reasons, each with a detail:

| Code | Meaning |
| --- | --- |
| `symptom-not-in-source` | the capture's own logs never showed it |
| `step-missing` | the symptom names a step the captured step list lacks |
| `symptom-absent` | none of the replays showed it (for example the documented repair, #445's retry policy, switched on) |
| `unstable` | some replays showed it and some did not |
| `too-few-repeats` | fewer than three replays |
| `oracle-leak` | evaluator ground truth reached the player side |
| `vacuous-oracle` | a control that must not show the symptom did show it, so the symptom check cannot be trusted |
| `fixture-diverged` | the rebuilt start state differs from the captured one (listed in `stateDiff.initial`) |
| `run-cut-short` | a replay stopped at the step cap before its horizon, so silence may only mean "too short" |

**Controls.** Worlds in which the symptom must be absent are replayed too: the missing need supplied, a step that works and gains something, a cycle whose first step does not re-arm the next. The need-supplied control only
*asserts* absence when the capture supplied the physics (under inference nobody observed what success does, and the control reported the symptom present, which would have wrongly condemned the oracle). The `retry-on` control is informational:
it shows what the #445 policy does to this world, and is **not** evidence that anything is repaired (that is #467 and #468).

**State differences.** `stateDiff.initial` (rebuilt start against captured; empty unless something diverged), `stateDiff.final` (the first replay's end state against the capture, each entry with both values), `stateDiff.knownLoss` (what the
capture's bounds cut) and `symptom.comparison` (the captured and replayed measurements side by side).

**Smallest scenario.** `--minimize` removes one piece at a time (steps, bag items, flags, the terrain fixture) as long as the symptom shows in every probe seed, then binary-searches the shortest horizon, then confirms on every repeat. The result is
1-minimal (no single piece can go), not the global smallest, and it is reported with what was removed, what had to stay and the number of probes.

## The boundary between evaluator ground truth and player observations

* The player side is the repo's own picker. It is handed a **fresh deep copy** of whatever it asks the world for; the world's truth (real bag, hidden state, what a step does, the ledger) is a closure it never receives.
* Each step's "am I due" test is player side and reads only what the brain can read. What happens when a step runs is evaluator side.
* `crossings` counts every value that goes across, and each is scanned for the capture's random canary, **both when the bot reads it and when the evaluator publishes it** (a contract result carrying a `why` the bot never read was the case that made
  the first version miss a leak). Any hit rejects the capture (`oracle-leak`).
* The canary must not appear in `player.json` or the header; a save and a load both check.
* The verdict reads the **ledger** (what the evaluator saw: failure codes, measured gains), never the bot's return values, `G.stepWhy` or retry status. Test: a step that always claims success and gains nothing is still a stall (`falseSuccess`), while the
  bot's own account says it never failed.
* This is a design boundary inside one process, not a security sandbox: the player code is trusted code from this repo, and a hostile one could reach globals.

## Evidence

Local, no Minecraft, 2026-12-11, `NODE_PATH` pointing at the main checkout's `node_modules`:

* `node --test test/offline.replay.test.js`: **30 tests, 30 pass** (about 50 s). Related files run alongside (`offline.*`, `trace-replay`, `contracts`, `runlog`, `journal`, `autopilot.retry`, `reviewer/test/fixer.offline`): 20 files, all pass.
* **The documented stall reproduces repeatedly.** The #445 fixture (iron needs a stone pickaxe nothing makes; about 4 minutes between tries) was replayed on 5 seeds with the evaluator's physics and 5 with inferred physics: 5 of 5 each, 39 or 40 failed
  runs in 3 hours against 40 in the capture, all `missing-tool`. With `AUTOPILOT_RETRY=on` the same world gives 5 runs in 3 hours and the replay is rejected as `symptom-absent`.
* **The documented diversion reproduces.** The #444 fixture (stash and storage re-arm each other, the due iron step never runs): 5 of 5, 90 repeats in 90 minutes, `goalRuns` 0, goal due in the replay (unknown in the capture). The control that stops the re-arming is absent, as required.
* **Rejections that were exercised:** the repaired world, physics that do not fail, a step list without the failing step, two repeats, a capture that never showed the symptom, a symptom on the edge of what the jitter allows (`unstable`: it showed in 1 of 5 seeds on this machine; the test skips itself if the seeds ever agree), a leaking fixture (`oracle-leak`),
  an oracle that calls everything a stall (`vacuous-oracle`), a diverged start state, a replay cut short by the step cap.
* **Smallest scenarios:** the stall shrinks from 5 steps, 5 bag items and 1036 terrain cells over 3 hours to the iron step alone over about 150 minutes (19 probes, 5 of 5 confirmed); the cycle keeps both upkeep steps, the goal and the arming flag, over 20 minutes.
* Bounded disk, redaction, hash checks, retention, locking, killed saves, live-path and link refusal, cleanup and purge: one test each (the list in `test/offline.replay.test.js`).

Reproduce: `node tools/offline/replay.js demo --kind repeat-failure --repeats 5 --minimize` and `--kind cycle`, `--no-physics` for inferred physics.

## What is not proven (read before trusting it)

1. **No real failure has been captured or replayed.** Live data is out of bounds for this work, so both documented failures are synthetic fixtures built from `docs/RETRY.md` and the guide. They were written without the simulator, but the evaluator's physics in them are
   the fixture author's, so a reproduction shows the machinery works and the picker still has the documented weakness, not that a live capture would replay.
2. **It replays decisions, not physics.** The unit is a step: the picker's choices, cooldowns, the retry layer and the mission layer on a plain-object world. Stalls that live in the pathfinder, the terrain, the server's mobs or timing cannot be reproduced; the nearby blocks are
   used only by the retry layer's terrain sample. `stuck`, `pillar_failing`, ladder bobbing and the like need a different replay (the trial-server tools).
3. **A capture cannot see gains.** The logs say what a step reported, not what it put in the bag, so a false success (claimed, nothing gained) cannot be seen in a capture; only the replay's ledger sees it. `steps.jsonl` records step changes, not every run, so back-to-back runs
   of one step are expanded only from the contract results inside the row.
4. **Inferred physics test a model.** Without the evaluator's ground truth, what a step does is inferred from the attempts, success is assumed to gain nothing, a cycle is assumed to be steps that re-arm each other in the observed order, and the goal is placed after the upkeep it
   is starved by. The report says so on every such replay; the controls that depend on what was never observed are informational.
5. **The picker starts fresh.** A replay starts at the captured failure state with an empty cooldown table and no retry checkpoint. A stall that needs earlier history (failure counts, parked steps) to show is rejected as a non-reproduction, which is the honest outcome but may
   be a false negative. Only the step list, bag, tier, food, position, time of day and nearby blocks are rebuilt; the mission layer is not (its switch is recorded as off).
6. **Only two symptoms are defined** (`repeat-failure`, `cycle`). The other detectors' flags are captured as observations but have no replay oracle.
7. **Redaction is bounded pattern matching plus structure.** A new secret shape in a free-text field could slip through the pattern layer; the structural rules limit the text that can carry one. Nothing here makes a capture safe to publish.
8. **One-minimal, not minimal.** Removal is greedy and order-dependent. Horizon search is to the minute.
9. **The boundary is in-process** (above).
10. Nothing here touches the deployer's verdicts, the run cache, the campaigns or the acceptance worlds, and nothing connects it to the fixer yet: choosing among alternative decisions from a captured state is #467, gating repairs on experiments is #468.

## Lessons for the hands-off loop guide (kept here, not copied into the guide)

Transferable to any hillclimber:

* **A rebuilt scenario is a hypothesis, so build the rejection first.** A replay harness that can only say "reproduced" is a rubber stamp. The first test written was the one where the replay must say no (repaired world, healthy physics, missing step), then the negative
  controls (worlds where the symptom must be absent). A check that can never fail is not a check.
* **Verify the symptom in the source before you keep the capture.** Otherwise the loop spends its effort reproducing something the logs never showed.
* **Read the verdict from the evaluator's ledger, not from the agent's report.** An agent that believes its step worked is the normal case in a stall; the oracle must see the world's measurement.
* **A boundary is only as good as the places it is checked.** The canary scan first covered what the player reads; a secret handed to the player by publishing it to a channel it never read slipped through until a test put one there. Scan on both sides of the membrane.
* **A control that depends on something nobody observed must be informational.** Under inferred physics the "need supplied" control reproduced the symptom (success was assumed to gain nothing) and would have condemned a sound oracle. Keep one control that tests the
  oracle alone (a step that works and gains something), and assert the rest only where the world's truth is known.
* **Write the cuts down.** Every bound (rows, bytes, radius, entries) records what it removed, so a replay of a bounded capture can say how it differs from the original instead of looking exact.
* **Restore global state on the earliest failure path too.** The simulator patched the clock before it validated the scenario; a malformed one left the process with a fake clock. A test that throws at the very start found it.
* **Save, then evict.** Retention that deletes the old capture before the new one is safely in place turns a failed save into data loss.
* **Name what is inferred.** Provenance on every part of a rebuilt scenario (supplied, inferred, evaluator-supplied) is what lets a reader weigh a "reproduced".

Specific to this project: a picker-level replay can reproduce **decision** stalls (a failed step retried, upkeep steps starving a goal) cheaply and repeatedly with the real code; it cannot reproduce stalls that come from the world's physics, and the logs the bot keeps today
do not record gains, so a capture cannot tell "ran and brought nothing" from "ran and brought something" without help from the evaluator.
