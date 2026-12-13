# Gameplay Efficiency Optimization Handoff

Tracks each independent, measured optimization commit on branch `t3/optimize-minecraft-gameplay` (base `16ccf95`).

## Pass 1 — Search-scoped dig planning & targeted `blockUpdate` invalidation

- **Files**: `brain/nav/movements.js`, `brain/nav/navigator.js`, `brain/nav/reach.js`, `test/nav.pathfinding.test.js`, `docs/nav-pathfinding.md`
- **Measured impact** (`tools/nav-pathfinding-bench.js`, exact SHA-256/cost/node/tick parity vs `16ccf95`):
  - `dig`: 2670.9 ms -> 447.1 ms (**5.97x**), block reads 1,820,791 -> 116,579 (**15.6x fewer**)
  - `dynamic`: 296.1 ms -> 66.7 ms (**4.44x**), block reads 133,757 -> 24,009 (**5.6x fewer**)
  - `chunks`: 74.1 ms -> 20.8 ms (**3.56x**), block reads 33,430 -> 10,070
  - `blocked`: 46.5 ms -> 18.4 ms (**2.53x**), `shaft`: 8.9 ms -> 3.6 ms (**2.50x**), `climb`: 98.1 ms -> 60.2 ms (**1.63x**), `approach`: 33.9 ms -> 33.8 ms (1.00x, physics-bound)
  - Full `test/nav.*.test.js` + `test/pickup-navigation.test.js`: 226.1 s -> 84.2 s (191 pass, 0 fail, 1 skip)
- **Verification**: 11/11 in `test/nav.pathfinding.test.js` (added targeted invalidation, mid-search partial-burst invalidation/live tool cost, `getMoveJumpUp` height non-leak + live external break exclusions, and `detach()` hook restoration tests).

## Next hot spots to profile & optimize

1. Perception scans (`brain/memory/world/`, `brain/los.js`, `brain/senses/`, `brain/mining/sight.js`) — profile `tools/worldmem-perception-bench.js` and repeated `findBlocks` / `blockAt` / LOS scans.
2. Mining / gathering & navigation loops (`brain/mining/`, `brain/autopilot/mining.js`, `brain/autopilot/timber.js`, `brain/nav/doors.js`, `brain/nav/navigator.js` `standCells` / `rescanDoors`) — profile repeated perception scans and wasted path recomputation.
