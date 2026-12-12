# Independent validation of the #445/#469 retry repair (6d7c351 against 2603010)

Validator: a test sub-agent, not the author of the repair. Local only: no server, no live data, no held-out worlds, no paid calls.

## 1. Prespecification (written and committed BEFORE reading `brain/autopilot/retry.js`, `retries.js` or the repair's tests)

Read before writing this: `CLAUDE.md`, `docs/RETRY.md` (repair version and its diff), `docs/BLINDSPOTS.md` (the original failure),
`docs/experiments/retry-445.md` (the author's claims), and the harness only (`tools/offline/lib/replay-sim.js`, `blindspot-challenge.js` `runOne`, `blindspot-demo.js`).

### Harness

The production picker (`brain/autopilot/goals.js` + `commit.js` + `retries.js` + `retry.js`) played by the unmodified `tools/offline/lib/replay-sim.js` on a fake clock, 6 development jitter seeds
(the `dev-01..06` world seeds, as calibration uses). Time-varying worlds (a resource that comes back) are expressed in the test as evaluator-side getters on the scenario object
(`physics[step].fail`, `world.cells`) read against the simulator's fake clock; the simulator itself is not edited. Policies compared: repaired (checkout), parent (`test/fixtures/retry-5386a8e/`,
checked against the git blobs at 2603010), `off`, and deliberately broken mutants, each in a disposable copy of the harness.
The #469 judge (`CHECK`, challenge `bc-e582f99e146e`) is not edited; my checks are additional and live in my own test file.

### Metrics (all read from the evaluator's ledger, never from the bot's self-report)

