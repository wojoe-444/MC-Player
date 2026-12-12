# Benchmark blind spots and regression challenges (issue #469, roadmap #439 R5)

Status 2026-12-12, built on `main` at c8c15bf: **opt-in, standalone, offline.** `tools/offline/blindspots.js` compares what short tests said about a commit with what a longer campaign of the same
commit showed. It names the failures the short tests covered and passed (blind spots) and turns each into a **versioned, quarantined regression challenge**. Calibration uses positive and
negative controls on development seeds. An independent review comes after that. It starts no Minecraft, no server and no bot. It reads no live data, opens no network connection and never touches
scoring (`tools/offline/lib/score.js`, `evaluation.js`, `evidence.js`, `pairing.js` are not imported; a test checks this). Read "What is not proven" before trusting it.

## Replaying the historical failure after repair

The results below describe the original policy. The [paired repair experiment](experiments/retry-445.md) replays both policies with the same check. Run `node test/retry-comparison.js` for the twelve-hour comparison and `node --test test/offline.blindspots.test.js` for historical calibration and the current negative case. The original evidence in `experiments/blindspot-469/` is unchanged.

The CLI demo runs the checkout. With repaired code it finds zero affected seeds and generates no challenge. Its existing exit code 1 means the demo did not confirm and calibrate a blind spot. Passing an old SHA to `--commit` labels a report only. To repeat the original CLI demonstration use the original checkout.

## The failure it found (historical production code)

**The retry policy's promise "wandering cannot retry a step for ever" (#445, `docs/RETRY.md`, "Bounded retries") holds for two hours and then lapses.** Its unit test ("wandering does not retry for ever",
`test/autopilot.retry.test.js`) passes, and a two-hour replay passes too. A twelve-hour campaign of the same code in the same world fails on every development seed:

