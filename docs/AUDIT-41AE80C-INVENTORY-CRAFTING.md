**Integration update**  The audit below describes the original candidate. The merged implementation restores stable chest ordering on ties. The regression now compares the full visit order. The invalid dig-time fallback remains intentional.

# Audit of 41ae80c: inventory, crafting and recipe optimizations

Independent review of 41ae80c (c68e0ce, 9c89fb3, 2c78e2c, dc06eea, 41ae80c) against its parent main 9859252. It was merged in a review worktree on top of main 68ccaf3. The only file both sides touched was `brain/autopilot/skills.js`, in separate hunks, and the merge was clean. No production code was changed. No server, live data, held-out data or paid calls were used.

## Method

`test/review-41ae80c-differential.test.js` loads each pre-change module directly from git (`git show 9859252:<path>`, compiled in memory with requires resolved from the real directory) and compares it with the working tree on seeded synthetic inputs designed to break the optimization. The test skips if the base commit is not in local history.

| Module | Adversarial inputs | Compared |
|---|---|---|
| `crafting/names.js` | plurals ending in -ies, -oes, -ves, -es, -ss, -s; names with 63, 64 and 70 underscore segments (the 64-segment scratch-buffer fallback); transposed-letter typos; `fuzzy` on and off; 4,000 random strings from a 7-letter alphabet | `resolve`, `sameWord`, `lev` |
| `crafting/planner.js` | 120 synthetic worlds (720 plans) with shuffled wood and stone variant order, an iron block, ingot and nugget loop (decompress), a forbidden `lava_bucket` torch recipe, table recipes, a 4-level chain, `chestAllowed` bans, budgets 1 to 40, maxDepth 1 to 5 | full `plan()` output (ok, yield, ordered steps with recipe identity, take, useInv, missing, needsTable, exhausted), `maxFeasible`, and checks that the caller's maps are not mutated |
| `skillcontract/craftplan.js` | 400 random recipe graphs (1,600 plans) with back edges, self references, shared ingredients, `_log` names, table and no-table modes, and a wide fan-out item that exceeds the 4,000-node budget | full `planCraft()` result, with a check that ok, fail and unknown all occur |
| `crafting/chests.js` | 150 random chest indexes with double-chest twins, error entries, overlay `gone` entries and newer overlay entries; furnace roles `all`, blocked list and overlapping neighbor halves; reserved chests | `entries`, `totals`, `roleOf` and `allowed` on a 9x9x2 grid, and the set of chests and amounts from `assign` |
| `mining/tools.js` | 1,500 random bags with durability at exactly 2, 3, max-25 and max-26 left; three `limits` presets; digTime normal, throwing, or always tied | `choose`, `canHarvest`, `shortage` for every configured ore |
| `autopilot/discard.js` | 2,000 random bags including golden tools and near-miss names (`stone_axe_head`, `wooden_door`, `pickaxe`) | `S.junk()` order |

### The tests were checked against injected bugs

Each mutation below was applied to the production file one at a time, the differential suite was run, and the file was restored. Eleven of 12 were caught:

| Mutation | Caught by |
|---|---|
| craftplan failure memo key without `stateId` | craftplan |
| craftplan memo key without the ancestor stack | craftplan |
| craftplan memo hit ignores the remaining node budget | craftplan |
| craftplan memo hit does not charge its node cost | craftplan |
| planner skips rollback of a failed candidate | planner |
| planner drops the best failed candidate's steps | planner |
| chests: last station role wins instead of first | chests |
| names: `ss` plural guard removed | names |
| tools: digTime tie picks the later pickaxe | tools |
| discard: stone no longer counts as better | discard |
| planner `obtainable` memo key `id*4+depth` (collides only at depth 4 or more) | **not caught** |

The production key, `id*16+depth` for depth below 16, cannot collide, so the missed mutation does not hide a real defect. It does mean the planner fixture rarely reaches depth 4 or more.

## Findings

No lost options, stale inventory, stale NBT, wrong chest or recipe choices, recursion defects or undo-log defects were found.

- **Planner undo log.** Every failed candidate is rolled back. The best failed candidate is replayed with final values recorded in the parent's log and its own steps, so the parent's rollback stays exact. The `obtainable` memo was already shared across states in the base, and it is unchanged. Sharing the context across `maxFeasible`'s binary search only caches recipe lists and wood ranks within one synchronous call.
- **Craftplan failure memo.** The key (state version, depth, count, name and the ordered ancestor stack) covers everything a failing `take` depends on. State IDs are never reused: every write takes a new one and rollback restores the earlier one. Memo hits charge their recorded node cost and are skipped when that would cross the budget, so the fail-open "unknown" boundary is the same. Cached results are only read by callers, never mutated.
- **Inventory freshness.** `pursue` shares `cnt()` results only within one synchronous `missing()` or `canSource()` walk, and starts a new cache each call. `tools`, `discard` and `skills.toolTier` read `bot.inventory.items()` on every call. Nothing caches items or NBT across ticks.
- **Recipe book.** Returning the first score-2 display immediately gives the same answer as the base, which kept the first strictly higher score.

### Behavior differences (both low severity, both pinned by tests)

1. **The chest walk order can change on exact distance ties** (`chests.assign`, route loop). The base re-sorted the remaining chests on every hop, so a tie was broken by the previous hop's distance order. The new code breaks ties by greedy pick order. Example: from (0,64,-1) with chests A (1,64,3), B (1,64,0) and C (1,64,-3), the base walks B, C, A and the new code walks B, A, C. Both walks visit the same chests, take the same amounts and cover the same total distance. Integer chest coordinates make such ties plausible in real storage rooms. This does not affect correctness, but replay logs that record chest visit order may differ.
2. **`tools.choose` on an ore when every digTime returns NaN.** The base threw a TypeError (`best.it` on null). The new code returns the first lowest-tier pickaxe. This is an improvement, but it changes behavior.

Not differentially tested, reviewed by reading only:

- `pursue.js`: `recipeOf`'s early exits keep the same first-minimum pick. `need()` now calls `PJ.pursueGoal()` before the daylight, tool, torch and food checks, and reads the goal list last. The result is the same because `daylightOk` is `() => true` with no side effects.
- `skills.js`: torch, sky and terrain reads go through `fastDefReader`, which returns registry definitions rather than Blocks. The callers only read `.name` and `.boundingBox`.
- `retries.js`: covered by the author's own 75-position fixture.

## Verification (Windows, NODE_PATH set to the MC-Player node_modules, serial)

- `test/review-41ae80c-differential.test.js`: 8/8 passed.
- Existing suites on the merged tree: 154/154 (crafting-queries-opt, craftplan-opt, tools-supply-opt, crafting, crafting.bulk, mining, tooltier, skillcontract, project.pursue, retries-observe-opt), 24/24 (skillcontract.skills, crafting.silent, crafting.stuck) and 84/84 (iron-home-preparation, fix-flag-custom-shaft-round-trip, from the main side of the merge).

## Lesson for the hillclimber guides (transferable)

An equivalence claim backed by output hashes on one benchmark fixture says nothing about tie-breaking paths that the fixture never reaches. Here 18 matching hashes missed a sort-stability difference. Load the old code from version control and compare it with the new code on generated inputs that force ties, boundaries and failure paths. Then inject deliberate bugs to confirm the comparison can fail. A differential test that no mutation can break proves nothing.
