# Mining, crafting and retry integration

Based on main at 9859252 (#633). Applied 101e656, b9e12c1 and 46f6098 in order as c68e0ce, 9c89fb3 and 2c78e2c. The [source handoff](mining-crafting-efficiency-handoff.md) describes the earlier versions.

## What shipped locally

- Kept the name matching, reversible crafting ledgers, chest coordinate lookup, inventory loops and stock world scans. Planner wood ranks now last one planning context. Ore requirements, chest role exclusions, reservations and recipe definitions are read live. Project polling still refreshes the graph in shadow mode even when a supply or daylight check skips reading the goal file.
- Dropped recipe book Map method replacement and the result index. A change inside a display bypasses Map mutation hooks. The live scan still stops at the first exact match and retains tag fallback. Pursuit reads recipes again on each query and shares inventory counts only within synchronous recursion.
- Keyed craft failures by the full ancestor path as well as ledger state, depth, count and item. A previously absent loop can appear under another parent. Charge skipped nodes to the original 4,000-node budget and traverse normally at its boundary. The reference comparison checks complete results including node counts and unknown outcomes across 1,372 cases.
- Ported the pending retry observation benchmark and the definition reader for stock 1.21.6. All 75 positions retain the stock sight test when loaded. Non-log positions can use a Vec3. Logs and custom sight readers still receive full blocks. Kept one shared log eligibility path including reach, inventory, harvest, ban, zone, no-dig and establishment checks. Rejected the six-neighbor shortcut since it makes hidden neighbors part of the visibility decision and assumes equivalence to the raycaster at edges and corners. No changes to shared LOS, retry modes, cache lifetime, scoring, thresholds or survival defaults.

## Replay and scope

Replay code fingerprint changed from 799d76798c6f2fd0 to 24e94d88efda1a1c because skills and retries are hashed. Recalibrate before using old current-code results. The frozen 5386a8e fingerprint remains ec24d7190cabf99f, computed with the historical file substitutions and normalized line endings from the comparison harness. No changes to the judge, file manifest, fixtures or simulator. The historical comparison runner copies an acceptance file, so only its code fingerprint was reconstructed. No held-out evaluation or live gameplay.

## Verification on Windows with Node v22.23.5

Set NODE_PATH to the existing MC-Player node_modules directory and RETRY_VALIDATION_JOBS to 1. Run node --test --test-concurrency=1 with the following test files under test/ (append .test.js to each name).

- 318 passed across crafting-queries-opt, craftplan-opt, tools-supply-opt, crafting, crafting.bulk, mining, tooltier, skillcontract, skillcontract.skills, skillcontract.trace, project.pursue, autopilot-perception-opt, gameplay-scans-opt, review-629-established-cache, review-iron-retreat-liveness, autopilot.retry, autopilot.retry.picker, autopilot.retry.wood, offline.replay and autopilot.retry.validation. The isolated retry harness exercised copied policies and mutants on development seeds.
- Focused runs after edits passed 20/20 (retries-observe-opt, craftplan-opt, crafting-queries-opt, tools-supply-opt, project.pursue) and 60/60 (mining, retries-observe-opt, review-629-established-cache, review-iron-retreat-liveness, gameplay-scans-opt). These runs overlap. The latter reconfirms mining after changing tier lookup. The tests cover the #629 sight overrides, #630 iron retreat, #631 unchanged-terrain protection and #632 live scans.

## Serial benchmark results

Run node on each script under tools/ against dc06eea and a disposable archive of 9859252 with the same four scripts copied in. The table uses milliseconds per workload, with the quieter baseline repeat after the first run showed large timing shifts even for controls. All 18 SHA-256 prefixes matched. No server or sustained gameplay speed is inferred.

| Script and workload | Base | Integrated | Output hash |
|---|---:|---:|---|
| crafting-queries-bench.js / names | 31.154 | 2.257 | 84afe2cea542801c |
| plan | 2.054 | 1.105 | 239acc18a92fe2a5 |
| maxFeasible | 0.459 | 0.162 | 9025afa24008c1e1 |
| decision simulation | 23.465 | 4.118 | b8512a1fad80ec07 |
| chests | 1.787 | 1.117 | 15a8b400997f50d1 |
| recipe book | 0.222 | 0.071 | 34902419096738d1 |
| craftplan-bench.js / ordinary | 7.000 | 3.215 | 72e4e611bd08ec66 |
| missing wood | 7.122 | 0.793 | e45deca7a9fbed09 |
| feasible kit | 0.214 | 0.084 | 63dae7982891169d |
| tools-supply-bench.js / minimumTool control | 0.378 | 0.354 | 98f42c3196a47069 |
| toolFor control | 0.479 | 0.324 | 9a056dc449fccb96 |
| mining tools | 0.988 | 0.359 | 278d23852369aa90 |
| supplies | 2.832 | 0.533 | eebbcf1c7a44aa60 |
| sky | 0.102 | 0.033 | 153c9dbcc7025ecd |
| torches | 0.104 | 0.031 | 38576924f34fcfc3 |
| pursue | 6.837 | 0.668 | fbae5b6250d3b0ae |
| retries-observe-bench.js / surface | 1.323 | 1.340 | cafdcf054197ae13 |
| tunnel | 1.836 | 1.808 | c52d5c4abe270d43 |

Retry timings are medians of three alternating baseline and integrated runs. Surface was slightly slower and tunnel slightly faster, within run variation. The reason to keep this change is fewer full chunk Block reads per begin, from 196 to 124 on the surface and 490 to 415 underground. Sky and torch reads went from 255 and 248 to zero. These counts exclude state ID reads. The retry fixture also checks changed blocks, negative coordinates, unloaded columns, custom sight and protection changes against the full Block path.

## Review follow-up

The benchmark timings above predate restoration of stable sorting for chest visits. On equal distances the previous hop now breaks ties as in the baseline. If every ore dig-time estimate is NaN, the chooser returns the first lowest-tier eligible pickaxe instead of throwing. See the [differential review](AUDIT-41AE80C-INVENTORY-CRAFTING.md).
