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
