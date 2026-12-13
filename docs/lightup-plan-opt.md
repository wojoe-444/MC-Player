# Light-up greedy torch planning & scan optimization

## Root cause

Profiling `brain/lightup/plan.js`, `brain/lightup/world.js`, and `brain/autopilot/lightup.js` on real Minecraft 1.21.6 Prismarine cave/surface worlds and an open 3,600-cell cavern identified four major contributors to both total runtime and worst-case event-loop stalls:

1. **Per-candidate heap-heavy BFS floods (`P.plan`)**: Candidate filtering ran up to ~700–1,000 full level-14 3D BFS floods (`flood()`), each allocating a fresh `Map`, 15 bucket arrays, and thousands of `[x, y, z]` coordinate tuples, while re-querying `w.cost(x, y, z)` (and thus `bot.world.getBlockStateId`) on the exact same overlapping cave voxels dozens of times per plan, only checking `keepDark` after finishing the entire flood, and yielding only every 40 candidates (~50–72 ms stalls).
2. **Un-yielded O(max × Σ|cover| + max × |cands| × |torches|) greedy set-cover loop (`P.plan`)**: The greedy loop had no `await tick()` yields, re-checked `spaced(cd.c, stand, spacing)` against all existing torches on every iteration even though candidates already passed existing-torch spacing, re-evaluated `prefer(cd.c)` every iteration, and rescanned every candidate's full `cover` list against a `Set` every iteration (~160–183 ms single-turn stall on open caverns).
3. **Function-matcher `bot.findBlocks` in `brain/autopilot/lightup.js`**: Line 64 passed a JS function matcher `(b) => ...` at `maxDistance: o.r + 15, count: 4000`, forcing stock Mineflayer to scan every empty `SingleValueContainer` section and allocate `Block` objects for every palette entry (~42–64 ms synchronous stall at radius 55, larger at full radius 63).
4. **Repeated column lookups and empty-sky scans in `brain/lightup/world.js`**: `loaded()` cached only a boolean per chunk column, causing `sidAt()` to re-hash column keys on every voxel read via `WorldSync.getBlockStateId()`, and `sky()` stepped voxel-by-voxel up to `y=320` through empty `SingleValueContainer` air sections.

## Changes

- Updated [brain/lightup/plan.js](../brain/lightup/plan.js):
  - Added a strictly plan-local flat-grid flooder (`makeFlatFlooder`, bounded by `MAX_FLAT_VOL = 4,000,000`, falling back to `flood()` for huge sparse spans or unusual cost functions) that caches `w.cost()` once per voxel across all candidates in that single `plan()` call, uses a stamp-versioned `Uint32Array` + `Int32Array` buckets with lazy coordinate decoding, skips unused `nl === 1` bucket pushes, aborts immediately on the first `keepDark` hit, and records covered dark indices directly via a flat `Int32Array`.
  - Added a spatial bucket grid (`makeSpacingGrid`) for O(1) existing-torch spacing checks when `torches.length >= 16`.
  - Replaced repeated cover-set rescans in the greedy loop with an exact flat CSR inverted index (`dark -> candidates`) maintaining candidate gains incrementally in O(total edges) total work, precomputing `prefer(c)` once per candidate, marking newly crowded candidates directly against the just-chosen torch, and preserving exact strict-`>` earliest-candidate tie-breaking.
  - Tightened cooperative yield cadence (`tick()` every 20 candidates, before CSR/greedy, and every 8 greedy picks) to eliminate long event-loop stalls.
  - Replaced `[x, y, z]` tuple stack allocations in `connected()` with a flat `Int32Array` stack.
- Updated [brain/lightup/world.js](../brain/lightup/world.js):
  - Cached chunk column references in the snapshot-local `colCache` inside `makeWorld` to read `col.getBlockStateId()` directly without per-voxel string column keys, and skipped all-air `SingleValueContainer` sections in 16-block jumps inside `sky()`.
- Updated [brain/autopilot/lightup.js](../brain/autopilot/lightup.js):
  - Routed the existing-torch scan in `scanPlan()` through `fastscan.findBlocks` + `fastscan.blockIds` (falling back to the original function matcher when `bot.registry.blocksArray` is absent).

## Matched serial benchmark results

Windows x64, Node v22.23.5, `prismarine-world` + `prismarine-chunk` + `mineflayer` `blocks.js` on 1.21.6 chunks. Two alternating serial pairs (`ref`, `opt`, `opt`, `ref`) in fresh Node processes via [tools/lightup-plan-bench.js](../tools/lightup-plan-bench.js). Values are means of the two alternating runs (and worst single-sample max) in milliseconds.

| Scene / Metric | Before (mean / max) | After (mean / max) | Reduction | Parity digest |
| --- | ---: | ---: | ---: | --- |
| `prismarine-multilevel-cave` — `plan` | 508.65 / 625.10 ms | 27.51 / 35.20 ms | -94.6% | `1e7a02694a59f0f5` (match) |
| `prismarine-multilevel-cave` — `planMaxStall` | 50.74 / 72.44 ms | 2.20 / 5.27 ms | -95.7% | `1e7a02694a59f0f5` (match) |
| `prismarine-multilevel-cave` — `torchFind` | 46.06 / 63.92 ms | 0.65 / 1.15 ms | -98.6% | `1e7a02694a59f0f5` (match) |
| `prismarine-multilevel-cave` — `scan` | 45.51 / 63.05 ms | 23.86 / 38.81 ms | -47.6% | `1e7a02694a59f0f5` (match) |
| `prismarine-multilevel-cave` — `connected` | 8.72 / 16.93 ms | 5.77 / 10.32 ms | -33.8% | `1e7a02694a59f0f5` (match) |
| `open-cavern-3600` — `plan` | 683.27 / 793.81 ms | 46.27 / 52.28 ms | -93.2% | `e4611a33d3abea9f` (match) |
| `open-cavern-3600` — `planMaxStall` | 169.51 / 183.23 ms | 1.88 / 3.55 ms | -98.9% | `e4611a33d3abea9f` (match) |
| `surface-sky-scan` — `scan` | 13.10 / 16.32 ms | 5.27 / 7.54 ms | -59.8% | `60b721d5d257d2b5` (match) |

## Verification & reproduction

```powershell
$env:NODE_PATH="C:/Users/walte/Downloads/MC-Player/node_modules"
node tools/lightup-plan-bench.js --reference
node tools/lightup-plan-bench.js
node --test test/lightup.plan.test.js test/lightup-opt.test.js
```

Scope & limits: Offline synthetic Prismarine 1.21.6 cave/surface worlds and open cavern workloads; no live server or gameplay trial. No cross-tick caches; `costGrid` and `colCache` live strictly inside a single `plan()` or `makeWorld()` call. All `brain/autopilot/light.js` code remains untouched (previous Neon batch boundary).
