# Mining & Crafting Efficiency Optimization Handoff

Tracks each independent, measured optimization commit in the mining/crafting inventory, recipe, resource-progression, tool-selection, and supply-check batch (base `d47cf9b`).

Constraints respected throughout:
- No edits to previous pending batch files (`git diff --name-only 94e2394..24521b7`).
- No caching of mutable state across ticks (live inventory, live disk/chest index, live permissions, live visibility preserved).
- No weakening of `#631` dig-protection checks or survival/privacy/social boundaries.
- Bounded lightweight serial offline tests and reproducible benchmarks only.

## Pass 1 — Crafting name resolution, recipe planner, chest index/assignment, and recipe-book index

- **Files**: `brain/crafting/names.js`, `brain/crafting/planner.js`, `brain/crafting/chests.js`, `brain/crafting/recipebook.js`, `tools/crafting-queries-bench.js`, `test/crafting-queries-opt.test.js`
- **What changed**:
  - `brain/crafting/names.js`: replaced `variants(a).has(b)` `Set` allocations inside `sameWord` with zero-allocation suffix checks; fused `insideOf` and rank-1 `same` into a single slice-based scan (`scanTokens`, eliminating double `split('_')` across all ~1,400 registry items); replaced 2D OSA matrix allocations in `lev` with 3 flat reusable `Int32Array` rows plus sound lower-bound early exit (`min(prevRow, curRow) > limit`) during rank-3 fuzzy search.
  - `brain/crafting/planner.js`: replaced full 7-`Map` `clone(s)` per candidate recipe with an in-place ledger and lightweight undo/replay journal; pre-extracted negative recipe deltas and wood-preference ranks (keyed on immutable `registry` via `WeakMap`) per planning session; shared immutable recipe metadata across binary-search probes in `maxFeasible()` without sharing mutable state across calls.
  - `brain/crafting/chests.js`: replaced O(N^2) double-chest twin dedup in `entries()` with an O(1) coordinate `Map` (keeping live `chest-index.json` reads on every call); indexed furnace-station chest roles (`stationRoles` `Map`) for O(1) `roleOf(pos)`; hoisted `rules.reserved()` and `roleOf` from per-item to per-chest inside `totals()` and `assign()`; eliminated repeated array allocations and re-sorting in `assign()`.
  - `brain/crafting/recipebook.js`: added a lazy result-id index (`byResult`) synchronized via a non-intrusive mutation version counter on `bot._recipeBook` (catching both packet updates and direct `Map` mutations) with early exit on exact-item matches (`score === 2`).
- **Measured impact** (`tools/crafting-queries-bench.js`, real 1.21.6 `minecraft-data` / `prismarine-recipe`, exact SHA-256 parity on all 6 workloads):
  - `names.resolve (13 queries)`: **67.956 ms -> 2.104 ms (32.3x)** (`sha=84afe2cea542801c`)
  - `planner.plan (16 cases)`: **2.253 ms -> 1.155 ms (1.95x)** (`sha=239acc18a92fe2a5`)
  - `planner.maxFeasible (6 cases)`: **0.459 ms -> 0.178 ms (2.58x)** (`sha=9025afa24008c1e1`)
  - `decide-sim (bed/pickaxe/door/planks)`: **40.351 ms -> 4.086 ms (9.88x)** (`sha=b8512a1fad80ec07`)
  - `chests (entries+totals+assign, 60 dbl)`: **9.022 ms -> 0.978 ms (9.22x)** (`sha=15a8b400997f50d1`)
  - `recipebook.find (12 recipes / ~990)`: **0.601 ms -> 0.003 ms (200x)** (`sha=34902419096738d1`)
- **Verification**: 64/64 pass across `test/crafting-queries-opt.test.js` (7/7 new exact-parity & adverse-control tests), `test/crafting.test.js`, `test/crafting.bulk.test.js`, `test/crafting.silent.test.js`, and `test/crafting.stuck.test.js`.
- **Honest limits**: `chests.entries()` intentionally still reads `chest-index.json` live from disk on every call to guarantee zero stale cross-tick cache; `planner.js` `obtainMemo` remains scoped to a single `plan()` call to preserve exact decision parity with the reference planner.
