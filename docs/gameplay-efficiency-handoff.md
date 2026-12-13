# Gameplay Efficiency Optimization Handoff

Tracks each independent, measured optimization commit on branch `t3/optimize-minecraft-gameplay` (base `16ccf95`).

## Pass 1 — Search-scoped dig planning & targeted `blockUpdate` invalidation (`230a983`)

- **Files**: `brain/nav/movements.js`, `brain/nav/navigator.js`, `brain/nav/reach.js`, `test/nav.pathfinding.test.js`, `docs/nav-pathfinding.md`
- **Measured impact** (`tools/nav-pathfinding-bench.js`, exact SHA-256/cost/node/tick parity vs `16ccf95`):
  - `dig`: 2670.9 ms -> 447.1 ms (**5.97x**), block reads 1,820,791 -> 116,579 (**15.6x fewer**)
  - `dynamic`: 296.1 ms -> 66.7 ms (**4.44x**), block reads 133,757 -> 24,009 (**5.6x fewer**)
  - `chunks`: 74.1 ms -> 20.8 ms (**3.56x**), block reads 33,430 -> 10,070
  - `blocked`: 46.5 ms -> 18.4 ms (**2.53x**), `shaft`: 8.9 ms -> 3.6 ms (**2.50x**), `climb`: 98.1 ms -> 60.2 ms (**1.63x**), `approach`: 33.9 ms -> 33.8 ms (1.00x, physics-bound)
  - Full `test/nav.*.test.js` + `test/pickup-navigation.test.js`: 226.1 s -> 84.2 s (191 pass, 0 fail, 1 skip)
- **Verification**: 11/11 in `test/nav.pathfinding.test.js` (added targeted invalidation, mid-search partial-burst invalidation/live tool cost, `getMoveJumpUp` height non-leak + live external break exclusions, and `detach()` hook restoration tests).

## Pass 2 — Perception scans, line-of-sight rays, mining `sight.look`, and `nav.standCells`

- **Files**: `brain/los.js`, `brain/mining/sight.js`, `brain/nav/navigator.js`, `tools/perception-sight-bench.js`, `test/perception-sight-opt.test.js`
- **What changed**:
  - `brain/los.js`: lazy face-offset probing in `blockVisibleFrom` (avoids 6 extra `Vec3` allocations when the center ray hits); shared stock 1.21.6 `WorldSync` air-skip view (`fastRayWorld`) and per-call live state-definition reader (`fastDefReader`, checking `getColumnAt` so unloaded chunks always return `null` and falling back on any `world` or `bot.blockAt` override); distance pre-filter + per-column reuse in `los.viewpoints`.
  - `brain/mining/sight.js`: removed redundant `isLiquid(b)` (`getProperties()`) call on every non-liquid cell in `look()`; added squared-distance sphere pre-filter before block reads; used `fastDefReader` to skip full `Block` construction for non-ore/non-liquid cells while preserving exact `exposed()` and raycast visibility checks.
  - `brain/nav/navigator.js`: delegated `visibleFrom` to `los.blockVisibleFrom`; hoisted `BAD_STAND` regex; added conservative `eyeTo` range pre-filter, per-column reuse, and `fastDefReader` empty/solid pre-filtering in `standCells`.
- **Measured impact** (exact SHA-256 hash parity on every workload):
  - `tools/perception-sight-bench.js` (real 1.21.6 Prismarine mine chunks, 9x25 timed runs + separate chunk-read profile):
    - `sight.look(ores)`: 1.425 ms -> **0.184 ms (7.73x)**, full chunk reads 3,670 -> **45 (81.6x fewer)**
    - `sight.look(liquids)`: 0.897 ms -> **0.113 ms (7.93x)**, full chunk reads 2,310 -> **15 (154x fewer)**
    - `los.viewpoints`: 0.949 ms -> **0.130 ms (7.33x)**, full chunk reads 1,971 -> **70 (28.2x fewer)**
    - `nav.standCells`: 9.321 ms -> **0.123 ms (76.0x)**, full chunk reads 3,814 -> **68 (56.1x fewer)**
    - `los.canSee(batch)`: 0.067 ms -> **0.049 ms (1.36x)**, full chunk reads 180 -> **29 (6.2x fewer)**
  - `tools/worldmem-perception-bench.js --profile` (on top of #548, exact digest match on all 4 scenes):
    - `open`: 2.636 ms -> **1.749 ms (-33.6%)**, full chunk reads 140,058 -> **30,816 (4.54x fewer)**
    - `cave`: 0.811 ms -> **0.796 ms (-1.8%)**, full chunk reads 31,041 -> **17,972 (1.73x fewer)**
    - `dense`: 3.340 ms -> **2.208 ms (-33.9%)**, full chunk reads 209,870 -> **72,745 (2.89x fewer)**
    - `churn`: 2.212 ms -> **1.310 ms (-40.8%)**, full chunk reads 143,095 -> **29,026 (4.93x fewer)**
- **Verification**: 110/110 pass across `test/los.test.js`, `test/safety.los.test.js`, `test/worldmem.*.test.js`, `test/mining.*.test.js`, plus 3/3 new adverse-control tests in `test/perception-sight-opt.test.js` (reference parity, buried ore/lava no-xray, unloaded chunk boundary, wall edit reactivity, custom `bot.blockAt`/`world.raycast` overrides).
- **Honest limits**: `fastDefReader` and `fastRayWorld` apply only to unmodified stock Prismarine 1.21.6 `WorldSync` + standard `blockAt`; custom/mock worlds still benefit from the distance pre-filters, per-column reuse, lazy face offsets, and removal of the redundant `isLiquid` property decode.

## Next hot spots to profile & optimize

1. Repeated perception scans and wasted path recomputation during autopilot mining & gathering (`brain/autopilot/skills.js`, `brain/autopilot/mining.js`, `brain/autopilot/timber.js`, `brain/mining/engine.js`, `brain/nav/doors.js`).
