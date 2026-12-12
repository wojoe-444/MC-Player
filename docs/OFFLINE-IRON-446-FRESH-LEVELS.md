# #446 | Sampling fresh levels after dry branches

## Protocol frozen before gameplay

Base 770747d. Keep the existing mission opt-in and retry shadow mode. Use one strategy. Prefer uncompleted safe headings at the registered foot. After two full, previously uncompleted 12-block branches in one step with no iron gain and at least one new visible surface block each, descend four rungs instead of eight. Four keeps the floor and ceiling samples disjoint for level tunnels. Otherwise retain normal extension criteria. Keep 24 branch records, the original eight-ladder readiness check, depth floor, deadlines, mission limits, guards and judge.

Compare with retained #533 runs 102420 and 103937. In order run dev-03, dev-01 and dev-02 once each on the same commit with fresh kept 900 s iron-shaft-round-trip trials. No interim tuning. Dev-02 is exploratory without a paired control. Hypothesis: closer spacing covers more distinct rock near the early levels and may improve discovery before the mission stalls.

Measure distinct iron-step ledger dig positions overall and in the prior report's retrospective height band, coordinate overlap, and distinct adjacent positions outside the excavation as a geometric proxy only. Separately count distinct solid blocks with line of sight beside, above, below or ahead of newly cleared tunnel cells after entry and distinct iron blocks observed there or in normal visible vein scans. These samples cover returned branches only. Report ore digs, raw inventory pickup, loaded returns, verified smelt credit, judge, stalls, deaths, pillars, flags and guard events separately. Do not infer absence of ore from an empty sample or improvement in success rate from a single run.

## Results, 2026-12-12 UTC

**Dev-03 changed from fail to pass with four verified ingots. Dev-01 kept its pass but delivered one fewer ingot and took 205 seconds longer to pick up iron. Dev-02 failed before pickup.** No trial completed the 16-ingot mission. Two passes in three development worlds do not establish a rate or justify rollout.

