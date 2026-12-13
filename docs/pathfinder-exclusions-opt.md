# Pathfinder `Movements.prototype` exclusion hooks optimization (`plan.js`)

## Root cause

`brain/autopilot/plan.js` patches `mineflayer-pathfinder`'s shared `Movements.prototype` (`exclusionStep`, `exclusionPlace`, `exclusionBreak`, and `getBlock`) so both autopilot and nav respect built blocks, berry-bush thorn margins, open water, and shelter roofs. Profiling real `mineflayer-pathfinder` `AStar` searches on 1.21.6 Prismarine terrain showed these patches **more than doubled** total A* search time (adding ~114 ms of overhead onto a ~104 ms, 788-node search):

1. **`Movements.prototype.exclusionStep` (called on every A* step candidate)**: Wrapped twice (`_origExStep2` -> `_origExStep`) and allocated an array `[[1,0], [-1,0], [0,1], [0,-1]]`, a closure, four `p.offset(...)` `Vec3`s, and **four full `bot.blockAt(..., false)` `Block` objects** per call to check adjacent `sweet_berry_bush` blocks (~60,000 full `Block` constructions per 788-node search).
2. **`Movements.prototype.exclusionPlace` (called on every bridge/scaffold candidate)**: Always allocated `p.offset(0, -1, 0)` and constructed a full `Block` via `S.block(...)` before even checking `block.name === 'water'`.
3. **`S.isEstablished` (called by `exclusionBreak`)**: Re-ran the `BUILT` regex on repeated block names, recompiled `new RegExp(a.blocks)` on every call when `zone.json` `allow` entries exist, and allocated closures in `nearList`.

## Changes

- Extended [brain/autopilot/fastscan.js](../brain/autopilot/fastscan.js):
  - Added `blockStateRange(bot, name)`, `isStateInRangeAt(bot, x, y, z, min, max)`, `hasAdjacentStateInRange(bot, x, y, z, min, max)`, and `isStockSBlock(S)`.
  - `hasAdjacentStateInRange` performs a live, zero-cache section palette check on interior cells (`lx, lz in 1..14`): when a chunk section is a `SingleValueContainer` or `IndirectPaletteContainer` containing no state in `[min..max]`, all 4 neighbor checks return `false` in O(palette) with zero `Block` or `Vec3` allocations. When a section contains the target block (or on chunk borders `lx/lz in {0, 15}`), it reads the 4 neighbor `stateId`s directly with zero `Block` or `Vec3` allocations.
- Updated [brain/autopilot/plan.js](../brain/autopilot/plan.js):
  - Merged the two `exclusionStep` wrappers into one, using `FS.hasAdjacentStateInRange` for `sweet_berry_bush` when `FS.canFastScan(bot)` holds (falling back to 4 allocation-free `bot.blockAt` checks otherwise).
  - Short-circuited `block.name === 'water'` in `exclusionPlace` and used `FS.isStateInRangeAt` when `FS.canFastScan(bot) && FS.isStockSBlock(S)` holds.
  - Memoized `BUILT.test(name)` and `zone.allow` `RegExp` compilation in bounded static maps and replaced `nearList`'s `.some()` closure with an indexed loop (still reading live `st.farm` / `st.tables` on every call — no stale cross-tick cache).

## Matched serial benchmark results

Windows x64, Node v22.23.5, `mineflayer-pathfinder` `AStar` + `prismarine-world` / `prismarine-chunk` 1.21.6. Two alternating serial pairs (`ref`, `opt`, `opt`, `ref`) in fresh Node processes via [tools/pathfinder-exclusions-bench.js](../tools/pathfinder-exclusions-bench.js) (1 warmup + 5 timed searches per scene). Values are per-run means (two-run average) in milliseconds.

| Scene (visited / len / cost) | Before (run1 / run2; avg) | After (run1 / run2; avg) | Reduction | Parity digest |
| --- | ---: | ---: | ---: | --- |
| `detour-walk-dig-false` (788 / 29 / 41.184) | 230.19 / 232.14 ms (231.17 ms) | 117.35 / 126.54 ms (121.95 ms) | -47.2% | `2a4f9e5cadb8b272` (match) |
| `detour-dig-and-place` (424 / 31 / 36.200) | 144.36 / 150.81 ms (147.59 ms) | 85.63 / 81.56 ms (83.60 ms) | -43.4% | `389a6fd658b685af` (match) |
| `long-berry-wall-detour` (692 / 31 / 40.385) | 208.61 / 208.98 ms (208.80 ms) | 107.39 / 105.12 ms (106.26 ms) | -49.1% | `08ddb3eb02ad035a` (match) |

## Verification & reproduction

```powershell
$env:NODE_PATH="C:/Users/walte/Downloads/MC-Player/node_modules"
node tools/pathfinder-exclusions-bench.js --reference
node tools/pathfinder-exclusions-bench.js
node --test test/pathfinder-exclusions-opt.test.js test/plan-need-opt.test.js test/audit-iron-injured-no-food.test.js
```

Scope & limits: Offline synthetic hilly 1.21.6 Prismarine terrain with wall, berry hedge, water channel, and 80 farm plots; no `brain/nav/*` files modified (previous Neon batch boundary) and no edits to injury/retreat logic. Zero cross-tick caches; dynamic block additions/removals take effect immediately on the next call.
