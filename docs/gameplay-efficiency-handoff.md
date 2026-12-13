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

## Pass 3 — Autopilot mining/gathering scans, `DoorTender.upcoming`, and duplicate vein-harvest scan removal

- **Files**: `brain/autopilot/skills.js`, `brain/nav/doors.js`, `brain/mining/engine.js`, `tools/autopilot-mining-bench.js`, `test/autopilot-perception-opt.test.js`
- **What changed**:
  - `brain/autopilot/skills.js`: precomputed `waterloggableIds` set so `S.isWaterish` skips `getProperties()` on non-waterloggable blocks; accelerated `S.hazardNear` with `los.fastDefReader(bot)` (only reading full `Block` for waterloggable candidates when `!water`, with early exit when `lava && water && sculk`); memoized `S.blockIds(RegExp)` (returning defensive copies); reused one `fastDefReader` across `S.seen` / `S.exposed` and `S.chopTree`'s 26-neighbor log BFS; wired `S.firstHit` and all `GoalLookAtBlock` goals (`S.lookAtGoal` in `approach`, `ensureTable`, `craft`, `ensureFurnace`) through `los.fastRayWorld(bot)`; hoisted `minimumTool` import.
  - `brain/nav/doors.js`: guarded `block.getProperties()` in `lowerOf` behind `B.isDoor(block.name)` and used `los.fastDefReader(this.bot)` in per-tick `upcoming()` so clear walking corridors allocate zero full `Block` objects while still detecting unindexed doors and ladder hatches live.
  - `brain/mining/engine.js`: avoided the back-to-back duplicate `sight.look()` liquid scan between consecutive ore digs in `harvest()` (keeping the immediate `hazardAt` check whenever the loop ends on `goalMet()` or `i === 39`, and keeping `mineOre`'s default `checkHazard = true` for `mineFloors`).
- **Measured impact** (`tools/autopilot-mining-bench.js`, exact SHA-256 parity vs `4e3dc65`):
  - `S.hazardNear(r=2)x3`: 0.262 ms -> **0.024 ms (10.96x)**, full chunk reads 375 -> **3 (125x fewer)** (waterlogged slab + lava + sculk verified)
  - `DoorTender.upcoming(x20)` (1 s walking): 0.209 ms -> **0.035 ms (5.99x)**, full chunk reads 560 -> **0** on clear corridors
  - `S.seen(ORE_RE)`: 0.247 ms -> **0.227 ms (1.09x)**, full chunk reads 93 -> **36 (2.58x fewer)**
  - `S.seen(LOG_RE)`: 2.383 ms -> **2.330 ms (1.02x)**, full chunk reads 130 -> **70 (1.86x fewer)** (wall time dominated by benchmark's mock `findBlocks`)
  - `GoalLookAtBlock(log)`: 0.364 ms -> **0.318 ms (1.14x)** (more savings on occluded targets where A* evaluates multiple in-reach cells, verified in unit test)
- **Verification**: 4/4 in `test/autopilot-perception-opt.test.js`, plus 80/80 across `test/autopilot-movement-waste.test.js`, `test/nav.doors.test.js`, and `test/mining.test.js`.
- **Honest limits**: `S.seen` wall time in `tools/autopilot-mining-bench.js` is bounded by the benchmark's linear `findBlocks` stub; in live Mineflayer `findBlocks` uses chunk section palettes, and `S.seen`'s own `exposed` + `canSee` work is cut 1.9-2.6x in full chunk reads.

## Pass 4 — Base light flood / `spawnable` scans, `senses` top-down scan, and per-tick `HazardGuard`

- **Files**: `brain/autopilot/light.js`, `brain/nav/hazards.js`, `brain/senses/index.js`, `tools/light-hazard-bench.js`, `test/light-hazard-opt.test.js`
- **What changed**:
  - `brain/autopilot/light.js`: hoisted `SIX` and `FLUID_RE`; reused a single `Vec3` cursor + per-slice chunk-column lookup inside `compute()` (resetting the column pointer after every `setImmediate` yield); avoided full `Block` construction for non-campfire light sources; checked `level(p) !== 0` BEFORE any block read in `spawnable(p)` and used `los.fastDefReader(bot)` so dark-spot evaluation skips full `Block` allocation on stock 1.21.6 worlds while preserving unloaded-chunk and override semantics.
  - `brain/nav/hazards.js`: used `los.fastDefReader(this.bot)` in per-tick `inDanger()` / `nameAt()` and eliminated duplicate `nameAt` + `bot.blockAt` reads in `pickExit()`.
  - `brain/senses/index.js`: memoized `air(stateId)` classification and reused one `Vec3` cursor + per-column `getColumnAt` lookup across the 61-cell vertical scan in `collect()`.
- **Measured impact** (`tools/light-hazard-bench.js`, exact SHA-256 parity vs `7a5d6c8`):
  - `light.compute+spawnable(65x65)`: 15.072 ms -> **7.949 ms (1.90x)**, full chunk reads 12,690 -> **2 (6,345x fewer; only campfires check `.lit`)**
  - `HazardGuard.inDanger(x200)+pickExit`: 0.261 ms -> **0.085 ms (3.08x)**, full chunk reads 889 -> **0**
- **Verification**: 32/32 pass across `test/light-hazard-opt.test.js`, `test/lighting.test.js`, `test/lightup.plan.test.js`, `test/fix-step-light-home.test.js`, `test/fix-step-light-home-walk.test.js`, and `test/fix-step-mob-farm-light.test.js` (including lit/unlit campfire, unloaded chunk non-spawnable, and custom `bot.blockAt` override adverse controls).
- **Honest limits**: `light.compute()` wall time is still partly governed by the BFS `Map` and bucket queues across ~17k lit cells (~7.9 ms split in 800-cell slices); `senses/index.js` `findBlocks` calls remain governed by Mineflayer's `findBlocks`.

## Next candidate areas (for Astra if continuing)

1. Audit `brain/nav/farmland.js`, `brain/nav/climb.js`, and `brain/nav/jump-guard.js` per-tick `bot.blockAt` reads (smaller per-tick counts than `DoorTender`/`HazardGuard`, easy to share `los.fastDefReader`).
2. Profile `brain/autopilot/plan.js` periodic `need()` checks (some run `bot.findBlocks` over 32-48 block radii on every plan pick).
3. Profile `brain/autopilot/lightup.js` `scan()` / greedy torch cover when lighting large dark bases (`r = 40+`).
