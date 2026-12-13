# Autopilot `plan.js` / `goals.js` `need()` scan optimization

## Root cause

Profiling ordinary daytime autopilot `G.pick()` and step `need()` evaluation on real Minecraft 1.21.6 Prismarine chunks (`prismarine-world` + `prismarine-chunk` + stock `mineflayer` `blocks.js`) exposed three compounding event-loop stalls:

1. **Mineflayer `isBlockInSection` misses `SingleValueContainer` sections**: In Prismarine 1.18+ (1.21.6), all-air sky sections (`y=80..320`) and single-block underground sections use `SingleValueContainer`, whose `section.palette` is `undefined`. Stock `bot.findBlocks` checks only `if (section.palette)`, treats every empty sky section as a global-palette section, and runs 4,096 full `bot.blockAt()` object allocations per empty section (~405,000 `blockAt` calls for `torch-spacing` at radius 48; ~590,000 for `home()` at radius 64). Even in matching `IndirectPaletteContainer` sections, it constructs 4,096 `Block` objects per section.
2. **Repeated `home()` bed scans within a single `G.pick()` when `st.home` is unset**: When no home bed is recorded yet, `home()` is not throttled and is called by up to 18 steps in a single synchronous `G.pick()`, multiplying a ~300–500 ms radius-64 bed search into multi-second stalls.
3. **Unnecessary secondary work in `need()` predicates**: `plan.js` recomputed `ids(re)` over all 1,105 registry blocks on every call; `torchPairs()` ran an O(N²) neighbor scan and sort just to test `length > 0`; and `storage`, `furnace`, `cook`, and `torches` evaluated world scans before cheap inventory checks.

## Changes

- Added [brain/autopilot/fastscan.js](../brain/autopilot/fastscan.js):
  - `findBlocks` / `findBlock`: scans stock Prismarine `WorldSync` chunk sections directly by `stateId` using Mineflayer's exact `OctahedronIterator` order, layer cutoff, distance predicate, and tie-breaking. Handles `SingleValueContainer` in O(1), checks `IndirectPaletteContainer` palettes once before scanning `BitArray` indices with zero `Block` allocations for non-matches, handles `DirectPaletteContainer`, and prunes out-of-range sections by exact section-AABB distance.
  - Strictly falls back to `bot.findBlocks` / `bot.findBlock` whenever `bot._disableFastScan` is set, `bot.world` is not a stock `WorldSync`, `bot.findBlocks` or `bot.blockAt` is overridden, `useExtraInfo` or a function matcher is passed, or an unrecognized chunk section layout is encountered.
  - `blockIds`: caches regex-to-block-ID lists against the static `bot.registry.blocksArray` (invalidating if reference or length changes).
  - `furnaceNear` / `knownTable`: fast wrappers that fall back to `S.furnaceNear` / `S.knownTable` if overridden.
  - `hasTorchPair` / `findTorchPairs`: exact O(N) spatial-grid (cell size 3) Chebyshev-distance-<=2 pair detection with early exit for `torch-spacing.need()`.
- Updated [brain/autopilot/goals.js](../brain/autopilot/goals.js) and [brain/autopilot/plan.js](../brain/autopilot/plan.js):
  - Scoped a synchronous pick-local memo (`G._pickScope`, always cleared in `finally` before `G.pick()` / `G.pickPlain()` returns — zero cross-tick caching) so `home()` scans at most once per synchronous `G.pick()`.
  - Reordered pure cheap inventory predicates ahead of world scans in `storage`, `furnace`, `cook`, and `torches`, and avoided duplicate `home()` calls in `harvest` and `berries`.
  - Wired `plan.js` and `goals.js` block scans through `fastscan.js`. No edits to injury/retreat logic or files in the previous Neon batch (`16ccf95..16902a2`).

## Matched serial benchmark results

Windows x64, Node v22.23.5, `prismarine-world` + `prismarine-chunk` + `mineflayer` `blocks.js` on synthetic 1.21.6 chunks. Two alternating serial pairs (`ref`, `opt`, `opt`, `ref`) in fresh Node processes via [tools/plan-need-bench.js](../tools/plan-need-bench.js). Values are means of the two alternating runs (and worst single-sample max) in milliseconds.

| Scene | `G.pick()` mean before -> after | `G.pick()` max before -> after | All `need()` sum mean before -> after | Parity digest |
| --- | ---: | ---: | ---: | --- |
| `stocked-day-base` | 289.69 ms -> 2.08 ms (-99.3%) | 379.13 ms -> 3.19 ms | 293.37 ms -> 1.91 ms (-99.3%) | `827af83945bc8e5c` (match) |
| `no-home-bed-yet` | 404.64 ms -> 0.29 ms (-99.9%) | 518.22 ms -> 0.40 ms | 4663.46 ms -> 1.32 ms (-99.97%) | `3fe645948a3df699` (match) |
| `crowded-torches-ripe-crops` | 39.39 ms -> 0.45 ms (-98.9%) | 58.62 ms -> 0.63 ms | 358.82 ms -> 2.41 ms (-99.3%) | `18d295434eb15f21` (match) |

Top individual `need()` reductions (`stocked-day-base` / `crowded-torches-ripe-crops`):
- `torch-spacing`: ~150–221 ms -> ~0.89–1.06 ms
- `furnace` (no furnace nearby): ~86–110 ms -> <0.18 ms
- `harvest` (cold): ~36–57 ms -> ~0.15–0.21 ms
- `berries`: ~37–53 ms -> ~0.08–0.19 ms
- `storage`: ~10–16 ms -> <0.06 ms

## Verification & reproduction

```powershell
$env:NODE_PATH="C:/Users/walte/Downloads/MC-Player/node_modules"
node tools/plan-need-bench.js --reference
node tools/plan-need-bench.js
node --test test/plan-need-opt.test.js test/audit-iron-injured-no-food.test.js test/fix-step-cook.test.js test/fix-step-torches.test.js test/fix-step-torch-spacing.test.js test/fix-step-shelter.test.js test/fix-step-stash.test.js test/fix-step-tidy.test.js test/fix-flag-torch-spacing.test.js test/autopilot.commit.test.js test/autopilot.mission.picker.test.js test/autopilot.retry.picker.test.js test/autopilot.retry.wood.test.js test/fix-step-wood-stock.test.js test/fix-step-hunt-memory.test.js test/fix-step-light-home-walk.test.js
```

Scope & limits: Synthetic offline 1.21.6 Prismarine chunks; no live server or gameplay trial. Parity covers stock Prismarine chunks (`SingleValueContainer`, `IndirectPaletteContainer`, `DirectPaletteContainer`), chunk unloads/reloads, dynamic block edits, and fallback when `bot.findBlocks`, `bot.blockAt`, `S.furnaceNear`, or `S.knownTable` are overridden.

## Integration checks

The initial timings above predate the integration fixes. The scanner now checks the installed Mineflayer function bodies and WorldSync methods before reading sections directly. Custom single-block lookups use their own method. Skill overrides are checked by identity. A reused array of block IDs is compared by content so a replacement at the same index takes effect immediately. The three regressions in test/plan-need-opt.test.js failed on the initial implementation and passed after repair. The offline timings do not measure server latency.
