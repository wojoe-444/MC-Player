# World memory perception measurements

The observer skips full Block construction for ordinary air on Minecraft 1.21.6. The stock WorldSync raycaster still chooses every voxel and performs the original matching and shape intersections. State zero must be registered as air. The observer uses the original world for other versions, custom world classes, overridden raycast or block methods, and installations where the WorldSync module cannot be resolved.

This applies to the observation fan, vein following and remembered-cell probes. The memory model independently verifies line of sight and face lighting using the original bot. Interaction checks, mob sight, access policies, player and world identity, probe order, and production budgets are unchanged. No blocks, chunks or visibility decisions survive a read. No world methods are modified.

## Matched results

Windows x64, Ryzen 7 7700X, Node v22.23.5, prismarine-world 3.7.0, synthetic 1.21.6 chunks. The baseline was cd40548 with the same benchmark copied into an isolated directory containing its original world memory and LOS modules. Eight pairs ran in fresh Node processes with alternating order. Every pair had a lower mean sample time in every scene. Values are medians of the eight per-process means and p95s in milliseconds. Full block reads were counted separately by wrapping chunk getBlock in a profiling run.

| Moving scene | Mean before | Mean after | Reduction | p95 before | p95 after | Full reads before / after |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Open terrain, trees, cliff, river | 4.799 | 2.409 | 49.8% | 6.492 | 3.486 | 504,450 / 140,058 |
| Lit cave, dark alcove, hidden ore | 1.569 | 0.854 | 45.6% | 2.317 | 1.372 | 125,136 / 31,041 |
| Dense grove, fluids, ore wall | 5.313 | 3.402 | 36.0% | 7.060 | 4.477 | 585,979 / 209,870 |
| Repeated chunk unload, reload and edits | 4.964 | 2.255 | 54.6% | 7.078 | 3.146 | 484,523 / 143,095 |

Each scene used ten warmup and sixty timed samples with deterministic movement and a simulated two-second interval. Timing covers sample() alone. The production 160 rays, 24-block range, follow and probe limits were retained. The benchmark disables the wall-clock cutoff to equalize work. SHA-256 over all cell records and cumulative observer counters after every sample including warmup matched in all 32 comparisons. Each run checks that buried diamonds stay unseen and fails on observer errors or budget cuts.

A discarded sample-local block cache still needed 315,697 full reads on open terrain. Skipping air only in the fan needed 301,620. Extending that same shortcut to observer LOS probes brought this to 140,058 without a cache or reimplemented ray geometry.

## Reproduction and scope

Run from the repository root with the project dependencies available. The reference flag binds the original raycast on the instance to exercise the fallback in the same checkout. For exact baseline timings run the unchanged script against cd40548 as above. Compare digests by scene and keep profiling separate from timing.

~~~powershell
node tools/worldmem-perception-bench.js --reference
node tools/worldmem-perception-bench.js
node tools/worldmem-perception-bench.js --reference --profile
node tools/worldmem-perception-bench.js --profile
node --test test/los.test.js test/safety.los.test.js test/worldmem.model.test.js test/worldmem.observer.test.js test/worldmem.perception-opt.test.js
~~~

The focused suite exercises hidden mining, wall placement and removal, lighting, movement, unloads, world overrides, independent observers, ownership and isolation. The benchmark uses a minimal bot and real Prismarine world and chunk implementations. Absolute times vary with host load and garbage collection. No live server, network, persistent player data or end-to-end gameplay was used. Full reads exclude state-ID lookups. Non-air voxels incur an extra state lookup, so gains depend on scene composition. Parity covers these fixed workloads. With a real deadline the faster observer may finish more rays before a budget cut.
