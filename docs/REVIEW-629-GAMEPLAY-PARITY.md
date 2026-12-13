# Review: #629 gameplay parity against parent 94e2394 (2026-12-13)

This was an independent review sub-agent pass, based on code reading and two small serial fixtures. Nothing in production was changed. No server, bed, live state, held-out data or paid call was used, because an iron trial was running at the same time. The interleaved-search defect is already fixed on main (`test/nav.pathfinding.test.js`, "resuming interleaved searches"), so it is not repeated here.

## Finding: protection added during a dig search is ignored for the rest of that search

**Proven offline (parent passes, #629 fails):** [`test/review-629-established-cache.test.js`](../test/review-629-established-cache.test.js).

- `brain/autopilot/plan.js` replaces `Movements.prototype.exclusionBreak`. The new version adds 1000 when `S.isEstablished(block)` is true. That check reads bot state as well as the block: the house-shell box around `st.home` (cached 5 s), `st.farm`, `st.tables`, the shared placed-block log (reloaded from disk on each save) and the zone allow lists. None of these changes fires a `blockUpdate`.
- #629's patched `safeToBreak` (`brain/nav/movements.js`, "dig planning fast paths") caches a pass or fail per position in `search.safeBreak` for the whole A* search. When every `exclusionAreasBreak` entry has `_worldDependent`, it stores `exclusionBreak < 100` as value 2. Later queries for that cell then return `true` without calling `exclusionBreak` again. The navigator's dig movements meet that condition: `breakWeight` is their only entry. `think.js` adds its `noDig` rule to the autopilot's own movements, not to these.
- The cache entry is invalidated only by a `blockUpdate` within one block. A change in protection state never invalidates it.
- A Reach planner search runs in partial bursts for up to `thinkBase` 5 s, growing to `thinkMax` 15 s per attempt. A cell evaluated as breakable in an early burst stays breakable for the rest of the search, even after the bot learns that the cell is part of a build. The parent called the live `exclusionBreak` on every `safeToBreak`, so it applied the change at the next expansion.

**Impact:** for one search, the bot may plan to dig a block that the agreed rules protect: Walter's house shell, a recorded build or a farm or table cell. This can happen only when that state changes during the search. Blocks in `blocksCantBreak` (chests, beds, ladders, farmland and the like) are still checked on every call and are not affected. How often this happens in the field is **not measured**. It needs a protection change within a single 5 to 15 s search.

**Suggested fix (not applied):** cache value 2 only when `mv.exclusionBreak` is still the stock prototype method, so any override disables it, or make the overriding module set a flag such as `_worldDependent`. Otherwise use value 1 and call `exclusionBreak` live, which costs one call per query. After the fix, change the pinned answer in the fixture to `false`.

## Areas checked with no parity defect found

- **Block cache invalidation** (`movements.js`): every `blockUpdate` clears the cell and the cell above it. That covers an open trapdoor's ladder-below dependency. It also clears `safeBreak` for all six neighbours, which covers the flow, falling-block and `attachedTo` reads. Hazard `names` and `costCache` entries are cleared for every key that reads the changed cell. Loading or unloading a chunk and respawning clear everything. Unloaded cells (stock objects with no `position`) are never cached.
- **Hatch context:** a closed trapdoor at `(0,+2,0)` under `getMoveUp` is reclassified fresh and never stored, the same result as the parent's bypass.
- **`getMoveJumpUp` height:** restoring the height matches stock. The parent leaked `+1` to later moves in the same expansion, for example the diagonal `blockD1` check. #629 removes that leak, so this is a correction, not a regression.
- **Labor cost cache:** it is keyed by block type for one synchronous burst. `bestHarvestTool`, including the `minimumTool` override in `skills.js`, depends only on type and inventory.
- **Entity fast path:** stock `updateCollisionIndex` and `clearCollisionIndex` are wrapped, and a reassigned map is detected.
- **Liquids:** flow and level changes fire `blockUpdate`. `noAirRise` now reads cached `liquid` and treats lava as a liquid where the raw block did not. The search cannot reach that case, because lava is in `blocksToAvoid`.
- **Visibility** (`los.js`): the air-skipping raycast view and `fastDefReader` return the same answers as stock for unloaded columns (state 0 or null), for out-of-range y values and for `boundingBox`, which `prismarine-block` takes from the block definition. Both are used only when the world and `bot.blockAt` are unmodified stock. Readers are rebuilt on every call or refreshed after each `await`. `GoalLookAtBlock` captures the world at creation, exactly as before.
- **Mining** (`engine.js` harvest, `sight.look`): the hazard check moved to the next loop iteration, which runs synchronously before both `!o` and `goalMet`. The one difference is a `ctx.checkpoint()` pause between the two checks: the pause is thrown instead of `{ stop: 'liquid' }`, and the next harvest re-checks. Removing `isLiquid` changes nothing for the names `water` and `lava`.
- **Light, senses, doors, HazardGuard, `standCells`, viewpoints:** the reads are the same and the prefilters are conservative. Only an exact distance tie can round differently.

## Minor deviation (low)

In `S.hazardNear` (`skills.js`), the new `!water &&` guard means that once water has been found, a later waterlogged sculk block (sensor, shrieker or vein) sets `sculk` to true. The parent reported water only. This depends on order and is more cautious than the parent, so no fixture was added.

## Reproduce

```powershell
$env:NODE_PATH = 'C:/Users/walte/Downloads/MC-Player/node_modules'
node --test test/review-629-established-cache.test.js test/nav.pathfinding.test.js
```

At 15ae6c5, the original form of the first fixture fails (it expected `false`). Run in a detached worktree at 94e2394, the same assertion passes. Both files pass at this commit: 2 and 12 tests.