| Run (6 development seeds, the real `goals.js` + `retries.js` + `retry.js`, retry on) | Worst 60-minute window after the first hour: unproductive `wood` runs, per seed | Check (at most 2 in any such window) |
| --- | --- | --- |
| Short test: 2 h, one segment | 2 2 2 2 2 2 | **pass** on 6/6 |
| Campaign: 12 h, a restart every 45 min (15 restarts) | 7 7 6 6 7 7 | **fail** on 6/6, onset at 145 min |
| Ablation: the campaign cut to 2 h, restarts kept | (counts not kept) | pass on 6/6, so the **horizon is necessary** |
| Ablation: 12 h without restarts | (counts not kept) | fail on 6/6, so restarts are **not necessary** |
| Negative control: the same world without the apple (no bag churn) | 2 2 2 2 2 2 | pass on 6/6 |
| Negative control: logs in reach (`wood` works) | 0 | pass on 6/6 |
| Positive control: retry off (the picker before #445) | 23 to 24 | fail on 6/6 |
| Positive control: retry shadow (records, never holds) | 23 to 24 | fail on 6/6 |

**The world.** This is a fixture. It uses real step ids, but the due-conditions and physics were written for the test. No log is within reach, so `wood` fails `no-target` every time (a desert, an ocean, a cleared plain). The bag also churns
routinely: an apple is picked and eaten every twenty minutes. The picker, the retry layer and its checkpoint are the production files, unmodified, played by `tools/offline/lib/replay-sim.js` on a fake clock.

**The mechanism**, pinned by a test on the pure core (`test/offline.blindspots.test.js`, "the mechanism"):
1. `wood` fails in a place, the bot walks 16+ blocks (a `route` change), the hold reopens and it fails again. After four reopens the hold is escalated: 45 minutes, and only a bag change reopens it.
   Up to here the code behaves as documented, and the unit test checks exactly this.
2. A failure that names nothing (`no-target` has no `need`) counts any **new kind** of item as a relevant bag change. A routine apple is one, so it reopens the escalated hold, as documented.
3. The next failure is not "the same" (the bag changed), so `retry.js` builds a new record (`mk`). If the first failing episode began more than `LIMITS.episodeWindowMs` (2 hours) ago, the record is **fresh**: episodes 1, reopens 0, escalation off,
   and route changes reopen it again. The bot then explores and retries at the unescalated rate until it escalates again, and the cycle repeats every time the episode ages past two hours.

A test shorter than two hours cannot see step 3. One exploratory run (jitter seed 1, 12 h, no restarts; not part of the evidence files) counted 40 failed `wood` runs and 22 retry explores, against 19 and 3
without the apple. **The code is not changed here.** Repairing it is a decision for #468 (gated repairs) with a review. Candidate repairs are to keep `reopens` when an episode restarts, or to require a bag change
that the failure named before an escalated hold reopens. Either one changes documented behaviour.

## Files

| File | What it is |
| --- | --- |
| `tools/offline/blindspots.js` | The command line: `demo`, `scan`, `generate`, `calibrate`, `review`, `list`, `show`. Exit 0 done, 1 a blind spot / a challenge left in quarantine, 2 refused. |
| `tools/offline/lib/blindspot-scan.js` | Pure. Record validation, `scan(shortTests, campaigns)`: blind spots, caught, uncovered, excluded (held out), invalid; the candidate reasons. |
| `tools/offline/lib/blindspot-challenge.js` | Challenges: `generate` (content-addressed, versioned, quarantined), `calibrate` (candidate, ablations, controls, problems), `review`, the store, the seed guard, the patch vocabulary. |
| `tools/offline/lib/blindspot-demo.js` | The demonstration above: the world, the check, the controls, and the run from records to a calibrated challenge. |
| `tools/offline/lib/replay-sim.js` | One additive option, `restartEveryMs`, plays a horizon as campaign segments: the brain is disposed and rebuilt from its own state folder, while the world, clock and ledger carry on. The default (0) leaves every earlier replay unchanged. |
| `test/offline.blindspots.test.js` | 13 tests (below). |
| `docs/experiments/blindspot-469/` | Evidence: the CLI transcript, the demo report, the calibrated challenge and the quarantined one. |

## Commands

```
node tools/offline/blindspots.js demo [--commit SHA] [--seeds dev-01,...] [--short-min 120] [--campaign-min 720] [--restart-min 45] [--root DIR] [--json FILE]
node tools/offline/blindspots.js scan --short FILE --campaign FILE [--json FILE]
node tools/offline/blindspots.js generate --spec FILE [--root DIR]
node tools/offline/blindspots.js calibrate ID [--seeds dev-01,...] [--by NAME] [--root DIR]
node tools/offline/blindspots.js review ID --reviewer NAME --verdict accept|reject [--notes TEXT] [--root DIR]
node tools/offline/blindspots.js list | show ID [--root DIR]
```

A checkout without `node_modules` borrows another's through `NODE_PATH`, as the other offline tools do. The store defaults to `<bed>/blindspots` (`~/.mc-player-offline/blindspots`, moved by `MC_OFFLINE_DIR` or `--dir-bed`).
`demo` keeps nothing unless `--root` is given. The full demo takes about a minute (6 seeds, 8 runs each, 12 simulated hours per long run).

## Records

**Short test**: `{ id, version, commit, partition, horizonMs, restarts, features[], covers[{ step?, symptom? }], pass, source? }`: one short check of one commit, what it covered, how long it looked, and the result.
**Campaign**: `{ id, commit, partition, horizonMs, restarts, features[], failures[{ symptom, onsetMs, seen: { present, of } }] }`. The symptoms use the #466 oracle's vocabulary (`repeat-failure`, `cycle`). `onsetMs` is the moment the
threshold was crossed (median over the seeds that showed it), that is, the earliest point at which a test running that long could have seen it.

`scan` matches by commit. A test of another commit says nothing about this one, so such a failure is reported as `uncovered`, with the tests that would cover it elsewhere. A blind spot's **reasons** are
the differences between the passing tests and the campaign. They are hypotheses, not causes:

| Reason | Meaning |
| --- | --- |
| `horizon` | the failure became visible after the longest covering test ended |
| `restarts` | the campaign restarted the brain; no covering test did |
| `world` | the campaign's world has features (declared names) no covering test has |
| `seeds` | the failure showed in only some campaign seeds; fewer seeds can miss it |
| `unexplained` | none of the above: the tests measure something other than the failure |

## A challenge's life

```
 scan ──> generate ──> quarantined ──calibrate──> calibrated ──review (independent)──> reviewed      (informational: changes no verdict)
                           ^             │ any problem         │ reject
                           └─────────────┴─────────────────────┘
```

* **Versioned.** The id is a hash of the content (scenario, check, horizons, restarts, controls, seeds, schema and generator version), so any change makes a new challenge. `lineage` is the blind spot, and `version` counts the challenges of
  one lineage in a store. Each calibration records the **code fingerprint** (a hash of the production files it ran and the harness), so a result is tied to the code it speaks for.
* **Quarantined** until calibrated, and again on any problem. The store keeps one folder per status (`quarantined/`, `calibrated/`, `reviewed/`), so a consumer that reads only `reviewed/` can never pick up an unstable challenge. A save
  writes the new file before it removes the old status copy. Nothing is evicted automatically (at most 64 challenges, 256 KiB each). A non-empty folder without the marker is never adopted, and a store inside a live game or bot folder is refused.
* **Calibration**, on every development seed:

  | Problem | Meaning |
  | --- | --- |
  | `vacuous` | a positive control (known bad) passed the check on every seed |
  | `oversensitive` | a negative control (known good) failed it on every seed |
  | `unstable` | a control, or the candidate, differed between seeds |
  | `not-reproduced` | the campaign of the code the challenge came from (same fingerprint) does not show the failure |
  | `run-cut-short` | a run hit the step cap before its horizon, so silence may only mean "too short" |
  | `oracle-leak` | evaluator ground truth reached the player side |
  | `flaky-history` | an earlier calibration of the same code and seeds gave different control outcomes |

  The candidate is run under the short test's conditions and the campaign's: `blindSpot` is `confirmed` (campaign on every seed, short on none), `absent`, `unstable` or `short-run-sees-it`. Each reason is then **ablated**: the campaign is replayed with that one
  difference removed. A reason is `necessary` when the failure disappears on every seed without it, `not necessary` when it stays on every seed, and unknown otherwise, or when the campaign does not show the failure at all.
* **Controls** use a closed vocabulary: `retry: on|off|shadow`, `dropSteps: [...]` (never the checked step) and `succeed: [...]` (a step's failure is taken out of the physics). A control is a fixed variant of the world or of a switch, used to calibrate the check.
  It is not an alternative decision from a checkpoint; that comparison is #467.
* **Review.** Only a calibrated challenge can be reviewed, and only by someone who is neither its generator nor its latest calibrator. Names are compared case-insensitively. This is an honour system, not authentication.
  Accept makes it `reviewed`; reject returns it to quarantine with the reason. **A reviewed challenge still changes no verdict.** Adopting it into the suite's scoring is a separate change to `score.js`
  that needs its own independent review. The challenge file says so (`scoring.affectsVerdicts: false`).
* **Held-out seeds stay out.** Calibration seeds must be development worlds (`tools/offline/worlds.js` `DEV`). Their world seeds serve as the simulator's jitter seeds. An `acc-*` id, or a seed in the frozen acceptance set, is refused (`held-out`).
  The scan never mines a record from the acceptance partition; it lists such records as excluded.

## Evidence

Local, no Minecraft, 2026-12-12, worktree at c8c15bf plus this change, `NODE_PATH` pointing at the main checkout's `node_modules`:

* `node --test test/offline.blindspots.test.js`: **13 tests, 13 pass** (about 40 s): the mechanism on the pure core; the scan (blind spot and reasons, caught, uncovered, other commits, held-out excluded, invalid, seeds,
  unexplained); seed refusal; generation (content-addressed ids, refusals); the pure control verdicts; the demo end to end on 3 seeds over 6 h (short passes, campaign fails on every seed after 2 h, horizon necessary, restarts not,
  controls as required, calibrated, review independence, flaky history); real vacuous and oversensitive calibrations; store safety and versioning; campaign segments in the simulator; no scoring imports; CLI exit codes; a code fingerprint that ignores line endings.
* `node scripts/run-tests.js offline. autopilot.retry autoretry trace-replay`: **21 files, 21 pass** (including the #466 replay suite, which runs on the changed simulator).
* `docs/experiments/blindspot-469/transcript.txt`: the full demo on 6 development seeds (table above). Calibration `cal-9cf578ab8b`, code fingerprint `ec24d7190cabf99f`, challenge `bc-e582f99e146e` calibrated. Also in the transcript:
  * a second challenge with an **unstable** threshold (24 runs an hour, which the retry-off control reaches on 4 of 6 seeds) is **quarantined** (`unstable`, `not-reproduced`);
  * a review of the quarantined challenge is refused (`not-calibrated`);
  * calibration on `acc-01` is refused (`held-out`);
  * a review by the calibrator is refused (`not-independent`).
  The calibrated and quarantined challenge files and the demo report are next to it.

Reproduce: `node tools/offline/blindspots.js demo` (add `--root DIR` to keep the store, then `calibrate`, `review`, `list`).

## What is not proven (read before trusting it)

1. **The campaign is a decision-level simulation, not a #452 campaign world.** No Minecraft server ran. "Campaign" here means the real picker and retry layer on a plain-object world for 12 simulated hours, in segments with restarts. The world
   (no logs, an apple every twenty minutes) is a fixture. Whether the live bot meets this pattern, and how often, is unmeasured. The bag does churn in play, but this exact cadence was chosen, not recorded.
2. **The "short test" is a replay at two hours, standing in for the suite.** The unit test makes the same claim and passes, but it checks a different, smaller sequence. The scan was fed records the demo wrote. No record from a
   real bed run or campaign exists yet (live data and servers were out of scope), so the scan has never read a real campaign.
3. **The check's bound (at most 2 an hour after the first hour) is derived from the documentation** (a 45-minute escalated hold). It is not a requirement anyone signed off. The finding is that the documented bound lapses after two hours. Whether
   five failed runs an hour on a treeless map matters in play (about 2 minutes of each hour spent on a failing step plus the explores) is a judgement for the reviewer.
4. **The retry layer is off on the live bots** (`docs/RETRY.md`). The failure is in production code, but not in production behaviour today. It matters the day the layer is switched on.
5. **Ablation covers horizon and restarts only.** World features have no automatic ablation; the controls cover them where a variant was written (`no-bag-churn`). The reasons are differences, and necessity is shown only for what was ablated.
6. **Calibration is per seed set and code fingerprint.** Six development seeds agreed on every control. More seeds can still find instability: the 24-an-hour threshold showed how close a control can sit to the line. The fingerprint covers
   the listed files, not every module `goals.js` loads.
7. **Review independence is an honour system** (names, not identities). Nothing stops one person from using two names.
8. **One symptom family has an onset.** `repeat-failure` reports when it became visible. `cycle` challenges can be checked, but they report no onset, so the scan cannot compare a cycle's onset with a test's horizon.
9. **No challenge has been adopted into the suite, and none should be without review.** The tool proposes; scoring is unchanged.

## Lessons for the hands-off loop guide

Transferable to any hillclimber (copied into `docs/guides/hands-off-loop-guide.md`):

* **A short test speaks only for its own horizon.** Any policy with a time constant (a window, a TTL, a decay, a cooldown, a retention period) has behaviour that starts after the constant elapses. List the time constants
  of what you test. A test shorter than the longest one cannot vouch for anything after it. Here, a 2-hour "episode window" undid a guarantee that every short check confirmed.
* **Compare short predictions with long outcomes by commit, and treat every difference as a hypothesis.** Horizon, restarts, world features and seed count are the usual suspects. Test each by ablation (remove one difference, see whether the
  failure goes) before you believe it. Here restarts looked suspicious and turned out not to be needed.
* **A generated test starts in quarantine.** It must fail a known-bad variant and pass a known-good one on every seed before anyone relies on it. A threshold that sits on the noise of a control (24 runs an hour against 23 to 24) is caught here and
  never reaches the suite.
* **Keep the generator, the calibrator and the reviewer apart, and keep all of them away from scoring.** A loop that can write its own tests and adopt them can also tune itself into passing. Proposals go in one folder; adoption is a reviewed change somewhere else.
* **Mine only the development partition.** A challenge built from a held-out failure carries the held-out set into tuning.
* **A fingerprint that ties a result to code must survive a checkout.** The first version hashed raw bytes; with `core.autocrlf` the same commit checked out elsewhere would have hashed differently, and "the same code gave different results" (flaky history) or "the source code no longer reproduces it" would have fired falsely. Hash normalised content.

Specific to this project: the retry layer's escalation is reset by the 2-hour episode window whenever a failure that named nothing sees a new kind of item in the bag. On a treeless map with normal bag churn, `wood` is
retried and explored for about five times an hour, indefinitely, instead of at most two.
