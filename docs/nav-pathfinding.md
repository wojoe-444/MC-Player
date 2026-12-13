# Offline pathfinding measurements

The planner asks about the same blocks in forward, diagonal, jump and drop checks. On the chunk maze, 711 expanded nodes produced 136,767 block reads before the change and 33,430 after it. Both searches selected the same 45-step path at cost 53.69848480983498.

## What changes

- Each synchronous getNeighbors call shares classified blocks within seven cells of its node on each axis. Larger or fractional offsets, unloaded blocks and hatch ascent bypass reuse. A finally block restores the previous scope, including on an exception. Dig planning can use those same reads to check ladder supports. Hand digging still checks the world directly.
- Adjacent hazard checks share a bounded map of block names, including missing cells. Block updates, chunk loads and unloads, respawns and explicit cache resets clear both names and hazard costs for each configured movement instance. The name map holds at most 60,000 entries. A distant update also causes a cold cache.
- The existing pathfinder still generates moves and evaluates collisions, tool costs, exclusions and permissions. Temporary stuck penalties remain live. Detach removes the penalties and listeners, including those of an idle dig planner. Leaving dig mode respects a replacement movement owner.

## Same-machine comparison

Baseline cd405485d3784a847f109218aa94dabce3befc54 and the optimized code ran sequentially on Windows, AMD Ryzen 7 7700X, Node 22.23.5, mineflayer-pathfinder 2.4.5 and prismarine-physics 1.11.1. Each case used one untimed count pass, two warmups and nine measured runs per version. Times are milliseconds. With nine samples the nearest-rank p95 is the maximum.

| Workload | Median before | Median after | Speedup | p95 before / after | Block reads before / after |
| --- | ---: | ---: | ---: | ---: | ---: |
| Unreachable furnace chest | 66.270 | 48.523 | 1.37x | 85.479 / 54.566 | 70,929 / 17,703 |
| Shaft search | 12.406 | 8.580 | 1.45x | 19.842 / 11.551 | 12,167 / 3,008 |
| Prismarine chunk maze | 118.261 | 66.150 | 1.79x | 141.048 / 74.825 | 136,767 / 33,430 |
| Four searches with updates | 346.481 | 154.350 | 2.24x | 389.656 / 158.648 | 547,182 / 133,757 |
| Dig through rock | 2797.785 | 1849.110 | 1.51x | 4608.709 / 2211.735 | 4,051,905 / 1,820,791 |
| Furnace approach with physics | 25.517 | 22.802 | 1.12x | 41.528 / 28.073 | 9,843 / 8,546 |
| Shaft climb with physics | 67.172 | 55.102 | 1.22x | 76.183 / 67.327 | 35,633 / 26,474 |

All search statuses, full path SHA-256 hashes, costs, lengths and visited/generated node counts matched across versions. The blocked search exhausted 358 nodes. The dig case expanded 9,639 nodes and still took 1.85 seconds at the median. The physics runs completed at the same simulation ticks (30 and 141 including setup).

## Reproduce

Use the same benchmark file and dependencies in both source trees. Copy only the benchmark into the baseline tree. Run each command from the corresponding root in PowerShell.

```powershell
$env:NODE_PATH = 'C:/Users/walte/Downloads/MC-Player/node_modules'
# Baseline
node tools/nav-pathfinding-bench.js 9 | Set-Content -Encoding Ascii "$env:TEMP/nav-before.jsonl"
# Candidate, checking every outcome against the baseline
node tools/nav-pathfinding-bench.js 9 "$env:TEMP/nav-before.jsonl" | Set-Content -Encoding Ascii "$env:TEMP/nav-after.jsonl"
node --test --test-concurrency=2 "test/nav.*.test.js" test/pickup-navigation.test.js
```

Each sample builds a fresh offline bot and world before starting the wall clock. The timer includes path serialization and assertions. Only the separate count pass wraps blockAt. The station and shaft use saved test fixtures. The maze includes doors, lava, cactus and farmland. Its chunk variant reads a real prismarine-world. The dynamic variant changes a distant crop, closes one passage and adds lava between searches.

The simulator gives the real pathfinder deterministic virtual time budgets and drives real physics at 50 ms per tick. Wall time uses process.hrtime.bigint(). These measurements describe offline CPU work with normal machine noise. They cannot establish live tick latency, network behavior or a change in walking speed. The small physics differences are especially sensitive to load.

## Follow-up: search-scoped dig planning and targeted invalidation

Profiling `dig` and `dynamic` after #549 showed four remaining bottlenecks:

