# route-pocket-v1 ? development protocol (#449, #453)

Run `node tools/offline/detour.js` with NODE_PATH set to the shared dependencies from a clean committed tree. This separate opt-in command uses the route bed, fresh Peaceful flat seed 453001, OzoOffline, eight bread, fixed daylight, normal view distance and navigator defaults. No policy or scoring changes to route-wall-v1.

A (-28,64,0) faces B (28,64,0). Four-high stone closes a pocket at x=-22 between z=-32 and 32. The sides run west to x=-180, beyond the initial view. Border diameter 480. A successful walk must initially go away from B. Only the server stages the course. After staging, no teleport, digging, placement or supplied route records. Stop when production prefer declines, before terrain-changing escalation. This tests a navigator decision under a controlled task, without scheduler or autonomous discovery.

1. Two independent new reset-only worlds, one ordinary Navigator.goto(B) each. Both must miss B, enter prefer with a real retryable plain failure and zero prior hits, record hit one, and dispatch no memory. A plain arrival or missing decision disqualifies the course. Death, edit, dirty reset, missing observations or infrastructure error invalidate evidence. Report both pilots including failures. Yield on guard/lock failure.
2. Only after qualification, start fresh, require the same first failure, then give training-only survey goals (-100,0), (-186,0), (-186,-39), (-100,-39), (-10,-39), B and reverse to A. Require ordinary non-escalating walks, server arrival at each, samples around the west end both ways, and a connected round-trip verified route from A to B. No synthetic obstacle, forced failure, planner tuning or hand-authored network.
3. One matched pair from that checkpoint. Same goto(B) and stop rule in both. Require first-life reset hash and files, zero segments and obstacles, no memory use. Retained must reload the trained directed geometry and obstacle, encounter hit two, dispatch every stored vertex in order through production prefer, finish via verified-route and pass the west end during use. Verify server arrival within two horizontal blocks of B centre and vertical error <0.25. Plain success is no evidence of reuse. Record all outcomes, including failure and handback. Sample RCON roughly every 0.5 s and at endpoints. Keep existing capped seconds (480), secondary measures and exclusion rules. One development pair cannot establish improvement.

Use at most 1200 seconds total gameplay. Report skipped stages. No acceptance worlds, external model calls or deployment.

## Field result, 2026-12-12

Protocol committed at d9a89d9 before measurement. All five runs at 37f76e95de432e8bd27cb2824168b090ff8b9c1f, based on 6c25340. Build digest f272126e43338822714575d1858c3b77523a77869ef7675f9046caedb23609cb. Normal lock, preflight and live-game monitor, Java 1.21.6 on 127.0.0.1, offline Ozo profile. No skipped runs, deaths, recorded edits or paid calls. Total measured gameplay 253.63 seconds. The bed lock was free after the run.

| Stage | Seconds observed | Server positions | Result |
| --- | ---: | ---: | --- |
| Fresh reset 1 | 3.64 | 9 | No path, first hit at x=-22.5, no dispatch from memory |
| Fresh reset 2 | 3.65 | 9 | Same failure, both pilots qualified |
| Training | 160.34 | 353 | No path, first hit, then all 12 guided legs walked. Six outbound segments verified by returning |
| Retained | 83.26 | 183 | No path, second hit, six legs chosen by prefer, 46/46 vertices dispatched and settled successfully, B at (28.5,64,0.5) |
| Matched reset | 2.73 | 7 | No path, first hit, stopped at (-22.66,64,0.50), no memory use |

Both forks started at (-28.5,64,0.5) with eight bread. The audit matched world bytes and first-life reset hashes. The only learned file was the travel network. Reset loaded zero obstacles and segments, then wrote its own single obstacle. Retained reloaded the exact training content. Four server samples during following put it beyond the west end at z below -32. No replans or invalidations occurred.

**One cluster, inconclusive.** The existing score charges reset 480 seconds for missing B, a 396.74 s capped difference. That is a failure penalty. Reset stopped after 2.73 s when prefer declined and the driver cancelled escalation (reported as aborted). There is no measured 397 s speedup, interval, placebo or evidence about ordinary digging, the scheduler, autonomous discovery, blocked-edge recovery or other worlds. Both prior obstacle history and route knowledge differ between arms. The fork starts about one block west of the pilot start. Vertex attribution reads the production follower label and checks the actual target against the directed line. A label change would require revisiting the observer. Walker logs included the existing punycode and physicsTick listener warnings.

[Evidence](experiments/2026-12-12-detour-37f76e9/) contains the full event streams, run metadata, network files, plan, fork audit, integrity log and unchanged scorer output. Home paths abbreviated. Original workspace under ~/.mc-player-offline/route-dev-QxTqXQ. World bytes are omitted, so archive checks rely on the recorded hashes and server readings. Run `node docs/experiments/2026-12-12-detour-37f76e9/verify.js` to reconstruct the dispatches independently from the stored lines and check the five traces. Each key hashes JSON of [mode, ordered points] with SHA-256. The generic text exposure check uses the exact point arrays. The count of 46 measures waypoint calls within one decision.

Validation with NODE_PATH set as above used `node --test --test-concurrency=1 test/offline.detour.test.js test/offline.experience-route.test.js test/offline.experience.test.js test/travel.use.test.js test/travel.record.test.js test/travel.plan.test.js test/travel.model.test.js test/travel.module.test.js` (118 passed).