| Id | Metric | Pass |
| --- | --- | --- |
| M1 | Bound: worst number of unproductive runs of the failing step in any 60-minute window after the first hour (the #469 measure, applied to whichever step fails) | <= 2 on every seed |
| M2v | Recovery latency when the resource comes back **visibly** (a named/relevant bag gain, or a log in the terrain sample at the bot): reappearance to the first successful run | <= 10 min on every seed |
| M2i | Recovery latency when it comes back **invisibly** (the step would now work, nothing the bot can see changed) | <= 65 min (escalated hold 45 min, 60 min cap, scheduler slack) on every seed |
| M3 | Starvation: longest gap between `storage` runs after the first hour, and storage runs per hour; same for a second chore with a real effect | gap <= 30 min and >= 1 per 60-min window; repaired count >= 0.85 x the parent policy's count in the same scenario |
| M4 | Restarts: M1 and M2 with restarts every 45 min (the #469 cadence), 7 min (frequent) and 46 min (just past an escalated 45-min hold) | as M1/M2 |
| M5 | Broken policies: each mutant below must fail at least one of M1/M2/M3 on at least one seed, and the repaired policy must fail none | detection |

### Cases

* **C1 varied churn** (`wood` fails `no-target`, no log anywhere): (a) the original apple every 20 min (baseline, must reproduce the author's 2/hour); (b) a **new kind** of item every
  20 min, never seen before (bread, carrot, string, bone, feather ...), so "new kind" fires every time and the bag grows; (c) two churn sources on co-prime cadences (7 and 13 min) changing counts
  and kinds; (d) 24-hour horizon (outlives any window of 2 h or of 12 h).
* **C2 non-wood failures** under the same churn: `coal` failing `no-target` (unnamed), `iron` failing `missing-tool` naming `stone_pickaxe` (churn never supplies it), and `iron` failing `unreachable`.
* **C3 genuine recovery** after the step has escalated and is past the 2-hour window (resource returns at 3 h, 5 h and 7 h 20 min): (a) a step hands the bot `oak_log`; (b) logs appear in the
  terrain at the bot's position and `wood` starts working; (c) `wood` starts working invisibly; (d) `coal` starts working invisibly; (e) `iron` gets its named `stone_pickaxe`.
  After recovery, the resource disappears again: M1 must still hold for the second dry spell (the success must not leave the step unbounded).
* **C4 starvation**: C1(a) with `storage` and a productive `farm` chore (gains wheat every run); compare repaired, parent, off.
* **C5 restarts**: C1(b) and C3(a/b) at 45, 7 and 46-minute restarts.
* **C6 mutants** (written after reading the code, but the categories are fixed now): K1 the parent policy; K2 an escalated hold that ignores all early evidence (clock only); K3 a hold that never
  reopens at all; K4 a fix that applies only to step `wood`; K5 a checkpoint that is not restored after restart; K6 an "apple is junk" blacklist instead of a fix; K7 the episode window extended
  (2 h -> 24 h) instead of a fix.

### What would count as an objection

Any M1 violation in C1/C2/C5; a C3 recovery that misses M2 or never happens; a starvation pattern in C4; or a mutant that passes every check (then the checks are too weak, and I say so).

## 2. Results (2026-12-12, worktree at 6d7c351 plus this commit, Node with `NODE_PATH` at the main checkout's `node_modules`)

1008 runs: 168 groups x 6 development seeds. All runs reached their horizons, and no boundary leaks were reported. Per-seed numbers are in [retry-445-validation.json](retry-445-validation.json).
The evidence is decision-level simulation only: no Minecraft, no live bot, no held-out worlds.

**Verdict: the repair fixes the #469 mechanism and passes most prespecified checks. It does not yet keep the documented bound across restarts.** I object to treating
"stays within the bound across restarts" as proven (E1). There is also one regression against the parent, a documented trade-off whose cost was never measured (E2).

### What held (repaired policy)

| Check | Result |
| --- | --- |
| Original #469 judge, unchanged (`D.CHECK`, `D.scenario()`), 12 h, restarts 0 and 45 min | pass 12/12 (2 per hour), the same as the author's numbers |
| M1, C1 varied churn (apple, a new kind every 20 min, two co-prime sources), restarts 0 / 45 / 7 min, 12 h | 2 on every seed in every cell, **except two-sources at 46 min (E1)** |
| M1, C1d new kinds for 30 h | 2 on every seed |
| M1, C2 non-wood (`coal` no-target, `iron` missing-tool, `iron` unreachable), restarts 0 / 45 min | 2 on every seed |
| M2v, a visible sighting (wood) or a named bag gain (wood logs, iron's stone pickaxe), returning at 3 h, 5 h and 7 h 20 min | 0 to 0.2 min after the evidence on every seed, every cadence |
| M2i, invisible return (wood, coal) | 6 to 25 min (bound 65) |
| M1 in the second dry spell after recovery | 2, **except with 7-minute restarts (bag@5h: 6 on 1 seed; bag@7h20: 6 on 2 seeds), which is E1 again** |
| M3, storage and a productive `farm` chore | No starvation in any cell: the longest storage gap is 12.9 min (farm 17.1 min), there are at least 8 storage runs in every hour, and the run counts match the parent's within 2% (e.g. 131 vs 131). In these worlds the author's storage drop (104 to 95) does not appear. The extra `farm`/`use` steps make the step mix different from the #469 fixture, so this does not contradict that measurement. |

### Broken policies (M5): could they pass?

| Mutant | Caught by | Passes the unchanged #469 judge? |
| --- | --- | --- |
| K1 parent (5386a8e policy, blobs checked) | M1 everywhere churn is unnamed (5 to 7) | no (fail 12/12) |
| K2 escalated hold reopened by the clock only | M2v at 5 h / 7 h 20 (13 to 24 min); **not** at 3 h (7 to 8 min, under 10) | (no recovery in that judge) |
| K3 never reopens once escalated | M2 (no recovery at all) | M1 is 0 in every cell, so any check that only counts failures passes it |
| K4 the fix applied to `wood` only | M1 for coal no-target and iron unreachable (5 to 7) | **yes**, the judge only looks at wood |
| K5 checkpoint not restored | M1 with restarts (9 to 10); invisible without restarts | depends on restarts |
| K6 "apple is junk" blacklist on the parent | M1 under new-kinds / two-sources churn (5 to 7) | **yes, pass 12/12** |
| K7 parent with a 24 h episode window | M1 at 30 h (12), and under new-kinds (3) / two-sources (4) at 12 h | 9/12 pass (all 6 without restarts) |

So **the #469 challenge on its own cannot tell a repair from an apple blacklist or a wider window.** Some of the author's evidence comes from that challenge plus picker tests. The new cases separate all seven mutants from the repaired policy.

### Objections

**E1 (blocking for the restart claim): a restart in the gap between an escalated hold's expiry and its probe drops the hold.** `retry.js restore()` skips `r.blocked && r.until <= t`. The record goes, and with it
`episodes`, `reopens` and `escalated`. The next failure then starts a fresh episode, and route changes reopen it at the unescalated rate until it escalates again. The code predates the repair, but it is the same symptom (#469) through a different door.
Evidence, all on the production picker:
* prespecified C1/C5 cell, two churn sources, restarts every 46 min: **2 2 5 6 5 6**;
* prespecified C3 second dry spell, restarts every 7 min: 6 on 1/6 (bag@5h) and 2/6 (bag@7h20) seeds;
* E1 world (apple churn, a 6-minute chore that widens the gap), restarts every 50 min: **6 6 6 6 5 6**. At 0, 45, 46 and 47 min it stays at 2: the hit depends on restart phase.
* Attribution: D1 (keep an expired *escalated* record on restore, nothing else changed) gives 2 on every seed in all three. On a live bot a restart's downtime is longer than in this simulation, so the gap is wider.
  The author's own note ("check ... restarts at expiry") named this; it was untested.

**E2 (regression against the parent, documented but unmeasured): logs in view that cannot be cut reopen an escalated hold.** The `visible log` wake does not ask whether the log can be cut: banned logs, logs over six blocks up, a log-built house, a protected farm. The house case has logs in view 10 minutes in every 30 and **no bag churn**. Repaired: 6 6 6 6 6 4 per hour (7 with 45-min restarts). Parent: 2.
With D2 (an escalated record never starts a fresh episode) it is 3: the sighting itself costs about one run an hour, and the two-hour fresh episode doubles it. The trade-off "a positive sighting does not guarantee reachability" is in `docs/RETRY.md`, but its price, which exceeds the bound the repair restores, is not.
The time-toggled sighting stands in for the bot walking past a house. It is a model, not a measurement of the live wood step.

**Smaller notes.**
* The sighting and log-gain wakes are hard-coded to `wood` (`r.step === 'wood'`). For other no-target steps the only fast path after escalation is the clock (coal invisible return: 6 to 25 min, within M2i). `docs/RETRY.md` says so.
* K2 (clock only) passes M2v when the resource comes back early in a hold (3 h). The M2v check detects it only at 5 h and later.
* M3 cannot see starvation the author measured in their own fixture; my worlds differ (see M3 row).

### Reproduce

```
NODE_PATH=C:/Users/walte/Downloads/MC-Player/node_modules
node --test test/autopilot.retry.validation.test.js       # about 2 min: 7 pass, 3 todo (E1 x2, E2: the objections, printed as failures, not failing the suite)
node test/retry-validation.run.js > out.json              # the full matrix, about 20 min
```

`test/retry-validation.lib.js` holds the worlds, metrics and mutants. Mutants run from a copy of the harness in the OS temp folder; no production file is edited.
The evaluator-side getters are a test device: `replay-sim.js` reads `physics[step].fail` and `world.cells` on each use, so a getter can model a world that changes with the fake clock.

### What transfers

* Prespecify the cases and metrics and commit them before reading the fix (`551713f` here).
* Vary the irrelevant event, the failing step and the restart phase. One fixture can be passed by suppressing that one symptom: K6 passed the original challenge on 12 of 12 runs.
* Run deliberately broken policies. A check that no mutant fails proves nothing about the fix.
* State that must outlive a timer (escalation counters) must not be stored *in* the timer's record if a restore drops expired timers.