1. `getNeighbors` created and discarded a fresh block map on every expanded node (9,639 times in `dig`), re-reading the same 3D cells ~20 times across adjacent expansions and across partial compute bursts.
2. `onBlockUpdate` cleared the entire `names` and `costCache` maps even for distant updates (e.g., a wheat crop growing 20 blocks away).
3. In dig mode, `safeOrBreak` recomputed `bestHarvestTool` + `nbt.simplify` + `digTime` ~95,600 times for identical block types, `safeToBreak` checked 6 neighbor blocks before `blocksCantBreak`, `attachedTo` ran regex tests ~588,000 times instead of a block-ID set, and `getNumEntitiesAt` allocated coordinate strings ~853,000 times even when `entityIntersections` was empty.
4. `landsHardOnFarmland`, `climbAt` and `nameAt` re-called `bot.blockAt` for cells already classified by `getBlock`.

### What changed

- **Targeted `blockUpdate` invalidation** (`brain/nav/movements.js`): updates with a valid position delete only the changed cell from `names`, the 19 affected cells from `costCache` (`dx,dz in [-1,1]` at `y` and `y-1`, plus `(x, y+1, z)`), the changed cell and `(x, y+1, z)` (for open trapdoors above ladders) from any active search block cache, and the changed cell plus its 6 cardinal neighbors from any active `safeBreak` cache. Missing-position updates, chunk column loads/unloads, respawns and `clearCaches()` still clear everything.
- **Search-scoped classified block cache + 29-bit SMI keys** (`brain/nav/movements.js`): a ref-counted wrapper on `bot.pathfinder.getPathFromTo` (and yielded `astarContext.compute` for multi-tick partial searches, restored cleanly on `detach()`) shares classified blocks (capped at 120,000) and static `safeBreak` checks across expansions of one search, keyed by anchor-relative 29-bit SMIs (string fallback outside `+-512` x/z or `+-256` y). The cache is cleared as soon as the search completes (`status !== 'partial'`) and never carries across separate searches or standalone `getNeighbors()` calls. `getMoveJumpUp` restores `blockC.height` in `finally` so scaffold placement never leaks height mutations.
- **Per-burst `laborCost` cache, empty-entity fast path and `attachedIds` set** (`brain/nav/movements.js`, `brain/nav/navigator.js`, `brain/nav/reach.js`): `safeOrBreak` caches dig labor cost per `block.type` within a single synchronous `compute()` burst (fresh on every partial tick so tool/effect changes apply live), `safeToBreak` short-circuits `blocksCantBreak` before neighbor reads and keeps non-world-only external break exclusions live, `getNumEntitiesAt` short-circuits when `entityIntersections` is empty, `doorOk` uses an allocation-free integer-keyed mirror, and `Reach.attachedTo` filters neighbors via a precomputed `Set` of block IDs.

### Same-machine comparison (vs `16ccf95`)

Measured sequentially on the same Windows machine (`NODE_PATH=C:/Users/walte/Downloads/MC-Player/node_modules`) with baseline `16ccf95` (5 measured runs after 2 warmups) vs candidate (9 measured runs after 2 warmups, asserting exact outcome parity against the baseline JSONL). Times in ms.

| Workload | Median before | Median after | Speedup | p95 before / after | Block reads before / after |
| --- | ---: | ---: | ---: | ---: | ---: |
| Unreachable furnace chest (`blocked`) | 46.517 | 18.368 | 2.53x | 51.482 / 44.760 | 17,703 / 6,544 |
| Shaft search (`shaft`) | 8.925 | 3.566 | 2.50x | 12.582 / 5.872 | 3,008 / 1,445 |
| Prismarine chunk maze (`chunks`) | 74.131 | 20.844 | 3.56x | 78.395 / 25.165 | 33,430 / 10,070 |
| Four searches with updates (`dynamic`) | 296.101 | 66.665 | 4.44x | 299.700 / 93.047 | 133,757 / 24,009 |
| Dig through rock (`dig`) | 2670.874 | 447.058 | 5.97x | 2933.736 / 684.059 | 1,820,791 / 116,579 |
| Furnace approach with physics (`approach`) | 33.892 | 33.766 | 1.00x | 42.405 / 41.344 | 8,546 / 8,432 |
| Shaft climb with physics (`climb`) | 98.100 | 60.249 | 1.63x | 99.011 / 83.101 | 26,474 / 24,911 |

All statuses, full path SHA-256 hashes, costs, lengths, visited/generated node counts and simulation ticks (30 and 141) matched identically. The full nav + pickup-navigation suite (`191` pass, `0` fail, `1` skipped Xaero test) dropped from 226.1 s to 84.2 s.

### Limits

- `approach` does one tiny path search plus physics, so wall time is dominated by physics simulation (1.00x).
- Unloaded blocks (`bot.blockAt` returning `null`, e.g., below `y = 0` in `getLandingBlock`) remain intentionally uncached so chunk loads never see stale nulls; in `dig` those account for the ~23.5k reads above the 93,012 distinct loaded coordinates.
- Offline benchmarks do not measure live server latency or network jitter.
