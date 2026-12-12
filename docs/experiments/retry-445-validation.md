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

## 2. Results

(Filled in after the runs; see below.)
