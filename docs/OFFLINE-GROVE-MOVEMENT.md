# Grove movement trial, 2026-12-12

The opening wood step collected **11 oak logs in each run**. The candidate walked **24.26 sampled horizontal blocks**, down from **43.05** (44% less). It stood still between the first and last dig starts on each trunk. It still walked back toward the first stump for a late pickup.

## Matched runs

| | Baseline | Candidate |
| --- | --- | --- |
| Commit | `cd405485d3784a847f109218aa94dabce3befc54` | `6c50e90493fce9a038be7b99309edaa374484a55` |
| Kept run | `grove-fresh-start-20261212-223512` | `grove-fresh-start-20261212-224335` |
| First wood step, seconds | 46.451 | 40.804 |
| Horizontal distance during the step | 43.05 | 24.26 |
| Direction reversals | 3 | 1 |
| Distance during cuts at (9, 2) | 3.60 | 0 |
| Distance during cuts at (11, −6) | 27.96 | 0 |
| Oak logs acquired | 11 | 11 |

## Full trial

| Measure | Baseline | Candidate |
| --- | ---: | ---: |
| Bed checks passed | 7/8 | 8/8 |
| Elapsed seconds reported | 480 | 483 |
| Server walking distance, blocks | 168.96 | 115.41 |
| Jumps | 39 | 27 |
| Oak logs mined / picked up | 42 / 40 | 43 / 43 |
| Oak saplings picked up / used | 9 / 6 | 3 / 3 |
| Sticks picked up | 6 | 1 |
| Half-felled trees / floating log groups | 1 / 1 | 0 / 0 |
| Deaths / new pillars / weighted flags | 0 / 0 / 0 | 0 / 0 / 0 |

The server recorded 32% less walking and three more logs picked up. Both bots made the crafting table and both pickaxes. The baseline was still cutting at cutoff and failed the floating-log check. The candidate completed a second wood-stock step and moved on to coal. Server totals include different routes and later tasks. They cannot isolate the effect of batching.

**Secondary drops remain a limitation.** The candidate used all three saplings it picked up but replanted less often. The first sampled sapling was at 186.6 seconds versus 30.1 on baseline. Leaf decay, loot, pickup timing and position vary. One pair cannot establish equal sapling or stick yield, or how often the baseline leaves floating logs. The bed leaves game randomness uncontrolled.

The server figures come from the kept worlds' player statistics, using `walk_one_cm / 100`, jumps, mined, picked-up and used counters. Walking excludes other movement modes. Each completed offline world was copied to `kept-world` inside its run folder because the next standalone run reuses the server world directory. The bed checks come from `result.json`.

## Reproduction

I ran the following command once per SHA, baseline first, under the standard bed lock and live-client guards. Both standalone runs used Ozo, localhost Minecraft 1.21.6, Java 21, Node 22.23.5, the same borrowed dependencies, legacy flat seed 7, repeat index 0, and a 480-second limit. Both manifests have condition key `d5b25afc93efa195`. No campaign, held-out world, scoring change or override was used.

```powershell
node tools/offline/bed.js run --commit $sha --scenarios grove-fresh-start --set legacy --fresh --keep --json "$env:TEMP/mc-0161-$sha.json"
```

### Measurement

Use the run folders under `~/.mc-player-offline/runs`. In `bot/brain/state/telemetry/windows`, deduplicate samples by millisecond timestamp and sort by time. From the first wood step start up to the next step start in `runlog/steps.jsonl`, sum the Euclidean XZ distances between successive samples. Count turns over 120 degrees between successive displacements of at least 0.25 blocks. The cut intervals use the same calculation between the first and last oak log dig events at each trunk's XZ, excluding the last event timestamp. These intervals are subsets of the route.

The opening steps had 173 and 143 samples, with maximum gaps of 625 and 820 ms. Sampling misses some motion. The step times come from the wood outcomes in `runlog/trace.jsonl`. Log counts sum `n` for oak logs in `acquired.jsonl` during those steps. Navigation calls alone omit some movement. The full route includes travel, canopy work and pickup.

The first later wood-stock step covered **more** distance on the candidate, 42.96 blocks versus 27.40. Both worked through three more trunks with 16 log dig events. The baseline started at Y=64. The candidate started at Y=51 after a different mining route, reached the surface after 9.5 seconds and harvested a different trio. Within the three cut intervals the baseline moved 13.25 blocks and the candidate moved zero. Including all travel in both completed wood steps gives 70.46 blocks on baseline and 67.22 on candidate. These two steps do not cover the full trial.

### Scope and controls

The candidate checks dig permissions before approaching and again before digging. It skips connected groups containing protected logs so the remnant finisher cannot start on a protected tree. This can also leave adjacent unprotected logs standing. When a protected obstruction blocks a plain approach, the bot tries a new sightline and stops if the same obstruction remains after a stationary walk. General navigation retries are unchanged.

Batching applies to plain walks on level ground with four to six logs in one column and clear, soil-supported sides. A failed close walk falls back to normal approaches and pickup. The final wider pickup sweep remains available. The wood-stock test retains the original protected home coordinates as a refusal case and exercises reachable and unreachable controls outside the home box.

In the two-tree physics simulation, baseline and candidate collected 11 logs each. Total tick-by-tick XZ distance fell from 20.16 to 19.28 blocks, distance during cuts from 9.00 to 0, and navigation calls from six to four. The candidate replanted both stumps. Simulated drops fall vertically and use simplified collection physics. The simulation exercises the production navigator and pathfinder.

The focused suite passed 115 tests, including the fallback after a failed close walk. A broader overlapping run passed 268 tests covering navigation, tree farming, project restrictions and wood retries before that last test was added. Some tests ran during the server trials, so machine load was uncontrolled. To rerun the new coverage and the wood-stock controls, use the project's installed dependencies and run

```powershell
node --test test/autopilot-movement-waste.test.js test/fix-step-wood-stock-escalate.test.js
```
