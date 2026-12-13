# Core gameplay block-scan stall elimination (`site`, `crafting`, `excavation`, `treefarm`, `routines`)

## Root cause

Eight core gameplay modules still called stock `bot.findBlocks` / `bot.findBlock` at large radii (24–128 blocks) on Minecraft 1.21.6 Prismarine chunks, hitting Mineflayer's `SingleValueContainer` section-skip bug (`section.palette === undefined`) and freezing the event loop synchronously for hundreds of milliseconds to **>3.5 seconds** per call:

- `brain/crafting/find.js`: `search()` scans `maxDistance: 128, count: 600` (2.7–3.7 s synchronous freeze on a miss; 1.5–2.7 s on birch logs).
- `brain/crafting/craft.js`: `findTable()` scans `maxDistance: 64, count: 16`.
- `brain/excavation/tools.js`: pickaxe restock scans `maxDistance: 96` for a crafting table.
- `brain/autopilot/site.js`: `site-work.need()` (`trees()`) scans `maxDistance: 48, count: 1000` every 30 s inside `G.pick()`, plus `cleanup()` (`maxDistance: 24`) and leaf clearing.
- `brain/treefarm/engine.js` & `brain/treefarm/farm.js`: `discover()` (`maxDistance: 40, count: 800`), `plantEmptySite()`, and `leafCandidates()` (`maxDistance: 40, count: 600`).
- `brain/routines/farm.js` & `brain/routines/sleep.js`: `ripeAt()`, `findChest()`, `caneStalks()`, `discoverPatch()`, and `findBeds()`.

## Changes

Routed the block-ID scans in all eight modules through [brain/autopilot/fastscan.js](../brain/autopilot/fastscan.js) (`FS.findBlocks`, `FS.findBlock`, and `FS.blockIds`), preserving exact fallback to `bot.findBlocks` / `bot.findBlock` on non-stock worlds or test mocks and zero cross-tick caching:

- [brain/autopilot/site.js](../brain/autopilot/site.js)
- [brain/crafting/find.js](../brain/crafting/find.js)
- [brain/crafting/craft.js](../brain/crafting/craft.js)
- [brain/excavation/tools.js](../brain/excavation/tools.js)
- [brain/treefarm/engine.js](../brain/treefarm/engine.js)
- [brain/treefarm/farm.js](../brain/treefarm/farm.js)
- [brain/routines/farm.js](../brain/routines/farm.js)
- [brain/routines/sleep.js](../brain/routines/sleep.js)

No files from the previous Neon batch (`16ccf95..16902a2`) and no injury/retreat logic (`brain/safety/*`, `brain/autopilot/plan.js` iron retreat) were modified.

## Matched serial benchmark results

Windows x64, Node v22.23.5, `prismarine-world` + `prismarine-chunk` + `mineflayer` `blocks.js` on 11×11 synthetic 1.21.6 chunks. Two alternating serial pairs (`ref`, `opt`, `opt`, `ref`) in fresh Node processes via [tools/gameplay-scans-bench.js](../tools/gameplay-scans-bench.js) (1 warmup + 4 timed samples per scene). Values are per-run means (two-run average and worst single-sample max) in milliseconds.

| Scene | Before (run1 / run2; avg; max) | After (run1 / run2; avg; max) | Reduction | Parity digest |
| --- | ---: | ---: | ---: | --- |
| `crafting-find-r128-miss` | 2668.03 / 3411.39 ms (avg 3039.71; max 3696.96) | 4.24 / 4.27 ms (avg 4.26; max 7.02) | -99.86% (~714x) | `a4007a6e9437e8bb` (match) |
| `crafting-find-r128-birch` | 1466.78 / 2445.16 ms (avg 1955.97; max 2707.93) | 2.61 / 3.24 ms (avg 2.93; max 3.45) | -99.85% (~668x) | `016acd710c21a45a` (match) |
| `site-work-need-r48` | 155.78 / 262.77 ms (avg 209.28; max 291.93) | 0.82 / 0.87 ms (avg 0.85; max 1.04) | -99.59% (~246x) | `0c1aa484196b8b29` (match) |

## Verification & reproduction

```powershell
$env:NODE_PATH="C:/Users/walte/Downloads/MC-Player/node_modules"
node tools/gameplay-scans-bench.js --reference
node tools/gameplay-scans-bench.js
node --test test/gameplay-scans-opt.test.js test/crafting.test.js test/crafting.bulk.test.js test/excavation.test.js test/treefarm.test.js test/treefarm.farm.test.js test/routines.test.js test/fix-step-site-work.test.js
```

Scope & limits: Offline synthetic 1.21.6 Prismarine chunks; no live server or gameplay trial. Parity verified across hits, misses, and live block edits with zero cross-tick caching.