Frozen candidate 4135ddab7a18f57661e34494133d9ce4f51b4b25, retained [#533 evidence](OFFLINE-IRON-446-9e82655-vs-428741e.md) at 428741ef8c606e04acc5e0b43549fe94ba830451. Run IDs start with iron-shaft-round-trip-20261212-. A slash in the coverage columns separates all heights from the retrospective manifest range. A dash means unmeasured.

| World / run | Judge | Digs | Adjacent positions | Visible blocks | Visible iron | Ore dug | Raw picked up | Loaded returns | Verified ingots |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| dev-03 retained 102420 | Fail | 349 / 172 | 1074 / 528 | - | - | 0 | 0 | 0 | 0 |
| dev-03 105958 | Pass | 360 / 292 | 1090 / 873 | 1223 / 1031 | 4 | 4 | 4 | 2 | 4 |
| dev-01 retained 103937 | Pass | 165 / 155 | 510 / 469 | - | - | 3 | 3 | 2 | 3 |
| dev-01 111513 | Pass | 376 / 366 | 1132 / 1078 | 1325 / 1313 | 4 | 2 | 2 | 1 | 2 |
| dev-02 113029 | Fail | 390 / 333 | 1180 / 969 | 1231 / 1207 | 0 | 0 | 0 | 0 | 0 |

### What changed in the search

Join each bot ledger d row to the latest steps.jsonl start at or before its timestamp. Keep iron and deduplicate xyz. All five dig counts equal their distinct counts. Rewalking a corridor can still waste time without duplicating a dig. Take the six face neighbours of each dig, union them and subtract the dig set for the adjacent column. Filter each final set by Y only for the second number. Dev-03 shared 138 / 99 digs and 428 / 298 adjacent positions with its control. Dev-01 shared 140 / 130 and 425 / 384 respectively.

For direct exposure, union ironViews[].views in autopilot-state.json. The agent checks sight after entering a cut where the previous head or foot block was solid. It samples the two sides, front and corresponding floor or ceiling. A front block can be dug later. Removing all iron-step digs leaves 941, 1017 and 947 distinct sampled blocks respectively, all in the corresponding adjacent sets. On dev-03 and dev-01, 828 and 894 visible positions respectively fell outside both the retained dig set and its adjacent positions. This establishes spatial novelty relative to the old excavations. It cannot reconstruct where the retained bot looked. Visibility here means a clear interaction ray, without a camera angle test. A previously seen cave block can enter the sample. No claim of first-ever visibility.

Union ironViews[].ores separately. It includes the normal sight-checked vein scan before harvest filters. Direct corridor breaks, shaft work, interrupted branches and views between checks can escape sampling. Only completed tunnel calls get a record. The 24-record cap did not bind. Freshness for choosing a drop compares branch observations at that shaft foot. A partial corridor remains eligible for completion. If all legal directions are complete, the first walk can repeat to advance the existing empty-walk counter. No extra second walk is allowed into a completed heading.

### Outcomes and stalls

- **Dev-03** spent 619 s on iron, versus 615 s retained. It sampled Y48, 44, 40 and 36. The west branch at 36 showed four iron blocks at 37. Raw inventory rose to one at 504.2 s, three by 516.2 s and reached the surface at 531.9 s. A second trip recovered one at 642.4 s and surfaced at 655.2 s. Checked smelts at 11:09:34 and 11:11:16 consumed three and one raw, gained matching ingots and used one coal each. At Y36 the west corridor took multiple visits to finish. A later 12-block north walk exposed zero new blocks. The normal eight-rung extension then led to Y28, followed by 24 and a foot at 20. Sixteen branch records. Active in extract with four credited, no cargo, three runs without progress, one interruption and one displacement. The retained run reached Y8, ran short of ladders and exhausted the six-run progress limit.
- **Dev-01** spent 573 s on iron versus 355 s retained. Fifteen branch records across Y48 down to 24 in steps of four. Two visible floor ores at Y47 were below the Y48 foot and excluded by safeOre. At Y40 the agent went west and north, missing the retained south discovery. At Y32 it recovered the same two blocks as the retained second load. Raw appeared at 598.7 and 604.7 s and surfaced at 620.4 s. The 11:26:03 checked smelt consumed two raw and one coal and gained two ingots. Wood-stock took 57 s. Active in extract with two credited, no cargo, one run without progress, zero interruptions and one displacement. Retained first pickup was 393.6 s. That run stalled on re-entry and storage after banking three.
- **Dev-02** spent 592 s on iron. Fourteen branch records from Y48 through 28, foot at 24. A west branch at 36 failed clearing after 11 blocks. Completing it later sampled only eight blocks. No sampled visible iron, ore dig, pickup or checked smelt. The checkpoint failed after six runs without progress, zero interruptions and zero displacements. A further iron step finished and storage-room took the final 68 s. The progress cap stayed in force.

### Safety and limits

Every run had minimum sampled health 20, zero deaths, zero standing pillars and one surface-block flag. Below are additional flags. Gate violations were all torch spacing, with zero blocks.

| Run | Weight | Additional flags | Gate violations |
| --- | ---: | --- | ---: |
| 102420 | 2 | torch spacing | 5 |
| 105958 | 4 | cannot harvest, stone with torch | 3 |
| 103937 | 9 | torch spacing, two repeated failures, pillar attempt | 27 |
| 111513 | 6 | torch spacing, five timeouts ending on wood-stock, pillar attempt with four jumps and two placements | 7 |
| 113029 | 2 | torch spacing | 4 |

The candidate increased local coverage at the cost of sampling fewer deep levels before the same failure limit. Direction changes can also bypass productive locations. Development trials with native randomness confound timing, spacing, heading and preparation. No held-out or other-scenario evaluation, live play, paid calls, deployment or score changes. #446 remains open.

### Reproduction

Run the following separately with world set to dev-03, dev-01 and dev-02, in that order.

~~~powershell
$env:NODE_PATH = $env:MC_OFFLINE_MODULES = 'C:/Users/walte/Downloads/MC-Player/node_modules'
$env:MC_OFFLINE_VENDOR_MODULES = 'C:/Users/walte/Downloads/MC-Player/vendor/node_modules'
$env:AUTOPILOT_MISSIONS = '1'
$env:AUTOPILOT_RETRY = 'shadow'
$sha = '4135ddab7a18f57661e34494133d9ce4f51b4b25'
$world = 'dev-03'
node tools/offline/bed.js baseline --commit $sha --scenarios iron-shaft-round-trip --set dev --world $world --repeat 1 --fresh --keep --modules $env:MC_OFFLINE_MODULES --vendor-modules $env:MC_OFFLINE_VENDOR_MODULES
node --test test/autopilot.mission.picker.test.js test/autopilot.mission.test.js test/autopilot.retry.picker.test.js test/fix-flag-custom-shaft-round-trip.test.js test/fix-step-iron.test.js
~~~

89 focused tests passed before gameplay. A further test covering the history bound, protected wall, fresh heading and immediate cargo return brought the total to 90 passing with no skips. No gameplay changes between trials or afterward.

| World | Terrain / seed | Height range used after play | Fixture prefix | Condition |
| --- | --- | --- | --- | --- |
| dev-03 | hills 1522 | 27-54 | 38298541c01b | 61a3b3ea10a9b4ba |
| dev-01 | flat 1082 | 24-53 | 83b9a5356ee6 | 4a639f1ea4907015 |
| dev-02 | meadow 1355 | 28-50 | 65448e643745 | 5101dbf06a18f564 |

Paired manifests matched apart from code and run key. Bed e3c6f82de4, Ozo profile b7b67a868b2a, seed files 5fb0484c687c, Minecraft 1.21.6, Node 22.23.5, OpenJDK 21.0.7, Mineflayer 4.39.0. Three fresh standalone localhost runs from 10:59:57 to 11:45:40 UTC with standard lock, closed-client and resource guards. Limits 900 s, sampled ends 901, 903 and 901 s. No skips, cache hits, aborts, fixture or infrastructure errors. No remaining lock or matching child found.

Evidence under ~/.mc-player-offline/runs/<run-id>/ includes manifest.json, result.json, samples.jsonl, steps.jsonl, flags.jsonl, bot-shared/ledger, bot-shared/registry.json and bot/brain/state/ with autopilot-state.json, autopilot-missions.json, journal and gate-log.json. Baseline summaries under ~/.mc-player-offline/baselines/ start with 4135ddab7.
