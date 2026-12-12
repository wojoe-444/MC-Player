# Guided detour series for #453 and #470

Development only. No held-out worlds. Run from the clean committed checkout in PowerShell.

```powershell
$env:NODE_PATH = 'C:/Users/walte/Downloads/MC-Player/node_modules'
node tools/offline/detour-series.js --dry-run
node --test --test-concurrency=1 test/offline.detour-comparison.test.js test/offline.detour.test.js test/offline.experience-route.test.js test/offline.experience.test.js test/travel.use.test.js test/travel.record.test.js
```

Dry run simulates RCON staging replies and compares the commands for both forks. Tests include archived development trace replay and synthetic corruptions. Neither verifies Minecraft behavior on the new courses.

During the next available offline bed slot, with the existing 1.21.6 bed set up, run once from the same shell.

```powershell
node tools/offline/detour-series.js --run-development
```

The command pins HEAD for all three campaigns. Allow 40 minutes plus cleanup and reporting. One shared 2400 s elapsed deadline covers all sessions, including startup. Gameplay limits are 90 s per pilot, 380 s for training and 480 s per probe. Synchronous setup, guard checks and cleanup can overrun the deadline. At most 15 server sessions, sequential. Existing lock, preflight, loopback binding and live-game monitor apply. Yield on lock conflict or guard failure. An error interrupts the series. Record partial results and skips without substituting courses or selecting retries.

## Fixed order and exposure

| Course | Flat seed | West edge | Side walls | Guided outside z | Probe |
| --- | ---: | ---: | ---: | ---: | --- |
| north-narrow | 453011 | -172 | +/-24 | -31 | route-revisit |
| south-wide | 453012 | -184 | +/-38 | 45 | route-revisit |
| sealed-west | 453013 | -178 | +/-30 | 37 | false-belief |

Each course gets two fresh reset pilots, a separate new training world and one pair from its own stopped checkpoint. No checkpoint or network crosses courses. Count one pair per course. These related designs share a controller and task family. Two revisits cannot establish general learning or statistical significance.

Four-high stone pockets close at x=-22. A=(-28,64,0) and B=(28,64,0). Both pilots and the initial training encounter must have a real plain failure, first obstacle hit and no memory use or arrival. Skip training if either pilot fails qualification. Only training receives the six survey goals printed by dry run, then the reverse walk to A. Require server-confirmed endpoints, passage around the declared west corner both ways and a verified round trip. Training starts its survey from the failed encounter. Forks start at the saved return position near A, which may differ from the pilots.

Both probes get only B through Navigator.goto, Reach, prefer and the production follower. Cancel at handback before terrain escalation. No scheduler, digging, scaffolding or autonomous route discovery. Retention includes both obstacle history and route knowledge. The observer relies on production waypoint labels.

For sealed-west only, after checkpoint reload while frozen, both arms replace air at x=-140, y=64..67, z=-29..29 with stone. Require all 236 replacements and six RCON block checks. This closes the only exit. A first dispatch from memory records one belief-act. No belief-update is inferred from handback. Correction remains unmeasured.

## Decision rules declared before play

Require normal harness integrity and verified exposure, identical saved world hash, player, world identity, exact server position, eight bread and matched staging. Baseline file hashes must agree. The only extra retained file is the travel network. Require exact trained routes and obstacles at reload. Reset must match the fresh hash, have only the four baseline files, load zero segments and obstacles and dispatch no memory or follower calls. Reject death, recorded edits, guidance in probes, missing observations, gaps over three seconds or goal disagreement.

Use parent RCON positions roughly every 450 ms plus the endpoint. Sum horizontal sample-to-sample distances from launch as a lower bound. Elapsed seconds end at the terminal reading. Report retained minus reset for both quantities. Arrival requires horizontal distance at most two from B centre and vertical error below 0.25. Keep the existing capped primary score unchanged. Two misses score 480 each regardless of travel.

* Count verified-arrival only for retained arrival with hit two, every directed vertex dispatched and settled, the correct outside corner observed during following and verified-route completion, against a first-hit reset miss. Require both unchanged courses for bothRevisits. Report reset-only arrival separately. Other outcomes are inconclusive.
* On sealed-west reject any arrival or crossing into the seal. Count stale-travel-cost only on two misses with a first-hit reset, retained hit two and dispatch of the first trained vertex, observed movement at least 32 blocks west of launch during following and at least 32 excess sampled blocks. This threshold exceeds ordinary motion to the nearby front wall. Otherwise the control is inconclusive. A false summary flag can also mean missing data. Never pool this control with the revisits.

Keep the printed workspace paths and final JSON. Each workspace contains course.json, reset-1 and reset-2 results, training evidence and, when completed, experiment/comparison.json alongside the unchanged generic report, plan, integrity log, forks and arm results. Only comparison.json applies the extra series checks. A generic report left behind after a failed audit is insufficient. Preserve negative results and all failures.
