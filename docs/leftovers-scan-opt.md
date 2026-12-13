# Background `brain/leftovers` periodic scan optimization

## Root cause

`brain/leftovers/index.js` runs `scan()` synchronously on a 2-minute `setInterval` on every active bot (checking up to two radius-48 centres: the bot's current position and `home` when >24 blocks away). Profiling `scan()` on real Minecraft 1.21.6 Prismarine chunks exposed two synchronous event-loop stalls:

1. **Radius-48 `bot.findBlocks` log-seed scans (`seedLogs`)**: Called stock `bot.findBlocks({ maxDistance: 48, count: 1500 })` for each centre (up to 2 centres per tick), scanning ~100 empty `SingleValueContainer` air sections per centre via full `bot.blockAt()` construction.
2. **Per-voxel `bot.blockAt(new Vec3(x, y, z), false)` reads during tree & scaffold flood-fills**: `read(x, y, z)` allocated a fresh `Vec3`, hashed column keys in `WorldSync`, and constructed a full `Block` object for every 26-neighbor probe of every natural log and every scaffold neighbor/cover check (tens of thousands of allocations synchronously inside `setInterval`).

## Changes

- Updated [brain/leftovers/index.js](../brain/leftovers/index.js):
  - Routed `seedLogs()` through `fastscan.findBlocks()` (reusing Pass 1's exact Prismarine stateId scanner, with automatic fallback to `bot.findBlocks()` on non-stock worlds or overrides).
  - Added a strictly scan-local `makeReader()` created fresh inside `scan()` (never surviving a scan) that caches loaded `Chunk` column references and reads block names via `col.getBlockStateId(scratch)` -> `bot.registry.blocksByStateId[sid].name` with zero `Vec3` or `Block` allocations when `fastscan.canFastScan(bot)` holds, falling back to `bot.blockAt(new Vec3(x, y, z), false)` otherwise.

## Matched serial benchmark results

Windows x64, Node v22.23.5, `prismarine-world` + `prismarine-chunk` + `mineflayer` `blocks.js` on 1.21.6 chunks. Two alternating serial pairs (`ref`, `opt`, `opt`, `ref`) in fresh Node processes via [tools/leftovers-scan-bench.js](../tools/leftovers-scan-bench.js) (1 warmup + 5 timed scans per scene, including `persist()`). Values are per-run means (and two-run average) in milliseconds.

| Scene | Before (run1 / run2; avg) | After (run1 / run2; avg) | Reduction (avg) | Parity digest |
| --- | ---: | ---: | ---: | --- |
| `forest-two-centres` | 405.87 / 402.36 ms (404.12 ms) | 63.20* / 11.13 ms (37.17 ms) | -90.8% (-97.2% clean) | `66a915b0705e0d08` (match) |
| `dense-grove-single-centre` | 351.19 / 179.86 ms (265.53 ms) | 8.21 / 15.59 ms (11.90 ms) | -95.5% | `20a1cdc7c6c5c6b1` (match) |

\*`forest-two-centres` run 1 included one 271.86 ms host-filesystem spike during `persist()` (`fs.renameSync` on shared host load); the other four samples in that run averaged ~11 ms, matching run 2 (`11.13 ms`).

## Verification & reproduction

```powershell
$env:NODE_PATH="C:/Users/walte/Downloads/MC-Player/node_modules"
node tools/leftovers-scan-bench.js --reference
node tools/leftovers-scan-bench.js
node --test test/leftovers.test.js test/leftovers-opt.test.js
```

Scope & limits: Offline synthetic Prismarine 1.21.6 chunks with dual-centre forest, floating remnants, scaffold pillars, and unloaded chunk columns. No cross-tick caches; `colCache` is created and discarded inside each `scan()` call.
